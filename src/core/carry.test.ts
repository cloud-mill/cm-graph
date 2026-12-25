/**
 * Whether something is in the hand on the canvas, and telling whoever waits for it to be set down.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { carry, dropAll, isCarrying, onSetDown } from './carry'

const tick = () => new Promise<void>((done) => queueMicrotask(done))

beforeEach(async () => { dropAll(); await tick() })

describe('carrying', () => {
  it('is on while anything is held, and off when the last thing is let go', () => {
    expect(isCarrying()).toBe(false)
    carry(1, true)
    carry('live', true)
    expect(isCarrying()).toBe(true)
    carry(1, false)
    expect(isCarrying()).toBe(true)
    carry('live', false)
    expect(isCarrying()).toBe(false)
  })

  it('tells whoever is waiting once everything has been set down, after the release has run its course', async () => {
    let told = 0
    const stop = onSetDown(() => { told++ })
    carry(1, true)
    carry(2, true)
    carry(1, false)
    await tick()
    expect(told).toBe(0)
    carry(2, false)
    // not yet: the release that set it down is still committing what was in the hand
    expect(told).toBe(0)
    await tick()
    expect(told).toBe(1)
    stop()
    carry(3, true); carry(3, false)
    await tick()
    expect(told).toBe(1)
  })

  it('says nothing when something else is picked up before the telling', async () => {
    let told = 0
    const stop = onSetDown(() => { told++ })
    carry(1, true)
    carry(1, false)
    carry(2, true)
    await tick()
    expect(told).toBe(0)
    carry(2, false)
    await tick()
    expect(told).toBe(1)
    stop()
  })

  it('says nothing for letting go of what was not held', async () => {
    let told = 0
    const stop = onSetDown(() => { told++ })
    carry('never', false)
    dropAll()
    await tick()
    expect(told).toBe(0)
    stop()
  })

  it('drops everything at once when the canvas goes away', async () => {
    let told = 0
    const stop = onSetDown(() => { told++ })
    carry(1, true); carry('live', true)
    dropAll()
    expect(isCarrying()).toBe(false)
    await tick()
    expect(told).toBe(1)
    stop()
  })

  it('lets a listener stop listening while the others are being told', async () => {
    const seen: string[] = []
    const stopFirst = onSetDown(() => { seen.push('first'); stopFirst() })
    const stopSecond = onSetDown(() => { seen.push('second') })
    carry(1, true); carry(1, false)
    await tick()
    carry(1, true); carry(1, false)
    await tick()
    expect(seen).toEqual(['first', 'second', 'second'])
    stopSecond()
  })
})
