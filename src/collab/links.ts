import { create } from 'zustand'

/**
 * Which blueprints in this browser are shared, and the way in to each: what `collab/session` opens, what the share
 * dialog shows, and the few calls to the sync server that are made before there is a session at all (making a room,
 * asking what a link opens).
 *
 * A shared blueprint is a room on the sync server (`server/`). There are no accounts: whoever holds a room's link may
 * use it. A link carries a token of the form `<room>.<e|v><secret>`, where `e` may edit and `v` may only look.
 *
 * What is kept here is a table from the id a blueprint has in this browser to the token it was shared or joined with,
 * in browser storage next to the blueprints themselves. The token is as private as the blueprint: anybody who can
 * read one out of this browser's storage could read the other.
 *
 * Small on purpose: this is the part of collaboration every screen carries. The replica, the binding and the
 * presence channel are in `collab/session`, which is only fetched for a blueprint that is shared.
 */

export type Role = 'edit' | 'view'

export interface Link {
  room: string
  token: string
  role: Role
  /**
   * False while this browser still owes the room its first copy of the blueprint: it made the room and has not yet
   * got everything safely on its way. Until then the blueprint here is the one that is true, and after it the room's is.
   */
  seeded: boolean
}

/** Where the sync server is, without a trailing slash. Empty when this build has none, and then nothing here is offered. */
export const syncUrl = (): string => String(import.meta.env.VITE_SYNC_URL ?? '').replace(/\/+$/, '')

const TOKEN = /^([0-9a-f]{32})\.([ev])([0-9a-f]{48})$/

/** The room and role a token names, or null if it is not a token. What it really opens is the server's to say. */
export function readToken(token: string): { room: string; role: Role; secret: string } | null {
  const m = TOKEN.exec(token)
  return m ? { room: m[1], role: m[2] === 'e' ? 'edit' : 'view', secret: m[3] } : null
}

/**
 * The viewing token of the room an editing token opens. The server makes the viewing secret from the editing one
 * (`view_secret` in server/src/rooms.rs), so that anyone who may edit can also hand out the link that may only look:
 * the first 48 hex digits of SHA-256("view-of:" + room + ":" + secret). Null for anything but an editing token, and
 * where the browser will not do the sum (a page that is not served securely has no `crypto.subtle`).
 */
export async function viewToken(token: string): Promise<string | null> {
  const t = readToken(token)
  if (!t || t.role !== 'edit' || !globalThis.crypto?.subtle) return null
  const sum = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`view-of:${t.room}:${t.secret}`))
  const hex = Array.from(new Uint8Array(sum), (b) => b.toString(16).padStart(2, '0')).join('')
  return `${t.room}.v${hex.slice(0, 48)}`
}

/** The address that opens a shared blueprint in this app: the token is in the fragment, which browsers do not send to any server. */
export const linkUrl = (token: string): string => `${location.origin}${location.pathname}#/c/${token}`

// ---- the table ------------------------------------------------------------------------------------------------

// the same prefix as every other key the app keeps (core/storage)
const KEY = 'stratum:links'

function readLinks(): Record<string, Link> {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
    const out: Record<string, Link> = {}
    for (const id in v) {
      const t = typeof v[id]?.token === 'string' ? readToken(v[id].token) : null
      // what the token says, not what was written beside it: storage can be edited by hand
      if (t) out[id] = { room: t.room, token: v[id].token, role: t.role, seeded: v[id].seeded !== false }
    }
    return out
  } catch {
    return {}
  }
}

interface Links {
  /** by the id the blueprint has in this browser */
  links: Record<string, Link>
  /** Share, join, or (with null) stop: the table in storage is written at the same time */
  setLink: (docId: string, link: Link | null) => void
}

export const useLinks = create<Links>((set, get) => ({
  links: readLinks(),
  setLink: (docId, link) => {
    const links = { ...get().links }
    if (link) links[docId] = link
    else delete links[docId]
    // storage that is full or blocked: the blueprint stays shared for as long as this page is open
    try { localStorage.setItem(KEY, JSON.stringify(links)) } catch { /* nothing to be done */ }
    set({ links })
  },
}))

/** The blueprint in this browser that is already joined to a room, if any: opening its link again opens it, and does not make another. */
export const docForRoom = (room: string): string | null => {
  const { links } = useLinks.getState()
  for (const id in links) if (links[id].room === room) return id
  return null
}

// ---- the sync server, before there is a session -----------------------------------------------------------------

/** Why a call to the sync server did not give what was asked: said to the user as it is. */
export class SyncServerError extends Error {
  override name = 'SyncServerError'
}

const request = async (path: string, init: RequestInit): Promise<Response> => {
  try {
    return await fetch(syncUrl() + path, { ...init, cache: 'no-store' })
  } catch {
    throw new SyncServerError('Could not reach the sync server. Check the connection and try again.')
  }
}

/** Make a room. Gives its editing token: the viewing one follows from it (`viewToken`). */
export async function createRoom(): Promise<string> {
  const res = await request('/v1/rooms', { method: 'POST' })
  if (res.status === 429) throw new SyncServerError('Too many blueprints shared from here in a short while. Try again in a minute.')
  if (res.status === 507) throw new SyncServerError('The sync server is out of space. Nothing new can be shared for now.')
  const body = res.ok ? await res.json().catch(() => null) : null
  const token = typeof body?.edit === 'string' ? body.edit : ''
  if (readToken(token)?.role !== 'edit') throw new SyncServerError('The sync server could not share this blueprint. Try again later.')
  return token
}

/** What the server says a token opens: its role there, or null if it opens nothing (a link that was mistyped or cut short). */
export async function checkToken(token: string): Promise<Role | null> {
  if (!readToken(token)) return null
  const res = await request('/v1/room', { headers: { Authorization: `Bearer ${token}` } })
  if (res.status === 401) return null
  const body = res.ok ? await res.json().catch(() => null) : null
  if (body?.role !== 'edit' && body?.role !== 'view') throw new SyncServerError('The sync server did not answer as expected. Try again later.')
  return body.role
}
