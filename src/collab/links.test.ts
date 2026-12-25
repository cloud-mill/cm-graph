/**
 * The way in to a shared blueprint: tokens, the table of which blueprint in this browser goes with which room, and the
 * two calls to the sync server that are made before there is a session.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SyncServerError, checkToken, createRoom, docForRoom, linkUrl, readToken, syncUrl, useLinks, viewToken } from './links'

/** Any function: what a stand-in is typed as when its arguments are not the point. */
type Fn = (...args: any[]) => any

const ROOM = 'ab'.repeat(16)
const EDIT = `${ROOM}.e${'cd'.repeat(24)}`
const VIEW = `${ROOM}.v${'f4168058df34001cce5d393caad3bb3571e7d4be6f055adb'}`

const answer = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status })

beforeEach(() => {
  vi.stubEnv('VITE_SYNC_URL', 'https://sync.test/')
  useLinks.setState({ links: {} })
})
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

describe('a token', () => {
  it('names its room and what it allows', () => {
    expect(readToken(EDIT)).toEqual({ room: ROOM, role: 'edit', secret: 'cd'.repeat(24) })
    expect(readToken(VIEW)).toMatchObject({ room: ROOM, role: 'view' })
  })

  it('is nothing if it is not exactly a token', () => {
    for (const bad of ['', 'hello', ROOM, `${ROOM}.x${'cd'.repeat(24)}`, EDIT + '0', EDIT.slice(1), EDIT.toUpperCase(), ` ${EDIT}`, `${EDIT}\n`]) expect(readToken(bad)).toBeNull()
  })

  it('gives the viewing token of the room it can edit, by the same sum as the server', async () => {
    // the worked example server/src/rooms.rs holds itself to
    expect(await viewToken(EDIT)).toBe(VIEW)
  })

  it('gives no way up from a viewing token, and none from what is not a token', async () => {
    expect(await viewToken(VIEW)).toBeNull()
    expect(await viewToken('nonsense')).toBeNull()
  })

  it('gives no viewing token where the browser will not do the sum', async () => {
    // a page that is not served securely has no `crypto.subtle`
    vi.stubGlobal('crypto', {})
    expect(await viewToken(EDIT)).toBeNull()
  })

  it('makes a link that carries the token in the fragment, which is never sent to a server', () => {
    vi.stubGlobal('location', { origin: 'https://app.test', pathname: '/graph/' })
    expect(linkUrl(EDIT)).toBe(`https://app.test/graph/#/c/${EDIT}`)
  })
})

describe('where the sync server is', () => {
  it('is read from the build, without a trailing slash', () => {
    expect(syncUrl()).toBe('https://sync.test')
    vi.stubEnv('VITE_SYNC_URL', 'https://sync.test///')
    expect(syncUrl()).toBe('https://sync.test')
  })

  it('is nowhere in a build that has none', () => {
    vi.stubEnv('VITE_SYNC_URL', '')
    expect(syncUrl()).toBe('')
    vi.stubEnv('VITE_SYNC_URL', undefined as never)
    expect(syncUrl()).toBe('')
  })
})

describe('the table of shared blueprints', () => {
  it('remembers a link and forgets it', () => {
    const link = { room: ROOM, token: EDIT, role: 'edit' as const, seeded: false }
    useLinks.getState().setLink('doc1', link)
    expect(useLinks.getState().links).toEqual({ doc1: link })
    expect(JSON.parse(localStorage.getItem('stratum:links')!)).toEqual({ doc1: link })
    expect(docForRoom(ROOM)).toBe('doc1')
    expect(docForRoom('00'.repeat(16))).toBeNull()
    useLinks.getState().setLink('doc1', null)
    expect(useLinks.getState().links).toEqual({})
    expect(localStorage.getItem('stratum:links')).toBe('{}')
    expect(docForRoom(ROOM)).toBeNull()
  })

  it('is read back when the app starts', async () => {
    localStorage.setItem('stratum:links', JSON.stringify({ doc1: { room: ROOM, token: EDIT, role: 'edit', seeded: false }, doc2: { token: VIEW } }))
    vi.resetModules()
    const fresh = await import('./links')
    expect(fresh.useLinks.getState().links).toEqual({
      doc1: { room: ROOM, token: EDIT, role: 'edit', seeded: false },
      // one written before `seeded` existed has long since sent what it owed
      doc2: { room: ROOM, token: VIEW, role: 'view', seeded: true },
    })
  })

  it('believes the token and not what was written beside it', async () => {
    // storage can be edited by hand: a viewing token does not become an editing one by saying so
    localStorage.setItem('stratum:links', JSON.stringify({ doc1: { room: 'somewhere-else', token: VIEW, role: 'edit', seeded: true } }))
    vi.resetModules()
    const fresh = await import('./links')
    expect(fresh.useLinks.getState().links.doc1).toEqual({ room: ROOM, token: VIEW, role: 'view', seeded: true })
  })

  it('starts empty from storage that holds anything else', async () => {
    for (const junk of ['not json', '[1,2]', 'null', '7', JSON.stringify({ doc1: { token: 'bad' }, doc2: null, doc3: 'x', doc4: { token: 5 } })]) {
      localStorage.setItem('stratum:links', junk)
      vi.resetModules()
      const fresh = await import('./links')
      expect(fresh.useLinks.getState().links).toEqual({})
    }
  })

  it('keeps a link for as long as the page is open when storage will not take it', () => {
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('full') })
    const link = { room: ROOM, token: EDIT, role: 'edit' as const, seeded: true }
    useLinks.getState().setLink('doc1', link)
    expect(useLinks.getState().links.doc1).toEqual(link)
  })
})

describe('making a room', () => {
  it('asks the server and gives the editing token', async () => {
    const fetch = vi.fn<Fn>(async () => answer(201, { room: ROOM, edit: EDIT, view: VIEW }))
    vi.stubGlobal('fetch', fetch)
    expect(await createRoom()).toBe(EDIT)
    expect(fetch).toHaveBeenCalledWith('https://sync.test/v1/rooms', { method: 'POST', cache: 'no-store' })
  })

  it('says why not, in words for the person', async () => {
    const said = async (res: Response | Error) => {
      vi.stubGlobal('fetch', vi.fn<Fn>(async () => { if (res instanceof Error) throw res; return res }))
      const e = await createRoom().catch((x) => x)
      expect(e).toBeInstanceOf(SyncServerError)
      expect(e.name).toBe('SyncServerError')
      return e.message as string
    }
    expect(await said(new TypeError('Failed to fetch'))).toMatch(/Could not reach the sync server/)
    expect(await said(answer(429))).toMatch(/Too many blueprints shared/)
    expect(await said(answer(507))).toMatch(/out of space/)
    expect(await said(answer(500))).toMatch(/could not share this blueprint/)
    // an answer that is not what was asked for is not trusted to be a room
    expect(await said(answer(201, { edit: VIEW }))).toMatch(/could not share this blueprint/)
    expect(await said(answer(201, { edit: 7 }))).toMatch(/could not share this blueprint/)
    expect(await said(new Response('<html>', { status: 200 }))).toMatch(/could not share this blueprint/)
  })
})

describe('asking what a link opens', () => {
  it('gives the role the server says', async () => {
    const fetch = vi.fn<Fn>(async () => answer(200, { room: ROOM, role: 'view' }))
    vi.stubGlobal('fetch', fetch)
    expect(await checkToken(VIEW)).toBe('view')
    expect(fetch).toHaveBeenCalledWith('https://sync.test/v1/room', { headers: { Authorization: `Bearer ${VIEW}` }, cache: 'no-store' })
    vi.stubGlobal('fetch', vi.fn<Fn>(async () => answer(200, { room: ROOM, role: 'edit' })))
    expect(await checkToken(EDIT)).toBe('edit')
  })

  it('gives nothing for a link the server does not know, without asking about what is not a token at all', async () => {
    const fetch = vi.fn<Fn>(async () => answer(401))
    vi.stubGlobal('fetch', fetch)
    expect(await checkToken(EDIT)).toBeNull()
    expect(await checkToken('not a token')).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('says so when the server cannot be asked or does not make sense', async () => {
    vi.stubGlobal('fetch', vi.fn<Fn>(async () => { throw new TypeError('offline') }))
    await expect(checkToken(EDIT)).rejects.toThrow(/Could not reach the sync server/)
    vi.stubGlobal('fetch', vi.fn<Fn>(async () => answer(503)))
    await expect(checkToken(EDIT)).rejects.toThrow(/did not answer as expected/)
    vi.stubGlobal('fetch', vi.fn<Fn>(async () => answer(200, { role: 'owner' })))
    await expect(checkToken(EDIT)).rejects.toThrow(/did not answer as expected/)
    vi.stubGlobal('fetch', vi.fn<Fn>(async () => new Response('not json', { status: 200 })))
    await expect(checkToken(EDIT)).rejects.toThrow(/did not answer as expected/)
  })
})
