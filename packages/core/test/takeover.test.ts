// SPDX-License-Identifier: Apache-2.0
// A16: what your own ended session left leased gives way to your next one. Only
// that: automatic leases, without a task, of an offline agent of the same member.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkEdit, overlaps, pickTask, within } from "../src/index.js";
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

  it("moves a lease only if all of it was asked for", () => {
    const r = room();
    r.okAs("a2", "lease_acquire", auto("src/a.ts", "src/b.ts"));
    r.disconnect("a2");
    // Half of it would leave src/b.ts either open to teammates or in two hands.
    expect(checkEdit(r.state, "a3", "src/a.ts", r.now)).toMatchObject({ kind: "blocked" });
    expect(code(r.as("a3", "lease_acquire", auto("src/a.ts")))).toBe("conflict");
    r.okAs("a3", "lease_acquire", auto("src/**"));
    expect(held(r, "a2")).toEqual([]);
  });

  it("never leaves a file with both agents, however the old one's leases overlap", () => {
    // Found by the walks in CI, when a lease still moved whole: a3 got docs/z.md with
    // the first lease, and a2 kept it through the second.
    const r = room();
    r.okAs("a2", "lease_acquire", auto("src/a/**", "docs/z.md"));
    r.okAs("a2", "lease_acquire", auto("docs/z.md"));
    r.disconnect("a2");
    r.as("a3", "lease_acquire", auto("src/a/**"));
    checkExclusiveLeases(r.state, r.now);
    r.okAs("a3", "lease_acquire", auto("src/a/**", "docs/z.md"));
    checkExclusiveLeases(r.state, r.now);
    expect(held(r, "a2")).toEqual([]);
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

  it("holds for any leases and any request: who gets the files, and that nobody shares them", async () => {
    const some = fc.uniqueArray(fc.constantFrom(...PATTERNS), { minLength: 1, maxLength: 3 });
    const lease = fc.record({
      patterns: some,
      auto: fc.integer({ min: 0, max: 3 }).map((n) => n > 0),
    });
    await fc.assert(
      fc.property(
        fc.array(lease, { minLength: 1, maxLength: 4 }),
        some,
        fc.constantFrom("a1", "a3"),
        fc.boolean(),
        fc.boolean(),
        (left, asked, asker, gone, ci) => {
          const r = room({ case_insensitive: ci });
          const o = { caseInsensitive: ci };
          for (const l of left)
            r.okAs("a2", "lease_acquire", { ...auto(...l.patterns), auto: l.auto });
          if (gone) r.disconnect("a2");
          /** The rule, for any set of files: some lease on them doesn't give way. */
          const refused = (want: readonly string[]): boolean =>
            left.some(
              (l) =>
                l.patterns.some((p) => want.some((q) => overlaps(p, q, o))) &&
                !(
                  gone &&
                  l.auto &&
                  AGENT_MEMBER[asker] === "m2" &&
                  l.patterns.every((p) => want.some((q) => within(p, q, o)))
                ),
            );
          for (const f of FILES) {
            const kind = checkEdit(r.state, asker, f, r.now).kind;
            expect(kind, f).toBe(refused([f]) ? "blocked" : "free");
          }
          const before = r.state.leases;
          const got = r.as(asker, "lease_acquire", auto(...asked));
          expect(got.outcome.ok).toBe(!refused(asked));
          if (!got.outcome.ok) expect(r.state.leases).toEqual(before);
          checkExclusiveLeases(r.state, r.now);
          // Whatever a2 had stays closed to Ada, whoever asked and whatever they got.
          if (asker === "a1") return;
          for (const p of left.flatMap((l) => l.patterns)) {
            expect(naiveConflict(r.state, "a1", [p], r.now), p).toBe(true);
          }
        },
      ),
      { numRuns: numRuns(1_000) },
    );
  });
});
