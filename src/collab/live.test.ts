/**
 * Live collaboration as the app sees it: sharing, joining and leaving, who this user is to the others, and the order
 * sessions are opened and closed in. The session itself is stood in for here; collab/session has tests of its own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getPref, loadDoc, saveDoc, setPref } from '../core/storage'
import { useStore } from '../core/store'
import { emptyDoc } from '../core/types'
import { node, resetStore } from '../test/helpers'
import { type Link, useLinks } from './links'
import { attach, join, leave, pointAt, pointerWanted, settled, share, useLive, watchPointer } from './live'

/** Any function: what a stand-in is typed as when its arguments are not the point. */
type Fn = (...args: any[]) => any

const ROOM = 'ab'.repeat(16)
const EDIT = `${ROOM}.e${'cd'.repeat(24)}`
const VIEW = `${ROOM}.v${'ef'.repeat(24)}`
const LINK: Link = { room: ROOM, token: EDIT, role: 'edit', seeded: true }

type Stand = (...args: any[]) => Promise<unknown>
const session = vi.hoisted(() => ({ log: [] as string[], openSession: null as unknown as Stand, forget: null as unknown as Stand }))
vi.mock('./session', () => ({ openSession: (...a: unknown[]) => session.openSession(...a), forget: (...a: unknown[]) => session.forget(...a) }))

const answer = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status })
/** The sync server, as far as these calls go: it knows the two tokens above. */
function server() {
  const fetch = vi.fn<Fn>(async (url: string, init: RequestInit = {}) => {
    if (url.endsWith('/v1/rooms')) return answer(201, { room: ROOM, edit: EDIT, view: VIEW })
    const token = String((init.headers as Record<string, string>).Authorization).slice(7)
    return token === EDIT ? answer(200, { room: ROOM, role: 'edit' }) : token === VIEW ? answer(200, { room: ROOM, role: 'view' }) : answer(401)
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

beforeEach(() => {
  vi.stubEnv('VITE_SYNC_URL', 'https://sync.test')
  resetStore()
  useLinks.setState({ links: {} })
  useLive.setState({ live: null, peers: [] })
  session.log = []
  session.openSession = vi.fn<Fn>(async (docId: string) => {
    session.log.push('open ' + docId)
    return { close: async () => { session.log.push('close ' + docId) } }
  })
  session.forget = vi.fn<Fn>(async (room: string) => { session.log.push('forget ' + room) })
})
afterEach(async () => { await settled(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('who this user is to the others', () => {
  it('is made up once and kept', async () => {
    const { me } = useLive.getState()
    expect(me.name).toMatch(/^Guest \d{3}$/)
    expect(me.color).toMatch(/^#[0-9A-F]{6}$/i)
    setPref('me', { name: 'Ann', color: '#4F7FF2' })
    vi.resetModules()
    const fresh = await import('./live')
    expect(fresh.useLive.getState().me).toEqual({ name: 'Ann', color: '#4F7FF2' })
  })

  it('is made up again when what was kept is not a name and a colour', async () => {
    for (const junk of [null, 'Ann', { name: '', color: '#4F7FF2' }, { name: 'Ann', color: 'red' }, { name: 7, color: '#4F7FF2' }, { name: 'Ann' }]) {
      setPref('me', junk)
      vi.resetModules()
      const fresh = await import('./live')
      expect(fresh.useLive.getState().me.name).toMatch(/^Guest \d{3}$/)
      expect(getPref<{ name: string } | null>('me', null)!.name).toMatch(/^Guest \d{3}$/)
    }
    setPref('me', { name: 'x'.repeat(90), color: '#4F7FF2' })
    vi.resetModules()
    expect((await import('./live')).useLive.getState().me.name.length).toBe(40)
  })

  it('can be changed, and an empty name is never the one that is kept', () => {
    useLive.getState().setMe({ name: 'Ann' })
    expect(useLive.getState().me.name).toBe('Ann')
    expect(getPref<{ name: string } | null>('me', null)!.name).toBe('Ann')
    // cleared on the way to typing another
    useLive.getState().setMe({ name: '' })
    expect(useLive.getState().me.name).toBe('')
    expect(getPref<{ name: string } | null>('me', null)!.name).toBe('Ann')
    useLive.getState().setMe({ name: 'y'.repeat(90), color: '#E5574F' })
    expect(useLive.getState().me).toEqual({ name: 'y'.repeat(40), color: '#E5574F' })
  })
})

describe('where the pointer is', () => {
  it('goes nowhere until a session wants it', () => {
    expect(pointerWanted()).toBe(false)
    pointAt([1, 2])
    const seen: unknown[] = []
    watchPointer((c) => seen.push(c))
    expect(pointerWanted()).toBe(true)
    pointAt([3, 4])
    pointAt(null)
    expect(seen).toEqual([[3, 4], null])
    watchPointer(null)
    expect(pointerWanted()).toBe(false)
  })
})

describe('opening and closing sessions', () => {
  it('opens the session for a shared blueprint and closes it when asked', async () => {
    const stop = attach('doc1', LINK)
    await settled()
    expect(session.openSession).toHaveBeenCalledWith('doc1', LINK, useStore, expect.any(Function))
    expect(session.log).toEqual(['open doc1'])
    stop()
    await settled()
    expect(session.log).toEqual(['open doc1', 'close doc1'])
  })

  it('brings the blueprint into view when it arrives for somebody who opened a link', async () => {
    attach('doc1', LINK)
    await settled()
    // the editor framed an empty canvas when it opened; then the room answered
    const empty = { x: 0, y: 0, k: 1 }
    useStore.setState({ view: empty, doc: { ...emptyDoc('Shared blueprint'), id: 'doc1', nodes: [node('far', 'ec2', 60, 40), node('near', 'rds', 0, 0)] } })
    const arrive = vi.mocked(session.openSession).mock.calls[0][3] as () => void
    arrive()
    const { view } = useStore.getState()
    expect(view).not.toEqual(empty)
    // far enough apart that the whole of it only fits zoomed out, and at once: nothing is left to animate
    expect(view.k).toBeLessThan(1)
    expect(view.k).toBeGreaterThanOrEqual(0.2)
  })

  it('never has two open at once: the next waits for the one before to let go', async () => {
    let finish!: () => void
    session.openSession = vi.fn<Fn>(async (docId: string) => {
      session.log.push('open ' + docId)
      return { close: () => new Promise<void>((done) => { finish = () => { session.log.push('close ' + docId); done() } }) }
    })
    const stop = attach('doc1', LINK)
    await settled()
    stop()
    attach('doc2', LINK)
    await new Promise((r) => setTimeout(r, 20))
    // the first holds this browser's copy of the room until it has closed
    expect(session.log).toEqual(['open doc1'])
    finish()
    await new Promise((r) => setTimeout(r, 20))
    expect(session.log).toEqual(['open doc1', 'close doc1', 'open doc2'])
  })

  it('does not open a session that was called off before its turn came', async () => {
    // React mounts the editor twice over in development: the first of the two never needs to exist
    const first = attach('doc1', LINK)
    first()
    const second = attach('doc1', LINK)
    await settled()
    expect(session.log).toEqual(['open doc1'])
    second()
    await settled()
    expect(session.log).toEqual(['open doc1', 'close doc1'])
  })

  it('says so when a session cannot start, and carries on to the next', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    session.openSession = vi.fn<Fn>(async () => { throw new Error('no storage') })
    const stop = attach('doc1', LINK)
    await settled()
    expect(useStore.getState().toasts.map((t) => t.text)).toEqual(['Live collaboration could not start for this blueprint. It is still saved here.'])
    expect(errors).toHaveBeenCalled()
    stop()
    session.openSession = vi.fn<Fn>(async (docId: string) => { session.log.push('open ' + docId); return { close: async () => { throw new Error('already gone') } } })
    const again = attach('doc2', LINK)
    await settled()
    expect(session.log).toEqual(['open doc2'])
    // nor does a session that will not close cleanly hold up what comes after it
    again()
    await settled()
    session.openSession = vi.fn<Fn>(async (docId: string) => { session.log.push('open ' + docId); return { close: async () => {} } })
    attach('doc3', LINK)
    await settled()
    expect(session.log).toEqual(['open doc2', 'open doc3'])
  })
})

describe('sharing a blueprint', () => {
  it('makes a room and remembers the way in, still owing it the blueprint', async () => {
    server()
    const link = await share('doc1')
    expect(link).toEqual({ room: ROOM, token: EDIT, role: 'edit', seeded: false })
    expect(useLinks.getState().links.doc1).toEqual(link)
  })

  it('cannot be done from a build with no sync server', async () => {
    vi.stubEnv('VITE_SYNC_URL', '')
    const fetch = server()
    await expect(share('doc1')).rejects.toThrow(/no sync server/)
    expect(fetch).not.toHaveBeenCalled()
    expect(useLinks.getState().links).toEqual({})
  })

  it('remembers nothing when the room could not be made', async () => {
    vi.stubGlobal('fetch', vi.fn<Fn>(async () => answer(429)))
    await expect(share('doc1')).rejects.toThrow(/Too many/)
    expect(useLinks.getState().links).toEqual({})
  })
})

describe('opening a link somebody sent', () => {
  it('makes an empty blueprint for the session to fill, with what the server says the link allows', async () => {
    server()
    const id = await join(VIEW)
    expect(loadDoc(id)).toMatchObject({ id, name: 'Shared blueprint', nodes: [] })
    // nothing is owed to a room that was joined: its blueprint is the one that is true
    expect(useLinks.getState().links[id]).toEqual({ room: ROOM, token: VIEW, role: 'view', seeded: true })
  })

  it('makes one blueprint when the same link is opened twice in the same breath', async () => {
    // React runs an effect twice over in development; a link can be clicked twice
    const fetch = server()
    const [one, two] = await Promise.all([join(EDIT), join(EDIT)])
    expect(two).toBe(one)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(Object.keys(useLinks.getState().links)).toEqual([one])
  })

  it('opens the same blueprint when the same link is opened again, without asking anybody', async () => {
    const fetch = server()
    const id = await join(EDIT)
    fetch.mockClear()
    expect(await join(EDIT)).toBe(id)
    expect(await join(VIEW)).toBe(id)
    expect(fetch).not.toHaveBeenCalled()
    // a link that allows less does not take away what the one in hand allows
    expect(useLinks.getState().links[id].role).toBe('edit')
  })

  it('takes up a link that allows more than the one in hand, once the server has agreed', async () => {
    server()
    const id = await join(VIEW)
    expect(await join(EDIT)).toBe(id)
    expect(useLinks.getState().links[id]).toEqual({ room: ROOM, token: EDIT, role: 'edit', seeded: true })
  })

  it('keeps the link in hand when the server does not agree to the better one', async () => {
    server()
    const id = await join(VIEW)
    const forged = `${ROOM}.e${'00'.repeat(24)}`
    expect(await join(forged)).toBe(id)
    expect(useLinks.getState().links[id].token).toBe(VIEW)
  })

  it('starts over when the blueprint it was joined to has been deleted from this browser', async () => {
    server()
    const id = await join(EDIT)
    localStorage.removeItem('stratum:doc:' + id)
    const again = await join(EDIT)
    expect(again).not.toBe(id)
    expect(useLinks.getState().links[id]).toBeUndefined()
    expect(useLinks.getState().links[again].room).toBe(ROOM)
  })

  it('makes no blueprint for a link that opens nothing', async () => {
    server()
    const before = localStorage.length
    await expect(join('half a link')).rejects.toThrow(/not a shared blueprint/)
    await expect(join(`${ROOM}.e${'00'.repeat(24)}`)).rejects.toThrow(/does not open a shared blueprint/)
    vi.stubGlobal('fetch', vi.fn<Fn>(async () => { throw new TypeError('offline') }))
    await expect(join(EDIT)).rejects.toThrow(/Could not reach the sync server/)
    vi.stubEnv('VITE_SYNC_URL', '')
    await expect(join(EDIT)).rejects.toThrow(/no sync server/)
    expect(localStorage.length).toBe(before)
    expect(useLinks.getState().links).toEqual({})
  })

  it('says so when this browser has no room for it', async () => {
    server()
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('full') })
    await expect(join(EDIT)).rejects.toThrow(/no room to keep a copy/)
    expect(useLinks.getState().links).toEqual({})
  })
})

describe('leaving', () => {
  it('forgets the link, and throws away what this browser kept of the room once its session has closed', async () => {
    vi.useFakeTimers()
    const doc = emptyDoc()
    saveDoc(doc)
    useLinks.getState().setLink(doc.id, LINK)
    const stop = attach(doc.id, LINK)
    await vi.advanceTimersByTimeAsync(0)
    leave(doc.id)
    expect(useLinks.getState().links).toEqual({})
    // the editor sees the link go and closes the session; only then is the room's copy thrown away
    stop()
    await vi.advanceTimersByTimeAsync(10)
    expect(session.log).toEqual(['open ' + doc.id, 'close ' + doc.id, 'forget ' + ROOM])
    // the blueprint itself stays, as an ordinary one
    expect(loadDoc(doc.id)).not.toBeNull()
  })

  it('does nothing for a blueprint that is not shared', async () => {
    vi.useFakeTimers()
    leave('doc1')
    await vi.advanceTimersByTimeAsync(10)
    expect(session.forget).not.toHaveBeenCalled()
  })

  it('shrugs when what was kept cannot be thrown away', async () => {
    vi.useFakeTimers()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    session.forget = vi.fn<Fn>(async () => { throw new Error('blocked') })
    useLinks.getState().setLink('doc1', LINK)
    leave('doc1')
    await vi.advanceTimersByTimeAsync(10)
    expect(errors).toHaveBeenCalled()
    expect(useLinks.getState().links).toEqual({})
  })
})
