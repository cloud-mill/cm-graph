/**
 * Random ids: for a replica, for each change it queues, and for a page's place in a room.
 *
 * `crypto.randomUUID` is only there on a page that is served securely (HTTPS, or the machine's own `localhost`).
 * A development build opened from a phone on the same network is not one, and it should still be able to join a
 * session. `crypto.getRandomValues` is there on every page, and makes an id of the same kind.
 */
export function newId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  // the two marks of a random (version 4) UUID
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
