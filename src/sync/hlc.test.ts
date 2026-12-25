/**
 * The clock, held to the same cases as Conflux's own (`conflux-core/src/hlc.rs`): the two must give the same stamps,
 * or "the later change wins" would mean one thing in the browser and another on the server.
 */
import { describe, expect, it } from 'vitest'
import { Hlc, MAX_STAMP, PER_MS, wallOf } from './hlc'

describe('the clock', () => {
  it('gives rising stamps within one millisecond', () => {
    const clock = new Hlc()
    const a = clock.now(1_000), b = clock.now(1_000), c = clock.now(1_000)
    expect(a < b && b < c).toBe(true)
    expect(wallOf(a)).toBe(1_000)
  })

  it('keeps rising when the wall clock goes back', () => {
    const clock = new Hlc()
    const a = clock.now(5_000)
    expect(clock.now(4_000)).toBeGreaterThan(a)
  })

  it('outranks a stamp it has been shown', () => {
    const clock = new Hlc()
    const local = clock.now(1_000)
    const remote = 9_999 * PER_MS + 7
    clock.observe(remote)
    const next = clock.now(1_001)
    expect(next).toBeGreaterThan(remote)
    expect(next).toBeGreaterThan(local)
  })

  it('stays an exact number for centuries', () => {
    // about the year 2200, in ms
    expect(7_260_000_000_000 * PER_MS).toBeLessThan(2 ** 53)
    expect(Number.isSafeInteger(7_260_000_000_000 * PER_MS)).toBe(true)
  })

  it('uses a wall clock that is ahead exactly as it reads', () => {
    const clock = new Hlc()
    clock.now(1_000)
    expect(clock.now(5_000)).toBe(5_000 * PER_MS)
    expect(clock.last).toBe(5_000 * PER_MS)
  })

  it('still moves when the wall clock is stuck at zero', () => {
    const clock = new Hlc()
    expect(clock.now(0)).toBe(1)
    expect(clock.now(0)).toBe(2)
  })

  it('resumes past the stamp it was started from', () => {
    const seed = 5_000 * PER_MS + 3
    const clock = new Hlc(seed)
    expect(clock.last).toBe(seed)
    expect(clock.now(1)).toBe(seed + 1)
  })

  it('is never moved back by a stamp it is shown', () => {
    const clock = new Hlc()
    const issued = clock.now(2_000)
    clock.observe(issued - 500)
    expect(clock.last).toBe(issued)
    clock.observe(issued)
    expect(clock.now(0)).toBe(issued + 1)
  })

  it('borrows from the milliseconds when one of them is full', () => {
    const clock = new Hlc()
    const first = clock.now(1_000)
    let prev = first
    for (let i = 0; i < PER_MS; i++) {
      const next = clock.now(1_000)
      expect(next).toBeGreaterThan(prev)
      prev = next
    }
    expect(wallOf(first)).toBe(1_000)
    expect(wallOf(prev)).toBe(1_001)
    expect(clock.now(1_001)).toBeGreaterThan(prev)
  })

  it('never follows a stamp from outside the valid range', () => {
    const clock = new Hlc()
    const before = clock.now(1_000)
    for (const absurd of [MAX_STAMP + 1, 2 ** 60, Infinity, -1, 1.5, NaN, '12', null, undefined]) clock.observe(absurd)
    expect(clock.now(1_000)).toBe(before + 1)
    // the same goes for a seed read from a damaged store
    expect(new Hlc(2 ** 60).last).toBe(0)
    expect(new Hlc(MAX_STAMP).last).toBe(MAX_STAMP)
  })

  it('stops at the largest stamp instead of running over', () => {
    const clock = new Hlc(MAX_STAMP - 2)
    expect(clock.now(0)).toBe(MAX_STAMP - 1)
    expect(clock.now(0)).toBe(MAX_STAMP)
    expect(clock.now(0)).toBe(MAX_STAMP)
    expect(clock.now(Number.MAX_VALUE)).toBe(MAX_STAMP)
    expect(clock.last).toBe(MAX_STAMP)
  })

  it('takes a wall clock beyond the range as the last millisecond in it', () => {
    const lastMs = Math.floor(MAX_STAMP / PER_MS)
    for (const wall of [lastMs + 1, 2 ** 60, Number.MAX_VALUE]) {
      const stamp = new Hlc().now(wall)
      expect(stamp).toBe(lastMs * PER_MS)
      expect(stamp).toBeLessThanOrEqual(MAX_STAMP)
    }
  })

  it('takes a wall clock that is no time at all as zero', () => {
    for (const wall of [NaN, Infinity, -Infinity, -5]) expect(new Hlc().now(wall)).toBe(1)
    // and one with a fraction as the millisecond it is in
    expect(new Hlc().now(1_000.9)).toBe(1_000 * PER_MS)
  })

  it('never gives one stamp twice, however it is mixed with stamps from elsewhere', () => {
    const clock = new Hlc()
    const seen = new Set<number>()
    let prev = 0
    for (let i = 0; i < 16_000; i++) {
      if (i % 7 === 0) clock.observe((1_000 + (i % 8)) * PER_MS)
      const stamp = clock.now(1_000)
      expect(stamp).toBeGreaterThan(prev)
      prev = stamp
      seen.add(stamp)
    }
    expect(seen.size).toBe(16_000)
  })

  it('does its sums without the bit operators, which would cut a stamp to 32 bits', () => {
    const stamp = new Hlc().now(1_700_000_000_000)
    expect(stamp).toBe(1_700_000_000_000 * 1024)
    expect(stamp).toBeGreaterThan(2 ** 32)
    expect(wallOf(stamp)).toBe(1_700_000_000_000)
    expect(wallOf(stamp + 1023)).toBe(1_700_000_000_000)
  })
})
