/**
 * A `LocalStore` in the browser's IndexedDB: what lets a replica outlive its page, with its queue.
 *
 * One database per replica, holding three things: `rows` (a record's newest version, by collection and id), `ops` (the
 * queued changes, by op id, each with the `n` that orders them) and `meta` (a single entry: the replica's id, its
 * generation and cursor, whether a repair is owed, and its clock).
 *
 * A step is one transaction, so it is saved whole or not at all, and it is asked to be on disk before it counts as done
 * (`durability: 'strict'`): a change that was shown as saved and then lost to a crash is the one thing a replica's
 * queue may never do.
 *
 * Only one replica may be open on a database at a time, and nothing here enforces it: whoever opens a store holds
 * whatever lock says so (see `collab`). If the database is deleted from another page while this one has it open, this
 * one lets go of it at once, so the deletion is not held up, and from then on refuses every step: the replica then
 * carries on from memory, as it does when any store fails.
 *
 * Node has no IndexedDB, so the unit tests cannot run this file. It is checked in a real browser by
 * `e2e/sync-store.spec.ts`, against the same contract the memory store is held to.
 */
import { type LocalStore, type QueuedOp, type Row, type StoreImage, type StoreStep } from './api'
import { newId } from './id'

const ROWS = 'rows', OPS = 'ops', META = 'meta'
/** the key of the one entry in `meta` */
const ONLY = 'replica'

type Meta = Pick<StoreImage, 'clientId' | 'generation' | 'cursor' | 'repairPending' | 'maxStamp'>

const answer = <T,>(request: IDBRequest<T>): Promise<T> =>
  new Promise((ok, no) => {
    request.onsuccess = () => ok(request.result)
    request.onerror = () => no(request.error)
  })

const complete = (tx: IDBTransaction): Promise<void> =>
  new Promise((ok, no) => {
    tx.oncomplete = () => ok()
    tx.onabort = () => no(tx.error ?? new Error('the transaction was abandoned'))
  })

function open(name: string): Promise<IDBDatabase> {
  return new Promise((ok, no) => {
    const request = indexedDB.open(name, 1)
    let refused = false
    request.onupgradeneeded = () => {
      const db = request.result
      db.createObjectStore(ROWS, { keyPath: ['collection', 'id'] })
      db.createObjectStore(OPS, { keyPath: 'op.opId' })
      db.createObjectStore(META)
    }
    request.onsuccess = () => (refused ? request.result.close() : ok(request.result))
    request.onerror = () => no(request.error)
    // another page has the database open in a form this one cannot share, and is not letting go
    request.onblocked = () => { refused = true; no(new Error('the database is held by another page')) }
  })
}

export function idbStore(name: string): LocalStore {
  let opening: Promise<IDBDatabase> | null = null
  /** let go of for good: closed here, or deleted from elsewhere */
  let gone = false

  const database = () =>
    (opening ??= open(name).then((db) => {
      db.onversionchange = () => { gone = true; db.close() }
      if (gone) db.close()
      return db
    }))

  return {
    async load(): Promise<StoreImage> {
      const db = await database()
      const tx = db.transaction([ROWS, OPS, META], 'readwrite', { durability: 'strict' })
      const metas = tx.objectStore(META)
      const rows = answer<Row[]>(tx.objectStore(ROWS).getAll())
      const ops = answer<QueuedOp[]>(tx.objectStore(OPS).getAll())
      const meta = new Promise<Meta>((ok, no) => {
        const request = metas.get(ONLY)
        request.onerror = () => no(request.error)
        request.onsuccess = () => {
          if (request.result) return ok(request.result as Meta)
          // A replica's id is made once, and saved before it is given out: in this transaction, which must end before `load` answers
          const fresh: Meta = { clientId: newId(), generation: 0, cursor: 0, repairPending: false, maxStamp: 0 }
          metas.put(fresh, ONLY)
          ok(fresh)
        }
      })
      const [m, r, o] = await Promise.all([meta, rows, ops, complete(tx)])
      return { ...m, rows: r, ops: o.sort((a, b) => a.n - b.n) }
    },

    async commit(step: StoreStep): Promise<void> {
      if (gone) throw new Error('the store is closed')
      const db = await database()
      const tx = db.transaction([ROWS, OPS, META], 'readwrite', { durability: 'strict' })
      const rows = tx.objectStore(ROWS), ops = tx.objectStore(OPS), metas = tx.objectStore(META)
      const whole = complete(tx)
      try {
        // requests of one transaction are carried out in the order they are made
        if (step.replaceRows) {
          rows.clear()
          for (const row of step.replaceRows) rows.put(row)
        }
        for (const row of step.rows ?? []) rows.put(row)
        for (const id of step.dropOps ?? []) ops.delete(id)
        for (const q of step.ops ?? []) ops.put(q)
        const { generation, cursor, repairPending, maxStamp } = step
        if (generation !== undefined || cursor !== undefined || repairPending !== undefined || maxStamp !== undefined) {
          const request = metas.get(ONLY)
          request.onsuccess = () => {
            const meta = request.result as Meta | undefined
            // a step for a replica that was never loaded here: there is nothing it could be a step of
            if (!meta) return tx.abort()
            metas.put({ ...meta, generation: generation ?? meta.generation, cursor: cursor ?? meta.cursor, repairPending: repairPending ?? meta.repairPending, maxStamp: maxStamp ?? meta.maxStamp }, ONLY)
          }
        }
      } catch (e) {
        // Something in the step could not be handed over (a value that cannot be stored). What was handed over before it
        // would be saved when the transaction ran out, which is half a step: it is given up instead
        whole.catch(() => {})
        tx.abort()
        throw e
      }
      await whole
    },

    async close(): Promise<void> {
      gone = true
      if (opening) (await opening.catch(() => null))?.close()
    },
  }
}

/** Delete a replica's database, with everything in it. A page that has it open lets go of it by itself (see above). */
export function destroy(name: string): Promise<void> {
  return new Promise((ok, no) => {
    const request = indexedDB.deleteDatabase(name)
    request.onsuccess = () => ok()
    request.onerror = () => no(request.error)
  })
}
