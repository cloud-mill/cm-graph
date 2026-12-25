/**
 * A `LocalStore` that keeps a replica's state in memory: for tests, and for a replica that need not outlive its page
 * (a second tab on a workspace whose saved state another tab already owns).
 *
 * It is also the plainest statement of what a store has to do, and `idb.ts` does the same with a database behind it.
 */
import { type LocalStore, type QueuedOp, type Row, type StoreImage, type StoreStep } from './api'
import { newId } from './id'

export interface MemoryStore extends LocalStore {
  /** What is held now, as `load` would give it: a copy, so looking does not disturb it */
  image(): StoreImage
  /** While true every `commit` is refused and nothing of it is kept, as a store that is full or has been taken away would do */
  failing: boolean
  /** How many steps have been kept */
  commits: number
}

const rowKey = (r: { collection: string; id: string }) => `${r.collection.length}:${r.collection}${r.id}`
// a store holds its own copy: what it is given may not change under it, and what it gives out may be changed freely
const copy = <T,>(v: T): T => structuredClone(v)

/** `seed` is what the store starts with: what another store held, to stand in for a restart. Without one it starts fresh. */
export function memoryStore(seed?: StoreImage): MemoryStore {
  let meta = { clientId: seed?.clientId ?? '', generation: seed?.generation ?? 0, cursor: seed?.cursor ?? 0, repairPending: seed?.repairPending ?? false, maxStamp: seed?.maxStamp ?? 0 }
  let rows = new Map<string, Row>((seed?.rows ?? []).map((r) => [rowKey(r), copy(r)]))
  const ops = new Map<string, QueuedOp>((seed?.ops ?? []).map((q) => [q.op.opId, copy(q)]))
  let closed = false

  const image = (): StoreImage => copy({ ...meta, rows: [...rows.values()], ops: [...ops.values()].sort((a, b) => a.n - b.n) })

  return {
    failing: false,
    commits: 0,
    image,
    async load() {
      // a replica's id is made once, and kept before it is given out
      if (!meta.clientId) meta = { ...meta, clientId: newId() }
      return image()
    },
    async commit(step: StoreStep) {
      if (closed) throw new Error('the store is closed')
      if (this.failing) throw new Error('the store cannot be written')
      const s = copy(step)
      if (s.replaceRows) rows = new Map(s.replaceRows.map((r) => [rowKey(r), r]))
      for (const r of s.rows ?? []) rows.set(rowKey(r), r)
      for (const id of s.dropOps ?? []) ops.delete(id)
      for (const q of s.ops ?? []) ops.set(q.op.opId, q)
      meta = {
        clientId: meta.clientId,
        generation: s.generation ?? meta.generation,
        cursor: s.cursor ?? meta.cursor,
        repairPending: s.repairPending ?? meta.repairPending,
        maxStamp: s.maxStamp ?? meta.maxStamp,
      }
      this.commits++
    },
    async close() {
      closed = true
    },
  }
}
