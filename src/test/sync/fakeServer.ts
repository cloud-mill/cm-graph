/**
 * A sync server in memory, and a wire to it that can be made to fail: what the sync client's tests run against.
 *
 * The server follows the rules of `PROTOCOL.md` and of Conflux's own (`SyncCore` and `MemoryServerStore`): a push to
 * the wrong generation is refused whole; an op that was applied before is answered from its receipt; an op is refused
 * by the validator or for a stamp out of range; the rest is merged field by field, falling back on "the later record
 * wins" with deleted records allowed to come back (`FieldLww` over `Lww { resurrect: true }`, which is how the app's own
 * server is set up); pages are cut by sequence number and vouch only for what they hold; a snapshot holds live records
 * only; a restore replaces everything, forgets the receipts, starts a new generation and keeps the numbering rising.
 *
 * It is not the real server and proves nothing about it: the client is run against the real one elsewhere.
 */
import { type ChangesPage, type Fields, type Json, type PushRequest, type PushResponse, type ServerEvent, type SnapshotPage, type Transport, type WireOp, type WireRecord } from '../../sync/api'
import { MAX_STAMP } from '../../sync/hlc'
import { fieldLwwMerge, withoutClocks } from '../../sync/merge'
import { TransportError } from '../../sync/transport'

const keyOf = (r: { collection: string; id: string }) => `${r.collection.length}:${r.collection}${r.id}`
// what crosses the wire is a copy: neither side can reach into the other
const wired = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T

export class FakeServer {
  generation = 1
  /** the highest sequence number given out */
  seq = 0
  rows = new Map<string, WireRecord>()
  receipts = new Map<string, number>()
  /** a put may bring back a deleted record, if it is not older than the deletion */
  resurrect = true
  /** a reason to refuse an op, or null to let it through */
  validate: (op: WireOp) => string | null = () => null
  /** every op that was applied, in the order it was */
  applied: WireOp[] = []
  private wires = new Set<Wire>()

  push(req: PushRequest): PushResponse {
    if (req.generation !== this.generation) throw new TransportError({ kind: 'stale', generation: this.generation })
    let top = 0
    const outcomes = req.ops.map((op): PushResponse['outcomes'][number] => {
      const receipt = this.receipts.get(op.opId)
      if (receipt !== undefined) return { opId: op.opId, result: { kind: 'applied', seq: receipt } }
      if (op.updatedAt > MAX_STAMP) return { opId: op.opId, result: { kind: 'refused', reason: 'timestamp outside the valid range' } }
      const refusal = this.validate(op)
      if (refusal !== null) return { opId: op.opId, result: { kind: 'refused', reason: refusal } }
      const key = keyOf(op)
      const merged = this.merge(this.rows.get(key), op)
      if ('skip' in merged) return { opId: op.opId, result: { kind: 'skipped', reason: merged.skip } }
      const seq = ++this.seq
      this.rows.set(key, { collection: op.collection, id: op.id, data: merged.data, updatedAt: merged.updatedAt, ...(merged.deleted ? { deleted: true } : {}), seq })
      this.receipts.set(op.opId, seq)
      this.applied.push(op)
      top = seq
      return { opId: op.opId, result: { kind: 'applied', seq } }
    })
    if (top) this.say({ type: 'changed', seq: top })
    return { generation: this.generation, outcomes }
  }

  private merge(existing: WireRecord | undefined, op: WireOp): { data: Json; updatedAt: number; deleted: boolean } | { skip: string } {
    // a deletion always wins, and its stamp outranks what it buried
    if (op.kind === 'delete') return { data: null, updatedAt: Math.max(existing?.updatedAt ?? 0, op.updatedAt), deleted: true }
    const put = { data: op.data ?? null, updatedAt: op.updatedAt, deleted: false }
    if (!existing) return put
    if (existing.deleted && !this.resurrect) return { skip: 'tombstone-wins' }
    const merged = fieldLwwMerge(existing.data, op.data ?? null)
    if (merged) return { data: merged, updatedAt: Math.max(existing.updatedAt, op.updatedAt), deleted: false }
    if (op.updatedAt < existing.updatedAt) return { skip: 'older than existing version' }
    return put
  }

  pull(since: number, limit: number): ChangesPage {
    const after = [...this.rows.values()].filter((r) => r.seq > since).sort((a, b) => a.seq - b.seq)
    const changes = after.slice(0, Math.max(1, limit))
    const hasMore = after.length > changes.length
    // a full page can only vouch for what it holds; the last one vouches for everything up to the highest number given out
    const cursor = hasMore ? changes[changes.length - 1].seq : Math.max(this.seq, since)
    return { generation: this.generation, changes, cursor, hasMore }
  }

  snapshot(): SnapshotPage {
    return { generation: this.generation, cursor: this.seq, records: [...this.rows.values()].filter((r) => !r.deleted) }
  }

  /** Replace the workspace, as restoring it from a backup would. */
  restore(records: { collection: string; id: string; data: Json; updatedAt: number }[]) {
    this.rows.clear()
    this.receipts.clear()
    this.generation++
    for (const r of wired(records)) this.rows.set(keyOf(r), { collection: r.collection, id: r.id, data: r.data, updatedAt: r.updatedAt, seq: ++this.seq })
    this.say({ type: 'generationChanged', generation: this.generation })
  }

  /** Put a record in place as another replica's push would have, without one. `data` carries its own clocks, if it is to have any. */
  seed(collection: string, id: string, data: Json, updatedAt: number, deleted = false): WireRecord {
    const record: WireRecord = { collection, id, data: deleted ? null : data, updatedAt, ...(deleted ? { deleted: true } : {}), seq: ++this.seq }
    this.rows.set(keyOf(record), record)
    this.say({ type: 'changed', seq: record.seq })
    return record
  }

  /** What the workspace holds, as an app would see it: live records without their clocks, by `collection/id`. */
  shown(): Record<string, Fields> {
    const out: Record<string, Fields> = {}
    for (const r of this.rows.values()) if (!r.deleted) out[`${r.collection}/${r.id}`] = withoutClocks(r.data) ?? {}
    return out
  }

  /** A connection to this server, as one client has it. */
  connect(): Wire {
    const wire = new Wire(this, () => this.wires.delete(wire))
    this.wires.add(wire)
    return wire
  }

  private say(event: ServerEvent) {
    for (const wire of this.wires) wire.hear(event)
  }
}

type Kind = 'push' | 'pull' | 'snapshot'
/** `before`: the request never reaches the server. `after`: the server acts on it and the answer is lost. `twice`: it reaches the server two times. */
type Fault = { when: 'before' | 'after' | 'twice'; only?: Kind }

/** One client's connection: a `Transport`, with the ways a connection goes wrong. */
export class Wire implements Transport {
  /** nothing gets through in either direction */
  down = false
  /** the server refuses the token */
  denied = false
  /** what the server says without being asked does not arrive */
  deaf = false
  /** how long a request takes there and back, in ms; 0 answers as soon as it can */
  latency: number | (() => number) = 0
  /** every request made, in order; a push with its body exactly as it was sent */
  calls: { kind: Kind; body?: string; since?: number }[] = []
  private faults: Fault[] = []
  private gate: Promise<void> | null = null
  private listeners = new Set<(event: ServerEvent) => void>()
  private closed = false

  constructor(private readonly server: FakeServer, private readonly gone: () => void) {}

  /** Make the next request (of that kind, if one is named) go wrong once. Faults are used up in the order they were asked for. */
  fail(when: Fault['when'], only?: Kind) {
    this.faults.push({ when, only })
  }

  /** Hold every request from now on, on its way to the server, until the function this gives back is called. */
  hold(): () => void {
    let open!: () => void
    const gate = new Promise<void>((done) => { open = done })
    this.gate = gate
    return () => {
      if (this.gate === gate) this.gate = null
      open()
    }
  }

  /** The connection drops. */
  cut() {
    this.down = true
  }

  /** The connection is back: the event stream opens again, and says so. */
  mend() {
    this.down = false
    this.hear({ type: 'connected' })
  }

  /** The bodies of the pushes made so far. */
  get pushes(): string[] {
    return this.calls.filter((c) => c.kind === 'push').map((c) => c.body!)
  }

  push(req: PushRequest) {
    const body = JSON.stringify(req)
    return this.call({ kind: 'push', body }, () => this.server.push(JSON.parse(body) as PushRequest))
  }

  pull(since: number, limit: number) {
    return this.call({ kind: 'pull', since }, () => this.server.pull(since, limit))
  }

  snapshot() {
    return this.call({ kind: 'snapshot' }, () => this.server.snapshot())
  }

  events(listener: (event: ServerEvent) => void) {
    this.listeners.add(listener)
    // a stream that opens says so; one that cannot be opened says nothing until `mend`
    void Promise.resolve().then(() => { if (!this.down && !this.closed && this.listeners.has(listener)) listener({ type: 'connected' }) })
    return () => { this.listeners.delete(listener) }
  }

  close() {
    this.closed = true
    this.listeners.clear()
    this.gone()
  }

  /** The server said something. */
  hear(event: ServerEvent) {
    if (this.down || this.deaf || this.closed) return
    for (const listener of [...this.listeners]) void Promise.resolve().then(() => { if (this.listeners.has(listener)) listener(event) })
  }

  private async call<T>(what: Wire['calls'][number], run: () => T): Promise<T> {
    this.calls.push(what)
    const lost = (detail: string) => new TransportError({ kind: 'unavailable', detail })
    const took = typeof this.latency === 'function' ? this.latency() : this.latency
    const leg = () => (took > 0 ? new Promise<void>((done) => setTimeout(done, took / 2)) : Promise.resolve())
    await leg()
    while (this.gate) await this.gate
    if (this.closed) throw lost('closed')
    if (this.down) throw lost('down')
    if (this.denied) throw new TransportError({ kind: 'unauthorized' })
    const at = this.faults.findIndex((f) => !f.only || f.only === what.kind)
    const fault = at < 0 ? undefined : this.faults.splice(at, 1)[0].when
    if (fault === 'before') throw lost('lost on the way there')
    let answer = wired(run())
    if (fault === 'twice') answer = wired(run())
    await leg()
    if (this.closed) throw lost('closed')
    if (this.down || fault === 'after') throw lost('lost on the way back')
    return answer
  }
}
