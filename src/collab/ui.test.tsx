// @vitest-environment jsdom
/**
 * What a person sees of a shared blueprint: the word on the top bar and the faces beside it, the live half of the
 * share dialog, and the others' pointers and selections on the canvas.
 */
import { webcrypto } from 'node:crypto'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ISO, pt } from '../core/iso'
import { useStore } from '../core/store'
import type { AreaT } from '../core/types'
import { docOf, edge, node, resetStore } from '../test/helpers'
import { LiveBar, describeLive } from './LiveBar'
import { LiveShare } from './LiveShare'
import { Peers, inkOn } from './Peers'
import { type Link, useLinks } from './links'
import { type LiveState, useLive } from './live'
import type { Peer } from './presence'

/** Any function: what a stand-in is typed as when its arguments are not the point. */
type Fn = (...args: any[]) => any

const ROOM = 'ab'.repeat(16)
const EDIT = `${ROOM}.e${'cd'.repeat(24)}`
const VIEW = `${ROOM}.v${'f4168058df34001cce5d393caad3bb3571e7d4be6f055adb'}`
const LINK: Link = { room: ROOM, token: EDIT, role: 'edit', seeded: true }

const state = (more: Partial<LiveState> = {}): LiveState => ({ docId: 'doc1', room: ROOM, role: 'edit', phase: 'synced', ready: true, pending: 0, kept: true, crowded: false, ...more })
const peer = (id: string, more: Partial<Peer> = {}): Peer => ({ id, role: 'edit', name: id, color: '#3DB87F', cursor: null, selection: [], ...more })

let clip = ''
beforeEach(() => {
  vi.stubEnv('VITE_SYNC_URL', 'https://sync.test')
  // jsdom has no `crypto.subtle`; a browser on a secure page has
  if (!globalThis.crypto?.subtle) vi.stubGlobal('crypto', webcrypto)
  resetStore({ doc: docOf([node('a', 'ec2', 0, 0), node('b', 'rds', 8, 0, { scale: 2 })], [edge('ab', 'a', 'b')]) })
  useLinks.setState({ links: {} })
  useLive.setState({ live: null, peers: [], me: { name: 'Ann', color: '#4F7FF2' } })
  clip = ''
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn<Fn>(async (t: string) => { clip = t }) } })
})
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('the word on how the sync is going', () => {
  it('is "Live" when everything is in step, and says what that means', () => {
    expect(describeLive(state(), false)).toMatchObject({ text: 'Live', tone: 'ok' })
    expect(describeLive(state({ role: 'view' }), false)).toMatchObject({ text: 'Viewing live', tone: 'ok' })
    expect(describeLive(state({ role: 'view' }), false).title).toMatch(/cannot change the blueprint/)
  })

  it('says a round trip is under way only when it drags on', () => {
    expect(describeLive(state({ phase: 'syncing', pending: 2 }), false).text).toBe('Live')
    const slow = describeLive(state({ phase: 'syncing', pending: 2 }), true)
    expect(slow).toMatchObject({ text: 'Syncing', tone: 'busy' })
    expect(slow.title).toMatch(/2 changes of yours have not been sent yet/)
  })

  it('says how much is waiting while the server cannot be reached', () => {
    expect(describeLive(state({ phase: 'offline' }), false)).toMatchObject({ text: 'Offline', tone: 'warn' })
    const waiting = describeLive(state({ phase: 'offline', pending: 1 }), false)
    expect(waiting.text).toBe('Offline, 1 to send')
    expect(waiting.title).toMatch(/1 change of yours has not been sent yet\.$/)
    // a second tab on the same blueprint, or storage that has failed: closing the page would lose them
    expect(describeLive(state({ phase: 'offline', pending: 3, kept: false }), false).title).toMatch(/held in this tab only/)
  })

  it('says so while the shared blueprint has not arrived yet', () => {
    expect(describeLive(state({ ready: false, phase: 'starting' }), false)).toMatchObject({ text: 'Joining', tone: 'busy' })
    expect(describeLive(state({ ready: false, phase: 'offline' }), false)).toMatchObject({ text: 'Offline', tone: 'warn' })
    expect(describeLive(state({ ready: false, phase: 'offline' }), false).title).toMatch(/has not been fetched yet/)
  })

  it('says when the link is no longer accepted, before anything else', () => {
    expect(describeLive(state({ phase: 'unauthorized', ready: false, pending: 4 }), true)).toMatchObject({ text: 'Link not accepted', tone: 'failed' })
  })

  it('says when the room is too full to be kept up to date at once', () => {
    const full = describeLive(state({ crowded: true }), false)
    expect(full).toMatchObject({ text: 'Room is full', tone: 'warn' })
    expect(full.title).toMatch(/pointers are not shown/)
    // offline is the bigger news
    expect(describeLive(state({ crowded: true, phase: 'offline' }), false).text).toBe('Offline')
  })
})

describe('the top bar of a shared blueprint', () => {
  it('shows nothing for a blueprint that is not shared', () => {
    const { container } = render(<LiveBar />)
    expect(container).toBeEmptyDOMElement()
  })

  it('shows the state in words on a desktop and as a mark on a phone', () => {
    useLive.setState({ live: state({ phase: 'offline' }) })
    const desktop = render(<LiveBar />)
    expect(screen.getByRole('status')).toHaveTextContent('Offline')
    expect(screen.getByRole('status')).toHaveClass('live-state', 'warn')
    desktop.unmount()
    render(<LiveBar phone />)
    expect(screen.getByRole('status')).toHaveAccessibleName('Offline')
    expect(screen.getByRole('status')).toHaveClass('live-dot', 'warn')
  })

  it('says "Syncing" only after a round trip has gone on for a while, and takes it back when it ends', async () => {
    vi.useFakeTimers()
    useLive.setState({ live: state({ phase: 'syncing', pending: 1 }) })
    render(<LiveBar />)
    expect(screen.getByRole('status')).toHaveTextContent('Live')
    await act(() => vi.advanceTimersByTimeAsync(1600))
    expect(screen.getByRole('status')).toHaveTextContent('Syncing')
    act(() => useLive.setState({ live: state() }))
    expect(screen.getByRole('status')).toHaveTextContent('Live')
    // and a quick one never shows at all
    act(() => useLive.setState({ live: state({ phase: 'syncing' }) }))
    await act(() => vi.advanceTimersByTimeAsync(400))
    act(() => useLive.setState({ live: state() }))
    await act(() => vi.advanceTimersByTimeAsync(2000))
    expect(screen.getByRole('status')).toHaveTextContent('Live')
  })

  it('shows a face for each of the others, and a number past four', () => {
    useLive.setState({ live: state(), peers: [peer('p1', { name: 'Bob Stone' }), peer('p2', { name: 'eve', role: 'view' })] })
    const { rerender } = render(<LiveBar />)
    expect(screen.getByRole('group')).toHaveAccessibleName('2 other people here')
    expect(screen.getByTitle('Bob Stone')).toHaveTextContent('BS')
    expect(screen.getByTitle('eve (viewing)')).toHaveTextContent('EV')
    act(() => useLive.setState({ peers: [peer('p1', { name: ' ' })] }))
    rerender(<LiveBar />)
    expect(screen.getByRole('group')).toHaveAccessibleName('1 other person here')
    expect(screen.getByRole('group')).toHaveTextContent('?')
    act(() => useLive.setState({ peers: ['Ann A', 'Bo', 'Cy', 'Di', 'Ed', 'Flo'].map((name, i) => peer('p' + i, { name })) }))
    rerender(<LiveBar />)
    expect(screen.getByRole('group').querySelectorAll('.live-peer').length).toBe(5)
    expect(screen.getByTitle('Ed, Flo')).toHaveTextContent('+2')
  })

  it('writes on each face in the ink that reads on its colour', () => {
    expect(inkOn('#FFFFFF')).toBe('#0a0a0a')
    expect(inkOn('#E8A33D')).toBe('#0a0a0a')
    expect(inkOn('#000000')).toBe('#ffffff')
    expect(inkOn('#4F7FF2')).toBe('#ffffff')
  })
})

describe('the live half of the share dialog', () => {
  it('is not there in a build with no sync server', () => {
    vi.stubEnv('VITE_SYNC_URL', '')
    const { container } = render(<LiveShare docId="doc1" />)
    expect(container).toBeEmptyDOMElement()
  })

  it('offers to start, says what that means, and starts', async () => {
    const fetch = vi.fn<Fn>(async () => new Response(JSON.stringify({ room: ROOM, edit: EDIT, view: VIEW }), { status: 201 }))
    vi.stubGlobal('fetch', fetch)
    render(<LiveShare docId="doc1" />)
    expect(screen.getByText(/kept on the sync server, and anyone who has the link can open it/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Start a live session' }))
    expect(fetch).toHaveBeenCalledWith('https://sync.test/v1/rooms', expect.objectContaining({ method: 'POST' }))
    // the link is remembered still owing the room its blueprint, and both ways in are shown
    expect(useLinks.getState().links.doc1).toEqual({ room: ROOM, token: EDIT, role: 'edit', seeded: false })
    expect(await screen.findByLabelText('Editing link')).toHaveValue(`${location.origin}${location.pathname}#/c/${EDIT}`)
    expect(await screen.findByLabelText('Viewing link')).toHaveValue(`${location.origin}${location.pathname}#/c/${VIEW}`)
  })

  it('says why not when the room could not be made, and can be tried again', async () => {
    let status = 429
    vi.stubGlobal('fetch', vi.fn<Fn>(async () => (status === 201 ? new Response(JSON.stringify({ edit: EDIT }), { status }) : new Response(null, { status }))))
    render(<LiveShare docId="doc1" />)
    await userEvent.click(screen.getByRole('button', { name: 'Start a live session' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/Too many blueprints shared/)
    expect(screen.getByRole('button', { name: 'Start a live session' })).toBeEnabled()
    status = 201
    await userEvent.click(screen.getByRole('button', { name: 'Start a live session' }))
    expect(await screen.findByLabelText('Editing link')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says so when it fails for a reason that has no words of its own', async () => {
    // not an Error at all: something threw a string
    vi.spyOn(useLinks.getState(), 'setLink').mockImplementation(() => { throw 'odd' })
    vi.stubGlobal('fetch', vi.fn<Fn>(async () => new Response(JSON.stringify({ edit: EDIT }), { status: 201 })))
    render(<LiveShare docId="doc1" />)
    await userEvent.click(screen.getByRole('button', { name: 'Start a live session' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('This blueprint could not be shared.')
  })

  it('shows the button as busy while the room is being made', async () => {
    let finish!: (r: Response) => void
    vi.stubGlobal('fetch', vi.fn<Fn>(() => new Promise<Response>((done) => { finish = done })))
    render(<LiveShare docId="doc1" />)
    await userEvent.click(screen.getByRole('button', { name: 'Start a live session' }))
    expect(screen.getByRole('button', { name: 'Starting' })).toBeDisabled()
    await act(async () => { finish(new Response(null, { status: 500 })) })
    expect(await screen.findByRole('alert')).toBeInTheDocument()
  })

  it('copies either link', async () => {
    useLinks.setState({ links: { doc1: LINK } })
    render(<LiveShare docId="doc1" />)
    await screen.findByLabelText('Viewing link')
    await userEvent.click(screen.getByRole('button', { name: 'Copy editing link' }))
    expect(clip).toBe(`${location.origin}${location.pathname}#/c/${EDIT}`)
    expect(useStore.getState().toasts.map((t) => t.text)).toContain('Editing link copied')
    expect(screen.getByRole('button', { name: 'Copy editing link' })).toHaveTextContent('Copied')
    await userEvent.click(screen.getByRole('button', { name: 'Copy viewing link' }))
    expect(clip).toBe(`${location.origin}${location.pathname}#/c/${VIEW}`)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copy editing link' })).toHaveTextContent('Copy'), { timeout: 3000 })
  })

  it('selects a link when its field is focused, ready to be copied by hand', async () => {
    useLinks.setState({ links: { doc1: LINK } })
    render(<LiveShare docId="doc1" />)
    const field = screen.getByLabelText('Editing link') as HTMLInputElement
    fireEvent.focus(field)
    expect(field.selectionStart).toBe(0)
    expect(field.selectionEnd).toBe(field.value.length)
  })

  it('shows somebody who may only look the one link they have', async () => {
    useLinks.setState({ links: { doc1: { room: ROOM, token: VIEW, role: 'view', seeded: true } } })
    render(<LiveShare docId="doc1" />)
    expect(screen.getByLabelText('Viewing link')).toHaveValue(`${location.origin}${location.pathname}#/c/${VIEW}`)
    expect(screen.queryByLabelText('Editing link')).toBeNull()
    expect(screen.getByRole('button', { name: 'Leave' })).toBeInTheDocument()
  })

  it('says who else is here', () => {
    useLinks.setState({ links: { doc1: LINK } })
    render(<LiveShare docId="doc1" />)
    expect(screen.getByText('Nobody else is here yet.')).toBeInTheDocument()
    act(() => useLive.setState({ peers: [peer('p1', { name: 'Bob' })] }))
    expect(screen.getByText('Bob is here now.')).toBeInTheDocument()
    act(() => useLive.setState({ peers: [peer('p1'), peer('p2'), peer('p3')] }))
    expect(screen.getByText('3 other people are here now.')).toBeInTheDocument()
  })

  it('lets this person say who they are', async () => {
    useLinks.setState({ links: { doc1: LINK } })
    render(<LiveShare docId="doc1" />)
    const name = screen.getByLabelText('Your name, as the others see it')
    expect(name).toHaveValue('Ann')
    await userEvent.clear(name)
    await userEvent.type(name, 'Annie')
    expect(useLive.getState().me.name).toBe('Annie')
  })

  it('stops syncing here when asked, and goes back to offering to start', async () => {
    useLinks.setState({ links: { doc1: LINK } })
    render(<LiveShare docId="doc1" />)
    await userEvent.click(screen.getByRole('button', { name: 'Stop syncing here' }))
    expect(useLinks.getState().links).toEqual({})
    expect(useStore.getState().toasts.map((t) => t.text)).toContain('This blueprint is no longer synced here. The others are not affected.')
    expect(screen.getByRole('button', { name: 'Start a live session' })).toBeInTheDocument()
  })
})

describe('the others, on the canvas', () => {
  const area: AreaT = { id: 'z', x: 2, y: 2, w: 6, d: 4, name: 'z', color: '#4F7FF2', kind: 'group' }
  const doc = () => ({ ...useStore.getState().doc, areas: [area] })

  it('is not drawn while nobody else is here', () => {
    const { container } = render(<Peers doc={doc()} proj={ISO} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('draws a pointer where each of them is on the ground, with their name on it', () => {
    useLive.setState({ peers: [peer('p1', { name: 'Bob', cursor: [3, 4], color: '#E8A33D' }), peer('p2', { name: 'Eve' })] })
    const { container } = render(<Peers doc={doc()} proj={ISO} style={{ '--k': 2 } as React.CSSProperties} />)
    const layer = container.querySelector('svg.canvas-layer.peers')!
    expect(layer).toHaveAttribute('aria-hidden')
    expect((layer as SVGElement).style.getPropertyValue('--k')).toBe('2')
    // only somebody whose pointer is over the canvas has one
    const pointers = container.querySelectorAll('.peer-cursor')
    expect(pointers.length).toBe(1)
    const [x, y] = pt(ISO, 3, 4)
    expect((pointers[0] as SVGElement).style.getPropertyValue('--x')).toBe(`${Math.round(x * 100) / 100}px`)
    expect((pointers[0] as SVGElement).style.getPropertyValue('--y')).toBe(`${Math.round(y * 100) / 100}px`)
    expect(pointers[0].querySelector('text')).toHaveTextContent('Bob')
    expect(pointers[0].querySelector('text')).toHaveAttribute('fill', '#0a0a0a')
    expect(pointers[0].querySelector('path')).toHaveAttribute('fill', '#E8A33D')
    // nothing in the layer takes the pointer from what lies under it
    expect(layer.querySelector('g')).toHaveAttribute('pointer-events', 'none')
  })

  it('outlines what each of them has selected, in their colour', () => {
    useLive.setState({ peers: [peer('p1', { selection: ['a', 'b', 'z', 'ab', 'gone'], color: '#E5574F' })] })
    const { container } = render(<Peers doc={doc()} proj={ISO} />)
    const marks = container.querySelectorAll('.peer-sel')
    // the two components and the area: a connection is not marked, and something that is not here cannot be
    expect(marks.length).toBe(3)
    for (const m of marks) expect(m).toHaveAttribute('stroke', '#E5574F')
    // a component that has been made bigger is outlined at its size
    const width = (points: string) => { const xs = points.split(' ').map((p) => Number(p.split(',')[0])); return Math.max(...xs) - Math.min(...xs) }
    expect(width(marks[1].getAttribute('points')!)).toBeGreaterThan(width(marks[0].getAttribute('points')!) * 1.5)
  })
})
