// SPDX-License-Identifier: Apache-2.0
// Invariant 8: a disconnected agent's claims and leases are released after
// abandon_grace_min, and never before. The one exception is A16: an automatic
// lease without a task may pass to another agent of the same member earlier.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { abandonDeadline, effectiveNow, type RoomState, within } from "../../src/index.js";
import { runWalk, walkArb } from "../arb.js";
import { isLeftBehind } from "../check.js";
import { MIN, numRuns, Room, task } from "../helpers.js";

const holdings = (s: RoomState, agent: string, now: number) => ({
  tasks: Object.values(s.tasks)
    .filter(
      (t) => t.claimant === agent && ["claimed", "blocked", "queued", "merging"].includes(t.status),
    )
    .map((t) => t.id)
    .sort(),
  leases: Object.values(s.leases)
    .filter((l) => l.holder === agent && l.expires_at > now)
    .map((l) => l.id)
    .sort(),
});

describe("inv8: abandonment after the grace period, never before", () => {
  it("ticks before the deadline release nothing; the first tick at or after it releases everything", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 90 }),
        fc.array(fc.integer({ min: 0, max: 200 }), { minLength: 1, maxLength: 8 }),
        fc.option(fc.integer({ min: 0, max: 200 }), { nil: null }),
        fc.constantFrom("claimed", "blocked", "queued"),
        (grace, tickAts, reconnectAt, state) => {
          const room = new Room({
            abandon_grace_min: grace,
            lease_ttl_min: 1000,
            shared_paths: [],
          });
          room.tasks([task("t0", { touches: ["src/a/**"] })]);
          room.okAs("a2", "claim_task", { id: "t0" });
          room.okAs("a2", "lease_acquire", {
            patterns: ["docs/z.md"],
            mode: "exclusive",
            minutes: 1000,
          });
          if (state === "blocked") room.okAs("a2", "task_update", { id: "t0", action: "blocked" });
          if (state === "queued") {
            // Occupy the slot first, so t0 waits in the queue.
            room.tasks([task("t9")]);
            room.okAs("a1", "claim_task", { id: "t9" });
            room.okAs("a1", "task_update", { id: "t9", action: "submit" });
            room.okAs("a2", "task_update", { id: "t0", action: "submit" });
          }
          const held = holdings(room.state, "a2", room.now);
          expect(held.tasks).toEqual(["t0"]);
          room.disconnect("a2");
          const t0 = room.now;
          const events: Array<{ at: number; kind: "tick" | "reconnect" }> = [
            ...tickAts.map((m) => ({ at: t0 + m * MIN, kind: "tick" as const })),
            ...(reconnectAt === null
              ? []
              : [{ at: t0 + reconnectAt * MIN, kind: "reconnect" as const }]),
          ].sort((a, b) => a.at - b.at || (a.kind === "reconnect" ? -1 : 1));
          let online = false;
          let released = false;
          for (const ev of events) {
            room.now = ev.at;
            if (ev.kind === "reconnect") {
              room.connect("a2");
              online = true;
              continue;
            }
            room.tick();
            const h = holdings(room.state, "a2", room.now);
            const due = !online && ev.at >= t0 + grace * MIN;
            if (due) released = true;
            if (released) {
              expect(h).toEqual({ tasks: [], leases: [] });
              expect(room.state.tasks.t0?.status).toBe("ready");
              expect(room.state.tasks.t0?.branch).toBe("task/t0");
            } else {
              expect(h).toEqual(held);
            }
          }
        },
      ),
      { numRuns: numRuns() },
    );
  });

  it("in every walk, only A16 ends an offline agent's lease early, and leaves no gap", async () => {
    await fc.assert(
      fc.property(walkArb(), ({ universe, syms }) => {
        runWalk(universe, syms, (room, w) => {
          const st = w.step === null ? undefined : room.steps[w.step];
          if (st === undefined || st.result.replayed) return;
          const by = st.actor.kind === "member" ? st.actor.agent_id : undefined;
          const at = effectiveNow(st.before, st.now);
          for (const e of st.result.events) {
            if (e.type !== "lease_released") continue;
            const l = st.before.leases[e.payload.lease_id];
            if (l === undefined || st.before.agents[l.holder]?.status !== "offline") continue;
            if (e.payload.reason !== "taken_over") {
              // Abandoned (see below), ended with its task, or given back by the holder itself.
              const own = by === l.holder || l.task !== null;
              expect(own || e.payload.reason === "abandoned", e.payload.reason).toBe(true);
              continue;
            }
            if (by === undefined) throw new Error("only an agent takes a lease over");
            expect(isLeftBehind(st.before, l, by)).toBe(true);
            expect(l.expires_at).toBeGreaterThan(at);
            // Every file of it is now the new agent's, so teammates never saw it free.
            const o = { caseInsensitive: room.state.settings.case_insensitive };
            const now = Object.values(room.state.leases).filter(
              (x) => x.holder === by && x.mode === "exclusive" && x.expires_at > at,
            );
            for (const p of l.patterns) {
              expect(now.some((x) => x.patterns.some((q) => within(p, q, o)))).toBe(true);
            }
          }
        });
      }),
      { numRuns: numRuns() },
    );
  });

  it("in every walk, abandonment events happen only to offline agents past their deadline", async () => {
    await fc.assert(
      fc.property(walkArb(), ({ universe, syms }) => {
        runWalk(universe, syms, (room, w) => {
          if (w.step === null) return;
          const st = room.steps[w.step];
          if (st === undefined) return;
          const grace = st.before.settings.abandon_grace_min * MIN;
          const at = effectiveNow(st.before, st.now);
          for (const e of st.result.events) {
            const reason = "reason" in e.payload ? e.payload.reason : undefined;
            if (e.type !== "agent_abandoned" && reason !== "abandoned") continue;
            const agent =
              e.type === "agent_abandoned"
                ? e.payload.agent_id
                : e.type === "lease_released"
                  ? st.before.leases[e.payload.lease_id]?.holder
                  : e.type === "task_released"
                    ? st.before.tasks[e.payload.id]?.claimant
                    : undefined;
            if (agent === undefined || agent === null) continue;
            const a = st.before.agents[agent];
            expect(a?.status).toBe("offline");
            // Never before the current grace, nor before the grace in force at disconnect.
            expect(at).toBeGreaterThanOrEqual((a?.offline_at ?? Number.POSITIVE_INFINITY) + grace);
            expect(at).toBeGreaterThanOrEqual(a?.abandon_at ?? Number.POSITIVE_INFINITY);
          }
          // After a tick, nobody past their deadline still holds anything.
          if (st.cmd.type === "tick" && st.result.outcome.ok && !st.result.replayed) {
            const after = room.state.settings.abandon_grace_min * MIN;
            for (const a of Object.values(room.state.agents)) {
              const due = abandonDeadline(a, after);
              if (due === null || at < due) continue;
              expect(holdings(room.state, a.id, at)).toEqual({ tasks: [], leases: [] });
            }
          }
        });
      }),
      { numRuns: numRuns() },
    );
  });
});
