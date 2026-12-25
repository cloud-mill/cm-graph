/**
 * The sync client: a replica of one Conflux workspace, kept in the browser.
 *
 *   const replica = await openReplica({ store: idbStore('room-1'), transport: httpTransport({ baseUrl, token }) })
 *   replica.subscribe((event) => { ... })
 *   replica.write([{ kind: 'patch', collection: 'nodes', id: 'n1', set: { name: 'web-1' } }])
 *
 * `api.ts` is the contract and says what each part promises. The parts: `state.ts` (the rules), `engine.ts` (when they
 * run), `transport.ts` (HTTP), `idb.ts` and `memory.ts` (where a replica is kept), `merge.ts` and `hlc.ts` (how two
 * changes to one record are told apart and put together), `id.ts` (random ids).
 */
export * from './api'
export { DEFAULT_CONFIG, openReplica } from './engine'
export { type HttpTransportOptions, TransportError, httpTransport } from './transport'
export { type MemoryStore, memoryStore } from './memory'
export { destroy, idbStore } from './idb'
export { newId } from './id'
