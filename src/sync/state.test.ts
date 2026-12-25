/**
 * The rules of a replica, one at a time, with no clock, network or store: `ReplicaState` is given what happened and
 * asked what it makes of it. `engine.test.ts` checks that the rules are applied at the right moments.
 */
import { describe, expect, it } from 'vitest'
import { type Fields, type Json, type QueuedOp, type Row, type StoreImage, type StoreStep, type WireRecord, type Write } from './api'
import { MAX_STAMP, PER_MS } from './hlc'
import { memoryStore } from './memory'
import { ReplicaState, utf8Length } from './state'
import { ordered, rng } from '../test/sync/kit'

const empty = (more: Partial<StoreImage> = {}): StoreImage => ({ clientId: 'c1', generation: 1, cursor: 0, repairPending: false, maxStamp: 0, rows: [], ops: [], ...more })

/** A replica with op ids that can be read: `op1`, `op2` and so on, in the order they were made. */
function replica(more: Partial<StoreImage> = {}) {
  let made = 0
  return new ReplicaState(empty(more), () => `op${++made}`)
}

const put = (id: string, data: Fields, collection = 'nodes'): Write => ({ kind: 'put', collection, id, data })
const patch = (id: string, set?: Fields, remove?: string[], collection = 'nodes'): Write => ({ kind: 'patch', collection, id, set, remove })
const del = (id: string, collection = 'nodes'): Write => ({ kind: 'delete', collection, id })
/** A record as the server sends it. */
const remote = (id: string, seq: number, data: Json, more: Partial<WireRecord> = {}): WireRecord => ({ collection: 'nodes', id, data, updatedAt: seq * 10, seq, ...more })
/** A wall clock reading, in ms, and the stamp a clock that has seen nothing later gives for it. */
const T = 1_000_000, at = (ms: number) => ms * PER_MS

const rowsOf = (state: ReplicaState) => Object.fromEntries(state.image().rows.map((r) => [`${r.collection}/${r.id}`, r]))
const queueOf = (state: ReplicaState) => state.image().ops

describe('capture', () => {
  it('shows a new record at once and queues it, as one step', () => {
    const state = replica()
    const step = state.write([put('n1', { name: 'web', x: 1 })], T)!
    expect(state.shown('nodes', 'n1')).toEqual({ name: 'web', x: 1 })
    expect(state.list('nodes')).toEqual([{ id: 'n1', data: { name: 'web', x: 1 } }])
    expect(state.pending).toBe(1)
    const data = { name: 'web', x: 1, _f: { name: at(T), x: at(T) } }
    expect(step).toEqual({
      rows: [{ collection: 'nodes', id: 'n1', data, updatedAt: at(T), deleted: false, seq: 0 }],
      ops: [{ n: 1, frozen: false, op: { opId: 'op1', collection: 'nodes', id: 'n1', kind: 'put', data, updatedAt: at(T), generation: 1 } }],
      maxStamp: at(T),
    })
  })

  it('stamps a change with the generation it was made under', () => {
    expect(replica({ generation: 0 }).write([put('n1', {})], T)!.ops![0].op.generation).toBe(0)
    expect(replica({ generation: 7 }).write([put('n1', {})], T)!.ops![0].op.generation).toBe(7)
  })

  it('gives a new clock only to the fields a put really changed, and to the ones it took away', () => {
    const state = replica()
    state.write([put('n1', { name: 'web', x: 1, note: 'n' })], T)
    state.write([put('n1', { name: 'web', x: 2 })], T + 5)
    expect(rowsOf(state)['nodes/n1'].data).toEqual({ name: 'web', x: 2, _f: { name: at(T), x: at(T + 5), note: at(T + 5) } })
    expect(state.shown('nodes', 'n1')).toEqual({ name: 'web', x: 2 })
  })

  it('throws away clocks that came in with the payload', () => {
    const state = replica()
    state.write([put('n1', { a: 1, _f: { a: 5, ghost: 9 } })], T)
    expect(rowsOf(state)['nodes/n1'].data).toEqual({ a: 1, _f: { a: at(T) } })
    expect(state.shown('nodes', 'n1')).toEqual({ a: 1 })
  })

  it('takes changes to one record into its queued change for as long as that has not been sent', () => {
    const state = replica()
    state.write([put('n1', { v: 1 })], T)
    const step = state.write([put('n1', { v: 2 })], T + 1)!
    expect(state.pending).toBe(1)
    // the same change in the queue, under the same id and in the same place, carrying the later payload
    expect(step.ops).toEqual([{ n: 1, frozen: false, op: { opId: 'op1', collection: 'nodes', id: 'n1', kind: 'put', data: { v: 2, _f: { v: at(T + 1) } }, updatedAt: at(T + 1), generation: 1 } }])
    // a deletion joins it too, and then it is a deletion that is queued
    const gone = state.write([del('n1')], T + 2)!
    expect(gone.ops).toEqual([{ n: 1, frozen: false, op: { opId: 'op1', collection: 'nodes', id: 'n1', kind: 'delete', updatedAt: at(T + 2), generation: 1 } }])
    expect('data' in gone.ops![0].op).toBe(false)
    expect(gone.rows).toEqual([{ collection: 'nodes', id: 'n1', data: null, updatedAt: at(T + 2), deleted: true, seq: 0 }])
    expect(state.shown('nodes', 'n1')).toBeUndefined()
    // and making the record again after that is still the one change
    state.write([put('n1', { v: 3 })], T + 3)
    expect(queueOf(state).map((q) => [q.op.opId, q.op.kind])).toEqual([['op1', 'put']])
  })

  it('keeps changes to different records apart, in the order they were made', () => {
    const state = replica()
    const step = state.write([put('a', { v: 1 }), put('b', { v: 1 }, 'edges'), put('a', { v: 2 }), put('c', { v: 1 })], T)!
    expect(queueOf(state).map((q) => [q.n, q.op.opId, q.op.collection, q.op.id])).toEqual([[1, 'op1', 'nodes', 'a'], [2, 'op2', 'edges', 'b'], [3, 'op3', 'nodes', 'c']])
    // the step holds each record and each queued change once, as it ended up
    expect(step.rows!.map((r) => [r.id, withoutF(r.data)])).toEqual([['a', { v: 2 }], ['b', { v: 1 }], ['c', { v: 1 }]])
    expect(step.ops!.map((q) => q.op.opId)).toEqual(['op1', 'op2', 'op3'])
    // every change of one step has a stamp of its own, rising
    const stamps = [...step.rows!.map((r) => r.updatedAt)]
    expect(new Set(stamps).size).toBe(3)
  })

  it('does not take a record in one collection for the record of the same name in another', () => {
    const state = replica()
    state.write([put('a', { v: 1 }, 'nodes'), put('a', { v: 2 }, 'edges'), put('sa', { v: 3 }, 'node'), put('a', { v: 4 }, 'nodes:')], T)
    expect(state.pending).toBe(4)
    expect(state.shown('nodes', 'a')).toEqual({ v: 1 })
    expect(state.shown('edges', 'a')).toEqual({ v: 2 })
    expect(state.list('node')).toEqual([{ id: 'sa', data: { v: 3 } }])
  })

  it('deletes a record that is there, and does nothing about one that is not', () => {
    const state = replica()
    expect(state.write([del('never')], T)).toBeNull()
    state.write([put('n1', { v: 1 })], T)
    state.nextBatch(10, 1e6)
    const step = state.write([del('n1')], T + 1)!
    expect(step.ops![0]).toEqual({ n: 2, frozen: false, op: { opId: 'op2', collection: 'nodes', id: 'n1', kind: 'delete', updatedAt: at(T + 1), generation: 1 } })
    expect(state.list('nodes')).toEqual([])
    // deleting what is already deleted queues nothing more
    expect(state.write([del('n1')], T + 2)).toBeNull()
    expect(state.pending).toBe(2)
  })

  describe('a patch', () => {
    const base = () => {
      const state = replica()
      state.write([put('n1', { name: 'web', x: 1, note: 'n' })], T)
      return state
    }

    it('changes the named fields and stamps only those', () => {
      const state = base()
      const step = state.write([patch('n1', { x: 2, color: 'red' }, ['note'])], T + 9)!
      expect(state.shown('nodes', 'n1')).toEqual({ name: 'web', x: 2, color: 'red' })
      expect(step.rows![0].data).toEqual({ name: 'web', x: 2, color: 'red', _f: { name: at(T), x: at(T + 9), color: at(T + 9), note: at(T + 9) } })
      // it travels as a put of the whole record, the same as any other change
      expect(step.ops![0].op).toMatchObject({ kind: 'put', data: step.rows![0].data, updatedAt: at(T + 9) })
    })

    it('queues nothing when it would change nothing', () => {
      const state = base()
      const before = JSON.stringify(state.image())
      expect(state.write([patch('n1', { name: 'web', x: 1 })], T + 9)).toBeNull()
      expect(state.write([patch('n1', undefined, ['never-there'])], T + 9)).toBeNull()
      expect(state.write([patch('n1')], T + 9)).toBeNull()
      expect(state.write([patch('n1', {}, [])], T + 9)).toBeNull()
      expect(JSON.stringify(state.image())).toBe(before)
    })

    it('tells a changed value from the same value written another way', () => {
      const state = replica()
      state.write([put('n1', { props: { a: 1, b: [1, 2] } })], T)
      expect(state.write([patch('n1', { props: { b: [1, 2], a: 1 } })], T + 1)).toBeNull()
      expect(state.write([patch('n1', { props: { a: 1, b: [2, 1] } })], T + 1)).not.toBeNull()
    })

    it('cannot make a record: on one that is missing or deleted it does nothing', () => {
      const state = base()
      expect(state.write([patch('other', { x: 1 })], T + 1)).toBeNull()
      state.write([del('n1')], T + 2)
      expect(state.write([patch('n1', { x: 5 })], T + 3)).toBeNull()
      expect(state.shown('nodes', 'n1')).toBeUndefined()
    })

    it('cannot touch the clocks', () => {
      const state = base()
      expect(state.write([patch('n1', { _f: { name: 1 } }, ['_f'])], T + 1)).toBeNull()
      state.write([patch('n1', { _f: 'x', x: 3 })], T + 2)
      expect(rowsOf(state)['nodes/n1'].data).toEqual({ name: 'web', x: 3, note: 'n', _f: { name: at(T), x: at(T + 2), note: at(T) } })
    })

    it('removes a field that is both set and removed', () => {
      const state = base()
      state.write([patch('n1', { note: 'kept?' }, ['note'])], T + 1)
      expect(state.shown('nodes', 'n1')).toEqual({ name: 'web', x: 1 })
    })

    it('passes over a field set to nothing', () => {
      const state = base()
      expect(state.write([patch('n1', { x: undefined as unknown as Json })], T + 1)).toBeNull()
    })

    it('is applied to the record as it is now, each write of a step seeing the one before it', () => {
      const state = replica()
      const step = state.write([put('n1', { a: 1 }), patch('n1', { b: 2 }), patch('n1', { a: 3 }), del('n2'), patch('n2', { z: 1 })], T)!
      expect(state.shown('nodes', 'n1')).toEqual({ a: 3, b: 2 })
      expect(step.rows).toHaveLength(1)
      expect(step.ops).toHaveLength(1)
    })
  })

  it('is all or nothing: one write that is not a write stops the whole step before any of it', () => {
    const bad: unknown[] = [
      null, 'put', { kind: 'put', collection: 'nodes', id: 'a' }, { kind: 'put', collection: 'nodes', id: 'a', data: [1] }, { kind: 'put', collection: 'nodes', id: 'a', data: null },
      { kind: 'put', collection: '', id: 'a', data: {} }, { kind: 'put', collection: 'nodes', id: '', data: {} }, { kind: 'put', collection: 'nodes', id: 7, data: {} },
      { kind: 'patch', collection: 'nodes', id: 'a', set: 'x' }, { kind: 'patch', collection: 'nodes', id: 'a', remove: 'x' }, { kind: 'patch', collection: 'nodes', id: 'a', remove: [1] },
      { kind: 'merge', collection: 'nodes', id: 'a' }, { collection: 'nodes', id: 'a' },
      // cannot be written as JSON, so cannot travel
      { kind: 'put', collection: 'nodes', id: 'a', data: { n: 10n } },
    ]
    for (const write of bad) {
      const state = replica()
      state.write([put('kept', { v: 1 })], T)
      const before = JSON.stringify(state.image())
      expect(() => state.write([put('first', { v: 1 }), write as Write, put('last', { v: 1 })], T + 1)).toThrow(TypeError)
      expect(JSON.stringify(state.image())).toBe(before)
    }
  })

  it('keeps exactly what will travel, and nothing it shares with the caller', () => {
    const state = replica()
    const data = { list: [1, { deep: true }], gone: undefined, when: new Date(0), nan: NaN } as unknown as Fields
    state.write([put('n1', data)], T)
    ;((data.list as Json[])[1] as Fields).deep = false
    expect(state.shown('nodes', 'n1')).toEqual({ list: [1, { deep: true }], when: '1970-01-01T00:00:00.000Z', nan: null })
    const set = { p: { a: [1] } }
    state.write([patch('n1', set)], T + 1)
    set.p.a.push(2)
    expect(state.shown('nodes', 'n1')!.p).toEqual({ a: [1] })
  })

  it('keeps a field whatever it is called', () => {
    const state = replica()
    state.write([put('n1', JSON.parse('{"__proto__": 1, "constructor": 2}') as Fields)], T)
    state.write([patch('n1', JSON.parse('{"toString": 3, "__proto__": 4}') as Fields, ['constructor'])], T + 1)
    expect(JSON.stringify(state.shown('nodes', 'n1'))).toBe('{"__proto__":4,"toString":3}')
  })

  it('keeps the sequence number the server gave a record, through changes and through deleting and making it again', () => {
    const state = replica({ cursor: 1 })
    state.applyPage({ changes: [remote('n1', 5, { v: 1, _f: { v: 50 } })], cursor: 5 })
    expect(state.write([patch('n1', { v: 2 })], T)!.rows![0].seq).toBe(5)
    expect(state.write([del('n1')], T + 1)!.rows![0].seq).toBe(5)
    const again = state.write([put('n1', { v: 3 })], T + 2)!
    expect(again.rows![0].seq).toBe(5)
    // made again, it has no version before it: every field is stamped afresh
    expect(again.rows![0].data).toEqual({ v: 3, _f: { v: at(T + 2) } })
  })
})

const withoutF = (data: Json) => { const { _f, ...rest } = data as Fields; return rest }

describe('the batch that is sent', () => {
  const queued = (n: number) => {
    const state = replica()
    for (let i = 1; i <= n; i++) state.write([put(`r${i}`, { v: i })], T + i)
    return state
  }

  it('is taken from the head of the queue and frozen, and the store is told so', () => {
    const state = queued(3)
    const { batch, step } = state.nextBatch(2, 1e6)
    expect(batch.map((q) => [q.op.opId, q.frozen])).toEqual([['op1', true], ['op2', true]])
    expect(step).toEqual({ ops: batch })
    expect(queueOf(state).map((q) => q.frozen)).toEqual([true, true, false])
    expect(state.request(batch)).toEqual({ clientId: 'c1', generation: 1, ops: batch.map((q) => q.op) })
  })

  it('is the same batch again until it is answered, with nothing new to tell the store', () => {
    const state = queued(3)
    const first = state.nextBatch(2, 1e6)
    const again = state.nextBatch(2, 1e6)
    expect(again.step).toBeNull()
    expect(again.batch).toEqual(first.batch)
    expect(JSON.stringify(state.request(again.batch))).toBe(JSON.stringify(state.request(first.batch)))
    // a wider batch freezes only what was not frozen
    const wider = state.nextBatch(3, 1e6)
    expect(wider.step!.ops!.map((q) => q.op.opId)).toEqual(['op3'])
  })

  it('stops at the byte budget, but never at nothing', () => {
    const state = replica()
    state.write([put('a', { text: 'x'.repeat(100) }), put('b', { text: 'y'.repeat(100) }), put('c', { text: 'z'.repeat(1000) }), put('d', { text: 'w' })], T)
    const size = (q: QueuedOp) => utf8Length(JSON.stringify(q.op))
    const [a, b, c] = queueOf(state)
    expect(state.nextBatch(10, size(a) + size(b)).batch.map((q) => q.op.id)).toEqual(['a', 'b'])
    expect(state.nextBatch(10, size(a) + size(b) - 1).batch.map((q) => q.op.id)).toEqual(['a'])
    // one change over the budget still goes, alone: it could never be sent otherwise
    expect(state.nextBatch(10, 1).batch.map((q) => q.op.id)).toEqual(['a'])
    state.settle(state.nextBatch(2, 1e6).batch, [{ opId: a.op.opId, result: { kind: 'applied', seq: 1 } }, { opId: b.op.opId, result: { kind: 'applied', seq: 2 } }])
    expect(state.nextBatch(10, size(c) - 1).batch.map((q) => q.op.id)).toEqual(['c'])
    expect(state.nextBatch(0, 1e9).batch.map((q) => q.op.id)).toEqual(['c'])
  })

  it('counts bytes, not characters', () => {
    for (const text of ['', 'plain', 'naïve', '☃ snow', '🚀 up', 'a\ud83d', '\ud83d\ude80\ud83d', '\udc00x']) expect(utf8Length(text)).toBe(new TextEncoder().encode(text).length)
  })

  it('leaves a frozen change exactly as it is: a later change to the record is queued behind it', () => {
    const state = queued(1)
    const { batch } = state.nextBatch(10, 1e6)
    const body = JSON.stringify(batch[0])
    const step = state.write([put('r1', { v: 'later' })], T + 50)!
    expect(step.ops).toEqual([{ n: 2, frozen: false, op: expect.objectContaining({ opId: 'op2', id: 'r1' }) }])
    expect(JSON.stringify(batch[0])).toBe(body)
    expect(queueOf(state)[0]).toBe(batch[0])
    // and the one behind it is the one that takes whatever comes next
    state.write([put('r1', { v: 'latest' })], T + 51)
    expect(queueOf(state).map((q) => [q.op.opId, withoutF(q.op.data!)])).toEqual([['op1', { v: 1 }], ['op2', { v: 'latest' }]])
  })

  it('has nothing to send when nothing is queued', () => {
    expect(replica().nextBatch(10, 1e6)).toEqual({ batch: [], step: null })
  })
})

describe('the answer to a push', () => {
  const sent = (cursor = 0) => {
    const state = replica({ cursor })
    state.write([put('a', { v: 1 }), put('b', { v: 1 }), put('c', { v: 1 })], T)
    return { state, batch: state.nextBatch(10, 1e6).batch }
  }

  it('takes every answered change out of the queue', () => {
    const { state, batch } = sent()
    const { step, refusals } = state.settle(batch, [{ opId: 'op1', result: { kind: 'applied', seq: 1 } }, { opId: 'op3', result: { kind: 'applied', seq: 2 } }])
    expect(step).toEqual({ dropOps: ['op1', 'op3'] })
    expect(refusals).toEqual([])
    expect(queueOf(state).map((q) => q.op.opId)).toEqual(['op2'])
    expect(state.owesRepair).toBe(false)
  })

  it('owes a repair when a change was applied at a place the replica has already read past', () => {
    for (const [seq, owed] of [[10, true], [9, true], [11, false]] as const) {
      const { state, batch } = sent(10)
      const { step } = state.settle(batch, [{ opId: 'op1', result: { kind: 'applied', seq } }])
      expect(state.owesRepair).toBe(owed)
      expect(step).toEqual(owed ? { dropOps: ['op1'], repairPending: true } : { dropOps: ['op1'] })
      expect(state.image().repairPending).toBe(owed)
    }
  })

  it('owes a repair, and says which change, when one was turned down or passed over', () => {
    const { state, batch } = sent()
    const first = state.settle(batch, [{ opId: 'op1', result: { kind: 'skipped', reason: 'tombstone-wins' } }])
    expect(first.refusals).toEqual([{ collection: 'nodes', id: 'a', kind: 'put', reason: 'tombstone-wins' }])
    expect(first.step).toEqual({ dropOps: ['op1'], repairPending: true })
    // the store has been told once, and is not told again
    const second = state.settle(batch, [{ opId: 'op2', result: { kind: 'refused', reason: 'too big' } }, { opId: 'op3', result: { kind: 'refused' } as never }])
    expect(second.refusals).toEqual([{ collection: 'nodes', id: 'b', kind: 'put', reason: 'too big' }, { collection: 'nodes', id: 'c', kind: 'put', reason: '' }])
    expect(second.step).toEqual({ dropOps: ['op2', 'op3'] })
    expect(state.pending).toBe(0)
    expect(state.owesRepair).toBe(true)
  })

  it('does not trust an answer about a change it did not send, or an answer it cannot read', () => {
    const { state, batch } = sent()
    const junk = [
      { opId: 'never-sent', result: { kind: 'applied', seq: 1 } }, { opId: 'op1' }, { opId: 'op1', result: { kind: 'applied' } }, { opId: 'op1', result: { kind: 'applied', seq: '4' } },
      { opId: 'op2', result: { kind: 'done' } }, null, 7, { result: { kind: 'applied', seq: 1 } },
    ]
    const { step, refusals } = state.settle(batch.slice(0, 2), junk as never)
    expect(step).toBeNull()
    expect(refusals).toEqual([])
    expect(state.pending).toBe(3)
    // an answer for the third change, which was not in what was sent, removes nothing either
    expect(state.settle(batch.slice(0, 2), [{ opId: 'op3', result: { kind: 'applied', seq: 1 } }]).step).toBeNull()
  })

  it('counts one answer per change, the first', () => {
    const { state, batch } = sent()
    const { step, refusals } = state.settle(batch, [{ opId: 'op1', result: { kind: 'applied', seq: 1 } }, { opId: 'op1', result: { kind: 'refused', reason: 'again' } }])
    expect(step).toEqual({ dropOps: ['op1'] })
    expect(refusals).toEqual([])
    // and none for a change that was answered by an earlier push
    expect(state.settle(batch, [{ opId: 'op1', result: { kind: 'applied', seq: 1 } }]).step).toBeNull()
  })

  it('lets a later change to an answered record be queued as a new one', () => {
    const { state, batch } = sent()
    state.settle(batch, batch.map((q, i) => ({ opId: q.op.opId, result: { kind: 'applied' as const, seq: i + 1 } })))
    expect(state.pending).toBe(0)
    state.write([put('a', { v: 2 })], T + 1)
    expect(queueOf(state).map((q) => [q.n, q.op.opId, q.frozen])).toEqual([[4, 'op4', false]])
  })
})

describe('a page of the feed', () => {
  it('puts its rows and its cursor in place as one step, and says what changed', () => {
    const state = replica({ cursor: 3 })
    const { step, changes } = state.applyPage({ changes: [remote('a', 4, { v: 1, _f: { v: 40 } }), remote('b', 5, { v: 2 }, { collection: 'edges' })], cursor: 5 })
    expect(step).toEqual({
      rows: [{ collection: 'nodes', id: 'a', data: { v: 1, _f: { v: 40 } }, updatedAt: 40, deleted: false, seq: 4 }, { collection: 'edges', id: 'b', data: { v: 2 }, updatedAt: 50, deleted: false, seq: 5 }],
      cursor: 5,
      maxStamp: 50,
    })
    expect(changes).toEqual([{ collection: 'nodes', id: 'a', before: null, after: { v: 1 } }, { collection: 'edges', id: 'b', before: null, after: { v: 2 } }])
    expect(state.cursor).toBe(5)
    expect(state.shown('edges', 'b')).toEqual({ v: 2 })
  })

  it('reports a record once per page, from what it showed before the page to what it shows after', () => {
    const state = replica({ cursor: 1 })
    state.applyPage({ changes: [remote('a', 2, { v: 1 })], cursor: 2 })
    const { changes, step } = state.applyPage({ changes: [remote('a', 3, { v: 2 }), remote('a', 4, { v: 3 })], cursor: 4 })
    expect(changes).toEqual([{ collection: 'nodes', id: 'a', before: { v: 1 }, after: { v: 3 } }])
    expect(step!.rows).toHaveLength(1)
  })

  it('reports nothing for a record that shows the same as before', () => {
    const state = replica({ cursor: 1 })
    state.applyPage({ changes: [remote('a', 2, { v: 1, p: { x: [1] }, _f: { v: 5 } })], cursor: 2 })
    // a new version with the same fields: only its clocks and its place in the feed moved
    const { changes, step } = state.applyPage({ changes: [remote('a', 3, { p: { x: [1] }, v: 1, _f: { v: 9, p: 9 } })], cursor: 3 })
    expect(changes).toEqual([])
    expect(step!.rows![0].seq).toBe(3)
  })

  it('has nothing to do for an empty page that does not move the cursor', () => {
    const state = replica({ cursor: 5 })
    expect(state.applyPage({ changes: [], cursor: 5 })).toEqual({ step: null, changes: [] })
    expect(state.applyPage({ changes: [], cursor: 2 })).toEqual({ step: null, changes: [] })
    // an empty page can still move it: the last page vouches for everything up to the highest number given out
    expect(state.applyPage({ changes: [], cursor: 9 }).step).toEqual({ rows: [], cursor: 9 })
  })

  it('never moves the cursor back, whatever the page says', () => {
    const state = replica({ cursor: 10 })
    const { step } = state.applyPage({ changes: [remote('a', 11, { v: 1 })], cursor: 4 })
    expect(step!.cursor).toBe(10)
    expect(state.cursor).toBe(10)
  })

  it('never takes a record back a version', () => {
    const state = replica({ cursor: 10 })
    state.applyPage({ changes: [remote('a', 12, { v: 'new' })], cursor: 12 })
    // at or behind the cursor, which a server that keeps the rules does not send: taken only if it is newer than what is held
    expect(state.applyPage({ changes: [remote('a', 11, { v: 'old' })], cursor: 12 }).changes).toEqual([])
    expect(state.applyPage({ changes: [remote('a', 12, { v: 'same place' })], cursor: 12 }).changes).toEqual([])
    expect(state.shown('nodes', 'a')).toEqual({ v: 'new' })
    // behind the cursor but a record not held at all, or held at an older version: taken
    expect(state.applyPage({ changes: [remote('b', 3, { v: 'missed' })], cursor: 12 }).changes).toHaveLength(1)
    expect(state.shown('nodes', 'b')).toEqual({ v: 'missed' })
  })

  it('always applies a deletion, and remembers it', () => {
    const state = replica({ cursor: 1 })
    state.applyPage({ changes: [remote('a', 2, { v: 1 })], cursor: 2 })
    const { changes, step } = state.applyPage({ changes: [remote('a', 3, null, { deleted: true })], cursor: 3 })
    expect(changes).toEqual([{ collection: 'nodes', id: 'a', before: { v: 1 }, after: null }])
    expect(step!.rows).toEqual([{ collection: 'nodes', id: 'a', data: null, updatedAt: 30, deleted: true, seq: 3 }])
    expect(state.shown('nodes', 'a')).toBeUndefined()
    // the deleted version is the one held: an older put from behind the cursor does not bring the record back
    expect(state.applyPage({ changes: [remote('a', 2, { v: 1 })], cursor: 3 }).changes).toEqual([])
    // a deletion of something never held changes nothing that shows
    expect(state.applyPage({ changes: [remote('z', 4, null, { deleted: true })], cursor: 4 }).changes).toEqual([])
  })

  it('applies a deletion over a queued local change, which stays queued', () => {
    const state = replica({ cursor: 1 })
    state.write([put('a', { mine: 1 })], T)
    const { changes } = state.applyPage({ changes: [remote('a', 2, { ignored: true }, { deleted: true })], cursor: 2 })
    expect(changes).toEqual([{ collection: 'nodes', id: 'a', before: { mine: 1 }, after: null }])
    expect(rowsOf(state)['nodes/a']).toMatchObject({ data: null, deleted: true, seq: 2 })
    expect(state.pending).toBe(1)
  })

  it('steps its clock past every stamp it sees, so its next change outranks them', () => {
    const state = replica({ cursor: 1 })
    const ahead = at(T + 60_000)
    state.applyPage({ changes: [remote('a', 2, { v: 1, _f: { v: ahead + 7, w: 'x' } }, { updatedAt: ahead })], cursor: 2 })
    const step = state.write([put('b', { v: 1 })], T)!
    expect(step.rows![0].updatedAt).toBe(ahead + 8)
    expect(step.maxStamp).toBe(ahead + 8)
  })

  it('stores a record whose stamp is out of range, and does not follow it', () => {
    const state = replica({ cursor: 1 })
    state.applyPage({ changes: [remote('a', 2, { v: 1, _f: { v: MAX_STAMP + 2 } }, { updatedAt: 2 ** 60 })], cursor: 2 })
    expect(state.shown('nodes', 'a')).toEqual({ v: 1 })
    expect(state.write([put('b', {})], T)!.rows![0].updatedAt).toBe(at(T))
  })

  it('refuses a page it cannot store, whole, before changing anything', () => {
    const state = replica({ cursor: 1 })
    state.write([put('mine', { v: 1 })], T)
    const before = JSON.stringify(state.image())
    const good = remote('a', 2, { v: 1 })
    const pages: unknown[] = [
      { changes: [good, { ...good, id: '' }], cursor: 2 }, { changes: [good, { ...good, collection: 5 }], cursor: 2 }, { changes: [good, { ...good, seq: -1 }], cursor: 2 },
      { changes: [good, { ...good, updatedAt: '5' }], cursor: 2 }, { changes: [good, null], cursor: 2 }, { changes: [good, { collection: 'nodes', id: 'b', updatedAt: 1, seq: 3 }], cursor: 2 },
      { changes: [good], cursor: 2.5 }, { changes: [good] }, { changes: 'none', cursor: 2 },
    ]
    for (const page of pages) expect(() => state.applyPage(page as never)).toThrow(TypeError)
    expect(JSON.stringify(state.image())).toBe(before)
  })

  it('shows nothing for a record that is not an object, and lets a put replace it', () => {
    const state = replica({ cursor: 1 })
    const { changes } = state.applyPage({ changes: [remote('a', 2, 'just text'), remote('b', 3, [1, 2])], cursor: 3 })
    expect(changes).toEqual([])
    expect(state.shown('nodes', 'a')).toBeUndefined()
    expect(state.list('nodes')).toEqual([])
    expect(state.write([patch('a', { v: 1 })], T)).toBeNull()
    expect(state.write([del('b')], T)).not.toBeNull()
    const step = state.write([put('a', { v: 1 })], T + 1)!
    expect(step.rows![0]).toMatchObject({ data: { v: 1, _f: { v: at(T + 1) } }, seq: 2 })
  })
})

describe('a record arriving that has local changes queued', () => {
  /** A replica that holds `n1` as the server last sent it, and has changed it locally. */
  const editing = (change: Write = patch('n1', { name: 'mine' })) => {
    const state = replica({ cursor: 5 })
    state.applyPage({ changes: [remote('n1', 6, { name: 'base', x: 1, _f: { name: 60, x: 60 } })], cursor: 6 })
    state.write([change], T)
    return state
  }

  it('is merged with them field by field, and the queued change rewritten to carry the merge', () => {
    const state = editing()
    const { changes, step } = state.applyPage({ changes: [remote('n1', 7, { name: 'base', x: 2, _f: { name: 60, x: 70 } })], cursor: 7 })
    const merged = { name: 'mine', x: 2, _f: { name: at(T), x: 70 } }
    // only the field that came from elsewhere shows as changed
    expect(changes).toEqual([{ collection: 'nodes', id: 'n1', before: { name: 'mine', x: 1 }, after: { name: 'mine', x: 2 } }])
    expect(step).toEqual({
      rows: [{ collection: 'nodes', id: 'n1', data: merged, updatedAt: at(T), deleted: false, seq: 7 }],
      ops: [{ n: 1, frozen: false, op: { opId: 'op1', collection: 'nodes', id: 'n1', kind: 'put', data: merged, updatedAt: at(T), generation: 1 } }],
      cursor: 7,
    })
    // what is shown is what will be sent
    expect(state.nextBatch(1, 1e6).batch[0].op.data).toEqual(merged)
  })

  it('gives each field to whoever changed it last, and a tie to the local change', () => {
    const state = editing(patch('n1', { name: 'mine', x: 9 }))
    // the remote change to `name` is later than the local one; its change to `x` carries the very same clock as the local one
    const { changes } = state.applyPage({ changes: [remote('n1', 7, { name: 'theirs', x: 5, _f: { name: at(T) + 1, x: at(T) } }, { updatedAt: at(T) + 1 })], cursor: 7 })
    expect(state.shown('nodes', 'n1')).toEqual({ name: 'theirs', x: 9 })
    expect(changes).toEqual([{ collection: 'nodes', id: 'n1', before: { name: 'mine', x: 9 }, after: { name: 'theirs', x: 9 } }])
    // the merge carries the later of the two stamps
    expect(queueOf(state)[0].op.updatedAt).toBe(at(T) + 1)
    expect(rowsOf(state)['nodes/n1'].updatedAt).toBe(at(T) + 1)
  })

  it('is held back when the queued change has been sent: that one goes again exactly as it was', () => {
    const state = editing()
    const { batch } = state.nextBatch(10, 1e6)
    const body = JSON.stringify(batch)
    const { changes, step } = state.applyPage({ changes: [remote('n1', 7, { name: 'base', x: 2, _f: { name: 60, x: 70 } })], cursor: 7 })
    expect(changes).toEqual([])
    // the cursor passes the row all the same: the answer to the push will bring the record round again, or call for a repair
    expect(step).toEqual({ rows: [], cursor: 7 })
    expect(state.shown('nodes', 'n1')).toEqual({ name: 'mine', x: 1 })
    expect(JSON.stringify(state.nextBatch(10, 1e6).batch)).toBe(body)
  })

  it('is merged into the change queued behind one that has been sent', () => {
    const state = editing()
    state.nextBatch(10, 1e6)
    state.write([patch('n1', { name: 'mine again' })], T + 1)
    state.applyPage({ changes: [remote('n1', 7, { name: 'base', x: 2, _f: { name: 60, x: 70 } })], cursor: 7 })
    expect(state.shown('nodes', 'n1')).toEqual({ name: 'mine again', x: 2 })
    expect(queueOf(state).map((q) => [q.frozen, withoutF(q.op.data!)])).toEqual([[true, { name: 'mine', x: 1 }], [false, { name: 'mine again', x: 2 }]])
  })

  it('is held back when what is queued is a deletion', () => {
    const state = editing(del('n1'))
    const { changes } = state.applyPage({ changes: [remote('n1', 7, { name: 'theirs', _f: { name: 70 } })], cursor: 7 })
    expect(changes).toEqual([])
    expect(state.shown('nodes', 'n1')).toBeUndefined()
    expect(queueOf(state)[0].op.kind).toBe('delete')
  })

  it('is held back when the record was deleted from elsewhere under the queued change', () => {
    const state = editing()
    state.applyPage({ changes: [remote('n1', 7, null, { deleted: true })], cursor: 7 })
    const { changes } = state.applyPage({ changes: [remote('n1', 8, { name: 'back', _f: { name: 80 } })], cursor: 8 })
    expect(changes).toEqual([])
    expect(state.shown('nodes', 'n1')).toBeUndefined()
    expect(state.cursor).toBe(8)
  })

  it('is held back when there is nothing to merge by', () => {
    const state = editing()
    expect(state.applyPage({ changes: [remote('n1', 7, 'not an object')], cursor: 7 }).changes).toEqual([])
    expect(state.shown('nodes', 'n1')).toEqual({ name: 'mine', x: 1 })
  })

  it('does not hold back other records of the same page', () => {
    const state = editing()
    state.nextBatch(10, 1e6)
    const { changes } = state.applyPage({ changes: [remote('n1', 7, { name: 'x', _f: { name: 70 } }), remote('n2', 8, { v: 1 })], cursor: 8 })
    expect(changes).toEqual([{ collection: 'nodes', id: 'n2', before: null, after: { v: 1 } }])
  })
})

describe('a snapshot', () => {
  const snapshot = (generation: number, cursor: number, records: WireRecord[]) => ({ generation, cursor, records })

  it('replaces every row, and says what that did to what was shown', () => {
    const state = replica({ cursor: 3 })
    state.applyPage({ changes: [remote('stays', 4, { v: 1 }), remote('goes', 5, { v: 1 }), remote('alters', 6, { v: 1 }), remote('dead', 7, null, { deleted: true })], cursor: 7 })
    const { adopted, step, changes, replayed } = state.adopt(snapshot(1, 9, [remote('stays', 4, { v: 1 }), remote('alters', 8, { v: 2 }), remote('comes', 9, { v: 1 })]))
    expect(adopted).toBe(true)
    expect(replayed).toBe(0)
    expect(ordered(changes)).toEqual(ordered([
      { collection: 'nodes', id: 'goes', before: { v: 1 }, after: null },
      { collection: 'nodes', id: 'alters', before: { v: 1 }, after: { v: 2 } },
      { collection: 'nodes', id: 'comes', before: null, after: { v: 1 } },
    ]))
    expect(step).toEqual({
      replaceRows: [expect.objectContaining({ id: 'stays', seq: 4 }), expect.objectContaining({ id: 'alters', seq: 8 }), expect.objectContaining({ id: 'comes', seq: 9 })],
      generation: 1, cursor: 9, maxStamp: 90,
    })
    // the deletions that were remembered are gone with the rows they were
    expect(Object.keys(rowsOf(state)).sort()).toEqual(['nodes/alters', 'nodes/comes', 'nodes/stays'])
    expect([state.generation, state.cursor]).toEqual([1, 9])
  })

  it('is not adopted when it is older than what the replica has, and the debt is dropped all the same', () => {
    for (const [generation, cursor] of [[1, 9], [2, 4]]) {
      const state = replica({ generation: 2, cursor: 5, repairPending: true })
      const before = JSON.stringify(state.image())
      expect(state.owesRepair).toBe(true)
      expect(state.adopt(snapshot(generation, cursor, [remote('a', 1, { v: 1 })]))).toEqual({ adopted: false, step: null, changes: [], replayed: 0 })
      expect(JSON.stringify(state.image())).toBe(before)
      // dropped for this session only: the store still holds it, so a restart asks again
      expect(state.owesRepair).toBe(false)
      expect(state.image().repairPending).toBe(true)
    }
  })

  it('is adopted at the same generation and cursor, and at a later one of either', () => {
    for (const [generation, cursor] of [[2, 5], [2, 6], [3, 0]]) {
      const state = replica({ generation: 2, cursor: 5 })
      expect(state.adopt(snapshot(generation, cursor, [])).adopted).toBe(true)
      expect([state.generation, state.cursor]).toEqual([generation, cursor])
    }
  })

  it('pays the debt, and tells the store so in the same step', () => {
    const state = replica({ cursor: 5, repairPending: true })
    expect(state.adopt(snapshot(1, 6, [])).step).toEqual({ replaceRows: [], generation: 1, cursor: 6, repairPending: false })
    expect(state.owesRepair).toBe(false)
    // nothing to tell when nothing was owed, or when the debt was never the store's to hold
    const other = replica({ cursor: 5 })
    other.oweRepair()
    expect(other.owesRepair).toBe(true)
    expect(other.adopt(snapshot(1, 6, [])).step).toEqual({ replaceRows: [], generation: 1, cursor: 6 })
    expect(other.owesRepair).toBe(false)
  })

  it('restamps queued changes made under another generation, sent or not, and counts them', () => {
    const state = replica({ generation: 1, cursor: 5 })
    state.write([put('a', { v: 1 }), put('b', { v: 1 })], T)
    const { batch } = state.nextBatch(1, 1e6)
    const { step, replayed } = state.adopt(snapshot(2, 20, []))
    expect(replayed).toBe(2)
    expect(step!.ops!.map((q) => [q.op.opId, q.frozen, q.op.generation])).toEqual([['op1', true, 2], ['op2', false, 2]])
    // nothing of a sent change moved but its generation
    expect(JSON.stringify({ ...step!.ops![0].op, generation: 1 })).toBe(JSON.stringify(batch[0].op))
    expect(state.request(state.nextBatch(10, 1e6).batch).generation).toBe(2)
    // and a second snapshot of the same generation finds nothing left to restamp
    const again = state.adopt(snapshot(2, 21, []))
    expect(again.replayed).toBe(0)
    expect(again.step!.ops).toBeUndefined()
  })

  it('restamps changes made before the server was ever heard from', () => {
    const state = replica({ generation: 0 })
    state.write([put('a', { v: 1 })], T)
    expect(state.adopt(snapshot(1, 0, [])).replayed).toBe(1)
    expect(queueOf(state)[0].op.generation).toBe(1)
  })

  it('lays what is queued back over its rows, in order, so no local change disappears from view', () => {
    const state = replica({ cursor: 5 })
    state.applyPage({ changes: [remote('edited', 6, { v: 0, _f: { v: 60 } }), remote('deleted', 7, { v: 0 })], cursor: 7 })
    state.write([patch('edited', { v: 'mine' }), del('deleted'), put('made', { v: 'new' })], T)
    state.nextBatch(1, 1e6)
    state.write([patch('edited', { w: 'later' })], T + 1)
    const { changes, step } = state.adopt(snapshot(1, 12, [remote('edited', 10, { v: 'theirs', _f: { v: 100 } }), remote('deleted', 11, { v: 'theirs' }), remote('other', 12, { v: 1 })]))
    expect(state.shown('nodes', 'edited')).toEqual({ v: 'mine', w: 'later' })
    expect(state.shown('nodes', 'deleted')).toBeUndefined()
    expect(state.shown('nodes', 'made')).toEqual({ v: 'new' })
    // nothing the user did shows as changed: only what came from elsewhere
    expect(changes).toEqual([{ collection: 'nodes', id: 'other', before: null, after: { v: 1 } }])
    // each laid-over row keeps the place in the feed of the row it covers, so a later pull still knows which is newer
    const rows = Object.fromEntries(step!.replaceRows!.map((r) => [r.id, r]))
    expect([rows.edited.seq, rows.deleted.seq, rows.made.seq, rows.other.seq]).toEqual([10, 11, 0, 12])
    expect(rows.deleted).toMatchObject({ deleted: true, data: null })
    expect(state.pending).toBe(4)
  })

  it('passes over a queued put that has lost its payload', () => {
    const broken: QueuedOp = { n: 1, frozen: false, op: { opId: 'o1', collection: 'nodes', id: 'a', kind: 'put', updatedAt: 5, generation: 1 } }
    const state = replica({ ops: [broken] })
    state.adopt(snapshot(1, 3, [remote('a', 3, { v: 'theirs' })]))
    expect(state.shown('nodes', 'a')).toEqual({ v: 'theirs' })
  })

  it('keeps a record the snapshot marks as deleted as a deletion', () => {
    const state = replica()
    state.adopt(snapshot(1, 3, [remote('a', 3, { v: 1 }, { deleted: true })]))
    expect(state.shown('nodes', 'a')).toBeUndefined()
    expect(rowsOf(state)['nodes/a']).toMatchObject({ deleted: true, data: null })
  })

  it('refuses a snapshot it cannot store, before changing anything', () => {
    const state = replica({ cursor: 2 })
    state.write([put('mine', { v: 1 })], T)
    const before = JSON.stringify(state.image())
    const bad: unknown[] = [snapshot(1, 5, [{ ...remote('a', 3, {}), id: 5 } as never]), { generation: 1, cursor: 5 }, { generation: '1', cursor: 5, records: [] }, { generation: 1, cursor: -5, records: [] }]
    for (const snap of bad) expect(() => state.adopt(snap as never)).toThrow(TypeError)
    expect(JSON.stringify(state.image())).toBe(before)
  })
})

describe('a replica brought back from what was kept', () => {
  it('shows what it showed, with its queue in order, and carries on numbering where it left off', () => {
    const first = replica({ cursor: 2 })
    first.applyPage({ changes: [remote('r', 3, { v: 1 })], cursor: 3 })
    first.write([put('a', { v: 1 }), put('b', { v: 1 })], T)
    first.nextBatch(1, 1e6)
    const kept = first.image()
    // a store gives the queue back in its own order
    const state = new ReplicaState({ ...kept, ops: [...kept.ops].reverse() }, () => 'next')
    expect(ordered(state.image())).toEqual(ordered(kept))
    expect(state.shown('nodes', 'a')).toEqual({ v: 1 })
    expect(state.clientId).toBe('c1')
    // what had been sent goes again first, exactly as it was
    const again = state.nextBatch(1, 1e6)
    expect(again.step).toBeNull()
    expect(again.batch[0]).toEqual(kept.ops[0])
    state.write([put('c', { v: 1 })], T + 1)
    expect(queueOf(state).map((q) => q.n)).toEqual([1, 2, 3])
  })

  it('resumes its clock from the largest stamp anywhere in what was kept', () => {
    const row: Row = { collection: 'nodes', id: 'a', data: { v: 1, _f: { v: 500 } }, updatedAt: 400, deleted: false, seq: 1 }
    const dead: Row = { collection: 'nodes', id: 'd', data: null, updatedAt: 600, deleted: true, seq: 2 }
    const queued: QueuedOp = { n: 1, frozen: false, op: { opId: 'o', collection: 'nodes', id: 'q', kind: 'put', data: { v: 1, _f: { v: 800 } }, updatedAt: 700, generation: 1 } }
    const cases: [Partial<StoreImage>, number][] = [[{ maxStamp: 900 }, 900], [{ rows: [row] }, 500], [{ rows: [row, dead] }, 600], [{ ops: [queued] }, 800], [{ maxStamp: 50, rows: [row], ops: [{ ...queued, op: { ...queued.op, kind: 'delete', data: undefined } }] }, 700], [{ maxStamp: 2 ** 60 }, 0]]
    for (const [image, last] of cases) {
      // the wall clock reads earlier than it did before the restart
      const step = replica(image).write([put('new', {})], 0)!
      expect(step.rows![0].updatedAt).toBe(last + 1)
      expect(step.maxStamp).toBe(last + 1)
    }
  })

  it('tells the store the clock only when it has moved since the store was last told', () => {
    const state = replica({ maxStamp: at(T) + 5 })
    expect(state.nextBatch(1, 1e6).step).toBeNull()
    expect(state.applyPage({ changes: [remote('a', 1, {})], cursor: 1 }).step!.maxStamp).toBeUndefined()
    expect(state.write([put('b', {})], T)!.maxStamp).toBe(at(T) + 6)
    expect(state.nextBatch(1, 1e6).step!.maxStamp).toBeUndefined()
  })
})

describe('when the store is given up on', () => {
  it('gives every change that has not been sent a new id, and leaves the ones that may have been', () => {
    let made = 0
    const sent: QueuedOp = { n: 1, frozen: true, op: { opId: 'sent-before', collection: 'nodes', id: 'a', kind: 'put', data: { v: 1 }, updatedAt: 5, generation: 1 } }
    const state = new ReplicaState(empty({ ops: [sent] }), () => `op${++made}`)
    state.write([put('b', { v: 1 }), put('c', { v: 1 }), put('d', { v: 1 })], T)
    // `b` is frozen and the store has saved that; `c` is frozen, but the store never came to hear of it
    const first = state.nextBatch(2, 1e6).batch
    state.seal(first)
    const second = state.nextBatch(3, 1e6).batch
    expect(state.current(second)).toBe(true)
    state.reissue()
    expect(queueOf(state).map((q) => [q.op.id, q.op.opId, q.frozen])).toEqual([['a', 'sent-before', true], ['b', 'op1', true], ['c', 'op4', false], ['d', 'op5', false]])
    // a batch chosen before is no longer what is queued, and must be chosen again
    expect(state.current(second)).toBe(false)
    expect(state.current(first)).toBe(true)
    // nothing but the id moved
    expect(queueOf(state)[2].op).toEqual({ ...second[2].op, opId: 'op4' })
    // and what has a new id takes later changes in again
    state.write([put('c', { v: 2 })], T + 1)
    expect(state.pending).toBe(4)
  })

  it('does not count a change as saved once it has been answered', () => {
    const state = replica()
    state.write([put('a', { v: 1 })], T)
    const { batch } = state.nextBatch(1, 1e6)
    state.settle(batch, [{ opId: 'op1', result: { kind: 'applied', seq: 1 } }])
    state.seal(batch)
    expect(state.current(batch)).toBe(false)
    state.write([put('a', { v: 2 })], T + 1)
    state.reissue()
    expect(queueOf(state).map((q) => q.op.opId)).toEqual(['op3'])
  })
})

describe('the steps a replica gives', () => {
  /** Random changes from every source, each step saved as it is given. */
  async function run(seed: number) {
    const random = rng(seed)
    const store = memoryStore(empty())
    const state = new ReplicaState(await store.load())
    let seq = 0, generation = 1
    const ids = ['a', 'b', 'c', 'd']
    const save = (step: StoreStep | null) => (step ? store.commit(step) : undefined)
    for (let i = 0; i < 60; i++) {
      const id = random.pick(ids), roll = random.next()
      if (roll < 0.35) await save(state.write([random.pick<Write>([put(id, { v: i, w: random.int(3) }), patch(id, { v: i }), patch(id, undefined, ['w']), del(id)])], T + i))
      else if (roll < 0.5) await save(state.nextBatch(1 + random.int(3), 1e6).step)
      else if (roll < 0.65) {
        const { batch, step } = state.nextBatch(3, 1e6)
        await save(step)
        await save(state.settle(batch, batch.filter(() => random.chance(0.7)).map((q) => ({ opId: q.op.opId, result: random.chance(0.8) ? { kind: 'applied', seq: ++seq } : { kind: 'skipped', reason: 'x' } }))).step)
      } else if (roll < 0.9) {
        const changes = [random.chance(0.2) ? remote(id, ++seq, null, { deleted: true }) : remote(id, ++seq, { v: `r${i}`, _f: { v: at(T + i) + random.int(9) } })]
        await save(state.applyPage({ changes, cursor: seq }).step)
      } else {
        if (random.chance(0.3)) generation++
        await save(state.adopt({ generation, cursor: seq, records: ids.filter(() => random.chance(0.5)).map((r) => remote(r, ++seq, { v: `s${i}` })) }).step)
      }
    }
    return { state, store }
  }

  it('rebuild its state exactly, when they are saved in the order they were given', async () => {
    for (let seed = 1; seed <= 40; seed++) {
      const { state, store } = await run(seed)
      expect(ordered(sortRows(store.image())), `seed ${seed}`).toEqual(ordered(sortRows(state.image())))
      // and a replica brought back from the store shows what the first one showed
      const back = new ReplicaState(store.image())
      expect(ordered(back.list('nodes').sort((a, b) => a.id.localeCompare(b.id))), `seed ${seed}`).toEqual(ordered(state.list('nodes').sort((a, b) => a.id.localeCompare(b.id))))
    }
  })
})

const sortRows = (image: StoreImage) => ({ ...image, rows: [...image.rows].sort((a, b) => a.id.localeCompare(b.id)) })
