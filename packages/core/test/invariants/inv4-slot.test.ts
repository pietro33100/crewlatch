// SPDX-License-Identifier: Apache-2.0
// Invariant 4: the merge slot has at most one holder, and the queue is FIFO
// unless an admin reorders it.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { runWalk, walkArb } from "../arb.js";
import { checkSlot, FifoModel } from "../check.js";
import { AGENTS, memberActor, numRuns, Room, task } from "../helpers.js";

const isAdminActor = (room: Room, step: number): boolean => {
  const st = room.steps[step];
  if (st === undefined || st.actor.kind !== "member") return false;
  return st.before.members[st.actor.member_id]?.role === "admin";
};

describe("inv4: one slot holder, FIFO queue", () => {
  it("every walk matches a FIFO model, and reorders come only from admins", async () => {
    await fc.assert(
      fc.property(walkArb(), ({ universe, syms }) => {
        const model = new FifoModel();
        let seen = 0;
        runWalk(universe, syms, (room, w) => {
          // Feed the model every event since the last check, including setup.
          const fresh = room.log.slice(seen);
          seen = room.log.length;
          model.apply(fresh, w.step !== null && isAdminActor(room, w.step));
          checkSlot(room.state);
          expect(room.state.slot.queue).toEqual(model.q);
        });
      }),
      { numRuns: numRuns() },
    );
  });

  it("submissions are granted in submission order", async () => {
    await fc.assert(
      fc.property(fc.shuffledSubarray([...AGENTS], { minLength: 2, maxLength: 4 }), (order) => {
        const room = new Room();
        room.tasks(order.map((_, i) => task(`t${i}`)));
        for (const [i, a] of order.entries()) room.okAs(a, "claim_task", { id: `t${i}` });
        for (const [i, a] of order.entries())
          room.okAs(a, "task_update", { id: `t${i}`, action: "submit" });
        const granted: string[] = [];
        for (let i = 0; i < order.length; i++) {
          const holder = room.state.slot.holder as string;
          granted.push(holder);
          const agent = room.state.tasks[holder]?.claimant as string;
          room.okAs(agent, "slot_report_merged", { task_id: holder, sha: "abc1234", files: [] });
        }
        expect(granted).toEqual(order.map((_, i) => `t${i}`));
        expect(room.state.slot.holder).toBeNull();
      }),
      { numRuns: numRuns() },
    );
  });

  it("only an admin may reorder, and only to a permutation of the queue", () => {
    const room = new Room();
    room.tasks([task("t0"), task("t1"), task("t2")]);
    for (const [a, t] of [
      ["a1", "t0"],
      ["a2", "t1"],
      ["a4", "t2"],
    ] as const) {
      room.okAs(a, "claim_task", { id: t });
      room.okAs(a, "task_update", { id: t, action: "submit" });
    }
    expect(room.state.slot.holder).toBe("t0");
    expect(room.state.slot.queue).toEqual(["t1", "t2"]);
    const byMember = room.run(memberActor("m2"), "slot_reorder", { queue: ["t2", "t1"] });
    expect(byMember.outcome.ok ? "ok" : byMember.outcome.error.code).toBe("forbidden");
    const notPerm = room.admin("slot_reorder", { queue: ["t2"] });
    expect(notPerm.outcome.ok ? "ok" : notPerm.outcome.error.code).toBe("bad_request");
    expect(room.admin("slot_reorder", { queue: ["t2", "t1"] }).outcome.ok).toBe(true);
    expect(room.state.slot.queue).toEqual(["t2", "t1"]);
  });
});
