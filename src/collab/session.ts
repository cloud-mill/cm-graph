import { useStore } from '../core/store'
import { type LocalStore, type Replica, destroy, httpTransport, idbStore, memoryStore, newId, openReplica } from '../sync'
import { Binding } from './binding'
import { type Link, syncUrl, useLinks } from './links'
import { type LiveState, useLive, watchPointer } from './live'
import { type PeerState, Presence } from './presence'

/**
 * One shared blueprint, open and syncing: a replica of its room, the binding that keeps the editor's blueprint and the
 * replica the same, and the presence channel. `openSession` puts the three together and `close` takes them apart.
 *
 * This is the heavy half of collaboration (it brings in the whole sync client), fetched only when a shared blueprint
 * is opened: see collab/live, which is what the rest of the app talks to.
 */

export interface Session {
  /** for tests, and for nothing else: the app reads what it draws from `useLive` */
  replica: Replica
  close(): Promise<void>
}

/** The header the server takes a peer key in (server/src/lib.rs). */
const PEER_HEADER = 'X-CloudMill-Peer'
/** Where the server's one stream is: Conflux's signals and presence together. */
const LIVE_PATH = '/v1/live'
/** How often a page that has been turned away from a full room asks for changes, in ms. */
export const ASK_EVERY = 8000

const storeName = (room: string) => 'cloudmill-sync:' + room

/**
 * Where this page keeps its replica of a room. A replica saved in the browser must belong to one page at a time: two
 * tabs sending from the same queue would send the same changes twice and each miss what the other was told. So the
 * first tab to open a room takes its saved copy, by a lock the browser releases even if the tab crashes, and any
 * other tab on the same room is a replica of its own, in memory, that syncs through the server like anybody else.
 * Such a tab works as well as the first while it is online; what it has not sent yet goes with it if it is closed.
 */
async function localStore(room: string): Promise<{ store: LocalStore; kept: boolean; release: () => void }> {
  const name = storeName(room)
  const locks = globalThis.navigator?.locks
  if (typeof indexedDB === 'undefined' || !locks) return { store: memoryStore(), kept: false, release() {} }
  return new Promise((resolve) => {
    locks.request(name, { ifAvailable: true }, (lock) => {
      if (!lock) { resolve({ store: memoryStore(), kept: false, release() {} }); return undefined }
      // held for as long as the promise is pending, which is for as long as the session is open
      return new Promise<void>((release) => resolve({ store: idbStore(name), kept: true, release }))
    }).catch(() => resolve({ store: memoryStore(), kept: false, release() {} }))
  })
}

/** Throw away what this browser kept of a room: for a blueprint that is no longer shared here. */
export async function forget(room: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return
  await destroy(storeName(room)).catch(() => { /* still open in another tab: it goes when that tab does */ })
}

/**
 * Open a blueprint's room. `onArrive` is called once if the blueprint is blank here and what the room holds is put
 * on it: see `BindingOptions.onArrive`.
 */
export async function openSession(docId: string, link: Link, store: typeof useStore = useStore, onArrive?: () => void): Promise<Session> {
  const base = syncUrl()
  const canWrite = link.role === 'edit'
  // made up for this page and this session, and never shown to anybody: the others see an id the server derives from it
  const peerKey = newId().replace(/-/g, '')
  const headers = { Authorization: `Bearer ${link.token}`, [PEER_HEADER]: peerKey }
  const local = await localStore(link.room)
  const stops: (() => void)[] = []

  const { me } = useLive.getState()
  const presence = new Presence({
    me: { name: me.name, color: me.color, cursor: null, selection: store.getState().selection },
    onPeers: (peers) => useLive.setState({ peers }),
    send: async (state: PeerState) => {
      // a word about a pointer is not worth waiting long for: the next one is already on its way
      const ctl = new AbortController()
      const timer = setTimeout(() => ctl.abort(), 8000)
      try {
        await fetch(base + '/v1/presence', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ state }), signal: ctl.signal, cache: 'no-store' })
      } finally {
        clearTimeout(timer)
      }
    },
  })

  // A room that is full turns away one stream too many (429), and without the stream nothing says when the others have
  // changed something. So this page asks instead, every few seconds, for as long as it is turned away
  let crowded = false
  let asking: ReturnType<typeof setInterval> | undefined
  let open = false
  const setCrowded = (on: boolean) => {
    if (on === crowded) return
    crowded = on
    clearInterval(asking)
    asking = on ? setInterval(() => { if (open) void replica.syncNow() }, ASK_EVERY) : undefined
    if (open) publish()
  }

  const transport = httpTransport({
    baseUrl: base,
    token: link.token,
    // one stream for the sync's own signals and for presence (see server/src/lib.rs), and the peer key on every request
    eventsPath: LIVE_PATH,
    fetch: async (input, init) => {
      const res = await fetch(input, { ...init, headers: { ...(init?.headers as Record<string, string>), [PEER_HEADER]: peerKey } })
      if (String(input).endsWith(LIVE_PATH)) setCrowded(res.status === 429)
      return res
    },
    onMessage: (message) => presence.receive(message),
  })

  let replica: Replica
  try {
    replica = await openReplica({ store: local.store, transport, readOnly: !canWrite })
  } catch (e) {
    clearInterval(asking)
    presence.stop()
    transport.close()
    local.release()
    throw e
  }

  let seeded = link.seeded
  const markSeeded = () => {
    if (seeded) return
    seeded = true
    const now = useLinks.getState().links[docId]
    if (now?.room === link.room) useLinks.getState().setLink(docId, { ...now, seeded: true })
  }
  const binding = new Binding(store, replica, { canWrite, seed: canWrite && !link.seeded, onReady: () => publish(), onArrive })

  let said = { refused: 0, unauthorized: false }
  function publish() {
    const status = replica.status()
    const live: LiveState = { docId, room: link.room, role: link.role, phase: status.phase, ready: binding.isReady, pending: status.pending, kept: local.kept && status.durable, crowded }
    useLive.setState({ live })
    // the room has everything this browser owed it: from now on the room's copy is the one that is true
    if (status.phase === 'synced' && status.pending === 0) markSeeded()
    if (status.phase === 'unauthorized' && !said.unauthorized) {
      said.unauthorized = true
      store.getState().toast(canWrite ? 'The sync server no longer accepts this link. Your changes stay in this browser.' : 'This shared link no longer works.', 'warn')
    }
  }
  stops.push(replica.subscribe((event) => {
    if (event.type === 'status') publish()
    else if (event.type === 'refused') {
      // said once in a while, not for each of a burst
      const now = Date.now()
      if (now - said.refused > 10_000) { said.refused = now; store.getState().toast(`The sync server did not take a change (${event.reason}). It was put back as it is for everyone else.`, 'warn') }
    }
  }))

  binding.start()
  open = true
  publish()
  // Once the first copy is safely in this browser's own store it will be sent, today or after a restart: that is enough
  // to stop treating the blueprint here as the only one
  if (!seeded) void replica.flushed().then(() => { if (local.kept && replica.status().durable) markSeeded() })

  // who this user is, where their pointer is, what they have selected
  stops.push(
    store.subscribe((s, prev) => { if (s.selection !== prev.selection) presence.set({ selection: s.selection }) }),
    useLive.subscribe((s, prev) => { if (s.me !== prev.me && s.me.name.trim()) presence.set({ name: s.me.name.trim(), color: s.me.color }) }),
  )
  watchPointer((cursor) => presence.set({ cursor }))

  // the browser knows two things the replica cannot: that the network is back, and that somebody is looking again
  const wake = () => { void replica.syncNow() }
  const seen = () => {
    // a page nobody is looking at has no pointer to show; one that is looked at again says who it is at once, since
    // a browser slows the clock of a page in the background and the others may have given it up
    if (document.visibilityState === 'visible') { wake(); presence.again() } else presence.set({ cursor: null })
  }
  window.addEventListener('online', wake)
  document.addEventListener('visibilitychange', seen)
  stops.push(() => { window.removeEventListener('online', wake); document.removeEventListener('visibilitychange', seen) })

  let closing: Promise<void> | null = null
  return {
    replica,
    close: () => (closing ??= (async () => {
      open = false
      clearInterval(asking)
      watchPointer(null)
      for (const stop of stops.splice(0)) stop()
      binding.stop()
      presence.stop()
      // what is waiting to be sent stays in the store, for the next time this blueprint is opened
      await replica.close().catch((e) => console.error(e))
      local.release()
      if (useLive.getState().live?.docId === docId) useLive.setState({ live: null, peers: [] })
      if (store.getState().doc.id === docId) store.setState({ readOnly: false })
    })()),
  }
}
