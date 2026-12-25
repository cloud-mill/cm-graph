import { useEffect, useState } from 'react'
import { Check, Copy, Radio } from 'lucide-react'
import { useStore } from '../core/store'
import { linkUrl, syncUrl, useLinks, viewToken } from './links'
import { leave, share, useLive } from './live'

/**
 * The live half of the share dialog: start sharing the open blueprint, hand out its two links, say who you are, and
 * stop. Drawn only in a build that has a sync server; without one the dialog is what it always was.
 */

function LinkRow({ label, hint, url, what }: { label: string; hint: string; url: string; what: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    await navigator.clipboard.writeText(url)
    setCopied(true)
    useStore.getState().toast(`${what} copied`)
    setTimeout(() => setCopied(false), 1600)
  }
  return (
    <div className="live-link">
      <div className="live-link-head"><b>{label}</b><span>{hint}</span></div>
      <div className="share-box">
        <input className="input mono" readOnly aria-label={what} value={url} onFocus={(e) => e.currentTarget.select()} />
        <button className="btn" onClick={copy} aria-label={`Copy ${what.toLowerCase()}`}>{copied ? <Check size={14} /> : <Copy size={14} />}{copied ? 'Copied' : 'Copy'}</button>
      </div>
    </div>
  )
}

export function LiveShare({ docId }: { docId: string }) {
  const link = useLinks((s) => s.links[docId])
  const peers = useLive((s) => s.peers)
  const me = useLive((s) => s.me)
  const [starting, setStarting] = useState(false)
  const [problem, setProblem] = useState('')
  const [view, setView] = useState<string | null>(null)
  const token = link?.token
  // the viewing link follows from the editing one, by a sum the browser does off the main thread
  useEffect(() => {
    let live = true
    setView(null)
    if (token) viewToken(token).then((t) => { if (live) setView(t) })
    return () => { live = false }
  }, [token])
  if (!syncUrl()) return null

  const start = async () => {
    setStarting(true)
    setProblem('')
    try {
      await share(docId)
    } catch (e) {
      setProblem(e instanceof Error ? e.message : 'This blueprint could not be shared.')
    } finally {
      setStarting(false)
    }
  }

  if (!link) return (
    <section className="live-share" aria-label="Work on it together">
      <h3><Radio size={14} />Work on it together</h3>
      <p className="fine left">
        Everyone with the live link works on this one blueprint and sees each other's changes as they are made. For that it is
        kept on the sync server, and anyone who has the link can open it. No account is needed.
      </p>
      <button className="btn" onClick={start} disabled={starting}>{starting ? 'Starting' : 'Start a live session'}</button>
      {problem && <p className="fine left live-problem" role="alert">{problem}</p>}
    </section>
  )

  const others = peers.length === 0 ? 'Nobody else is here yet.' : peers.length === 1 ? `${peers[0].name} is here now.` : `${peers.length} other people are here now.`
  return (
    <section className="live-share" aria-label="Work on it together">
      <h3><Radio size={14} />Work on it together</h3>
      {link.role === 'edit'
        ? <>
            <LinkRow label="Can edit" hint="Works on this blueprint with you" url={linkUrl(link.token)} what="Editing link" />
            {view && <LinkRow label="Can view" hint="Watches it change, and cannot change it" url={linkUrl(view)} what="Viewing link" />}
          </>
        : <LinkRow label="Can view" hint="This is the link you opened: it cannot change the blueprint" url={linkUrl(link.token)} what="Viewing link" />}
      <label className="live-me">
        <span>Your name, as the others see it</span>
        <input className="input" value={me.name} maxLength={40} spellCheck={false} onChange={(e) => useLive.getState().setMe({ name: e.target.value })} />
      </label>
      <div className="live-foot">
        <span className="fine left">{others}</span>
        <button className="btn ghost" onClick={() => { leave(docId); useStore.getState().toast('This blueprint is no longer synced here. The others are not affected.') }}>
          {link.role === 'edit' ? 'Stop syncing here' : 'Leave'}
        </button>
      </div>
    </section>
  )
}
