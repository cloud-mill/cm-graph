import { isCarrying, onSetDown } from '../core/carry'
import type { Doc } from '../core/types'
import type { Replica } from '../sync/api'
import { type Change, COLLECTIONS, KINDS, META, META_ID, merged, metaFields, rebaser, same, shownFor, writesBetween, writesFor } from './records'

/**
 * Keeps the open blueprint and a replica of the shared one the same.
 *
 * There are two copies of the truth and each has its own way of changing. The store holds the blueprint the editor
 * draws and edits; the replica holds the shared records, and takes in what the others do. This sits between them and
 * does two things:
 *
 *  - When the blueprint in the store changes (an edit, an undo, a redo), it works out what changed and writes that to
 *    the replica, field by field (`writesBetween`).
 *  - When the replica says records changed underneath, it works out what that does to the blueprint and has the store
 *    take it in (`absorb`), undo history included.
 *
 * What makes that safe is `settled`: the blueprint as this last left it, which is what store and replica both showed
 * at that moment. A change in the store is measured against it, so nothing the others did is ever mistaken for
 * something this user did and written back; a change in the replica is measured against it too, record by record, so
 * what arrives is always what is new, however many times a record is looked at. Nothing is read from the events the
 * replica sends but which records to look at.
 *
 * Both ways are done at once and in full, in the order things happen. The one time the others' changes wait is while
 * something is in the hand on the canvas (core/carry): they are noted, and taken in when it is set down.
 */

/** What this needs of the editor's store. The real one (core/store) fits; so does a second copy of it in a test. */
export interface DocStore {
  getState(): { doc: Doc; absorb: (doc: Doc, rebase: (d: Doc) => Doc) => void }
  setState(patch: { readOnly: boolean }): void
  subscribe(listener: (state: { doc: Doc }, prev: { doc: Doc }) => void): () => void
}

export interface BindingOptions {
  /** false for the viewing end: nothing is written to the replica, and the store is told the blueprint cannot be edited */
  canWrite: boolean
  /**
   * The blueprint in the store is the one being shared for the first time: everything in it is sent. Otherwise the
   * replica is what is true and the blueprint is made to match it.
   */
  seed?: boolean
  /** told once, when the blueprint first matches the replica: from then on it may be edited */
  onReady?: () => void
  /**
   * Told once, if the blueprint had nothing on it when this began and what the room holds has now been put on it: the
   * first sight of it, and worth bringing into view. Never for the one who starts a session, who is looking at it
   * already, and never once this user has put something there themselves: the view is theirs by then.
   */
  onArrive?: () => void
}

/** Nothing on it yet. (A line needs two components, so a blueprint without components has no lines either.) */
const blank = (doc: Doc) => !doc.nodes.length && !doc.areas.length && !doc.labels.length

const key = (collection: string, id: string) => collection + '\n' + id

export class Binding {
  /** the blueprint as store and replica last agreed on it */
  private settled: Doc
  /** records the replica says changed and that have not been looked at yet */
  private dirty = new Map<string, { collection: string; id: string }>()
  /** false until the replica has something to say: a replica that has never heard from the server knows nothing, and an empty blueprint is not what it means */
  private ready = false
  /** nothing has been on the blueprint since this began: what the room holds has yet to be seen here */
  private unseen = false
  private stops: (() => void)[] = []
  private readonly docId: string

  constructor(private readonly store: DocStore, private readonly replica: Replica, private readonly options: BindingOptions) {
    this.settled = store.getState().doc
    this.docId = this.settled.id
  }

  /** Whether the blueprint has been matched to the replica yet. */
  get isReady() { return this.ready }

  start() {
    const { store, replica, options } = this
    this.stops.push(
      store.subscribe((state, prev) => { if (state.doc !== prev.doc) this.pushLocal(state.doc) }),
      replica.subscribe((event) => {
        if (event.type === 'changed') for (const c of event.changes) this.dirty.set(key(c.collection, c.id), { collection: c.collection, id: c.id })
        // the first word from the server, even if it is that there is nothing: the replica now knows what the shared blueprint holds
        if (!this.ready) { if (replica.status().generation > 0) this.begin() }
        else if (event.type === 'changed') this.pullRemote()
      }),
      onSetDown(() => this.pullRemote()),
    )
    this.unseen = blank(this.settled) && !(options.seed && options.canWrite)
    if (options.seed && options.canWrite) {
      // Sent as it stands: this blueprint is what the room starts from. Then matched like any other, for the case that
      // this is a second try (the first was closed before it got through) and somebody with the link has added to the
      // room meanwhile: what they made is taken in beside it
      replica.write(writesFor(this.settled))
      this.begin()
    } else if (replica.status().generation > 0) this.begin()
    // nothing may be edited until then: an edit to a record this replica has not got yet would be an edit to nothing
    else store.setState({ readOnly: true })
  }

  stop() {
    for (const stop of this.stops.splice(0)) stop()
    this.dirty.clear()
  }

  /** The replica knows the shared blueprint: make the open one match it, whatever it held, and let it be edited. */
  private begin() {
    this.ready = true
    const doc = this.store.getState().doc
    this.settled = doc
    for (const collection of COLLECTIONS) for (const r of this.replica.list(collection)) this.dirty.set(key(collection, r.id), { collection, id: r.id })
    // and what the open blueprint shows that the replica has not got: it goes
    for (const kind of KINDS) for (const item of doc[kind]) this.dirty.set(key(kind, item.id), { collection: kind, id: item.id })
    this.dirty.set(key(META, META_ID), { collection: META, id: META_ID })
    this.store.setState({ readOnly: !this.options.canWrite })
    this.pullRemote(true)
    this.options.onReady?.()
  }

  /** The store's blueprint changed: write what changed to the replica. */
  private pushLocal(doc: Doc) {
    // another blueprint altogether (the editor is on its way somewhere else): not this binding's to speak for
    if (doc.id !== this.docId) return
    const from = this.settled
    this.settled = doc
    // (what arrives from the room comes this way too, on its way into the store, but `pullRemote` has spoken for it by then)
    if (this.unseen && !blank(doc)) this.unseen = false
    if (!this.ready || !this.options.canWrite) return
    const writes = writesBetween(from, doc)
    // The one record a patch could miss: a blueprint shared by an older build may have none for the blueprint itself
    const meta = writes.findIndex((w) => w.collection === META)
    if (meta >= 0 && !this.replica.get(META, META_ID)) writes[meta] = { kind: 'put', collection: META, id: META_ID, data: metaFields(doc) }
    if (writes.length) this.replica.write(writes)
    // A component that is back (an undo put it there) may be the missing end of lines the room has held on to: ones
    // somebody else drew to it, which this blueprint has never shown. They are looked at again, now that they can be drawn
    if (doc.nodes !== from.nodes) {
      const had = new Set<string>()
      for (const n of from.nodes) had.add(n.id)
      if (doc.nodes.some((n) => !had.has(n.id))) {
        const drawn = new Set<string>()
        for (const e of doc.edges) drawn.add(e.id)
        for (const r of this.replica.list('edges')) if (!drawn.has(r.id)) this.dirty.set(key('edges', r.id), { collection: 'edges', id: r.id })
        this.pullRemote()
      }
    }
  }

  /** The replica's records changed: take what changed into the store's blueprint. `now`: even with something in the hand. */
  private pullRemote(now = false) {
    if (!this.ready || !this.dirty.size || (!now && isCarrying())) return
    const doc = this.store.getState().doc
    if (doc.id !== this.docId) { this.dirty.clear(); return }
    const index = {}
    const changes: Change[] = []
    for (const { collection, id } of this.dirty.values()) {
      const before = shownFor(doc, index, collection, id)
      const after = this.replica.get(collection, id) ?? null
      // the one record of the blueprint itself is never "not there" for a blueprint that is open
      if (collection === META && !after) continue
      if (before === after || (before && after && same(before, after))) continue
      changes.push({ collection, id, before, after })
    }
    this.dirty.clear()
    if (!changes.length) return
    const next = merged(doc, changes, () => this.replica.list('edges'))
    if (next === doc) return
    // Agreed on before the store is told, and that is what keeps the others' work from coming back as this user's: when the
    // store announces the new blueprint, all `pushLocal` finds different is what the store itself added on the way in
    // (the paths it planned for lines whose ends moved), and that is this user's to send
    this.settled = next
    const arrived = this.unseen && !blank(next)
    if (arrived) this.unseen = false
    this.store.getState().absorb(next, rebaser(changes))
    if (arrived) this.options.onArrive?.()
  }
}
