// SPDX-License-Identifier: Apache-2.0
// Invariant 1: a task has at most one claimant.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { runWalk, universeArb, walkArb } from "../arb.js";
import { checkClaimants } from "../check.js";
import { AGENTS, agentActor, numRuns, Room, task } from "../helpers.js";

describe("inv1: at most one claimant", () => {
  it("racing claims on one ready task give exactly one winner, in any order", async () => {
    await fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom(...AGENTS), { minLength: 2, maxLength: 4 }),
        fc.boolean(),
        fc.boolean(),
        (racers, byId, withTouches) => {
          const room = new Room();
          // Without touches, only the claim check itself can refuse the losers.
          room.tasks([
            task("t0", { touches: withTouches ? ["src/a/**"] : [] }),
            task("t1", { touches: ["docs/z.md"] }),
          ]);
          const results = racers.map((a) =>
            room.as(a, "claim_task", byId ? { id: "t0" } : { id: "t0", recent_paths: [] }),
          );
          const winners = results.filter((r) => r.outcome.ok);
          expect(winners).toHaveLength(1);
          expect(results[0]?.outcome.ok).toBe(true);
          for (const r of results.slice(1)) {
            expect(r.outcome.ok ? "ok" : r.outcome.error.code).toBe("conflict");
            expect(r.events).toHaveLength(0);
          }
          expect(room.state.tasks.t0?.claimant).toBe(racers[0]);
        },
      ),
      { numRuns: numRuns() },
    );
  });

  it("schedulers racing for the same work never double-claim", async () => {
    await fc.assert(
      fc.property(
        universeArb,
        fc.array(fc.constantFrom(...AGENTS), { minLength: 2, maxLength: 12 }),
        (u, order) => {
          const room = new Room({ case_insensitive: u.caseInsensitive });
          room.tasks(u.tasks, true);
          for (const a of order) room.as(a, "claim_task", {});
          checkClaimants(room.state);
          const claimed = Object.values(room.state.tasks).filter((t) => t.status === "claimed");
          expect(new Set(claimed.map((t) => t.id)).size).toBe(claimed.length);
        },
      ),
      { numRuns: numRuns() },
    );
  });

  it("every walk keeps one claimant per active task, and a claim only succeeds on a ready task", async () => {
    await fc.assert(
      fc.property(walkArb(), ({ universe, syms }) => {
        runWalk(universe, syms, (room, w) => {
          checkClaimants(room.state);
          if (w.step === null) return;
          const st = room.steps[w.step];
          if (st === undefined || st.cmd.type !== "claim_task" || !st.result.outcome.ok) return;
          if (st.result.events.length === 0) return; // an idempotent replay
          const claimed = st.result.events.find((e) => e.type === "task_claimed");
          expect(claimed).toBeDefined();
          if (claimed?.type !== "task_claimed") return;
          expect(st.before.tasks[claimed.payload.id]?.status).toBe("ready");
          expect(claimed.payload.agent_id).toBe(
            st.actor.kind === "member" ? st.actor.agent_id : undefined,
          );
        });
      }),
      { numRuns: numRuns() },
    );
  });

  it("a claim names the actor's own agent, never one passed in the payload", () => {
    const room = new Room();
    room.tasks([task("t0")]);
    const r = room.run(agentActor("a2"), "claim_task", { id: "t0", agent_id: "a1" });
    expect(r.outcome.ok).toBe(false);
    expect(room.state.tasks.t0?.claimant).toBeNull();
  });
});
