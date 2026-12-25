/**
 * What drives a replica: when its rules are applied, in what order, and what the app is told.
 *
 * `state.ts` holds the replica and the rules that change it. This module owns time and the outside world: it asks the
 * transport, hands each step to the store, schedules the next attempt, and reports.
 *
 * One thing at a time. Everything that can start a round trip (a local change, a word from the server, the retry
 * and reconcile timers, `syncNow`) joins one queue, and each is dealt with in turn, so two round trips never overlap
 * and no rule ever runs in the middle of another. A round trip is always the same three things, in the same order:
 * push what is queued, put a snapshot in place if one is owed, pull. Pushing first means the pull that follows already
 * holds the replica's own changes as the server merged them.
 *
 * Local changes do not wait for any of it. `write` changes the state there and then, in memory, and a change made
 * while a request is on the wire simply takes part in whatever the answer leads to, as queued work.
 *
 * The store is a journal, written behind. Steps go to it one at a time, in the order they were made. One promise
 * is kept: nothing is sent to the server before the step that froze it has been saved, because a change that is sent
 * and then forgotten to have been sent could be altered and sent again under the same id.
 * If the store ever fails, the replica carries on from memory and says so (`durable: false`).
 *
 * Trouble with the network is never an error here. It is a status, and it mends itself.
 */
import { type EngineConfig, type Fields, type LocalStore, type Replica, type ReplicaOptions, type ServerEvent, type StoreStep, type SyncEvent, type SyncStatus, type Transport, type TransportFailure, type Write } from './api'
import { ReplicaState } from './state'
import { TransportError } from './transport'

/** Conflux's own defaults (`EngineConfig::default` in `conflux-client`). */
export const DEFAULT_CONFIG: EngineConfig = {
  pushBatch: 200,
  pushBytes: 1024 * 1024,
  pullLimit: 500,
  flushDebounce: 25,
  retryInitial: 1000,
  retryMax: 30_000,
  reconcileInterval: 5 * 60_000,
}

/** How long the store is given to save one step, in ms. */
const STORE_PATIENCE = 30_000

/** A reason to look at the server: joined to the queue, and dealt with when its turn comes. */
type Task = { kind: 'cycle' } | { kind: 'sync'; done: () => void } | { kind: 'event'; event: ServerEvent }

const failureOf = (e: unknown): TransportFailure => (e instanceof TransportError ? e.failure : { kind: 'unavailable', detail: String((e as Error)?.message ?? e) })

/** Open a replica on what `options.store` holds, and start it. The first round trip is under way when this returns. */
export async function openReplica(options: ReplicaOptions): Promise<Replica> {
  const image = await options.store.load()
  const engine = new Engine(options, new ReplicaState(image))
  engine.start()
  return engine
}

class Engine implements Replica {
  readonly clientId: string
  private readonly store: LocalStore
  private readonly transport: Transport
  private readonly config: EngineConfig
  private readonly readOnly: boolean
  private readonly now: () => number

  private listeners = new Set<(event: SyncEvent) => void>()
  /** events made while others are being delivered wait here, so every listener sees them in the order they happened */
  private outbox: SyncEvent[] = []
  private delivering = false
  /** closed, and the listeners told: nothing more is said */
  private sealed = false
  private last: SyncStatus

  private tasks: Task[] = []
  private pumping = false
  /** the one deadline: the wait after a local change while things work, the next retry while they do not */
  private wake: ReturnType<typeof setTimeout> | null = null
  private tick: ReturnType<typeof setInterval> | undefined
  private stopEvents: (() => void) | null = null

  /** the last exchange with the server worked. It decides what is reported and whether a retry is scheduled, not whether a round trip is tried */
  private online = true
  /** the server has answered at least once in this session */
  private heard = false
  /** the last failure was the server refusing the token */
  private denied = false
  private backoff: number
  private inCycle = false
  /** something failed in this round trip: the rest of it is skipped, and the next one starts again from the push */
  private cycleFailed = false
  /** a local change was made during this round trip */
  private wroteInCycle = false
  private staleAdoptions = 0
  private syncedAt: number | null = null

  /** the last step handed to the store: settles when it and everything before it has been saved */
  private saved: Promise<void> = Promise.resolve()
  private durable = true
  private closed = false
  private closing: Promise<void> | null = null

  constructor(options: ReplicaOptions, private readonly state: ReplicaState) {
    this.clientId = state.clientId
    this.store = options.store
    this.transport = options.transport
    this.config = { ...DEFAULT_CONFIG }
    // a setting that is not a count or a time (left out, `undefined`, negative, not a number) leaves the default as it is
    for (const key of Object.keys(DEFAULT_CONFIG) as (keyof EngineConfig)[]) {
      const given = options.config?.[key]
      if (typeof given === 'number' && Number.isFinite(given) && given >= 0) this.config[key] = given
    }
    this.readOnly = !!options.readOnly
    this.now = options.now ?? Date.now
    this.backoff = this.config.retryInitial
    this.last = this.reading()
  }

  start() {
    this.stopEvents = this.transport.events((event) => this.enqueue({ kind: 'event', event }))
    // the first tick a whole period from now: the round trip below is the one for "now"
    this.tick = setInterval(() => { if (!this.inCycle) this.enqueue({ kind: 'cycle' }) }, this.config.reconcileInterval)
    this.enqueue({ kind: 'cycle' })
  }

  // ---- what the app asks -------------------------------------------------------------------------------------

  get(collection: string, id: string): Fields | undefined {
    return this.state.shown(collection, id)
  }

  list(collection: string) {
    return this.state.list(collection)
  }

  write(writes: Write[]): boolean {
    if (this.closed || this.readOnly) return false
    const step = this.state.write(writes, this.now())
    if (!step) return false
    this.save(step)
    // A change made during a round trip is picked up by that round trip if its push has not finished, and by the wait
    // that `rest` sets up after it otherwise. Between round trips it starts the wait itself, counted from the first
    // change of a burst: later ones join the push already due, so someone who never stops typing still syncs.
    // While things are not working the deadline is the next retry, and it is left alone
    if (this.inCycle) this.wroteInCycle = true
    else if (this.wake === null) this.wake = setTimeout(() => this.woken(), this.config.flushDebounce)
    this.publish()
    return true
  }

  status(): SyncStatus {
    return { ...this.last }
  }

  subscribe(listener: (event: SyncEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  syncNow(): Promise<void> {
    if (this.closed) return Promise.resolve()
    return new Promise((done) => this.enqueue({ kind: 'sync', done }))
  }

  flushed(): Promise<void> {
    return this.saved
  }

  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true
    this.sleep(null)
    clearInterval(this.tick)
    this.stopEvents?.()
    this.transport.close()
    // whoever is waiting on a round trip that will now never be made is let go
    for (const task of this.tasks.splice(0)) if (task.kind === 'sync') task.done()
    this.inCycle = false
    // the last thing said: that it is closed
    this.publish()
    this.sealed = true
    return (this.closing = this.saved.then(() => this.store.close()).catch(() => {}))
  }

  // ---- the queue ---------------------------------------------------------------------------------------------

  private enqueue(task: Task) {
    if (this.closed) return
    this.tasks.push(task)
    void this.pump()
  }

  private async pump() {
    if (this.pumping) return
    this.pumping = true
    try {
      for (let task = this.tasks.shift(); task && !this.closed; task = this.tasks.shift()) await this.handle(task)
    } finally {
      this.pumping = false
    }
  }

  private async handle(task: Task) {
    if (task.kind === 'event') {
      const { event } = task
      if (event.type === 'connected') {
        // the stream is open, so the server is there: whatever wait was running is cut short
        this.online = true
        this.denied = false
        this.backoff = this.config.retryInitial
      } else if (event.type === 'changed') {
        // The echo of this replica's own push arrives after the round trip that made it has already pulled past it.
        // This check is what stops every local change costing two round trips
        if (event.seq <= this.state.cursor) return
      } else {
        // already there if a refused push found the new generation before this word of it arrived
        if (event.generation === this.state.generation) return
        this.state.oweRepair()
      }
    }
    await this.cycle()
    if (task.kind === 'sync') task.done()
    this.rest()
  }

  private woken() {
    this.wake = null
    this.enqueue({ kind: 'cycle' })
  }

  private sleep(ms: number | null) {
    if (this.wake !== null) clearTimeout(this.wake)
    this.wake = ms === null ? null : setTimeout(() => this.woken(), ms)
  }

  /**
   * What to wait for once a round trip has ended. If it failed: the next try, after the current wait, which doubles
   * (up to the limit) for the try after that. If it worked but local changes were made too late for its push: the
   * ordinary wait after a change, as if they had just been made. Otherwise nothing.
   *
   * A wait that is already running was started by a change made after the round trip ended (a listener answering its
   * last event, say). It is left to run: this is the only thing that will send that change.
   */
  private rest() {
    if (this.closed) return
    if (!this.online) {
      this.sleep(this.backoff)
      this.backoff = Math.min(this.backoff * 2, this.config.retryMax)
    } else if (this.wroteInCycle && this.state.pending > 0 && this.wake === null) this.sleep(this.config.flushDebounce)
  }

  // ---- a round trip ------------------------------------------------------------------------------------------

  /**
   * One whole attempt to agree with the server. A part that fails ends it: the rest is skipped and the next attempt
   * starts again from the push. Every attempt is a real one, whatever happened to the last: a replica that believes
   * the server is away and has nothing to send still tries its pull, which is how one that sits idle finds its way back.
   */
  private async cycle() {
    // Whatever was being waited for, this round trip is it: it pushes everything queued so far and makes the next try.
    // Nothing starts a wait while it runs (see `write`), so none can fire in the middle of it
    this.sleep(null)
    this.inCycle = true
    this.cycleFailed = false
    this.wroteInCycle = false
    // three refused pushes in one round trip is the limit: see `flush`
    this.staleAdoptions = 0
    this.publish()
    try {
      // Changes made before the server was ever heard from carry generation 0, and a push of them is certain to be
      // refused as stale. The snapshot that refusal would lead to is taken first, and the wasted push never made
      if (!this.readOnly && this.state.generation === 0 && this.state.pending > 0) await this.snapshot()
      if (this.going() && !this.readOnly) await this.flush()
      if (this.going() && this.state.owesRepair) {
        await this.snapshot()
        // what the snapshot put under another generation goes now, not at the next round trip
        if (this.going() && !this.readOnly) await this.flush()
      }
      if (this.going()) await this.pull()
    } catch (e) {
      // nothing above is expected to throw: this is here so that a fault in the engine cannot leave the queue stuck
      console.error(e)
      this.stumble()
    }
    this.inCycle = false
    if (this.going()) this.syncedAt = this.now()
    this.publish()
  }

  private going() {
    return !this.cycleFailed && !this.closed
  }

  /**
   * Push what is queued, a batch at a time, until nothing is left or something stops it. Every push must shorten
   * the queue: one the server takes but that settles nothing counts as a failure and is tried again after a wait,
   * or the same batch would be sent round and round.
   */
  private async flush() {
    for (;;) {
      // Always from the head: what an earlier attempt left on the wire goes again first, in the order it was made
      const { batch, step } = this.state.nextBatch(this.config.pushBatch, this.config.pushBytes)
      if (!batch.length) return
      if (step) this.save(step)
      // Frozen, and the store told so, before anything is sent
      await this.saved
      if (this.closed) return
      // The store may have been given up on while this waited, and the batch given new ids (see `save`). Then it is
      // chosen afresh. From there on the freeze holds for as long as the page does, which is all a replica in memory can promise
      if (!this.state.current(batch)) continue
      this.state.seal(batch)
      const request = this.state.request(batch)
      let response
      try {
        response = await this.transport.push(request)
      } catch (e) {
        if (this.closed) return
        const failure = failureOf(e)
        if (failure.kind !== 'stale') return this.fail(failure)
        // The whole push was refused before any of it was applied, so even what has been sent may be restamped.
        // Once should be enough. The limit is for a server whose push and snapshot disagree about the generation:
        // sooner than ask for snapshots for ever, give up for now and let the ordinary wait pace the retries
        if (++this.staleAdoptions > 3) return this.stumble()
        await this.snapshot()
        if (!this.going()) return
        continue
      }
      if (this.closed) return
      const settled = this.state.settle(batch, response.outcomes)
      if (!settled.step) return this.stumble()
      this.save(settled.step)
      this.reached()
      for (const refusal of settled.refusals) this.emit({ type: 'refused', ...refusal })
    }
  }

  /** Read the feed from where this replica left off, a page at a time. */
  private async pull() {
    // Nothing read yet: start from a snapshot. (A workspace nobody has written to is at 0 too, so its replicas keep
    // coming this way, which costs them little, until the first change lands)
    if (this.state.cursor === 0) return this.snapshot()
    for (;;) {
      const since = this.state.cursor
      let page
      try {
        page = await this.transport.pull(since, this.config.pullLimit)
      } catch (e) {
        if (this.closed) return
        const failure = failureOf(e)
        if (failure.kind !== 'stale') return this.fail(failure)
        this.state.oweRepair()
        return this.snapshot()
      }
      if (this.closed) return
      this.reached()
      if (page.generation !== this.state.generation) {
        // the workspace was replaced, and no list of changes can say that: take the snapshot
        this.state.oweRepair()
        return this.snapshot()
      }
      let applied
      try {
        applied = this.state.applyPage(page)
      } catch {
        return this.stumble()
      }
      if (applied.step) this.save(applied.step)
      if (applied.changes.length) this.emit({ type: 'changed', changes: applied.changes })
      this.publish()
      if (!page.hasMore) return
      // a page that says there is more must have moved the cursor on, or the same page would be asked for again
      if (this.state.cursor <= since) return this.stumble()
    }
  }

  /** Fetch a snapshot and put it in place: on first contact, to repair, and when the workspace was replaced. */
  private async snapshot() {
    let page
    try {
      page = await this.transport.snapshot()
    } catch (e) {
      if (!this.closed) this.fail(failureOf(e))
      return
    }
    if (this.closed) return
    this.reached()
    let adopted
    try {
      adopted = this.state.adopt(page)
    } catch {
      return this.stumble()
    }
    if (adopted.step) this.save(adopted.step)
    if (adopted.changes.length) this.emit({ type: 'changed', changes: adopted.changes })
    this.publish()
  }

  // ---- plumbing ----------------------------------------------------------------------------------------------

  /** The server answered. */
  private reached() {
    this.online = this.heard = true
    this.denied = false
    this.backoff = this.config.retryInitial
    this.publish()
  }

  /** A part of this round trip could not be done: end it, and let the wait schedule the next. */
  private stumble() {
    this.online = false
    this.cycleFailed = true
    this.publish()
  }

  /** A request failed. */
  private fail(failure: TransportFailure) {
    this.denied = failure.kind === 'unauthorized'
    // trying again soon cannot mend a token: go straight to the slowest rate
    if (this.denied) this.backoff = this.config.retryMax
    this.stumble()
  }

  /**
   * Hand a step to the store, behind every step before it. The first failure is the last thing the store is asked: a
   * step that was not saved cannot be followed by one that was. A store that does not answer in half a minute is taken
   * to have failed too, or one that hangs would hold every push back for good.
   */
  private save(step: StoreStep) {
    if (!this.durable) return
    this.saved = this.saved
      .then(() => (this.durable ? this.committed(step) : undefined))
      .catch(() => {
        this.durable = false
        this.state.reissue()
        this.publish()
      })
  }

  private committed(step: StoreStep): Promise<void> {
    return new Promise((done, failed) => {
      const timer = setTimeout(() => failed(new Error('the store did not answer')), STORE_PATIENCE)
      this.store.commit(step).then(done, failed).finally(() => clearTimeout(timer))
    })
  }

  private reading(): SyncStatus {
    // While things are not working, "offline" is what is said, through every retry: a chip that flickered to "syncing"
    // each time one was tried would say less
    const phase = this.closed ? 'closed' : !this.online ? (this.denied ? 'unauthorized' : 'offline') : !this.heard ? 'starting' : this.inCycle || this.state.pending > 0 ? 'syncing' : 'synced'
    return { phase, pending: this.state.pending, durable: this.durable, generation: this.state.generation, cursor: this.state.cursor, syncedAt: this.syncedAt }
  }

  /** Say what the status is now, if it is not what was last said. */
  private publish() {
    const next = this.reading()
    const was = this.last
    if (next.phase === was.phase && next.pending === was.pending && next.durable === was.durable && next.generation === was.generation && next.cursor === was.cursor && next.syncedAt === was.syncedAt) return
    this.last = next
    this.emit({ type: 'status', status: { ...next } })
  }

  private emit(event: SyncEvent) {
    if (this.sealed) return
    this.outbox.push(event)
    if (this.delivering) return
    this.delivering = true
    for (let next = this.outbox.shift(); next; next = this.outbox.shift()) {
      for (const listener of [...this.listeners]) {
        // what a listener does with an event is its own affair: it must not be able to stop the replica
        try { listener(next) } catch (e) { console.error(e) }
      }
    }
    this.delivering = false
  }
}
