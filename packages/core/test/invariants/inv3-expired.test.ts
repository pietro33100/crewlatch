// SPDX-License-Identifier: Apache-2.0
// Invariant 3: an expired lease never blocks anything.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkEdit, overlaps } from "../../src/index.js";
import { PATTERNS, runWalk, walkArb } from "../arb.js";
import { checkExpiredNeverBlocks } from "../check.js";
import { AGENTS, MIN, numRuns, Room } from "../helpers.js";

const fileUnder = (p: string): string => (p.endsWith("/**") ? `${p.slice(0, -3)}/f.ts` : p);

describe("inv3: an expired lease never blocks", () => {
  it("before expiry it blocks; at or after expiry it doesn't, whether or not tick ran", async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom(...PATTERNS.filter((p) => p !== "package.json")),
        fc.integer({ min: 1, max: 120 }),
        fc.integer({ min: -30, max: 90 }),
        fc.boolean(),
        (p, minutes, offset, doTick) => {
          const room = new Room({ shared_paths: [] });
          room.okAs("a1", "lease_acquire", { patterns: [p], mode: "exclusive", minutes });
          room.advance(Math.max(0, minutes + offset) * MIN);
          if (doTick) room.tick();
          const expired = minutes + offset >= minutes;
          const edit = checkEdit(room.state, "a2", fileUnder(p), room.now);
          expect(edit.kind === "blocked").toBe(!expired);
          const r = room.as("a2", "lease_acquire", { patterns: [p], mode: "exclusive" });
          expect(r.outcome.ok).toBe(expired);
        },
      ),
      { numRuns: numRuns() },
    );
  });

  it("expired leases never block a claim whose touches overlap them", () => {
    const room = new Room({ shared_paths: [] });
    room.okAs("a1", "lease_acquire", { patterns: ["src/**"], mode: "exclusive", minutes: 5 });
    room.tasks([{ id: "t0", title: "t", goal: "g", done_when: "true", touches: ["src/a/x.ts"] }]);
    expect(room.as("a2", "claim_task", { id: "t0" }).outcome.ok).toBe(false);
    room.advance(5 * MIN);
    expect(room.as("a2", "claim_task", { id: "t0" }).outcome.ok).toBe(true);
  });

  it("in every walk, whatever blocks an edit is live", async () => {
    await fc.assert(
      fc.property(walkArb(), ({ universe, syms }) => {
        runWalk(universe, syms, (room) =>
          checkExpiredNeverBlocks(room.state, room.now, [...AGENTS]),
        );
      }),
      { numRuns: numRuns() },
    );
  });

  it("overlap itself ignores expiry; only blocking depends on it", () => {
    expect(overlaps("src/**", "src/a/x.ts", { caseInsensitive: false })).toBe(true);
  });
});
