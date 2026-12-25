/**
 * The contract of the sync client: what the rest of the app may ask of a replica, what a replica asks of the
 * place it keeps its state and of the network, and the shapes that travel between them.
 *
 * The client speaks the Conflux protocol (see `PROTOCOL.md` in the Conflux repository). A replica is one copy
 * of one workspace: every record of it, the local changes still waiting to reach the server, and how far it
 * has read of what the others have done. Nothing in this folder knows what a blueprint is.
 *
 * Types only: nothing here runs.
 */

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/**
 * A record's payload. Always an object here, because every collection is merged field by field: two people
 * who change different fields of one record both keep their change. A field is a top-level key; what is inside
 * one is a single value and is replaced whole.
 */
export type Fields = { [field: string]: Json }

/** The key under which the per-field clocks of a merged record travel. A payload handed to or from a replica never has it. */
export const FIELD_CLOCKS_KEY = '_f'

// ---- what the app asks of a replica -------------------------------------------------------------------------

/**
 * One local change.
 *  - `put` stores the record as given, creating it if need be. Fields that are not in `data` are removed.
 *  - `patch` changes the named fields of a record that exists and leaves the rest as they are now, whatever has
 *    arrived from elsewhere in the meantime. It cannot create a record: on one that is missing or deleted it does nothing.
 *  - `delete` removes the record. Deleting one that is not there does nothing.
 */
export type Write =
  | { kind: 'put'; collection: string; id: string; data: Fields }
  | { kind: 'patch'; collection: string; id: string; set?: Fields; remove?: string[] }
  | { kind: 'delete'; collection: string; id: string }

/** How a record a replica shows was changed by someone else: `null` is "not there" (never made, or deleted). */
export interface Change {
  collection: string
  id: string
  before: Fields | null
  after: Fields | null
}

/**
 *  - `starting`: nothing has been heard from the server yet in this session.
 *  - `syncing`: a round trip is under way, or local changes are waiting to be sent.
 *  - `synced`: the last round trip worked and nothing is waiting.
 *  - `offline`: the last attempt failed. It is tried again by itself, further and further apart.
 *  - `unauthorized`: the server refused the token. Tried again at the slowest rate.
 *  - `closed`: `close()` was called.
 */
export type Phase = 'starting' | 'syncing' | 'synced' | 'offline' | 'unauthorized' | 'closed'

export interface SyncStatus {
  phase: Phase
  /** local changes the server has not confirmed yet */
  pending: number
  /** false once the local store has failed to take a write: the replica keeps working from memory, and what is waiting would be lost with the page */
  durable: boolean
  generation: number
  cursor: number
  /** when the last complete round trip ended, in ms since the epoch; null if there has been none in this session */
  syncedAt: number | null
}

export type SyncEvent =
  /** what the replica shows was changed from outside: by other replicas, or by the server putting a snapshot in place. Never sent for the app's own writes */
  | { type: 'changed'; changes: Change[] }
  | { type: 'status'; status: SyncStatus }
  /** the server would not take a local change (refused by its rules, or beaten by a newer one). The replica repairs itself; this is only so it can be said */
  | { type: 'refused'; collection: string; id: string; kind: 'put' | 'delete'; reason: string }

/**
 * One replica, open. Reads and writes are answered at once from memory; saving them locally and exchanging them
 * with the server happens behind, in order.
 */
export interface Replica {
  /** this replica's id on the wire: made once and kept with its state */
  readonly clientId: string
  /** The record as this replica shows it (its own waiting changes included), or undefined. Not to be changed in place */
  get(collection: string, id: string): Fields | undefined
  /** Every record of a collection that is there now, in no particular order */
  list(collection: string): { id: string; data: Fields }[]
  /**
   * Make local changes, all of them or none, as one step: they are shown at once and saved together. True if anything
   * was queued for the server. May be called from inside a listener. On a read-only replica it does nothing and gives false.
   */
  write(writes: Write[]): boolean
  status(): SyncStatus
  /** Listeners are called in the order things happened, after the replica's own state is consistent. Gives back the way to stop listening */
  subscribe(listener: (event: SyncEvent) => void): () => void
  /** Do a round trip now instead of waiting. Settles when it has been tried, whether or not it worked */
  syncNow(): Promise<void>
  /** Settles when everything written so far has been saved locally (or the store has been given up on) */
  flushed(): Promise<void>
  /** Stop: no more network, no more events. What is waiting stays in the store for next time */
  close(): Promise<void>
}

/** Timing and sizes. The defaults are Conflux's own. */
export interface EngineConfig {
  /** the most changes sent in one push */
  pushBatch: number
  /** the most bytes of changes sent in one push; a single change bigger than this still goes, alone */
  pushBytes: number
  /** the most records asked for in one pull */
  pullLimit: number
  /** how long after a local change the push waits for more, in ms */
  flushDebounce: number
  /** the first wait after a failure, in ms; it doubles from there */
  retryInitial: number
  /** the longest wait between attempts, in ms */
  retryMax: number
  /** how often a round trip is made even when nothing has been heard, in ms */
  reconcileInterval: number
}

export interface ReplicaOptions {
  store: LocalStore
  transport: Transport
  config?: Partial<EngineConfig>
  /** a replica that only reads: it never queues or pushes anything */
  readOnly?: boolean
  /** the wall clock, in ms since the epoch; for tests */
  now?: () => number
}

// ---- on the wire (PROTOCOL.md) ------------------------------------------------------------------------------

/** A record as the server sends it. `data` carries the field clocks under `_f`. */
export interface WireRecord {
  collection: string
  id: string
  data: Json
  updatedAt: number
  deleted?: boolean
  seq: number
}

export interface WireOp {
  opId: string
  collection: string
  id: string
  kind: 'put' | 'delete'
  data?: Json
  updatedAt: number
  generation: number
}

export interface PushRequest { clientId: string; generation: number; ops: WireOp[] }
export type OpResult = { kind: 'applied'; seq: number } | { kind: 'skipped'; reason: string } | { kind: 'refused'; reason: string }
export interface PushResponse { generation: number; outcomes: { opId: string; result: OpResult }[] }
export interface ChangesPage { generation: number; changes: WireRecord[]; cursor: number; hasMore: boolean }
export interface SnapshotPage { generation: number; cursor: number; records: WireRecord[] }

/** What the server says without being asked, plus `connected`, which the transport says itself each time its stream opens. */
export type ServerEvent = { type: 'connected' } | { type: 'changed'; seq: number } | { type: 'generationChanged'; generation: number }

/**
 * Why a request did not give an answer.
 *  - `stale`: the server is on another generation (a restore happened); nothing of the push was applied.
 *  - `unauthorized`: the token was refused.
 *  - `unavailable`: anything else. The request may or may not have reached the server.
 */
export type TransportFailure = { kind: 'stale'; generation: number } | { kind: 'unauthorized' } | { kind: 'unavailable'; detail: string }

/** The network, as a replica sees it. Each call either gives its answer or throws a `TransportError` (see `transport.ts`). */
export interface Transport {
  push(request: PushRequest): Promise<PushResponse>
  pull(since: number, limit: number): Promise<ChangesPage>
  snapshot(): Promise<SnapshotPage>
  /** Listen to the server until the returned function is called. Reconnects by itself */
  events(listener: (event: ServerEvent) => void): () => void
  /** Give up on requests that are under way and stop listening */
  close(): void
}

// ---- local state --------------------------------------------------------------------------------------------

/** A record as a replica keeps it: the newest version it knows, deleted ones included. `data` carries the field clocks. */
export interface Row {
  collection: string
  id: string
  data: Json
  updatedAt: number
  deleted: boolean
  /** the server's sequence number for this version; 0 while it is only local */
  seq: number
}

/** A local change waiting for the server. Kept in the order `n`. */
export interface QueuedOp {
  /** local order: rising, never reused */
  n: number
  op: WireOp
  /** sent at least once, so it must go again exactly as it is (only its generation may be restamped) */
  frozen: boolean
}

/** Everything a replica keeps between sessions. */
export interface StoreImage {
  clientId: string
  generation: number
  cursor: number
  /** a snapshot is owed: set when the replica finds it may have missed something, cleared when one is in place */
  repairPending: boolean
  /**
   * The largest clock reading this replica has given or seen, so that after a restart its next change still outranks
   * everything before it. Kept apart from the rows because a stamp can outlive its row: a deletion is forgotten when
   * a snapshot is put in place, and making the record again must not be stamped earlier than its own deletion was.
   */
  maxStamp: number
  rows: Row[]
  ops: QueuedOp[]
}

/**
 * One step of a replica's state, to be saved whole or not at all. Applied in this order: `replaceRows` (every row is
 * dropped and these put in their place), `rows` (put, by collection and id), `dropOps` (by op id), `ops` (put, by op id),
 * and whichever of the other four are given.
 */
export interface StoreStep {
  replaceRows?: Row[]
  rows?: Row[]
  dropOps?: string[]
  ops?: QueuedOp[]
  generation?: number
  cursor?: number
  repairPending?: boolean
  maxStamp?: number
}

/**
 * Where a replica keeps its state. A replica loads it once and from then on only ever adds steps, one at a time and in
 * order, so a store has nothing to decide: it must only never keep half a step.
 */
export interface LocalStore {
  /** What was saved, or a fresh replica (a new client id, generation 0, cursor 0, nothing else) if nothing was. The new id is saved before it is given out */
  load(): Promise<StoreImage>
  commit(step: StoreStep): Promise<void>
  close(): Promise<void>
}
