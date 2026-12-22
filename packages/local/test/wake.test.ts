// SPDX-License-Identifier: Apache-2.0
// When an idle session is woken, and above all when it isn't (ADR 0002, A18).
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Held, MAX_WAKES, promptedBy, WAKE_LINE, Waker } from "../src/wake.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

class Phone implements Held {
  said: string[] = [];
  wake(): void {
    this.said.push("wake");
  }
  bye(): void {
    this.said.push("bye");
  }
}
const make = () => {
  const s = { idle: true, urgent: false, verdicts: [] as string[], wakes: 0 };
  const w = new Waker({
    idle: () => s.idle,
    urgent: () => s.urgent,
    onVerdict: (v) => s.verdicts.push(v),
    onWake: () => {
      s.wakes += 1;
    },
  });
  const hold = (): Phone => {
    const p = new Phone();
    w.hold(p);
    return p;
  };
  return { s, w, hold };
};

describe("waking", () => {
  it("wakes an idle session for something urgent, whichever comes first", () => {
    const a = make();
    const p = a.hold();
    a.w.check();
    expect(p.said).toEqual([]);
    a.s.urgent = true;
    a.w.check();
    a.w.check();
    expect(p.said).toEqual(["wake"]);
    const b = make();
    b.s.urgent = true;
    expect(b.hold().said).toEqual(["wake"]);
  });

  it("never wakes a busy session, and lets the waiter go when a turn begins", () => {
    const { s, w, hold } = make();
    s.idle = false;
    s.urgent = true;
    const p = hold();
    w.check();
    vi.advanceTimersByTime(3_600_000);
    expect(p.said).toEqual([]);
    w.prompt("person");
    expect(p.said).toEqual(["bye"]);
  });

  it("keeps one waiter: a new one takes the place of the old", () => {
    const { s, w, hold } = make();
    const [p, q] = [hold(), hold()];
    expect(p.said).toEqual(["bye"]);
    w.drop(p); // the old one's line closing says nothing about the new one
    s.urgent = true;
    w.check();
    expect(q.said).toEqual(["wake"]);
    const gone = hold();
    w.drop(gone);
    vi.advanceTimersByTime(60_000);
    w.check();
    expect(gone.said).toEqual([]);
  });

  it("leaves 30 s between wakes, and then does it by itself", () => {
    const { s, w, hold } = make();
    s.urgent = true;
    hold();
    w.prompt("wake");
    const p = hold();
    vi.advanceTimersByTime(29_000);
    expect(p.said).toEqual([]);
    vi.advanceTimersByTime(1_100);
    expect(p.said).toEqual(["wake"]);
  });

  it("stops after 8 in a row, until a person writes", () => {
    const { s, w, hold } = make();
    s.urgent = true;
    for (let i = 0; i < 20; i++) {
      hold();
      vi.advanceTimersByTime(31_000);
      w.prompt("wake");
      w.prompt("machine");
    }
    expect(s.wakes).toBe(MAX_WAKES);
    expect(w.spent).toBe(true);
    w.prompt("person");
    expect(w.spent).toBe(false);
    hold();
    expect(s.wakes).toBe(MAX_WAKES + 1);
  });

  it("holds those limits whatever happens (property)", async () => {
    const step = fc.oneof(
      fc.record({ do: fc.constantFrom("hold", "drop", "check", "person", "wake", "machine") }),
      fc.record({ do: fc.constantFrom("idle", "busy", "urgent", "calm") }),
      fc.record({ do: fc.constant("pass"), ms: fc.integer({ min: 1, max: 90_000 }) }),
    );
    await fc.assert(
      fc.property(fc.array(step, { maxLength: 120 }), (steps) => {
        vi.setSystemTime(1_000_000);
        const { s, w } = make();
        const wakes: number[] = [];
        let inRow = 0;
        let last: Held | null = null;
        const phone = (): Held => ({
          wake: () => {
            expect(s.idle && s.urgent).toBe(true);
            expect(Date.now() - (wakes.at(-1) ?? 0)).toBeGreaterThanOrEqual(30_000);
            wakes.push(Date.now());
            inRow += 1;
            expect(inRow).toBeLessThanOrEqual(MAX_WAKES);
          },
          bye: () => {},
        });
        for (const x of steps) {
          if (x.do === "hold") {
            last = phone();
            w.hold(last);
          } else if (x.do === "drop" && last !== null) w.drop(last);
          else if (x.do === "check") w.check();
          else if (x.do === "idle" || x.do === "busy") s.idle = x.do === "idle";
          else if (x.do === "urgent" || x.do === "calm") s.urgent = x.do === "urgent";
          else if (x.do === "person" || x.do === "wake" || x.do === "machine") {
            if (x.do === "person") inRow = 0;
            w.prompt(x.do);
          } else if ("ms" in x) vi.advanceTimersByTime(x.ms);
        }
        w.close();
      }),
    );
  });
});

describe("whether wakes work on this Claude Code (U4)", () => {
  it("takes the woken turn's prompt as proof", () => {
    const { s, w, hold } = make();
    s.urgent = true;
    hold();
    vi.advanceTimersByTime(90);
    w.prompt("wake");
    vi.advanceTimersByTime(60_000);
    expect(s.verdicts).toEqual(["ok"]);
  });

  it("reports a wake that nothing came of", () => {
    const { s, hold } = make();
    s.urgent = true;
    hold();
    vi.advanceTimersByTime(20_000);
    expect(s.verdicts).toEqual(["broken"]);
  });

  it("draws nothing from a person typing first, a sleeping machine, or a later wake", () => {
    const typed = make();
    typed.s.urgent = true;
    typed.hold();
    typed.w.prompt("person");
    vi.advanceTimersByTime(60_000);
    expect(typed.s.verdicts).toEqual([]);

    const asleep = make();
    asleep.s.urgent = true;
    asleep.hold();
    vi.setSystemTime(Date.now() + 3_600_000); // the clock jumps, the timer doesn't
    vi.advanceTimersByTime(20_000);
    expect(asleep.s.verdicts).toEqual([]);

    const later = make();
    later.s.urgent = true;
    later.hold();
    later.w.prompt("wake");
    later.hold();
    vi.advanceTimersByTime(60_000); // Claude Code's own cap may have swallowed this one
    expect([later.s.wakes, later.s.verdicts]).toEqual([2, ["ok"]]);
  });
});

describe("who a prompt comes from (F55)", () => {
  it.each([
    ["fix the login", "person"],
    ["<div> is broken, see below", "person"],
    ["<my-button> does nothing when I click it", "person"],
    ["<some-new-event id='1'>\nhello</some-new-event>", "machine"],
    ["/crewlatch:say hi", "person"],
    ["<command-name>/clear</command-name>", "person"],
    ["<bash-input>ls</bash-input>", "person"],
    ["<local-command-stdout>x</local-command-stdout>", "person"],
    [`<task-notification>\n<summary>Stop hook feedback: ${WAKE_LINE}</summary>`, "wake"],
    ["<task-notification>\n<task-id>b1</task-id>", "machine"],
    ["<cross-session-message from='x'>hi</cross-session-message>", "machine"],
    [`I saw "${WAKE_LINE}", what is that?`, "person"],
    ["", "machine"],
  ])("%j: %s", (text, by) => {
    expect(promptedBy(text)).toBe(by);
  });
});
