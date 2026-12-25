import type { Role } from './links'

/**
 * Who else has the blueprint open, where their pointer is and what they have selected.
 *
 * None of this is part of the blueprint and none of it is kept: it travels beside the sync, on the same stream from
 * the server (server/src/presence.rs), and is forgotten when its owner leaves. Positions are ground cells, so they
 * mean the same whatever each person's camera is doing.
 *
 * This class is the logic alone: what to send and when, and what to make of what arrives. It is given the way to
 * send (`send`) and is handed each message from the stream (`receive`); collab/session does both.
 */

/** What one person says about themselves. */
export interface PeerState {
  name: string
  color: string
  /** where their pointer is on the ground, in cells; null when it is not over the canvas */
  cursor: [number, number] | null
  /** ids of what they have selected */
  selection: string[]
}

export interface Peer extends PeerState {
  /** the server's name for them in this room: not their key, and different in every room */
  id: string
  role: Role
}

/** A pointer on the move is sent at most this often, in ms: often enough to follow by eye, far below what a stream of pointer events would ask. */
export const SEND_EVERY = 70
/** Said again this often, in ms, with nothing new to say: it is how the server and the others know this page is still here. */
export const REPEAT_EVERY = 15_000
/** Someone not heard from for this long, in ms, is taken to have gone, whatever the server last said. Three repeats missed. */
export const GONE_AFTER = 48_000
/** The most of a selection that is sent: the others are shown what is selected, and past this many it is "a lot". */
const MOST_SELECTED = 60

const text = (v: unknown, most: number) => (typeof v === 'string' ? v.slice(0, most) : '')

/** What a peer said, made safe to draw: anyone with the link can say anything. Null if it is not a state at all. */
export function readState(v: unknown): PeerState | null {
  if (!v || typeof v !== 'object') return null
  const s = v as Record<string, unknown>
  const c = s.cursor
  const cursor = Array.isArray(c) && c.length === 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]) ? [c[0], c[1]] as [number, number] : null
  return {
    name: text(s.name, 40).trim() || 'Someone',
    // a colour is put straight into the page: only a plain hex colour is let through
    color: typeof s.color === 'string' && /^#[0-9a-f]{6}$/i.test(s.color) ? s.color : '#8792A8',
    cursor,
    selection: Array.isArray(s.selection) ? s.selection.filter((id): id is string => typeof id === 'string' && id.length <= 128).slice(0, MOST_SELECTED) : [],
  }
}

const sameState = (a: PeerState, b: PeerState) =>
  a.name === b.name && a.color === b.color && a.cursor?.[0] === b.cursor?.[0] && a.cursor?.[1] === b.cursor?.[1]
  && a.selection.length === b.selection.length && a.selection.every((id, i) => id === b.selection[i])

export interface PresenceOptions {
  me: PeerState
  /** Say `state` to the room. May fail: presence is never worth an error, and the next word replaces it anyway */
  send: (state: PeerState) => Promise<unknown>
  /** Given everyone else, each time that changes */
  onPeers: (peers: Peer[]) => void
}

export class Presence {
  private me: PeerState
  /** this page's own id in the room, once the server has said it: what arrives under it is an echo */
  private you: string | null = null
  private peers = new Map<string, Peer & { heard: number }>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private tick: ReturnType<typeof setInterval> | undefined
  private sending = false
  private owed = false
  private sentAt = -Infinity
  private stopped = false

  constructor(private readonly options: PresenceOptions) {
    this.me = { ...options.me, selection: options.me.selection.slice(0, MOST_SELECTED) }
    // one clock for both: saying it again, and noticing who has stopped saying theirs
    this.tick = setInterval(() => {
      if (this.you && Date.now() - this.sentAt >= REPEAT_EVERY) this.say()
      this.forget()
    }, 5000)
  }

  /** Change what this page says about itself. Sent soon, not at once: a pointer on the move changes it many times a frame. */
  set(patch: Partial<PeerState>) {
    const next = { ...this.me, ...patch }
    next.selection = next.selection.slice(0, MOST_SELECTED)
    if (sameState(next, this.me)) return
    this.me = next
    this.say()
  }

  /** Say it all again now: for a page that has been in the background, where the browser lets its clock run slow and the others may have given it up. */
  again() {
    this.sentAt = -Infinity
    this.say()
  }

  /** A message from the server's stream that is not Conflux's: the roster, somebody's word, or somebody leaving. Anything else is passed over. */
  receive(message: unknown) {
    if (this.stopped || !message || typeof message !== 'object') return
    const m = message as Record<string, unknown>
    if (m.type === 'roster' && typeof m.you === 'string') {
      // The stream has (re)opened, and this is everyone as of now. The server may not have this page's word any more, so it is said again
      this.you = m.you
      this.peers.clear()
      for (const p of Array.isArray(m.peers) ? m.peers : []) this.heard(p)
      this.publish()
      this.sentAt = -Infinity
      this.say()
    } else if (m.type === 'presence') {
      if (this.heard(m)) this.publish()
    } else if (m.type === 'left' && typeof m.id === 'string') {
      if (this.peers.delete(m.id)) this.publish()
    }
  }

  stop() {
    this.stopped = true
    clearTimeout(this.timer)
    clearInterval(this.tick)
    this.peers.clear()
  }

  private heard(v: unknown): boolean {
    if (!v || typeof v !== 'object') return false
    const p = v as Record<string, unknown>
    const state = readState(p.state)
    if (typeof p.id !== 'string' || p.id === this.you || !state) return false
    this.peers.set(p.id, { ...state, id: p.id, role: p.role === 'view' ? 'view' : 'edit', heard: Date.now() })
    return true
  }

  private forget() {
    const now = Date.now()
    let any = false
    for (const [id, p] of this.peers) if (now - p.heard > GONE_AFTER) { this.peers.delete(id); any = true }
    if (any) this.publish()
  }

  /** In the order they came to be known, which a `Map` keeps: nobody's place on the bar moves when somebody else's pointer does. */
  private publish() {
    this.options.onPeers([...this.peers.values()].map(({ heard: _heard, ...peer }) => peer))
  }

  /** Send what there is to say, unless it was only just said or is being said now: then once more, as soon as it may be. */
  private say() {
    // nothing is said until the stream is open: the server keeps nobody's word who is not connected
    if (this.stopped || !this.you) return
    this.owed = true
    if (this.sending || this.timer !== undefined) return
    const wait = Math.max(0, SEND_EVERY - (Date.now() - this.sentAt))
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.owed = false
      this.sending = true
      this.sentAt = Date.now()
      this.options.send(this.me).catch(() => { /* lost: the next one says it all again */ }).finally(() => {
        this.sending = false
        if (this.owed) this.say()
      })
    }, wait)
  }
}
