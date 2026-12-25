/**
 * A replica's state and the rules that change it: the client obligations of the Conflux protocol, with no clock of
 * its own, no network and no storage. `engine.ts` decides when each rule is applied and carries the results about.
 *
 * Everything is in memory and every rule runs to the end in one go, so the state is never seen half changed. A rule
 * that changes anything gives back a `StoreStep`: that same change, for the store to save whole. The steps, in the
 * order they were given, rebuild the state exactly.
 *
 * The rules, and where they come from in `PROTOCOL.md`:
 *  - `write` is capture: the record and the queued change are one step, and a change to a record joins the record's
 *    last queued change for as long as that one has never been sent.
 *  - `nextBatch` is the freeze: what is about to be sent is marked, and from then on goes exactly as it is.
 *  - `settle` takes the server's answer to a push, and notes a repair when a change was acknowledged but not applied.
 *  - `applyPage` is catch-up: rows and cursor together, no record ever going back a version, deletions always applied,
 *    and a queued local change never painted over (it is merged with what arrived, field by field, if it can still be).
 *  - `adopt` puts a snapshot in place: on first contact, to repair, or because the workspace was replaced on the server.
 *
 * Rows and queued changes are never altered once made: a change makes new ones. That is what lets a step, a batch
 * that is on the wire and the state itself all point at the same objects.
 */
import { FIELD_CLOCKS_KEY, type Change, type Fields, type OpResult, type PushRequest, type QueuedOp, type Row, type SnapshotPage, type StoreImage, type StoreStep, type WireOp, type WireRecord, type Write } from './api'
import { Hlc } from './hlc'
import { newId as randomId } from './id'
import { fieldLwwMerge, sameJson, stampFieldClocks, stampsOn, withoutClocks } from './merge'

/** A local change the server turned down or passed over. */
export interface Refusal { collection: string; id: string; kind: 'put' | 'delete'; reason: string }

// the length goes first so that no two pairs can spell the same key, whatever the names contain
const keyOf = (collection: string, id: string) => `${collection.length}:${collection}${id}`

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0
const isName = (v: unknown): v is string => typeof v === 'string' && v.length > 0
const isPlain = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v)

/** A record from the server that can be stored: named, numbered and stamped. What its payload is, is not this module's business. */
const wellFormed = (r: WireRecord) => isPlain(r) && isName(r.collection) && isName(r.id) && isCount(r.seq) && typeof r.updatedAt === 'number' && r.data !== undefined

const rowOf = (r: WireRecord): Row => ({ collection: r.collection, id: r.id, data: r.deleted ? null : r.data, updatedAt: r.updatedAt, deleted: !!r.deleted, seq: r.seq })

/** What a record showed before a rule ran, with its names: the record itself may be gone by the time the two are compared. */
interface Seen { collection: string; id: string; was: Fields | null }

// through JSON and back, so that what is kept is exactly what will travel: no `undefined`, no objects shared with the caller
const plain = (fields: Fields): Fields => JSON.parse(JSON.stringify(fields)) as Fields

/**
 * A write, checked and made safe to keep. Throws if it is not of a shape the type allows, or cannot be written as JSON.
 * Done for every write of a step before any of them is applied, which is what makes a step all or nothing.
 */
function prepared(w: Write): Write {
  if (!isPlain(w) || !isName(w.collection) || !isName(w.id)) throw new TypeError('a write names a collection and an id')
  if (w.kind === 'put') {
    if (!isPlain(w.data)) throw new TypeError('a put carries an object')
    return { ...w, data: plain(w.data) }
  }
  if (w.kind === 'patch') {
    if (w.set !== undefined && !isPlain(w.set)) throw new TypeError('a patch sets fields from an object')
    if (w.remove !== undefined && !(Array.isArray(w.remove) && w.remove.every((f) => typeof f === 'string'))) throw new TypeError('a patch removes fields by name')
    return { ...w, set: w.set && plain(w.set) }
  }
  if (w.kind !== 'delete') throw new TypeError('a write is a put, a patch or a delete')
  return w
}

/** The record with the named fields changed, or null if that would change nothing. A field both set and removed is removed. */
function patched(current: Fields, set: Fields | undefined, remove: string[] | undefined): Fields | null {
  const next = new Map(Object.keys(current).map((k) => [k, current[k]]))
  let changed = false
  for (const field of Object.keys(set ?? {})) {
    const value = set![field]
    // the clocks are the replica's to keep
    if (field === FIELD_CLOCKS_KEY || (next.has(field) && sameJson(next.get(field), value))) continue
    next.set(field, value)
    changed = true
  }
  for (const field of remove ?? []) if (field !== FIELD_CLOCKS_KEY && next.delete(field)) changed = true
  return changed ? Object.fromEntries(next) : null
}

/** How many bytes a string is on the wire (UTF-8), without making them. */
export function utf8Length(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { n += 4; i++ }
    else n += 3
  }
  return n
}

export class ReplicaState {
  readonly clientId: string
  private gen: number
  private since: number
  /** the store has been told that a snapshot is owed */
  private repairSaved: boolean
  /** a snapshot is owed. Usually the same as `repairSaved`; it parts from it only when a snapshot came back stale */
  private repair: boolean
  private rows = new Map<string, Row>()
  /** the queue, in the order of `n`: a Map keeps the order things were first put in, and replacing a value leaves it where it was */
  private queue = new Map<number, QueuedOp>()
  /** for each record with queued changes, their `n`s, oldest first */
  private byKey = new Map<string, number[]>()
  /** the queued changes the store holds as frozen, by `n`: the ones that may have been sent under the id they carry */
  private sealed = new Set<number>()
  private nextN = 1
  private clock: Hlc
  /** the clock reading the store was last given */
  private savedStamp: number
  private views = new WeakMap<Row, Fields | null>()

  /** `newId` makes op ids; it is only a parameter so that tests can make them readable. */
  constructor(image: StoreImage, private readonly newId: () => string = randomId) {
    this.clientId = image.clientId
    this.gen = image.generation
    this.since = image.cursor
    this.repairSaved = this.repair = image.repairPending
    this.clock = new Hlc(image.maxStamp)
    this.savedStamp = this.clock.last
    // the clock resumes from the largest stamp anywhere in what was kept, not only from the number kept for it
    for (const row of image.rows) {
      this.rows.set(keyOf(row.collection, row.id), row)
      for (const stamp of stampsOn(row.updatedAt, row.data)) this.clock.observe(stamp)
    }
    for (const q of [...image.ops].sort((a, b) => a.n - b.n)) {
      this.enqueue(q)
      if (q.frozen) this.sealed.add(q.n)
      this.nextN = Math.max(this.nextN, q.n + 1)
      for (const stamp of stampsOn(q.op.updatedAt, q.op.data)) this.clock.observe(stamp)
    }
  }

  get generation() { return this.gen }
  get cursor() { return this.since }
  /** how many local changes are waiting for the server */
  get pending() { return this.queue.size }
  /** a snapshot must be put in place before what this replica shows can be trusted */
  get owesRepair() { return this.repair }

  /** Note that a snapshot is owed, for a reason the store need not remember: a restart would find the same reason again. */
  oweRepair() { this.repair = true }

  /** The record as it is shown: without its clocks, and not at all if it is deleted or is not an object. */
  shown(collection: string, id: string): Fields | undefined {
    return this.view(this.rows.get(keyOf(collection, id))) ?? undefined
  }

  list(collection: string): { id: string; data: Fields }[] {
    const out: { id: string; data: Fields }[] = []
    for (const row of this.rows.values()) {
      const data = row.collection === collection ? this.view(row) : null
      if (data) out.push({ id: row.id, data })
    }
    return out
  }

  /** Everything, as a store would hold it once every step so far has been saved. */
  image(): StoreImage {
    return { clientId: this.clientId, generation: this.gen, cursor: this.since, repairPending: this.repairSaved, maxStamp: this.clock.last, rows: [...this.rows.values()], ops: [...this.queue.values()] }
  }

  // ---- capture -----------------------------------------------------------------------------------------------

  /**
   * Local changes, all or none. Null when nothing was queued: every change was one that changes nothing (a patch that
   * names no difference, a patch or a delete of a record that is not there).
   *
   * Throws, before changing anything, if a write is not of a shape the type allows.
   */
  write(writes: Write[], wallMs: number): StoreStep | null {
    const checked = writes.map(prepared)
    const rows = new Map<string, Row>(), ops = new Map<number, QueuedOp>()
    for (const w of checked) {
      const key = keyOf(w.collection, w.id)
      const row = this.rows.get(key)
      const live = row && !row.deleted ? row : undefined
      let next: Fields | null
      if (w.kind === 'delete') {
        if (!live) continue
        next = null
      } else if (w.kind === 'put') next = w.data
      else {
        const current = this.view(live)
        next = current && patched(current, w.set, w.remove)
        if (!next) continue
      }
      const now = this.clock.now(wallMs)
      // The clocks are worked out against what this replica shows now, so only the fields that really changed get a new one.
      // The server's sequence number is kept: a pull only takes a version with a higher one, and starting again from 0 would
      // let a page that is behind put the record back
      const data = next && stampFieldClocks(live?.data, next, now)
      const made: Row = { collection: w.collection, id: w.id, data, updatedAt: now, deleted: !data, seq: row?.seq ?? 0 }
      this.rows.set(key, made)
      rows.set(key, made)
      const op: WireOp = data
        ? { opId: '', collection: w.collection, id: w.id, kind: 'put', data, updatedAt: now, generation: this.gen }
        : { opId: '', collection: w.collection, id: w.id, kind: 'delete', updatedAt: now, generation: this.gen }
      // Only the record's last queued change can still take this one in: any before it has been sent, and what has been
      // sent goes again exactly as it was
      const last = this.lastQueued(key)
      const q: QueuedOp = last && !last.frozen ? { n: last.n, op: { ...op, opId: last.op.opId }, frozen: false } : { n: this.nextN++, op: { ...op, opId: this.newId() }, frozen: false }
      if (q.n === last?.n) this.queue.set(q.n, q)
      else this.enqueue(q)
      ops.set(q.n, q)
    }
    if (!ops.size) return null
    return this.stamped({ rows: [...rows.values()], ops: [...ops.values()] })
  }

  // ---- push --------------------------------------------------------------------------------------------------

  /**
   * The next changes to send: from the head of the queue, as many as fit in `maxOps` changes and `maxBytes` bytes, and
   * always at least one. They are frozen here; `step` is that fact for the store, and must be saved before they are sent.
   * It is null when all of them had been sent before.
   */
  nextBatch(maxOps: number, maxBytes: number): { batch: QueuedOp[]; step: StoreStep | null } {
    const batch: QueuedOp[] = [], frozen: QueuedOp[] = []
    let bytes = 0
    for (const q of this.queue.values()) {
      if (batch.length >= Math.max(1, maxOps)) break
      const size = utf8Length(JSON.stringify(q.op))
      if (batch.length && bytes + size > maxBytes) break
      bytes += size
      if (q.frozen) batch.push(q)
      else {
        const f: QueuedOp = { ...q, frozen: true }
        this.queue.set(f.n, f)
        frozen.push(f)
        batch.push(f)
      }
    }
    return { batch, step: frozen.length ? this.stamped({ ops: frozen }) : null }
  }

  request(batch: QueuedOp[]): PushRequest {
    return { clientId: this.clientId, generation: this.gen, ops: batch.map((q) => q.op) }
  }

  /** The store has saved that these are frozen: from here on they may be sent, and must go under the ids they have. */
  seal(batch: QueuedOp[]) {
    for (const q of batch) if (this.queue.has(q.n)) this.sealed.add(q.n)
  }

  /** Whether every change of a batch is still the one that is queued: false once any of them was answered, restamped or given a new id. */
  current(batch: QueuedOp[]): boolean {
    return batch.every((q) => this.queue.get(q.n) === q)
  }

  /**
   * The store has been given up on. What it holds is now a copy that will fall behind, and it may be read again one day:
   * a change it holds as never sent could then be altered and sent under the id it has there. So nothing sent from now on
   * may share an id with such a change. Every queued change the store does not hold as frozen has not been sent yet
   * (sending waits for the store), and is given a new id here; it is as free to take later changes in as it was.
   */
  reissue() {
    for (const q of [...this.queue.values()]) {
      if (!this.sealed.has(q.n)) this.queue.set(q.n, { n: q.n, op: { ...q.op, opId: this.newId() }, frozen: false })
    }
  }

  /**
   * What the server answered to a push of `sent`. Every answer is final, so every answered change leaves the queue.
   * `step` is null when none of what was sent was answered: nothing moved, and the caller must not simply send again.
   *
   * A change that was turned down, passed over, or applied at a place in the feed this replica has already read past,
   * leaves the replica showing something the feed will never correct. That is noted here, in the same step that drops
   * the change, so the note cannot be lost between the two.
   */
  settle(sent: QueuedOp[], outcomes: { opId: string; result: OpResult }[]): { step: StoreStep | null; refusals: Refusal[] } {
    const mine = new Map(sent.map((q) => [q.op.opId, q]))
    const drop: string[] = [], refusals: Refusal[] = []
    let repair = false
    for (const outcome of outcomes) {
      // an answer about a change that was not sent, or was already answered, is not trusted to remove anything
      const q = mine.get(outcome?.opId)
      const result = outcome?.result
      if (!q || !this.queue.has(q.n) || !result) continue
      if (result.kind === 'applied' && isCount(result.seq)) repair ||= result.seq <= this.since
      else if (result.kind === 'skipped' || result.kind === 'refused') {
        repair = true
        refusals.push({ collection: q.op.collection, id: q.op.id, kind: q.op.kind, reason: String(result.reason ?? '') })
      } else continue
      mine.delete(q.op.opId)
      drop.push(q.op.opId)
      this.unqueue(q)
    }
    if (!drop.length) return { step: null, refusals }
    const step: StoreStep = { dropOps: drop }
    if (repair) {
      this.repair = true
      if (!this.repairSaved) this.repairSaved = step.repairPending = true
    }
    return { step: this.stamped(step), refusals }
  }

  // ---- pull --------------------------------------------------------------------------------------------------

  /**
   * One page of the feed. Decides row by row what reaches the replica, and moves the cursor past the whole page in the
   * same step, rows held back included. Holding a row back is safe only because of the repair rule: the queued change
   * that held it back will either bring the record round again at a new place in the feed, or call for a snapshot.
   *
   * `changes` is what this did to what the replica shows.
   *
   * Throws, before changing anything, if a row cannot be stored.
   */
  applyPage(page: { changes: WireRecord[]; cursor: number }): { step: StoreStep | null; changes: Change[] } {
    if (!Array.isArray(page.changes) || !page.changes.every(wellFormed) || !isCount(page.cursor)) throw new TypeError('a page of changes that cannot be stored')
    if (!page.changes.length && page.cursor <= this.since) return { step: null, changes: [] }
    const rows = new Map<string, Row>(), ops: QueuedOp[] = [], before = new Map<string, Seen>()
    for (const change of page.changes) {
      for (const stamp of stampsOn(change.updatedAt, change.data)) this.clock.observe(stamp)
      const key = keyOf(change.collection, change.id)
      const local = this.rows.get(key)
      let next: Row | null = null
      // A deletion always applies, queued changes or not: passing one by while the cursor moves on would keep the record here for ever
      if (change.deleted) next = rowOf(change)
      else if (this.byKey.has(key)) next = this.meet(key, local, change, ops)
      // Never back a version. A row past the cursor is newer than anything held (nothing held is past the cursor); only one
      // at or behind it, which a server that keeps the rules does not send, is compared with the version held
      else if (change.seq > this.since || change.seq > (local?.seq ?? 0)) next = rowOf(change)
      if (!next) continue
      if (!before.has(key)) before.set(key, { collection: change.collection, id: change.id, was: this.view(local) })
      this.rows.set(key, next)
      rows.set(key, next)
    }
    // a cursor never goes back, whatever the server sends
    this.since = Math.max(this.since, page.cursor)
    const step: StoreStep = { rows: [...rows.values()], cursor: this.since }
    if (ops.length) step.ops = ops
    return { step: this.stamped(step), changes: this.differences(before) }
  }

  /**
   * A record arrived that has local changes queued. The two are merged field by field, the remote version as the one
   * that is there and the local one as the one coming in: that is how the server will see them once the local change
   * is pushed, so the merge shown here is the one the server will make, ties included. The queued change is rewritten
   * to carry the merge, so that what is shown is what will be sent.
   *
   * Only if it can be: a change that has been sent is never rewritten, and a queued deletion has nothing to merge. Then
   * the local version stays as it is and the push settles it. Null means "leave the record alone".
   */
  private meet(key: string, local: Row | undefined, remote: WireRecord, ops: QueuedOp[]): Row | null {
    const last = this.lastQueued(key)!
    if (!local || local.deleted || last.frozen || last.op.kind !== 'put') return null
    const merged = fieldLwwMerge(remote.data, local.data)
    if (!merged) return null
    const updatedAt = Math.max(local.updatedAt, remote.updatedAt)
    const q: QueuedOp = { ...last, op: { ...last.op, data: merged, updatedAt } }
    this.queue.set(q.n, q)
    ops.push(q)
    return { collection: remote.collection, id: remote.id, data: merged, updatedAt, deleted: false, seq: remote.seq }
  }

  // ---- snapshot ----------------------------------------------------------------------------------------------

  /**
   * Put a snapshot in place: every row is replaced by the snapshot's, queued changes made under another generation
   * are restamped onto the snapshot's (sent or not: a push to the wrong generation is refused whole, so nothing of
   * theirs was applied), and what is queued is laid back over the rows so that no local change disappears from view
   * while it waits. All of it is one step.
   *
   * Not adopted, and nothing changed, if the snapshot is older than what the replica has: a lower generation, or the
   * same one with a cursor behind. The debt is dropped all the same, so that a server which keeps answering with old
   * snapshots cannot keep the replica asking; the pull that follows makes what progress the feed allows.
   *
   * `replayed` is how many queued changes were restamped. Throws, before changing anything, if a row cannot be stored.
   */
  adopt(snapshot: SnapshotPage): { adopted: boolean; step: StoreStep | null; changes: Change[]; replayed: number } {
    if (!isCount(snapshot.generation) || !isCount(snapshot.cursor) || !Array.isArray(snapshot.records) || !snapshot.records.every(wellFormed)) throw new TypeError('a snapshot that cannot be stored')
    if (snapshot.generation < this.gen || (snapshot.generation === this.gen && snapshot.cursor < this.since)) {
      this.repair = false
      return { adopted: false, step: null, changes: [], replayed: 0 }
    }
    const before = new Map<string, Seen>()
    for (const [key, row] of this.rows) {
      const was = this.view(row)
      if (was) before.set(key, { collection: row.collection, id: row.id, was })
    }

    const rows = new Map<string, Row>()
    for (const record of snapshot.records) {
      for (const stamp of stampsOn(record.updatedAt, record.data)) this.clock.observe(stamp)
      rows.set(keyOf(record.collection, record.id), rowOf(record))
    }
    // Restamped one by one, by what each carries, never because the replica's own generation moved: a refused push can
    // make the new generation known before its snapshot is in place
    const restamped: QueuedOp[] = []
    for (const q of this.queue.values()) {
      if (q.op.generation === snapshot.generation) continue
      const r: QueuedOp = { ...q, op: { ...q.op, generation: snapshot.generation } }
      this.queue.set(r.n, r)
      restamped.push(r)
    }
    // What is queued, in order, over the snapshot. Each keeps the sequence number of the row it covers (0 if the snapshot
    // has no such record), so that a later pull still knows which version is newer
    for (const { op } of this.queue.values()) {
      const key = keyOf(op.collection, op.id)
      const seq = rows.get(key)?.seq ?? 0
      if (op.kind === 'delete') rows.set(key, { collection: op.collection, id: op.id, data: null, updatedAt: op.updatedAt, deleted: true, seq })
      else if (op.data !== undefined) rows.set(key, { collection: op.collection, id: op.id, data: op.data, updatedAt: op.updatedAt, deleted: false, seq })
    }
    this.rows = rows
    this.gen = snapshot.generation
    this.since = snapshot.cursor
    this.repair = false
    const step: StoreStep = { replaceRows: [...rows.values()], generation: this.gen, cursor: this.since }
    if (restamped.length) step.ops = restamped
    if (this.repairSaved) this.repairSaved = step.repairPending = false
    for (const [key, row] of rows) if (!before.has(key)) before.set(key, { collection: row.collection, id: row.id, was: null })
    return { adopted: true, step: this.stamped(step), changes: this.differences(before), replayed: restamped.length }
  }

  // ---- plumbing ----------------------------------------------------------------------------------------------

  private view(row: Row | undefined): Fields | null {
    if (!row || row.deleted) return null
    let fields = this.views.get(row)
    if (fields === undefined) this.views.set(row, (fields = withoutClocks(row.data)))
    return fields
  }

  /** For each record that may have changed, what it showed before against what it shows now; only the ones that differ. */
  private differences(before: Map<string, Seen>): Change[] {
    const out: Change[] = []
    for (const [key, { collection, id, was }] of before) {
      const now = this.view(this.rows.get(key))
      if (was === now || (was && now && sameJson(was, now))) continue
      out.push({ collection, id, before: was, after: now })
    }
    return out
  }

  private lastQueued(key: string): QueuedOp | undefined {
    const ns = this.byKey.get(key)
    return ns && this.queue.get(ns[ns.length - 1])
  }

  private enqueue(q: QueuedOp) {
    this.queue.set(q.n, q)
    const key = keyOf(q.op.collection, q.op.id)
    const ns = this.byKey.get(key)
    if (ns) ns.push(q.n)
    else this.byKey.set(key, [q.n])
  }

  private unqueue(q: QueuedOp) {
    this.queue.delete(q.n)
    this.sealed.delete(q.n)
    const key = keyOf(q.op.collection, q.op.id)
    const ns = this.byKey.get(key)!.filter((n) => n !== q.n)
    if (ns.length) this.byKey.set(key, ns)
    else this.byKey.delete(key)
  }

  /** The step, with the clock's reading added if the store has not got it yet. */
  private stamped(step: StoreStep): StoreStep {
    if (this.clock.last > this.savedStamp) this.savedStamp = step.maxStamp = this.clock.last
    return step
  }
}
