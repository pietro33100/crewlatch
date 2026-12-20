// SPDX-License-Identifier: Apache-2.0
// Differential test: core's random walks (packages/core/test/arb.ts), which
// the §6 invariant tests run through execute(), are replayed through the
// relay engine's command path: SQLite events and idem rows, snapshots and
// pruning, restarts at random points, and the walks' own clock step-backs.
// Every outcome and every state must equal core's. So everything core proves
// for execute() holds for the relay, and invariants 5 and 6 hold across restarts.
import type { RoomState } from "@crewlatch/core";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { runWalk, walkArb } from "../../../core/test/arb.js";
import { numRuns } from "../../../core/test/helpers.js";
import { TestRelay } from "../support/relay.js";

const plain = (s: RoomState) => JSON.parse(JSON.stringify(s)) as RoomState;

describe("relay engine ≡ core execute()", () => {
  it("same outcomes and states on every step, across restarts and snapshots", async () => {
    // What the walks reached, so a generator change can't quietly hollow this out.
    const seen = { restarts: 0, replays: 0, conflicts: 0, snapshots: 0, pruned: 0, stepBacks: 0 };
    await fc.assert(
      fc.asyncProperty(
        walkArb({ maxSteps: 40 }),
        // Setup is about 10 steps and a walk up to 40, so most points land in a walk.
        fc.uniqueArray(fc.nat({ max: 45 }), { minLength: 1, maxLength: 8 }),
        fc.boolean(),
        async ({ universe, syms }, restartAt, hibernate) => {
          const { room } = runWalk(universe, syms);
          // The walks connect agents with system commands, not sockets, so boot-time
          // reconciliation (which would mark socketless agents offline) is off.
          const r = new TestRelay({ snapshotEvery: 7, retainEvents: 10, reconcileOnBoot: false });
          const restarts = new Set(restartAt);
          for (const [i, st] of room.steps.entries()) {
            if (restarts.has(i)) {
              seen.restarts += 1;
              r.restart({ keepSockets: hibernate });
              expect(plain(r.engine.state)).toEqual(plain(st.before));
            }
            r.clock.t = st.now;
            const got = await r.engine.executeCommand(st.actor, st.cmd, { idem: true });
            expect(got.outcome, `step ${i} ${st.cmd.type}`).toEqual(st.result.outcome);
            expect(got.replayed, `step ${i} replayed`).toBe(st.result.replayed);
            expect(got.events).toEqual(st.result.events);
            expect(plain(r.engine.state), `state after step ${i}`).toEqual(plain(st.result.state));
            if (got.replayed) seen.replays += 1;
            if (!got.outcome.ok && got.outcome.error.code === "idempotency_conflict") {
              seen.conflicts += 1;
            }
          }
          if (r.store.exec("SELECT seq FROM snapshot").length > 0) seen.snapshots += 1;
          const [lo] = r.store.exec("SELECT MIN(seq) AS lo FROM events");
          if (Number(lo?.lo) > 1) seen.pruned += 1;
          if (r.engine.stats().clock_step_back > 0) seen.stepBacks += 1;
          // Boot from storage (snapshot + tail) reproduces the live state.
          r.restart({ keepSockets: true });
          expect(plain(r.engine.state)).toEqual(plain(room.state));
        },
      ),
      { numRuns: numRuns(100) },
    );
    const runs = numRuns(100);
    expect(seen.restarts).toBeGreaterThan(runs);
    expect(seen.replays).toBeGreaterThan(runs / 10);
    expect(seen.conflicts).toBeGreaterThan(0);
    expect(seen.snapshots).toBeGreaterThan(runs / 2);
    expect(seen.pruned).toBeGreaterThan(runs / 4);
    expect(seen.stepBacks).toBeGreaterThan(0);
  });
});
