/**
 * The network, over HTTP: Conflux's `/v1` endpoints with `fetch`.
 *
 * How an answer becomes what the engine acts on is the whole of this module's contract, and it is the same as in
 * Conflux's own client (`conflux-http`):
 *
 *   2xx with the JSON that was expected     the answer
 *   409 with `{"generation": n}`            `stale`: the workspace was replaced; nothing of the push was applied
 *   401, 403                                `unauthorized`
 *   anything else, or no answer at all      `unavailable`: try again later
 *
 * Nothing is tried twice here. What is safe to send again is for the engine to know.
 *
 * The server's events come down a request that is kept open. The browser's `EventSource` cannot send the token in a
 * header, so the stream is read from `fetch` and taken apart here. An event only ever means "pull now", so one that is
 * missed or cannot be read costs nothing. When the stream ends, cannot be made, or says nothing for too long, it is made
 * again: after 1 s, 2 s, 4 s and so on up to 30 s, starting over each time it works.
 */
import { type ChangesPage, type PushRequest, type PushResponse, type ServerEvent, type SnapshotPage, type Transport, type TransportFailure } from './api'

/** What a `Transport` throws. `failure` says what the engine should make of it. */
export class TransportError extends Error {
  constructor(readonly failure: TransportFailure) {
    super(failure.kind === 'unavailable' ? `server unavailable: ${failure.detail}` : failure.kind === 'stale' ? `the server is on generation ${failure.generation}` : 'the server refused the token')
    this.name = 'TransportError'
  }
}

export interface HttpTransportOptions {
  /** where the sync endpoints are mounted, e.g. `https://sync.example.com`; `/v1/...` is added to it */
  baseUrl: string
  /** sent as `Authorization: Bearer` with every request, the event stream included */
  token: string
  /** in place of the global `fetch`: for tests */
  fetch?: typeof fetch
  /** the path of the event stream, for a server that offers its events somewhere else or with more in them */
  eventsPath?: string
  /** given every message on the event stream that is JSON but is not one of Conflux's events */
  onMessage?: (message: unknown) => void
  /** how long a request may take before it is given up on, in ms */
  timeout?: number
  /**
   * How long the event stream may say nothing before it is taken for dead, in ms. The server sends a comment every
   * 15 s to keep the stream open, so three of those missed means the connection has gone without saying so, which
   * a browser does not notice by itself.
   */
  silence?: number
}

const unavailable = (detail: string) => new TransportError({ kind: 'unavailable', detail })
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0

const isPush = (v: unknown): v is PushResponse => isObj(v) && isCount(v.generation) && Array.isArray(v.outcomes)
const isPage = (v: unknown): v is ChangesPage => isObj(v) && isCount(v.generation) && isCount(v.cursor) && Array.isArray(v.changes) && typeof v.hasMore === 'boolean'
const isSnapshot = (v: unknown): v is SnapshotPage => isObj(v) && isCount(v.generation) && isCount(v.cursor) && Array.isArray(v.records)

/**
 * Takes a stream of server-sent events apart. Text goes in as it arrives, cut anywhere; `onData` is called with the
 * data of each complete event. Comments and every field but `data` are passed over.
 */
export function sseParser(onData: (data: string) => void): (chunk: string) => void {
  let buffer = ''
  let data: string[] = []
  const line = (text: string) => {
    if (text === '') {
      if (data.length) onData(data.join('\n'))
      data = []
      return
    }
    if (text.startsWith(':')) return
    const colon = text.indexOf(':')
    if ((colon < 0 ? text : text.slice(0, colon)) !== 'data') return
    const value = colon < 0 ? '' : text.slice(colon + 1)
    data.push(value.startsWith(' ') ? value.slice(1) : value)
  }
  /** the text so far ended in a carriage return: a line feed that opens the next piece is the other half of that line ending */
  let halfEnding = false
  return (chunk) => {
    if (chunk === '') return
    buffer += halfEnding && chunk.startsWith('\n') ? chunk.slice(1) : chunk
    halfEnding = false
    for (;;) {
      const end = /\r\n|\n|\r/.exec(buffer)
      if (!end) break
      line(buffer.slice(0, end.index))
      buffer = buffer.slice(end.index + end[0].length)
      // the line is ended, and given, at once: waiting to see whether a line feed follows would hold an event back until the stream next spoke
      halfEnding = end[0] === '\r' && buffer === ''
    }
    // no line of an event stream is this long: whatever is sending it is not one
    if (buffer.length > 1 << 20) buffer = ''
  }
}

export function httpTransport(options: HttpTransportOptions): Transport {
  const base = options.baseUrl.replace(/\/+$/, '')
  // called through a function of our own: the browser's `fetch` refuses to be called as anything but the window's
  const send: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init))
  const auth = { Authorization: `Bearer ${options.token}` }
  const timeout = options.timeout ?? 60_000
  const silence = options.silence ?? 45_000
  const eventsPath = options.eventsPath ?? '/v1/events'
  /** every request that is under way, so `close` can end them */
  const under = new Set<AbortController>()
  /** every event stream that is being listened to */
  const streams = new Set<() => void>()
  let closed = false

  async function request<T>(method: 'GET' | 'POST', path: string, body: unknown, expected: (v: unknown) => v is T): Promise<T> {
    if (closed) throw unavailable('the transport is closed')
    const ctl = new AbortController()
    under.add(ctl)
    let late = false
    const timer = setTimeout(() => { late = true; ctl.abort() }, timeout)
    try {
      let res: Response
      try {
        res = await send(base + path, {
          method,
          headers: body === undefined ? auth : { ...auth, 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: ctl.signal,
          cache: 'no-store',
        })
      } catch (e) {
        throw unavailable(late ? 'no answer in time' : String((e as Error)?.message ?? e))
      }
      if (res.status === 401 || res.status === 403) throw new TransportError({ kind: 'unauthorized' })
      if (!res.ok && res.status !== 409) throw unavailable(`http status ${res.status}`)
      let answer: unknown
      try {
        answer = await res.json()
      } catch {
        throw unavailable(late ? 'no answer in time' : 'the answer was not JSON')
      }
      if (res.status === 409) {
        if (isObj(answer) && isCount(answer.generation)) throw new TransportError({ kind: 'stale', generation: answer.generation })
        throw unavailable('http status 409')
      }
      if (!expected(answer)) throw unavailable('the answer was not what the protocol says')
      return answer
    } finally {
      clearTimeout(timer)
      under.delete(ctl)
    }
  }

  return {
    push: (req: PushRequest) => request('POST', '/v1/push', req, isPush),
    pull: (since: number, limit: number) => request('GET', `/v1/changes?since=${since}&limit=${limit}`, undefined, isPage),
    snapshot: () => request('GET', '/v1/snapshot', undefined, isSnapshot),

    events(listener: (event: ServerEvent) => void) {
      let stopped = closed
      let ctl: AbortController | null = null
      let pause: ReturnType<typeof setTimeout> | undefined
      let resume: (() => void) | undefined
      // what a listener does with an event is its own affair: it must not be able to end the stream
      const tell = (event: ServerEvent) => { if (!stopped) try { listener(event) } catch (e) { console.error(e) } }
      const message = (text: string) => {
        let m: unknown
        try { m = JSON.parse(text) } catch { return }
        const type = isObj(m) ? m.type : undefined
        if (type === 'changed') { if (isCount((m as { seq: unknown }).seq)) tell({ type, seq: (m as { seq: number }).seq }) }
        else if (type === 'generationChanged') { if (isCount((m as { generation: unknown }).generation)) tell({ type, generation: (m as { generation: number }).generation }) }
        // `connected` is this side's to say, each time the stream opens: the server never sends it
        else if (type !== 'connected' && !stopped) try { options.onMessage?.(m) } catch (e) { console.error(e) }
      }
      const run = async () => {
        let wait = 1000
        while (!stopped) {
          const mine = (ctl = new AbortController())
          under.add(mine)
          let watchdog: ReturnType<typeof setTimeout> | undefined
          const heard = () => { clearTimeout(watchdog); watchdog = setTimeout(() => mine.abort(), silence) }
          try {
            heard()
            const res = await send(base + eventsPath, { headers: { ...auth, Accept: 'text/event-stream' }, signal: mine.signal, cache: 'no-store' })
            if (res.ok && res.body) {
              wait = 1000
              tell({ type: 'connected' })
              const reader = res.body.getReader(), decoder = new TextDecoder(), parse = sseParser(message)
              for (;;) {
                const { done, value } = await reader.read()
                if (done) break
                heard()
                parse(decoder.decode(value, { stream: true }))
              }
            } else void res.body?.cancel().catch(() => {})
          } catch { /* unreachable, cut off, or silent for too long: all the same, and all answered by trying again */ }
          clearTimeout(watchdog)
          under.delete(mine)
          if (stopped) break
          await new Promise<void>((done) => { resume = done; pause = setTimeout(done, wait) })
          wait = Math.min(wait * 2, 30_000)
        }
      }
      const stop = () => {
        stopped = true
        streams.delete(stop)
        ctl?.abort()
        clearTimeout(pause)
        resume?.()
      }
      streams.add(stop)
      void run()
      return stop
    },

    close() {
      closed = true
      for (const stop of [...streams]) stop()
      for (const ctl of [...under]) ctl.abort()
    },
  }
}
