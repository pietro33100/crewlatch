// SPDX-License-Identifier: Apache-2.0
// The relay's own limits (DESIGN §9, A15). Room-state limits live in core.

export const LIMITS_RELAY = {
  /** Sockets per room, and of those, sockets that haven't said hello yet. */
  sockets: 256,
  unauthedSockets: 32,
  /**
   * Places that only admins get: whoever fills the rest, an admin gets in and
   * can remove them. A limit per member isn't enough for that, because one
   * person with an invite can join more than once.
   */
  adminSockets: 24,
  /** One member's share, so that a program gone wrong leaves room for the others. */
  socketsPerMember: 100,
  /** Failed hellos before the socket is closed with 4401. */
  helloFailures: 3,
  /** A socket must say hello within this long… */
  helloMs: 10_000,
  /** …and is stale after this long without a frame or a ping. */
  staleMs: 120_000,
  /** The liveness sweep's period while any socket is open. */
  sweepMs: 120_000,
  /** Commands per second per connection, and the burst allowed at once. */
  ratePerSec: 20,
  burst: 40,
  /** Usable invites per room. */
  invites: 100,
  /** How soon a failed alarm runs again (instead of the runtime's retries). */
  alarmRetryMs: 60_000,
  /** The earliest an alarm is armed for a deadline already due. */
  alarmFloorMs: 1_000,
  /** A clock this far behind the room's last event counts as a step back. */
  stepBackMs: 1_000,
} as const;

/**
 * A token bucket in integer thousandths of a command, so the refill is exact.
 * Time is the raw host clock; a clock that steps back adds nothing.
 */
export class RateLimiter {
  private milli: number = LIMITS_RELAY.burst * 1000;
  private last: number;
  constructor(now: number) {
    this.last = now;
  }
  take(now: number): boolean {
    if (now > this.last) {
      // ratePerSec per 1000 ms = ratePerSec thousandths per ms.
      const cap = LIMITS_RELAY.burst * 1000;
      this.milli = Math.min(cap, this.milli + (now - this.last) * LIMITS_RELAY.ratePerSec);
      this.last = now;
    }
    if (this.milli < 1000) return false;
    this.milli -= 1000;
    return true;
  }
}
