/**
 * What the sync client's tests share: a replica wired to the fake server, a way to let time pass, and a random
 * number generator that gives the same numbers for the same seed.
 *
 * Time is Vitest's fake clock throughout: a test that uses `rig` or `settle` turns it on (`vi.useFakeTimers()`), and
 * nothing waits for a real timer. Promises are real, and `settle` gives them their turns between timers.
 */
import { vi } from 'vitest'
import { type EngineConfig, type Fields, type Replica, type StoreImage, type SyncEvent } from '../../sync/api'
import { openReplica } from '../../sync/engine'
import { type MemoryStore, memoryStore } from '../../sync/memory'
import { FakeServer, type Wire } from './fakeServer'

/** Let `ms` of the fake clock pass, timers firing and promises settling on the way. */
export const settle = (ms = 100) => vi.advanceTimersByTimeAsync(ms)

export interface Rig {
  server: FakeServer
  wire: Wire
  store: MemoryStore
  replica: Replica
  /** every event the replica has given, in order */
  events: SyncEvent[]
  /** the `changed` events only, flattened to their changes */
  changes(): { key: string; before: Fields | null; after: Fields | null }[]
}

export interface RigOptions {
  server?: FakeServer
  /** what the store starts with: another store's image, to stand in for a restart */
  image?: StoreImage
  config?: Partial<EngineConfig>
  readOnly?: boolean
  now?: () => number
  /** done to the wire before the replica is opened, so that its very first request meets it */
  prepare?: (wire: Wire) => void
}

/** A replica on a memory store, connected to a fake server. Opened, and its first round trip under way; `settle()` lets it finish. */
export async function rig(options: RigOptions = {}): Promise<Rig> {
  const server = options.server ?? new FakeServer()
  const wire = server.connect()
  options.prepare?.(wire)
  const store = memoryStore(options.image)
  const replica = await openReplica({ store, transport: wire, config: options.config, readOnly: options.readOnly, now: options.now })
  const events: SyncEvent[] = []
  replica.subscribe((event) => events.push(event))
  const changes = () => events.flatMap((e) => (e.type === 'changed' ? e.changes.map((c) => ({ key: `${c.collection}/${c.id}`, before: c.before, after: c.after })) : []))
  return { server, wire, store, replica, events, changes }
}

/** What a replica shows of the given collections, by `collection/id`: the shape `FakeServer.shown` gives, to compare the two. */
export function shownBy(replica: Replica, collections: string[]): Record<string, Fields> {
  const out: Record<string, Fields> = {}
  for (const collection of collections) for (const { id, data } of replica.list(collection)) out[`${collection}/${id}`] = data
  return out
}

/** The same thing with its keys in order, so that two of them can be compared as text and a difference read. */
export function ordered<T>(v: T): T {
  if (Array.isArray(v)) return v.map(ordered) as T
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, ordered((v as Record<string, unknown>)[k])])) as T
  return v
}

/** Random numbers from a seed (mulberry32): the same seed gives the same run. */
export function rng(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    /** a whole number from 0 up to, not including, `n` */
    int: (n: number) => Math.floor(next() * n),
    pick: <T,>(from: readonly T[]): T => from[Math.floor(next() * from.length)],
    chance: (p: number) => next() < p,
  }
}
