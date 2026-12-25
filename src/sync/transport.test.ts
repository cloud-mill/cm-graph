/**
 * The HTTP transport against a `fetch` that is a stand-in: what it asks for, what it makes of each kind of answer,
 * and how it keeps the event stream open and takes it apart.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type ServerEvent, type TransportFailure } from './api'
import { TransportError, httpTransport, sseParser } from './transport'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
/** A request that gets no answer until it is given up on. */
const silent = (init: RequestInit) => new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError'))))

type Call = { url: string; init: RequestInit }
/** A `fetch` that answers with whatever `answer` gives, and remembers what it was asked. */
function stub(answer: (call: Call, n: number) => Response | Promise<Response>) {
  const calls: Call[] = []
  const fetch = ((input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { url: String(input), init }
    calls.push(call)
    try { return Promise.resolve(answer(call, calls.length)) } catch (e) { return Promise.reject(e) }
  }) as typeof globalThis.fetch
  return { fetch, calls }
}

/** How a call failed, as the engine would read it. */
async function failure(work: Promise<unknown>): Promise<TransportFailure> {
  try { await work } catch (e) { expect(e).toBeInstanceOf(TransportError); return (e as TransportError).failure }
  throw new Error('the call gave an answer')
}

const PUSH = { clientId: 'c1', generation: 1, ops: [{ opId: 'o1', collection: 'nodes', id: 'n1', kind: 'put' as const, data: { v: 1 }, updatedAt: 5, generation: 1 }] }
const PUSHED = { generation: 1, outcomes: [{ opId: 'o1', result: { kind: 'applied', seq: 4 } }] }
const PAGE = { generation: 1, changes: [], cursor: 4, hasMore: false }
const SNAPSHOT = { generation: 1, cursor: 4, records: [] }

describe('requests', () => {
  it('pushes as JSON, with the token', async () => {
    const { fetch, calls } = stub(() => json(PUSHED))
    expect(await httpTransport({ baseUrl: 'https://sync.test', token: 'secret', fetch }).push(PUSH)).toEqual(PUSHED)
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://sync.test/v1/push')
    expect(calls[0].init.method).toBe('POST')
    expect(calls[0].init.headers).toEqual({ Authorization: 'Bearer secret', 'Content-Type': 'application/json' })
    expect(JSON.parse(calls[0].init.body as string)).toEqual(PUSH)
  })

  it('pulls from a place in the feed, and takes a snapshot', async () => {
    const { fetch, calls } = stub(({ url }) => json(url.includes('snapshot') ? SNAPSHOT : PAGE))
    const transport = httpTransport({ baseUrl: 'https://sync.test/mounted///', token: 't', fetch })
    expect(await transport.pull(17, 500)).toEqual(PAGE)
    expect(await transport.snapshot()).toEqual(SNAPSHOT)
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([['GET', 'https://sync.test/mounted/v1/changes?since=17&limit=500'], ['GET', 'https://sync.test/mounted/v1/snapshot']])
    // nothing is sent with a request that has no body, and the token goes with every one
    expect(calls[0].init.body).toBeUndefined()
    expect(calls[1].init.headers).toEqual({ Authorization: 'Bearer t' })
  })

  it('uses the page\'s own fetch when it is given none', async () => {
    const { fetch, calls } = stub(() => json(SNAPSHOT))
    vi.stubGlobal('fetch', fetch)
    expect(await httpTransport({ baseUrl: 'http://localhost:1', token: 't' }).snapshot()).toEqual(SNAPSHOT)
    expect(calls).toHaveLength(1)
  })

  it('reads a refused push as the workspace having been replaced', async () => {
    const { fetch } = stub(() => json({ generation: 7 }, 409))
    expect(await failure(httpTransport({ baseUrl: 'http://s', token: 't', fetch }).push(PUSH))).toEqual({ kind: 'stale', generation: 7 })
  })

  it('reads a refused token as that, and every other status as "try again later"', async () => {
    for (const status of [401, 403]) {
      const { fetch } = stub(() => new Response('no', { status }))
      expect(await failure(httpTransport({ baseUrl: 'http://s', token: 't', fetch }).pull(0, 1))).toEqual({ kind: 'unauthorized' })
    }
    // queued work must never be dropped because something on the way answered oddly
    for (const status of [400, 404, 413, 429, 500, 502, 503]) {
      const { fetch } = stub(() => new Response('<html>', { status }))
      expect(await failure(httpTransport({ baseUrl: 'http://s', token: 't', fetch }).push(PUSH))).toEqual({ kind: 'unavailable', detail: `http status ${status}` })
    }
    // a 409 that does not say which generation is not the protocol's
    for (const body of [{ generation: 'seven' }, { error: 'conflict' }, [7]]) {
      const { fetch } = stub(() => json(body, 409))
      expect(await failure(httpTransport({ baseUrl: 'http://s', token: 't', fetch }).push(PUSH))).toEqual({ kind: 'unavailable', detail: 'http status 409' })
    }
    const { fetch } = stub(() => new Response('conflict', { status: 409 }))
    expect((await failure(httpTransport({ baseUrl: 'http://s', token: 't', fetch }).push(PUSH))).kind).toBe('unavailable')
  })

  it('reads no answer at all as "try again later", and says why', async () => {
    const { fetch } = stub(() => { throw new TypeError('Failed to fetch') })
    expect(await failure(httpTransport({ baseUrl: 'http://s', token: 't', fetch }).snapshot())).toEqual({ kind: 'unavailable', detail: 'Failed to fetch' })
    const odd = stub(() => Promise.reject('just a string'))
    expect(await failure(httpTransport({ baseUrl: 'http://s', token: 't', fetch: odd.fetch }).snapshot())).toEqual({ kind: 'unavailable', detail: 'just a string' })
  })

  it('does not take an answer that is not what the protocol says', async () => {
    const transport = (body: unknown) => httpTransport({ baseUrl: 'http://s', token: 't', fetch: stub(() => (typeof body === 'string' ? new Response(body) : json(body))).fetch })
    expect(await failure(transport('<html>not json').snapshot())).toEqual({ kind: 'unavailable', detail: 'the answer was not JSON' })
    const wrong = { kind: 'unavailable', detail: 'the answer was not what the protocol says' }
    for (const body of [null, [], { generation: 1 }, { generation: 1, outcomes: {} }, { generation: -1, outcomes: [] }, { generation: 1.5, outcomes: [] }]) expect(await failure(transport(body).push(PUSH))).toEqual(wrong)
    for (const body of [{ ...PAGE, hasMore: 'no' }, { ...PAGE, cursor: '4' }, { ...PAGE, changes: null }, { ...PAGE, generation: undefined }]) expect(await failure(transport(body).pull(0, 1))).toEqual(wrong)
    for (const body of [{ ...SNAPSHOT, records: 'none' }, { ...SNAPSHOT, cursor: null }, { ...SNAPSHOT, generation: '1' }, 'text']) expect(await failure(transport(body === 'text' ? '"text"' : body).snapshot())).toEqual(wrong)
  })

  it('gives up on a request that takes too long', async () => {
    const { fetch, calls } = stub(({ init }) => silent(init))
    const pending = failure(httpTransport({ baseUrl: 'http://s', token: 't', fetch, timeout: 5_000 }).push(PUSH))
    await vi.advanceTimersByTimeAsync(4_999)
    expect(calls[0].init.signal!.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls[0].init.signal!.aborted).toBe(true)
    expect(await pending).toEqual({ kind: 'unavailable', detail: 'no answer in time' })
  })

  it('gives up on an answer whose body never finishes arriving', async () => {
    const { fetch } = stub(({ init }) => {
      const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode('{"generation":')); init.signal!.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError'))) } })
      return new Response(body, { status: 200 })
    })
    const pending = failure(httpTransport({ baseUrl: 'http://s', token: 't', fetch, timeout: 1_000 }).snapshot())
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await pending).toEqual({ kind: 'unavailable', detail: 'no answer in time' })
  })

  it('allows a request a minute unless told otherwise, and stops the clock when it is answered', async () => {
    const slow = stub(({ init }) => silent(init))
    const pending = failure(httpTransport({ baseUrl: 'http://s', token: 't', fetch: slow.fetch }).snapshot())
    await vi.advanceTimersByTimeAsync(59_999)
    expect(slow.calls[0].init.signal!.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect((await pending).kind).toBe('unavailable')
    const quick = stub(() => json(SNAPSHOT))
    await httpTransport({ baseUrl: 'http://s', token: 't', fetch: quick.fetch }).snapshot()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(quick.calls[0].init.signal!.aborted).toBe(false)
  })

  it('ends what is under way when it is closed, and asks for nothing after', async () => {
    const { fetch, calls } = stub(({ init }) => silent(init))
    const transport = httpTransport({ baseUrl: 'http://s', token: 't', fetch })
    const pending = failure(transport.push(PUSH))
    await vi.advanceTimersByTimeAsync(10)
    transport.close()
    expect((await pending).kind).toBe('unavailable')
    expect(await failure(transport.snapshot())).toEqual({ kind: 'unavailable', detail: 'the transport is closed' })
    expect(calls).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('describes each failure in words', () => {
    expect(new TransportError({ kind: 'unavailable', detail: 'http status 500' }).message).toBe('server unavailable: http status 500')
    expect(new TransportError({ kind: 'stale', generation: 3 }).message).toBe('the server is on generation 3')
    expect(new TransportError({ kind: 'unauthorized' }).message).toBe('the server refused the token')
    expect(new TransportError({ kind: 'unauthorized' }).name).toBe('TransportError')
  })
})

/** An event stream held open by the test: `say` sends text down it, `end` closes it from the server's side. */
function stream(init: RequestInit) {
  let ctl!: ReadableStreamDefaultController<Uint8Array>
  let over = false
  const body = new ReadableStream<Uint8Array>({ start(c) { ctl = c } })
  init.signal!.addEventListener('abort', () => { if (!over) ctl.error(new DOMException('aborted', 'AbortError')); over = true })
  const encoder = new TextEncoder()
  return {
    response: new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    say: (text: string) => ctl.enqueue(encoder.encode(text)),
    bytes: (chunk: Uint8Array) => ctl.enqueue(chunk),
    end: () => { over = true; ctl.close() },
  }
}

/** A transport whose every event stream is held by the test. */
function listening(options: { onMessage?: (m: unknown) => void; silence?: number; eventsPath?: string; refuse?: (n: number) => Response | undefined } = {}) {
  const streams: ReturnType<typeof stream>[] = []
  const { fetch, calls } = stub(({ init }, n) => {
    const refused = options.refuse?.(n)
    if (refused) return refused
    const s = stream(init)
    streams.push(s)
    return s.response
  })
  const transport = httpTransport({ baseUrl: 'http://s', token: 'secret', fetch, onMessage: options.onMessage, silence: options.silence, eventsPath: options.eventsPath })
  const events: ServerEvent[] = []
  const stop = transport.events((e) => events.push(e))
  return { transport, stop, events, streams, calls, tick: (ms = 0) => vi.advanceTimersByTimeAsync(ms) }
}

describe('the event stream', () => {
  it('is asked for with the token, and says so each time it opens', async () => {
    const { calls, events, tick } = listening()
    await tick()
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('http://s/v1/events')
    expect(calls[0].init.headers).toEqual({ Authorization: 'Bearer secret', Accept: 'text/event-stream' })
    expect(events).toEqual([{ type: 'connected' }])
  })

  it('can be somewhere else', async () => {
    const { calls, tick } = listening({ eventsPath: '/v1/live?peer=p1' })
    await tick()
    expect(calls[0].url).toBe('http://s/v1/live?peer=p1')
  })

  it('gives each of the server\'s events as it arrives', async () => {
    const { events, streams, tick } = listening()
    await tick()
    streams[0].say('data: {"type":"changed","seq":7}\n\n')
    await tick()
    streams[0].say('data: {"type":"generationChanged","generation":3}\n\ndata: {"type":"changed","seq":8}\n\n')
    await tick()
    expect(events.slice(1)).toEqual([{ type: 'changed', seq: 7 }, { type: 'generationChanged', generation: 3 }, { type: 'changed', seq: 8 }])
  })

  it('puts an event together however the stream is cut up', async () => {
    const { events, streams, tick } = listening()
    await tick()
    const text = ': keep-alive\r\n\r\nevent: message\r\nid: 4\r\ndata: {"type":"changed",\r\ndata: "seq":9}\r\n\r\ndata:{"type":"changed","seq":10}\r\r'
    for (const piece of text) { streams[0].say(piece); await tick() }
    expect(events.slice(1)).toEqual([{ type: 'changed', seq: 9 }, { type: 'changed', seq: 10 }])
  })

  it('puts a character together when the stream is cut in the middle of it', async () => {
    const heard: unknown[] = []
    const { streams, tick } = listening({ onMessage: (m) => heard.push(m) })
    await tick()
    const bytes = new TextEncoder().encode('data: {"type":"presence","name":"naïve ☃ 🚀"}\n\n')
    for (const byte of bytes) { streams[0].bytes(Uint8Array.of(byte)); await tick() }
    expect(heard).toEqual([{ type: 'presence', name: 'naïve ☃ 🚀' }])
  })

  it('passes over what it cannot read, and what is not an event of the protocol goes to whoever asked for it', async () => {
    const heard: unknown[] = []
    const { events, streams, tick } = listening({ onMessage: (m) => heard.push(m) })
    await tick()
    streams[0].say([
      'data: not json', 'data: {"type":"changed"}', 'data: {"type":"changed","seq":"7"}', 'data: {"type":"generationChanged","generation":-1}',
      // the server never says `connected`: that is this side's to say
      'data: {"type":"connected"}', 'data: {"type":"presence","peer":"p1"}', 'data: {"no":"type"}', 'data: [1,2]', 'data: 7', 'data', 'retry: 500',
      'data: {"type":"changed","seq":11}',
    ].join('\n\n') + '\n\n')
    await tick()
    expect(events.slice(1)).toEqual([{ type: 'changed', seq: 11 }])
    expect(heard).toEqual([{ type: 'presence', peer: 'p1' }, { no: 'type' }, [1, 2], 7])
  })

  it('is not ended by a listener that throws', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    const streams: ReturnType<typeof stream>[] = []
    const { fetch } = stub(({ init }) => { const s = stream(init); streams.push(s); return s.response })
    const got: ServerEvent[] = []
    const transport = httpTransport({ baseUrl: 'http://s', token: 't', fetch, onMessage: () => { throw new Error('theirs') } })
    transport.events((e) => { got.push(e); throw new Error('mine') })
    await vi.advanceTimersByTimeAsync(0)
    streams[0].say('data: {"type":"other"}\n\ndata: {"type":"changed","seq":1}\n\n')
    await vi.advanceTimersByTimeAsync(0)
    expect(got).toEqual([{ type: 'connected' }, { type: 'changed', seq: 1 }])
    expect(said).toHaveBeenCalledTimes(3)
    transport.close()
  })

  it('is opened again when it ends, further and further apart, starting over once it works', async () => {
    // refused, unreachable, then open; then ended from the server's side each time
    const { events, streams, calls, tick } = listening({ refuse: (n) => (n === 1 ? new Response('no', { status: 401 }) : n === 2 ? (() => { throw new TypeError('unreachable') })() : n === 3 ? new Response(null, { status: 200 }) : undefined) })
    await tick()
    expect(calls).toHaveLength(1)
    await tick(999)
    expect(calls).toHaveLength(1)
    await tick(1)
    expect(calls).toHaveLength(2)
    await tick(2_000)
    // an answer with nothing to read is no stream
    expect(calls).toHaveLength(3)
    expect(events).toEqual([])
    await tick(4_000)
    expect(calls).toHaveLength(4)
    expect(events).toEqual([{ type: 'connected' }])
    // it worked, so the wait starts over
    streams[0].end()
    await tick(999)
    expect(calls).toHaveLength(4)
    await tick(1)
    expect(calls).toHaveLength(5)
    expect(events).toEqual([{ type: 'connected' }, { type: 'connected' }])
  })

  it('lets go of the body of an answer that is no stream, even one that will not be let go of', async () => {
    const { calls, events, tick } = listening({ refuse: (n) => (n === 1 ? new Response(new ReadableStream({ cancel() { throw new Error('stuck') } }), { status: 503 }) : undefined) })
    await tick(1_000)
    expect(calls).toHaveLength(2)
    expect(events).toEqual([{ type: 'connected' }])
  })

  it('never waits longer than half a minute between tries', async () => {
    const { calls, tick } = listening({ refuse: () => new Response('down', { status: 503 }) })
    await tick()
    const at: number[] = []
    let seen = 1
    for (let ms = 0; ms < 200_000; ms += 1_000) {
      await tick(1_000)
      if (calls.length > seen) { at.push(ms + 1_000); seen = calls.length }
    }
    const gaps = at.map((t, i) => t - (at[i - 1] ?? 0))
    expect(gaps.slice(0, 7)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000])
  })

  it('is taken for dead, and opened again, when it says nothing for too long', async () => {
    const { events, streams, calls, tick } = listening()
    await tick()
    // the server's keep-alives count as being heard from
    for (let i = 0; i < 6; i++) { await tick(15_000); streams[0].say(': keep-alive\n\n') }
    await tick(44_000)
    expect(calls).toHaveLength(1)
    await tick(1_000)
    expect(calls[0].init.signal!.aborted).toBe(true)
    await tick(1_000)
    expect(calls).toHaveLength(2)
    expect(events).toEqual([{ type: 'connected' }, { type: 'connected' }])
  })

  it('gives up on a stream that takes too long to open', async () => {
    const { fetch, calls } = stub(({ init }) => silent(init))
    httpTransport({ baseUrl: 'http://s', token: 't', fetch, silence: 2_000 }).events(() => {})
    await vi.advanceTimersByTimeAsync(2_000)
    expect(calls[0].init.signal!.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(calls).toHaveLength(2)
  })

  it('stops for good when whoever listens says so', async () => {
    const { stop, events, streams, calls, tick } = listening()
    await tick()
    stop()
    expect(calls[0].init.signal!.aborted).toBe(true)
    await tick(120_000)
    expect(calls).toHaveLength(1)
    expect(events).toEqual([{ type: 'connected' }])
    expect(vi.getTimerCount()).toBe(0)
    // and nothing that was already on its way is given after that
    expect(() => streams[0].say('data: {"type":"changed","seq":1}\n\n')).toThrow('Invalid state')
  })

  it('stops while it is waiting to try again', async () => {
    const { stop, calls, tick } = listening({ refuse: () => new Response('down', { status: 503 }) })
    await tick()
    stop()
    await tick(120_000)
    expect(calls).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('gives nothing more once stopped, though the stream had more to say', async () => {
    const heard: unknown[] = [], events: ServerEvent[] = []
    let held!: ReturnType<typeof stream>
    const { fetch } = stub(({ init }) => (held = stream(init)).response)
    const transport = httpTransport({ baseUrl: 'http://s', token: 't', fetch, onMessage: (m) => heard.push(m) })
    // all three events are in one piece of the stream: the listener stops on the first
    const stop = transport.events((e) => { events.push(e); if (e.type === 'changed') stop() })
    await vi.advanceTimersByTimeAsync(0)
    held.say('data: {"type":"changed","seq":1}\n\ndata: {"type":"changed","seq":2}\n\ndata: {"type":"presence"}\n\n')
    await vi.advanceTimersByTimeAsync(0)
    expect(events).toEqual([{ type: 'connected' }, { type: 'changed', seq: 1 }])
    expect(heard).toEqual([])
  })

  it('is stopped with the transport, every one of them, and is not started on a closed one', async () => {
    const { transport, calls, events, tick } = listening()
    const second: ServerEvent[] = []
    transport.events((e) => second.push(e))
    await tick()
    expect(calls).toHaveLength(2)
    transport.close()
    expect(calls.every((c) => c.init.signal!.aborted)).toBe(true)
    transport.events((e) => second.push(e))
    await tick(120_000)
    expect(calls).toHaveLength(2)
    expect([events, second]).toEqual([[{ type: 'connected' }], [{ type: 'connected' }]])
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('taking an event stream apart', () => {
  const parsed = (...chunks: string[]) => {
    const out: string[] = []
    const push = sseParser((data) => out.push(data))
    for (const chunk of chunks) push(chunk)
    return out
  }

  it('gives the data of each event, lines joined', () => {
    expect(parsed('data: one\n\ndata: two\ndata: three\n\n')).toEqual(['one', 'two\nthree'])
    expect(parsed('data:tight\n\ndata:  two spaces\n\ndata\n\n')).toEqual(['tight', ' two spaces', ''])
  })

  it('gives nothing for an event with no data, and nothing until an event is ended', () => {
    expect(parsed(': comment\n\nevent: ping\nid: 1\n\n\n\n')).toEqual([])
    expect(parsed('data: waiting\n')).toEqual([])
    expect(parsed('data: waiting\n', '\n')).toEqual(['waiting'])
  })

  it('takes any of the three line endings, also when one is cut in half', () => {
    expect(parsed('data: a\r\n\r\ndata: b\r\rdata: c\n\n')).toEqual(['a', 'b', 'c'])
    expect(parsed('data: a\r', '\n\r', '\ndata: b\r', '\r')).toEqual(['a', 'b'])
    // an event is given as soon as it is ended, without waiting to see what follows the carriage return
    expect(parsed('data: a\r\r')).toEqual(['a'])
    expect(parsed('data: a\r\r', '', '\ndata: b\n\n')).toEqual(['a', 'b'])
    expect(parsed('data: a\r', '\rdata: b\r\n', '\n')).toEqual(['a', 'b'])
  })

  it('lets go of text that is no event stream at all', () => {
    const out: string[] = []
    const push = sseParser((data) => out.push(data))
    push('x'.repeat((1 << 20) + 1))
    push('\n\ndata: after\n\n')
    expect(out).toEqual(['after'])
  })
})
