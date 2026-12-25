/**
 * A replica at work, rule by rule: a real engine on a memory store, talking to the fake server over a wire that can
 * be made to fail. `state.test.ts` checks what each rule does; here it is when they are applied, in what order, and
 * what the app is told.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type Fields, type Json, type PushRequest, type Replica, type ServerEvent, type StoreStep, type SyncEvent, type Write } from './api'
import { PER_MS } from './hlc'
import { TransportError } from './transport'
import { FakeServer, type Wire } from '../test/sync/fakeServer'
import { type Rig, type RigOptions, rig, settle, shownBy } from '../test/sync/kit'

const T0 = Date.UTC(2026, 0, 1)
let opened: Replica[] = []

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
})

afterEach(async () => {
  const closing = Promise.all(opened.map((replica) => replica.close()))
  // closing waits for the store, and some tests make theirs slow or silent: that wait is on the fake clock too
  await vi.advanceTimersByTimeAsync(60_000)
  await closing
  opened = []
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** A workspace that is already in use: it holds one record, so a replica's place in its feed is past the start. */
function workspace() {
  const server = new FakeServer()
  server.seed('nodes', 'seed', { name: 'seed', x: 0, _f: { name: 5, x: 5 } }, 5)
  return server
}

/** A replica on a workspace in use, opened; its first round trip is under way. */
async function open(options: RigOptions = {}): Promise<Rig> {
  const r = await rig({ ...options, server: options.server ?? workspace() })
  opened.push(r.replica)
  return r
}

/** A replica that has made its first round trips and is in step with the server. */
async function synced(options: RigOptions = {}): Promise<Rig> {
  const r = await open(options)
  await settle()
  return r
}

const put = (id: string, data: Fields, collection = 'nodes'): Write => ({ kind: 'put', collection, id, data })
const patch = (id: string, set?: Fields, remove?: string[], collection = 'nodes'): Write => ({ kind: 'patch', collection, id, set, remove })
const del = (id: string, collection = 'nodes'): Write => ({ kind: 'delete', collection, id })

/** The requests a replica has made since `from`, by kind. */
const kinds = (wire: Wire, from = 0) => wire.calls.slice(from).map((c) => c.kind).join(' ')
/** The pushes a replica has made, as the server read them. */
const sent = (wire: Wire) => wire.pushes.map((body) => JSON.parse(body) as PushRequest)
const phases = (events: SyncEvent[], from = 0) => events.slice(from).flatMap((e) => (e.type === 'status' ? [e.status.phase] : []))
const all = (r: Rig) => shownBy(r.replica, ['nodes', 'edges'])
const changedEvents = (events: SyncEvent[], from = 0) => events.slice(from).filter((e) => e.type === 'changed')

describe('first contact', () => {
  it('starts from a snapshot, and says when it is in step', async () => {
    const r = await open({ prepare: (wire) => { wire.latency = 40 } })
    expect(r.replica.status()).toEqual({ phase: 'starting', pending: 0, durable: true, generation: 0, cursor: 0, syncedAt: null })
    expect(r.replica.list('nodes')).toEqual([])
    expect(r.replica.clientId).toMatch(/^[0-9a-f-]{36}$/)
    await settle(40)
    expect(kinds(r.wire)).toMatch(/^snapshot/)
    expect(r.replica.get('nodes', 'seed')).toEqual({ name: 'seed', x: 0 })
    expect(r.replica.list('nodes')).toEqual([{ id: 'seed', data: { name: 'seed', x: 0 } }])
    expect(r.replica.list('edges')).toEqual([])
    await settle()
    // one event for the whole snapshot
    expect(r.events.filter((e) => e.type === 'changed')).toEqual([{ type: 'changed', changes: [{ collection: 'nodes', id: 'seed', before: null, after: { name: 'seed', x: 0 } }] }])
    // the stream opening is itself a reason to look, so a second round trip follows the first
    expect(kinds(r.wire)).toBe('snapshot pull')
    expect(r.replica.status()).toEqual({ phase: 'synced', pending: 0, durable: true, generation: 1, cursor: 1, syncedAt: T0 + 80 })
    const said = phases(r.events)
    expect(said[0]).toBe('syncing')
    expect(said[said.length - 1]).toBe('synced')
    expect(said).not.toContain('offline')
    // and it is all in the store
    await r.replica.flushed()
    expect(r.store.image()).toMatchObject({ clientId: r.replica.clientId, generation: 1, cursor: 1, repairPending: false, ops: [], rows: [{ collection: 'nodes', id: 'seed', seq: 1, deleted: false }] })
  })

  it('comes to rest on a workspace nobody has written to', async () => {
    const r = await synced({ server: new FakeServer() })
    expect(r.replica.status()).toMatchObject({ phase: 'synced', generation: 1, cursor: 0 })
    expect(r.changes()).toEqual([])
    // and its first change goes like any other
    r.replica.write([put('n1', { v: 1 })])
    await settle()
    expect(r.server.shown()).toEqual({ 'nodes/n1': { v: 1 } })
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0, cursor: 1 })
  })

  it('gives a copy of its status, and the same one until something changes', async () => {
    const r = await synced()
    const a = r.replica.status()
    a.pending = 99
    expect(r.replica.status().pending).toBe(0)
    for (const e of r.events) if (e.type === 'status') e.status.pending = 99
    expect(r.replica.status().pending).toBe(0)
  })

  it('never pushes a change made before the server was heard from until a snapshot is in place', async () => {
    const r = await open({ prepare: (wire) => wire.cut() })
    r.replica.write([put('n1', { v: 1 })])
    await settle(5_000)
    expect(r.replica.status()).toMatchObject({ phase: 'offline', pending: 1, generation: 0 })
    // such a push is certain to be refused, so it is not made: every attempt has been the snapshot
    expect(new Set(r.wire.calls.map((c) => c.kind))).toEqual(new Set(['snapshot']))
    const mark = r.wire.calls.length
    r.wire.mend()
    await settle()
    expect(kinds(r.wire, mark)).toBe('snapshot push pull')
    expect(sent(r.wire)).toHaveLength(1)
    expect(sent(r.wire)[0]).toMatchObject({ generation: 1, ops: [{ id: 'n1', generation: 1 }] })
    expect(all(r)).toEqual(r.server.shown())
    expect(all(r)).toEqual({ 'nodes/seed': { name: 'seed', x: 0 }, 'nodes/n1': { v: 1 } })
  })

  it('does the same for changes left over from a session that never reached the server', async () => {
    const offline = await open({ prepare: (wire) => wire.cut() })
    offline.replica.write([put('n1', { v: 1 })])
    await offline.replica.flushed()
    const image = offline.store.image()
    expect(image.ops.map((q) => q.op.generation)).toEqual([0])
    await offline.replica.close()
    const r = await synced({ server: offline.server, image })
    expect(kinds(r.wire)).toMatch(/^snapshot push /)
    expect(sent(r.wire).map((p) => [p.generation, p.ops.map((o) => o.generation)])).toEqual([[1, [1]]])
    expect(r.replica.clientId).toBe(offline.replica.clientId)
    expect(all(r)).toEqual(r.server.shown())
  })
})

describe('a local change', () => {
  it('shows at once, is saved with its queued change, and is sent after a short wait', async () => {
    const r = await synced()
    const mark = r.wire.calls.length, seen = r.events.length
    const stamp = Date.now() * PER_MS
    expect(r.replica.write([put('n1', { name: 'web' })])).toBe(true)
    expect(r.replica.get('nodes', 'n1')).toEqual({ name: 'web' })
    expect(r.replica.list('nodes').map((x) => x.id).sort()).toEqual(['n1', 'seed'])
    expect(r.replica.status()).toMatchObject({ phase: 'syncing', pending: 1 })
    expect(r.events.slice(seen)).toEqual([{ type: 'status', status: r.replica.status() }])
    await r.replica.flushed()
    const data = { name: 'web', _f: { name: stamp } }
    expect(r.store.image().ops).toEqual([{ n: 1, frozen: false, op: { opId: expect.any(String), collection: 'nodes', id: 'n1', kind: 'put', data, updatedAt: stamp, generation: 1 } }])
    expect(r.store.image().rows.find((row) => row.id === 'n1')).toEqual({ collection: 'nodes', id: 'n1', data, updatedAt: stamp, deleted: false, seq: 0 })
    expect(r.store.image().maxStamp).toBe(stamp)
    await settle(24)
    expect(r.wire.calls.length).toBe(mark)
    await settle(1)
    expect(kinds(r.wire, mark)).toBe('push pull')
    await settle()
    // the server's word of this very change is not a reason to ask again
    expect(kinds(r.wire, mark)).toBe('push pull')
    expect(r.server.shown()['nodes/n1']).toEqual({ name: 'web' })
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0, cursor: 2 })
    // the app is told of nothing: the change was its own
    expect(changedEvents(r.events, seen)).toEqual([])
    await r.replica.flushed()
    expect(r.store.image().ops).toEqual([])
    expect(r.store.image().rows.find((row) => row.id === 'n1')).toMatchObject({ seq: 2, data })
  })

  it('joins the change before it to the same record, while that has not been sent', async () => {
    const r = await synced()
    r.replica.write([put('n1', { v: 1 })])
    r.replica.write([patch('n1', { v: 2, w: 1 })])
    r.replica.write([patch('n1', undefined, ['w']), put('n2', { v: 1 }, 'edges')])
    expect(r.replica.status().pending).toBe(2)
    await settle()
    expect(sent(r.wire).map((p) => p.ops.map((o) => [o.collection, o.id]))).toEqual([[['nodes', 'n1'], ['edges', 'n2']]])
    expect(r.server.shown()).toMatchObject({ 'nodes/n1': { v: 2 }, 'edges/n2': { v: 1 } })
    expect(r.server.applied).toHaveLength(2)
    expect(all(r)).toEqual(r.server.shown())
  })

  it('counts the wait from the first change of a burst, so someone who never stops still syncs', async () => {
    const r = await synced()
    r.replica.write([put('n1', { v: 1 })])
    await settle(10)
    r.replica.write([put('n1', { v: 2 })])
    await settle(10)
    r.replica.write([put('n1', { v: 3 })])
    await settle(4)
    expect(r.wire.pushes).toHaveLength(0)
    await settle(1)
    expect(sent(r.wire).map((p) => p.ops.map((o) => (o.data as Fields).v))).toEqual([[3]])
  })

  it('is not one if it changes nothing', async () => {
    const r = await synced()
    const seen = r.events.length, mark = r.wire.calls.length
    expect(r.replica.write([])).toBe(false)
    expect(r.replica.write([patch('seed', { name: 'seed' }), del('never'), patch('never', { v: 1 })])).toBe(false)
    await settle()
    expect(r.events.length).toBe(seen)
    expect(r.wire.calls.length).toBe(mark)
    expect(r.replica.status().pending).toBe(0)
  })

  it('is refused whole if any part of it is not a change', async () => {
    const r = await synced()
    const seen = r.events.length
    expect(() => r.replica.write([put('ok', { v: 1 }), { kind: 'upsert', collection: 'nodes', id: 'x' } as unknown as Write])).toThrow(TypeError)
    expect(r.replica.get('nodes', 'ok')).toBeUndefined()
    expect(r.replica.status().pending).toBe(0)
    expect(r.events.length).toBe(seen)
  })

  it('deletes, and makes again', async () => {
    const r = await synced()
    r.replica.write([del('seed')])
    expect(r.replica.get('nodes', 'seed')).toBeUndefined()
    await settle()
    expect(r.server.shown()).toEqual({})
    expect(sent(r.wire)[0].ops[0]).toMatchObject({ kind: 'delete', id: 'seed' })
    expect('data' in sent(r.wire)[0].ops[0]).toBe(false)
    // a record that was deleted may be made again, here or anywhere
    r.replica.write([put('seed', { name: 'again' })])
    await settle()
    expect(r.server.shown()).toEqual({ 'nodes/seed': { name: 'again' } })
    expect(all(r)).toEqual(r.server.shown())
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0 })
  })
})

describe('sending', () => {
  it('sends again exactly what it sent, when the answer was lost', async () => {
    const r = await synced()
    r.wire.deaf = true
    r.wire.fail('after', 'push')
    r.replica.write([put('n1', { v: 1 })])
    await settle(30)
    // the server took it; the replica cannot know
    expect(r.server.applied).toHaveLength(1)
    expect(r.replica.status()).toMatchObject({ phase: 'offline', pending: 1 })
    // the record is changed again in the meantime: what is on the wire must not be
    r.replica.write([patch('n1', { v: 2 })])
    expect(r.replica.status().pending).toBe(2)
    await settle(1_000)
    const [first, second] = r.wire.pushes
    const op = JSON.stringify(sent(r.wire)[0].ops[0])
    expect(first).toContain(op)
    expect(second).toContain(op)
    expect(sent(r.wire)[1].ops.map((o) => [o.id, (o.data as Fields).v])).toEqual([['n1', 1], ['n1', 2]])
    // the server knew the first by its id and did not apply it twice
    expect(r.server.applied.map((o) => (o.data as Fields).v)).toEqual([1, 2])
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0 })
    expect(all(r)).toEqual(r.server.shown())
  })

  it('sends again when the request never arrived, or arrived twice', async () => {
    for (const fault of ['before', 'twice'] as const) {
      const r = await synced()
      r.wire.deaf = true
      r.wire.fail(fault, 'push')
      r.replica.write([put('n1', { v: 1 }), put('n2', { v: 1 })])
      await settle(2_000)
      expect(r.server.applied.map((o) => o.id)).toEqual(['n1', 'n2'])
      expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0 })
      expect(all(r)).toEqual(r.server.shown())
      if (fault === 'before') expect(r.wire.pushes[1]).toBe(r.wire.pushes[0])
      else expect(r.wire.pushes).toHaveLength(1)
    }
  })

  it('queues a change made while its record is on the wire behind the one that is', async () => {
    const r = await synced()
    const release = r.wire.hold()
    r.replica.write([put('n1', { v: 1 })])
    await settle(30)
    expect(r.wire.pushes).toHaveLength(1)
    r.replica.write([patch('n1', { v: 2 }), put('n2', { v: 1 })])
    expect(r.replica.status().pending).toBe(3)
    release()
    await settle()
    // what was on the wire went as it was; the rest followed in the same round trip
    expect(sent(r.wire).map((p) => p.ops.map((o) => [o.id, (o.data as Fields).v]))).toEqual([[['n1', 1]], [['n1', 2], ['n2', 1]]])
    expect(r.server.shown()).toMatchObject({ 'nodes/n1': { v: 2 }, 'nodes/n2': { v: 1 } })
    expect(all(r)).toEqual(r.server.shown())
  })

  it('sends at most so many changes at a time, and all of them in one go', async () => {
    const r = await synced({ config: { pushBatch: 2 } })
    const mark = r.wire.calls.length
    r.replica.write(['a', 'b', 'c', 'd', 'e'].map((id) => put(id, { v: 1 })))
    await settle(25)
    expect(sent(r.wire).map((p) => p.ops.map((o) => o.id))).toEqual([['a', 'b'], ['c', 'd'], ['e']])
    expect(kinds(r.wire, mark)).toBe('push push push pull')
    expect(r.server.applied.map((o) => o.id)).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  it('keeps its own setting where the one it is given is no setting at all', async () => {
    const r = await synced({ config: { pushBatch: undefined, pushBytes: NaN, flushDebounce: -5, retryInitial: Infinity, pullLimit: '2' as unknown as number } })
    r.replica.write(['a', 'b', 'c'].map((id) => put(id, { v: 1 })))
    await settle(24)
    expect(r.wire.pushes).toHaveLength(0)
    await settle(1)
    // all three in one push, after the usual wait
    expect(sent(r.wire).map((p) => p.ops.map((o) => o.id))).toEqual([['a', 'b', 'c']])
    r.wire.cut()
    r.replica.write([put('d', { v: 1 })])
    await settle(25)
    const before = r.wire.pushes.length
    await settle(1_000)
    expect(r.wire.pushes).toHaveLength(before + 1)
  })

  it('sends at most so many bytes at a time, but always something', async () => {
    const budget = 600
    const r = await synced({ config: { pushBytes: budget } })
    const ids = ['a', 'b', 'c', 'big', 'd', 'e', 'f', 'g']
    r.replica.write(ids.map((id) => put(id, { text: id === 'big' ? 'x'.repeat(2_000) : `naïve ☃ ${id}` })))
    await settle()
    const size = (op: unknown) => new TextEncoder().encode(JSON.stringify(op)).length
    const batches = sent(r.wire).map((p) => p.ops)
    // in order, nothing left out, nothing twice
    expect(batches.flat().map((o) => o.id)).toEqual(ids)
    for (const ops of batches) expect(ops.length === 1 || ops.reduce((n, o) => n + size(o), 0) <= budget).toBe(true)
    // the budget is used: several small changes share a push, and none is sent alone that would have fitted with the one before it
    expect(batches[0].length).toBeGreaterThan(1)
    for (let i = 1; i < batches.length; i++) expect(batches[i - 1].reduce((n, o) => n + size(o), 0) + size(batches[i][0])).toBeGreaterThan(budget)
    // one change over the budget goes alone
    expect(batches.find((ops) => ops[0].id === 'big')).toHaveLength(1)
    expect(all(r)).toEqual(r.server.shown())
  })

  it('takes a push that settles nothing for an outage, and does not send it round and round', async () => {
    const r = await synced()
    const real = r.server.push.bind(r.server)
    r.server.push = () => ({ generation: 1, outcomes: [] })
    r.replica.write([put('n1', { v: 1 })])
    await settle(30)
    expect(r.wire.pushes).toHaveLength(1)
    expect(r.replica.status()).toMatchObject({ phase: 'offline', pending: 1 })
    await settle(1_000)
    expect(r.wire.pushes).toHaveLength(2)
    await settle(2_000)
    expect(r.wire.pushes).toHaveLength(3)
    // every one of them the same
    expect(new Set(r.wire.pushes).size).toBe(1)
    r.server.push = real
    await settle(4_000)
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0 })
    expect(r.server.shown()['nodes/n1']).toEqual({ v: 1 })
  })

  it('does not send before the store has saved what is being sent', async () => {
    const r = await synced()
    const commit = r.store.commit.bind(r.store)
    r.store.commit = (step: StoreStep) => new Promise((done, failed) => { setTimeout(() => commit(step).then(done, failed), 500) })
    const real = r.server.push.bind(r.server)
    let heldAtSend: boolean[] = []
    r.server.push = (req) => {
      heldAtSend = r.store.image().ops.map((q) => q.frozen)
      return real(req)
    }
    r.replica.write([put('n1', { v: 1 })])
    // the change is saved by 500 ms, and that it is about to be sent by 1000 ms
    await settle(999)
    expect(r.wire.pushes).toHaveLength(0)
    await settle(1)
    expect(r.wire.pushes).toHaveLength(1)
    expect(heldAtSend).toEqual([true])
    await settle(5_000)
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0, durable: true })
  })
})

describe('what the server makes of a change', () => {
  it('is said when it is turned down, and the record put back as the server has it', async () => {
    const r = await synced()
    r.server.validate = (op) => (op.id === 'bad' ? 'not allowed here' : null)
    const mark = r.wire.calls.length, seen = r.events.length
    r.replica.write([put('bad', { v: 1 }), put('good', { v: 1 }), patch('seed', { x: 7 })])
    await settle()
    expect(r.events.filter((e) => e.type === 'refused')).toEqual([{ type: 'refused', collection: 'nodes', id: 'bad', kind: 'put', reason: 'not allowed here' }])
    // a snapshot repairs what the feed never would: the refused record is not in it
    expect(kinds(r.wire, mark)).toBe('push snapshot pull')
    expect(r.replica.get('nodes', 'bad')).toBeUndefined()
    expect(changedEvents(r.events, seen)).toEqual([{ type: 'changed', changes: [{ collection: 'nodes', id: 'bad', before: { v: 1 }, after: null }] }])
    expect(all(r)).toEqual(r.server.shown())
    expect(all(r)).toEqual({ 'nodes/seed': { name: 'seed', x: 7 }, 'nodes/good': { v: 1 } })
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0 })
    await r.replica.flushed()
    expect(r.store.image().repairPending).toBe(false)
  })

  it('leaves a repair owed across a restart, if it could not be made', async () => {
    const first = await synced()
    first.wire.deaf = true
    first.server.validate = () => 'no'
    first.wire.fail('before', 'snapshot')
    first.replica.write([put('bad', { v: 1 })])
    await settle()
    expect(first.replica.status()).toMatchObject({ phase: 'offline', pending: 0 })
    expect(first.replica.get('nodes', 'bad')).toEqual({ v: 1 })
    await first.replica.flushed()
    const image = first.store.image()
    expect(image.repairPending).toBe(true)
    await first.replica.close()
    // the next session repairs before anything else, although its place in the feed says it has nothing to fetch
    const r = await synced({ server: first.server, image })
    expect(r.wire.calls[0].kind).toBe('snapshot')
    expect(r.replica.get('nodes', 'bad')).toBeUndefined()
    expect(all(r)).toEqual(r.server.shown())
    await r.replica.flushed()
    expect(r.store.image().repairPending).toBe(false)
  })

  it('is said when it lost to a deletion, and the record goes', async () => {
    const r = await synced()
    r.server.resurrect = false
    r.wire.deaf = true
    r.server.seed('nodes', 'seed', null, 50, true)
    const seen = r.events.length
    r.replica.write([patch('seed', { name: 'renamed' })])
    await settle()
    expect(r.events.filter((e) => e.type === 'refused')).toEqual([{ type: 'refused', collection: 'nodes', id: 'seed', kind: 'put', reason: 'tombstone-wins' }])
    expect(r.replica.get('nodes', 'seed')).toBeUndefined()
    expect(changedEvents(r.events, seen)).toEqual([{ type: 'changed', changes: [{ collection: 'nodes', id: 'seed', before: { name: 'renamed', x: 0 }, after: null }] }])
    expect(all(r)).toEqual(r.server.shown())
  })

  it('calls for a repair when it was applied at a place the replica has already read past', async () => {
    const r = await synced()
    const real = r.server.push.bind(r.server)
    r.server.push = (req) => {
      const answer = real(req)
      return { ...answer, outcomes: answer.outcomes.map((o) => ({ opId: o.opId, result: { kind: 'applied' as const, seq: 1 } })) }
    }
    const mark = r.wire.calls.length
    r.replica.write([put('n1', { v: 1 })])
    await settle()
    expect(kinds(r.wire, mark)).toBe('push snapshot pull')
    expect(all(r)).toEqual(r.server.shown())
  })

  it('does not wedge the replica when the answer is nonsense', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await synced()
    const real = r.server.push.bind(r.server)
    r.server.push = () => ({ generation: 1, outcomes: null }) as never
    r.replica.write([put('n1', { v: 1 })])
    await settle()
    expect(said).toHaveBeenCalledTimes(1)
    expect(r.replica.status()).toMatchObject({ phase: 'offline', pending: 1 })
    r.server.push = real
    await settle(1_000)
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0 })
    expect(all(r)).toEqual(r.server.shown())
  })
})

describe('reading the feed', () => {
  it('fetches what it is told has changed', async () => {
    const r = await synced()
    const mark = r.wire.calls.length, seen = r.events.length
    r.server.seed('nodes', 'other', { v: 1, _f: { v: 60 } }, 60)
    await settle()
    expect(kinds(r.wire, mark)).toBe('pull')
    expect(r.wire.calls[mark].since).toBe(1)
    expect(r.replica.get('nodes', 'other')).toEqual({ v: 1 })
    expect(changedEvents(r.events, seen)).toEqual([{ type: 'changed', changes: [{ collection: 'nodes', id: 'other', before: null, after: { v: 1 } }] }])
    expect(r.replica.status()).toMatchObject({ phase: 'synced', cursor: 2 })
    // word of something it already has costs nothing
    r.wire.hear({ type: 'changed', seq: 2 })
    r.wire.hear({ type: 'changed', seq: 1 })
    await settle()
    expect(kinds(r.wire, mark)).toBe('pull')
  })

  it('reads a page at a time, each page one step for the store and one event for the app', async () => {
    const r = await synced({ config: { pullLimit: 2 } })
    r.wire.deaf = true
    for (let i = 1; i <= 5; i++) r.server.seed('nodes', `n${i}`, { v: i }, 100 + i)
    const mark = r.wire.calls.length, seen = r.events.length, kept = r.store.commits
    await r.replica.syncNow()
    expect(kinds(r.wire, mark)).toBe('pull pull pull')
    expect(r.wire.calls.slice(mark).map((c) => c.since)).toEqual([1, 3, 5])
    expect(changedEvents(r.events, seen).map((e) => (e.type === 'changed' ? e.changes.map((c) => c.id) : []))).toEqual([['n1', 'n2'], ['n3', 'n4'], ['n5']])
    expect(r.replica.status()).toMatchObject({ phase: 'synced', cursor: 6 })
    await r.replica.flushed()
    expect(r.store.commits - kept).toBe(3)
    expect(r.store.image()).toMatchObject({ cursor: 6 })
    expect(r.store.image().rows).toHaveLength(6)
    expect(all(r)).toEqual(r.server.shown())
  })

  it('shows a deletion made elsewhere', async () => {
    const r = await synced()
    const seen = r.events.length
    r.server.seed('nodes', 'seed', null, 70, true)
    await settle()
    expect(r.replica.get('nodes', 'seed')).toBeUndefined()
    expect(r.replica.list('nodes')).toEqual([])
    expect(changedEvents(r.events, seen)).toEqual([{ type: 'changed', changes: [{ collection: 'nodes', id: 'seed', before: { name: 'seed', x: 0 }, after: null }] }])
  })

  it('says nothing of a record that came again looking the same', async () => {
    const r = await synced()
    const seen = r.events.length
    r.server.seed('nodes', 'seed', { x: 0, name: 'seed', _f: { name: 9, x: 9 } }, 9)
    await settle()
    expect(changedEvents(r.events, seen)).toEqual([])
    expect(r.replica.status().cursor).toBe(2)
  })

  it('catches up by itself when nothing told it to', async () => {
    const r = await synced({ config: { reconcileInterval: 60_000 } })
    r.wire.deaf = true
    r.server.seed('nodes', 'quiet', { v: 1 }, 60)
    await settle(59_800)
    expect(r.replica.get('nodes', 'quiet')).toBeUndefined()
    await settle(200)
    expect(r.replica.get('nodes', 'quiet')).toEqual({ v: 1 })
  })

  it('does not start a second round trip from the timer while one is under way', async () => {
    const r = await synced({ config: { reconcileInterval: 60_000 } })
    const release = r.wire.hold()
    const mark = r.wire.calls.length
    const done = r.replica.syncNow()
    await settle(120_000)
    expect(kinds(r.wire, mark)).toBe('pull')
    release()
    await done
    await settle()
    expect(kinds(r.wire, mark)).toBe('pull')
  })

  it('takes a page that says there is more, and moves nothing, for an outage', async () => {
    const r = await synced()
    const real = r.server.pull.bind(r.server)
    r.server.pull = (since) => ({ generation: 1, changes: [], cursor: since, hasMore: true })
    const mark = r.wire.calls.length
    await r.replica.syncNow()
    expect(kinds(r.wire, mark)).toBe('pull')
    expect(r.replica.status().phase).toBe('offline')
    r.server.pull = real
    await settle(1_000)
    expect(r.replica.status().phase).toBe('synced')
  })

  it('takes a page it cannot store for an outage, and keeps nothing of it', async () => {
    const r = await synced()
    const real = r.server.pull.bind(r.server)
    r.server.pull = () => ({ generation: 1, changes: [{ collection: 'nodes', id: 'fine', data: {}, updatedAt: 1, seq: 9 }, { id: 'no collection' } as never], cursor: 9, hasMore: false })
    await r.replica.syncNow()
    expect(r.replica.status()).toMatchObject({ phase: 'offline', cursor: 1 })
    expect(r.replica.get('nodes', 'fine')).toBeUndefined()
    r.server.pull = real
    await settle(1_000)
    expect(r.replica.status()).toMatchObject({ phase: 'synced', cursor: 1 })
  })

  it('takes a snapshot it cannot store for an outage too', async () => {
    const server = workspace()
    const real = server.snapshot.bind(server)
    server.snapshot = () => ({ generation: 1, cursor: 1, records: [{ collection: 'nodes' } as never] })
    const r = await synced({ server })
    expect(r.replica.status()).toMatchObject({ phase: 'offline', generation: 0 })
    server.snapshot = real
    await settle(1_000)
    expect(r.replica.status()).toMatchObject({ phase: 'synced', generation: 1 })
    expect(all(r)).toEqual(server.shown())
  })
})

describe('a change from elsewhere meeting one that is queued here', () => {
  /** A replica in step, then a change made elsewhere that it has not heard of, and a pull for it held on the wire. */
  async function meeting(elsewhere: (server: FakeServer) => void) {
    const server = new FakeServer()
    server.seed('nodes', 'n1', { name: 'base', x: 1, _f: { name: 10, x: 10 } }, 10)
    const r = await synced({ server })
    r.wire.deaf = true
    elsewhere(server)
    const release = r.wire.hold()
    const pulled = r.replica.syncNow()
    await settle(0)
    return { r, server, release, pulled }
  }

  it('merges the two field by field, shows the merge, and sends it', async () => {
    const { r, server, release, pulled } = await meeting((s) => s.seed('nodes', 'n1', { name: 'base', x: 2, _f: { name: 10, x: 20 } }, 20))
    // the change is made while the pull is on the wire: queued, and not yet sent
    r.replica.write([patch('n1', { name: 'mine' })])
    const seen = r.events.length
    release()
    await pulled
    expect(r.replica.get('nodes', 'n1')).toEqual({ name: 'mine', x: 2 })
    // only what came from elsewhere is reported
    expect(changedEvents(r.events, seen)).toEqual([{ type: 'changed', changes: [{ collection: 'nodes', id: 'n1', before: { name: 'mine', x: 1 }, after: { name: 'mine', x: 2 } }] }])
    expect(r.replica.status().pending).toBe(1)
    await settle()
    // what it showed is what it sent, and what the server made of it
    expect(sent(r.wire)).toHaveLength(1)
    expect(sent(r.wire)[0].ops[0].data).toMatchObject({ name: 'mine', x: 2, _f: { x: 20 } })
    expect(server.shown()).toEqual({ 'nodes/n1': { name: 'mine', x: 2 } })
    expect(all(r)).toEqual(server.shown())
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0 })
  })

  it('lets the later change to the same field win, here as on the server', async () => {
    const later = (T0 + 3_600_000) * PER_MS
    const { r, server, release, pulled } = await meeting((s) => s.seed('nodes', 'n1', { name: 'theirs, later', x: 1, _f: { name: later, x: 10 } }, later))
    r.replica.write([patch('n1', { name: 'mine, earlier', x: 5 })])
    release()
    await pulled
    expect(r.replica.get('nodes', 'n1')).toEqual({ name: 'theirs, later', x: 5 })
    await settle()
    expect(server.shown()).toEqual({ 'nodes/n1': { name: 'theirs, later', x: 5 } })
    expect(all(r)).toEqual(server.shown())
  })

  it('shows a deletion from elsewhere over the queued change, which then brings the record back', async () => {
    const { r, server, release, pulled } = await meeting((s) => s.seed('nodes', 'n1', null, 20, true))
    r.replica.write([patch('n1', { name: 'mine' })])
    const seen = r.events.length
    release()
    await pulled
    expect(r.replica.get('nodes', 'n1')).toBeUndefined()
    expect(r.replica.status().pending).toBe(1)
    await settle()
    // the change was made after the deletion, and this server lets such a change make the record again
    expect(server.shown()).toEqual({ 'nodes/n1': { name: 'mine', x: 1 } })
    expect(all(r)).toEqual(server.shown())
    expect(changedEvents(r.events, seen).flatMap((e) => (e.type === 'changed' ? e.changes : []))).toEqual([
      { collection: 'nodes', id: 'n1', before: { name: 'mine', x: 1 }, after: null },
      { collection: 'nodes', id: 'n1', before: null, after: { name: 'mine', x: 1 } },
    ])
  })

  it('or, on a server where deletions are final, is told so and stays without it', async () => {
    const { r, server, release, pulled } = await meeting((s) => s.seed('nodes', 'n1', null, 20, true))
    server.resurrect = false
    r.replica.write([patch('n1', { name: 'mine' })])
    release()
    await pulled
    await settle()
    expect(r.events.filter((e) => e.type === 'refused')).toHaveLength(1)
    expect(server.shown()).toEqual({})
    expect(all(r)).toEqual({})
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0 })
  })

  it('keeps a queued deletion: the record does not come back because someone else changed it', async () => {
    const { r, server, release, pulled } = await meeting((s) => s.seed('nodes', 'n1', { name: 'theirs', x: 1, _f: { name: 20, x: 10 } }, 20))
    r.replica.write([del('n1')])
    const seen = r.events.length
    release()
    await pulled
    expect(r.replica.get('nodes', 'n1')).toBeUndefined()
    expect(changedEvents(r.events, seen)).toEqual([])
    await settle()
    expect(server.shown()).toEqual({})
    expect(all(r)).toEqual({})
  })
})

describe('a workspace that was replaced on the server', () => {
  const restored: { collection: string; id: string; data: Json; updatedAt: number }[] = [{ collection: 'nodes', id: 'seed', data: { name: 'restored', x: 0, _f: { name: 50, x: 1 } }, updatedAt: 50 }, { collection: 'nodes', id: 'old', data: { v: 9 }, updatedAt: 40 }]

  it('is taken whole when the server says so, as one change', async () => {
    const r = await synced()
    r.replica.write([put('mine', { v: 1 })])
    await settle()
    const mark = r.wire.calls.length, seen = r.events.length
    r.server.restore(restored)
    await settle()
    expect(kinds(r.wire, mark)).toBe('snapshot pull')
    expect(r.replica.status()).toMatchObject({ phase: 'synced', generation: 2, cursor: r.server.seq })
    expect(all(r)).toEqual(r.server.shown())
    const events = changedEvents(r.events, seen)
    expect(events).toHaveLength(1)
    expect(events[0].type === 'changed' && [...events[0].changes].sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { collection: 'nodes', id: 'mine', before: { v: 1 }, after: null },
      { collection: 'nodes', id: 'old', before: null, after: { v: 9 } },
      { collection: 'nodes', id: 'seed', before: { name: 'seed', x: 0 }, after: { name: 'restored', x: 0 } },
    ])
    await r.replica.flushed()
    expect(r.store.image()).toMatchObject({ generation: 2, cursor: r.server.seq })
    expect(r.store.image().rows).toHaveLength(2)
    // word of the generation it is already on costs nothing
    r.wire.hear({ type: 'generationChanged', generation: 2 })
    await settle()
    expect(kinds(r.wire, mark)).toBe('snapshot pull')
  })

  it('is found by a refused push, and what was queued goes to the new one in the same round trip', async () => {
    const r = await synced()
    r.wire.deaf = true
    r.server.restore(restored)
    const mark = r.wire.calls.length
    r.replica.write([put('mine', { v: 1 }), patch('seed', { x: 7 })])
    await settle()
    expect(kinds(r.wire, mark)).toBe('push snapshot push pull')
    const [refused, taken] = sent(r.wire)
    expect(refused.generation).toBe(1)
    // the same changes under the same ids: only the generation they are for has moved
    expect(taken).toEqual({ ...refused, generation: 2, ops: refused.ops.map((o) => ({ ...o, generation: 2 })) })
    expect(r.server.applied.map((o) => [o.id, o.generation])).toEqual([['mine', 2], ['seed', 2]])
    // each field of the restored record went to whoever changed it last
    expect(r.server.shown()).toEqual({ 'nodes/seed': { name: 'restored', x: 7 }, 'nodes/old': { v: 9 }, 'nodes/mine': { v: 1 } })
    expect(all(r)).toEqual(r.server.shown())
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0, generation: 2 })
  })

  it('is taken at the next try, if the snapshot could not be had at this one', async () => {
    const r = await synced()
    r.wire.deaf = true
    r.server.restore(restored)
    r.wire.fail('before', 'snapshot')
    const mark = r.wire.calls.length
    r.replica.write([put('mine', { v: 1 })])
    await settle(30)
    expect(kinds(r.wire, mark)).toBe('push snapshot')
    expect(r.replica.status()).toMatchObject({ phase: 'offline', pending: 1, generation: 1 })
    await settle(1_000)
    expect(kinds(r.wire, mark)).toBe('push snapshot push snapshot push pull')
    expect(all(r)).toEqual(r.server.shown())
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0, generation: 2 })
  })

  it('is found by the feed, when there was nothing to push', async () => {
    const r = await synced()
    r.wire.deaf = true
    r.server.restore(restored)
    const mark = r.wire.calls.length
    await r.replica.syncNow()
    expect(kinds(r.wire, mark)).toBe('pull snapshot')
    expect(all(r)).toEqual(r.server.shown())
    expect(r.replica.status().generation).toBe(2)
  })

  it('is found by a refused pull', async () => {
    const r = await synced()
    r.wire.deaf = true
    const real = r.server.pull.bind(r.server)
    r.server.pull = () => { throw new TransportError({ kind: 'stale', generation: 2 }) }
    r.server.restore(restored)
    const mark = r.wire.calls.length
    await r.replica.syncNow()
    expect(kinds(r.wire, mark)).toBe('pull snapshot')
    expect(all(r)).toEqual(r.server.shown())
    r.server.pull = real
  })

  it('restamps a change that had already been sent, and changes nothing else of it', async () => {
    const r = await synced()
    r.wire.deaf = true
    r.wire.fail('before', 'push')
    r.replica.write([patch('seed', { x: 'mine' })])
    await settle(30)
    // sent once and lost on the way: from here on it may only go as it is
    r.server.restore(restored)
    const seen = r.events.length
    await settle(1_000)
    const [first, again, taken] = sent(r.wire)
    expect(again).toEqual(first)
    expect(taken.ops).toEqual([{ ...first.ops[0], generation: 2 }])
    // while it waited, the replica went on showing it over the restored record; the server then merged the two by field
    expect(r.server.shown()['nodes/seed']).toEqual({ name: 'restored', x: 'mine' })
    expect(all(r)).toEqual(r.server.shown())
    const changes = changedEvents(r.events, seen).flatMap((e) => (e.type === 'changed' ? e.changes : []))
    expect(changes.filter((c) => c.id === 'seed')).toEqual([{ collection: 'nodes', id: 'seed', before: { name: 'seed', x: 'mine' }, after: { name: 'restored', x: 'mine' } }])
  })

  it('never goes back to a snapshot older than what it has', async () => {
    for (const old of [{ generation: 1, cursor: 0 }, { generation: 0, cursor: 99 }]) {
      const r = await synced()
      r.server.seed('nodes', 'second', { v: 1 }, 60)
      await settle()
      const real = r.server.snapshot.bind(r.server)
      r.server.snapshot = () => ({ ...old, records: [] })
      r.server.validate = () => 'no'
      const mark = r.wire.calls.length
      r.replica.write([put('bad', { v: 1 })])
      await settle()
      // the repair was asked for, the answer was not taken, and the replica did not go on asking
      expect(kinds(r.wire, mark)).toBe('push snapshot pull')
      expect(r.replica.status()).toMatchObject({ phase: 'synced', generation: 1, cursor: 2 })
      expect(r.replica.get('nodes', 'second')).toEqual({ v: 1 })
      r.server.snapshot = real
    }
  })

  it('gives up for now on a server that cannot say which generation it is on', async () => {
    const r = await synced()
    const real = r.server.push.bind(r.server)
    r.server.push = () => { throw new TransportError({ kind: 'stale', generation: 9 }) }
    const mark = r.wire.calls.length
    r.replica.write([put('n1', { v: 1 })])
    await settle(30)
    expect(kinds(r.wire, mark)).toBe('push snapshot push snapshot push snapshot push')
    expect(r.replica.status()).toMatchObject({ phase: 'offline', pending: 1 })
    r.server.push = real
    await settle(1_000)
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0 })
    expect(all(r)).toEqual(r.server.shown())
  })
})

describe('an outage', () => {
  it('is tried again further and further apart, up to a limit, and is over as soon as the stream opens', async () => {
    const r = await synced({ config: { retryInitial: 1_000, retryMax: 8_000 } })
    r.wire.cut()
    const seen = r.events.length
    r.replica.write([put('n1', { v: 1 })])
    await settle(25)
    expect(r.wire.pushes).toHaveLength(1)
    for (const wait of [1_000, 2_000, 4_000, 8_000, 8_000]) {
      const before = r.wire.pushes.length
      await settle(wait - 1)
      expect(r.wire.pushes).toHaveLength(before)
      await settle(1)
      expect(r.wire.pushes).toHaveLength(before + 1)
    }
    // one thing is said for the whole of it
    expect(phases(r.events, seen)).toEqual(['syncing', 'offline'])
    expect(r.replica.get('nodes', 'n1')).toEqual({ v: 1 })
    r.wire.mend()
    await settle(0)
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0 })
    expect(r.server.shown()['nodes/n1']).toEqual({ v: 1 })
    // and the next outage starts from the short wait again
    r.wire.cut()
    r.replica.write([put('n2', { v: 1 })])
    await settle(25)
    const before = r.wire.pushes.length
    await settle(999)
    expect(r.wire.pushes).toHaveLength(before)
    await settle(1)
    expect(r.wire.pushes).toHaveLength(before + 1)
  })

  it('ends by itself when the server is back, with nothing to send and nothing said', async () => {
    const r = await synced()
    r.wire.cut()
    await r.replica.syncNow()
    expect(r.replica.status().phase).toBe('offline')
    r.wire.down = false
    r.wire.deaf = true
    r.server.seed('nodes', 'while-away', { v: 1 }, 50)
    await settle(999)
    expect(r.replica.status().phase).toBe('offline')
    await settle(1)
    expect(r.replica.status().phase).toBe('synced')
    expect(r.replica.get('nodes', 'while-away')).toEqual({ v: 1 })
  })

  it('keeps taking changes, and sends them all when it is over', async () => {
    const r = await synced()
    r.wire.cut()
    for (let i = 0; i < 20; i++) {
      r.replica.write([put(`n${i % 5}`, { v: i }), patch('seed', { x: i })])
      await settle(700)
    }
    expect(r.replica.status()).toMatchObject({ phase: 'offline' })
    expect(r.server.applied).toHaveLength(0)
    r.wire.mend()
    await settle()
    expect(all(r)).toEqual(r.server.shown())
    expect(r.server.shown()['nodes/seed']).toEqual({ name: 'seed', x: 19 })
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0 })
  })

  it('is said to be a refused token when it is one, and tried again only at the slowest rate', async () => {
    const r = await synced()
    r.wire.denied = true
    r.replica.write([put('n1', { v: 1 })])
    await settle(25)
    expect(r.replica.status()).toMatchObject({ phase: 'unauthorized', pending: 1 })
    expect(r.wire.pushes).toHaveLength(1)
    await settle(29_999)
    expect(r.wire.pushes).toHaveLength(1)
    await settle(1)
    expect(r.wire.pushes).toHaveLength(2)
    r.wire.denied = false
    await settle(30_000)
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0 })
    // an ordinary failure after that is an ordinary outage again
    r.wire.cut()
    await r.replica.syncNow()
    expect(r.replica.status().phase).toBe('offline')
  })

  it('is what any failure of the transport is taken for, whatever it throws', async () => {
    const r = await synced()
    const pull = r.wire.pull.bind(r.wire)
    for (const thrown of [new Error('boom'), 'just text', null, { kind: 'stale' }]) {
      r.wire.pull = () => Promise.reject(thrown)
      await r.replica.syncNow()
      expect(r.replica.status().phase).toBe('offline')
      r.wire.pull = pull
      await r.replica.syncNow()
      expect(r.replica.status().phase).toBe('synced')
    }
  })

  it('lets go of whoever asked for a round trip, whichever way it went', async () => {
    const r = await synced()
    r.wire.cut()
    await r.replica.syncNow()
    expect(r.replica.status().phase).toBe('offline')
    r.wire.down = false
    const mark = r.wire.calls.length
    // asked for twice at once: two round trips, one after the other
    await Promise.all([r.replica.syncNow(), r.replica.syncNow()])
    expect(kinds(r.wire, mark)).toBe('pull pull')
    expect(r.replica.status().phase).toBe('synced')
    expect(r.replica.status().syncedAt).toBe(Date.now())
  })
})

describe('a replica that may only read', () => {
  it('takes no changes and pushes nothing, and still follows the server', async () => {
    const r = await synced({ readOnly: true })
    expect(r.replica.write([put('n1', { v: 1 })])).toBe(false)
    expect(r.replica.get('nodes', 'n1')).toBeUndefined()
    r.server.seed('nodes', 'other', { v: 1 }, 60)
    await settle()
    expect(r.replica.get('nodes', 'other')).toEqual({ v: 1 })
    r.server.restore([{ collection: 'nodes', id: 'restored', data: { v: 2 }, updatedAt: 70 }])
    await settle()
    expect(all(r)).toEqual({ 'nodes/restored': { v: 2 } })
    expect(r.wire.pushes).toEqual([])
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0, generation: 2 })
  })

  it('leaves alone what an earlier session queued, and goes on showing it', async () => {
    const earlier = await synced()
    earlier.wire.deaf = true
    earlier.wire.fail('before', 'push')
    earlier.replica.write([patch('seed', { name: 'mine, sent' }), put('n1', { v: 1 })])
    await settle(30)
    await earlier.replica.flushed()
    const image = earlier.store.image()
    expect(image.ops.map((q) => q.frozen)).toEqual([true, true])
    await earlier.replica.close()
    const r = await synced({ server: earlier.server, image, readOnly: true })
    earlier.server.seed('nodes', 'seed', { name: 'theirs', x: 3, _f: { name: 90, x: 90 } }, 90)
    await settle(60_000)
    expect(r.wire.pushes).toEqual([])
    expect(r.replica.status().pending).toBe(2)
    // a change that was sent is shown as it was sent, until its answer comes
    expect(r.replica.get('nodes', 'seed')).toEqual({ name: 'mine, sent', x: 0 })
    expect(r.replica.get('nodes', 'n1')).toEqual({ v: 1 })
    expect(r.replica.status().cursor).toBe(2)
  })
})

describe('whoever listens', () => {
  it('may write from inside an event, and everyone hears the events in the order they happened', async () => {
    const r = await synced()
    const order: string[] = []
    r.replica.subscribe((e) => {
      if (e.type === 'status') return void order.push(`a:status:${e.status.pending}`)
      if (e.type !== 'changed' || !e.changes.some((c) => c.id === 'remote')) return
      order.push('a:changed')
      // the replica already shows what the event says, and takes a change on top of it
      expect(r.replica.get('nodes', 'remote')).toEqual({ v: 1 })
      expect(r.replica.write([put('derived', { from: 'remote' })])).toBe(true)
      expect(r.replica.get('nodes', 'derived')).toEqual({ from: 'remote' })
      order.push('a:wrote')
    })
    r.replica.subscribe((e) => order.push(e.type === 'status' ? `b:status:${e.status.pending}` : `b:${e.type}`))
    r.server.seed('nodes', 'remote', { v: 1 }, 60)
    await settle()
    const at = order.indexOf('a:changed')
    // the second listener hears of the change before it hears of what the first one did about it
    expect(order.slice(at, at + 5)).toEqual(['a:changed', 'a:wrote', 'b:changed', 'a:status:1', 'b:status:1'])
    expect(r.server.shown()['nodes/derived']).toEqual({ from: 'remote' })
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0 })
    expect(all(r)).toEqual(r.server.shown())
  })

  it('may write as a round trip ends, and the change is not forgotten', async () => {
    const r = await synced()
    let answered = false
    r.replica.subscribe((e) => {
      if (answered || e.type !== 'status' || e.status.phase !== 'synced' || !r.replica.get('nodes', 'remote')) return
      answered = true
      r.replica.write([put('late', { v: 1 })])
    })
    r.server.seed('nodes', 'remote', { v: 1 }, 60)
    await settle()
    expect(answered).toBe(true)
    expect(r.server.shown()['nodes/late']).toEqual({ v: 1 })
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0 })
  })

  it('cannot stop the replica, or the other listeners, by throwing', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await synced()
    const heard: string[] = []
    r.replica.subscribe(() => { throw new Error('a listener that is wrong') })
    r.replica.subscribe((e) => heard.push(e.type))
    r.server.seed('nodes', 'remote', { v: 1 }, 60)
    await settle()
    expect(heard).toContain('changed')
    expect(said).toHaveBeenCalled()
    expect(r.replica.status().phase).toBe('synced')
    expect(r.replica.get('nodes', 'remote')).toEqual({ v: 1 })
  })

  it('hears nothing more once it has stopped listening', async () => {
    const r = await synced()
    const heard: string[] = []
    const stop = r.replica.subscribe((e) => heard.push(e.type))
    stop()
    stop()
    r.replica.write([put('n1', { v: 1 })])
    await settle()
    expect(heard).toEqual([])
  })

  it('may stop listening, or close the replica, from inside an event', async () => {
    const r = await synced()
    const heard: string[] = []
    const stop = r.replica.subscribe((e) => {
      heard.push(e.type === 'status' ? e.status.phase : e.type)
      if (e.type === 'changed') void r.replica.close()
    })
    r.server.seed('nodes', 'remote', { v: 1 }, 60)
    await settle()
    // the last thing it hears is that the replica is closed
    expect(heard[heard.length - 1]).toBe('closed')
    expect(heard.filter((h) => h === 'closed')).toHaveLength(1)
    stop()
  })
})

describe('the store', () => {
  it('failing is said once; the replica carries on from memory and asks the store for nothing more', async () => {
    const r = await synced()
    const kept = r.store.commits, seen = r.events.length
    r.store.failing = true
    r.replica.write([put('n1', { v: 1 })])
    await settle()
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0, durable: false })
    expect(r.server.shown()['nodes/n1']).toEqual({ v: 1 })
    const durable = r.events.slice(seen).flatMap((e) => (e.type === 'status' ? [e.status.durable] : []))
    // true up to one point, false from there on
    expect(durable.join(',')).toMatch(/^(true,)*(false,)*false$/)
    // the store works again; it is too late: what it holds has a hole in it
    r.store.failing = false
    r.replica.write([put('n2', { v: 1 })])
    r.server.seed('nodes', 'other', { v: 1 }, 60)
    await settle()
    expect(r.store.commits).toBe(kept)
    expect(all(r)).toEqual(r.server.shown())
    expect(Object.keys(all(r)).sort()).toEqual(['nodes/n1', 'nodes/n2', 'nodes/other', 'nodes/seed'])
    expect(r.replica.status().durable).toBe(false)
    await r.replica.flushed()
  })

  it('failing with a change queued: the change goes under an id the store has never seen', async () => {
    const r = await synced()
    r.replica.write([put('n1', { v: 1 })])
    await r.replica.flushed()
    const [held] = r.store.image().ops
    expect(held.frozen).toBe(false)
    // the store has the change as "never sent", and from here on can be told nothing
    r.store.failing = true
    r.replica.write([patch('n1', { v: 2 })])
    await settle()
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0, durable: false })
    const [op] = sent(r.wire)[0].ops
    expect(op.opId).not.toBe(held.op.opId)
    expect((op.data as Fields).v).toBe(2)
    // a later session starts from that store, and sends what it finds there under the id it finds it under
    const image = r.store.image()
    await r.replica.close()
    const next = await synced({ server: r.server, image })
    expect(sent(next.wire)[0].ops).toEqual([{ ...held.op }])
    // so no id has ever travelled with two different changes, and the later change stands
    const bodies = new Map<string, Set<string>>()
    for (const push of [...sent(r.wire), ...sent(next.wire)]) for (const o of push.ops) bodies.set(o.opId, (bodies.get(o.opId) ?? new Set<string>()).add(JSON.stringify(o)))
    expect(bodies.size).toBe(2)
    expect([...bodies.values()].every((seen) => seen.size === 1)).toBe(true)
    expect(next.server.shown()['nodes/n1']).toEqual({ v: 2 })
    expect(all(next)).toEqual(next.server.shown())
  })

  it('failing just as a change is being sent: the change is chosen again, under a new id, and goes', async () => {
    const r = await synced()
    r.replica.write([put('n1', { v: 1 }), put('n2', { v: 1 })])
    await r.replica.flushed()
    const held = r.store.image().ops.map((q) => q.op.opId)
    // the next thing the store is asked is to save that these two are about to be sent
    r.store.failing = true
    await settle()
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0, durable: false })
    expect(sent(r.wire)).toHaveLength(1)
    const ids = sent(r.wire)[0].ops.map((o) => o.opId)
    expect(ids).toHaveLength(2)
    expect(ids.some((id) => held.includes(id))).toBe(false)
    expect(r.store.image().ops.map((q) => q.frozen)).toEqual([false, false])
    expect(all(r)).toEqual(r.server.shown())
  })

  it('that never answers is given up on after half a minute, and the change goes', async () => {
    const r = await synced()
    r.store.commit = () => new Promise(() => {})
    r.replica.write([put('n1', { v: 1 })])
    await settle(29_900)
    expect(r.wire.pushes).toHaveLength(0)
    expect(r.replica.status()).toMatchObject({ pending: 1, durable: true })
    await settle(200)
    expect(r.replica.status()).toMatchObject({ phase: 'synced', pending: 0, durable: false })
    expect(r.server.shown()['nodes/n1']).toEqual({ v: 1 })
  })

  it('is given every step in the order it was made, and ends up holding what the replica holds', async () => {
    const r = await synced({ config: { pushBatch: 2, pullLimit: 2 } })
    const steps: StoreStep[] = []
    const commit = r.store.commit.bind(r.store)
    let busy = false
    r.store.commit = async (step: StoreStep) => {
      // one at a time: the next is not handed over until this one is saved
      expect(busy).toBe(false)
      busy = true
      await new Promise((done) => setTimeout(done, 3))
      await commit(step)
      steps.push(step)
      busy = false
    }
    for (let i = 0; i < 6; i++) {
      r.replica.write([put(`n${i}`, { v: i }), patch('seed', { x: i })])
      r.server.seed('nodes', `other${i}`, { v: i }, 100 + i)
      await settle(17)
    }
    await settle(2_000)
    await r.replica.flushed()
    expect(steps.length).toBeGreaterThan(10)
    expect(all(r)).toEqual(r.server.shown())
    // a replica opened on what the store holds shows the same, without asking anyone
    const again = await open({ server: r.server, image: r.store.image(), prepare: (wire) => wire.cut() })
    expect(all(again)).toEqual(all(r))
    expect(again.replica.status()).toMatchObject({ pending: 0, generation: 1, cursor: r.replica.status().cursor })
  })
})

describe('closing', () => {
  it('in the middle of a round trip ends it there: nothing more is asked, said or taken', async () => {
    const r = await synced()
    const release = r.wire.hold()
    r.replica.write([put('n1', { v: 1 })])
    await settle(30)
    expect(r.wire.pushes).toHaveLength(1)
    const waiting = r.replica.syncNow()
    const seen = r.events.length, asked = r.wire.calls.length
    const closing = r.replica.close()
    expect(r.replica.close()).toBe(closing)
    await closing
    await waiting
    expect(r.events.slice(seen)).toEqual([{ type: 'status', status: expect.objectContaining({ phase: 'closed', pending: 1 }) }])
    release()
    await settle(600_000)
    expect(r.events.length).toBe(seen + 1)
    expect(r.wire.calls.length).toBe(asked)
    expect(vi.getTimerCount()).toBe(0)
    expect(r.replica.status().phase).toBe('closed')
    expect(r.replica.write([put('n2', { v: 1 })])).toBe(false)
    await r.replica.syncNow()
    // it can still be read
    expect(r.replica.get('nodes', 'n1')).toEqual({ v: 1 })
    // what was waiting is in the store for next time, marked as sent
    expect(r.store.image().ops.map((q) => [q.op.id, q.frozen])).toEqual([['n1', true]])
    await expect(r.store.commit({})).rejects.toThrow('the store is closed')
  })

  /** Close a replica while a request of the given kind is held on the wire, then let the request through. */
  async function closedDuring(kind: 'push' | 'pull' | 'snapshot', answered: boolean) {
    let release!: () => void
    const r = await open({ prepare: (wire) => { if (kind === 'snapshot') release = wire.hold() } })
    if (kind !== 'snapshot') {
      await settle()
      r.wire.deaf = true
      r.server.seed('nodes', 'unseen', { v: 1 }, 60)
      release = r.wire.hold()
      if (kind === 'push') r.replica.write([put('n1', { v: 1 })])
      else void r.replica.syncNow()
      await settle(30)
    }
    expect(r.wire.calls[r.wire.calls.length - 1].kind).toBe(kind)
    // a transport may still hand over an answer after it was closed: it is not taken either
    if (answered) r.wire.close = () => {}
    await r.replica.close()
    const asked = r.wire.calls.length, seen = r.events.length
    release()
    await settle(60_000)
    expect(r.wire.calls.length).toBe(asked)
    expect(r.events.length).toBe(seen)
    expect(r.replica.get('nodes', 'unseen')).toBeUndefined()
    return r
  }

  it.each([true, false])('while a push is on the wire takes nothing of its answer (answer given: %s)', async (answered) => {
    const r = await closedDuring('push', answered)
    expect(r.replica.status()).toMatchObject({ phase: 'closed', pending: 1, cursor: 1 })
    expect(r.store.image().ops.map((q) => q.frozen)).toEqual([true])
  })

  it.each([true, false])('while a pull is on the wire takes nothing of its answer (answer given: %s)', async (answered) => {
    const r = await closedDuring('pull', answered)
    expect(r.replica.status()).toMatchObject({ phase: 'closed', cursor: 1 })
    expect(r.store.image().cursor).toBe(1)
  })

  it.each([true, false])('while a snapshot is on the wire takes nothing of its answer (answer given: %s)', async (answered) => {
    const r = await closedDuring('snapshot', answered)
    expect(r.replica.status()).toMatchObject({ phase: 'closed', generation: 0 })
    expect(r.replica.list('nodes')).toEqual([])
    expect(r.store.image().rows).toEqual([])
  })

  it('while the store is still saving what was about to be sent, sends nothing', async () => {
    const r = await synced()
    const commit = r.store.commit.bind(r.store)
    r.store.commit = (step: StoreStep) => new Promise((done, failed) => { setTimeout(() => commit(step).then(done, failed), 200) })
    r.replica.write([put('n1', { v: 1 })])
    // the round trip has begun, and is waiting for the store
    await settle(30)
    let closed = false
    void r.replica.close().then(() => { closed = true })
    await settle(1_000)
    expect(closed).toBe(true)
    expect(r.wire.pushes).toEqual([])
    // the store has the change down as sent, which is the safe side to be wrong on
    expect(r.store.image().ops.map((q) => q.frozen)).toEqual([true])
  })

  it('from inside an event stops whatever else was about to be said', async () => {
    const r = await synced()
    r.server.validate = () => 'no'
    const heard: string[] = []
    r.replica.subscribe((e) => {
      heard.push(e.type === 'status' ? e.status.phase : e.type)
      if (e.type === 'refused') void r.replica.close()
    })
    r.replica.write([put('a', { v: 1 }), put('b', { v: 1 })])
    await settle()
    // two changes were turned down; the listener closed the replica on hearing of the first
    expect(heard.filter((h) => h === 'refused')).toHaveLength(1)
    expect(heard[heard.length - 1]).toBe('closed')
  })

  it('makes it deaf to a transport that goes on talking', async () => {
    let say!: (event: ServerEvent) => void
    const r = await open({
      prepare: (wire) => {
        const events = wire.events.bind(wire)
        wire.events = (listener) => {
          say = listener
          return events(listener)
        }
      },
    })
    await settle()
    await r.replica.close()
    const asked = r.wire.calls.length
    say({ type: 'changed', seq: 99 })
    say({ type: 'connected' })
    await settle(60_000)
    expect(r.wire.calls.length).toBe(asked)
  })

  it('waits for the store to have everything, then closes it', async () => {
    const r = await synced()
    const commit = r.store.commit.bind(r.store)
    r.store.commit = (step: StoreStep) => new Promise((done, failed) => { setTimeout(() => commit(step).then(done, failed), 200) })
    r.replica.write([put('n1', { v: 1 })])
    let closed = false
    void r.replica.close().then(() => { closed = true })
    await settle(199)
    expect(closed).toBe(false)
    await settle(1)
    expect(closed).toBe(true)
    expect(r.store.image().ops.map((q) => q.op.id)).toEqual(['n1'])
  })

  it('is not held up by a store that fails to close', async () => {
    const r = await synced()
    r.store.close = () => Promise.reject(new Error('already gone'))
    await expect(r.replica.close()).resolves.toBeUndefined()
  })

  it('before the first answer leaves nothing running', async () => {
    const r = await open({ prepare: (wire) => { wire.latency = 500 } })
    await r.replica.close()
    await settle(60_000)
    expect(r.replica.status()).toMatchObject({ phase: 'closed', generation: 0 })
    expect(r.replica.list('nodes')).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('a restart', () => {
  it('in the middle of the queue sends again, byte for byte, what the last session had sent', async () => {
    const server = workspace()
    const first = await synced({ server, config: { pushBatch: 2 } })
    first.wire.deaf = true
    first.wire.fail('after', 'push')
    first.replica.write([put('a', { v: 1 }), put('b', { v: 1 }), put('c', { v: 1 })])
    await settle(30)
    // two were sent, and applied; the answer never came, and then the page was closed
    await first.replica.flushed()
    const image = first.store.image()
    expect(image.ops.map((q) => [q.op.id, q.frozen])).toEqual([['a', true], ['b', true], ['c', false]])
    await first.replica.close()

    const second = await open({ server, image, config: { pushBatch: 2 } })
    // changed again before anything is heard: what was sent must still go as it was
    second.replica.write([patch('a', { v: 2 })])
    expect(second.replica.status().pending).toBe(4)
    await settle()
    expect(second.replica.clientId).toBe(first.replica.clientId)
    expect(second.wire.pushes[0]).toBe(first.wire.pushes[0])
    expect(sent(second.wire).map((p) => p.ops.map((o) => [o.id, (o.data as Fields).v]))).toEqual([[['a', 1], ['b', 1]], [['c', 1], ['a', 2]]])
    // every change was applied once
    expect(server.applied.map((o) => [o.id, (o.data as Fields).v])).toEqual([['a', 1], ['b', 1], ['c', 1], ['a', 2]])
    expect(all(second)).toEqual(server.shown())
    expect(second.replica.status()).toMatchObject({ phase: 'synced', pending: 0 })
  })

  it('carries on with a clock that is not behind the last session, whatever the time says', async () => {
    const server = workspace()
    const first = await synced({ server })
    first.replica.write([patch('seed', { name: 'late' })])
    await settle()
    await first.replica.flushed()
    const image = first.store.image()
    await first.replica.close()
    // the machine's clock has been put back a day
    vi.setSystemTime(T0 - 86_400_000)
    const second = await synced({ server, image })
    second.replica.write([patch('seed', { name: 'later still' })])
    await settle()
    expect(server.shown()['nodes/seed']).toEqual({ name: 'later still', x: 0 })
    expect(all(second)).toEqual(server.shown())
  })
})

describe('two replicas', () => {
  it('both keep their change when they change different fields of one record at once', async () => {
    const server = workspace()
    const a = await synced({ server }), b = await synced({ server })
    a.wire.cut()
    b.wire.cut()
    a.replica.write([patch('seed', { name: 'from a' })])
    b.replica.write([patch('seed', { x: 42 })])
    await settle()
    a.wire.mend()
    b.wire.mend()
    await settle()
    expect(server.shown()).toEqual({ 'nodes/seed': { name: 'from a', x: 42 } })
    expect(all(a)).toEqual(server.shown())
    expect(all(b)).toEqual(server.shown())
    // each was told only of the other's change
    expect(a.changes().at(-1)).toEqual({ key: 'nodes/seed', before: { name: 'from a', x: 0 }, after: { name: 'from a', x: 42 } })
    expect(b.changes().at(-1)).toEqual({ key: 'nodes/seed', before: { name: 'seed', x: 42 }, after: { name: 'from a', x: 42 } })
  })

  it('agree on the later change when they change the same field at once', async () => {
    const server = workspace()
    let skew = 0
    const a = await synced({ server, now: () => Date.now() }), b = await synced({ server, now: () => Date.now() + skew })
    a.wire.cut()
    b.wire.cut()
    // b's clock is an hour behind, and b writes second: a's change is the later one by the clocks, and that is what counts
    skew = -3_600_000
    a.replica.write([patch('seed', { name: 'from a' })])
    await settle(500)
    b.replica.write([patch('seed', { name: 'from b' })])
    b.wire.mend()
    await settle()
    a.wire.mend()
    await settle()
    expect(server.shown()).toEqual({ 'nodes/seed': { name: 'from a', x: 0 } })
    expect(all(a)).toEqual(server.shown())
    expect(all(b)).toEqual(server.shown())
  })

  it('see a record deleted by one and changed by the other end up the same way', async () => {
    const server = workspace()
    const a = await synced({ server }), b = await synced({ server })
    a.wire.cut()
    b.wire.cut()
    a.replica.write([del('seed')])
    await settle(500)
    b.replica.write([patch('seed', { x: 1 })])
    a.wire.mend()
    await settle()
    b.wire.mend()
    await settle()
    expect(all(a)).toEqual(server.shown())
    expect(all(b)).toEqual(server.shown())
    // the change was made after the deletion, so the record is back, whole
    expect(server.shown()).toEqual({ 'nodes/seed': { name: 'seed', x: 1 } })
  })
})
