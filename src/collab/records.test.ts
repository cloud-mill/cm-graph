/**
 * The mapping between a blueprint and the records that are kept in sync: what becomes a field, what a change between
 * two blueprints is as writes, and what somebody else's change does to a blueprint and to its undo steps.
 */
import { describe, expect, it } from 'vitest'
import { withPlans } from '../core/router'
import { type AreaT, type Doc, type EdgeT, type LabelT, emptyDoc } from '../core/types'
import type { Fields, Write } from '../sync/api'
import { docOf, edge, node } from '../test/helpers'
import {
  type Change, COLLECTIONS, DOC_KEYS, KINDS, META, META_ID, areaFields, areaOf, edgeFields, edgeOf, fieldChanges, fieldsOf, itemOf, labelFields, labelOf, merged,
  metaFields, nodeFields, nodeOf, rebaser, same, shownFor, writesBetween, writesFor,
} from './records'

const area = (id: string, more: Partial<AreaT> = {}): AreaT => ({ id, x: 0, y: 0, w: 6, d: 4, name: id, color: '#4F7FF2', kind: 'group', ...more })
const label = (id: string, more: Partial<LabelT> = {}): LabelT => ({ id, x: 1, y: 2, text: id, size: 20, dir: 'x', ...more })

/** A blueprint with something of everything in it. */
const full = (): Doc => withPlans({
  ...docOf(
    [node('a', 'ec2', 0, 0, { name: 'web', color: '#E5574F', notes: 'front', link: 'https://example.com', scale: 1.5 }), node('b', 'rds', 8, 0), node('c', 's3', 0, 8)],
    [
      edge('ab', 'a', 'b', { label: 'sql', protocol: 'tcp', port: '5432', kind: 'data' }),
      edge('ac', 'a', 'c', { shape: 'curved', color: '#3DB87F' }),
      edge('bc', 'b', 'c', { runs: [4], fromSide: 's', toSide: 'e', fromAt: 0.25, toAt: -0.25 }),
    ],
  ),
  areas: [area('z1', { kind: 'vpc', name: 'prod' })],
  labels: [label('l1', { color: '#F2903A', dir: 'y' }), label('l2')],
})

/** A replica's `list('edges')`, for a blueprint that holds every line the replica does. */
const linesOf = (doc: Doc) => () => doc.edges.map((e) => ({ id: e.id, data: edgeFields(e) }))
const noLines = () => []
/** The change that takes a record from what `from` shows for it to what `to` does. */
const change = (from: Doc, to: Doc, collection: string, id: string): Change => ({ collection, id, before: shownFor(from, {}, collection, id), after: shownFor(to, {}, collection, id) })

describe('what is shared', () => {
  it('accounts for every property of a blueprint', () => {
    // A new property on `Doc` fails here until it is either made a field of `meta` (`metaFields` and `rebaser`) or
    // decided to be one copy's own business, like the id and the dates
    expect(Object.keys(emptyDoc()).sort()).toEqual([...DOC_KEYS].sort())
  })

  it('names the collections the sync server allows', () => {
    // server/src/rules.rs holds the same list
    expect([...COLLECTIONS]).toEqual(['meta', 'nodes', 'edges', 'areas', 'labels'])
    expect(META_ID).toBe('doc')
  })

  it('keeps a copy\'s own id and dates to itself', () => {
    expect(metaFields(full())).toEqual({ name: 'Test blueprint', region: 'us-east-1' })
  })
})

describe('a blueprint as records', () => {
  it('makes each setting of a component a field of its own', () => {
    const n = node('a', 'ec2', 3, 4, { name: 'web' })
    const f = nodeFields(n)
    expect(f.at).toEqual([3, 4])
    expect(f.type).toBe('ec2')
    expect(f.name).toBe('web')
    for (const k in n.props) expect(f['p:' + k]).toEqual(n.props[k])
    expect(Object.keys(f).filter((k) => k.startsWith('p:')).length).toBe(Object.keys(n.props).length)
    // what is not set is not a field: nothing is stored as "nothing"
    expect('color' in f).toBe(false)
    expect('scale' in f).toBe(false)
  })

  it('keeps what only makes sense together in one field', () => {
    const [ab, , bc] = full().edges
    const f = edgeFields(bc)
    expect(f.path).toEqual({ from: 'b', to: 'c', fromSide: 's', toSide: 'e', runs: [4], fromAt: 0.25, toAt: -0.25 })
    expect('plan' in f).toBe(false)
    // the planned path is a field apart from the ends it was planned for
    expect(edgeFields(ab).path).toEqual({ from: 'a', to: 'b' })
    expect(edgeFields(ab).plan).toEqual(ab.plan)
    expect(areaFields(area('z', { x: 1, y: 2, w: 3, d: 4 })).box).toEqual([1, 2, 3, 4])
    expect(labelFields(label('l', { x: 5, y: 6 })).at).toEqual([5, 6])
  })

  it('reads every kind of thing back as it was', () => {
    const doc = full()
    for (const kind of KINDS) {
      expect(doc[kind].length).toBeGreaterThan(0)
      for (const item of doc[kind]) expect(itemOf(kind, item.id, fieldsOf(kind, item))).toEqual(item)
    }
  })

  it('reads a record through the same repair as a file', () => {
    // somebody else's browser may be an older build, or not this app at all
    expect(nodeOf('n', { at: [1, 2] })).toBeNull()
    expect(nodeOf('n', { type: 7 as never, at: [1, 2] })).toBeNull()
    expect(nodeOf('n', { type: 'ec2', at: 'here' as never })).toMatchObject({ id: 'n', x: 0, y: 0 })
    expect(nodeOf('n', { type: 'ec2', at: [1, 2], scale: 400, name: 7 as never })).toMatchObject({ x: 1, y: 2 })
    expect(areaOf('z', { box: 'big' as never, name: 'x' })).toMatchObject({ id: 'z', name: 'x' })
    expect(areaOf('z', {}).w).toBeGreaterThan(0)
    expect(labelOf('l', { text: 'hi' })).toMatchObject({ id: 'l', text: 'hi', dir: 'x' })
  })

  it('makes nothing of a connection that does not say what it joins', () => {
    expect(edgeOf('e', {})).toBeNull()
    expect(edgeOf('e', { path: 'a to b' })).toBeNull()
    expect(edgeOf('e', { path: { from: 'a' } })).toBeNull()
    expect(edgeOf('e', { path: { from: 'a', to: 'b' } })).toMatchObject({ id: 'e', from: 'a', to: 'b' })
  })

  it('never gives a line with a track of its own a plan as well', () => {
    // one person shapes the line while another moves an end of it: the two fields meet in a record neither of them wrote
    const plan = full().edges[0].plan!
    expect(edgeOf('e', { path: { from: 'a', to: 'b', runs: [3] }, plan })!.plan).toBeUndefined()
    expect(edgeOf('e', { path: { from: 'a', to: 'b', shape: 'direct' }, plan })!.plan).toBeUndefined()
    expect(edgeOf('e', { path: { from: 'a', to: 'b', via: [[1, 1]] }, plan })!.plan).toBeUndefined()
    expect(edgeOf('e', { path: { from: 'a', to: 'b' }, plan })!.plan).toEqual(plan)
  })

  it('leaves out what cannot be written down', () => {
    const n = node('a', 'ec2', 0, 0)
    const f = nodeFields({ ...n, props: { ...n.props, odd: undefined as never, fn: (() => 1) as never, sym: Symbol('s') as never, inf: Infinity, nil: null as never, deep: { a: [1, { b: 2 }] } as never } })
    expect('p:odd' in f).toBe(false)
    expect('p:fn' in f).toBe(false)
    expect('p:sym' in f).toBe(false)
    expect(f['p:inf']).toBeNull()
    expect(f['p:nil']).toBeNull()
    expect(f['p:deep']).toEqual({ a: [1, { b: 2 }] })
  })
})

describe('telling two versions apart', () => {
  it('compares stored values by what they hold', () => {
    expect(same(1, 1)).toBe(true)
    expect(same('a', 'b')).toBe(false)
    expect(same(null, null)).toBe(true)
    expect(same(null, {})).toBe(false)
    expect(same({}, null)).toBe(false)
    expect(same(1, [1])).toBe(false)
    expect(same([1, 2], [1, 2])).toBe(true)
    expect(same([1, 2], [1, 3])).toBe(false)
    expect(same([1, 2], [1])).toBe(false)
    expect(same([1], { 0: 1 })).toBe(false)
    expect(same({ 0: 1 }, [1])).toBe(false)
    expect(same({ a: 1, b: [{ c: 2 }] }, { b: [{ c: 2 }], a: 1 })).toBe(true)
    expect(same({ a: 1 }, { a: 1, b: 2 })).toBe(false)
    expect(same({ a: 1, b: 2 }, { a: 1, c: 2 })).toBe(false)
    expect(same({ a: 1 }, { a: 2 })).toBe(false)
    expect(same(undefined, undefined)).toBe(true)
    expect(same(undefined, 1)).toBe(false)
  })

  it('says which fields to set and which to remove', () => {
    expect(fieldChanges({ a: 1, b: 2 }, { a: 1, b: 2 })).toBeNull()
    expect(fieldChanges({ a: 1, b: 2, c: 3 }, { a: 1, b: 5, d: 4 })).toEqual({ set: { b: 5, d: 4 }, remove: ['c'] })
    expect(fieldChanges({}, { a: [1] })).toEqual({ set: { a: [1] }, remove: [] })
    expect(fieldChanges({ a: 1 }, {})).toEqual({ set: {}, remove: ['a'] })
  })
})

describe('a local change as writes', () => {
  const kinds = (w: Write[]) => w.map((x) => `${x.kind} ${x.collection}/${x.id}`)

  it('writes nothing for a blueprint that has not changed', () => {
    const doc = full()
    expect(writesBetween(doc, doc)).toEqual([])
    expect(writesBetween(doc, { ...doc, updatedAt: doc.updatedAt + 5 })).toEqual([])
    // looked into, and found to hold the same things
    expect(writesBetween(doc, { ...doc, nodes: [...doc.nodes], edges: doc.edges.map((e) => ({ ...e })) })).toEqual([])
  })

  it('names only the fields that changed', () => {
    const doc = full()
    const moved = { ...doc, nodes: doc.nodes.map((n) => (n.id === 'b' ? { ...n, x: 20 } : n)) }
    expect(writesBetween(doc, moved)).toEqual([{ kind: 'patch', collection: 'nodes', id: 'b', set: { at: [20, 0] }, remove: [] }])
    const named = { ...doc, name: 'Renamed' }
    expect(writesBetween(doc, named)).toEqual([{ kind: 'patch', collection: META, id: META_ID, set: { name: 'Renamed' }, remove: [] }])
    const setting = Object.keys(doc.nodes[0].props)[0]
    const tuned = { ...doc, nodes: doc.nodes.map((n) => (n.id === 'a' ? { ...n, props: { ...n.props, [setting]: 'changed' }, color: undefined } : n)) }
    expect(writesBetween(doc, tuned)).toEqual([{ kind: 'patch', collection: 'nodes', id: 'a', set: { ['p:' + setting]: 'changed' }, remove: ['color'] }])
  })

  it('puts what is new and deletes what has gone', () => {
    const doc = full()
    const next: Doc = {
      ...doc,
      nodes: [...doc.nodes.filter((n) => n.id !== 'c'), node('d', 'ec2', 4, 4)],
      edges: doc.edges.filter((e) => e.from !== 'c' && e.to !== 'c'),
      areas: [],
      labels: [...doc.labels, label('l3')],
    }
    expect(kinds(writesBetween(doc, next)).sort()).toEqual(['delete areas/z1', 'delete edges/ac', 'delete edges/bc', 'delete nodes/c', 'put labels/l3', 'put nodes/d'])
    const put = writesBetween(doc, next).find((w) => w.kind === 'put' && w.id === 'd')
    expect(put).toMatchObject({ data: nodeFields(node('d', 'ec2', 4, 4)) })
  })

  it('writes a whole blueprint as the records that make it', () => {
    const doc = full()
    const writes = writesFor(doc)
    expect(writes[0]).toEqual({ kind: 'put', collection: META, id: META_ID, data: metaFields(doc) })
    expect(kinds(writes).sort()).toEqual([
      'put areas/z1', 'put edges/ab', 'put edges/ac', 'put edges/bc', 'put labels/l1', 'put labels/l2', 'put meta/doc', 'put nodes/a', 'put nodes/b', 'put nodes/c',
    ])
    // and reads back as the blueprint it was made from
    const back = merged({ ...emptyDoc(), id: doc.id }, writes.map((w) => ({ collection: w.collection, id: w.id, before: null, after: (w as { data: Fields }).data })), noLines)
    for (const kind of KINDS) expect(back[kind]).toEqual(doc[kind])
    expect(back.name).toBe(doc.name)
  })
})

describe('what a blueprint shows for a record', () => {
  it('gives the fields of the thing, or nothing', () => {
    const doc = full()
    const index = {}
    expect(shownFor(doc, index, 'nodes', 'a')).toEqual(nodeFields(doc.nodes[0]))
    expect(shownFor(doc, index, 'nodes', 'nobody')).toBeNull()
    expect(shownFor(doc, index, 'labels', 'l2')).toEqual(labelFields(doc.labels[1]))
    expect(shownFor(doc, index, META, META_ID)).toEqual(metaFields(doc))
    expect(shownFor(doc, index, META, 'something-else')).toBeNull()
    expect(shownFor(doc, index, 'secrets', 'a')).toBeNull()
  })
})

describe('taking in what somebody else did', () => {
  it('sets the fields they changed and keeps the ones this user did', () => {
    const base = full()
    // they renamed `a` and recoloured it; meanwhile this user had moved it
    const theirs = { ...base, nodes: base.nodes.map((n) => (n.id === 'a' ? { ...n, name: 'api', color: '#2BB5D4' } : n)) }
    const mine = { ...base, nodes: base.nodes.map((n) => (n.id === 'a' ? { ...n, x: 30, y: 30 } : n)) }
    const out = rebaser([change(base, theirs, 'nodes', 'a')])(mine)
    expect(out.nodes.find((n) => n.id === 'a')).toMatchObject({ x: 30, y: 30, name: 'api', color: '#2BB5D4' })
    // everything they did not touch is the very same object, and so is every list
    expect(out.nodes.find((n) => n.id === 'b')).toBe(mine.nodes.find((n) => n.id === 'b'))
    expect(out.edges).toBe(mine.edges)
    expect(out.areas).toBe(mine.areas)
  })

  it('removes a field they removed', () => {
    const base = full()
    const theirs = { ...base, nodes: base.nodes.map((n) => (n.id === 'a' ? { ...n, notes: undefined } : n)) }
    const out = rebaser([change(base, theirs, 'nodes', 'a')])(base)
    expect(out.nodes[0].notes).toBeUndefined()
    expect(out.nodes[0].name).toBe('web')
  })

  it('takes out what they deleted and puts in what they added', () => {
    const base = full()
    const theirs: Doc = { ...base, labels: [base.labels[1], label('l9', { text: 'new' })], areas: [] }
    const out = rebaser([change(base, theirs, 'labels', 'l1'), change(base, theirs, 'labels', 'l9'), change(base, theirs, 'areas', 'z1')])(base)
    expect(out.labels.map((l) => l.id)).toEqual(['l2', 'l9'])
    expect(out.labels[0]).toBe(base.labels[1])
    expect(out.areas).toEqual([])
  })

  it('does nothing to a step that does not hold the thing they changed or deleted', () => {
    // this user made `a` after this step, or deletes it in this one: undoing or redoing to it still takes `a` away,
    // whatever somebody has done to it meanwhile
    const base = full()
    const theirs = { ...base, nodes: base.nodes.map((n) => (n.id === 'a' ? { ...n, name: 'api' } : n)) }
    const older = { ...base, nodes: base.nodes.filter((n) => n.id !== 'a') }
    const gone: Change = { collection: 'nodes', id: 'zz', before: nodeFields(node('zz')), after: null }
    const out = rebaser([change(base, theirs, 'nodes', 'a'), gone])(older)
    expect(out).toBe(older)
  })

  it('makes a thing they brought back what they made it, even in a step that still has the old one', () => {
    // this user deleted `l1` in a later step; somebody has since put it back, changed. Undoing must not put the old one over theirs
    const base = full()
    const theirs = label('l1', { text: 'theirs', size: 32 })
    const out = rebaser([{ collection: 'labels', id: 'l1', before: null, after: labelFields(theirs) }])(base)
    expect(out.labels.find((l) => l.id === 'l1')).toEqual(theirs)
    // the colour the old one had is not a field of theirs, so it goes
    expect(out.labels.find((l) => l.id === 'l1')!.color).toBeUndefined()
  })

  it('renames the blueprint and moves its region', () => {
    const base = full()
    const theirs = { ...base, name: 'Theirs', region: 'eu-west-1' }
    const out = rebaser([change(base, theirs, META, META_ID)])({ ...base, nodes: [] })
    expect(out).toMatchObject({ name: 'Theirs', region: 'eu-west-1', nodes: [] })
    // a name this step already has is not a change to it
    const same = rebaser([change(base, theirs, META, META_ID)])(theirs)
    expect(same).toBe(theirs)
    // and a record that says nothing usable changes nothing
    const odd = rebaser([{ collection: META, id: META_ID, before: metaFields(base), after: { name: 7, region: null } as never }])(base)
    expect(odd).toBe(base)
    const first = rebaser([{ collection: META, id: META_ID, before: null, after: { name: 'First' } }])(base)
    expect(first.name).toBe('First')
  })

  it('passes over records that are not part of a blueprint', () => {
    const base = full()
    const out = rebaser([
      { collection: 'secrets', id: 'x', before: null, after: { a: 1 } },
      { collection: META, id: 'other', before: null, after: { name: 'No' } },
      { collection: META, id: META_ID, before: metaFields(base), after: null },
    ])(base)
    expect(out).toBe(base)
  })

  it('leaves a thing as it was when what arrived cannot be drawn', () => {
    const base = full()
    const { type: _type, ...untyped } = nodeFields(base.nodes[0])
    const broken: Change = { collection: 'nodes', id: 'a', before: nodeFields(base.nodes[0]), after: untyped }
    const unknown: Change = { collection: 'nodes', id: 'q', before: null, after: { at: [0, 0] } }
    const loose: Change = { collection: 'edges', id: 'e9', before: null, after: { label: 'no ends' } }
    expect(rebaser([broken, unknown, loose])(base)).toBe(base)
  })

  it('leaves a thing as it was when what changed is nothing this build can show', () => {
    const base = full()
    const fields = nodeFields(base.nodes[0])
    const out = rebaser([{ collection: 'nodes', id: 'a', before: fields, after: { ...fields, futureField: 'x' } }])(base)
    expect(out).toBe(base)
    // nor is a change that says nothing a change
    expect(rebaser([{ collection: 'nodes', id: 'a', before: fields, after: { ...fields } }])(base)).toBe(base)
  })

  it('gives the same list for the same list, however many steps share it', () => {
    const base = full()
    const theirs = { ...base, nodes: base.nodes.map((n) => (n.id === 'a' ? { ...n, name: 'api' } : n)) }
    const rebase = rebaser([change(base, theirs, 'nodes', 'a')])
    const one = rebase(base), two = rebase({ ...base, name: 'Another step', labels: [] })
    expect(one.nodes).not.toBe(base.nodes)
    expect(two.nodes).toBe(one.nodes)
  })

  it('keeps a connection in an undo step when its component is taken out from under it', () => {
    const base = full()
    const gone: Change = { collection: 'nodes', id: 'c', before: nodeFields(base.nodes[2]), after: null }
    const step = rebaser([gone])(base)
    expect(step.nodes.map((n) => n.id)).toEqual(['a', 'b'])
    // the step is not whole, and need not be: the store leaves the line out when the step is put back
    expect(step.edges).toBe(base.edges)
  })
})

describe('the open blueprint with their changes in it', () => {
  it('is the very same blueprint when nothing in it changed', () => {
    const base = full()
    expect(merged(base, [], linesOf(base))).toBe(base)
    expect(merged(base, [{ collection: 'nodes', id: 'a', before: nodeFields(base.nodes[0]), after: nodeFields(base.nodes[0]) }], linesOf(base))).toBe(base)
  })

  it('leaves out a connection that has lost an end', () => {
    const base = full()
    const gone: Change = { collection: 'nodes', id: 'c', before: nodeFields(base.nodes[2]), after: null }
    const out = merged(base, [gone], linesOf(base))
    expect(out.nodes.map((n) => n.id)).toEqual(['a', 'b'])
    expect(out.edges.map((e) => e.id)).toEqual(['ab'])
    expect(out.edges[0]).toBe(base.edges[0])
  })

  it('brings back the connections of a component that comes back', () => {
    const base = full()
    const without = merged(base, [{ collection: 'nodes', id: 'c', before: nodeFields(base.nodes[2]), after: null }], linesOf(base))
    // the replica still holds `ac` and `bc`: only the open blueprint left them out
    const back = merged(without, [{ collection: 'nodes', id: 'c', before: null, after: nodeFields(base.nodes[2]) }], linesOf(base))
    expect(back.nodes.map((n) => n.id).sort()).toEqual(['a', 'b', 'c'])
    expect(back.edges.map((e) => e.id).sort()).toEqual(['ab', 'ac', 'bc'])
    expect(back.edges.find((e) => e.id === 'bc')).toEqual(base.edges.find((e) => e.id === 'bc'))
  })

  it('does not draw a connection that arrives before its component', () => {
    const base = docOf([node('a'), node('b', 'rds', 8, 0)])
    const line: EdgeT = edge('ax', 'a', 'x')
    const early = merged(base, [{ collection: 'edges', id: 'ax', before: null, after: edgeFields(line) }], () => [{ id: 'ax', data: edgeFields(line) }])
    // nothing to show for it yet, and so no change at all
    expect(early).toBe(base)
    const x = node('x', 's3', 0, 8)
    const later = merged(early, [{ collection: 'nodes', id: 'x', before: null, after: nodeFields(x) }], () => [{ id: 'ax', data: edgeFields(line) }, { id: 'junk', data: { label: 'no ends' } }])
    expect(later.edges).toEqual([line])
  })

  it('never draws a connection from a component to itself', () => {
    const base = docOf([node('a')])
    const loop = edge('aa', 'a', 'a')
    expect(merged(base, [{ collection: 'edges', id: 'aa', before: null, after: edgeFields(loop) }], noLines)).toBe(base)
  })

  it('does not ask the replica for its connections unless a component appeared', () => {
    const base = full()
    const theirs = { ...base, name: 'Theirs' }
    const asked = () => { throw new Error('not needed') }
    expect(merged(base, [change(base, theirs, META, META_ID)], asked).name).toBe('Theirs')
  })

  it('does not bring back a connection that is already drawn, or one between components that were both here', () => {
    const base = docOf([node('a'), node('b', 'rds', 8, 0)], [edge('ab', 'a', 'b')])
    const c = node('c', 's3', 0, 8)
    // `ab2` joins two components that were here all along: if it is not drawn, that is this user's own doing (a deletion not yet sent)
    const held = [{ id: 'ab', data: edgeFields(base.edges[0]) }, { id: 'ab2', data: edgeFields(edge('ab2', 'a', 'b')) }, { id: 'bc', data: edgeFields(edge('bc', 'b', 'c')) }]
    const out = merged(base, [{ collection: 'nodes', id: 'c', before: null, after: nodeFields(c) }], () => held)
    expect(out.edges.map((e) => e.id)).toEqual(['ab', 'bc'])
    expect(out.edges[0]).toBe(base.edges[0])
  })
})
