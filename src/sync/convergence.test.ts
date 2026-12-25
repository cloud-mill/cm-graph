/**
 * Many replicas, one server, and everything that can go wrong going wrong at random: changes of every kind made on
 * every replica while requests are lost, answered twice or held up, connections drop, replicas are reloaded or crash,
 * clocks disagree and the workspace is restored under them.
 *
 * When the dust settles, every replica must show exactly what the server holds, with nothing left to send. And no
 * change may have gone missing on the way: each replica keeps writing a field of its own on records nobody deletes,
 * and that field must end up holding the last thing its replica wrote, on the server and so on every replica.
 *
 * A run is decided by its seed alone, and a failure names the seed. `SYNC_SEED=1234 npx vitest run src/sync/convergence`
 * runs that one again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type Fields, type Json, type PushRequest, type StoreImage, type Write } from './api'
import { PER_MS } from './hlc'
import { FakeServer } from '../test/sync/fakeServer'
import { type Rig, ordered, rig, rng, settle, shownBy } from '../test/sync/kit'

const T0 = Date.UTC(2026, 0, 1)
const COLLECTIONS = ['nodes', 'edges', 'stable']
const IDS = ['a', 'b', 'c', 'd', 'e', 'forbidden']
const STABLE = ['s1', 's2']
const FIELDS = ['name', 'x', 'y', 'props']

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
})

afterEach(() => {
  vi.useRealTimers()
})

interface Profile {
  /** how many things happen in a run */
  steps: number
  /** `in-place` puts back what the server holds, under a new generation: nothing acknowledged is lost. `older` goes back to an earlier state, as a real restore does */
  restore: 'none' | 'in-place' | 'older'
  /** replicas are sometimes killed without warning: what their store had not saved yet is gone */
  crashes: boolean
}

interface Peer {
  index: number
  rig: Rig
  readOnly: boolean
  options: Parameters<typeof rig>[0]
  /** the last value this replica wrote to its own field of each stable record */
  last: Map<string, number>
  release: (() => void) | null
}

async function run(seed: number, profile: Profile) {
  const random = rng(seed)
  const server = new FakeServer()
  server.resurrect = !random.chance(0.25)
  server.validate = (op) => (op.id === 'forbidden' && op.kind === 'put' ? 'forbidden' : null)
  for (const id of STABLE) server.seed('stable', id, { shared: 0, _f: { shared: 1 } }, 1)
  const backups: ReturnType<FakeServer['snapshot']>['records'][] = []
  let restores = 0, counter = 0
  /** every connection any replica has had, sessions that were closed or killed included */
  const wires: Rig['wire'][] = []

  const start = async (index: number, readOnly: boolean, image?: StoreImage): Promise<Peer> => {
    // every replica has a clock of its own, wrong by up to five seconds either way
    const skew = random.int(10_000) - 5_000
    const options = {
      server,
      readOnly,
      now: () => Date.now() + skew,
      config: { pushBatch: 1 + random.int(4), pushBytes: random.pick([200, 1_000, 1 << 20]), pullLimit: 1 + random.int(4), flushDebounce: random.pick([0, 5, 25]), retryInitial: 50, retryMax: 400, reconcileInterval: 5_000 },
      prepare: (wire: Rig['wire']) => { wire.latency = () => random.int(30) },
    }
    const made = await rig({ ...options, image })
    wires.push(made.wire)
    return { index, readOnly, options, rig: made, last: new Map(), release: null }
  }

  const peers: Peer[] = []
  const writers = 2 + random.int(3)
  for (let i = 0; i < writers; i++) peers.push(await start(i, false))
  peers.push(await start(writers, true))

  const value = (): Json => random.pick<Json>([random.int(5), `v${random.int(5)}`, null, true, [random.int(3)], { deep: random.int(3) }])
  const fields = (): Fields => Object.fromEntries(FIELDS.filter(() => random.chance(0.5)).map((f) => [f, value()]))

  /** One local change of a random kind, on anything but the stable records. */
  const change = (): Write => {
    const collection = random.pick(['nodes', 'edges']), id = random.pick(IDS)
    const roll = random.next()
    if (roll < 0.35) return { kind: 'put', collection, id, data: fields() }
    if (roll < 0.65) return { kind: 'patch', collection, id, set: fields() }
    if (roll < 0.8) return { kind: 'patch', collection, id, remove: [random.pick(FIELDS)] }
    return { kind: 'delete', collection, id }
  }

  for (let step = 0; step < profile.steps; step++) {
    const peer = random.pick(peers), { wire, replica } = peer.rig
    const roll = random.next()
    if (roll < 0.3) {
      if (!peer.readOnly) replica.write(Array.from({ length: 1 + random.int(3) }, change))
    } else if (roll < 0.5) {
      // the replica's own field, and sometimes the one they all share
      const id = random.pick(STABLE), mine = ++counter
      const set: Fields = { [`p${peer.index}`]: mine }
      if (random.chance(0.3)) set.shared = mine
      if (replica.write([{ kind: 'patch', collection: 'stable', id, set }])) peer.last.set(id, mine)
    } else if (roll < 0.62) wire.fail(random.pick(['before', 'after', 'twice'] as const), random.pick([undefined, 'push', 'pull', 'snapshot'] as const))
    else if (roll < 0.7) {
      if (wire.down) wire.mend()
      else wire.cut()
    } else if (roll < 0.74) wire.deaf = !wire.deaf
    else if (roll < 0.78) {
      if (peer.release) peer.release()
      peer.release = peer.release ? null : wire.hold()
    } else if (roll < 0.84) {
      // the page is reloaded: closed properly, or (if the run allows it) gone without warning
      const crash = profile.crashes && random.chance(0.5)
      let image: StoreImage
      if (crash) {
        image = peer.rig.store.image()
        void replica.close()
        peer.last.clear()
      } else {
        await replica.close()
        image = peer.rig.store.image()
      }
      peer.release?.()
      const next = await start(peer.index, peer.readOnly, image)
      peers[peers.indexOf(peer)] = { ...next, last: peer.last }
    } else if (roll < 0.87) {
      // someone who is not one of these replicas changes a record
      const stamp = (Date.now() + random.int(2_000) - 1_000) * PER_MS
      const data = fields(), collection = random.pick(['nodes', 'edges']), id = random.pick(IDS.filter((i) => i !== 'forbidden'))
      if (random.chance(0.2)) server.seed(collection, id, null, stamp, true)
      else server.seed(collection, id, { ...data, _f: Object.fromEntries(Object.keys(data).map((f) => [f, stamp])) }, stamp)
    } else if (roll < 0.9) {
      if (profile.restore === 'older') backups.push(server.snapshot().records)
      if (profile.restore !== 'none' && restores < 2 && random.chance(0.5)) {
        restores++
        server.restore(profile.restore === 'older' && backups.length ? random.pick(backups) : server.snapshot().records)
      }
    } else await settle(random.int(600))
    await settle(random.int(40))
  }

  // everything is mended, and left alone for long enough that every retry and every reconcile has had its turn
  for (const peer of peers) {
    peer.release?.()
    peer.rig.wire.deaf = false
    if (peer.rig.wire.down) peer.rig.wire.mend()
  }
  await settle(30_000)
  // a replica looks at the server every few seconds whether or not it has a reason to: wait out any that is doing so just now
  for (let i = 0; i < 100 && peers.some((peer) => peer.rig.replica.status().phase !== 'synced'); i++) await settle(7)

  const held = ordered(server.shown())
  for (const peer of peers) {
    const what = `replica ${peer.index}${peer.readOnly ? ' (read-only)' : ''}`
    expect(ordered(shownBy(peer.rig.replica, COLLECTIONS)), `${what} shows what the server holds`).toEqual(held)
    expect(peer.rig.replica.status(), `${what} is at rest`).toMatchObject({ phase: 'synced', pending: 0, durable: true, generation: server.generation })
    // and its store holds the same, for next time
    await peer.rig.replica.flushed()
    const image = peer.rig.store.image()
    expect([image.generation, image.cursor, image.ops.length, image.repairPending], `${what} has saved where it is`).toEqual([server.generation, peer.rig.replica.status().cursor, 0, false])
    if (profile.restore !== 'older') {
      for (const [id, mine] of peer.last) expect(held[`stable/${id}`]?.[`p${peer.index}`], `the last change ${what} made to stable/${id} is kept`).toBe(mine)
    }
  }
  expect(server.shown()['nodes/forbidden'] ?? server.shown()['edges/forbidden'], 'nothing the server refuses is ever stored').toBeUndefined()
  // Once a change has been sent it only ever goes again as it went, through retries, reloads and crashes alike: the server
  // knows a change by its id, and would take a second, different one under the same id for the first
  const sentAs = new Map<string, string>(), altered: string[] = []
  for (const wire of wires) {
    for (const body of wire.pushes) {
      for (const op of (JSON.parse(body) as PushRequest).ops) {
        // all but the generation it was sent to, which a restore is allowed to move
        const text = JSON.stringify({ ...op, generation: 0 })
        if ((sentAs.get(op.opId) ?? text) !== text) altered.push(op.opId)
        sentAs.set(op.opId, text)
      }
    }
  }
  expect(altered, 'no change was sent twice under one id as two different changes').toEqual([])
  for (const peer of peers) await peer.rig.replica.close()
  return { applied: server.applied.length, restores, seq: server.seq, generation: server.generation, held: JSON.stringify(held) }
}

/** Run every seed of a range; a failure is thrown again with its seed in front. */
async function runs(from: number, count: number, profile: Profile) {
  const only = Number(process.env.SYNC_SEED)
  const seeds = only ? [only] : Array.from({ length: count }, (_, i) => from + i)
  const faults = vi.spyOn(console, 'error').mockImplementation(() => {})
  let applied = 0, restores = 0
  for (const seed of seeds) {
    vi.setSystemTime(T0)
    try {
      const done = await run(seed, profile)
      applied += done.applied
      restores += done.restores
      expect(faults, 'the engine reported no fault of its own').not.toHaveBeenCalled()
    } catch (e) {
      throw new Error(`seed ${seed} (${JSON.stringify(profile)}): ${(e as Error).message}`, { cause: e })
    }
  }
  return { applied, restores, seeds: seeds.length }
}

// each of these is hundreds of runs: far more than the usual few seconds is allowed, for a slow machine
const LONG = 120_000

describe('replicas converge on what the server holds, and lose nothing on the way', () => {
  it('through lost, repeated and delayed requests, dropped connections, clean reloads and disagreeing clocks', async () => {
    const done = await runs(1, 100, { steps: 120, restore: 'none', crashes: false })
    // the runs really did something
    expect(done.applied).toBeGreaterThan(done.seeds * 20)
  }, LONG)

  it('through all that and the workspace being put back under a new generation', async () => {
    const done = await runs(1_001, 100, { steps: 120, restore: 'in-place', crashes: false })
    expect(done.restores).toBeGreaterThan(done.seeds === 1 ? -1 : done.seeds / 4)
  }, LONG)

  it('through all that and replicas being killed without warning', async () => {
    const done = await runs(2_001, 75, { steps: 120, restore: 'in-place', crashes: true })
    expect(done.applied).toBeGreaterThan(done.seeds * 20)
  }, LONG)

  it('through all that and the workspace going back to an earlier state', async () => {
    const done = await runs(3_001, 75, { steps: 120, restore: 'older', crashes: true })
    expect(done.restores).toBeGreaterThan(done.seeds === 1 ? -1 : done.seeds / 4)
  }, LONG)

  it('by runs that are the same every time for the same seed', async () => {
    const profile: Profile = { steps: 200, restore: 'in-place', crashes: true }
    const first = await run(7, profile)
    vi.setSystemTime(T0)
    const second = await run(7, profile)
    expect(second).toEqual(first)
    expect(first.applied).toBeGreaterThan(20)
    vi.setSystemTime(T0)
    expect((await run(8, profile)).held).not.toBe(first.held)
  })

  it('through long runs', async () => {
    const done = await runs(4_001, 5, { steps: 1_200, restore: 'in-place', crashes: true })
    expect(done.applied).toBeGreaterThan(done.seeds * 200)
  }, LONG)
})
