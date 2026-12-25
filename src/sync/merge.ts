/**
 * Merging a record field by field, the later change to each field winning.
 *
 * Taking the later of two whole records loses work when two people change different fields of one record at about
 * the same time. So a payload carries, under `_f`, the clock of the last change to each of its fields, and two
 * versions are merged by taking each field from whichever side changed it last.
 *
 * The server merges with the same rule (`field_lww_merge` in Conflux), and the two must give the same answer for the
 * same input, ties included: a replica shows a merge before the server has made it. `merge.test.ts` pins both to the
 * cases Conflux's own tests use.
 *
 *  - A field is a top-level key. An object or a list inside one is a single value and is taken whole.
 *  - With different clocks the order things arrive in does not matter. With equal clocks, or no clock at all, the
 *    incoming side wins, so there it does.
 *  - Taking a field away is a change like any other: its clock stays, with no value, and that is what lets the removal
 *    win or lose against a write of the same field. Such a clock is never dropped.
 *
 * Everything here is pure, and nothing given to it is changed.
 */
import { FIELD_CLOCKS_KEY, type Fields, type Json } from './api'

type Obj = { [key: string]: Json }

const isObj = (v: Json | undefined): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const has = (o: Obj, key: string) => Object.prototype.hasOwnProperty.call(o, key)
// Read by name without ever reaching the prototype: a field may be called anything, `__proto__` and `constructor` included
const at = (o: Obj, key: string): Json | undefined => (has(o, key) ? o[key] : undefined)
// Built from pairs, so that a field called `__proto__` becomes a field and not the object's prototype
const build = (pairs: [string, Json][]): Obj => Object.fromEntries(pairs)

/** A valid clock: a whole number that is not negative. Anything else is no clock at all. */
const isClock = (v: Json | undefined): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0

/**
 * The field clocks of a payload. An entry that is not a clock is left out, not refused: one bad clock makes that one
 * field unclocked and the rest of the merge carries on.
 */
export function clocksOf(data: Json | undefined): Map<string, number> {
  const out = new Map<string, number>()
  if (!isObj(data)) return out
  const clocks = at(data, FIELD_CLOCKS_KEY)
  if (!isObj(clocks)) return out
  for (const field of Object.keys(clocks)) {
    const clock = clocks[field]
    if (isClock(clock)) out.set(field, clock)
  }
  return out
}

/** Whether two JSON values are the same. Keys may come in any order; lists may not. */
export function sameJson(a: Json | undefined, b: Json | undefined): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((v, i) => sameJson(v, b[i]))
  }
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((k) => has(b, k) && sameJson(a[k], b[k]))
}

/** A payload as the app sees it: without its clocks. Null when it is not an object, which no record of this app is. */
export function withoutClocks(data: Json | undefined): Fields | null {
  if (!isObj(data)) return null
  return has(data, FIELD_CLOCKS_KEY) ? build(Object.keys(data).filter((k) => k !== FIELD_CLOCKS_KEY).map((k) => [k, data[k]])) : data
}

/**
 * Merge `incoming` into `existing`. For every field either side has a clock for, the side with the later clock gives the
 * value, and "no value" is a value: a later clock without one means the field was taken away. Equal clocks go to
 * `incoming`. A field neither side has a clock for is taken from `incoming` if it has it, and kept otherwise.
 *
 * Null when either side is not an object or neither has any clocks: there is nothing to merge by, and the caller falls
 * back on comparing the two records whole.
 */
export function fieldLwwMerge(existing: Json | undefined, incoming: Json | undefined): Fields | null {
  if (!isObj(existing) || !isObj(incoming)) return null
  const ec = clocksOf(existing), ic = clocksOf(incoming)
  if (!ec.size && !ic.size) return null

  // every field either side knows of: the ones with a value, and the ones with only a clock (a removal on record)
  const fields = new Set([...Object.keys(existing), ...Object.keys(incoming), ...ec.keys(), ...ic.keys()])
  fields.delete(FIELD_CLOCKS_KEY)
  const merged: [string, Json][] = [], clocks: [string, Json][] = []
  for (const field of [...fields].sort()) {
    const e = ec.get(field), i = ic.get(field)
    let from: Obj
    if (e === undefined && i === undefined) from = has(incoming, field) ? incoming : existing
    else {
      from = i !== undefined && (e === undefined || i >= e) ? incoming : existing
      clocks.push([field, Math.max(e ?? 0, i ?? 0)])
    }
    // nothing to take when the winning side took the field away: the value goes and its clock stays
    const value = at(from, field)
    if (value !== undefined) merged.push([field, value])
  }
  if (clocks.length) merged.push([FIELD_CLOCKS_KEY, build(clocks)])
  return build(merged)
}

/**
 * `next` with its field clocks, ready to be queued. A field that differs from `previous`, or is no longer there, gets
 * `now`; one that is the same keeps the clock it had. "The same" includes a field that was already gone: its removal
 * keeps the stamp of the change that made it, so that changing some other field later does not take it away afresh
 * and undo someone's putting it back in between. With no previous version every field gets `now`.
 *
 * Whatever clocks `next` came with are thrown away: clocks come from the difference, never from the caller.
 */
export function stampFieldClocks(previous: Json | undefined, next: Fields, now: number): Fields {
  const prev = isObj(previous) ? previous : null
  const before = clocksOf(previous)
  const fields: [string, Json][] = [], clocks = new Map<string, number>()
  for (const field of Object.keys(next)) {
    if (field === FIELD_CLOCKS_KEY) continue
    const value = next[field]
    fields.push([field, value])
    const unchanged = !!prev && has(prev, field) && sameJson(prev[field], value)
    clocks.set(field, unchanged ? before.get(field) ?? now : now)
  }
  if (prev) {
    // taken away by this change
    for (const field of Object.keys(prev)) if (field !== FIELD_CLOCKS_KEY && !has(next, field)) clocks.set(field, now)
    // gone before it: the removal keeps the stamp it got then
    for (const [field, clock] of before) if (field !== FIELD_CLOCKS_KEY && !has(prev, field) && !has(next, field)) clocks.set(field, clock)
  }
  fields.push([FIELD_CLOCKS_KEY, build([...clocks].sort(([a], [b]) => (a < b ? -1 : 1)))])
  return build(fields)
}

/** Every clock a record carries: its own stamp and each of its fields'. What a replica steps its own clock past on seeing the record. */
export function stampsOn(updatedAt: number, data: Json | undefined): number[] {
  return [updatedAt, ...clocksOf(data).values()]
}
