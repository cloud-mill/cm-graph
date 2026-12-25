/**
 * What every `LocalStore` must do, as checks that can be run against any of them.
 *
 * No test framework is used here: a check is a function that throws when the store is wrong. That is so the very same
 * checks can run in two places: under Vitest against the memory store, and inside a real browser against the
 * IndexedDB store (`e2e/sync-store.spec.ts`), where there is no Vitest.
 *
 * Each check is given `open`, which gives a store on the state of that name. Opening a name again, after the store
 * before it was closed, stands for a restart: the new store must find what the old one saved.
 */
import { type LocalStore, type QueuedOp, type Row, type StoreImage, type StoreStep } from '../../sync/api'

export type OpenStore = (name: string) => LocalStore | Promise<LocalStore>

const ordered = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(ordered)
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, ordered((v as Record<string, unknown>)[k])]))
  return v
}

function same(actual: unknown, expected: unknown, what: string) {
  const a = JSON.stringify(ordered(actual)), e = JSON.stringify(ordered(expected))
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`)
}

function truthy(v: unknown, what: string) {
  if (!v) throw new Error(what)
}

async function refuses(work: () => Promise<unknown>, what: string) {
  let refused = false
  try { await work() } catch { refused = true }
  if (!refused) throw new Error(`${what}: it was taken, and should have been refused`)
}

const row = (collection: string, id: string, data: Row['data'], more: Partial<Row> = {}): Row => ({ collection, id, data, updatedAt: 1, deleted: false, seq: 0, ...more })
const op = (n: number, opId: string, more: Partial<QueuedOp['op']> = {}, frozen = false): QueuedOp =>
  ({ n, frozen, op: { opId, collection: 'nodes', id: `r${n}`, kind: 'put', data: { v: n, _f: { v: n } }, updatedAt: n, generation: 1, ...more } })

/** A store's rows in an order that does not depend on the store. */
const sorted = (image: StoreImage) => ({ ...image, rows: [...image.rows].sort((a, b) => `${a.collection}\n${a.id}`.localeCompare(`${b.collection}\n${b.id}`)) })

/** Close the store and open the name again, as a restart would. */
async function restart(open: OpenStore, name: string, store: LocalStore): Promise<{ store: LocalStore; image: StoreImage }> {
  await store.close()
  const next = await open(name)
  return { store: next, image: sorted(await next.load()) }
}

export const storeContract: Record<string, (open: OpenStore, name: string) => Promise<void>> = {
  async 'a store that has never been used gives a new replica'(open, name) {
    const store = await open(name)
    const image = await store.load()
    truthy(typeof image.clientId === 'string' && image.clientId.length >= 8, 'a client id is made')
    same({ ...image, clientId: '' }, { clientId: '', generation: 0, cursor: 0, repairPending: false, maxStamp: 0, rows: [], ops: [] }, 'a new replica')
    await store.close()
  },

  async 'the client id is made once and kept'(open, name) {
    const store = await open(name)
    const first = (await store.load()).clientId
    same((await store.load()).clientId, first, 'loaded twice')
    const again = await restart(open, name, store)
    same(again.image.clientId, first, 'after a restart')
    // and it is the id of this state alone
    const other = await open(name + '-other')
    truthy((await other.load()).clientId !== first, 'two replicas have two ids')
    await again.store.close()
    await other.close()
  },

  async 'rows are kept by collection and id, deleted ones included'(open, name) {
    const store = await open(name)
    await store.load()
    await store.commit({ rows: [row('nodes', 'a', { x: 1, _f: { x: 5 } }, { updatedAt: 5, seq: 3 }), row('edges', 'a', { from: 'a' }), row('nodes', 'b', null, { deleted: true, updatedAt: 9, seq: 4 })] })
    // the same name in another collection is another record; putting a record again replaces it
    await store.commit({ rows: [row('nodes', 'a', { x: 2, _f: { x: 7 } }, { updatedAt: 7, seq: 6 })] })
    const { store: next, image } = await restart(open, name, store)
    same(image.rows, [row('edges', 'a', { from: 'a' }), row('nodes', 'a', { x: 2, _f: { x: 7 } }, { updatedAt: 7, seq: 6 }), row('nodes', 'b', null, { deleted: true, updatedAt: 9, seq: 4 })], 'the rows')
    await next.close()
  },

  async 'queued changes come back in the order of n, whatever order they were put in'(open, name) {
    const store = await open(name)
    await store.load()
    await store.commit({ ops: [op(3, 'c'), op(1, 'a')] })
    await store.commit({ ops: [op(2, 'b')] })
    same((await store.load()).ops.map((q) => q.op.opId), ['a', 'b', 'c'], 'at once')
    const { store: next, image } = await restart(open, name, store)
    same(image.ops, [op(1, 'a'), op(2, 'b'), op(3, 'c')], 'after a restart')
    await next.close()
  },

  async 'a queued change put again replaces the one with its id'(open, name) {
    const store = await open(name)
    await store.load()
    await store.commit({ ops: [op(1, 'a'), op(2, 'b')] })
    // frozen, restamped, rewritten: each is the same change put again
    await store.commit({ ops: [op(1, 'a', { generation: 2 }, true)] })
    await store.commit({ ops: [op(2, 'b', { kind: 'delete', data: undefined, updatedAt: 9 })] })
    const { store: next, image } = await restart(open, name, store)
    same(image.ops, [op(1, 'a', { generation: 2 }, true), { n: 2, frozen: false, op: { opId: 'b', collection: 'nodes', id: 'r2', kind: 'delete', updatedAt: 9, generation: 1 } }], 'the queue')
    await next.close()
  },

  async 'queued changes are dropped by id, and an id that is not there is passed over'(open, name) {
    const store = await open(name)
    await store.load()
    await store.commit({ ops: [op(1, 'a'), op(2, 'b'), op(3, 'c')] })
    await store.commit({ dropOps: ['b', 'never-there'] })
    const { store: next, image } = await restart(open, name, store)
    same(image.ops.map((q) => q.op.opId), ['a', 'c'], 'the queue')
    await next.close()
  },

  async 'replacing the rows drops every one of them first'(open, name) {
    const store = await open(name)
    await store.load()
    await store.commit({ rows: [row('nodes', 'a', { x: 1 }), row('nodes', 'b', { x: 1 }), row('edges', 'e', { x: 1 })], ops: [op(1, 'a')] })
    await store.commit({ replaceRows: [row('nodes', 'b', { x: 2 }, { seq: 8 })], generation: 2, cursor: 8 })
    let { store: next, image } = await restart(open, name, store)
    same(image.rows, [row('nodes', 'b', { x: 2 }, { seq: 8 })], 'only the new rows')
    // the queue is not rows: it stays
    same(image.ops.map((q) => q.op.opId), ['a'], 'the queue')
    same([image.generation, image.cursor], [2, 8], 'the numbers of the same step')
    // replacing with nothing leaves nothing
    await next.load()
    await next.commit({ replaceRows: [] })
    ;({ store: next, image } = await restart(open, name, next))
    same(image.rows, [], 'no rows')
    await next.close()
  },

  async 'the parts of a step are applied in the order the contract gives'(open, name) {
    const store = await open(name)
    await store.load()
    await store.commit({ rows: [row('nodes', 'old', { x: 1 })], ops: [op(1, 'a'), op(2, 'b')] })
    // rows are replaced, then put; changes are dropped, then put: so what a step both removes and gives is there afterwards
    const step: StoreStep = {
      replaceRows: [row('nodes', 'a', { from: 'replace' }), row('nodes', 'b', { from: 'replace' })],
      rows: [row('nodes', 'b', { from: 'rows' }), row('nodes', 'c', { from: 'rows' })],
      dropOps: ['a', 'b'],
      ops: [op(2, 'b', { updatedAt: 99 })],
    }
    await store.commit(step)
    const { store: next, image } = await restart(open, name, store)
    same(image.rows, [row('nodes', 'a', { from: 'replace' }), row('nodes', 'b', { from: 'rows' }), row('nodes', 'c', { from: 'rows' })], 'the rows')
    same(image.ops, [op(2, 'b', { updatedAt: 99 })], 'the queue')
    await next.close()
  },

  async 'each number changes only when a step gives it'(open, name) {
    let store = await open(name)
    await store.load()
    const expected = { generation: 0, cursor: 0, repairPending: false, maxStamp: 0 }
    const steps: StoreStep[] = [{ generation: 3 }, { cursor: 41 }, { repairPending: true }, { maxStamp: 2 ** 53 - 1 }, { rows: [row('nodes', 'a', {})] }, { repairPending: false, cursor: 42 }, { generation: 4, maxStamp: 7 }]
    for (const step of steps) {
      await store.commit(step)
      Object.assign(expected, Object.fromEntries(Object.entries(step).filter(([k]) => k in expected)))
      const again = await restart(open, name, store)
      store = again.store
      const { generation, cursor, repairPending, maxStamp } = again.image
      same({ generation, cursor, repairPending, maxStamp }, expected, `after ${JSON.stringify(Object.keys(step))}`)
    }
    await store.close()
  },

  async 'a step that cannot be saved leaves nothing of itself behind'(open, name) {
    const store = await open(name)
    await store.load()
    await store.commit({ rows: [row('nodes', 'kept', { x: 1 })], ops: [op(1, 'a')], cursor: 5 })
    // the second row holds something no store can keep; the first, and everything else in the step, is fine
    const bad = { rows: [row('nodes', 'half', { x: 1 }), row('nodes', 'bad', { f: (() => {}) as unknown as null })], replaceRows: [], dropOps: ['a'], ops: [op(2, 'b')], cursor: 9, generation: 9, repairPending: true, maxStamp: 9 }
    await refuses(() => store.commit(bad), 'a step with a value that cannot be stored')
    // the store goes on working, and holds exactly what it held before
    await store.commit({ rows: [row('nodes', 'after', { x: 2 })] })
    const { store: next, image } = await restart(open, name, store)
    same(image.rows, [row('nodes', 'after', { x: 2 }), row('nodes', 'kept', { x: 1 })], 'the rows')
    same(image.ops.map((q) => q.op.opId), ['a'], 'the queue')
    same([image.generation, image.cursor, image.repairPending, image.maxStamp], [0, 5, false, 0], 'the numbers')
    await next.close()
  },

  async 'steps are kept in the order they were given'(open, name) {
    const store = await open(name)
    await store.load()
    // one after another, as a replica gives them: the last word on each thing is the last step that named it
    for (let i = 1; i <= 25; i++) await store.commit({ rows: [row('nodes', 'a', { v: i }, { updatedAt: i })], ops: [op(1, 'a', { updatedAt: i })], cursor: i })
    const { store: next, image } = await restart(open, name, store)
    same(image.rows, [row('nodes', 'a', { v: 25 }, { updatedAt: 25 })], 'the row')
    same(image.ops, [op(1, 'a', { updatedAt: 25 })], 'the queued change')
    same(image.cursor, 25, 'the cursor')
    await next.close()
  },

  async 'values come back exactly as they went in'(open, name) {
    const store = await open(name)
    await store.load()
    const odd = JSON.parse('{"__proto__": {"x": 1}, "constructor": null, "": 0, "naïve ☃ 🚀": "\\u0000\\n\\"", "deep": [1, [2, {"three": [null, true, false, -0.5, 1e21]}]], "_f": {"deep": 9007199254740991}}') as Row['data']
    const rows = [row('nodes', 'a/b\nc', odd, { updatedAt: 2 ** 53 - 1, seq: 2 ** 53 - 1 }), row('nodes ', 'a', {}), row('nodes', ' a', {}), row('n', 'odesa', {}), row('☃', '🚀', [1, 'two'] as unknown as Row['data'])]
    const big: QueuedOp = op(1, 'big', { data: { text: 'x'.repeat(300_000), _f: { text: 1 } } })
    await store.commit({ rows, ops: [big] })
    const { store: next, image } = await restart(open, name, store)
    same(image.rows, sorted({ rows } as StoreImage).rows, 'the rows')
    same(image.ops, [big], 'the queued change')
    // a field called `__proto__` is still a field, and not the prototype of what came back
    const back = image.rows.find((r) => r.id === 'a/b\nc')!.data as Record<string, unknown>
    truthy(Object.prototype.hasOwnProperty.call(back, '__proto__'), '`__proto__` is a field of its own')
    await next.close()
  },

  async 'a closed store takes no more steps'(open, name) {
    const store = await open(name)
    await store.load()
    await store.commit({ rows: [row('nodes', 'a', { x: 1 })] })
    await store.close()
    await refuses(() => store.commit({ rows: [row('nodes', 'b', { x: 1 })] }), 'a step after closing')
    // closing twice is nothing
    await store.close()
    const next = await open(name)
    same((await next.load()).rows, [row('nodes', 'a', { x: 1 })], 'what was saved before closing')
    await next.close()
  },

  async 'a whole session comes back as it was left'(open, name) {
    // the steps a replica gives over a first boot, some local changes, a push, a pull and a restore, in order
    let store = await open(name)
    const { clientId } = await store.load()
    const steps: StoreStep[] = [
      { rows: [row('nodes', 'n1', { name: 'a', _f: { name: 100 } }, { updatedAt: 100 })], ops: [op(1, 'o1', { id: 'n1', data: { name: 'a', _f: { name: 100 } }, updatedAt: 100, generation: 0 })], maxStamp: 100 },
      { replaceRows: [row('nodes', 'n1', { name: 'a', _f: { name: 100 } }, { updatedAt: 100 })], ops: [op(1, 'o1', { id: 'n1', data: { name: 'a', _f: { name: 100 } }, updatedAt: 100, generation: 1 })], generation: 1, cursor: 0 },
      { ops: [op(1, 'o1', { id: 'n1', data: { name: 'a', _f: { name: 100 } }, updatedAt: 100, generation: 1 }, true)] },
      { dropOps: ['o1'] },
      { rows: [row('nodes', 'n1', { name: 'a', _f: { name: 100 } }, { updatedAt: 100, seq: 1 }), row('nodes', 'n2', { name: 'b', _f: { name: 150 } }, { updatedAt: 150, seq: 2 })], cursor: 2, maxStamp: 150 },
      { rows: [row('nodes', 'n2', null, { updatedAt: 160, deleted: true, seq: 2 })], ops: [{ n: 2, frozen: false, op: { opId: 'o2', collection: 'nodes', id: 'n2', kind: 'delete', updatedAt: 160, generation: 1 } }], maxStamp: 160 },
      { ops: [{ n: 2, frozen: true, op: { opId: 'o2', collection: 'nodes', id: 'n2', kind: 'delete', updatedAt: 160, generation: 1 } }] },
      { dropOps: ['o2'], repairPending: true },
      { replaceRows: [row('nodes', 'n3', { name: 'c', _f: { name: 170 } }, { updatedAt: 170, seq: 9 })], generation: 2, cursor: 9, repairPending: false, maxStamp: 170 },
    ]
    for (const [i, step] of steps.entries()) {
      await store.commit(step)
      // a restart may fall between any two steps
      if (i % 3 === 2) store = (await restart(open, name, store)).store
    }
    const { store: next, image } = await restart(open, name, store)
    same(image, { clientId, generation: 2, cursor: 9, repairPending: false, maxStamp: 170, rows: [row('nodes', 'n3', { name: 'c', _f: { name: 170 } }, { updatedAt: 170, seq: 9 })], ops: [] }, 'the whole state')
    await next.close()
  },
}
