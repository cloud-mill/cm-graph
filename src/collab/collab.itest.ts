/**
 * Several people on one blueprint, with nothing stood in for: each is the editor's own store, links, session and sync
 * client, loaded afresh as in a browser of their own, and between them is the real sync server (the `cloudmill-sync`
 * binary), reached over HTTP. What is checked here is the whole path: rooms and tokens, the server's merge, its
 * rules, its event stream, presence, and coming back after the server has been away.
 *
 * Run by `npm run test:sync`. Clocks are real, so everything waits for what it expects instead of counting time.
 *
 * With `SYNC_TEST_URL` set, the server is not started here: the tests go to the one at that address instead, which
 * is how a deployed server is checked through whatever stands in front of it. The tests that need a server set up
 * their own way, or stopped and started, are left out then. Each run leaves a dozen small rooms behind on it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Doc, NodeT } from '../core/types'
import { type Running, dataDir, freePort, startServer } from '../test/collab/server'
import { docOf, edge, node } from '../test/helpers'

type Store = (typeof import('../core/store'))['useStore']
interface Person {
  store: Store
  links: typeof import('./links')
  live: typeof import('./live')
  session: import('./session').Session | null
  docId: string
  doc(): Doc
  /** Open the blueprint with this id, as the editor does: load it, and sync it if it is shared. */
  open(docId: string): Promise<void>
  close(): Promise<void>
}

let server: Running
let people: Person[] = []

const starter = (): Doc => docOf(
  [node('a', 'ec2', 0, 0, { name: 'web' }), node('b', 'rds', 10, 0), node('c', 's3', 0, 10)],
  [edge('ab', 'a', 'b', { label: 'sql' }), edge('ac', 'a', 'c')],
  { name: 'Shop', labels: [{ id: 'l1', x: 1, y: 2, text: 'note', size: 20, dir: 'x' }] },
)

/** Somebody with a browser of their own: nothing of the app's state is shared with anybody else's. */
async function person(): Promise<Person> {
  vi.resetModules()
  // every browser has its own table of links; in this process they would otherwise read each other's
  localStorage.removeItem('stratum:links')
  const { useStore } = await import('../core/store')
  const links = await import('./links')
  const live = await import('./live')
  const { openSession } = await import('./session')
  const { loadDoc } = await import('../core/storage')
  const p: Person = {
    store: useStore, links, live, session: null, docId: '',
    doc: () => useStore.getState().doc,
    async open(docId) {
      p.docId = docId
      useStore.getState().load(loadDoc(docId)!)
      const link = links.useLinks.getState().links[docId]
      if (link) p.session = await openSession(docId, link, useStore)
    },
    async close() { await p.session?.close(); p.session = null },
  }
  people.push(p)
  return p
}

/** The first person shares the starter and the second opens the link they were sent. */
async function pair(role: 'edit' | 'view' = 'edit') {
  const ann = await person()
  const { saveDoc } = await import('../core/storage')
  const doc = starter()
  saveDoc(doc)
  const link = await ann.live.share(doc.id)
  await ann.open(doc.id)
  const token = role === 'edit' ? link.token : (await ann.links.viewToken(link.token))!
  const bob = await person()
  await bob.open(await bob.live.join(token))
  await agreed(ann, bob)
  return { ann, bob, link }
}

const eventually = (check: () => void, timeout = 20_000) => vi.waitFor(check, { timeout, interval: 20 })
const shared = (doc: Doc) => JSON.parse(JSON.stringify({
  name: doc.name, region: doc.region,
  nodes: [...doc.nodes].sort((x, y) => (x.id < y.id ? -1 : 1)), edges: [...doc.edges].sort((x, y) => (x.id < y.id ? -1 : 1)),
  areas: [...doc.areas].sort((x, y) => (x.id < y.id ? -1 : 1)), labels: [...doc.labels].sort((x, y) => (x.id < y.id ? -1 : 1)),
}))
/** Everyone shows the same blueprint and has nothing left to send. */
const agreed = (...who: Person[]) => eventually(() => {
  for (const p of who) {
    expect(p.session!.replica.status()).toMatchObject({ phase: 'synced', pending: 0 })
    expect(shared(p.doc())).toEqual(shared(who[0].doc()))
  }
})
const nodeOf = (p: Person, id: string) => p.doc().nodes.find((n) => n.id === id) as NodeT
const move = (p: Person, id: string, x: number, y: number) => p.store.getState().apply((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === id ? { ...n, x, y } : n)) }))
const rename = (p: Person, id: string, name: string) => p.store.getState().apply((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === id ? { ...n, name } : n)) }))
const ids = (doc: Doc, kind: 'nodes' | 'edges' | 'labels' = 'nodes') => doc[kind].map((x) => x.id).sort()

/** A server that is already up somewhere, to be tested as it is. */
const DEPLOYED = (process.env.SYNC_TEST_URL ?? '').replace(/\/+$/, '')
const untouched = async () => { /* not ours to stop */ }

beforeAll(async () => { server = DEPLOYED ? { url: DEPLOYED, port: 0, stop: untouched, kill: untouched } : await startServer() })
afterAll(async () => { await server.stop() })
beforeEach(() => {
  people = []
  vi.stubEnv('VITE_SYNC_URL', server.url)
  // the two things a session asks of a browser beyond the network: to be told when it is back online, and when it is looked at
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible', documentElement: { dataset: {} } }))
})
afterEach(async () => {
  for (const p of people) await p.close()
  vi.unstubAllEnvs(); vi.unstubAllGlobals()
})

describe('sharing through the real server', () => {
  it('makes a room, sends the blueprint, and whoever opens the link gets all of it', async () => {
    const { ann, bob, link } = await pair()
    expect(link).toMatchObject({ role: 'edit' })
    expect(shared(bob.doc())).toEqual(shared(ann.doc()))
    expect(bob.doc().name).toBe('Shop')
    expect(bob.doc().id).not.toBe(ann.doc().id)
    // the paths the first person's router planned arrive as planned
    expect(bob.doc().edges.find((e) => e.id === 'ab')!.plan).toEqual(ann.doc().edges.find((e) => e.id === 'ab')!.plan)
    // the room has what it was owed, and both ends say all is well
    await eventually(() => expect(ann.links.useLinks.getState().links[ann.docId].seeded).toBe(true))
    expect(ann.live.useLive.getState().live).toMatchObject({ phase: 'synced', ready: true, role: 'edit', crowded: false })
    expect(bob.live.useLive.getState().live).toMatchObject({ phase: 'synced', ready: true, role: 'edit' })
  })

  it('carries edits both ways as they are made', async () => {
    const { ann, bob } = await pair()
    move(ann, 'b', 14, 2)
    await eventually(() => expect(nodeOf(bob, 'b')).toMatchObject({ x: 14, y: 2 }))
    rename(bob, 'a', 'api')
    bob.store.getState().apply((d) => ({ ...d, nodes: [...d.nodes, node('d', 'ec2', 20, 20)], edges: [...d.edges, edge('bd', 'b', 'd')], name: 'Shop v2' }))
    await eventually(() => expect(ids(ann.doc())).toEqual(['a', 'b', 'c', 'd']))
    await agreed(ann, bob)
    expect(nodeOf(ann, 'a').name).toBe('api')
    expect(ann.doc().name).toBe('Shop v2')
    ann.store.getState().remove(['c'])
    await eventually(() => expect(ids(bob.doc())).toEqual(['a', 'b', 'd']))
    await agreed(ann, bob)
    expect(ids(bob.doc(), 'edges')).toEqual(['ab', 'bd'])
  })

  it('is merged by the server field by field when two people change one component at once', async () => {
    const { ann, bob } = await pair()
    // in the same instant, before either has heard of the other's change
    rename(ann, 'a', 'api')
    move(bob, 'a', 4, 6)
    const [one, two] = Object.keys(nodeOf(ann, 'b').props)
    ann.store.getState().apply((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === 'b' ? { ...n, props: { ...n.props, [one]: 'ann' } } : n)) }))
    bob.store.getState().apply((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === 'b' ? { ...n, props: { ...n.props, [two]: 'bob' } } : n)) }))
    await agreed(ann, bob)
    expect(nodeOf(ann, 'a')).toMatchObject({ name: 'api', x: 4, y: 6 })
    expect(nodeOf(bob, 'b').props).toMatchObject({ [one]: 'ann', [two]: 'bob' })
  })

  it('agrees after a burst of edits from three people at once', async () => {
    const { ann, bob, link } = await pair()
    const cy = await person()
    await cy.open(await cy.live.join(link.token))
    await agreed(ann, bob, cy)
    const all = [ann, bob, cy]
    for (let n = 0; n < 60; n++) {
      const p = all[n % 3]
      const doc = p.doc()
      const target = doc.nodes[n % doc.nodes.length]
      if (n % 7 === 0) p.store.getState().apply((d) => ({ ...d, nodes: [...d.nodes, node(`n${n}`, 'ec2', n, n % 9)] }))
      else if (n % 7 === 1 && doc.nodes.length > 2) p.store.getState().apply((d) => ({ ...d, edges: [...d.edges, edge(`e${n}`, doc.nodes[0].id, doc.nodes[doc.nodes.length - 1].id)] }))
      else if (n % 7 === 2) rename(p, target.id, `name ${n}`)
      else if (n % 7 === 3 && doc.nodes.length > 3) p.store.getState().remove([doc.nodes[doc.nodes.length - 1].id])
      else if (n % 7 === 4) p.store.getState().undo()
      else move(p, target.id, n % 30, (n * 7) % 30)
      // no waiting for anybody: some of these land before the last one has been heard of, some after
      if (n % 5 === 0) await new Promise((r) => setTimeout(r, 15))
    }
    await agreed(ann, bob, cy)
    const nodes = new Set(ann.doc().nodes.map((n) => n.id))
    for (const e of ann.doc().edges) expect(nodes.has(e.from) && nodes.has(e.to)).toBe(true)
  })

  it('leaves the other person\'s work alone on undo', async () => {
    const { ann, bob } = await pair()
    move(ann, 'a', 30, 30)
    await eventually(() => expect(nodeOf(bob, 'a').x).toBe(30))
    rename(bob, 'a', 'api')
    await eventually(() => expect(nodeOf(ann, 'a').name).toBe('api'))
    ann.store.getState().undo()
    await agreed(ann, bob)
    expect(nodeOf(bob, 'a')).toMatchObject({ x: 0, y: 0, name: 'api' })
  })
})

describe('somebody who may only look', () => {
  it('sees every change, and the server refuses theirs whatever their browser does', async () => {
    const { ann, bob: eve } = await pair('view')
    expect(eve.live.useLive.getState().live).toMatchObject({ role: 'view', ready: true })
    expect(eve.store.getState().readOnly).toBe(true)
    move(ann, 'b', 14, 2)
    await eventually(() => expect(nodeOf(eve, 'b')).toMatchObject({ x: 14, y: 2 }))
    eve.store.getState().remove(['a'])
    expect(ids(eve.doc())).toEqual(['a', 'b', 'c'])
    // a browser that does not play by the rules gets no further: the viewing token cannot push
    const token = eve.links.useLinks.getState().links[eve.docId].token
    const res = await fetch(server.url + '/v1/push', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'intruder', generation: 1, ops: [{ opId: 'x1', collection: 'nodes', id: 'a', kind: 'delete', updatedAt: Date.now() * 65536, generation: 1 }] }),
    })
    expect(res.status).toBe(403)
    await new Promise((r) => setTimeout(r, 200))
    expect(ids(ann.doc())).toEqual(['a', 'b', 'c'])
  })

  it('works out the viewing link from the editing one exactly as the server made it', async () => {
    const ann = await person()
    const res = await fetch(server.url + '/v1/rooms', { method: 'POST' })
    const made = await res.json()
    expect(await ann.links.viewToken(made.edit)).toBe(made.view)
    expect(await ann.links.checkToken(made.view)).toBe('view')
    expect(await ann.links.checkToken(made.edit)).toBe('edit')
  })
})

describe('links that open nothing', () => {
  it('are turned away before a blueprint is made for them', async () => {
    const bob = await person()
    const forged = `${'ab'.repeat(16)}.e${'cd'.repeat(24)}`
    await expect(bob.live.join(forged)).rejects.toThrow(/does not open a shared blueprint/)
    expect(bob.links.useLinks.getState().links).toEqual({})
  })

  it('stop a session that was opened with one, and say so', async () => {
    // a room that existed when the link was saved and does not any more (a server set up afresh)
    const bob = await person()
    const { saveDoc } = await import('../core/storage')
    const doc = starter()
    saveDoc(doc)
    const room = 'ab'.repeat(16)
    bob.links.useLinks.getState().setLink(doc.id, { room, token: `${room}.e${'cd'.repeat(24)}`, role: 'edit', seeded: true })
    await bob.open(doc.id)
    await eventually(() => expect(bob.live.useLive.getState().live!.phase).toBe('unauthorized'))
    expect(bob.store.getState().toasts.map((t) => t.text)).toContain('The sync server no longer accepts this link. Your changes stay in this browser.')
  })
})

describe('the rules of the server', () => {
  it('put a change back as it is for everyone else when the server will not take it', async () => {
    const { ann, bob } = await pair()
    // far more in one component than the server lets a record hold
    ann.store.getState().apply((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === 'a' ? { ...n, notes: 'x'.repeat(300_000) } : n)) }))
    await eventually(() => expect(ann.store.getState().toasts.some((t) => t.text.includes('did not take a change'))).toBe(true))
    await agreed(ann, bob)
    expect(nodeOf(ann, 'a').notes).toBeUndefined()
    expect(nodeOf(bob, 'a').notes).toBeUndefined()
    // and the session is none the worse for it
    rename(ann, 'a', 'still working')
    await eventually(() => expect(nodeOf(bob, 'a').name).toBe('still working'))
  })
})

describe('who else is here', () => {
  it('shows each person the others, where their pointer is and what they have selected, and that they have gone', async () => {
    const { ann, bob } = await pair()
    ann.live.useLive.getState().setMe({ name: 'Ann', color: '#4F7FF2' })
    bob.live.useLive.getState().setMe({ name: 'Bob', color: '#3DB87F' })
    await eventually(() => {
      expect(bob.live.useLive.getState().peers).toMatchObject([{ name: 'Ann', color: '#4F7FF2', role: 'edit' }])
      expect(ann.live.useLive.getState().peers).toMatchObject([{ name: 'Bob', color: '#3DB87F', role: 'edit' }])
    })
    ann.live.pointAt([3.5, 4.25])
    ann.store.getState().select(['a', 'b'])
    await eventually(() => expect(bob.live.useLive.getState().peers[0]).toMatchObject({ cursor: [3.5, 4.25], selection: ['a', 'b'] }))
    // the server's name for a person is not the key their browser sent
    expect(bob.live.useLive.getState().peers[0].id).toMatch(/^[0-9a-f]{16}$/)
    await ann.close()
    await eventually(() => expect(bob.live.useLive.getState().peers).toEqual([]))
  })

  it('tells a viewer from an editor', async () => {
    const { ann, bob: eve } = await pair('view')
    await eventually(() => expect(ann.live.useLive.getState().peers).toMatchObject([{ role: 'view' }]))
    expect(eve.live.useLive.getState().peers).toMatchObject([{ role: 'edit' }])
  })

  it('keeps one room\'s people out of another\'s', async () => {
    const { ann, bob } = await pair()
    const other = await pair()
    await eventually(() => expect(other.ann.live.useLive.getState().peers.length).toBe(1))
    expect(ann.live.useLive.getState().peers.length).toBe(1)
    move(other.ann, 'a', 33, 33)
    await agreed(other.ann, other.bob)
    expect(nodeOf(bob, 'a').x).toBe(0)
  })
})

describe.skipIf(!!DEPLOYED)('when the room is full', () => {
  it('still syncs the one too many, by asking, and says why they see nobody', async () => {
    const full = await startServer({ env: { CLOUDMILL_SYNC_MAX_PEERS: '1' } })
    try {
      vi.stubEnv('VITE_SYNC_URL', full.url)
      const ann = await person()
      const { saveDoc } = await import('../core/storage')
      const doc = starter()
      saveDoc(doc)
      const link = await ann.live.share(doc.id)
      await ann.open(doc.id)
      const bob = await person()
      await bob.open(await bob.live.join(link.token))
      await eventually(() => expect(bob.live.useLive.getState().live).toMatchObject({ crowded: true, ready: true }))
      expect(shared(bob.doc())).toEqual(shared(ann.doc()))
      // what the one too many does goes out at once; what the others do reaches them at the next ask
      rename(bob, 'a', 'from the crowd')
      await eventually(() => expect(nodeOf(ann, 'a').name).toBe('from the crowd'))
      move(ann, 'b', 14, 2)
      await eventually(() => expect(nodeOf(bob, 'b').x).toBe(14), 30_000)
      // somebody leaves, and the stream is let in the next time it is tried
      await ann.close()
      await eventually(() => expect(bob.live.useLive.getState().live!.crowded).toBe(false), 45_000)
    } finally {
      for (const p of people) await p.close()
      await full.stop()
    }
  })
})

describe.skipIf(!!DEPLOYED)('when the server goes away and comes back', () => {
  it('keeps what was shared, takes what was done meanwhile, and carries on', async () => {
    const data = dataDir()
    const port = await freePort()
    let durable = await startServer({ port, data: data.path })
    try {
      vi.stubEnv('VITE_SYNC_URL', durable.url)
      const { ann, bob } = await pair()
      move(ann, 'b', 14, 2)
      await agreed(ann, bob)
      // a deploy: the server is told to stop
      await durable.stop()
      rename(ann, 'a', 'while it was away')
      bob.store.getState().apply((d) => ({ ...d, nodes: [...d.nodes, node('d', 'ec2', 20, 20)] }))
      await eventually(() => expect(ann.live.useLive.getState().live!.phase).toBe('offline'))
      expect(ann.live.useLive.getState().live!.pending).toBeGreaterThan(0)
      durable = await startServer({ port, data: data.path })
      // the browser notices the network is back; without that it would try again by itself a little later
      for (const p of [ann, bob]) void p.session!.replica.syncNow()
      await agreed(ann, bob)
      expect(nodeOf(bob, 'a').name).toBe('while it was away')
      expect(ids(ann.doc())).toEqual(['a', 'b', 'c', 'd'])
      expect(nodeOf(ann, 'b')).toMatchObject({ x: 14, y: 2 })
      // the stream is open again too: a change is heard of without being asked for
      move(bob, 'c', 5, 15)
      await eventually(() => expect(nodeOf(ann, 'c')).toMatchObject({ x: 5, y: 15 }))
      // and somebody new still gets everything from what was kept on disk
      await durable.kill()
      durable = await startServer({ port, data: data.path })
      const cy = await person()
      await cy.open(await cy.live.join(ann.links.useLinks.getState().links[ann.docId].token))
      await eventually(() => expect(shared(cy.doc())).toEqual(shared(ann.doc())))
    } finally {
      for (const p of people) await p.close()
      await durable.kill()
      data.drop()
    }
  })
})
