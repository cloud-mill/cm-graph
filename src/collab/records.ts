import { coerceArea, coerceEdge, coerceLabel, coerceNode } from '../core/storage'
import type { AreaT, Doc, EdgeT, LabelT, NodeT } from '../core/types'
import type { Fields, Json, Write } from '../sync/api'

/**
 * A shared blueprint as records: what is kept in sync is not the blueprint as one document but each thing in it as a
 * record of its own, so that two people working on different things, or on different properties of the same thing,
 * never get in each other's way.
 *
 * There are five collections: `nodes`, `edges`, `areas` and `labels` hold one record per component, connection, area
 * and label, under the item's own id; `meta` holds one record, `doc`, for what belongs to the blueprint itself.
 *
 * Records are merged field by field (a field is a top-level key, and the later change to a field wins), so what is
 * made a field decides what two people can change at once without one of them losing:
 *
 *  - Each plain property is a field of its own: a name, a colour, a line's label.
 *  - A component's settings are a field each (`p:<setting>`), so one person can change the instance type while
 *    another changes the count.
 *  - What only makes sense together is one field, replaced whole. A position is `at` and an area's rectangle is `box`:
 *    two moves at once end where one of them put it, never at one's x and the other's y. A connection's ends, sides
 *    and hand-made track are `path`: a track laid between two components means nothing between two others.
 *  - A connection's planned path (`plan`) is a field apart from `path`. It carries a key saying what it was planned
 *    for, so one that no longer fits is recognised and planned again wherever it lands (see `withPlans` in core/router).
 *
 * Everything here is pure: blueprints and records in, blueprints and changes out. Deciding when to run it, and
 * against which replica, is collab/binding.
 */

export const KINDS = ['nodes', 'edges', 'areas', 'labels'] as const
export type Kind = (typeof KINDS)[number]
export const META = 'meta'
export const META_ID = 'doc'
/** Every collection of a shared blueprint. The sync server takes these and no others (server/src/rules.rs). */
export const COLLECTIONS = [META, ...KINDS] as const

type Item = NodeT | EdgeT | AreaT | LabelT
/** What separates the settings of a component from its own properties among a record's fields. */
const PROP = 'p:'

// ---- from a blueprint to records ------------------------------------------------------------------------------

/** A value as it will be stored: what cannot be written as JSON is left out, as it would be on the way to a file. */
const json = (v: unknown): Json | undefined => {
  if (v === undefined || typeof v === 'function' || typeof v === 'symbol') return undefined
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  return JSON.parse(JSON.stringify(v)) as Json
}
/** Only what is there: a property that is not set is a field that is absent, not one holding nothing. */
const fields = (entries: Record<string, unknown>): Fields => {
  const out: Fields = {}
  for (const k in entries) { const v = json(entries[k]); if (v !== undefined) out[k] = v }
  return out
}

export function nodeFields(n: NodeT): Fields {
  const settings: Record<string, unknown> = {}
  for (const k in n.props) settings[PROP + k] = n.props[k]
  return fields({ type: n.type, at: [n.x, n.y], name: n.name, color: n.color, notes: n.notes, link: n.link, scale: n.scale, ...settings })
}

export function edgeFields(e: EdgeT): Fields {
  const path = fields({ from: e.from, to: e.to, fromSide: e.fromSide, toSide: e.toSide, shape: e.shape, runs: e.runs, fromAt: e.fromAt, toAt: e.toAt, via: e.via })
  return fields({ path, plan: e.plan, label: e.label, color: e.color, style: e.style, arrow: e.arrow, width: e.width, kind: e.kind, protocol: e.protocol, port: e.port, origin: e.origin })
}

export const areaFields = (a: AreaT): Fields => fields({ box: [a.x, a.y, a.w, a.d], name: a.name, color: a.color, kind: a.kind })

export const labelFields = (l: LabelT): Fields => fields({ at: [l.x, l.y], text: l.text, size: l.size, color: l.color, dir: l.dir })

/**
 * What belongs to the blueprint itself. Its id and its two dates do not: every copy has an id of its own in the
 * browser that holds it, and the dates say when that copy was made and last touched.
 */
export const metaFields = (d: Doc): Fields => fields({ name: d.name, region: d.region })

/** The properties of a `Doc` this module accounts for. A test holds it against `emptyDoc`, so a new one cannot be added and quietly never shared. */
export const DOC_KEYS = ['id', 'name', 'region', 'nodes', 'edges', 'areas', 'labels', 'createdAt', 'updatedAt'] as const

const FIELDS_OF: { [K in Kind]: (item: any) => Fields } = { nodes: nodeFields, edges: edgeFields, areas: areaFields, labels: labelFields }
export const fieldsOf = (kind: Kind, item: Item): Fields => FIELDS_OF[kind](item)

// ---- from records to a blueprint ------------------------------------------------------------------------------
// A record is somebody else's data until it has been through the same repair as a file or a link (core/storage): the
// rest of the app trusts what is in a blueprint, and a collaborator's browser may be an older build, or not this app at all.

const isObj = (v: Json | undefined): v is { [key: string]: Json } => !!v && typeof v === 'object' && !Array.isArray(v)
const pair = (v: Json | undefined): [unknown, unknown] => (Array.isArray(v) ? [v[0], v[1]] : [undefined, undefined])

export function nodeOf(id: string, f: Fields): NodeT | null {
  const [x, y] = pair(f.at)
  const props: Record<string, unknown> = {}
  for (const k in f) if (k.startsWith(PROP)) props[k.slice(PROP.length)] = f[k]
  return coerceNode({ ...f, x, y, props }, id)
}

/** Null when the record does not say which two components it joins: there is nothing to draw, and nothing to repair it with. */
export function edgeOf(id: string, f: Fields): EdgeT | null {
  const path = f.path
  if (!isObj(path) || typeof path.from !== 'string' || typeof path.to !== 'string') return null
  const e = coerceEdge({ ...f, ...path }, id)
  // a line with a track of its own never carries a plan (core/types): two changes made apart could leave it with both
  if (e.plan && (e.shape || e.runs || e.via?.length)) { const { plan: _stale, ...rest } = e; return rest }
  return e
}

export function areaOf(id: string, f: Fields): AreaT {
  const box = Array.isArray(f.box) ? f.box : []
  return coerceArea({ ...f, x: box[0], y: box[1], w: box[2], d: box[3] }, id)
}

export function labelOf(id: string, f: Fields): LabelT {
  const [x, y] = pair(f.at)
  return coerceLabel({ ...f, x, y }, id)
}

const ITEM_OF: { [K in Kind]: (id: string, f: Fields) => Item | null } = { nodes: nodeOf, edges: edgeOf, areas: areaOf, labels: labelOf }
export const itemOf = (kind: Kind, id: string, f: Fields): Item | null => ITEM_OF[kind](id, f)

// ---- telling two versions apart -------------------------------------------------------------------------------

/** Whether two stored values are the same value. Key order does not count; an absent key and no key are the same. */
export function same(a: Json | undefined, b: Json | undefined): boolean {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!same(a[i], b[i])) return false
    return true
  }
  const ka = Object.keys(a)
  if (ka.length !== Object.keys(b).length) return false
  for (const k of ka) if (!(k in b) || !same(a[k], b[k])) return false
  return true
}

/** What has to be set and what removed to turn the fields `from` into the fields `to`. Null when they are the same. */
export function fieldChanges(from: Fields, to: Fields): { set: Fields; remove: string[] } | null {
  const set: Fields = {}, remove: string[] = []
  for (const k in to) if (!same(from[k], to[k])) set[k] = to[k]
  for (const k in from) if (!(k in to)) remove.push(k)
  return Object.keys(set).length || remove.length ? { set, remove } : null
}

const byId = <T extends { id: string }>(list: readonly T[]) => { const m = new Map<string, T>(); for (const v of list) m.set(v.id, v); return m }

/**
 * The local changes that turn one blueprint into another, as writes to a replica: a `put` for each thing that is new,
 * a `delete` for each that has gone, and for each that changed a `patch` naming only the fields that did. That last
 * part is the point. A patch leaves every other field of the record to whoever changed it last, so writing back a
 * blueprint this user has had open for an hour does not write back the hour-old copy of everything they did not touch.
 *
 * Lists that are the same object are not looked into, nor are items that are: a blueprint in the store is never
 * changed in place (core/store), so what is untouched is found by identity, and an edit costs what it changed.
 */
export function writesBetween(from: Doc, to: Doc): Write[] {
  const out: Write[] = []
  for (const kind of KINDS) {
    const a = from[kind] as Item[], b = to[kind] as Item[]
    if (a === b) continue
    const before = byId(a), after = new Set<string>()
    for (const item of b) {
      after.add(item.id)
      const was = before.get(item.id)
      if (was === item) continue
      if (!was) { out.push({ kind: 'put', collection: kind, id: item.id, data: fieldsOf(kind, item) }); continue }
      const changed = fieldChanges(fieldsOf(kind, was), fieldsOf(kind, item))
      if (changed) out.push({ kind: 'patch', collection: kind, id: item.id, ...changed })
    }
    for (const item of a) if (!after.has(item.id)) out.push({ kind: 'delete', collection: kind, id: item.id })
  }
  const meta = fieldChanges(metaFields(from), metaFields(to))
  if (meta) out.push({ kind: 'patch', collection: META, id: META_ID, ...meta })
  return out
}

/** Everything in a blueprint, as the writes that would make it from nothing: what the first person to share it sends. */
export function writesFor(doc: Doc): Write[] {
  const out: Write[] = [{ kind: 'put', collection: META, id: META_ID, data: metaFields(doc) }]
  for (const kind of KINDS) for (const item of doc[kind] as Item[]) out.push({ kind: 'put', collection: kind, id: item.id, data: fieldsOf(kind, item) })
  return out
}

// ---- taking in what somebody else did -------------------------------------------------------------------------

/**
 * One record as it changed under a blueprint: the fields the blueprint was showing for it (`before`) and the fields
 * the replica has for it now (`after`). Null on either side is "not there".
 */
export interface Change { collection: string; id: string; before: Fields | null; after: Fields | null }

/** What a blueprint is showing for one record, as fields; null when it is showing nothing for it. */
export function shownFor(doc: Doc, index: Partial<Record<Kind, Map<string, Item>>>, collection: string, id: string): Fields | null {
  if (collection === META) return id === META_ID ? metaFields(doc) : null
  if (!(KINDS as readonly string[]).includes(collection)) return null
  const kind = collection as Kind
  const item = (index[kind] ??= byId(doc[kind] as Item[])).get(id)
  return item ? fieldsOf(kind, item) : null
}

/**
 * Make the same changes to a blueprint as it stood at another time: one of the undo steps of the blueprint they were
 * made to. Field by field, so that what this user did in between is kept and only what the others changed is brought in:
 *
 *  - a record that is gone is taken out, if it is there;
 *  - a record that is new is put in, if it is not there. If it is (this user deleted it in a later step, and somebody
 *    has since brought it back), it becomes what they made it, so that undoing does not put the old one over theirs;
 *  - of a record that changed, the fields that changed are set, if the record is there at all.
 *
 * Nothing else is looked at. In particular a connection is kept when the component at one end of it is taken out: an
 * undo step is put back through `sound` (core/store), which leaves such a line out for as long as it has no end, and
 * the component may yet come back.
 *
 * The result of one call is kept and given again for the same list, because undo steps share most of their lists.
 */
export function rebaser(changes: Change[]): (doc: Doc) => Doc {
  const by: Partial<Record<Kind, Change[]>> = {}
  let meta: Change | undefined
  for (const c of changes) {
    if (c.collection === META) { if (c.id === META_ID) meta = c }
    else if ((KINDS as readonly string[]).includes(c.collection)) (by[c.collection as Kind] ??= []).push(c)
  }
  const done = new WeakMap<object, Item[]>()
  const list = (kind: Kind, items: Item[], cs: Change[]): Item[] => {
    const was = done.get(items)
    if (was) return was
    const at = new Map<string, number>()
    items.forEach((item, i) => at.set(item.id, i))
    let out: (Item | null)[] | null = null
    const added: Item[] = []
    for (const c of cs) {
      const i = at.get(c.id)
      if (!c.after) { if (i !== undefined) (out ??= [...items])[i] = null; continue }
      if (i === undefined) {
        // Only what is new to the blueprint it was made to. A thing that was there and changed is missing from this step for
        // a reason of this user's own (they made it after this step, or delete it in this one), and that is left to stand
        const made = c.before ? null : itemOf(kind, c.id, c.after)
        if (made) added.push(made)
        continue
      }
      const mine = fieldsOf(kind, items[i])
      const delta = c.before ? fieldChanges(c.before, c.after) : { set: c.after, remove: Object.keys(mine).filter((k) => !(k in c.after!)) }
      if (!delta) continue
      const next: Fields = { ...mine, ...delta.set }
      for (const k of delta.remove) delete next[k]
      // what cannot be drawn (a record somebody damaged) is left as this step had it
      const made = itemOf(kind, c.id, next)
      // and so is what comes to the same thing once it has been read: a field this build does not know changes nothing it can show
      if (made && fieldChanges(mine, fieldsOf(kind, made))) (out ??= [...items])[i] = made
    }
    const result = out || added.length ? [...(out ?? items).filter((v): v is Item => v !== null), ...added] : items
    done.set(items, result)
    return result
  }
  return (doc) => {
    let next = doc
    for (const kind of KINDS) {
      const cs = by[kind]
      if (!cs) continue
      const made = list(kind, doc[kind] as Item[], cs)
      if (made !== doc[kind]) next = { ...next, [kind]: made }
    }
    if (meta?.after) {
      const delta = fieldChanges(meta.before ?? {}, meta.after)
      const name = delta?.set.name, region = delta?.set.region
      if (typeof name === 'string' && name !== next.name) next = { ...next, name }
      if (typeof region === 'string' && region !== next.region) next = { ...next, region }
    }
    return next
  }
}

/**
 * The open blueprint with the others' changes in it. It starts as `rebaser` would leave it, and is then made whole,
 * which an undo step need not be but the blueprint on screen must: a connection is in it only while both the
 * components it joins are. One that loses an end is left out (its record stays in the replica, and it is back the
 * moment the component is); `edges` gives every connection the replica holds, for finding the ones that a component
 * which has just appeared brings back with it.
 */
export function merged(doc: Doc, changes: Change[], edges: () => { id: string; data: Fields }[]): Doc {
  let next = rebaser(changes)(doc)
  const nodes = new Set<string>()
  for (const n of next.nodes) nodes.add(n.id)
  const whole = (e: EdgeT) => nodes.has(e.from) && nodes.has(e.to) && e.from !== e.to
  let lines = next.edges.every(whole) ? next.edges : next.edges.filter(whole)
  // a component that was not there before may be the missing end of lines that were waiting for it
  const had = new Set<string>()
  for (const n of doc.nodes) had.add(n.id)
  if (next.nodes.some((n) => !had.has(n.id))) {
    const drawn = new Set<string>()
    for (const e of lines) drawn.add(e.id)
    const back: EdgeT[] = []
    for (const r of edges()) {
      if (drawn.has(r.id)) continue
      const e = edgeOf(r.id, r.data)
      if (e && whole(e) && (!had.has(e.from) || !had.has(e.to))) back.push(e)
    }
    if (back.length) lines = [...lines, ...back]
  }
  // a line that came and went again in the same breath (it arrived without an end) leaves the list as it was: say so by
  // handing back the same list, so that nothing downstream takes it for a change
  if (lines !== doc.edges && lines.length === doc.edges.length && lines.every((e, i) => e === doc.edges[i])) lines = doc.edges
  if (lines !== next.edges) next = { ...next, edges: lines }
  return next.nodes === doc.nodes && next.edges === doc.edges && next.areas === doc.areas && next.labels === doc.labels && next.name === doc.name && next.region === doc.region ? doc : next
}
