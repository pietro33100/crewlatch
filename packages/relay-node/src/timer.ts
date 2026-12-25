// SPDX-License-Identifier: Apache-2.0
// Calls something at a time on the wall clock. Tests put their own in its place.

/** Runs `fn` once the clock reads `at` or later. Returns a way to call it off. */
export type Schedule = (at: number, fn: () => void) => () => void;

/** How long to go without looking at the clock. */
const LOOK_MS = 60_000;

/**
 * One long setTimeout would do, but for two things: beyond 24.8 days it fires
 * at once, and it doesn't count the time a laptop sleeps, so it could be hours
 * late. So it looks at the clock at least once a minute.
 */
export const wallClock =
  (now: () => number): Schedule =>
  (at, fn) => {
    let timer: ReturnType<typeof setTimeout>;
    const wait = (): void => {
      timer = setTimeout(
        () => {
          if (now() >= at) fn();
          else wait();
        },
        Math.min(Math.max(at - now(), 0), LOOK_MS),
      );
    };
    wait();
    return () => clearTimeout(timer);
  };
