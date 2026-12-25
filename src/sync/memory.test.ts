import { describe, expect, it } from 'vitest'
import { type StoreImage } from './api'
import { type MemoryStore, memoryStore } from './memory'
import { storeContract } from '../test/sync/storeContract'

describe('the memory store keeps the contract every store keeps', () => {
  // a restart is a new store that starts from what the one before it held
  const held = new Map<string, MemoryStore>()
  const open = (name: string) => {
    const store = memoryStore(held.get(name)?.image())
    held.set(name, store)
    return store
  }
  it.each(Object.entries(storeContract))('%s', async (name, check) => {
    // a check says what is wrong by throwing
    await expect(check(open, `contract-${name}`)).resolves.toBeUndefined()
  })
})

describe('the memory store', () => {
  const image: StoreImage = {
    clientId: 'c-1', generation: 3, cursor: 12, repairPending: true, maxStamp: 77,
    rows: [{ collection: 'nodes', id: 'a', data: { x: 1 }, updatedAt: 5, deleted: false, seq: 4 }],
    ops: [{ n: 2, frozen: true, op: { opId: 'o2', collection: 'nodes', id: 'a', kind: 'put', data: { x: 1 }, updatedAt: 5, generation: 3 } }],
  }

  it('starts from what it is given, as after a restart', async () => {
    expect(await memoryStore(image).load()).toEqual(image)
  })

  it('keeps its own copy of what it is given and of what it gives out', async () => {
    const seed = structuredClone(image)
    const store = memoryStore(seed)
    ;(seed.rows[0].data as { x: number }).x = 99
    const step = { rows: [{ collection: 'nodes', id: 'b', data: { y: [1] }, updatedAt: 6, deleted: false, seq: 0 }] }
    await store.commit(step)
    ;(step.rows[0].data.y as number[]).push(2)
    const out = await store.load()
    ;(out.rows[1].data as { y: number[] }).y.push(3)
    expect(store.image().rows).toEqual([image.rows[0], { collection: 'nodes', id: 'b', data: { y: [1] }, updatedAt: 6, deleted: false, seq: 0 }])
  })

  it('refuses every step while it is failing, keeps nothing of them, and counts the ones it kept', async () => {
    const store = memoryStore()
    await store.load()
    await store.commit({ cursor: 1 })
    store.failing = true
    await expect(store.commit({ cursor: 2 })).rejects.toThrow('cannot be written')
    store.failing = false
    await store.commit({ generation: 1 })
    expect(store.commits).toBe(2)
    expect(store.image()).toMatchObject({ cursor: 1, generation: 1 })
  })

  it('has no client id until it is loaded, and then always the same one', async () => {
    const store = memoryStore()
    expect(store.image().clientId).toBe('')
    const { clientId } = await store.load()
    expect(clientId).toMatch(/^[0-9a-f-]{36}$/)
    expect(store.image().clientId).toBe(clientId)
  })
})
