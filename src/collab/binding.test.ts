/**
 * Several people on one blueprint: each a real editor store with a replica of its own, bound together and talking to
 * one sync server. The store and the binding are the app's own, loaded afresh for every person so that nothing is
 * shared between them but the server, as between two browsers. The server is the tests' (test/sync/fakeServer), which
 * merges as the real one is set up to; the same things are run against the real one in collab.itest.ts and e2e/collab.spec.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withPlans } from '../core/router'
import { type AreaT, type Doc, type LabelT, type NodeT, emptyDoc } from '../core/types'
import type { Replica, StoreImage } from '../sync/api'
import { openReplica } from '../sync/engine'
import { type MemoryStore, memoryStore } from '../sync/memory'
import { docOf, edge, node } from '../test/helpers'
import { FakeServer, type Wire } from '../test/sync/fakeServer'
import { ordered, rng, settle, shownBy } from '../test/sync/kit'
import type { Binding, BindingOptions } from './binding'
import { COLLECTIONS, KINDS, edgeOf, metaFields } from './records'

type Store = (typeof import('../core/store'))['useStore']
type Carry = typeof import('../core/carry')

interface Person {
  /** how many times this person was told that the blueprint had arrived */
  arrived: number
  store: Store
  binding: Binding
  replica: Replica
  wire: Wire
  kept: MemoryStore
  carry: Carry
  doc(): Doc
  /** how many times the binding said the blueprint was ready */
  readied: number
}

const area = (id: string, more: Partial<AreaT> = {}): AreaT => ({ id, x: 0, y: 0, w: 6, d: 4, name: id, color: '#4F7FF2', kind: 'group', ...more })
const label = (id: string, more: Partial<LabelT> = {}): LabelT => ({ id, x: 1, y: 2, text: id, size: 20, dir: 'x', ...more })

const starter = (): Doc => ({
  ...docOf(
    [node('a', 'ec2', 0, 0, { name: 'web' }), node('b', 'rds', 10, 0), node('c', 's3', 0, 10)],
    [edge('ab', 'a', 'b', { label: 'sql' }), edge('ac', 'a', 'c')],
  ),
  areas: [area('z1')],
  labels: [label('l1')],
})

let people: Person[] = []

/**
 * Somebody opens the blueprint. `doc` is what their browser holds of it (an empty one for somebody who has just been
 * sent the link); `image` is a replica saved by an earlier visit.
 */
async function open(server: FakeServer, options: Partial<BindingOptions> & { doc?: Doc; image?: StoreImage; prepare?: (wire: Wire) => void } = {}): Promise<Person> {
  // a browser of their own: its own store, its own hand on the canvas, its own binding
  vi.resetModules()
  const { useStore } = await import('../core/store')
  const carry = await import('../core/carry')
  const { Binding } = await import('./binding')
  const canWrite = options.canWrite ?? true
  const wire = server.connect()
  options.prepare?.(wire)
  const kept = memoryStore(options.image)
  const replica = await openReplica({ store: kept, transport: wire, readOnly: !canWrite })
  useStore.getState().load(options.doc ?? { ...emptyDoc('Shared blueprint'), id: 'local' })
  const person: Person = { store: useStore, replica, wire, kept, carry, doc: () => useStore.getState().doc, readied: 0, arrived: 0, binding: null as never }
  person.binding = new Binding(useStore, replica, { canWrite, seed: options.seed, onReady: () => { person.readied++ }, onArrive: () => { person.arrived++ } })
  person.binding.start()
  people.push(person)
  return person
}

/** The first person shares the starter blueprint and a second opens the link. Both have settled. */
async function pair(doc = starter()) {
  const server = new FakeServer()
  const ann = await open(server, { doc, seed: true })
  await settle()
  const bob = await open(server)
  await settle()
  return { server, ann, bob }
}

/** What of a blueprint is shared, in an order that does not depend on who added what when. */
const shared = (doc: Doc) => ordered({
  ...metaFields(doc),
  ...Object.fromEntries(KINDS.map((kind) => [kind, [...doc[kind]].sort((x, y) => (x.id < y.id ? -1 : 1)).map((item) => JSON.parse(JSON.stringify(item)))])),
})
const ids = (doc: Doc, kind: (typeof KINDS)[number] = 'nodes') => doc[kind].map((item) => item.id).sort()
const nodeOf = (p: Person, id: string) => p.doc().nodes.find((n) => n.id === id) as NodeT
const move = (p: Person, id: string, x: number, y: number) => p.store.getState().apply((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === id ? { ...n, x, y } : n)) }))
const rename = (p: Person, id: string, name: string) => p.store.getState().apply((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === id ? { ...n, name } : n)) }))
const setting = (p: Person, id: string, key: string, value: unknown) => p.store.getState().apply((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === id ? { ...n, props: { ...n.props, [key]: value } } : n)) }))

/** Everyone shows the same blueprint, every replica holds what the server does, and nothing is waiting to be sent. */
function expectAgreed(server: FakeServer, ...who: Person[]) {
  const first = shared(who[0].doc())
  for (const p of who) {
    expect(p.replica.status().pending).toBe(0)
    expect(ordered(shownBy(p.replica, [...COLLECTIONS]))).toEqual(ordered(server.shown()))
    expect(shared(p.doc())).toEqual(first)
    // what is on screen is whole: every line has both its ends, and a path that fits where they stand
    const nodes = new Set(p.doc().nodes.map((n) => n.id))
    for (const e of p.doc().edges) expect(nodes.has(e.from) && nodes.has(e.to)).toBe(true)
    expect(withPlans(p.doc())).toBe(p.doc())
  }
}

beforeEach(() => { vi.useFakeTimers(); people = [] })
afterEach(async () => {
  for (const p of people) { p.binding.stop(); await p.replica.close() }
  vi.useRealTimers()
})

describe('sharing a blueprint and opening the link', () => {
  it('sends everything in the blueprint, and the person who opens the link gets all of it', async () => {
    const { server, ann, bob } = await pair()
    expect(Object.keys(server.shown()).sort()).toEqual(['areas/z1', 'edges/ab', 'edges/ac', 'labels/l1', 'meta/doc', 'nodes/a', 'nodes/b', 'nodes/c'])
    expect(bob.doc().name).toBe('Test blueprint')
    expect(bob.doc().id).toBe('local')
    expectAgreed(server, ann, bob)
    // the paths the first person's router planned arrive as planned: nothing is worked out again
    expect(bob.doc().edges.find((e) => e.id === 'ab')!.plan).toEqual(ann.doc().edges.find((e) => e.id === 'ab')!.plan)
  })

  it('tells the person who opens the link when the blueprint has arrived, once, so that it can be brought into view', async () => {
    const { ann, bob } = await pair()
    expect(bob.arrived).toBe(1)
    // the one who shared it was looking at it all along
    expect(ann.arrived).toBe(0)
    // the first sight only: what changes after that leaves the view where the person has it
    move(ann, 'a', 4, 4)
    await settle()
    expect(nodeOf(bob, 'a')).toMatchObject({ x: 4, y: 4 })
    expect(bob.arrived).toBe(1)
  })

  it('tells them when the room fills later, if they opened the link before there was anything in it', async () => {
    const server = new FakeServer()
    const ann = await open(server, { doc: { ...emptyDoc('Nothing yet'), id: 'd1' }, seed: true })
    await settle()
    const bob = await open(server)
    await settle()
    expect(bob.binding.isReady).toBe(true)
    expect(bob.arrived).toBe(0)
    ann.store.getState().apply((d) => ({ ...d, nodes: [node('n1', 'ec2', 3, 3)] }))
    await settle()
    expect(ids(bob.doc())).toEqual(['n1'])
    expect(bob.arrived).toBe(1)
    expect(ann.arrived).toBe(0)
  })

  it('does not tell somebody who put the first thing there themselves, nor one whose browser already held the blueprint', async () => {
    const server = new FakeServer()
    const ann = await open(server, { doc: { ...emptyDoc('Nothing yet'), id: 'd1' }, seed: true })
    await settle()
    const bob = await open(server)
    await settle()
    // the first thing on the blueprint is his own: the view is where he put it
    bob.store.getState().apply((d) => ({ ...d, nodes: [node('mine', 'ec2', 0, 0)] }))
    ann.store.getState().apply((d) => ({ ...d, nodes: [...d.nodes, node('hers', 'rds', 40, 40)] }))
    await settle()
    expect(ids(bob.doc())).toEqual(['hers', 'mine'])
    expect(bob.arrived).toBe(0)
    // a browser that kept the blueprint from an earlier visit opens it as it was left, and more of it arrives
    const back = await open(server, { doc: { ...bob.doc(), nodes: bob.doc().nodes.filter((n) => n.id === 'mine'), id: 'local' } })
    await settle()
    expect(ids(back.doc())).toEqual(['hers', 'mine'])
    expect(back.arrived).toBe(0)
  })

  it('may be edited by the person sharing straight away, before the server has heard of it', async () => {
    const server = new FakeServer()
    const ann = await open(server, { doc: starter(), seed: true, prepare: (wire) => wire.cut() })
    expect(ann.binding.isReady).toBe(true)
    expect(ann.readied).toBe(1)
    expect(ann.store.getState().readOnly).toBe(false)
    rename(ann, 'a', 'api')
    await settle()
    expect(server.shown()).toEqual({})
    ann.wire.mend()
    await settle(5000)
    expect(server.shown()['nodes/a'].name).toBe('api')
    expectAgreed(server, ann)
  })

  it('cannot be edited by the person joining until the shared blueprint has arrived', async () => {
    const server = new FakeServer()
    const ann = await open(server, { doc: starter(), seed: true })
    await settle()
    const bob = await open(server, { prepare: (wire) => wire.cut() })
    await settle()
    // an edit now would be an edit to an empty blueprint that is about to be replaced
    expect(bob.binding.isReady).toBe(false)
    expect(bob.readied).toBe(0)
    expect(bob.store.getState().readOnly).toBe(true)
    bob.store.getState().addNode('ec2', 4, 4)
    expect(bob.doc().nodes).toEqual([])
    bob.wire.mend()
    await settle(5000)
    expect(bob.binding.isReady).toBe(true)
    expect(bob.readied).toBe(1)
    expect(bob.store.getState().readOnly).toBe(false)
    expectAgreed(server, ann, bob)
  })

  it('opens a room nobody has put anything in as an empty blueprint that can be edited', async () => {
    const server = new FakeServer()
    const bob = await open(server)
    await settle()
    expect(bob.binding.isReady).toBe(true)
    expect(bob.store.getState().readOnly).toBe(false)
    bob.store.getState().addNode('ec2', 4, 4)
    await settle()
    expect(Object.keys(server.shown()).filter((k) => k.startsWith('nodes/')).length).toBe(1)
  })

  it('replaces whatever the joining browser held with what is shared', async () => {
    const server = new FakeServer()
    const ann = await open(server, { doc: starter(), seed: true })
    await settle()
    // a copy this browser kept from an earlier visit, since changed by everyone else
    const stale = { ...starter(), id: 'local', name: 'Old name', nodes: [node('a', 'ec2', 50, 50, { name: 'old' }), node('gone', 'ec2', 3, 3)], edges: [], labels: [label('old-label')] }
    const bob = await open(server, { doc: stale })
    await settle()
    expectAgreed(server, ann, bob)
    expect(ids(bob.doc())).toEqual(['a', 'b', 'c'])
    expect(nodeOf(bob, 'a')).toMatchObject({ x: 0, y: 0, name: 'web' })
    expect(ids(bob.doc(), 'labels')).toEqual(['l1'])
    // and none of that was sent anywhere as an edit of this person's
    expect(bob.wire.pushes).toEqual([])
    expect(bob.store.getState().past).toEqual([])
  })

  it('opens at once from what this browser kept, with no network at all', async () => {
    const { server, ann, bob } = await pair()
    rename(ann, 'a', 'api')
    await settle()
    const image = bob.kept.image()
    const kept = bob.doc()
    bob.binding.stop()
    await bob.replica.close()
    // the next day, on a train
    const again = await open(server, { doc: kept, image, prepare: (wire) => wire.cut() })
    expect(again.binding.isReady).toBe(true)
    expect(again.store.getState().readOnly).toBe(false)
    expect(nodeOf(again, 'a').name).toBe('api')
    move(again, 'b', 20, 20)
    await settle(1000)
    expect(nodeOf(ann, 'b').x).toBe(10)
    again.wire.mend()
    await settle(5000)
    expect(nodeOf(ann, 'b')).toMatchObject({ x: 20, y: 20 })
    expectAgreed(server, ann, again)
  })

  it('takes in what was added to the room when the first copy is sent a second time', async () => {
    // the person sharing closed the page before anything got through; somebody with the link drew in the room meanwhile
    const server = new FakeServer()
    const bob = await open(server)
    await settle()
    bob.store.getState().apply((d) => ({ ...d, nodes: [...d.nodes, node('theirs', 'ec2', 30, 30)] }))
    await settle()
    const ann = await open(server, { doc: starter(), seed: true })
    await settle()
    expectAgreed(server, ann, bob)
    expect(ids(ann.doc())).toEqual(['a', 'b', 'c', 'theirs'])
    expect(ann.doc().name).toBe('Test blueprint')
  })
})

describe('one person edits and the other sees it', () => {
  it('sends a change as the fields that changed, and nothing else', async () => {
    const { server, ann, bob } = await pair()
    const before = server.applied.length
    move(ann, 'b', 14, 2)
    await settle()
    expect(nodeOf(bob, 'b')).toMatchObject({ x: 14, y: 2 })
    expectAgreed(server, ann, bob)
    // the component, and the one line on it whose path had to be planned again
    const sent = server.applied.slice(before).map((op) => `${op.kind} ${op.collection}/${op.id}`).sort()
    expect(sent).toEqual(['put edges/ab', 'put nodes/b'])
    // and the other person, taking it in, had nothing of their own to say about it
    expect(bob.wire.pushes).toEqual([])
  })

  it('carries every kind of edit across', async () => {
    const { server, ann, bob } = await pair()
    const S = ann.store.getState()
    S.apply((d) => ({ ...d, name: 'Renamed', region: 'eu-west-1' }))
    S.apply((d) => ({ ...d, areas: [...d.areas.map((z) => ({ ...z, w: 12, name: 'prod' })), area('z2', { x: 20 })] }))
    S.apply((d) => ({ ...d, labels: [] }))
    S.apply((d) => ({ ...d, nodes: [...d.nodes, node('d', 'ec2', 20, 20)], edges: [...d.edges.filter((e) => e.id !== 'ac'), edge('bd', 'b', 'd', { shape: 'curved' })] }))
    S.apply((d) => ({ ...d, edges: d.edges.map((e) => (e.id === 'ab' ? { ...e, label: undefined, color: '#E5574F', style: 'dashed' as const } : e)) }))
    await settle()
    expectAgreed(server, ann, bob)
    expect(bob.doc()).toMatchObject({ name: 'Renamed', region: 'eu-west-1' })
    expect(ids(bob.doc(), 'areas')).toEqual(['z1', 'z2'])
    expect(bob.doc().areas.find((z) => z.id === 'z1')).toMatchObject({ w: 12, name: 'prod' })
    expect(bob.doc().labels).toEqual([])
    expect(ids(bob.doc(), 'edges')).toEqual(['ab', 'bd'])
    expect(bob.doc().edges.find((e) => e.id === 'ab')).toMatchObject({ color: '#E5574F', style: 'dashed' })
    expect(bob.doc().edges.find((e) => e.id === 'ab')!.label).toBeUndefined()
  })

  it('makes no undo step of somebody else\'s change, and marks the blueprint to be saved', async () => {
    const { ann, bob } = await pair()
    bob.store.setState({ saved: true })
    move(ann, 'b', 14, 2)
    await settle()
    expect(bob.store.getState().past).toEqual([])
    expect(bob.store.getState().saved).toBe(false)
  })

  it('drops from the selection what somebody else deleted', async () => {
    const { ann, bob } = await pair()
    bob.store.getState().select(['b', 'c'])
    ann.store.getState().remove(['b'])
    await settle()
    expect(bob.store.getState().selection).toEqual(['c'])
  })

  it('goes quiet once everyone agrees', async () => {
    const { server, ann, bob } = await pair()
    move(ann, 'a', 3, 3)
    move(bob, 'c', 6, 14)
    await settle(2000)
    expectAgreed(server, ann, bob)
    const applied = server.applied.length, pushes = [ann.wire.pushes.length, bob.wire.pushes.length]
    // ten minutes with nobody touching anything: no line is planned back and forth, nothing is said again
    await settle(600_000)
    expect(server.applied.length).toBe(applied)
    expect([ann.wire.pushes.length, bob.wire.pushes.length]).toEqual(pushes)
  })

  it('writes the record of the blueprint itself when the room has none', async () => {
    const server = new FakeServer()
    const bob = await open(server)
    await settle()
    expect(server.shown()['meta/doc']).toBeUndefined()
    bob.store.getState().apply((d) => ({ ...d, name: 'Named at last' }))
    await settle()
    expect(server.shown()['meta/doc']).toEqual({ name: 'Named at last', region: 'us-east-1' })
  })
})

describe('two people change things at the same moment', () => {
  /** Both make their change before either has heard of the other's. */
  async function apart(ann: Person, bob: Person, annDoes: () => void, bobDoes: () => void) {
    ann.wire.cut(); bob.wire.cut()
    annDoes()
    await settle(50)
    bobDoes()
    await settle(50)
    ann.wire.mend(); bob.wire.mend()
    await settle(5000)
  }

  it('keeps both when they changed different properties of one component', async () => {
    const { server, ann, bob } = await pair()
    await apart(ann, bob, () => rename(ann, 'a', 'api'), () => move(bob, 'a', 4, 6))
    expectAgreed(server, ann, bob)
    expect(nodeOf(ann, 'a')).toMatchObject({ name: 'api', x: 4, y: 6 })
  })

  it('keeps both when they changed different settings of one component', async () => {
    const { server, ann, bob } = await pair()
    const [one, two] = Object.keys(nodeOf(ann, 'a').props)
    await apart(ann, bob, () => setting(ann, 'a', one, 'ann'), () => setting(bob, 'a', two, 'bob'))
    expectAgreed(server, ann, bob)
    expect(nodeOf(bob, 'a').props).toMatchObject({ [one]: 'ann', [two]: 'bob' })
  })

  it('settles on the later one when they changed the same property', async () => {
    const { server, ann, bob } = await pair()
    await apart(ann, bob, () => rename(ann, 'a', 'from ann'), () => rename(bob, 'a', 'from bob'))
    expectAgreed(server, ann, bob)
    expect(nodeOf(ann, 'a').name).toBe('from bob')
  })

  it('never ends a component at one person\'s x and the other\'s y', async () => {
    const { server, ann, bob } = await pair()
    await apart(ann, bob, () => move(ann, 'a', 40, 0), () => move(bob, 'a', 0, 40))
    expectAgreed(server, ann, bob)
    expect(nodeOf(ann, 'a')).toMatchObject({ x: 0, y: 40 })
  })

  it('keeps both when they added different things', async () => {
    const { server, ann, bob } = await pair()
    await apart(ann, bob,
      () => ann.store.getState().apply((d) => ({ ...d, nodes: [...d.nodes, node('from-ann', 'ec2', 20, 0)], edges: [...d.edges, edge('ann-line', 'a', 'from-ann')] })),
      () => bob.store.getState().apply((d) => ({ ...d, nodes: [...d.nodes, node('from-bob', 'ec2', 0, 20)], labels: [...d.labels, label('bob-label')] })))
    expectAgreed(server, ann, bob)
    expect(ids(ann.doc())).toEqual(['a', 'b', 'c', 'from-ann', 'from-bob'])
    expect(ids(bob.doc(), 'edges')).toEqual(['ab', 'ac', 'ann-line'])
    expect(ids(ann.doc(), 'labels')).toEqual(['bob-label', 'l1'])
  })

  it('lets a deletion stand over an earlier edit to the same thing', async () => {
    const { server, ann, bob } = await pair()
    await apart(ann, bob, () => rename(ann, 'c', 'kept?'), () => bob.store.getState().remove(['c']))
    expectAgreed(server, ann, bob)
    expect(ids(ann.doc())).toEqual(['a', 'b'])
    expect(ids(ann.doc(), 'edges')).toEqual(['ab'])
  })

  it('brings a thing back when it was edited after somebody deleted it', async () => {
    const { server, ann, bob } = await pair()
    await apart(ann, bob, () => ann.store.getState().remove(['l1']), () => bob.store.getState().apply((d) => ({ ...d, labels: d.labels.map((l) => ({ ...l, text: 'still wanted' })) })))
    expectAgreed(server, ann, bob)
    expect(ann.doc().labels).toMatchObject([{ id: 'l1', text: 'still wanted' }])
  })

  it('does not draw a line to a component somebody deleted, and draws it when the component is back', async () => {
    const { server, ann, bob } = await pair()
    await apart(ann, bob,
      () => ann.store.getState().remove(['c']),
      () => bob.store.getState().apply((d) => ({ ...d, edges: [...d.edges, edge('bc', 'b', 'c')] })))
    expectAgreed(server, ann, bob)
    expect(ids(ann.doc())).toEqual(['a', 'b'])
    expect(ids(bob.doc(), 'edges')).toEqual(['ab'])
    // the line is not lost: it is in the room, waiting for its end
    expect(server.shown()['edges/bc']).toBeDefined()
    ann.store.getState().undo()
    await settle()
    expectAgreed(server, ann, bob)
    expect(ids(bob.doc())).toEqual(['a', 'b', 'c'])
    expect(ids(bob.doc(), 'edges')).toEqual(['ab', 'ac', 'bc'])
    expect(ids(ann.doc(), 'edges')).toEqual(['ab', 'ac', 'bc'])
  })

  it('plans a line once when both its ends were moved at the same moment', async () => {
    const { server, ann, bob } = await pair()
    await apart(ann, bob, () => move(ann, 'a', 2, 4), () => move(bob, 'b', 16, 6))
    expectAgreed(server, ann, bob)
    const line = ann.doc().edges.find((e) => e.id === 'ab')!
    expect(line.plan!.key).toContain('a,2,4')
    expect(line.plan!.key).toContain('b,16,6')
  })

  it('agrees whatever the three of them did while apart', async () => {
    const { server, ann, bob } = await pair()
    const cy = await open(server)
    await settle()
    for (const p of [ann, bob, cy]) p.wire.cut()
    rename(ann, 'a', 'ann'); move(ann, 'b', 12, 12); ann.store.getState().remove(['l1'])
    await settle(20)
    move(bob, 'a', 6, 6); bob.store.getState().remove(['b']); bob.store.getState().apply((d) => ({ ...d, name: 'Bob named it' }))
    await settle(20)
    setting(cy, 'a', Object.keys(nodeOf(cy, 'a').props)[0], 'cy'); cy.store.getState().apply((d) => ({ ...d, edges: [...d.edges, edge('cb', 'c', 'b')], areas: [] }))
    await settle(20)
    for (const p of [cy, ann, bob]) { p.wire.mend(); await settle(700) }
    await settle(10_000)
    expectAgreed(server, ann, bob, cy)
    expect(cy.doc().name).toBe('Bob named it')
    expect(ids(ann.doc(), 'labels')).toEqual([])
  })
})

describe('undo on a shared blueprint', () => {
  it('takes back what this person did and leaves what the other did', async () => {
    const { server, ann, bob } = await pair()
    move(ann, 'a', 30, 30)
    await settle()
    // meanwhile the other person renames that same component and adds another
    rename(bob, 'a', 'api')
    bob.store.getState().apply((d) => ({ ...d, nodes: [...d.nodes, node('d', 'ec2', 20, 20)] }))
    await settle()
    ann.store.getState().undo()
    await settle()
    expectAgreed(server, ann, bob)
    expect(nodeOf(bob, 'a')).toMatchObject({ x: 0, y: 0, name: 'api' })
    expect(ids(bob.doc())).toEqual(['a', 'b', 'c', 'd'])
    // and redo puts this person's move back, again without touching the rest
    ann.store.getState().redo()
    await settle()
    expectAgreed(server, ann, bob)
    expect(nodeOf(bob, 'a')).toMatchObject({ x: 30, y: 30, name: 'api' })
    expect(ids(ann.doc())).toEqual(['a', 'b', 'c', 'd'])
  })

  it('does not bring back what the other person deleted', async () => {
    const { server, ann, bob } = await pair()
    rename(ann, 'a', 'api')
    await settle()
    bob.store.getState().remove(['c'])
    await settle()
    ann.store.getState().undo()
    await settle()
    expectAgreed(server, ann, bob)
    expect(ids(ann.doc())).toEqual(['a', 'b'])
    expect(nodeOf(ann, 'a').name).toBe('web')
    // the line to the deleted component is still in the undo step, and was left out on the way back in
    expect(ids(ann.doc(), 'edges')).toEqual(['ab'])
  })

  it('takes away a thing this person made, whatever the other did to it since', async () => {
    const { server, ann, bob } = await pair()
    ann.store.getState().apply((d) => ({ ...d, nodes: [...d.nodes, node('d', 'ec2', 20, 20)] }))
    await settle()
    rename(bob, 'd', 'bob likes it')
    await settle()
    ann.store.getState().undo()
    await settle()
    expectAgreed(server, ann, bob)
    expect(ids(bob.doc())).toEqual(['a', 'b', 'c'])
    ann.store.getState().redo()
    await settle()
    expectAgreed(server, ann, bob)
    expect(nodeOf(bob, 'd')).toMatchObject({ x: 20, y: 20 })
  })

  it('puts a deleted component back with its lines, for everyone', async () => {
    const { server, ann, bob } = await pair()
    ann.store.getState().remove(['a'])
    await settle()
    expect(ids(bob.doc(), 'edges')).toEqual([])
    ann.store.getState().undo()
    await settle()
    expectAgreed(server, ann, bob)
    expect(ids(bob.doc())).toEqual(['a', 'b', 'c'])
    expect(ids(bob.doc(), 'edges')).toEqual(['ab', 'ac'])
  })

  it('plans a line again when undoing lands it where a component no longer stands', async () => {
    const { server, ann, bob } = await pair()
    rename(ann, 'a', 'api')
    await settle()
    move(bob, 'b', 18, 8)
    await settle()
    ann.store.getState().undo()
    await settle()
    expectAgreed(server, ann, bob)
    expect(nodeOf(ann, 'b')).toMatchObject({ x: 18, y: 8 })
    expect(ann.doc().edges.find((e) => e.id === 'ab')!.plan!.key).toContain('b,18,8')
  })
})

describe('while something is in the hand on the canvas', () => {
  it('holds what the others do until it is set down', async () => {
    const { server, ann, bob } = await pair()
    ann.carry.carry('live', true)
    rename(bob, 'a', 'api')
    move(bob, 'c', 4, 14)
    await settle()
    expect(nodeOf(ann, 'a').name).toBe('web')
    expect(nodeOf(ann, 'c').y).toBe(10)
    ann.carry.carry('live', false)
    await settle(0)
    expect(nodeOf(ann, 'a').name).toBe('api')
    expect(nodeOf(ann, 'c')).toMatchObject({ x: 4, y: 14 })
    expectAgreed(server, ann, bob)
  })

  it('keeps both a drag and what the other did during it, though the drag commits a blueprint from before', async () => {
    const { server, ann, bob } = await pair()
    // the pointer goes down: from here the canvas works on the blueprint as it was picked up
    ann.carry.carry(1, true)
    const pickedUp = ann.doc()
    rename(bob, 'a', 'api')
    bob.store.getState().apply((d) => ({ ...d, nodes: [...d.nodes, node('d', 'ec2', 20, 20)] }))
    await settle()
    // the release hands over a whole blueprint built from that one: it knows nothing of the rename or the new component
    const dropped = { ...pickedUp, nodes: pickedUp.nodes.map((n) => (n.id === 'a' ? { ...n, x: 8, y: 8 } : n)) }
    ann.store.getState().apply(() => dropped)
    ann.carry.carry(1, false)
    await settle()
    expectAgreed(server, ann, bob)
    expect(nodeOf(bob, 'a')).toMatchObject({ x: 8, y: 8, name: 'api' })
    expect(ids(ann.doc())).toEqual(['a', 'b', 'c', 'd'])
    // and undoing the drag undoes the drag
    ann.store.getState().undo()
    await settle()
    expectAgreed(server, ann, bob)
    expect(nodeOf(bob, 'a')).toMatchObject({ x: 0, y: 0, name: 'api' })
    expect(ids(bob.doc())).toEqual(['a', 'b', 'c', 'd'])
  })

  it('still sends this person\'s own edits', async () => {
    const { server, ann, bob } = await pair()
    ann.carry.carry('live', true)
    rename(ann, 'b', 'db')
    await settle()
    expect(nodeOf(bob, 'b').name).toBe('db')
    ann.carry.dropAll()
    await settle()
    expectAgreed(server, ann, bob)
  })
})

describe('somebody who may only look', () => {
  it('sees every change and can make none', async () => {
    const { server, ann } = await pair()
    const eve = await open(server, { canWrite: false })
    await settle()
    expect(eve.binding.isReady).toBe(true)
    expect(eve.store.getState().readOnly).toBe(true)
    expect(shared(eve.doc())).toEqual(shared(ann.doc()))
    eve.store.getState().addNode('ec2', 4, 4)
    eve.store.getState().remove(['a'])
    expect(shared(eve.doc())).toEqual(shared(ann.doc()))
    move(ann, 'b', 14, 2)
    await settle()
    expect(nodeOf(eve, 'b')).toMatchObject({ x: 14, y: 2 })
    expect(eve.wire.pushes).toEqual([])
    expect(eve.replica.status().pending).toBe(0)
  })

  it('keeps nothing to itself that the store slipped past the lock', async () => {
    // not a path the app has, but the binding does not lean on the store to keep a viewer's blueprint from the room
    const { server, ann } = await pair()
    const eve = await open(server, { canWrite: false })
    await settle()
    eve.store.setState({ readOnly: false })
    rename(eve, 'a', 'mine now')
    await settle()
    expect(eve.wire.pushes).toEqual([])
    expect(server.shown()['nodes/a'].name).toBe('web')
    expect(nodeOf(ann, 'a').name).toBe('web')
  })
})

describe('the edges of a session', () => {
  it('stops for good when it is stopped', async () => {
    const { server, ann, bob } = await pair()
    bob.binding.stop()
    move(ann, 'a', 9, 9)
    await settle()
    expect(nodeOf(bob, 'a').x).toBe(0)
    rename(bob, 'a', 'unsent')
    await settle()
    expect(server.shown()['nodes/a'].name).toBe('web')
  })

  it('says nothing for another blueprint that takes its place in the store', async () => {
    const { server, ann, bob } = await pair()
    // the editor is on its way to another blueprint and this session has not been closed yet
    const other = { ...docOf([node('x', 'ec2', 1, 1)]), id: 'another' }
    bob.store.getState().load(other)
    await settle()
    expect(server.shown()['nodes/x']).toBeUndefined()
    expect(ids(ann.doc())).toEqual(['a', 'b', 'c'])
    move(ann, 'a', 9, 9)
    await settle()
    // nor is the room's blueprint poured into it
    expect(bob.doc()).toMatchObject({ id: 'another' })
    expect(ids(bob.doc())).toEqual(['x'])
  })

  it('takes a restored room as it now is', async () => {
    const { server, ann, bob } = await pair()
    move(ann, 'a', 9, 9)
    await settle()
    // the operator puts the room back from a backup that has two things in it
    const b = node('b', 'rds', 10, 0), kept = label('kept')
    server.restore([
      { collection: 'nodes', id: 'b', data: { type: b.type, at: [b.x, b.y], ...Object.fromEntries(Object.entries(b.props).map(([k, v]) => ['p:' + k, v as never])) }, updatedAt: 1 },
      { collection: 'labels', id: 'kept', data: { at: [kept.x, kept.y], text: kept.text, size: kept.size, dir: kept.dir }, updatedAt: 1 },
    ])
    await settle(5000)
    expectAgreed(server, ann, bob)
    expect(ids(ann.doc())).toEqual(['b'])
    expect(ids(ann.doc(), 'edges')).toEqual([])
    expect(ids(bob.doc(), 'labels')).toEqual(['kept'])
    // the name is the browser's to keep when the room has none
    expect(ann.doc().name).toBe('Test blueprint')
  })

  it('shows what the room holds when a change of this person\'s is refused', async () => {
    const { server, ann, bob } = await pair()
    server.validate = (op) => (op.collection === 'nodes' && op.id === 'a' ? 'not this one' : null)
    const refused: string[] = []
    ann.replica.subscribe((e) => { if (e.type === 'refused') refused.push(e.reason) })
    rename(ann, 'a', 'refused')
    await settle(2000)
    expect(refused).toEqual(['not this one'])
    expect(nodeOf(ann, 'a').name).toBe('web')
    server.validate = () => null
    expectAgreed(server, ann, bob)
  })

  it('reads a record somebody else damaged as far as it can, and passes over the rest', async () => {
    const { server, ann, bob } = await pair()
    const pushed = [ann.wire.pushes.length, bob.wire.pushes.length]
    server.seed('nodes', 'odd', { at: [3, 3] }, Date.now() * 65536)
    server.seed('edges', 'loose', { label: 'no ends' }, Date.now() * 65536)
    server.seed('edges', 'to-nowhere', { path: { from: 'a', to: 'nowhere' } }, Date.now() * 65536)
    server.seed('labels', 'fine', { at: [2, 2], text: 'ok', size: 9999, dir: 'sideways' }, Date.now() * 65536)
    server.seed('other', 'thing', { a: 1 }, Date.now() * 65536)
    await settle(2000)
    expect(ids(ann.doc())).toEqual(['a', 'b', 'c'])
    expect(ids(ann.doc(), 'edges')).toEqual(['ab', 'ac'])
    expect(ann.doc().labels.find((l) => l.id === 'fine')).toMatchObject({ text: 'ok', dir: 'x' })
    expect(shared(ann.doc())).toEqual(shared(bob.doc()))
    // and none of it is "corrected" back into the room by a browser that merely read it
    expect([ann.wire.pushes.length, bob.wire.pushes.length]).toEqual(pushed)
    expect(server.shown()['nodes/odd']).toEqual({ at: [3, 3] })
  })
})

describe('whatever people do, in whatever order, they end up with the same blueprint', () => {
  const TYPES = ['ec2', 'rds', 's3', 'lambda']

  /** One random edit by one person: the kinds of thing the editor does, undo and redo among them. Ids are the step's own, as the editor's are unique. */
  function act(p: Person, r: ReturnType<typeof rng>, n: number) {
    const S = p.store.getState(), doc = S.doc
    const anyNode = () => (doc.nodes.length ? r.pick(doc.nodes) : null)
    const roll = r.int(13)
    if (roll === 0 || !doc.nodes.length) return S.apply((d) => ({ ...d, nodes: [...d.nodes, node(`n${n}`, r.pick(TYPES), r.int(40), r.int(40))] }))
    const one = anyNode()!, two = anyNode()!
    if (roll === 1 || roll === 2) return move(p, one.id, r.int(40), r.int(40))
    if (roll === 3) return rename(p, one.id, `name ${n}`)
    if (roll === 4) return setting(p, one.id, Object.keys(one.props)[0] ?? 'k', n)
    if (roll === 5) return S.remove([one.id])
    if (roll === 6 && one.id !== two.id) return S.apply((d) => ({ ...d, edges: [...d.edges, edge(`e${n}`, one.id, two.id)] }))
    if (roll === 7 && doc.edges.length) { const e = r.pick(doc.edges); return S.apply((d) => ({ ...d, edges: d.edges.map((x) => (x.id === e.id ? { ...x, label: `l${n}`, ...(r.chance(0.3) ? { shape: 'curved' as const, plan: undefined } : {}) } : x)) })) }
    if (roll === 8 && doc.edges.length) return S.remove([r.pick(doc.edges).id])
    if (roll === 9) return S.apply((d) => ({ ...d, areas: r.chance(0.5) || !d.areas.length ? [...d.areas, area(`zone${n}`, { x: r.int(30), y: r.int(30) })] : d.areas.slice(1), name: r.chance(0.2) ? `Name ${n}` : d.name }))
    if (roll === 10) return S.apply((d) => ({ ...d, labels: r.chance(0.6) || !d.labels.length ? [...d.labels, label(`t${n}`)] : d.labels.map((l, i) => (i ? l : { ...l, text: `text ${n}` })) }))
    if (roll === 11) return S.undo()
    return S.redo()
  }

  // twelve runs every time; `COLLAB_SEEDS=500 npx vitest run src/collab/binding.test.ts` for a long look
  const runs = Number(process.env.COLLAB_SEEDS) || 12
  for (let seed = 1; seed <= runs; seed++) {
    it(`seed ${seed}: three people, eighty edits, connections that come and go`, async () => {
      const r = rng(seed)
      const server = new FakeServer()
      const all = [await open(server, { doc: starter(), seed: true })]
      await settle()
      all.push(await open(server), await open(server))
      await settle()
      for (const p of all) p.wire.latency = () => r.int(120)
      for (let n = 0; n < 80; n++) {
        const p = r.pick(all)
        if (r.chance(0.1)) { if (p.wire.down) p.wire.mend(); else p.wire.cut() }
        // now and then something is in the hand for a while, and what the others do has to wait
        if (r.chance(0.08)) p.carry.carry('live', !p.carry.isCarrying())
        if (r.chance(0.05)) p.wire.fail(r.pick(['before', 'after', 'twice'] as const))
        act(p, r, n)
        await settle(r.int(200))
      }
      for (const p of all) { p.carry.dropAll(); p.wire.latency = 0; if (p.wire.down) p.wire.mend() }
      await settle(120_000)
      expectAgreed(server, ...all)
      // and it stays that way: nobody is still correcting anybody
      const applied = server.applied.length
      await settle(600_000)
      expect(server.applied.length).toBe(applied)
      expectAgreed(server, ...all)
      // every line the room holds that can be drawn is drawn, and only those
      const nodes = new Set(all[0].doc().nodes.map((x) => x.id))
      const drawable = Object.entries(server.shown()).filter(([k]) => k.startsWith('edges/')).map(([k, f]) => edgeOf(k.slice(6), f)).filter((e) => e && nodes.has(e.from) && nodes.has(e.to) && e.from !== e.to).map((e) => e!.id).sort()
      expect(ids(all[0].doc(), 'edges')).toEqual(drawable)
    })
  }
})
