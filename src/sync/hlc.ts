/**
 * A hybrid logical clock: the timestamps every change is stamped with.
 *
 * Deciding between two changes by "the later one wins" needs stamps that respect what each replica had seen, even
 * when wall clocks disagree: once a replica has seen a change, its own next change must outrank it. This clock gives
 * that by never going backwards and by stepping past every stamp it is shown.
 *
 * A stamp is one number, `wallMs * 1024 + counter`: the counter tells apart changes made in the same millisecond, and
 * borrows from the milliseconds when it runs over, which only moves the clock forward. Stamps stay below 2^53, so they
 * are exact as JavaScript numbers. They are well past 32 bits, though, so nothing here uses the bit operators.
 */

/** How many stamps one millisecond holds. */
export const PER_MS = 1024

/** The largest valid stamp. Anything above it is not a clock reading: it is never given out and never followed. */
export const MAX_STAMP = Number.MAX_SAFE_INTEGER

/** The last millisecond that still has room for a stamp. */
const LAST_MS = Math.floor(MAX_STAMP / PER_MS)

const valid = (stamp: unknown): stamp is number => typeof stamp === 'number' && Number.isInteger(stamp) && stamp >= 0 && stamp <= MAX_STAMP

export class Hlc {
  private at = 0

  /** Start from a stamp kept from an earlier session, so a restart never steps back. A seed that is not a valid stamp is ignored. */
  constructor(seed = 0) {
    this.observe(seed)
  }

  /** The latest stamp given out or seen. */
  get last(): number {
    return this.at
  }

  /**
   * The next stamp, given the wall clock in ms: the wall clock's own reading if that is ahead, otherwise one more than
   * the last. Always more than every stamp before it, whatever the wall clock does. The one exception is a clock that has
   * reached the largest stamp there is, which stays there.
   */
  now(wallMs: number): number {
    // a wall clock that is not a number, or is before the epoch, counts as 0; one beyond the range as the last millisecond in it
    const ms = Number.isFinite(wallMs) ? Math.min(Math.max(Math.floor(wallMs), 0), LAST_MS) : 0
    this.at = Math.min(Math.max(ms * PER_MS, this.at + 1), MAX_STAMP)
    return this.at
  }

  /** Step past a stamp seen on someone else's change. One at or behind the clock changes nothing, and so does one that is not valid. */
  observe(stamp: unknown): void {
    if (valid(stamp) && stamp > this.at) this.at = stamp
  }
}

/** The wall clock part of a stamp, in ms since the epoch. */
export const wallOf = (stamp: number): number => Math.floor(stamp / PER_MS)
