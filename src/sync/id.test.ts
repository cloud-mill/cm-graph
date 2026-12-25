import { afterEach, describe, expect, it, vi } from 'vitest'
import { newId } from './id'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
// the browser's own, kept from before any test puts something else in its place
const real = globalThis.crypto

afterEach(() => { vi.unstubAllGlobals() })

describe('a random id', () => {
  it('is a version 4 UUID, and never the same twice', () => {
    const made = Array.from({ length: 200 }, newId)
    for (const id of made) expect(id).toMatch(UUID)
    expect(new Set(made).size).toBe(200)
  })

  it('is made the same way on a page that is not served securely, where the browser has no randomUUID', () => {
    // such a page still has getRandomValues
    vi.stubGlobal('crypto', { getRandomValues: (into: Uint8Array<ArrayBuffer>) => real.getRandomValues(into) })
    const made = Array.from({ length: 200 }, newId)
    for (const id of made) expect(id).toMatch(UUID)
    expect(new Set(made).size).toBe(200)
  })

  it('takes every one of its bits from the browser', () => {
    vi.stubGlobal('crypto', { getRandomValues: (into: Uint8Array) => into.fill(0xff) })
    expect(newId()).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff')
    vi.stubGlobal('crypto', { getRandomValues: (into: Uint8Array) => into.fill(0) })
    expect(newId()).toBe('00000000-0000-4000-8000-000000000000')
  })
})
