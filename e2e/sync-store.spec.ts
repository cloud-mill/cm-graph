import { type Page, expect, test } from '@playwright/test'
import { storeContract } from '../src/test/sync/storeContract'

/**
 * The store a replica keeps its state in between visits (`src/sync/idb.ts`), in a real browser: Node has no IndexedDB,
 * so the unit tests can only hold the memory store to the contract every store keeps. Here the very same checks
 * (`src/test/sync/storeContract.ts`) are run inside Chrome against the real thing, one test for each, and after them
 * the few things that only a real database can show: that what was saved is there after the page is loaded again,
 * that two pages can share one, and what deleting one does to a page that still has it open.
 *
 * A failure means a replica could come back from a reload with something other than what it saved: a change lost
 * from its queue, a change sent twice, or half a step.
 */

// The store and the contract are loaded in the page as the source files they are, which only the development server serves
test.skip(!!process.env.E2E_PROD, 'the store and its contract are loaded from source files: the built app has none')

const IDB = '/src/sync/idb.ts', CONTRACT = '/src/test/sync/storeContract.ts'

/**
 * An empty page on the app's own address. The app is not wanted here: only a document that the server's files can be
 * loaded into, and whose databases are the ones the app's would be.
 */
async function blank(page: Page) {
  await page.route('**/sync-store.html', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>sync store</title>' }))
  await page.goto('/sync-store.html')
}
/** A database name no other test, and no other run, has used. */
const fresh = (what: string) => `e2e-${what}-${crypto.randomUUID()}`

const row = (id: string, data: Record<string, unknown>, seq = 0) => ({ collection: 'nodes', id, data, updatedAt: 5, deleted: false, seq })
const queued = (n: number, opId: string, frozen = false) => ({ n, frozen, op: { opId, collection: 'nodes', id: `r${n}`, kind: 'put', data: { v: n, _f: { v: n } }, updatedAt: n, generation: 1 } })

/** Run one check of the contract in the page against the IndexedDB store, and delete the databases it made. Gives what went wrong, or null. */
const held = (page: Page, check: string, name: string) =>
  page.evaluate(async ({ IDB, CONTRACT, check, name }) => {
    const { idbStore, destroy } = (await import(/* @vite-ignore */ IDB)) as typeof import('../src/sync/idb')
    const { storeContract } = (await import(/* @vite-ignore */ CONTRACT)) as typeof import('../src/test/sync/storeContract')
    const made = new Set<string>()
    try {
      await storeContract[check]((n) => {
        made.add(n)
        return idbStore(n)
      }, name)
      return null
    } catch (e) {
      return String((e as Error)?.message ?? e)
    } finally {
      for (const n of made) await destroy(n)
    }
  }, { IDB, CONTRACT, check, name })

test.describe('the IndexedDB store keeps the contract every store keeps', () => {
  for (const check of Object.keys(storeContract)) {
    test(check, async ({ page }) => {
      await blank(page)
      expect(await held(page, check, fresh('contract'))).toBeNull()
    })
  }
})

test.describe('the IndexedDB store', () => {
  test('has what was saved after the page is loaded again', async ({ page }) => {
    await blank(page)
    const name = fresh('reload')
    const step = { rows: [row('a', { name: 'api', _f: { name: 5 } }, 3), row('gone', {}, 4)], ops: [queued(2, 'second'), queued(1, 'first', true)], generation: 3, cursor: 7, repairPending: true, maxStamp: 99 }
    const clientId = await page.evaluate(async ({ IDB, name, step }) => {
      const { idbStore } = (await import(/* @vite-ignore */ IDB)) as typeof import('../src/sync/idb')
      const store = idbStore(name)
      const { clientId } = await store.load()
      await store.commit(step as never)
      await store.commit({ rows: [{ collection: 'nodes', id: 'gone', data: null, updatedAt: 9, deleted: true, seq: 6 }], dropOps: ['nothing'] })
      // not closed: the page simply goes away, as pages do
      return clientId
    }, { IDB, name, step })
    await page.reload()
    const image = await page.evaluate(async ({ IDB, name }) => {
      const { idbStore, destroy } = (await import(/* @vite-ignore */ IDB)) as typeof import('../src/sync/idb')
      const store = idbStore(name)
      const image = await store.load()
      await store.close()
      await destroy(name)
      return image
    }, { IDB, name })
    expect(image.clientId).toBe(clientId)
    expect({ ...image, rows: [...image.rows].sort((a, b) => a.id.localeCompare(b.id)) }).toEqual({
      clientId, generation: 3, cursor: 7, repairPending: true, maxStamp: 99,
      rows: [row('a', { name: 'api', _f: { name: 5 } }, 3), { collection: 'nodes', id: 'gone', data: null, updatedAt: 9, deleted: true, seq: 6 }],
      ops: [queued(1, 'first', true), queued(2, 'second')],
    })
  })

  test('is one store to two pages: each finds what the other saved', async ({ page, context }) => {
    const other = await context.newPage()
    await Promise.all([blank(page), blank(other)])
    const name = fresh('shared')
    const save = (p: Page, id: string) =>
      p.evaluate(async ({ IDB, name, id }) => {
        const { idbStore } = (await import(/* @vite-ignore */ IDB)) as typeof import('../src/sync/idb')
        const store = idbStore(name)
        const image = await store.load()
        await store.commit({ rows: [{ collection: 'nodes', id, data: { by: id }, updatedAt: 1, deleted: false, seq: 0 }] })
        // left open, as a page that is still showing the workspace would leave it
        return { clientId: image.clientId, found: image.rows.map((r) => r.id).sort() }
      }, { IDB, name, id })
    const first = await save(page, 'one')
    const second = await save(other, 'two')
    const third = await save(page, 'three')
    expect([first.found, second.found, third.found]).toEqual([[], ['one'], ['one', 'two']])
    // one replica, whichever page opens it
    expect(new Set([first.clientId, second.clientId, third.clientId]).size).toBe(1)
    await page.evaluate(async ({ IDB, name }) => ((await import(/* @vite-ignore */ IDB)) as typeof import('../src/sync/idb')).destroy(name), { IDB, name })
  })

  test('is gone when it is destroyed, and a store still open on it takes no more steps', async ({ page }) => {
    await blank(page)
    const outcome = await page.evaluate(async ({ IDB, name }) => {
      const { idbStore, destroy } = (await import(/* @vite-ignore */ IDB)) as typeof import('../src/sync/idb')
      const open = idbStore(name)
      const before = await open.load()
      await open.commit({ rows: [{ collection: 'nodes', id: 'a', data: {}, updatedAt: 1, deleted: false, seq: 0 }], cursor: 5 })
      // the open store does not hold the deletion up
      await destroy(name)
      let refused = false
      try { await open.commit({ cursor: 6 }) } catch { refused = true }
      const again = idbStore(name)
      const after = await again.load()
      await again.close()
      await destroy(name)
      // destroying what is not there is nothing
      await destroy(name)
      return { refused, sameReplica: after.clientId === before.clientId, cursor: after.cursor, rows: after.rows.length }
    }, { IDB, name: fresh('destroyed') })
    expect(outcome).toEqual({ refused: true, sameReplica: false, cursor: 0, rows: 0 })
  })

  test('refuses a step for a replica that was never loaded', async ({ page }) => {
    await blank(page)
    const outcome = await page.evaluate(async ({ IDB, name }) => {
      const { idbStore, destroy } = (await import(/* @vite-ignore */ IDB)) as typeof import('../src/sync/idb')
      const store = idbStore(name)
      let refused = false
      try { await store.commit({ rows: [{ collection: 'nodes', id: 'a', data: {}, updatedAt: 1, deleted: false, seq: 0 }], cursor: 5 }) } catch { refused = true }
      // and nothing of it was kept
      const image = await store.load()
      await store.close()
      await destroy(name)
      return { refused, rows: image.rows.length, cursor: image.cursor }
    }, { IDB, name: fresh('unloaded') })
    expect(outcome).toEqual({ refused: true, rows: 0, cursor: 0 })
  })
})
