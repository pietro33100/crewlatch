// SPDX-License-Identifier: Apache-2.0
// Invariant 6: commands are idempotent by client command id. Same id and same
// payload returns the original outcome; same id and a different payload is
// rejected with idempotency_conflict (ADR 0009).
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  apply,
  canonicalJson,
  checkRetry,
  type IdemEntry,
  idemCanon,
  idemKey,
  type Outcome,
  type RoomState,
  validCommandId,
} from "../../src/index.js";
import { runWalk, walkArb } from "../arb.js";
import { HOUR, MIN, numRuns, Room, task } from "../helpers.js";

const actorKey = (a: { kind: string; member_id?: string }) =>
  a.kind === "system" ? "system" : `m:${a.member_id}`;

describe("inv6: idempotency by command id", () => {
  it("retries never apply twice, and the state equals a run without them", async () => {
    await fc.assert(
      fc.property(walkArb(), ({ universe, syms }) => {
        const first = new Map<string, { canon: string; outcome: Outcome }>();
        const { room } = runWalk(universe, syms, (r, w) => {
          if (w.step === null) return;
          const st = r.steps[w.step];
          if (st === undefined) return;
          const key = `${actorKey(st.actor)}|${st.cmd.id}`;
          const canon = canonicalJson({ type: st.cmd.type, payload: st.cmd.payload });
          const prev = first.get(key);
          if (w.original === undefined || prev === undefined) {
            if (prev === undefined) first.set(key, { canon, outcome: st.result.outcome });
            return;
          }
          expect(st.result.events).toHaveLength(0);
          expect(st.result.state).toBe(st.before);
          if (prev.canon === canon) {
            expect(st.result.replayed).toBe(true);
            expect(st.result.outcome).toEqual(prev.outcome);
          } else {
            expect(st.result.outcome.ok ? "ok" : st.result.outcome.error.code).toBe(
              "idempotency_conflict",
            );
          }
        });
        const without = runWalk(universe, syms, () => {}, { skipRetries: true }).room;
        expect(room.state).toEqual(without.state);
        expect(room.log).toEqual(without.log);
      }),
      { numRuns: numRuns() },
    );
  });

  it("a mutated retry is refused and leaves the original intact for a later exact retry", () => {
    const room = new Room();
    room.tasks([task("t0")]);
    const orig = room.as("a1", "claim_task", { id: "t0" });
    expect(orig.outcome.ok).toBe(true);
    const id = room.steps.at(-1)?.cmd.id as string;
    room.advance(MIN);
    const bad = room.run(
      room.steps.at(-1)?.actor as never,
      "claim_task",
      { id: "t0", recent_paths: [] },
      id,
    );
    expect(bad.outcome.ok ? "ok" : bad.outcome.error.code).toBe("idempotency_conflict");
    expect(bad.events).toHaveLength(0);
    const again = room.run(room.steps.at(-2)?.actor as never, "claim_task", { id: "t0" }, id);
    expect(again.replayed).toBe(true);
    expect(again.outcome).toEqual(orig.outcome);
  });

  it("rejected commands are remembered too, so a retry gets the same error", () => {
    const room = new Room();
    const r1 = room.as("a1", "claim_task", { id: "nope" });
    const id = room.steps.at(-1)?.cmd.id as string;
    room.tasks([task("nope")]);
    const r2 = room.run(
      room.steps[room.steps.length - 2]?.actor as never,
      "claim_task",
      { id: "nope" },
      id,
    );
    expect(r1.outcome.ok).toBe(false);
    expect(r2.replayed).toBe(true);
    expect(r2.outcome).toEqual(r1.outcome);
  });

  it("the same id from two different members is two different commands", () => {
    const room = new Room();
    room.tasks([task("t0"), task("t1")]);
    expect(
      room.run(
        { kind: "member", member_id: "m1", agent_id: "a1" },
        "claim_task",
        { id: "t0" },
        "same",
      ).outcome.ok,
    ).toBe(true);
    expect(
      room.run(
        { kind: "member", member_id: "m3", agent_id: "a4" },
        "claim_task",
        { id: "t1" },
        "same",
      ).outcome.ok,
    ).toBe(true);
  });

  it("entries expire after 24 h; then the id is a new command", () => {
    const room = new Room();
    room.tasks([task("t0")]);
    room.as("a1", "send", { to: "all", type: "heads_up", text: "hi" });
    const st = room.steps.at(-1);
    room.advance(24 * HOUR);
    const r = room.run(st?.actor as never, "send", st?.cmd.payload, st?.cmd.id);
    expect(r.replayed).toBe(false);
    expect(r.events.length).toBeGreaterThan(0);
  });
});

describe("inv6: the per-key path the relays use", () => {
  it("checkRetry over a keyed store gives the same outcomes as execute()", async () => {
    await fc.assert(
      fc.property(walkArb({ maxSteps: 40 }), ({ universe, syms }) => {
        const { room } = runWalk(universe, syms);
        // Re-drive the recorded commands through apply() plus a Map, as a relay would.
        let state = room.steps[0]?.before as RoomState;
        const store = new Map<string, IdemEntry>();
        for (const st of room.steps) {
          const key = idemKey(st.actor, st.cmd.id);
          const canon = idemCanon(st.cmd);
          const retry = checkRetry(store.get(key), canon, st.now);
          if (retry.kind === "new") {
            const r = apply(state, st.cmd, { actor: st.actor, now: st.now });
            store.set(key, { canon, outcome: r.outcome, at: st.now });
            state = r.state;
            expect(r.outcome).toEqual(st.result.outcome);
          } else {
            expect(retry.outcome).toEqual(st.result.outcome);
            expect(retry.kind === "replay").toBe(st.result.replayed);
          }
        }
        expect(state).toEqual(room.state);
      }),
      { numRuns: numRuns(100) },
    );
  });

  it("an entry older than 24 h is new again; an id must be 1–128 chars", () => {
    const entry: IdemEntry = { canon: "x", outcome: { ok: true, result: null }, at: 0 };
    expect(checkRetry(entry, "x", 24 * HOUR - 1).kind).toBe("replay");
    expect(checkRetry(entry, "y", 24 * HOUR - 1).kind).toBe("conflict");
    expect(checkRetry(entry, "x", 24 * HOUR).kind).toBe("new");
    expect(validCommandId("")).toBe(false);
    expect(validCommandId("x".repeat(129))).toBe(false);
    expect(validCommandId(42)).toBe(false);
    expect(validCommandId("c1")).toBe(true);
  });
});
