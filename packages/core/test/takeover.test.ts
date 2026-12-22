// SPDX-License-Identifier: Apache-2.0
// A16: what your own ended session left leased gives way to your next one. Only
// that: automatic leases, without a task, of an offline agent of the same member.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkEdit, overlaps, pickTask } from "../src/index.js";
import { FILES, PATTERNS } from "./arb.js";
import { checkExclusiveLeases, naiveConflict } from "./check.js";
import { AGENT_MEMBER, MIN, numRuns, Room, task } from "./helpers.js";

// a2 and a3 are both Bo's (m2); a1 is Ada's.
const room = (settings = {}): Room => new Room({ shared_paths: [], ...settings });
const auto = (...patterns: string[]) => ({ patterns, mode: "exclusive", auto: true });
const code = (r: ReturnType<Room["as"]>): string => (r.outcome.ok ? "ok" : r.outcome.error.code);
const held = (r: Room, agent: string) =>
  Object.values(r.state.leases)
    .filter((l) => l.holder === agent)
    .map((l) => ({ patterns: l.patterns, auto: l.auto, expires_at: l.expires_at }));

describe("your next session and what your last one left (A16)", () => {
  it("takes the file over, and says so in the log", () => {
    const r = room();
    r.okAs("a2", "lease_acquire", auto("src/farewell.js"));
    r.disconnect("a2");
    expect(checkEdit(r.state, "a3", "src/farewell.js", r.now)).toMatchObject({ kind: "free" });
    const got = r.okAs("a3", "lease_acquire", auto("src/farewell.js"));
    expect(
      got.events.map((e) => [e.type, "reason" in e.payload ? e.payload.reason : null]),
    ).toEqual([
      ["lease_released", "taken_over"],
      ["lease_acquired", null],
    ]);
    expect(held(r, "a2")).toEqual([]);
    expect(checkEdit(r.state, "a3", "src/farewell.js", r.now)).toMatchObject({ kind: "mine" });
    // The old session comes back: the file is someone's again, and that isn't it.
    r.connect("a2");
    expect(checkEdit(r.state, "a2", "src/farewell.js", r.now)).toMatchObject({ kind: "blocked" });
  });

  it("changes nothing for teammates, online sessions, tasks, or leases asked for", () => {
    const cases: Array<[string, string, (r: Room) => void]> = [
      ["a teammate", "a1", (r) => r.disconnect("a2")],
      ["a session that is still on", "a3", () => {}],
      [
        "a lease asked for",
        "a3",
        (r) => {
          r.okAs("a2", "lease_acquire", { ...auto("src/x.ts"), auto: false });
          r.disconnect("a2");
        },
      ],
      [
        "a lease for a task",
        "a3",
        (r) => {
          r.tasks([task("t0")]);
          r.okAs("a2", "claim_task", { id: "t0" });
          r.okAs("a2", "lease_acquire", { ...auto("src/x.ts"), task: "t0" });
          r.disconnect("a2");
        },
      ],
    ];
    for (const [what, asker, set] of cases) {
      const r = room();
      r.okAs("a2", "lease_acquire", auto("src/x.ts"));
      set(r);
      const before = held(r, "a2");
      expect(checkEdit(r.state, asker, "src/x.ts", r.now), what).toMatchObject({ kind: "blocked" });
      expect(code(r.as(asker, "lease_acquire", auto("src/x.ts"))), what).toBe("conflict");
      expect(held(r, "a2"), what).toEqual(before);
    }
  });

  it("keeps the lease's other files from teammates, until it would have expired", () => {
    const r = room();
    r.okAs("a2", "lease_acquire", { ...auto("src/a.ts", "src/b.ts"), minutes: 20 });
    const until = r.now + 20 * MIN;
    r.disconnect("a2");
    r.advance(MIN);
    r.okAs("a3", "lease_acquire", { ...auto("src/a.ts"), minutes: 30 });
    expect(held(r, "a3")).toEqual([
      { patterns: ["src/b.ts"], auto: true, expires_at: until },
      { patterns: ["src/a.ts"], auto: true, expires_at: r.now + 30 * MIN },
    ]);
    expect(code(r.as("a1", "lease_acquire", auto("src/b.ts")))).toBe("conflict");
  });

  it("leaves an expired lease to the tick, which ends it as expired", () => {
    const r = room();
    r.okAs("a2", "lease_acquire", { ...auto("src/a.ts", "src/b.ts"), minutes: 5 });
    r.disconnect("a2");
    r.advance(5 * MIN);
    const got = r.okAs("a3", "lease_acquire", auto("src/a.ts"));
    expect(got.events.map((e) => e.type)).toEqual(["lease_acquired"]);
    expect(r.tick().events.map((e) => e.type)).toEqual(["lease_expired"]);
  });

  it("applies to claiming a task too, by name or by choice", () => {
    for (const payload of [{ id: "t0" }, {}]) {
      const r = room();
      r.tasks([task("t0", { touches: ["src/**"] })]);
      r.okAs("a2", "lease_acquire", auto("src/x.ts"));
      expect(pickTask(r.state, "a3", [], r.now)).toBeNull();
      r.disconnect("a2");
      expect(pickTask(r.state, "a1", [], r.now)).toBeNull();
      expect(code(r.as("a1", "claim_task", { id: "t0" }))).toBe("conflict");
      r.okAs("a3", "claim_task", payload);
      expect(held(r, "a2")).toEqual([]);
      expect(r.state.tasks.t0?.claimant).toBe("a3");
      expect(checkEdit(r.state, "a1", "src/x.ts", r.now)).toMatchObject({ kind: "blocked" });
    }
  });

  it("takes nothing if the request as a whole is refused", () => {
    const r = room();
    r.okAs("a2", "lease_acquire", auto("src/x.ts"));
    r.okAs("a1", "lease_acquire", auto("src/y.ts"));
    r.disconnect("a2");
    const before = r.state;
    expect(code(r.as("a3", "lease_acquire", auto("src/x.ts", "src/y.ts")))).toBe("conflict");
    expect(r.state.leases).toEqual(before.leases);
    // A shared lease blocks nobody, so it takes nothing either.
    r.okAs("a3", "lease_acquire", { ...auto("src/x.ts"), mode: "shared" });
    expect(held(r, "a2")).toHaveLength(1);
    expect(checkEdit(r.state, "a3", "src/x.ts", r.now)).toMatchObject({ kind: "free" });
  });

  it("holds for any patterns: who gets them, and nothing is left open on the way", async () => {
    const some = fc.uniqueArray(fc.constantFrom(...PATTERNS), { minLength: 1, maxLength: 3 });
    await fc.assert(
      fc.property(
        some,
        some,
        fc.constantFrom("a1", "a3"),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (left, asked, asker, isAuto, gone, ci) => {
          const r = room({ case_insensitive: ci });
          const o = { caseInsensitive: ci };
          r.okAs("a2", "lease_acquire", { ...auto(...left), auto: isAuto });
          if (gone) r.disconnect("a2");
          const clash = left.some((p) => asked.some((q) => overlaps(p, q, o)));
          const yields = isAuto && gone && AGENT_MEMBER[asker] === "m2";
          expect(naiveConflict(r.state, asker, asked, r.now)).toBe(clash && !yields);
          for (const f of FILES) {
            const covered = left.some((p) => overlaps(p, f, o));
            const kind = checkEdit(r.state, asker, f, r.now).kind;
            expect(kind, f).toBe(covered && !yields ? "blocked" : "free");
          }
          const got = r.as(asker, "lease_acquire", auto(...asked));
          expect(got.outcome.ok).toBe(!clash || yields);
          checkExclusiveLeases(r.state, r.now);
          // Whatever a2 had stays closed to Ada, whoever asked and whatever they got.
          if (asker === "a1") return;
          for (const p of left) expect(naiveConflict(r.state, "a1", [p], r.now), p).toBe(true);
        },
      ),
      { numRuns: numRuns() },
    );
  });
});
