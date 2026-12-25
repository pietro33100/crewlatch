// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wallClock } from "../src/timer.js";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

describe("wallClock", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("goes off when the clock gets there, once, and not a millisecond before", () => {
    const fn = vi.fn();
    wallClock(Date.now)(90_000, fn);
    vi.advanceTimersByTime(89_999);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10 * MIN);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("waits for a time further off than setTimeout can count to", () => {
    const fn = vi.fn();
    wallClock(Date.now)(30 * DAY, fn);
    vi.advanceTimersByTime(30 * DAY - 1);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("notices within a minute that the clock went on without it, as after a laptop's sleep", () => {
    let skipped = 0;
    const fn = vi.fn();
    wallClock(() => Date.now() + skipped)(8 * 60 * MIN, fn);
    vi.advanceTimersByTime(30_000);
    skipped = 9 * 60 * MIN;
    vi.advanceTimersByTime(MIN);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("goes off at once for a time that has passed, but never inside the call", () => {
    const fn = vi.fn();
    wallClock(Date.now)(-5, fn);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("can be called off, also after it has looked at the clock", () => {
    const fn = vi.fn();
    const cancel = wallClock(Date.now)(5 * MIN, fn);
    vi.advanceTimersByTime(3 * MIN);
    cancel();
    vi.advanceTimersByTime(DAY);
    expect(fn).not.toHaveBeenCalled();
  });
});
