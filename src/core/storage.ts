import { type AreaT, type Doc, type EdgeT, type LabelT, MAX_SCALE, MIN_SCALE, type NodeT } from './types'
import { uid } from './types'

/**
 * Persistence: blueprints, their named versions and preferences in `localStorage`, and share links.
 * There is no server. Keys, all under the prefix below: `index` (the list the dashboard shows), `doc:<id>`,
 * `snaps:<id>`, `flow:<id>` and `pref:<name>`.
 *
 * Storage can be full, blocked or hand-edited, so reading and writing it never throws: a read that fails gives the
 * fallback, and a write says whether it worked. A blueprint read from storage, a file or a link is passed through
 * `coerceDoc` before the editor sees it; named versions are not.
 */

// the storage prefix predates the CloudMill Graph name; it stays so existing saved blueprints keep loading
const K = 'stratum:'

/** A blueprint's entry in the index: enough to list it without reading the blueprint itself. `nodes` is a count. */
export interface DocMeta {
  id: string
  name: string
  updatedAt: number
  nodes: number
}

/** A named version of a blueprint: a whole copy of it as it was at time `at` (ms since the epoch). */
export interface Snapshot {
  id: string
  name: string
  at: number
  doc: Doc
}

const read = <T,>(key: string, fallback: T): T => {
  try {
    const v = localStorage.getItem(K + key)
    return v ? (JSON.parse(v) as T) : fallback
  } catch {
    return fallback
  }
}
const write = (key: string, v: unknown) => {
  try {
    localStorage.setItem(K + key, JSON.stringify(v))
    return true
  } catch {
    return false
  }
}

/** The stored index, or an empty one if it is missing or not a list. */
const readIndex = (): DocMeta[] => {
  const v = read<unknown>('index', [])
  return Array.isArray(v) ? v.filter((m) => m && typeof m.id === 'string') : []
}

export const listDocs = (): DocMeta[] => readIndex().sort((a, b) => b.updatedAt - a.updatedAt)
/**
 * A stored blueprint, repaired on the way in: storage can hold files written by
 * older versions or edited by hand, and the editor must never open a broken one.
 * Null when there is nothing stored under that id, or what is there is not a blueprint.
 * The id is the storage key, whatever the file itself says.
 */
export function loadDoc(id: string): Doc | null {
  const raw = read<any>('doc:' + id, null)
  const doc = coerceDoc(raw)
  if (!doc) return null
  const t = (v: any) => (typeof v === 'number' && isFinite(v) ? v : Date.now())
  return { ...doc, id, name: typeof raw.name === 'string' ? raw.name : 'Untitled blueprint', createdAt: t(raw.createdAt), updatedAt: t(raw.updatedAt) }
}

/** Store a blueprint and bring its index entry up to date. False when the blueprint itself could not be written. */
export function saveDoc(doc: Doc) {
  const ok = write('doc:' + doc.id, doc)
  // a blueprint that could not be stored keeps its last good entry rather than gaining one that points at nothing
  if (!ok) return false
  const idx = readIndex().filter((m) => m.id !== doc.id)
  idx.push({ id: doc.id, name: doc.name, updatedAt: doc.updatedAt, nodes: doc.nodes.length })
  write('index', idx)
  return ok
}

export function deleteDoc(id: string) {
  try {
    localStorage.removeItem(K + 'doc:' + id)
    localStorage.removeItem(K + 'snaps:' + id)
    localStorage.removeItem(K + 'flow:' + id)
  } catch { /* storage unavailable: nothing to remove */ }
  write('index', readIndex().filter((m) => m.id !== id))
}

export function duplicateDoc(id: string): Doc | null {
  const d = loadDoc(id)
  if (!d) return null
  const copy = { ...d, id: uid(), name: d.name + ' (copy)', createdAt: Date.now(), updatedAt: Date.now() }
  saveDoc(copy)
  return copy
}

/** A blueprint's named versions, newest first. Only the 20 newest are kept. They are checked far more lightly than a blueprint is on load. */
export const listSnapshots = (docId: string): Snapshot[] => {
  const v = read<unknown>('snaps:' + docId, [])
  return Array.isArray(v) ? v.filter((s) => s && s.doc && Array.isArray(s.doc.nodes)) : []
}
export function addSnapshot(doc: Doc, name: string) {
  const snaps = listSnapshots(doc.id)
  snaps.unshift({ id: uid(), name, at: Date.now(), doc })
  write('snaps:' + doc.id, snaps.slice(0, 20))
}
export function removeSnapshot(docId: string, id: string) {
  write('snaps:' + docId, listSnapshots(docId).filter((s) => s.id !== id))
}

export const getPref = <T,>(key: string, fallback: T) => read<T>('pref:' + key, fallback)
export const setPref = (key: string, v: unknown) => write('pref:' + key, v)

/**
 * Whether a blueprint's traffic is shown moving. The choice belongs to the blueprint, in this browser: switching it off
 * on one leaves every other blueprint as it was, and nobody else working on a shared one is told. A blueprint on which
 * it has never been switched follows `pref:flow`, which is on unless something has set it.
 */
export const getTraffic = (docId: string) => read<unknown>('flow:' + docId, getPref<unknown>('flow', true)) !== false
export const setTraffic = (docId: string, on: boolean) => write('flow:' + docId, on)

// ---- repairing what is read ---------------------------------------------------------------------------------
// One function per kind of thing, each taking anything at all and giving back a well-formed item (or, for a component
// with no type, nothing). `coerceDoc` runs them over a whole blueprint; a shared blueprint runs them over one record at
// a time as it arrives from somebody else (see collab/records). Neither looks at ids: who is who is the caller's to say.

const str = (v: any, d = '') => (typeof v === 'string' ? v : d)
const opt = (v: any) => (typeof v === 'string' && v ? v : undefined)
const num = (v: any, d = 0) => (typeof v === 'number' && isFinite(v) ? v : d)
const isObj = (v: any) => !!v && typeof v === 'object' && !Array.isArray(v)
const SIDES = ['n', 'e', 's', 'w']

/** A component from untrusted data, under the id given. Null when it has no type: nothing could be drawn for it. */
export function coerceNode(x: any, id: string): NodeT | null {
  if (!isObj(x) || typeof x.type !== 'string') return null
  return {
    id, type: x.type, x: num(x.x), y: num(x.y), name: opt(x.name),
    props: isObj(x.props) ? x.props : {}, color: opt(x.color), notes: opt(x.notes), link: opt(x.link),
    // sizes outside the supported range are dropped rather than trusted
    ...(typeof x.scale === 'number' && x.scale !== 1 && x.scale >= MIN_SCALE && x.scale <= MAX_SCALE ? { scale: x.scale } : {}),
  }
}

/** A connection from untrusted data, under the id given. Its ends are kept as they are: whether they exist is the caller's to check. */
export function coerceEdge(e: any, id: string): EdgeT {
  return {
    id, from: e.from, to: e.to, label: opt(e.label), color: opt(e.color),
    style: ['solid', 'dashed', 'dotted'].includes(e.style) ? e.style : 'solid',
    arrow: ['none', 'end', 'both'].includes(e.arrow) ? e.arrow : 'end', width: num(e.width) > 0 && num(e.width) <= 20 ? num(e.width) : 2,
    // what the line means and how it was shaped: all optional, so older files read as plain automatic connections
    ...(['request', 'data', 'event', 'replication', 'dependency'].includes(e.kind) ? { kind: e.kind } : {}),
    ...(opt(e.protocol) ? { protocol: String(e.protocol).slice(0, 40) } : {}),
    ...(opt(e.port) ? { port: String(e.port).slice(0, 40) } : {}),
    ...(['drawn', 'imported', 'inferred'].includes(e.origin) ? { origin: e.origin } : {}),
    ...(Array.isArray(e.via) && e.via.length && e.via.length <= 64 && e.via.every((p: any) => Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]))
      ? { via: e.via.map((p: any) => [p[0], p[1]] as [number, number]) } : {}),
    ...(SIDES.includes(e.fromSide) ? { fromSide: e.fromSide } : {}),
    ...(SIDES.includes(e.toSide) ? { toSide: e.toSide } : {}),
    ...(e.shape === 'direct' || e.shape === 'curved' ? { shape: e.shape } : {}),
    ...(Array.isArray(e.runs) && e.runs.length <= 64 && e.runs.every((v: any) => Number.isFinite(v)) ? { runs: e.runs.map(Number) } : {}),
    ...(Number.isFinite(e.fromAt) ? { fromAt: e.fromAt } : {}),
    ...(Number.isFinite(e.toAt) ? { toAt: e.toAt } : {}),
    // a planned path is only ever followed while its key still matches the diagram, so a damaged one is simply planned again
    ...(e.plan && typeof e.plan.key === 'string' && SIDES.includes(e.plan.fromSide) && SIDES.includes(e.plan.toSide) && Array.isArray(e.plan.pts) && e.plan.pts.length >= 2 && e.plan.pts.length <= 130 && e.plan.pts.every((p: any) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))
      ? { plan: { key: e.plan.key, fromSide: e.plan.fromSide, toSide: e.plan.toSide, pts: e.plan.pts.map((p: any) => [Number(p[0]), Number(p[1])]) } } : {}),
  }
}

/** An area from untrusted data, under the id given. */
export function coerceArea(a: any, id: string): AreaT {
  return {
    id, x: num(a.x), y: num(a.y), w: Math.max(1, num(a.w, 4)), d: Math.max(1, num(a.d, 4)), name: str(a.name, 'Area'),
    color: str(a.color, '#8F6FF2'), kind: ['vpc', 'subnet', 'zone', 'group'].includes(a.kind) ? a.kind : 'group',
  }
}

/** A label from untrusted data, under the id given. */
export function coerceLabel(l: any, id: string): LabelT {
  return { id, x: num(l.x), y: num(l.y), text: str(l.text, 'Label'), size: num(l.size) > 0 && num(l.size) <= 400 ? num(l.size) : 20, color: opt(l.color), dir: l.dir === 'y' ? 'y' : 'x' }
}

/**
 * Validate and normalise untrusted JSON into a Doc (imports, share links, and whatever is in storage).
 * Null only when it is not a blueprint at all (no `nodes` list). Otherwise it repairs and never refuses, because
 * the rest of the app assumes what this guarantees:
 *  - every field has the right type, with a default where it was missing or wrong;
 *  - ids are unique across components, connections, areas and labels;
 *  - every connection joins two different components that exist;
 *  - component sizes, line widths, label sizes and the lengths of stored paths are within bounds.
 * It does not check a component's `type` against the catalog, look inside `props`, or limit how many items there are.
 * The result always has a new id and new timestamps: a caller that knows better (`loadDoc`) puts the real ones back.
 */
export function coerceDoc(raw: any): Doc | null {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.nodes)) return null
  const list = (v: any): any[] => (Array.isArray(v) ? v.filter(isObj) : [])
  // ids must be unique for selection and rendering; a repeat gets a fresh one
  const seen = new Set<string>()
  const idOf = (v: any) => { let id = str(v); if (!id || seen.has(id)) id = uid(); seen.add(id); return id }
  const nodes = list(raw.nodes).filter((x) => typeof x.type === 'string').map((x) => coerceNode(x, idOf(x.id))!)
  const ids = new Set(nodes.map((x) => x.id))
  return {
    id: uid(),
    name: str(raw.name, 'Imported blueprint'),
    region: str(raw.region, 'us-east-1'),
    nodes,
    edges: list(raw.edges).filter((e) => ids.has(e.from) && ids.has(e.to) && e.from !== e.to).map((e) => coerceEdge(e, idOf(e.id))),
    areas: list(raw.areas).map((a) => coerceArea(a, idOf(a.id))),
    labels: list(raw.labels).map((l) => coerceLabel(l, idOf(l.id))),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
}

// ---- share links: deflate + base64url in the URL fragment -------------------

// The whole blueprint travels in the link itself, so sharing needs no server and the payload is only as private as the link.

async function pipe(data: Uint8Array, stream: TransformStream<any, any>) {
  const out = new Response(new Blob([data as BlobPart]).stream().pipeThrough(stream))
  return new Uint8Array(await out.arrayBuffer())
}

/** The payload of a share link. The blueprint's id and timestamps are left out: whoever opens the link gets a copy of their own. */
export async function encodeShare(doc: Doc): Promise<string> {
  const { id, createdAt, updatedAt, ...rest } = doc
  const bytes = await pipe(new TextEncoder().encode(JSON.stringify(rest)), new CompressionStream('deflate-raw'))
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** The blueprint in a share link's payload, validated; null when the payload is damaged or is not a blueprint. */
export async function decodeShare(payload: string): Promise<Doc | null> {
  try {
    const bin = atob(payload.replace(/-/g, '+').replace(/_/g, '/'))
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0))
    const json = new TextDecoder().decode(await pipe(bytes, new DecompressionStream('deflate-raw')))
    return coerceDoc(JSON.parse(json))
  } catch {
    return null
  }
}
