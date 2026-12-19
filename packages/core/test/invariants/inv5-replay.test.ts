// SPDX-License-Identifier: Apache-2.0
// Invariant 5: accepted commands produce events with strictly increasing seq,
// and replaying the log from empty reproduces the state.
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runWalk, walkArb } from "../arb.js";
import { checkReplay, checkSeq } from "../check.js";
import { numRuns, Room } from "../helpers.js";

describe("inv5: seq and replay", () => {
  beforeEach(() => {
    Room.freeze = true;
  });
  afterEach(() => {
    Room.freeze = false;
  });

  it("seq is contiguous; accepted non-tick commands emit events, rejected ones none; inputs are never mutated", async () => {
    await fc.assert(
      fc.property(walkArb(), ({ universe, syms }) => {
        let seq = -1;
        const seen = new WeakSet<object>();
        runWalk(universe, syms, (room, w) => {
          if (seq < 0) seq = room.steps[0]?.before.seq ?? 0;
          if (w.step === null) return;
          const st = room.steps[w.step];
          if (st === undefined) return;
          if (!st.result.outcome.ok || st.result.replayed) {
            expect(st.result.events).toHaveLength(0);
            expect(st.result.state).toBe(st.before);
          } else if (st.cmd.type !== "tick") {
            expect(st.result.events.length).toBeGreaterThan(0);
          }
          seq = checkSeq(st.before.seq, st.result.events);
          expect(room.state.seq).toBe(seq);
          // Results and events never share objects with each other or with earlier ones,
          // so a relay that edits one can't corrupt another or a stored outcome.
          if (!st.result.replayed) {
            const here = new Set<object>();
            const walkObjects = (v: unknown): void => {
              if (v === null || typeof v !== "object") return;
              expect(seen.has(v) || here.has(v), "an object is shared").toBe(false);
              here.add(v);
              for (const x of Object.values(v)) walkObjects(x);
            };
            walkObjects(st.result.events);
            walkObjects(st.result.outcome);
            for (const o of here) seen.add(o);
          }
        });
      }),
      { numRuns: numRuns() },
    );
  });

  it("replay from empty, and from a JSON snapshot plus tail, equals the live state", async () => {
    await fc.assert(
      fc.property(walkArb(), fc.nat(), ({ universe, syms }, cut) => {
        const { room } = runWalk(universe, syms);
        checkReplay(room, cut % (room.log.length + 1));
      }),
      { numRuns: numRuns() },
    );
  });
});
