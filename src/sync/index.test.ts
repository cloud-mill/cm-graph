/**
 * The parts together, through the door the app uses: replicas opened with `openReplica` on the HTTP transport, whose
 * `fetch` is answered by the fake server speaking the protocol's own JSON, status codes and event stream. What the
 * other tests check a part at a time (the engine over a wire of objects, the transport over canned answers) is
 * checked here joined up: a refused push really is a 409 that the transport reads and the engine acts on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as sync from './index'
import { type Fields, type PushRequest, type Replica, type ServerEvent, TransportError, httpTransport, memoryStore, openReplica } from './index'
import { FakeServer, type Wire } from '../test/sync/fakeServer'
import { settle, shownBy } from '../test/sync/kit'

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.UTC(2026, 0, 1))
})

let opened: Replica[] = []
afterEach(async () => {
  await Promise.all(opened.map((replica) => replica.close()))
  opened = []
  vi.useRealTimers()
})

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/** The fake server behind a `fetch`: the four endpoints of the protocol, for one client. */
function served(server: FakeServer, token = 'secret') {
  const wire = server.connect()
  const encoder = new TextEncoder()
  const streams = new Set<ReadableStreamDefaultController<Uint8Array>>()
  const asked: string[] = []
  const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    asked.push(`${init.method ?? 'GET'} ${url.pathname}`)
    if ((init.headers as Record<string, string>).Authorization !== `Bearer ${token}`) return json({ error: 'unauthorized' }, 401)
    try {
      if (url.pathname === '/v1/push') return json(await wire.push(JSON.parse(init.body as string) as PushRequest))
      if (url.pathname === '/v1/changes') return json(await wire.pull(Number(url.searchParams.get('since')), Number(url.searchParams.get('limit'))))
      if (url.pathname === '/v1/snapshot') return json(await wire.snapshot())
    } catch (e) {
      // what the real server answers: 409 with its generation to a push for another one, and an error status when it cannot answer
      if (e instanceof TransportError && e.failure.kind === 'stale') return json({ generation: e.failure.generation }, 409)
      return json({ error: 'unavailable' }, 503)
    }
    if (url.pathname !== '/v1/events') return json({ error: 'not found' }, 404)
    let mine!: ReadableStreamDefaultController<Uint8Array>
    const send = (message: unknown) => mine.enqueue(encoder.encode(`data: ${JSON.stringify(message)}\n\n`))
    // the server's own events; that the stream is open is the transport's to say, not the server's
    const stop = wire.events((event: ServerEvent) => { if (event.type !== 'connected' && streams.has(mine)) send(event) })
    const body = new ReadableStream<Uint8Array>({ start(ctl) { mine = ctl; streams.add(ctl) } })
    init.signal!.addEventListener('abort', () => {
      stop()
      if (streams.delete(mine)) mine.error(new DOMException('aborted', 'AbortError'))
    })
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
  }) as typeof globalThis.fetch
  /** Something that is not one of the protocol's events, down every open stream. */
  const say = (message: unknown) => { for (const ctl of streams) ctl.enqueue(encoder.encode(`data: ${JSON.stringify(message)}\n\n`)) }
  return { fetch, wire, say, asked }
}

interface Client { replica: Replica; wire: Wire; say: (message: unknown) => void; asked: string[]; messages: unknown[] }

async function client(server: FakeServer, token = 'secret'): Promise<Client> {
  const { fetch, wire, say, asked } = served(server)
  const messages: unknown[] = []
  const replica = await openReplica({ store: memoryStore(), transport: httpTransport({ baseUrl: 'https://sync.test/', token, fetch, onMessage: (m) => messages.push(m) }) })
  opened.push(replica)
  return { replica, wire, say, asked, messages }
}

const all = (c: Client) => shownBy(c.replica, ['nodes'])
const put = (id: string, data: Fields) => ({ kind: 'put' as const, collection: 'nodes', id, data })
const patch = (id: string, set: Fields) => ({ kind: 'patch' as const, collection: 'nodes', id, set })

describe('the sync client, as the app gets it', () => {
  it('offers the parts a replica is made from', () => {
    expect(Object.keys(sync).sort()).toEqual(['DEFAULT_CONFIG', 'FIELD_CLOCKS_KEY', 'TransportError', 'destroy', 'httpTransport', 'idbStore', 'memoryStore', 'newId', 'openReplica'])
    expect(sync.FIELD_CLOCKS_KEY).toBe('_f')
    expect(sync.DEFAULT_CONFIG).toEqual({ pushBatch: 200, pushBytes: 1_048_576, pullLimit: 500, flushDebounce: 25, retryInitial: 1_000, retryMax: 30_000, reconcileInterval: 300_000 })
  })

  it('keeps two replicas in step over HTTP: a change on one shows on the other without being asked for', async () => {
    const server = new FakeServer()
    const a = await client(server), b = await client(server)
    await settle()
    expect(a.replica.status().phase).toBe('synced')
    a.replica.write([put('n1', { name: 'api', x: 1 })])
    await settle()
    expect(all(b)).toEqual({ 'nodes/n1': { name: 'api', x: 1 } })
    // both change the record at once, each a different field: both changes are kept
    a.replica.write([patch('n1', { name: 'api-1' })])
    b.replica.write([patch('n1', { x: 2 })])
    await settle()
    expect(server.shown()).toEqual({ 'nodes/n1': { name: 'api-1', x: 2 } })
    expect(all(a)).toEqual(server.shown())
    expect(all(b)).toEqual(server.shown())
    expect(a.asked).toContain('POST /v1/push')
    expect(b.asked).toContain('GET /v1/changes')
    expect(a.asked.filter((x) => x === 'GET /v1/events')).toHaveLength(1)
  })

  it('reads a 409 for what it is: the queued change is restamped and goes to the new generation', async () => {
    const server = new FakeServer()
    server.seed('nodes', 'n1', { name: 'api', _f: { name: 5 } }, 5)
    const a = await client(server)
    await settle()
    // the workspace is replaced while this replica cannot hear of it
    a.wire.deaf = true
    server.restore([{ collection: 'nodes', id: 'n1', data: { name: 'restored', x: 0, _f: { name: 50, x: 50 } }, updatedAt: 50 }])
    a.replica.write([patch('n1', { name: 'mine' })])
    await settle()
    expect(a.replica.status()).toMatchObject({ phase: 'synced', pending: 0, generation: 2 })
    expect(server.shown()).toEqual({ 'nodes/n1': { name: 'mine', x: 0 } })
    expect(all(a)).toEqual(server.shown())
    expect(a.asked.filter((x) => x === 'POST /v1/push')).toHaveLength(2)
  })

  it('hears of a replaced workspace down the stream, and takes it', async () => {
    const server = new FakeServer()
    server.seed('nodes', 'n1', { name: 'api' }, 5)
    const a = await client(server)
    await settle()
    server.restore([{ collection: 'nodes', id: 'n2', data: { name: 'other' }, updatedAt: 50 }])
    await settle()
    expect(all(a)).toEqual({ 'nodes/n2': { name: 'other' } })
    expect(a.replica.status().generation).toBe(2)
  })

  it('says so when its token is refused', async () => {
    const a = await client(new FakeServer(), 'wrong')
    await settle()
    expect(a.replica.status().phase).toBe('unauthorized')
  })

  it('rides out the server being away', async () => {
    const server = new FakeServer()
    const a = await client(server)
    await settle()
    a.wire.cut()
    a.replica.write([put('n1', { v: 1 })])
    await settle()
    expect(a.replica.status()).toMatchObject({ phase: 'offline', pending: 1 })
    a.wire.down = false
    await settle(1_000)
    expect(a.replica.status()).toMatchObject({ phase: 'synced', pending: 0 })
    expect(server.shown()).toEqual({ 'nodes/n1': { v: 1 } })
  })

  it('passes on what else comes down the stream, and is not disturbed by it', async () => {
    const a = await client(new FakeServer())
    await settle()
    const before = a.asked.length
    a.say({ type: 'presence', peer: 'p1', cursor: { x: 1, y: 2 } })
    a.say({ type: 'presence', peer: 'p2' })
    await settle()
    expect(a.messages).toEqual([{ type: 'presence', peer: 'p1', cursor: { x: 1, y: 2 } }, { type: 'presence', peer: 'p2' }])
    expect(a.asked.length).toBe(before)
  })

  it('opens the stream again when it goes quiet, and looks at the server when it does', async () => {
    const server = new FakeServer()
    const a = await client(server)
    await settle()
    // a change the stream never mentions, as when the connection has died without saying so
    a.wire.deaf = true
    server.seed('nodes', 'missed', { v: 1 }, 60)
    await settle(44_000)
    expect(all(a)).toEqual({})
    // 45 s of nothing: taken for dead, opened again a second later, and the opening is a reason to pull
    await settle(2_500)
    expect(a.asked.filter((x) => x === 'GET /v1/events')).toHaveLength(2)
    expect(all(a)).toEqual({ 'nodes/missed': { v: 1 } })
  })
})
