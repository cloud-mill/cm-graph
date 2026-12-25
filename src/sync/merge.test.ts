/**
 * The field merge, held to the same cases as Conflux's own (`conflux-core/src/merge.rs` and `resolver.rs`): a replica
 * shows a merge before the server has made it, so the two must agree on every one, ties included.
 */
import { describe, expect, it } from 'vitest'
import { type Fields, type Json } from './api'
import { clocksOf, fieldLwwMerge, sameJson, stampFieldClocks, stampsOn, withoutClocks } from './merge'

/** Every order a list can be put in. */
function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items]
  return items.flatMap((head, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((tail) => [head, ...tail]))
}

describe('merging two versions of a record', () => {
  it('keeps both of two changes made to different fields at once', () => {
    const base = { title: 'a', status: 'open', _f: { title: 10, status: 10 } }
    const left = stampFieldClocks(base, { title: 'LEFT', status: 'open' }, 20)
    const right = stampFieldClocks(base, { title: 'a', status: 'done' }, 21)
    // whichever arrives second
    expect(fieldLwwMerge(left, right)).toEqual({ title: 'LEFT', status: 'done', _f: { title: 20, status: 21 } })
    expect(fieldLwwMerge(right, left)).toEqual(fieldLwwMerge(left, right))
  })

  it('takes each field from the side with the later clock', () => {
    expect(fieldLwwMerge({ x: 1, _f: { x: 30 } }, { x: 2, _f: { x: 20 } })).toEqual({ x: 1, _f: { x: 30 } })
  })

  it('carries a removal that is later than the value', () => {
    const base = { x: 1, note: 'n', _f: { x: 10, note: 10 } }
    const removal = stampFieldClocks(base, { x: 1 }, 50)
    expect(fieldLwwMerge(base, removal)).toEqual({ x: 1, _f: { x: 10, note: 50 } })
  })

  it('has nothing to merge by when neither side has clocks, or either is not an object', () => {
    expect(fieldLwwMerge({ a: 1 }, { a: 2 })).toBeNull()
    expect(fieldLwwMerge('str', { a: 2, _f: { a: 1 } })).toBeNull()
    const clocked = { a: 1, _f: { a: 1 } }
    for (const other of [null, 3, [1, 2], 's', undefined] as (Json | undefined)[]) {
      expect(fieldLwwMerge(clocked, other)).toBeNull()
      expect(fieldLwwMerge(other, clocked)).toBeNull()
    }
  })

  it('gives equal clocks to the incoming side', () => {
    expect(fieldLwwMerge({ x: 'old', _f: { x: 5 } }, { x: 'new', _f: { x: 5 } })).toEqual({ x: 'new', _f: { x: 5 } })
  })

  it('lets a clock on one side beat a value without one', () => {
    expect(fieldLwwMerge({ x: 'plain' }, { x: 'c', _f: { x: 1 } })).toEqual({ x: 'c', _f: { x: 1 } })
    // the side that is there has the clock: it is kept, though the incoming side has a value for the field
    expect(fieldLwwMerge({ x: 'c', _f: { x: 1 } }, { x: 'plain' })).toEqual({ x: 'c', _f: { x: 1 } })
  })

  it('takes fields no clock names from the incoming side, and keeps the ones it has not got', () => {
    const existing = { clocked: 1, both: 'e', only_e: 'kept', _f: { clocked: 1 } }
    const incoming = { clocked: 1, both: 'i', only_i: 'added', _f: { clocked: 1 } }
    expect(fieldLwwMerge(existing, incoming)).toEqual({ clocked: 1, both: 'i', only_e: 'kept', only_i: 'added', _f: { clocked: 1 } })
  })

  it('changes nothing when a version is merged with itself', () => {
    const v = { a: 1, b: [1, 2], _f: { a: 3, b: 4, gone: 9 } }
    expect(fieldLwwMerge(v, v)).toEqual(v)
  })

  it('lets a later write of a field beat its removal, in either order', () => {
    const base = { x: 1, note: 'n', _f: { x: 10, note: 10 } }
    const removal = stampFieldClocks(base, { x: 1 }, 20)
    const rewrite = stampFieldClocks(base, { x: 1, note: 'rewritten' }, 30)
    for (const merged of [fieldLwwMerge(removal, rewrite), fieldLwwMerge(rewrite, removal)]) {
      expect(merged).toEqual({ x: 1, note: 'rewritten', _f: { x: 10, note: 30 } })
    }
  })

  it('takes an object inside a field as one value', () => {
    const base = { meta: { a: 1, b: 1 }, _f: { meta: 10 } }
    const left = stampFieldClocks(base, { meta: { a: 2, b: 1 } }, 20)
    const right = stampFieldClocks(base, { meta: { a: 1, b: 2 } }, 21)
    // nothing is merged inside it: the later whole value wins and the other change is lost
    expect(fieldLwwMerge(left, right)!.meta).toEqual({ a: 1, b: 2 })
  })

  it('treats a clock that is not one as no clock, for that field only', () => {
    const existing = { x: 'e', y: 'e', _f: { x: 'soon', y: 7 } }
    const incoming = { x: 'i', y: 'i', _f: { y: 3 } }
    const merged = fieldLwwMerge(existing, incoming)!
    expect(merged.x).toBe('i')
    expect(merged.y).toBe('e')
    expect(merged._f).toEqual({ y: 7 })
    // clocks that are not an object are no clocks at all
    expect(fieldLwwMerge({ a: 1, _f: 5 }, { a: 2 })).toBeNull()
    for (const bad of [-1, 1.5, null, true, [3]] as Json[]) expect(clocksOf({ a: 1, _f: { a: bad } }).size).toBe(0)
  })

  it('comes to the same record whatever order changes with different clocks arrive in', () => {
    const base = { a: 1, b: 2, c: 3, _f: { a: 10, b: 10, c: 10 } }
    const edits = [
      stampFieldClocks(base, { a: 'x', b: 2, c: 3 }, 20),
      stampFieldClocks(base, { a: 1, b: 'y', c: 3 }, 21),
      stampFieldClocks(base, { a: 1, b: 2 }, 22),
      stampFieldClocks(base, { a: 'z', b: 2, c: 3 }, 23),
    ]
    const orders = permutations(edits)
    expect(orders).toHaveLength(24)
    for (const order of orders) {
      expect(order.reduce<Fields>((acc, incoming) => fieldLwwMerge(acc, incoming)!, base)).toEqual({ a: 'z', b: 'y', _f: { a: 23, b: 21, c: 22 } })
    }
  })

  it('agrees with the server about a local change meeting a remote one', () => {
    // Conflux's resolver merges "local into remote": the remote version as the one that is there, the local one coming in
    const local = { title: 'mine', status: 'open', _f: { title: 20, status: 10 } }
    const remote = { title: 'base', status: 'done', _f: { title: 10, status: 21 } }
    expect(fieldLwwMerge(remote, local)).toEqual({ title: 'mine', status: 'done', _f: { title: 20, status: 21 } })
    // on a tie the pushed local change will be the incoming one on the server and win there, so it wins here
    expect(fieldLwwMerge({ a: 'remote', _f: { a: 7 } }, { a: 'local', _f: { a: 7 } })!.a).toBe('local')
  })

  it('drops the clocks altogether when the only clock is for the clocks themselves', () => {
    expect(fieldLwwMerge({ a: 1, _f: { _f: 3 } }, { a: 2 })).toEqual({ a: 2 })
  })

  it('is not fooled by fields named after what every object has', () => {
    const existing = JSON.parse('{"__proto__": "e", "constructor": "e", "_f": {"__proto__": 5, "constructor": 9}}') as Fields
    const incoming = JSON.parse('{"__proto__": "i", "constructor": "i", "toString": "i", "_f": {"__proto__": 6, "constructor": 2}}') as Fields
    const merged = fieldLwwMerge(existing, incoming)!
    expect(JSON.stringify(merged)).toBe('{"__proto__":"i","constructor":"e","toString":"i","_f":{"__proto__":6,"constructor":9}}')
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype)
    // an object that has no such field is not taken to have one because its prototype does
    expect(fieldLwwMerge({ a: 1, _f: { a: 1 } }, JSON.parse('{"toString": 1, "_f": {"toString": 1}}') as Fields)).toEqual(JSON.parse('{"a":1,"toString":1,"_f":{"a":1,"toString":1}}'))
    expect(sameJson({ a: 1 }, JSON.parse('{"toString": 1}') as Json)).toBe(false)
  })

  it('changes neither of the two it is given', () => {
    const existing = { a: [1], _f: { a: 1 } }, incoming = { a: [2], b: { c: 1 }, _f: { a: 2, b: 2 } }
    const before = JSON.stringify([existing, incoming])
    fieldLwwMerge(existing, incoming)
    stampFieldClocks(existing, incoming, 9)
    expect(JSON.stringify([existing, incoming])).toBe(before)
  })
})

describe('stamping a change', () => {
  it('stamps every field when there is no version before', () => {
    expect(stampFieldClocks(undefined, { a: 1, b: 2 }, 7)).toEqual({ a: 1, b: 2, _f: { a: 7, b: 7 } })
  })

  it('keeps the clock of a field that did not change', () => {
    const next = stampFieldClocks({ a: 1, b: 2, _f: { a: 3, b: 4 } }, { a: 1, b: 99 }, 10)
    expect(next._f).toEqual({ a: 3, b: 10 })
  })

  it('stamps a field that was taken away', () => {
    expect(stampFieldClocks({ title: 'a', note: 'n', _f: { title: 3, note: 4 } }, { title: 'b' }, 9)).toEqual({ title: 'b', _f: { title: 9, note: 9 } })
  })

  it('throws away whatever clocks the caller sent', () => {
    // an app that reads a record, changes it and writes it back with the old clocks still on it must not bring them in
    const next = stampFieldClocks({ a: 1, b: 2, _f: { a: 3, b: 4 } }, { a: 1, b: 5, _f: { a: 999, b: 999, ghost: 999 } }, 10)
    expect(next._f).toEqual({ a: 3, b: 10 })
  })

  it('has nothing to carry forward from a version without clocks, or one that is not an object', () => {
    expect(stampFieldClocks({ a: 1, b: 0 }, { a: 1, b: 2 }, 8)._f).toEqual({ a: 8, b: 8 })
    for (const legacy of ['legacy', null, 4, [1]] as Json[]) expect(stampFieldClocks(legacy, { a: 1 }, 8)._f).toEqual({ a: 8 })
  })

  it('tells a change inside a field from none, whatever order its keys are in', () => {
    const prev = { p: { a: 1, b: [1, { c: 2 }] }, q: [1, 2], _f: { p: 3, q: 3 } }
    expect(stampFieldClocks(prev, { p: { b: [1, { c: 2 }], a: 1 }, q: [1, 2] }, 9)._f).toEqual({ p: 3, q: 3 })
    expect(stampFieldClocks(prev, { p: { a: 1, b: [1, { c: 3 }] }, q: [2, 1] }, 9)._f).toEqual({ p: 9, q: 9 })
    expect(stampFieldClocks(prev, { p: { a: 1 }, q: [1, 2, 3] }, 9)._f).toEqual({ p: 9, q: 9 })
    expect(stampFieldClocks(prev, { p: [1], q: { 0: 1, 1: 2 } }, 9)._f).toEqual({ p: 9, q: 9 })
    expect(stampFieldClocks({ a: null, _f: { a: 3 } }, { a: {} }, 9)._f).toEqual({ a: 9 })
  })

  /** One replica starts from `{a, note}`, removes `note` at 5, then changes `a` at 9. The version after each. */
  const removeNoteThenEditA = () => {
    const removed = stampFieldClocks({ a: 1, note: 'n', _f: { a: 1, note: 1 } }, { a: 1 }, 5)
    return { removed, edited: stampFieldClocks(removed, { a: 2 }, 9) }
  }

  it('remembers a removal through later changes', () => {
    const { edited } = removeNoteThenEditA()
    // a write of `note` from before the removal can never bring the field back
    const stale = { a: 1, note: 'old', _f: { a: 1, note: 2 } }
    for (const merged of [fieldLwwMerge(edited, stale)!, fieldLwwMerge(stale, edited)!]) {
      expect('note' in merged).toBe(false)
      expect(merged.a).toBe(2)
    }
  })

  it('does not take a field away afresh when something else is changed later', () => {
    // One replica removed `note` at 5. Another, having seen that, wrote it again at 7. The first then changes only `a`, at 9.
    // It never touched `note` after 5, so the write at 7 must stand: a field that is gone is "unchanged", not "removed just now"
    const { removed, edited } = removeNoteThenEditA()
    expect((edited._f as Fields).note).toBe((removed._f as Fields).note)
    const readded = stampFieldClocks(removed, { a: 1, note: 'back' }, 7)
    expect(fieldLwwMerge(readded, edited)!.note).toBe('back')
  })
})

describe('the small things around a merge', () => {
  it('shows a payload without its clocks', () => {
    expect(withoutClocks({ a: 1, _f: { a: 3 } })).toEqual({ a: 1 })
    const plain = { a: 1 }
    expect(withoutClocks(plain)).toBe(plain)
    for (const other of [null, 3, 's', [1], undefined] as (Json | undefined)[]) expect(withoutClocks(other)).toBeNull()
  })

  it('lists every clock a record carries', () => {
    expect(stampsOn(9, { a: 1, _f: { a: 3, b: 12, c: 'x' } }).sort((a, b) => a - b)).toEqual([3, 9, 12])
    expect(stampsOn(9, null)).toEqual([9])
  })

  it('compares values the way JSON means them', () => {
    expect(sameJson(1, 1)).toBe(true)
    expect(sameJson(1, '1')).toBe(false)
    expect(sameJson(null, null)).toBe(true)
    expect(sameJson(null, {})).toBe(false)
    expect(sameJson({}, null)).toBe(false)
    expect(sameJson([], {})).toBe(false)
    expect(sameJson({}, [])).toBe(false)
    expect(sameJson([1, 2], [1, 2])).toBe(true)
    expect(sameJson([1, 2], [1])).toBe(false)
    expect(sameJson({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true)
    expect(sameJson({ a: 1 }, { a: 1, b: 2 })).toBe(false)
    expect(sameJson({ a: 1, b: 2 }, { a: 1, c: 2 })).toBe(false)
    expect(sameJson(undefined, undefined)).toBe(true)
    expect(sameJson(undefined, null)).toBe(false)
  })
})
