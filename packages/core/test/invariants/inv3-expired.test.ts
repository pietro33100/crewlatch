// SPDX-License-Identifier: Apache-2.0
// Invariant 3: an expired lease never blocks anything.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkEdit, effectiveNow, overlaps, splitShared } from "../../src/index.js";
import { PATTERNS, runWalk, walkArb } from "../arb.js";
import { checkExpiredNeverBlocks, naiveConflict, nowOf } from "../check.js";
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
        runWalk(universe, syms, (room, w) => {
          checkExpiredNeverBlocks(room.state, nowOf(room), [...AGENTS]);
          // A lease conflict refusal must come from a live exclusive lease of another agent.
          const st = w.step === null ? undefined : room.steps[w.step];
          if (st === undefined || st.result.outcome.ok || st.result.replayed) return;
          if (st.result.outcome.error.code !== "conflict" || st.actor.kind !== "member") return;
          const agent = st.actor.agent_id;
          if (agent === undefined || st.before.agents[agent]?.status === "offline") return;
          const p = st.cmd.payload as { id?: string; patterns?: string[]; mode?: string };
          const at = effectiveNow(st.before, st.now);
          const exclusive = (patterns: string[]) =>
            splitShared(st.before.settings, patterns).exclusive;
          if (st.cmd.type === "lease_acquire" && p.mode === "exclusive") {
            expect(naiveConflict(st.before, agent, exclusive(p.patterns ?? []), at)).toBe(true);
          }
          if (st.cmd.type === "claim_task" && p.id !== undefined) {
            const t = st.before.tasks[p.id];
            if (t?.status === "ready" && !st.before.paused) {
              expect(naiveConflict(st.before, agent, exclusive(t.touches), at)).toBe(true);
            }
          }
        });
      }),
      { numRuns: numRuns() },
    );
  });

  it("overlap itself ignores expiry; only blocking depends on it", () => {
    expect(overlaps("src/**", "src/a/x.ts", { caseInsensitive: false })).toBe(true);
  });
});
