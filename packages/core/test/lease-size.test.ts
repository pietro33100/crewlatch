// SPDX-License-Identifier: Apache-2.0
// A21: how many patterns can be leased at once, in a room and by one agent.
// Without a limit, leases alone could take a room's state past 50 MB.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { LIMITS, type RoomState, reduceEvent } from "../src/index.js";
import { MIN, numRuns, Room, SYSTEM, T0, task } from "./helpers.js";

const code = (r: ReturnType<Room["as"]>): string => (r.outcome.ok ? "ok" : r.outcome.error.code);
const files = (dir: string, n: number): string[] =>
  Array.from({ length: n }, (_, i) => `${dir}/f${i}.ts`);
const patterns = (s: RoomState, holder?: string): number =>
  Object.values(s.leases)
    .filter((l) => holder === undefined || l.holder === holder)
    .reduce((n, l) => n + l.patterns.length, 0);

const WIDE = LIMITS.patternsPerLease;
/** Fills up `agent`'s share, but for `free` patterns. */
const fill = (room: Room, agent: string, free = 0): void => {
  let left = LIMITS.patternsPerAgent - free;
  for (let i = 0; left > 0; i++) {
    const n = Math.min(WIDE, left);
    room.okAs(agent, "lease_acquire", {
      patterns: files(`${agent}/${i}`, n),
      mode: "exclusive",
      minutes: 600,
    });
    left -= n;
  }
};

describe("how much can be leased at once (A21)", () => {
  it("caps one agent's patterns, to the last one, and frees them on release", () => {
    const room = new Room();
    fill(room, "a1", 1);
    const two = { patterns: files("new", 2), mode: "exclusive" };
    expect(code(room.as("a1", "lease_acquire", two))).toBe("too_large");
    const last = room.okAs("a1", "lease_acquire", { patterns: ["new/a.ts"], mode: "shared" });
    expect(patterns(room.state, "a1")).toBe(LIMITS.patternsPerAgent);
    const one = { patterns: ["new/b.ts"], mode: "exclusive" };
    expect(code(room.as("a1", "lease_acquire", one))).toBe("too_large");
    expect(code(room.as("a2", "lease_acquire", one))).toBe("ok"); // others have their own share
    const { lease_ids } = (last.outcome as { result: unknown }).result as { lease_ids: string[] };
    room.okAs("a1", "lease_release", { lease_ids });
    expect(code(room.as("a1", "lease_acquire", { ...one, patterns: ["new/c.ts"] }))).toBe("ok");
  });

  it("caps the room's patterns, claims included", () => {
    const room = new Room({ shared_paths: [] });
    for (const a of ["a1", "a2", "a3"]) fill(room, a);
    fill(room, "a4", 1);
    room.run(SYSTEM, "agent_connect", { agent_id: "a9", member_id: "m1", machine_label: "box" });
    room.tasks([task("big", { touches: ["x/**", "y/**"] }), task("small", { touches: ["z/**"] })]);
    const as9 = (type: string, payload: unknown) =>
      room.run({ kind: "member", member_id: "m1", agent_id: "a9" }, type, payload);
    const before = room.state;
    expect(code(as9("claim_task", { id: "big" }))).toBe("too_large");
    expect(room.state).toBe(before); // all or nothing: no claim without its lease
    expect(code(as9("claim_task", { id: "small" }))).toBe("ok");
    expect(patterns(room.state)).toBe(LIMITS.patterns);
    const one = { patterns: ["w.ts"], mode: "shared" };
    expect(code(as9("lease_acquire", one))).toBe("too_large");
  });

  it("counts what is left after an ended session's leases have moved (A16)", () => {
    const room = new Room({ shared_paths: [] });
    room.okAs("a2", "lease_acquire", { patterns: ["mine.ts"], mode: "exclusive", auto: true });
    room.disconnect("a2");
    for (const a of ["a1", "a4"]) fill(room, a);
    fill(room, "a3", 1);
    // One more fits for a3, whose person is a2's too.
    room.okAs("a3", "lease_acquire", { patterns: ["mine.ts"], mode: "exclusive", auto: true });
    expect(patterns(room.state, "a2")).toBe(0);
    expect(patterns(room.state, "a3")).toBe(LIMITS.patternsPerAgent);
  });

  it("leaves a room alone that had more before the limit existed", () => {
    const room = new Room();
    let s = room.state;
    const id = (i: number): string => `L${s.seq + i}`;
    const first = id(1);
    for (let i = 0; i < LIMITS.patternsPerAgent / WIDE + 1; i++) {
      s = reduceEvent(s, {
        seq: s.seq + 1,
        at: T0,
        type: "lease_acquired",
        payload: {
          lease: {
            id: id(1),
            holder: "a1",
            task: null,
            patterns: files(`old/${i}`, WIDE),
            mode: "exclusive",
            expires_at: T0 + 30 * MIN,
            acquired_at: T0,
            auto: false,
          },
        },
      });
    }
    room.state = s;
    expect(patterns(s, "a1")).toBeGreaterThan(LIMITS.patternsPerAgent);
    expect(code(room.as("a1", "lease_renew", { lease_ids: [first] }))).toBe("ok");
    const one = { patterns: ["new.ts"], mode: "exclusive" };
    expect(code(room.as("a1", "lease_acquire", one))).toBe("too_large");
    expect(code(room.as("a1", "lease_release", { lease_ids: [first] }))).toBe("ok");
  });

  it("holds over any order of leasing and releasing, and refuses only what doesn't fit", async () => {
    // Nearly full, so that a short walk crosses both limits, back and forth.
    const full = new Room({ shared_paths: ["shared/**"] });
    for (const a of ["a1", "a2", "a3", "a4"]) fill(full, a, 60);
    const start = full.state;
    const agent = fc.constantFrom("a1", "a2", "a3", "a4");
    const step = fc.oneof(
      { weight: 3, arbitrary: fc.record({ agent, n: fc.integer({ min: 1, max: WIDE }) }) },
      { weight: 1, arbitrary: fc.record({ agent, drop: fc.nat(60) }) },
    );
    let refused = 0;
    await fc.assert(
      fc.property(fc.array(step, { minLength: 5, maxLength: 25 }), (steps) => {
        const room = new Room({ shared_paths: ["shared/**"] });
        room.state = start;
        for (const [i, s] of steps.entries()) {
          const held = patterns(room.state, s.agent);
          const all = patterns(room.state);
          if ("drop" in s) {
            const own = Object.values(room.state.leases).filter((l) => l.holder === s.agent);
            const l = own[s.drop % own.length];
            if (l === undefined) continue;
            room.okAs(s.agent, "lease_release", { lease_ids: [l.id] });
            expect(patterns(room.state)).toBe(all - l.patterns.length);
            continue;
          }
          // Half of them under a shared path, so that one command makes two leases.
          const half = Math.floor(s.n / 2);
          const wanted = [...files(`shared/${i}`, half), ...files(`own/${i}`, s.n - half)];
          const r = room.as(s.agent, "lease_acquire", { patterns: wanted, mode: "exclusive" });
          const fits = held + s.n <= LIMITS.patternsPerAgent && all + s.n <= LIMITS.patterns;
          expect(code(r)).toBe(fits ? "ok" : "too_large");
          expect(patterns(room.state)).toBe(all + (fits ? s.n : 0));
          if (!fits) refused += 1;
        }
      }),
      { numRuns: numRuns(100) },
    );
    expect(refused).toBeGreaterThan(0);
  });
});
