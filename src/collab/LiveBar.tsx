import { useEffect, useState } from 'react'
import { type LiveState, useLive } from './live'
import { inkOn } from './Peers'

/**
 * The top bar's word on a shared blueprint: how the sync is going, and who else is here. Nothing at all for a
 * blueprint that is not shared, which is why the bar can hold it unconditionally.
 */

/** How many faces are shown before the rest become a number. */
const FACES = 4

/** True once `on` has been true without a break for `ms`: for saying so only about something that lasts. */
function useLasting(on: boolean, ms: number): boolean {
  const [lasting, setLasting] = useState(false)
  useEffect(() => {
    if (!on) { setLasting(false); return }
    const t = setTimeout(() => setLasting(true), ms)
    return () => clearTimeout(t)
  }, [on, ms])
  return on && lasting
}

/** The few words for where a session stands, how to colour them, and the longer account for whoever hovers. */
export function describeLive(live: LiveState, slow: boolean): { text: string; tone: 'ok' | 'busy' | 'warn' | 'failed'; title: string } {
  const unsent = live.pending ? ` ${live.pending} change${live.pending === 1 ? '' : 's'} of yours ${live.pending === 1 ? 'has' : 'have'} not been sent yet.` : ''
  const held = live.pending && !live.kept ? ' They are held in this tab only: keep it open until they are.' : ''
  if (live.phase === 'unauthorized') return { text: 'Link not accepted', tone: 'failed', title: 'The sync server does not accept this link any more. Nothing is being sent or received.' + unsent }
  if (!live.ready) {
    return live.phase === 'offline'
      ? { text: 'Offline', tone: 'warn', title: 'The shared blueprint has not been fetched yet, and the sync server cannot be reached. It opens as soon as it can.' }
      : { text: 'Joining', tone: 'busy', title: 'Fetching the shared blueprint.' }
  }
  if (live.phase === 'offline') return { text: live.pending ? `Offline, ${live.pending} to send` : 'Offline', tone: 'warn', title: 'The sync server cannot be reached. You can keep working: it catches up by itself.' + unsent + held }
  if (live.crowded) return { text: 'Room is full', tone: 'warn', title: 'More people have this blueprint open than can be kept up to date at once. Your changes are sent as you make them; the others\' arrive every few seconds, and pointers are not shown.' + unsent + held }
  // a round trip takes a moment and every edit starts one: it is only worth saying when it drags on
  if (slow) return { text: 'Syncing', tone: 'busy', title: 'Exchanging changes with the sync server.' + unsent + held }
  return live.role === 'view'
    ? { text: 'Viewing live', tone: 'ok', title: 'You see every change as it is made. This link cannot change the blueprint.' }
    : { text: 'Live', tone: 'ok', title: 'Everyone with the link sees your changes as you make them, and you theirs.' }
}

const initials = (name: string) => {
  const words = name.trim().split(/\s+/).filter(Boolean)
  const letters = words.length > 1 ? words[0][0] + words[words.length - 1][0] : (words[0] ?? '?').slice(0, 2)
  return letters.toUpperCase()
}

export function LiveBar({ phone }: { phone?: boolean }) {
  const live = useLive((s) => s.live)
  const peers = useLive((s) => s.peers)
  const busy = !!live && live.ready && (live.phase === 'syncing' || live.phase === 'starting')
  const slow = useLasting(busy, 1500)
  if (!live) return null
  const { text, tone, title } = describeLive(live, slow)
  return (
    <>
      {phone
        ? <span className={'live-dot ' + tone} role="status" aria-label={text} title={title} />
        : <span className={'live-state ' + tone} role="status" title={title}><i />{text}</span>}
      {peers.length > 0 && (
        <span className="live-peers" role="group" aria-label={peers.length === 1 ? '1 other person here' : `${peers.length} other people here`}>
          {peers.slice(0, FACES).map((p) => (
            <span key={p.id} className="live-peer" style={{ background: p.color, color: inkOn(p.color) }} title={p.role === 'view' ? `${p.name} (viewing)` : p.name}>{initials(p.name)}</span>
          ))}
          {peers.length > FACES && <span className="live-peer more" title={peers.slice(FACES).map((p) => p.name).join(', ')}>+{peers.length - FACES}</span>}
        </span>
      )}
    </>
  )
}
