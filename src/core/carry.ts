/**
 * Whether something is in the hand: a pointer is down on the canvas, or a drag has built a document of its own that it
 * will hand to the store when it is let go (see the top of canvas/Canvas.tsx).
 *
 * A press remembers the blueprint as it was picked up, works everything out from that, and the release writes the
 * result as it stands. On a shared blueprint a change from somebody else that reached the store in between would be
 * written over by it, as if this user had undone it. So while anything is held, such changes wait (collab/binding), and
 * are taken in the moment it is set down: after the release has been written, never before it.
 *
 * Module state, like the camera's: there is one canvas and one pair of hands.
 */
const held = new Set<string | number>()
const waiting = new Set<() => void>()

export const isCarrying = () => held.size > 0

// Not at once: whoever set it down is still inside the event that did, and writes what was carried to the store only
// after saying so. A microtask runs when that event's handler has returned
const tell = () => queueMicrotask(() => { if (!held.size) for (const run of [...waiting]) run() })

/**
 * Say that something has been picked up, or set down. `what` tells one hold from another (a pointer's id, or a name), so
 * that two fingers, or a finger and the document it is dragging, each let go for themselves. Saying the same again costs nothing.
 */
export function carry(what: string | number, on: boolean) {
  if (on) { held.add(what); return }
  if (held.delete(what) && !held.size) tell()
}

/** Nothing is held any more, whatever was: for when the canvas itself goes away with a press still on it. */
export function dropAll() {
  if (!held.size) return
  held.clear()
  tell()
}

/** Be told each time the last thing held has been set down and written. Gives back the way to stop being told. */
export function onSetDown(run: () => void): () => void {
  waiting.add(run)
  return () => { waiting.delete(run) }
}
