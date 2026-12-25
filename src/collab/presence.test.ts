/**
 * Who else is here: what this page says about itself and when, and what it makes of what the others say.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GONE_AFTER, REPEAT_EVERY, SEND_EVERY, type Peer, type PeerState, Presence, readState } from './presence'

const ME: PeerState = { name: 'Ann', color: '#4F7FF2', cursor: null, selection: [] }
const bob = (more: Partial<PeerState> = {}) => ({ type: 'presence', id: 'bob', role: 'edit', state: { name: 'Bob', color: '#3DB87F', cursor: [1, 2], selection: ['a'], ...more } })

function make(me: PeerState = ME) {
  const sent: PeerState[] = []
  const rosters: Peer[][] = []
  let fail = false
  let hold: (() => void) | null = null
  const presence = new Presence({
    me,
    onPeers: (peers) => rosters.push(peers),
    send: (state) => {
      sent.push(state)
      if (fail) return Promise.reject(new Error('offline'))
      return hold === null ? Promise.resolve() : new Promise<void>((done) => { const was = hold!; hold = () => { was(); done() } })
    },
  })
  return {
    presence, sent, rosters,
    peers: () => rosters[rosters.length - 1] ?? [],
    /** the stream opens: the server says who is here */
    join: (peers: unknown[] = []) => presence.receive({ type: 'roster', you: 'ann', peers }),
    failing: (on: boolean) => { fail = on },
    /** sends do not finish until the function this gives back is called */
    slow: () => { hold = () => {}; return () => { const was = hold!; hold = null; was() } },
  }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('what a peer said, made safe to draw', () => {
  it('keeps what is well formed', () => {
    expect(readState({ name: 'Bob', color: '#3DB87F', cursor: [1.5, -2], selection: ['a', 'b'] })).toEqual({ name: 'Bob', color: '#3DB87F', cursor: [1.5, -2], selection: ['a', 'b'] })
  })

  it('is nothing when it is not a state at all', () => {
    for (const v of [null, undefined, 'hi', 7, true]) expect(readState(v)).toBeNull()
  })

  it('repairs what anyone with the link might send', () => {
    const s = readState({ name: '   ', color: 'url(https://evil.test/x)', cursor: [1, 'two'], selection: 'all of it' })!
    expect(s).toEqual({ name: 'Someone', color: '#8792A8', cursor: null, selection: [] })
    expect(readState({ name: 'x'.repeat(500) })!.name.length).toBe(40)
    expect(readState({ name: 7, color: '#12345', cursor: [1, 2, 3] })).toEqual({ name: 'Someone', color: '#8792A8', cursor: null, selection: [] })
    expect(readState({ cursor: [Infinity, 0] })!.cursor).toBeNull()
    expect(readState({ cursor: [NaN, 0] })!.cursor).toBeNull()
    expect(readState({ cursor: null })!.cursor).toBeNull()
    const many = readState({ selection: [...Array.from({ length: 200 }, (_, i) => 'n' + i), 7, null, 'y'.repeat(200)] })!
    expect(many.selection.length).toBe(60)
    expect(readState({ selection: [7, null, 'y'.repeat(200), 'ok'] })!.selection).toEqual(['ok'])
  })
})

describe('what this page says', () => {
  it('says nothing until the stream is open, and then says who it is', async () => {
    const { presence, sent, join } = make()
    presence.set({ cursor: [1, 1] })
    await vi.advanceTimersByTimeAsync(1000)
    // the server keeps nobody's word who is not connected
    expect(sent).toEqual([])
    join()
    await vi.advanceTimersByTimeAsync(0)
    expect(sent).toEqual([{ ...ME, cursor: [1, 1] }])
  })

  it('sends a pointer on the move a few times a second, and always where it ended', async () => {
    const { presence, sent, join } = make()
    join()
    await vi.advanceTimersByTimeAsync(0)
    sent.length = 0
    // a second of pointer events, one every 4 ms
    for (let i = 1; i <= 250; i++) { presence.set({ cursor: [i, i] }); await vi.advanceTimersByTimeAsync(4) }
    await vi.advanceTimersByTimeAsync(SEND_EVERY)
    expect(sent.length).toBeGreaterThanOrEqual(10)
    expect(sent.length).toBeLessThanOrEqual(Math.ceil(1000 / SEND_EVERY) + 2)
    expect(sent[sent.length - 1].cursor).toEqual([250, 250])
  })

  it('does not send what has not changed', async () => {
    const { presence, sent, join } = make({ ...ME, cursor: [3, 3], selection: ['a'] })
    join()
    await vi.advanceTimersByTimeAsync(0)
    sent.length = 0
    presence.set({ cursor: [3, 3] })
    presence.set({ selection: ['a'] })
    presence.set({ name: 'Ann', color: '#4F7FF2' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(sent).toEqual([])
    presence.set({ selection: ['a', 'b'] })
    presence.set({ selection: ['b', 'a'] })
    presence.set({ cursor: null })
    await vi.advanceTimersByTimeAsync(SEND_EVERY)
    expect(sent).toEqual([{ ...ME, cursor: null, selection: ['b', 'a'] }])
  })

  it('never has two sends under way, and follows a slow one with the latest', async () => {
    const { presence, sent, join, slow } = make()
    const release = slow()
    join()
    await vi.advanceTimersByTimeAsync(0)
    expect(sent.length).toBe(1)
    presence.set({ cursor: [1, 1] })
    presence.set({ cursor: [2, 2] })
    await vi.advanceTimersByTimeAsync(5000)
    expect(sent.length).toBe(1)
    release()
    await vi.advanceTimersByTimeAsync(SEND_EVERY)
    expect(sent.length).toBe(2)
    expect(sent[1].cursor).toEqual([2, 2])
  })

  it('shrugs off a send that fails: the next one says it all again', async () => {
    const { presence, sent, join, failing } = make()
    failing(true)
    join()
    await vi.advanceTimersByTimeAsync(0)
    expect(sent.length).toBe(1)
    failing(false)
    presence.set({ cursor: [5, 5] })
    await vi.advanceTimersByTimeAsync(SEND_EVERY)
    expect(sent[1]).toEqual({ ...ME, cursor: [5, 5] })
  })

  it('says it again every so often with nothing new to say', async () => {
    const { sent, join } = make()
    join()
    await vi.advanceTimersByTimeAsync(0)
    expect(sent.length).toBe(1)
    await vi.advanceTimersByTimeAsync(REPEAT_EVERY * 4 + 5000)
    // it is how the server and the others know this page is still here
    expect(sent.length).toBeGreaterThanOrEqual(4)
    expect(sent.length).toBeLessThanOrEqual(6)
    expect(sent[sent.length - 1]).toEqual(ME)
  })

  it('says it again when the stream opens again, and at once when asked to', async () => {
    const { presence, sent, join } = make()
    join()
    await vi.advanceTimersByTimeAsync(10)
    join()
    await vi.advanceTimersByTimeAsync(0)
    expect(sent.length).toBe(2)
    await vi.advanceTimersByTimeAsync(10)
    presence.again()
    await vi.advanceTimersByTimeAsync(0)
    expect(sent.length).toBe(3)
  })

  it('cuts a selection to what is worth showing', async () => {
    const { presence, sent, join } = make({ ...ME, selection: Array.from({ length: 100 }, (_, i) => 'n' + i) })
    join()
    await vi.advanceTimersByTimeAsync(0)
    expect(sent[0].selection.length).toBe(60)
    presence.set({ selection: Array.from({ length: 500 }, (_, i) => 'm' + i) })
    await vi.advanceTimersByTimeAsync(SEND_EVERY)
    expect(sent[1].selection.length).toBe(60)
  })

  it('says nothing more once it is stopped', async () => {
    const { presence, sent, rosters, join } = make()
    join()
    presence.stop()
    await vi.advanceTimersByTimeAsync(REPEAT_EVERY * 3)
    presence.set({ cursor: [1, 1] })
    presence.again()
    presence.receive(bob())
    await vi.advanceTimersByTimeAsync(REPEAT_EVERY * 3)
    expect(sent).toEqual([])
    expect(rosters).toEqual([[]])
  })
})

describe('what the others say', () => {
  it('starts from the roster the server gives', () => {
    const { peers, join } = make()
    join([bob(), { id: 'eve', role: 'view', state: { name: 'Eve', color: '#E85C9C', cursor: null, selection: [] } }])
    expect(peers()).toEqual([
      { id: 'bob', role: 'edit', name: 'Bob', color: '#3DB87F', cursor: [1, 2], selection: ['a'] },
      { id: 'eve', role: 'view', name: 'Eve', color: '#E85C9C', cursor: null, selection: [] },
    ])
  })

  it('follows each of them as they move, and drops them when they leave', () => {
    const { presence, peers, rosters, join } = make()
    join()
    presence.receive(bob())
    expect(peers().map((p) => p.cursor)).toEqual([[1, 2]])
    presence.receive(bob({ cursor: [9, 9] }))
    expect(peers().map((p) => p.cursor)).toEqual([[9, 9]])
    presence.receive({ type: 'left', id: 'bob' })
    expect(peers()).toEqual([])
    // somebody leaving who was never here is no news
    const told = rosters.length
    presence.receive({ type: 'left', id: 'nobody' })
    expect(rosters.length).toBe(told)
  })

  it('keeps everyone in the order they arrived, whoever moves', () => {
    const { presence, peers, join } = make()
    join([bob()])
    presence.receive({ type: 'presence', id: 'cy', role: 'edit', state: { name: 'Cy', color: '#E5574F', cursor: null, selection: [] } })
    presence.receive(bob({ cursor: [4, 4] }))
    expect(peers().map((p) => p.id)).toEqual(['bob', 'cy'])
  })

  it('does not list this page among them', () => {
    const { presence, peers, join } = make()
    join([{ id: 'ann', role: 'edit', state: ME }])
    presence.receive({ type: 'presence', id: 'ann', role: 'edit', state: ME })
    expect(peers()).toEqual([])
  })

  it('starts over from the roster when the stream opens again', () => {
    const { peers, join } = make()
    join([bob()])
    expect(peers().length).toBe(1)
    join([])
    expect(peers()).toEqual([])
    join('everyone' as never)
    expect(peers()).toEqual([])
    join([null, 'somebody', 7])
    expect(peers()).toEqual([])
  })

  it('passes over what is not a message of its own', () => {
    const { presence, rosters, join } = make()
    join()
    const told = rosters.length
    for (const m of [null, 'hello', 7, {}, { type: 'changed', seq: 4 }, { type: 'roster' }, { type: 'left' }, { type: 'presence', id: 7, state: {} }, { type: 'presence', id: 'x', state: null }, { type: 'presence', id: 'x' }]) presence.receive(m)
    expect(rosters.length).toBe(told)
  })

  it('treats anyone who is not said to be only looking as somebody who can edit', () => {
    const { presence, peers, join } = make()
    join()
    presence.receive({ type: 'presence', id: 'x', role: 'admin', state: { name: 'X' } })
    expect(peers()[0].role).toBe('edit')
  })

  it('gives up on somebody who has gone quiet, whatever the server last said', async () => {
    const { presence, peers, join } = make()
    join([bob()])
    await vi.advanceTimersByTimeAsync(GONE_AFTER - 6000)
    presence.receive({ type: 'presence', id: 'cy', role: 'edit', state: { name: 'Cy' } })
    expect(peers().map((p) => p.id)).toEqual(['bob', 'cy'])
    await vi.advanceTimersByTimeAsync(12_000)
    expect(peers().map((p) => p.id)).toEqual(['cy'])
    // and one who keeps saying they are here is kept
    for (let i = 0; i < 10; i++) { await vi.advanceTimersByTimeAsync(REPEAT_EVERY); presence.receive({ type: 'presence', id: 'cy', role: 'edit', state: { name: 'Cy' } }) }
    expect(peers().map((p) => p.id)).toEqual(['cy'])
  })
})
