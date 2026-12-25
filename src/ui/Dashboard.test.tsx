// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CATALOG_LIST, docCost, money } from '../core/catalog'
import { getPref, listDocs, loadDoc, saveDoc } from '../core/storage'
import { useStore } from '../core/store'
import { TEMPLATES } from '../core/templates'
import { docOf, node, resetStore } from '../test/helpers'
import { Dashboard } from './Dashboard'
import { useLinks } from '../collab/links'

// what a browser kept of a room is thrown away by the session's module: here it only has to be asked
const forgotten = vi.hoisted(() => [] as string[])
vi.mock('../collab/session', () => ({ openSession: async () => ({ close: async () => {} }), forget: async (room: string) => { forgotten.push(room) } }))

// these render whole screens; leave headroom for a busy machine
vi.setConfig({ testTimeout: 20_000 })

const stored = (id: string, name: string, updatedAt = Date.now(), nodes = [node('a')]) => saveDoc({ ...docOf(nodes), id, name, updatedAt })
const openBtn = (name: string) => screen.getByRole('button', { name: `Open ${name}` })
/** The whole card of a saved blueprint: its picture, details and its own buttons. */
const card = (name: string) => openBtn(name).closest('.card') as HTMLElement
const opened = () => location.hash.match(/^#\/d\/([\w-]+)$/)?.[1]

beforeEach(() => {
  resetStore()
  // still pictures: the orbiting previews are exercised on their own below
  vi.spyOn(window, 'matchMedia').mockImplementation((q) => ({ matches: /reduce/.test(q), media: q, addEventListener() {}, removeEventListener() {} }) as any)
})
afterEach(() => { vi.useRealTimers() })

describe('Dashboard', () => {
  it('introduces the product with figures taken from the real sample', async () => {
    render(<Dashboard />)
    expect(document.title).toBe('CloudMill Graph · cloud architecture studio')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Infrastructure,drawn to scale.')
    const sample = TEMPLATES[0].make()
    expect(document.querySelector('.feat-total')).toHaveTextContent(money(docCost(sample).total))
    expect(screen.getByText(new RegExp(`${CATALOG_LIST.length} components across AWS`))).toBeInTheDocument()
    // the Terraform is worked out by code fetched after the page has been drawn, so it arrives a moment later
    await waitFor(() => expect(screen.getByLabelText('Terraform generated from the sample blueprint')).toHaveTextContent('resource "aws_db_instance"'), { timeout: 10_000 })
    expect(document.querySelectorAll('.feat')).toHaveLength(4)
    const hero = TEMPLATES[3].make()
    expect(document.querySelector('.hero-stage')).toHaveTextContent(`${hero.nodes.length} nodes · ${hero.edges.length} links`)
    expect(document.body.textContent).not.toMatch(/[–—]/)
  })
  it('starts a new, empty blueprint from either button', async () => {
    render(<Dashboard />)
    await userEvent.click(screen.getByRole('button', { name: 'New blueprint' }))
    const first = opened()!
    expect(loadDoc(first)).toMatchObject({ name: 'Untitled blueprint', nodes: [] })
    await userEvent.click(screen.getByRole('button', { name: 'Start a blueprint' }))
    expect(opened()).not.toBe(first)
    expect(listDocs()).toHaveLength(2)
  })
  it('starts from the empty state too', async () => {
    render(<Dashboard />)
    expect(screen.getByText(/^Stored in this browser\./)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /Nothing drafted yet/ }))
    expect(loadDoc(opened()!)!.nodes).toHaveLength(0)
  })
  it('opens the sample from the button, the picture or the keyboard', async () => {
    render(<Dashboard />)
    await userEvent.click(screen.getByRole('button', { name: 'Open the sample' }))
    const a = opened()!
    expect(loadDoc(a)!.name).toBe('Kubernetes microservices')
    await userEvent.click(screen.getByRole('button', { name: 'Open the sample blueprint' }))
    const b = opened()!
    expect(b).not.toBe(a)
    // it has the button role, so it answers to both keys a button does, and to no others
    fireEvent.keyDown(screen.getByRole('button', { name: 'Open the sample blueprint' }), { key: 'x' })
    expect(opened()).toBe(b)
    fireEvent.keyDown(screen.getByRole('button', { name: 'Open the sample blueprint' }), { key: ' ' })
    const c = opened()!
    expect(c).not.toBe(b)
    fireEvent.keyDown(screen.getByRole('button', { name: 'Open the sample blueprint' }), { key: 'Enter' })
    expect(opened()).not.toBe(c)
  })
  it('offers every template, each opening as an independent copy', async () => {
    render(<Dashboard />)
    for (const t of TEMPLATES) expect(screen.getByRole('button', { name: `Start from the ${t.name} template` })).toBeInTheDocument()
    const t = TEMPLATES[1]
    const el = screen.getByRole('button', { name: `Start from the ${t.name} template` })
    expect(el).toHaveTextContent(t.blurb)
    expect(el).toHaveTextContent(money(docCost(t.make()).total, true) + '/mo')
    await userEvent.click(el)
    const a = opened()!
    fireEvent.keyDown(el, { key: 'Enter' })
    const b = opened()!
    expect(a).not.toBe(b)
    expect(loadDoc(a)!.name).toBe(t.make().name)
    expect(loadDoc(a)!.nodes[0].id).not.toBe(loadDoc(b)!.nodes[0].id)
    fireEvent.keyDown(el, { key: 'x' })
    expect(opened()).toBe(b)
  })
  it('lists saved blueprints, most recent first, and opens one', async () => {
    stored('old', 'Older', Date.now() - 3 * 86400_000)
    stored('new', 'Newer', Date.now() - 5 * 60_000, [])
    stored('', '', Date.now() - 2 * 3600_000)
    render(<Dashboard />)
    const names = [...document.querySelectorAll('.card.doc h3')].map((h) => h.textContent)
    expect(names).toEqual(['Newer', 'Untitled', 'Older'])
    expect(screen.getByText('3 stored in this browser. Nothing leaves it unless you share a link.')).toBeInTheDocument()
    expect(card('Newer')).toHaveTextContent('Empty plane')
    expect(card('Newer')).toHaveTextContent('00 nodes')
    expect(card('Newer')).toHaveTextContent('5m ago')
    expect(card('Untitled')).toHaveTextContent('2h ago')
    expect(card('Older')).toHaveTextContent('3d ago')
    expect(card('Older')).toHaveTextContent('01 nodes')
    await userEvent.click(openBtn('Older'))
    expect(opened()).toBe('old')
    openBtn('Newer').focus()
    await userEvent.keyboard('{Enter}')
    expect(opened()).toBe('new')
  })
  it('words ages from "just now" to a date', () => {
    stored('a', 'Fresh', Date.now() - 5_000)
    stored('b', 'Ancient', new Date(2020, 2, 14).getTime())
    render(<Dashboard />)
    expect(card('Fresh')).toHaveTextContent('just now')
    expect(card('Ancient')).toHaveTextContent(new Date(2020, 2, 14).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))
  })
  it('skips an index entry whose blueprint is gone', () => {
    stored('a', 'Here')
    stored('b', 'Lost')
    localStorage.removeItem('stratum:doc:b')
    render(<Dashboard />)
    expect([...document.querySelectorAll('.card.doc h3')].map((h) => h.textContent)).toEqual(['Here'])
  })
  it('duplicates a blueprint without opening it', async () => {
    stored('a', 'Shop')
    render(<Dashboard />)
    await userEvent.click(within(card('Shop')).getByRole('button', { name: 'Duplicate' }))
    expect(location.hash).toBe('')
    expect(card('Shop (copy)')).toBeInTheDocument()
    expect(listDocs()).toHaveLength(2)
  })
  it('deletes only after a second, explicit click', async () => {
    stored('a', 'Shop')
    stored('b', 'Other')
    render(<Dashboard />)
    await userEvent.click(within(card('Shop')).getByRole('button', { name: 'Delete' }))
    expect(listDocs()).toHaveLength(2)
    const confirm = within(card('Shop')).getByRole('button', { name: 'Delete?' })
    expect(confirm).toHaveFocus()
    await userEvent.click(confirm)
    expect(screen.queryByRole('button', { name: 'Open Shop' })).toBeNull()
    expect(listDocs().map((d) => d.id)).toEqual(['b'])
    expect(loadDoc('a')).toBeNull()
    expect(location.hash).toBe('')
  })
  it('backs out of deleting when focus moves away', async () => {
    stored('a', 'Shop')
    render(<Dashboard />)
    await userEvent.click(within(card('Shop')).getByRole('button', { name: 'Delete' }))
    fireEvent.blur(within(card('Shop')).getByRole('button', { name: 'Delete?' }))
    expect(within(card('Shop')).queryByRole('button', { name: 'Delete?' })).toBeNull()
    expect(within(card('Shop')).getByRole('button', { name: 'Delete' })).toBeInTheDocument()
    expect(listDocs()).toHaveLength(1)
  })
  it('confirming a delete from the keyboard does not also open the blueprint', async () => {
    stored('a', 'Shop')
    render(<Dashboard />)
    await userEvent.click(within(card('Shop')).getByRole('button', { name: 'Delete' }))
    await userEvent.keyboard('{Enter}')
    expect(listDocs()).toHaveLength(0)
    expect(location.hash).toBe('')
    expect(screen.getByRole('button', { name: /Nothing drafted yet/ })).toBeInTheDocument()
  })
  it('filters once there are more than three blueprints', async () => {
    for (const [i, n] of ['Alpha shop', 'Beta API', 'Gamma lake'].entries()) stored('d' + i, n)
    const { unmount } = render(<Dashboard />)
    expect(screen.queryByLabelText('Filter blueprints')).toBeNull()
    unmount()
    stored('d3', 'Delta SHOP')
    render(<Dashboard />)
    const q = screen.getByLabelText('Filter blueprints')
    await userEvent.type(q, '  shop ')
    expect([...document.querySelectorAll('.card.doc h3')].map((h) => h.textContent).sort()).toEqual(['Alpha shop', 'Delta SHOP'])
    await userEvent.clear(q)
    await userEvent.type(q, 'zzz')
    expect(screen.getByText('No blueprints match “zzz”.')).toBeInTheDocument()
    expect(document.querySelectorAll('.card.doc')).toHaveLength(0)
  })
  it('switches theme and remembers it', async () => {
    render(<Dashboard />)
    const t = screen.getByRole('button', { name: 'Toggle theme' })
    expect(t).toHaveTextContent('Light theme')
    await userEvent.click(t)
    expect(useStore.getState().theme).toBe('light')
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(getPref('theme', 'dark')).toBe('light')
    expect(t).toHaveTextContent('Dark theme')
    await userEvent.click(t)
    expect(document.documentElement.dataset.theme).toBe('dark')
  })
  it('creates a blueprint from pasted Terraform', async () => {
    render(<Dashboard />)
    await userEvent.click(screen.getByRole('button', { name: 'Import Terraform' }))
    // the dialog's code is fetched the first time it is asked for
    const dlg = await screen.findByRole('dialog', { name: 'Import' }, { timeout: 10_000 })
    await userEvent.click(within(dlg).getByRole('button', { name: 'Load sample' }))
    await userEvent.click(within(dlg).getByRole('button', { name: 'Create blueprint' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    const doc = loadDoc(opened()!)!
    expect(doc.name).toBe('Imported from Terraform')
    expect(doc.nodes).toHaveLength(11)
  })
  it('offers the same import from the hero, which is where a phone finds it', async () => {
    render(<Dashboard />)
    const again = screen.getByRole('button', { name: 'Import from Terraform' })
    expect(again).toHaveClass('only-phone')
    await userEvent.click(again)
    expect(await screen.findByRole('dialog', { name: 'Import' }, { timeout: 10_000 })).toBeInTheDocument()
  })
  it('closes the import dialog without creating anything', async () => {
    render(<Dashboard />)
    await userEvent.click(screen.getByRole('button', { name: 'Import Terraform' }))
    await screen.findByRole('dialog', { name: 'Import' }, { timeout: 10_000 })
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(listDocs()).toHaveLength(0)
  })
  it('has the import dialog ready by the time the button is pressed, once the pointer has come to it', async () => {
    render(<Dashboard />)
    const button = screen.getByRole('button', { name: 'Import Terraform' })
    fireEvent.pointerEnter(button)
    // its code arrives (here, from the test runner): nothing is shown for that
    await act(async () => { await import('./editing') })
    expect(screen.queryByRole('dialog')).toBeNull()
    // pressed now, the dialog is there in the same breath: no wait, and nothing to wait for
    fireEvent.click(button)
    expect(screen.getByRole('dialog', { name: 'Import' })).toBeInTheDocument()
    expect(button).not.toHaveAttribute('aria-busy')
  })
  it('says so and stays put when the import dialog cannot be fetched, and fetches it the next time it is asked for', async () => {
    // a copy of the page that has fetched nothing yet, on a connection that drops the editor's code
    vi.resetModules()
    vi.doMock('./editing', () => { throw new Error('the editor could not be fetched') })
    try {
      const fresh = await import('./Dashboard'), store = (await import('../core/store')).useStore
      render(<fresh.Dashboard />)
      const button = screen.getByRole('button', { name: 'Import Terraform' })
      await userEvent.click(button)
      await waitFor(() => expect(store.getState().toasts.map((t) => t.text)).toEqual(['The importer could not be loaded. Check your connection and try again.']))
      // no dialog, no broken page: the list of blueprints is as it was, and the button can be pressed again
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Infrastructure,drawn to scale.')
      expect(button).not.toHaveAttribute('aria-busy')
      // the sample of generated Terraform, which comes with the same code, is simply left empty
      expect(screen.getByLabelText('Terraform generated from the sample blueprint')).not.toHaveTextContent('resource')
      // the connection is back
      vi.doUnmock('./editing')
      await userEvent.click(button)
      expect(await screen.findByRole('dialog', { name: 'Import' }, { timeout: 10_000 })).toBeInTheDocument()
    } finally {
      vi.doUnmock('./editing')
      vi.resetModules()
    }
  })
  it('scrolls to a section from the navigation', async () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    render(<Dashboard />)
    await userEvent.click(screen.getByRole('link', { name: 'Templates' }))
    await userEvent.click(screen.getByRole('link', { name: 'Blueprints' }))
    expect(scroll.mock.contexts.map((e) => (e as Element).id)).toEqual(['templates', 'blueprints'])
    expect(location.hash).toBe('')
  })
})

describe('what is further down the page waits until the page is near it', () => {
  // the browser says when something comes into view: here the test does
  type Watch = { tell: (visible: boolean) => void; el: Element | null; margin?: string; gone: boolean }
  let watches: Watch[] = []
  beforeEach(() => {
    watches = []
    vi.stubGlobal('IntersectionObserver', class {
      w: Watch
      constructor(cb: (entries: { isIntersecting: boolean }[]) => void, o?: { rootMargin?: string }) { this.w = { tell: (v) => act(() => cb([{ isIntersecting: v }])), el: null, margin: o?.rootMargin, gone: false }; watches.push(this.w) }
      observe(el: Element) { this.w.el = el }
      unobserve() {}
      disconnect() { this.w.gone = true }
    })
  })
  afterEach(() => { vi.unstubAllGlobals() })
  const watching = (el: Element | null) => watches.filter((w) => !w.gone && w.el === el)

  it('a saved blueprint has its picture drawn when its card comes within reach, and not before', () => {
    stored('d1', 'Alpha')
    render(<Dashboard />)
    const art = () => card('Alpha').querySelector('.card-art')!
    expect(art().querySelector('svg')).toBeNull()
    const [watch] = watching(card('Alpha'))
    // asked for well before the card is on the screen, so the picture is there by the time it is
    expect(watch.margin).toBe('600px')
    watch.tell(false)
    expect(art().querySelector('svg')).toBeNull()
    watch.tell(true)
    expect(art().querySelector('[data-kind="node"]')).not.toBeNull()
    // once drawn it stays drawn, and nothing is left watching
    expect(watching(card('Alpha'))).toHaveLength(0)
  })

  it('the Terraform sample is worked out when its panel comes near, and not before', async () => {
    render(<Dashboard />)
    const panel = screen.getByLabelText('Terraform generated from the sample blueprint')
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    expect(panel).not.toHaveTextContent('resource')
    const feat = panel.closest('.feat')!
    const mine = watches.filter((w) => !w.gone && w.el && (w.el === feat || w.el.contains(panel) || panel.contains(w.el)))
    expect(mine.length).toBeGreaterThan(0)
    for (const w of mine) w.tell(true)
    await waitFor(() => expect(panel).toHaveTextContent('resource "aws_db_instance"'), { timeout: 10_000 })
  })

  it('the hero turns only while some of it can be seen', () => {
    vi.mocked(window.matchMedia).mockImplementation((q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }) as any)
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance', 'setTimeout', 'clearTimeout', 'Date'] })
    render(<Dashboard />)
    const az = document.querySelector('.readout.tr span')!
    const stage = document.querySelector('.hero-stage')!
    const [watch] = watches.filter((w) => !w.gone && w.el && stage.contains(w.el) && w.margin === undefined)
    // not told it is in view yet: it stands still
    act(() => { vi.advanceTimersByTime(2000) })
    expect(az.textContent).toBe('045°')
    watch.tell(true)
    act(() => { vi.advanceTimersByTime(3000) })
    const turned = az.textContent
    expect(turned).not.toBe('045°')
    // scrolled out of view: it stops where it was, and picks up from there when it is back
    watch.tell(false)
    act(() => { vi.advanceTimersByTime(3000) })
    expect(az.textContent).toBe(turned)
    watch.tell(true)
    act(() => { vi.advanceTimersByTime(3000) })
    expect(az.textContent).not.toBe(turned)
  })
})

describe('live previews', () => {
  const frames = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
  beforeEach(() => {
    vi.mocked(window.matchMedia).mockImplementation((q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }) as any)
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance', 'setTimeout', 'clearTimeout', 'Date'] })
  })
  it('the hero drifts through a slow orbit and reports its heading', () => {
    render(<Dashboard />)
    const az = document.querySelector('.readout.tr span')!
    const art = () => document.querySelector('.hero-stage svg g')!.innerHTML
    const first = art()
    expect(az.textContent).toBe('045°')
    frames(4000)
    expect(az.textContent).not.toBe('045°')
    expect(az.textContent).toMatch(/^0\d\d°$/)
    expect(art()).not.toBe(first)
  })
  it('a card leans while hovered and settles back afterwards', () => {
    render(<Dashboard />)
    const el = screen.getByRole('button', { name: `Start from the ${TEMPLATES[0].name} template` })
    const art = () => el.querySelector('svg g')!.innerHTML
    const rest = art()
    frames(500)
    expect(art()).toBe(rest) // nothing moves until hovered
    fireEvent.pointerEnter(el)
    frames(1500)
    const leaning = art()
    expect(leaning).not.toBe(rest)
    fireEvent.pointerLeave(el)
    frames(4000)
    expect(art()).not.toBe(leaning)
  })
  it('stops animating when the page is left', () => {
    const cancel = vi.spyOn(globalThis, 'cancelAnimationFrame')
    const { unmount } = render(<Dashboard />)
    frames(100)
    unmount()
    expect(cancel).toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('shared blueprints in the list', () => {
  const ROOM = 'ab'.repeat(16)
  const link = { room: ROOM, token: `${ROOM}.e${'cd'.repeat(24)}`, role: 'edit' as const, seeded: true }
  beforeEach(() => { useLinks.setState({ links: {} }); forgotten.length = 0 })

  it('marks the ones that are shared', () => {
    stored('d1', 'Shop')
    stored('d2', 'Blog')
    useLinks.setState({ links: { d1: link } })
    render(<Dashboard />)
    expect(within(card('Shop')).getByText('Live')).toHaveClass('card-live')
    expect(within(card('Blog')).queryByText('Live')).toBeNull()
    // and stops marking one the moment it is no longer shared
    act(() => useLinks.getState().setLink('d1', null))
    expect(within(card('Shop')).queryByText('Live')).toBeNull()
  })

  it('forgets the way in, and what was kept of the room, when a shared one is deleted', async () => {
    stored('d1', 'Shop')
    useLinks.getState().setLink('d1', link)
    render(<Dashboard />)
    await userEvent.click(within(card('Shop')).getByRole('button', { name: 'Delete' }))
    await userEvent.click(within(card('Shop')).getByRole('button', { name: 'Delete?' }))
    expect(loadDoc('d1')).toBeNull()
    expect(useLinks.getState().links).toEqual({})
    expect(localStorage.getItem('stratum:links')).toBe('{}')
    await waitFor(() => expect(forgotten).toEqual([ROOM]))
  })
})
