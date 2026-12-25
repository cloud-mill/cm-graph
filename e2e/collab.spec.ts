/**
 * Several people on one blueprint, in real browsers: each a browser context of its own (its own storage, its own
 * connections), all on the app under test and the real sync server the run starts beside it (playwright.config.ts).
 *
 * What is driven is what a person does: the share dialog, the link, the mouse and the keyboard. What is checked is
 * what a person sees, and what ends up stored in each browser.
 */
import type { Browser, BrowserContext, Page } from '@playwright/test'
import { App, type SeedDoc, TRIO, expect, makeDoc, rested, test } from './fixtures'

const SYNC = process.env.E2E_SYNC_URL ?? ''
test.skip(!SYNC, 'the sync server has not been built (`cargo build` in server/), so this run has no live collaboration')

interface Person { app: App; page: Page; context: BrowserContext; problems: string[] }

/** Run in the page before the app starts: who this person is to the others, as if they had said so on an earlier visit, and the gesture guide put away. */
const asVisitor = ([key, me]: readonly [string, { name: string; color: string }]) => {
  localStorage.setItem(key + 'pref:coached', 'true')
  if (!localStorage.getItem(key + 'pref:me')) localStorage.setItem(key + 'pref:me', JSON.stringify(me))
}

/** Somebody else, with a browser of their own. */
async function another(browser: Browser, baseURL: string | undefined, name: string, color = '#3DB87F'): Promise<Person> {
  const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] })
  await context.addInitScript(asVisitor, ['stratum:', { name, color }] as const)
  const page = await context.newPage()
  const problems: string[] = []
  page.on('pageerror', (e) => problems.push('pageerror: ' + e.message))
  page.on('console', (m) => { if (m.type() === 'error') problems.push('console.error: ' + m.text()) })
  return { app: new App(page), page, context, problems }
}

/** Start a live session on the open blueprint from the share dialog. Gives the two links it shows. */
async function share(page: Page): Promise<{ edit: string; view: string }> {
  await page.getByRole('button', { name: 'Share' }).click()
  const dialog = page.getByRole('dialog', { name: 'Share blueprint' })
  await dialog.getByRole('button', { name: 'Start a live session' }).click()
  const edit = await dialog.getByRole('textbox', { name: 'Editing link' }).inputValue()
  await expect(dialog.getByRole('textbox', { name: 'Viewing link' })).toBeVisible()
  const view = await dialog.getByRole('textbox', { name: 'Viewing link' }).inputValue()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  return { edit, view }
}

/** Open a link somebody sent, and wait for the shared blueprint to have arrived. */
async function join(p: Person, link: string, nodes = 3) {
  await p.page.goto(link)
  await expect(p.page).toHaveURL(/#\/d\/[\w-]+$/)
  await p.app.ready()
  await expect(p.app.nodes()).toHaveCount(nodes)
}

const live = (page: Page) => page.locator('.topbar .live-state')
/** The blueprint as this browser has stored it, once it has caught up with what is on screen. */
const stored = async (app: App): Promise<SeedDoc> => app.settled()
const nodeIn = (doc: SeedDoc, id: string) => doc.nodes.find((n) => n.id === id)
/** Nothing of the kind that only says a request failed: for tests that cut the network on purpose. */
const real = (problems: string[]) => problems.filter((p) => !/Failed to load resource|net::ERR_|ERR_INTERNET_DISCONNECTED|Failed to fetch/.test(p))

test.beforeEach(async ({ page }) => {
  await page.addInitScript(asVisitor, ['stratum:', { name: 'Ann', color: '#4F7FF2' }] as const)
})

test.describe('sharing a blueprint live', () => {
  test('the share dialog starts a session and the link opens the same blueprint for somebody else', async ({ page, app, browser, baseURL }) => {
    await app.open(TRIO())
    await expect(live(page)).toHaveCount(0)
    const links = await share(page)
    expect(links.edit).toMatch(/#\/c\/[0-9a-f]{32}\.e[0-9a-f]{48}$/)
    expect(links.view).toMatch(/#\/c\/[0-9a-f]{32}\.v[0-9a-f]{48}$/)
    await expect(live(page)).toHaveText('Live')

    const bob = await another(browser, baseURL, 'Bob')
    await join(bob, links.edit)
    // a blueprint of this browser's own, not the first person's id, and no token left in the address
    expect(bob.app.docId()).not.toBe('e2edoc')
    expect(bob.page.url()).not.toContain('/c/')
    await expect(bob.page.getByLabel('Blueprint name')).toHaveValue('E2E blueprint')
    await expect(live(bob.page)).toHaveText('Live')
    const theirs = await stored(bob.app)
    expect(theirs.nodes.map((n) => [n.id, n.x, n.y, n.name]).sort()).toEqual([['a', 0, 0, 'web-1'], ['b', 6, 0, 'orders-db'], ['c', 0, 6, 'assets']])

    // each sees the other's face on the bar
    await expect(page.locator('.live-peer')).toHaveText('BO')
    await expect(bob.page.locator('.live-peer')).toHaveText('AN')
    await expect(page.locator('.live-peers')).toHaveAccessibleName('1 other person here')
    expect(bob.problems).toEqual([])
    await bob.context.close()
    // and that they have gone
    await expect(page.locator('.live-peer')).toHaveCount(0)
  })

  test('somebody who opens the link sees the whole blueprint, not the empty canvas the editor first framed', async ({ page, app, browser, baseURL }) => {
    // far enough apart that both ends are only on screen together once the view has been fitted to them
    await app.open(makeDoc([
      { id: 'a', type: 'ec2', x: 0, y: 0 }, { id: 'b', type: 'rds', x: 6, y: 0 }, { id: 'c', type: 's3', x: 0, y: 6 },
      { id: 'far', type: 'ec2', x: 70, y: 50, name: 'far-away' },
    ]))
    const links = await share(page)
    const bob = await another(browser, baseURL, 'Bob')
    await join(bob, links.edit, 4)
    await rested(bob.page)
    const canvas = (await bob.page.locator('.canvas-wrap').boundingBox())!
    for (const id of ['a', 'far']) {
      const box = (await bob.app.node(id).boundingBox())!
      expect(box.x, id).toBeGreaterThan(canvas.x)
      expect(box.y, id).toBeGreaterThan(canvas.y)
      expect(box.x + box.width, id).toBeLessThan(canvas.x + canvas.width)
      expect(box.y + box.height, id).toBeLessThan(canvas.y + canvas.height)
    }
    // the same window and the same panels as the one who shared it, whose editor fitted it on opening: so the same view
    const theirs = await bob.app.corners(['a', 'far']), mine = await app.corners(['a', 'far'])
    for (const i of [0, 1]) {
      expect(Math.abs(theirs[i].x - mine[i].x)).toBeLessThan(1)
      expect(Math.abs(theirs[i].y - mine[i].y)).toBeLessThan(1)
    }
    // and it is theirs from then on: what arrives later does not move it
    await bob.page.mouse.move(700, 450)
    await bob.app.notches(-2)
    await rested(bob.page)
    const before = await bob.app.corner('a')
    await app.drag(await app.world(7, 1), await app.world(9, 3))
    await expect.poll(async () => nodeIn((await bob.app.saved())!, 'b')?.x).not.toBe(6)
    await rested(bob.page)
    const after = await bob.app.corner('a')
    expect(Math.hypot(after.x - before.x, after.y - before.y)).toBeLessThan(0.5)
    expect(bob.problems).toEqual([])
    await bob.context.close()
  })

  test('what one person does, the other sees as it is done', async ({ page, app, browser, baseURL }) => {
    await app.open(TRIO())
    const links = await share(page)
    const bob = await another(browser, baseURL, 'Bob')
    await join(bob, links.edit)
    // measured while the three components are where they were seeded: `world` is only right until one of them moves
    const mineA = await app.world(1, 1), theirC = await bob.app.world(1, 7)

    // a drag
    await app.drag(await app.world(7, 1), await app.world(10, 4))
    const mine = nodeIn(await stored(app), 'b')!
    expect(mine.x).not.toBe(6)
    await expect.poll(async () => nodeIn((await bob.app.saved())!, 'b')).toMatchObject({ x: mine.x, y: mine.y })

    // the name of the blueprint, typed by the other person
    await bob.page.getByLabel('Blueprint name').fill('Named by Bob')
    await expect(page.getByLabel('Blueprint name')).toHaveValue('Named by Bob')

    // a deletion, and something new
    await bob.app.click(theirC)
    await bob.page.keyboard.press('Delete')
    await expect(bob.app.nodes()).toHaveCount(2)
    await expect(app.nodes()).toHaveCount(2)
    await expect(app.node('c')).toHaveCount(0)
    await app.click(mineA)
    await app.mod('d')
    await expect(app.nodes()).toHaveCount(3)
    await expect(bob.app.nodes()).toHaveCount(3)

    // both browsers hold the same blueprint in the end
    await expect.poll(async () => ((await bob.app.saved())!.nodes.map((n) => [n.id, n.x, n.y]).sort())).toEqual((await stored(app)).nodes.map((n) => [n.id, n.x, n.y]).sort())
    expect(bob.problems).toEqual([])
    await bob.context.close()
  })

  test('undo takes back what this person did and leaves the other person\'s work alone', async ({ page, app, browser, baseURL }) => {
    await app.open(TRIO())
    const links = await share(page)
    const bob = await another(browser, baseURL, 'Bob')
    await join(bob, links.edit)
    const theirC = await bob.app.world(1, 7)

    await app.drag(await app.world(7, 1), await app.world(10, 4))
    await expect.poll(async () => nodeIn((await bob.app.saved())!, 'b')?.x).not.toBe(6)
    // meanwhile the other person deletes something else
    await bob.app.click(theirC)
    await bob.page.keyboard.press('Delete')
    await expect(app.nodes()).toHaveCount(2)

    await app.mod('z')
    // the drag is undone for both, and what was deleted stays deleted for both
    await expect.poll(async () => nodeIn(await stored(app), 'b')).toMatchObject({ x: 6, y: 0 })
    await expect.poll(async () => nodeIn((await bob.app.saved())!, 'b')).toMatchObject({ x: 6, y: 0 })
    await expect(app.nodes()).toHaveCount(2)
    await expect(bob.app.nodes()).toHaveCount(2)
    expect(bob.problems).toEqual([])
    await bob.context.close()
  })

  test('each sees where the other is pointing and what they have selected', async ({ page, app, browser, baseURL }) => {
    await app.open(TRIO())
    const links = await share(page)
    const bob = await another(browser, baseURL, 'Bob', '#E5574F')
    await join(bob, links.edit)

    const there = await bob.app.world(3, 3)
    await bob.page.mouse.move(there.x - 30, there.y - 30)
    await bob.page.mouse.move(there.x, there.y, { steps: 4 })
    const pointer = page.locator('.canvas-layer.peers .peer-cursor')
    await expect(pointer).toHaveCount(1)
    await expect(pointer.locator('text')).toHaveText('Bob')
    await expect(pointer.locator('path')).toHaveAttribute('fill', '#E5574F')
    // drawn at the same place on the ground in this browser, whatever its own view of it
    const here = await app.world(3, 3)
    await expect.poll(async () => { const box = (await pointer.locator('path').boundingBox())!; return Math.hypot(box.x - here.x, box.y - here.y) }).toBeLessThan(6)

    await bob.app.pick('b')
    await expect(page.locator('.canvas-layer.peers .peer-sel')).toHaveCount(1)
    await expect(page.locator('.canvas-layer.peers .peer-sel')).toHaveAttribute('stroke', '#E5574F')
    // nothing in that layer takes a click from what lies under it
    await app.pick('b')
    await expect(app.selBar()).toBeVisible()

    // the pointer leaves the canvas, and is no longer shown
    await bob.page.mouse.move(700, 5)
    await expect(pointer).toHaveCount(0)
    expect(bob.problems).toEqual([])
    await bob.context.close()
  })

  test('a name set in the share dialog is the name the others see', async ({ page, app, browser, baseURL }) => {
    await app.open(TRIO())
    const links = await share(page)
    const bob = await another(browser, baseURL, 'Bob')
    await join(bob, links.edit)
    await expect(bob.page.locator('.live-peer')).toHaveAttribute('title', 'Ann')
    await page.getByRole('button', { name: 'Share' }).click()
    const dialog = page.getByRole('dialog', { name: 'Share blueprint' })
    await expect(dialog.getByText('Bob is here now.')).toBeVisible()
    await dialog.getByLabel('Your name, as the others see it').fill('Annabel Lee')
    await expect(bob.page.locator('.live-peer')).toHaveAttribute('title', 'Annabel Lee')
    await expect(bob.page.locator('.live-peer')).toHaveText('AL')
    await bob.context.close()
  })
})

test.describe('a link that may only look', () => {
  test('shows every change and allows none', async ({ page, app, browser, baseURL }) => {
    await app.open(TRIO())
    const links = await share(page)
    const eve = await another(browser, baseURL, 'Eve')
    await join(eve, links.view)
    await expect(live(eve.page)).toHaveText('Viewing live')
    await expect(page.locator('.live-peer')).toHaveAttribute('title', 'Eve (viewing)')

    // an edit by the viewer does nothing, and says why
    await eve.app.drag(await eve.app.world(7, 1), await eve.app.world(10, 4))
    await expect(eve.app.toast('View only')).toBeVisible()
    await eve.app.click(await eve.app.world(1, 1))
    await eve.page.keyboard.press('Delete')
    await expect(eve.app.nodes()).toHaveCount(3)
    await expect(app.nodes()).toHaveCount(3)

    // while what the editor does arrives
    await app.pick('c')
    await page.keyboard.press('Delete')
    await expect(eve.app.nodes()).toHaveCount(2)
    expect(nodeIn(await stored(app), 'b')).toMatchObject({ x: 6, y: 0 })

    // the viewer's share dialog shows the one link they have, and no way to a better one
    await eve.page.getByRole('button', { name: 'Share' }).click()
    const dialog = eve.page.getByRole('dialog', { name: 'Share blueprint' })
    await expect(dialog.getByRole('textbox', { name: 'Viewing link' })).toHaveValue(links.view)
    await expect(dialog.getByRole('textbox', { name: 'Editing link' })).toHaveCount(0)
    expect(eve.problems).toEqual([])
    await eve.context.close()
  })
})

test.describe('when the connection comes and goes', () => {
  test('both keep working while one is offline, and agree when it is back', async ({ page, app, browser, baseURL, problems }) => {
    await app.open(TRIO())
    const links = await share(page)
    const bob = await another(browser, baseURL, 'Bob')
    await join(bob, links.edit)

    await bob.context.setOffline(true)
    // offline, the other person renames the blueprint and deletes a component
    await bob.page.getByLabel('Blueprint name').fill('Renamed offline')
    await bob.app.click(await bob.app.world(1, 7))
    await bob.page.keyboard.press('Delete')
    await expect(live(bob.page)).toHaveText(/Offline, \d+ to send/)
    // meanwhile this person moves another one
    await app.drag(await app.world(7, 1), await app.world(10, 4))
    const moved = nodeIn(await stored(app), 'b')!
    await expect(app.nodes()).toHaveCount(3)

    await bob.context.setOffline(false)
    await expect(live(bob.page)).toHaveText('Live', { timeout: 20_000 })
    await expect(app.nodes()).toHaveCount(2)
    await expect(page.getByLabel('Blueprint name')).toHaveValue('Renamed offline')
    await expect.poll(async () => nodeIn((await bob.app.saved())!, 'b')).toMatchObject({ x: moved.x, y: moved.y })
    expect(real(bob.problems)).toEqual([])
    problems.length = 0
    await bob.context.close()
  })

  test('changes made while the sync server is away survive a reload, and are sent when it is back', async ({ page, app, browser, baseURL }) => {
    await app.open(TRIO())
    const links = await share(page)
    const bob = await another(browser, baseURL, 'Bob')
    await join(bob, links.edit)

    // the app itself stays reachable: only the sync server is gone
    await bob.context.route(SYNC + '/**', (route) => route.abort())
    await bob.page.reload()
    await bob.app.ready()
    // opened from what this browser kept, with nobody to ask
    await expect(bob.app.nodes()).toHaveCount(3)
    await bob.app.click(await bob.app.world(1, 7))
    await bob.page.keyboard.press('Delete')
    await expect(bob.app.nodes()).toHaveCount(2)
    await expect(live(bob.page)).toHaveText(/Offline, \d+ to send/, { timeout: 15_000 })
    await bob.app.settled()

    // closed and opened again, still with no sync server: the change is still there, and still waiting
    await bob.page.reload()
    await bob.app.ready()
    await expect(bob.app.nodes()).toHaveCount(2)
    await expect(live(bob.page)).toHaveText(/Offline, \d+ to send/, { timeout: 15_000 })
    await expect(app.nodes()).toHaveCount(3)

    await bob.context.unroute(SYNC + '/**')
    await bob.page.reload()
    await bob.app.ready()
    await expect(live(bob.page)).toHaveText('Live', { timeout: 20_000 })
    await expect(app.nodes()).toHaveCount(2)
    expect(real(bob.problems)).toEqual([])
    await bob.context.close()
  })

  test('a second tab on the same blueprint works beside the first', async ({ page, app, context }) => {
    await app.open(TRIO())
    await share(page)
    const second = await context.newPage()
    const tab = new App(second)
    await second.goto('/#/d/e2edoc')
    await tab.ready()
    await expect(live(second)).toHaveText('Live')
    // each tab is somebody to the other
    await expect(page.locator('.live-peer')).toHaveCount(1)
    const mineA = await app.world(1, 1)

    await tab.click(await tab.world(1, 7))
    await second.keyboard.press('Delete')
    await expect(app.nodes()).toHaveCount(2)
    await page.bringToFront()
    await app.click(mineA)
    await page.keyboard.press('Delete')
    await expect(tab.nodes()).toHaveCount(1)
    await second.close()
  })
})

test.describe('the ends of a session', () => {
  test('stopping in one browser leaves the blueprint there and the session going for everyone else', async ({ page, app, browser, baseURL }) => {
    await app.open(TRIO())
    const links = await share(page)
    const bob = await another(browser, baseURL, 'Bob')
    await join(bob, links.edit)
    const cy = await another(browser, baseURL, 'Cy')
    await join(cy, links.edit)
    await expect(page.locator('.live-peer')).toHaveCount(2)
    const mineA = await app.world(1, 1)

    await bob.page.getByRole('button', { name: 'Share' }).click()
    const dialog = bob.page.getByRole('dialog', { name: 'Share blueprint' })
    await dialog.getByRole('button', { name: 'Stop syncing here' }).click()
    await expect(dialog.getByRole('button', { name: 'Start a live session' })).toBeVisible()
    await bob.page.keyboard.press('Escape')
    await expect(live(bob.page)).toHaveCount(0)
    await expect(page.locator('.live-peer')).toHaveCount(1)

    // what the one who left does now is their own
    await bob.app.click(await bob.app.world(1, 7))
    await bob.page.keyboard.press('Delete')
    await expect(bob.app.nodes()).toHaveCount(2)
    // and the others carry on between themselves
    await app.click(mineA)
    await page.keyboard.press('Delete')
    await expect(cy.app.nodes()).toHaveCount(2)
    await expect(cy.app.node('c')).toHaveCount(1)
    await expect(bob.app.node('a')).toHaveCount(1)
    expect(bob.problems).toEqual([])
    expect(cy.problems).toEqual([])
    await bob.context.close()
    await cy.context.close()
  })

  test('a link that opens nothing says so and returns to the list', async ({ page, app, problems }) => {
    await page.goto('/#/c/' + 'ab'.repeat(16) + '.e' + 'cd'.repeat(24))
    await expect(app.toast('That link does not open a shared blueprint')).toBeVisible()
    await expect(page).toHaveURL(/#\/$/)
    // the browser itself reports the server's "no" to the console: that is the one thing expected there
    expect(problems.filter((p) => !p.includes('401'))).toEqual([])
    problems.length = 0
    await page.goto('/#/c/not-a-link')
    await expect(app.toast('That link is not a shared blueprint')).toBeVisible()
    await expect(page).toHaveURL(/#\/$/)
    // nothing was made in this browser for either of them
    await expect(page.locator('.card.doc')).toHaveCount(0)
  })

  test('the list marks a shared blueprint, and opening it again joins whoever is there', async ({ page, app, browser, baseURL }) => {
    await app.open(TRIO())
    const links = await share(page)
    const bob = await another(browser, baseURL, 'Bob')
    await join(bob, links.edit)
    await page.getByRole('button', { name: 'All blueprints' }).click()
    const card = page.locator('.card.doc').filter({ hasText: 'E2E blueprint' })
    await expect(card.locator('.card-live')).toHaveText('Live')
    await expect(bob.page.locator('.live-peer')).toHaveCount(0)
    // while this person is away, the other one changes something
    await bob.app.click(await bob.app.world(1, 7))
    await bob.page.keyboard.press('Delete')
    await bob.app.settled()
    await card.getByRole('button', { name: 'Open E2E blueprint' }).click()
    await app.ready()
    await expect(app.nodes()).toHaveCount(2)
    await expect(bob.page.locator('.live-peer')).toHaveCount(1)
    // the same link opened again in the browser that has already joined opens the same blueprint, not another copy
    const id = bob.app.docId()
    await bob.page.goto(links.edit)
    await expect(bob.page).toHaveURL(new RegExp(`#/d/${id}$`))
    await bob.context.close()
  })
})
