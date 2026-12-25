import { create } from 'zustand'
import { fitView } from '../canvas/camera'
import { getPref, loadDoc, saveDoc, setPref } from '../core/storage'
import { useStore } from '../core/store'
import { emptyDoc } from '../core/types'
import type { Phase } from '../sync/api'
import { type Link, type Role, SyncServerError, checkToken, createRoom, docForRoom, readToken, syncUrl, useLinks } from './links'
import type { Peer } from './presence'

/**
 * Live collaboration as the rest of the app sees it: whether the open blueprint is shared and how that is going, who
 * else is in it, and the handful of things a person can do about it (share, join, leave, say who they are).
 *
 * This is the light half. It holds what is drawn and starts and stops sessions; the session itself (the replica, the
 * binding to the editor, the presence channel) is collab/session, fetched the first time a shared blueprint is opened,
 * so that somebody who never shares anything never downloads it.
 */

/** How the open, shared blueprint is doing. */
export interface LiveState {
  docId: string
  room: string
  role: Role
  /** the replica's own word on where the sync stands */
  phase: Phase
  /** false until the blueprint on screen has been matched to the shared one for the first time: until then it cannot be edited */
  ready: boolean
  /** this user's changes that the server has not confirmed yet */
  pending: number
  /** whether changes that are waiting would survive this page closing: not in a second tab on the same blueprint, nor when browser storage has failed */
  kept: boolean
  /**
   * The room has as many people in it as the server will keep a stream open for, and this page is one too many. It
   * still syncs, by asking every few seconds instead of being told; it sees nobody's pointer and nobody sees its own.
   */
  crowded: boolean
}

/** Who this user is to the others: a name and a colour, chosen here and remembered in this browser. There are no accounts. */
export interface Me { name: string; color: string }

// the editor's own swatches (ui/atoms), less the two greys: a person should not be the colour of nobody
const COLORS = ['#F2903A', '#E8A33D', '#3DB87F', '#2BB5D4', '#4F7FF2', '#8F6FF2', '#E85C9C', '#E5574F']

function readMe(): Me {
  const saved = getPref<Partial<Me> | null>('me', null)
  if (saved && typeof saved.name === 'string' && saved.name.trim() && typeof saved.color === 'string' && /^#[0-9a-f]{6}$/i.test(saved.color)) return { name: saved.name.slice(0, 40), color: saved.color }
  // made up once and kept, so that a person is the same guest in every blueprint they open from this browser
  const me = { name: 'Guest ' + (100 + Math.floor(Math.random() * 900)), color: COLORS[Math.floor(Math.random() * COLORS.length)] }
  setPref('me', me)
  return me
}

interface Live {
  /** null while the open blueprint is not shared, or its session has not started yet */
  live: LiveState | null
  /** everyone else who has it open now */
  peers: Peer[]
  me: Me
  setMe: (me: Partial<Me>) => void
}

export const useLive = create<Live>((set, get) => ({
  live: null,
  peers: [],
  me: readMe(),
  setMe: (patch) => {
    const me = { ...get().me, ...patch }
    me.name = me.name.slice(0, 40)
    // an empty name is kept while it is being typed, and never stored: the next page load makes one up again
    if (me.name.trim()) setPref('me', me)
    set({ me })
  },
}))

// ---- the pointer ------------------------------------------------------------------------------------------------
// The canvas says where the pointer is on every move. With no session open that goes nowhere, and costs one comparison.

let pointerSink: ((cursor: [number, number] | null) => void) | null = null
/** For collab/session: be told where this user's pointer is. Null stops it. */
export const watchPointer = (sink: typeof pointerSink) => { pointerSink = sink }
/** Whether anybody wants to know where the pointer is: the canvas asks before working it out. */
export const pointerWanted = () => pointerSink !== null
/** Where the pointer is on the ground, in cells; null when it has left the canvas. */
export const pointAt = (cursor: [number, number] | null) => { pointerSink?.(cursor) }

// ---- sessions -----------------------------------------------------------------------------------------------------

// One after another, never two at once: a session holds this browser's saved copy of its room, and the one before it
// must have let go before the next takes it (React mounts the editor twice over in development, and one blueprint is
// often left for another in the same breath)
let chain: Promise<unknown> = Promise.resolve()

/** Start syncing the open blueprint with its room. Gives back the way to stop. The editor calls this for a blueprint that has a link. */
export function attach(docId: string, link: Link): () => void {
  let session: { close(): Promise<void> } | null = null
  let cancelled = false
  chain = chain.then(async () => {
    if (cancelled) return
    const { openSession } = await import('./session')
    if (cancelled) return
    // Somebody opening a link has an empty canvas until the room answers, and the view was set for that. When the
    // blueprint arrives it is brought into view, as one opened from the list is: at once, with nothing to watch move
    session = await openSession(docId, link, useStore, () => fitView(undefined, false))
  }).catch((e) => {
    console.error(e)
    useStore.getState().toast('Live collaboration could not start for this blueprint. It is still saved here.', 'warn')
  })
  return () => {
    cancelled = true
    chain = chain.then(() => session?.close()).catch((e) => console.error(e))
  }
}

/** Settles when every session asked for so far has opened or closed: for tests, and for leaving a room cleanly. */
export const settled = () => chain.then(() => undefined)

// ---- what a person can do -------------------------------------------------------------------------------------------

const NO_SERVER = 'This copy of the app has no sync server, so live blueprints cannot be opened or shared from it.'

/**
 * Share the blueprint with this id: make a room for it and remember the way in. The editor, which watches the table of
 * links, starts the session, and the session sends the blueprint. Throws a `SyncServerError` saying why not.
 */
export async function share(docId: string): Promise<Link> {
  if (!syncUrl()) throw new SyncServerError(NO_SERVER)
  const token = await createRoom()
  const link: Link = { room: readToken(token)!.room, token, role: 'edit', seeded: false }
  useLinks.getState().setLink(docId, link)
  return link
}

/**
 * Open a link somebody sent. Gives the id of the blueprint to show: the one already joined to that room in this
 * browser, or a new, empty one that the session fills. Throws a `SyncServerError` when the link opens nothing or the
 * server cannot be asked: a blueprint is not made for a link that may never fill it.
 */
export function join(token: string): Promise<string> {
  // One at a time for one link. Asked twice in the same breath (React runs an effect twice over in development, and a
  // link can be clicked twice), the second asker gets the first one's answer and not a second blueprint for the same room
  let going = joining.get(token)
  if (!going) {
    going = joinOnce(token).finally(() => joining.delete(token))
    joining.set(token, going)
  }
  return going
}
const joining = new Map<string, Promise<string>>()

async function joinOnce(token: string): Promise<string> {
  const t = readToken(token)
  if (!t) throw new SyncServerError('That link is not a shared blueprint. It may have been cut short.')
  if (!syncUrl()) throw new SyncServerError(NO_SERVER)
  const { links, setLink } = useLinks.getState()
  const known = docForRoom(t.room)
  if (known && loadDoc(known)) {
    // the same room again: only a link that allows more than the one in hand changes anything
    if (links[known].role === 'view' && t.role === 'edit' && (await checkToken(token)) === 'edit') setLink(known, { room: t.room, token, role: 'edit', seeded: true })
    return known
  }
  if (known) setLink(known, null)
  const role = await checkToken(token)
  if (!role) throw new SyncServerError('That link does not open a shared blueprint. It may have been cut short.')
  const doc = emptyDoc('Shared blueprint')
  if (!saveDoc(doc)) throw new SyncServerError('This browser has no room to keep a copy of the shared blueprint.')
  setLink(doc.id, { room: t.room, token, role, seeded: true })
  return doc.id
}

/**
 * Stop syncing a blueprint in this browser. It stays here as an ordinary one, as it was at that moment; the room and
 * everyone else in it are not affected. What this browser kept of the room is thrown away once its session has closed.
 */
export function leave(docId: string) {
  const { links, setLink } = useLinks.getState()
  const link = links[docId]
  if (!link) return
  setLink(docId, null)
  // After the editor has seen the link go and asked for the session to close: its close is put on the chain by an effect
  // that runs after this, so the forgetting waits a turn before it joins the queue
  setTimeout(() => {
    chain = chain.then(async () => (await import('./session')).forget(link.room)).catch((e) => console.error(e))
  }, 0)
}
