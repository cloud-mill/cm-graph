// @vitest-environment jsdom
import { act, configure, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App, { screenFor } from './App'
import { encodeShare, listDocs, loadDoc, saveDoc } from './core/storage'
import { useStore } from './core/store'
import { docOf, node, resetStore } from './test/helpers'

// these render whole screens; leave headroom for a busy machine
vi.setConfig({ testTimeout: 20_000 })
// a screen's code is fetched the first time it is shown, which here means the test runner compiling it: give that time
configure({ asyncUtilTimeout: 10_000 })

const S = () => useStore.getState()
const goto = (hash: string) => act(() => { location.hash = hash; window.dispatchEvent(new HashChangeEvent('hashchange')) })

beforeEach(() => {
  resetStore()
  vi.spyOn(window, 'matchMedia').mockImplementation((q) => ({ matches: /reduce/.test(q), media: q, addEventListener() {}, removeEventListener() {} }) as any)
})

describe('App', () => {
  // each screen's code is fetched when it is first shown, so what a screen holds is waited for, not read at once
  it('shows the list of blueprints by default and applies the theme', async () => {
    resetStore({ theme: 'light' })
    render(<App />)
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent('Infrastructure')
    expect(document.documentElement.dataset.theme).toBe('light')
    act(() => S().setTheme('dark'))
    expect(document.documentElement.dataset.theme).toBe('dark')
  })
  it('follows the address between the list and a blueprint', async () => {
    saveDoc(docOf([node('a')], [], { name: 'Shop' }))
    render(<App />)
    goto('#/d/doc1')
    expect(await screen.findByLabelText('Blueprint name')).toHaveValue('Shop')
    goto('#/')
    expect(await screen.findByRole('heading', { level: 1 })).toBeInTheDocument()
    expect(document.querySelector('.editor')).toBeNull()
  })
  it('opens straight into a blueprint when loaded on its address', async () => {
    saveDoc(docOf([node('a')], [], { name: 'Shop' }))
    location.hash = '#/d/doc1'
    render(<App />)
    expect(await screen.findByLabelText('Blueprint name')).toHaveValue('Shop')
  })
  it('falls back to the list for an address it does not know', async () => {
    location.hash = '#/nonsense'
    render(<App />)
    expect(await screen.findByRole('heading', { level: 1 })).toBeInTheDocument()
  })
  it('opens a shared link as a new local copy', async () => {
    const shared = docOf([node('a', 'ec2', 0, 0, { name: 'web' }), node('b', 'rds', 8, 0)], [], { name: 'Shared design' })
    location.hash = '#/s/' + (await encodeShare(shared))
    render(<App />)
    expect(document.querySelector('.boot')).not.toBeNull() // a quiet holding screen while decoding
    await waitFor(() => expect(location.hash).toMatch(/^#\/d\//))
    const id = location.hash.slice(4)
    expect(id).not.toBe('doc1')
    expect(loadDoc(id)).toMatchObject({ name: 'Shared design' })
    expect(loadDoc(id)!.nodes.map((n) => n.name)).toEqual(['web', undefined])
    expect(S().toasts.at(-1)!.text).toBe('Opened a copy of the shared blueprint')
    goto(location.hash)
    expect(await screen.findByLabelText('Blueprint name')).toHaveValue('Shared design')
    expect(screen.getByText('Opened a copy of the shared blueprint')).toHaveClass('toast', 'ok')
  })
  it('says so when a shared link is damaged, and returns to the list', async () => {
    location.hash = '#/s/this-is-not-a-blueprint'
    render(<App />)
    await waitFor(() => expect(S().toasts).toHaveLength(1))
    expect(S().toasts[0]).toMatchObject({ text: 'That share link is damaged or incomplete', kind: 'warn' })
    expect(location.hash).toBe('#/')
    expect(listDocs()).toHaveLength(0)
    expect(screen.getByText('That share link is damaged or incomplete')).toHaveClass('warn')
  })
  it('ignores a share link that finishes decoding after the page has moved on', async () => {
    location.hash = '#/s/' + (await encodeShare(docOf([node('a')])))
    const { unmount } = render(<App />)
    unmount()
    await new Promise((r) => setTimeout(r, 50))
    expect(listDocs()).toHaveLength(0)
    expect(S().toasts).toHaveLength(0)
  })
  it('shows a way out instead of a blank page when a screen fails to draw', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    // the blueprint in memory is in a shape the editor cannot draw
    useStore.setState({ doc: { ...docOf(), id: 'bad', nodes: 'oops' as any } })
    location.hash = '#/d/bad'
    render(<App />)
    expect(await screen.findByText('Something broke while drawing this screen.')).toBeInTheDocument()
    expect(screen.getByText(/Your blueprints are saved in this browser/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Back to all blueprints' })).toBeInTheDocument()
    expect(document.querySelector('.crash code')!.textContent).not.toBe('')
    expect(quiet).toHaveBeenCalled()
    // leaving for another screen clears the failure
    goto('#/')
    expect(await screen.findByRole('heading', { level: 1 })).toBeInTheDocument()
  })
  it('a screen whose code cannot be fetched shows the way out, and is fetched again the next time it is asked for', async () => {
    // a copy of the app that has fetched nothing yet, on a connection that drops the editor's code
    vi.resetModules()
    vi.doMock('./ui/editing', () => { throw new Error('the editor could not be fetched') })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const fresh = await import('./App')
      // (the test runner reports a module that failed to load in its own words)
      await expect(fresh.loadScreen('Editor')).rejects.toThrow(/error when mocking a module/)
      // nothing of the failure is kept: the list of blueprints is unaffected
      await expect(fresh.loadScreen('Dashboard')).resolves.toBeUndefined()
      // drawn on a blueprint's address, it says so and offers the way back, with no blank page
      saveDoc(docOf([node('a')], [], { name: 'Shop' }))
      location.hash = '#/d/doc1'
      const { unmount } = render(<fresh.default />)
      expect(await screen.findByText('Something broke while drawing this screen.')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Back to all blueprints' })).toBeInTheDocument()
      unmount()
      // the connection is back: asking again fetches it, and the blueprint opens
      vi.doUnmock('./ui/editing')
      await expect(fresh.loadScreen('Editor')).resolves.toBeUndefined()
      render(<fresh.default />)
      expect(await screen.findByLabelText('Blueprint name')).toHaveValue('Shop')
    } finally {
      vi.doUnmock('./ui/editing')
      vi.resetModules()
      errors.mockRestore()
      location.hash = ''
    }
  })
  it('shows toasts and lets them expire', () => {
    vi.useFakeTimers()
    try {
      render(<App />)
      act(() => { S().toast('Saved it'); S().toast('Careful', 'warn') })
      expect(screen.getByText('Saved it')).toHaveClass('ok')
      expect(screen.getByText('Careful')).toHaveClass('warn')
      expect(document.querySelector('.toasts')).toHaveAttribute('aria-live', 'polite')
      act(() => { vi.advanceTimersByTime(3300) })
      expect(document.querySelectorAll('.toast')).toHaveLength(0)
    } finally { vi.useRealTimers() }
  })
})

describe('a live link', () => {
  const ROOM = 'ab'.repeat(16)
  const EDIT = `${ROOM}.e${'cd'.repeat(24)}`
  /** The sync server, as far as opening a link goes. */
  const server = (status: number, body?: unknown) => {
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => new Response(body === undefined ? null : JSON.stringify(body), { status }))
    vi.stubGlobal('fetch', fetch)
    return fetch
  }
  beforeEach(async () => {
    vi.stubEnv('VITE_SYNC_URL', 'https://sync.test')
    const { useLinks } = await import('./collab/links')
    useLinks.setState({ links: {} })
  })
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); location.hash = '' })

  it('needs the editor, as a blueprint does', () => {
    expect(screenFor('#/c/' + EDIT)).toBe('Editor')
    expect(screenFor('#/d/doc1')).toBe('Editor')
    expect(screenFor('#/')).toBe('Dashboard')
  })

  it('joins the room and opens the blueprint, leaving no token in the address', async () => {
    const fetch = server(200, { room: ROOM, role: 'edit' })
    location.hash = '#/c/' + EDIT
    render(<App />)
    expect(document.querySelector('.boot')).not.toBeNull()
    await waitFor(() => expect(location.hash).toMatch(/^#\/d\//))
    expect(fetch).toHaveBeenCalledWith('https://sync.test/v1/room', expect.objectContaining({ headers: { Authorization: `Bearer ${EDIT}` } }))
    const id = location.hash.slice(4)
    expect(loadDoc(id)).toMatchObject({ name: 'Shared blueprint', nodes: [] })
    const { useLinks } = await import('./collab/links')
    expect(useLinks.getState().links[id]).toEqual({ room: ROOM, token: EDIT, role: 'edit', seeded: true })
    expect(location.href).not.toContain(EDIT)
  })

  it('says why not when the link opens nothing, and returns to the list', async () => {
    server(401)
    location.hash = '#/c/' + EDIT
    render(<App />)
    await waitFor(() => expect(S().toasts).toHaveLength(1))
    expect(S().toasts[0]).toMatchObject({ text: 'That link does not open a shared blueprint. It may have been cut short.', kind: 'warn' })
    expect(location.hash).toBe('#/')
    expect(listDocs()).toHaveLength(0)
  })

  it('says so in a build that has no sync server', async () => {
    vi.stubEnv('VITE_SYNC_URL', '')
    location.hash = '#/c/' + EDIT
    render(<App />)
    await waitFor(() => expect(S().toasts).toHaveLength(1))
    expect(S().toasts[0].text).toMatch(/no sync server/)
    expect(location.hash).toBe('#/')
  })

  it('says something plain when it fails for a reason that has no words of its own', async () => {
    server(200, { room: ROOM, role: 'edit' })
    const { useLinks } = await import('./collab/links')
    vi.spyOn(useLinks.getState(), 'setLink').mockImplementation(() => { throw new Error('odd') })
    location.hash = '#/c/' + EDIT
    render(<App />)
    await waitFor(() => expect(S().toasts).toHaveLength(1))
    expect(S().toasts[0]).toMatchObject({ text: 'That live link could not be opened', kind: 'warn' })
    expect(location.hash).toBe('#/')
  })

  it('ignores a link that is answered after the page has moved on', async () => {
    let answer!: (r: Response) => void
    vi.stubGlobal('fetch', vi.fn<() => Promise<Response>>(() => new Promise((done) => { answer = done })))
    location.hash = '#/c/' + EDIT
    const first = render(<App />)
    await waitFor(() => expect(answer).toBeTypeOf('function'))
    first.unmount()
    answer(new Response(null, { status: 401 }))
    await new Promise((r) => setTimeout(r, 50))
    expect(S().toasts).toHaveLength(0)
    expect(location.hash).toBe('#/c/' + EDIT)
    // and one that then succeeds does not move a page that has gone elsewhere
    vi.stubGlobal('fetch', vi.fn<() => Promise<Response>>(() => new Promise((done) => { answer = done })))
    const second = render(<App />)
    await waitFor(() => expect(answer).toBeTypeOf('function'))
    second.unmount()
    answer(new Response(JSON.stringify({ room: ROOM, role: 'edit' }), { status: 200 }))
    await new Promise((r) => setTimeout(r, 50))
    expect(location.hash).toBe('#/c/' + EDIT)
  })
})
