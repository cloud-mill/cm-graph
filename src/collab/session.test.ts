// @vitest-environment jsdom
/**
 * One shared blueprint, open: the replica, the binding and the presence channel put together, and taken apart again.
 * The network is the tests' fake server, reached through the place the HTTP transport would be; what the session asks
 * of that transport is checked here, and the transport itself against a real server in collab.itest.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useStore } from '../core/store'
import type { HttpTransportOptions, LocalStore } from '../sync'
import { memoryStore } from '../sync/memory'
import { docOf, edge, node, resetStore } from '../test/helpers'
import { FakeServer, type Wire } from '../test/sync/fakeServer'
import { settle } from '../test/sync/kit'
import { type Link, useLinks } from './links'
import { pointAt, pointerWanted, useLive } from './live'
import { ASK_EVERY, type Session, forget, openSession } from './session'

/** Any function: what a stand-in is typed as when its arguments are not the point. */
type Fn = (...args: any[]) => any

const ROOM = 'ab'.repeat(16)
const EDIT: Link = { room: ROOM, token: `${ROOM}.e${'cd'.repeat(24)}`, role: 'edit', seeded: false }
const VIEW: Link = { room: ROOM, token: `${ROOM}.v${'ef'.repeat(24)}`, role: 'view', seeded: true }

const net = vi.hoisted(() => ({
  transport: null as unknown as (options: unknown) => unknown,
  idb: null as unknown as (name: string) => unknown,
  destroy: null as unknown as (name: string) => Promise<void>,
}))
vi.mock('../sync', async (original) => ({
  ...(await original<typeof import('../sync')>()),
  httpTransport: (options: unknown) => net.transport(options),
  idbStore: (name: string) => net.idb(name),
  destroy: (name: string) => net.destroy(name),
}))

let server: FakeServer
let wires: Wire[]
let asked: HttpTransportOptions[]
let prepare: (wire: Wire) => void
let fetched: { url: string; init: RequestInit }[]
let liveStatus: number
let open: Session[]

const starter = () => docOf([node('a', 'ec2', 0, 0, { name: 'web' }), node('b', 'rds', 10, 0)], [edge('ab', 'a', 'b')])
const start = async (link: Link, docId = 'doc1') => { const s = await openSession(docId, link); open.push(s); return s }
const live = () => useLive.getState().live!
/** What this page told the room about itself, oldest first. */
const said = () => fetched.filter((f) => f.url.endsWith('/v1/presence')).map((f) => JSON.parse(String(f.init.body)).state)
/** The stream opens and the server says who is here. */
const roster = (peers: unknown[] = []) => asked[asked.length - 1].onMessage!({ type: 'roster', you: 'me', peers })

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubEnv('VITE_SYNC_URL', 'https://sync.test')
  resetStore()
  useStore.getState().load(starter())
  useLinks.setState({ links: {} })
  useLive.setState({ live: null, peers: [], me: { name: 'Ann', color: '#4F7FF2' } })
  server = new FakeServer()
  wires = []; asked = []; fetched = []; open = []; liveStatus = 200
  prepare = () => {}
  net.transport = (options) => { asked.push(options as HttpTransportOptions); const wire = server.connect(); prepare(wire); wires.push(wire); return wire }
  net.idb = () => { throw new Error('no IndexedDB in this test') }
  net.destroy = vi.fn<Fn>(async () => {})
  vi.stubGlobal('fetch', vi.fn<Fn>(async (url: string, init: RequestInit = {}) => {
    fetched.push({ url, init })
    return new Response(null, { status: url.endsWith('/v1/live') ? liveStatus : 204 })
  }))
})
afterEach(async () => {
  for (const s of open) await s.close()
  vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers()
})

describe('opening a session', () => {
  it('sends a blueprint that is being shared for the first time, and says how it is going', async () => {
    useLinks.getState().setLink('doc1', EDIT)
    await start(EDIT)
    // ready at once: the person sharing does not wait for the server to edit their own blueprint
    expect(live()).toMatchObject({ docId: 'doc1', room: ROOM, role: 'edit', ready: true, kept: false, crowded: false })
    expect(live().pending).toBeGreaterThan(0)
    await settle()
    expect(live()).toMatchObject({ phase: 'synced', pending: 0 })
    expect(Object.keys(server.shown()).sort()).toEqual(['edges/ab', 'meta/doc', 'nodes/a', 'nodes/b'])
    // the room has what it was owed: from now on its copy is the one that is true
    expect(useLinks.getState().links.doc1.seeded).toBe(true)
  })

  it('fills the blueprint of somebody who opened the link, and lets them edit once it has arrived', async () => {
    await start(EDIT)
    await settle()
    await open.pop()!.close()
    useStore.getState().load({ ...docOf(), id: 'doc2' })
    prepare = (wire) => wire.cut()
    await start({ ...EDIT, seeded: true }, 'doc2')
    expect(live()).toMatchObject({ docId: 'doc2', ready: false })
    expect(useStore.getState().readOnly).toBe(true)
    wires[1].mend()
    await settle(5000)
    expect(live()).toMatchObject({ ready: true, phase: 'synced' })
    expect(useStore.getState().readOnly).toBe(false)
    expect(useStore.getState().doc.nodes.map((n) => n.id).sort()).toEqual(['a', 'b'])
  })

  it('says when the blueprint arrives for somebody who opened the link, and never to the one who shared it', async () => {
    const arrived = vi.fn<() => void>()
    open.push(await openSession('doc1', EDIT, useStore, arrived))
    await settle()
    expect(arrived).not.toHaveBeenCalled()
    await open.pop()!.close()
    useStore.getState().load({ ...docOf(), id: 'doc2' })
    open.push(await openSession('doc2', { ...EDIT, seeded: true }, useStore, arrived))
    await settle()
    expect(useStore.getState().doc.nodes.map((n) => n.id).sort()).toEqual(['a', 'b'])
    expect(arrived).toHaveBeenCalledTimes(1)
  })

  it('asks the transport for the server\'s one stream, with a key of this page\'s own on every request', async () => {
    await start(EDIT)
    const options = asked[0]
    expect(options).toMatchObject({ baseUrl: 'https://sync.test', token: EDIT.token, eventsPath: '/v1/live' })
    await options.fetch!('https://sync.test/v1/push', { method: 'POST', headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' }, body: '{}' })
    const sent = fetched[fetched.length - 1]
    expect(sent.init.method).toBe('POST')
    const headers = sent.init.headers as Record<string, string>
    expect(headers).toMatchObject({ Authorization: 'Bearer t', 'Content-Type': 'application/json' })
    expect(headers['X-CloudMill-Peer']).toMatch(/^[0-9a-f]{32}$/)
    // and one without headers of its own still carries it
    await options.fetch!('https://sync.test/v1/snapshot')
    expect((fetched[fetched.length - 1].init.headers as Record<string, string>)['X-CloudMill-Peer']).toBe(headers['X-CloudMill-Peer'])
  })

  it('is a session that only reads for a link that may only look', async () => {
    server.seed('nodes', 'x', { type: 'ec2', at: [1, 1] }, 1)
    await start(VIEW)
    await settle()
    expect(live()).toMatchObject({ role: 'view', ready: true, phase: 'synced' })
    expect(useStore.getState().readOnly).toBe(true)
    expect(useStore.getState().doc.nodes.map((n) => n.id)).toEqual(['x'])
    useStore.getState().addNode('ec2', 5, 5)
    await settle()
    expect(wires[0].pushes).toEqual([])
  })

  it('cleans up after itself when it cannot open', async () => {
    const release = vi.fn<Fn>()
    vi.stubGlobal('indexedDB', {})
    vi.stubGlobal('navigator', { locks: { request: async (_n: string, _o: unknown, held: (lock: unknown) => Promise<void>) => { await held({}); release() } } })
    net.idb = () => ({ load: async () => { throw new Error('storage is broken') }, commit: async () => {}, close: async () => {} }) satisfies LocalStore
    await expect(openSession('doc1', EDIT)).rejects.toThrow('storage is broken')
    await settle()
    expect(release).toHaveBeenCalled()
    expect(useLive.getState().live).toBeNull()
    expect(pointerWanted()).toBe(false)
  })
})

describe('where a session keeps its replica', () => {
  /** The browser's locks, as far as a session uses them. */
  function locks() {
    const held = new Set<string>()
    vi.stubGlobal('indexedDB', {})
    vi.stubGlobal('navigator', {
      locks: {
        request: async (name: string, _options: unknown, run: (lock: unknown) => Promise<void> | undefined) => {
          if (held.has(name)) return run(null)
          held.add(name)
          try { return await run({ name }) } finally { held.delete(name) }
        },
      },
    })
    return held
  }

  it('is browser storage for the first tab on a room, and memory for a second', async () => {
    const held = locks()
    const names: string[] = []
    net.idb = (name) => { names.push(name); return memoryStore() }
    await start(EDIT)
    await settle()
    expect(names).toEqual(['cloudmill-sync:' + ROOM])
    expect(live().kept).toBe(true)
    // the same room in another tab: two pages must never send from one queue
    await start({ ...EDIT, seeded: true })
    await settle()
    expect(names.length).toBe(1)
    expect(live().kept).toBe(false)
    await open.pop()!.close()
    await open.pop()!.close()
    await settle()
    // and the next one to come gets the storage again
    expect(held.size).toBe(0)
    await start({ ...EDIT, seeded: true })
    expect(names.length).toBe(2)
  })

  it('is memory when the browser has no storage or no locks, or will not give one', async () => {
    net.idb = vi.fn<Fn>(() => memoryStore())
    await start(EDIT)
    expect(live().kept).toBe(false)
    await open.pop()!.close()
    vi.stubGlobal('indexedDB', {})
    vi.stubGlobal('navigator', {})
    await start(EDIT)
    expect(live().kept).toBe(false)
    await open.pop()!.close()
    vi.stubGlobal('navigator', { locks: { request: async () => { throw new Error('not allowed here') } } })
    await start(EDIT)
    expect(live().kept).toBe(false)
    expect(net.idb).not.toHaveBeenCalled()
  })

  it('stops owing the room its first copy once that copy is safely in browser storage, sent or not', async () => {
    locks()
    net.idb = () => memoryStore()
    prepare = (wire) => wire.cut()
    useLinks.getState().setLink('doc1', EDIT)
    await start(EDIT)
    await settle()
    expect(live().phase).toBe('offline')
    // it will be sent, today or after a restart
    expect(useLinks.getState().links.doc1.seeded).toBe(true)
  })

  it('goes on owing it while the copy is only in memory', async () => {
    prepare = (wire) => wire.cut()
    useLinks.getState().setLink('doc1', EDIT)
    await start(EDIT)
    await settle()
    expect(useLinks.getState().links.doc1.seeded).toBe(false)
    wires[0].mend()
    await settle(5000)
    expect(useLinks.getState().links.doc1.seeded).toBe(true)
  })

  it('does not mark a link that has meanwhile gone, or been replaced by another room\'s', async () => {
    useLinks.getState().setLink('doc1', { ...EDIT, room: 'another-room' })
    await start(EDIT)
    await settle()
    expect(useLinks.getState().links.doc1).toMatchObject({ room: 'another-room', seeded: false })
  })

  it('throws away what was kept of a room when asked', async () => {
    await forget(ROOM)
    expect(net.destroy).not.toHaveBeenCalled()
    vi.stubGlobal('indexedDB', {})
    await forget(ROOM)
    expect(net.destroy).toHaveBeenCalledWith('cloudmill-sync:' + ROOM)
    // still open in another tab: it goes when that tab does
    net.destroy = vi.fn<Fn>(async () => { throw new Error('blocked') })
    await expect(forget(ROOM)).resolves.toBeUndefined()
  })
})

describe('how it is going', () => {
  it('says so once when the server stops accepting the link', async () => {
    prepare = (wire) => { wire.denied = true }
    await start({ ...EDIT, seeded: true })
    await settle(5000)
    expect(live().phase).toBe('unauthorized')
    useStore.getState().addNode('ec2', 4, 4)
    await settle(60_000)
    expect(useStore.getState().toasts.concat().map((t) => t.text).filter((t) => t.includes('no longer accepts this link')).length).toBeLessThanOrEqual(1)
  })

  it('tells a viewer their link no longer works', async () => {
    prepare = (wire) => { wire.denied = true }
    const toast = vi.spyOn(useStore.getState(), 'toast')
    await start(VIEW)
    await settle(5000)
    expect(toast).toHaveBeenCalledTimes(1)
    expect(toast).toHaveBeenCalledWith('This shared link no longer works.', 'warn')
  })

  it('says when the server would not take a change, once for a burst', async () => {
    const toast = vi.spyOn(useStore.getState(), 'toast')
    await start(EDIT)
    await settle()
    server.validate = () => 'a record must be an object'
    useStore.getState().addNode('ec2', 4, 4)
    useStore.getState().addNode('ec2', 8, 8)
    await settle(2000)
    const told = toast.mock.calls.filter(([text]) => String(text).includes('did not take a change'))
    expect(told).toEqual([['The sync server did not take a change (a record must be an object). It was put back as it is for everyone else.', 'warn']])
    // and again for another one later
    useStore.getState().addNode('ec2', 12, 12)
    await settle(12_000)
    useStore.getState().addNode('ec2', 16, 16)
    await settle(2000)
    expect(toast.mock.calls.filter(([text]) => String(text).includes('did not take a change')).length).toBe(2)
  })

  it('asks for changes every few seconds when the room is too full to be told', async () => {
    const s = await start(EDIT)
    await settle()
    const sync = vi.spyOn(s.replica, 'syncNow')
    liveStatus = 429
    await asked[0].fetch!('https://sync.test/v1/live')
    expect(live().crowded).toBe(true)
    await settle(ASK_EVERY * 3 + 100)
    expect(sync).toHaveBeenCalledTimes(3)
    // turned away again: nothing changes, and no second clock is started
    await asked[0].fetch!('https://sync.test/v1/live')
    await settle(ASK_EVERY + 100)
    expect(sync).toHaveBeenCalledTimes(4)
    // somebody left, and the stream is let in
    liveStatus = 200
    await asked[0].fetch!('https://sync.test/v1/live')
    expect(live().crowded).toBe(false)
    await settle(ASK_EVERY * 3)
    expect(sync).toHaveBeenCalledTimes(4)
    // other requests say nothing about the room
    liveStatus = 429
    await asked[0].fetch!('https://sync.test/v1/changes?since=0&limit=500')
    expect(live().crowded).toBe(false)
  })

  it('syncs when the network comes back and when the page is looked at again', async () => {
    const s = await start(EDIT)
    await settle()
    roster()
    await settle()
    const sync = vi.spyOn(s.replica, 'syncNow')
    window.dispatchEvent(new Event('online'))
    expect(sync).toHaveBeenCalledTimes(1)
    const before = said().length
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    pointAt([4, 4])
    document.dispatchEvent(new Event('visibilitychange'))
    await settle(200)
    expect(sync).toHaveBeenCalledTimes(1)
    // a page nobody is looking at has no pointer to show
    expect(said()[said().length - 1].cursor).toBeNull()
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    await settle(200)
    expect(sync).toHaveBeenCalledTimes(2)
    // and it says who it is again at once: the others may have given it up
    expect(said().length).toBeGreaterThan(before + 1)
  })
})

describe('who else is here', () => {
  it('tells the room who this is, where their pointer is and what they have selected', async () => {
    useStore.getState().select(['a'])
    await start(EDIT)
    await settle()
    expect(said()).toEqual([])
    roster()
    await settle()
    expect(said()).toEqual([{ name: 'Ann', color: '#4F7FF2', cursor: null, selection: ['a'] }])
    const sent = fetched.find((f) => f.url === 'https://sync.test/v1/presence')!
    expect(sent.init.method).toBe('POST')
    expect(sent.init.headers).toMatchObject({ Authorization: `Bearer ${EDIT.token}`, 'Content-Type': 'application/json' })
    expect((sent.init.headers as Record<string, string>)['X-CloudMill-Peer']).toMatch(/^[0-9a-f]{32}$/)
    expect(pointerWanted()).toBe(true)
    pointAt([3, 4])
    await settle(200)
    useStore.getState().select(['b'])
    await settle(200)
    useLive.getState().setMe({ name: 'Ann B' })
    await settle(200)
    expect(said().slice(1)).toEqual([
      { name: 'Ann', color: '#4F7FF2', cursor: [3, 4], selection: ['a'] },
      { name: 'Ann', color: '#4F7FF2', cursor: [3, 4], selection: ['b'] },
      { name: 'Ann B', color: '#4F7FF2', cursor: [3, 4], selection: ['b'] },
    ])
    // a name being retyped is not sent while it is empty
    useLive.getState().setMe({ name: '  ' })
    await settle(200)
    expect(said().length).toBe(4)
  })

  it('gives up on a word about a pointer that the server is slow to take', async () => {
    let aborted = false
    vi.stubGlobal('fetch', vi.fn<Fn>((_url: string, init: RequestInit = {}) => new Promise((_done, fail) => {
      init.signal?.addEventListener('abort', () => { aborted = true; fail(new Error('aborted')) })
    })))
    await start(EDIT)
    roster()
    await settle(9000)
    expect(aborted).toBe(true)
  })

  it('shows the others as the server reports them', async () => {
    await start(EDIT)
    roster([{ id: 'bob', role: 'edit', state: { name: 'Bob', color: '#3DB87F', cursor: [1, 2], selection: [] } }])
    expect(useLive.getState().peers).toEqual([{ id: 'bob', role: 'edit', name: 'Bob', color: '#3DB87F', cursor: [1, 2], selection: [] }])
    asked[0].onMessage!({ type: 'left', id: 'bob' })
    expect(useLive.getState().peers).toEqual([])
  })
})

describe('closing a session', () => {
  it('lets go of everything, and leaves what was not sent for next time', async () => {
    const s = await start(VIEW)
    await settle()
    roster([{ id: 'bob', role: 'edit', state: { name: 'Bob' } }])
    expect(useStore.getState().readOnly).toBe(true)
    await s.close()
    expect(useLive.getState()).toMatchObject({ live: null, peers: [] })
    expect(useStore.getState().readOnly).toBe(false)
    expect(pointerWanted()).toBe(false)
    const before = fetched.length
    window.dispatchEvent(new Event('online'))
    useStore.getState().select(['a'])
    await settle(60_000)
    expect(fetched.length).toBe(before)
    // closing twice is closing once
    await s.close()
  })

  it('leaves alone the state of another blueprint that has taken its place', async () => {
    const s = await start(VIEW)
    await settle()
    useStore.getState().load({ ...docOf(), id: 'other' })
    useStore.setState({ readOnly: true })
    useLive.setState({ live: { ...live(), docId: 'other' } })
    await s.close()
    expect(useLive.getState().live).toMatchObject({ docId: 'other' })
    expect(useStore.getState().readOnly).toBe(true)
  })

  it('closes even when the replica will not', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = await start(EDIT)
    vi.spyOn(s.replica, 'close').mockRejectedValue(new Error('storage went away'))
    await s.close()
    expect(errors).toHaveBeenCalled()
    expect(useLive.getState().live).toBeNull()
  })
})
