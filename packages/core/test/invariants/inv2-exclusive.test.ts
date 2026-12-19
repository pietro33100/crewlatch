// SPDX-License-Identifier: Apache-2.0
// Invariant 2: no two exclusive leases held by different agents overlap.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { overlaps } from "../../src/index.js";
import { PATTERNS, runWalk, walkArb } from "../arb.js";
import { checkExclusiveLeases, nowOf } from "../check.js";
import { numRuns, Room } from "../helpers.js";

describe("inv2: exclusive leases of different agents never overlap", () => {
  it("holds after every step of every walk, at every clock value", async () => {
    await fc.assert(
      fc.property(walkArb(), ({ universe, syms }) => {
        runWalk(universe, syms, (room) => checkExclusiveLeases(room.state, nowOf(room)));
      }),
      { numRuns: numRuns() },
    );
  });

  it("a second agent's overlapping exclusive acquire is refused while the first is live", async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom(...PATTERNS),
        fc.constantFrom(...PATTERNS),
        fc.boolean(),
        (p, q, ci) => {
          const room = new Room({ case_insensitive: ci, shared_paths: [] });
          room.okAs("a1", "lease_acquire", { patterns: [p], mode: "exclusive" });
          const r = room.as("a2", "lease_acquire", { patterns: [q], mode: "exclusive" });
          const clash = overlaps(p, q, { caseInsensitive: ci });
          expect(r.outcome.ok).toBe(!clash);
          if (!r.outcome.ok) expect(r.outcome.error.code).toBe("conflict");
          // a1 may overlap its own lease, but not a2's: it gets q only if a2 doesn't hold it.
          expect(
            room.as("a1", "lease_acquire", { patterns: [q], mode: "exclusive" }).outcome.ok,
          ).toBe(!r.outcome.ok);
        },
      ),
      { numRuns: numRuns() },
    );
  });
});
