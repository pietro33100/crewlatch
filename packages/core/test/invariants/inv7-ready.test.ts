// SPDX-License-Identifier: Apache-2.0
// Invariant 7: a task becomes ready only when every depends_on is merged.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { runWalk, walkArb } from "../arb.js";
import { checkReady } from "../check.js";
import { numRuns, Room, task } from "../helpers.js";

const merge = (room: Room, agent: string, id: string) => {
  room.okAs(agent, "claim_task", { id });
  room.okAs(agent, "task_update", { id, action: "submit" });
  room.okAs(agent, "slot_report_merged", { task_id: id, sha: "abc1234", files: [] });
};

describe("inv7: ready only when all dependencies are merged", () => {
  it("holds in every state of every walk, and every task_ready event is justified", async () => {
    await fc.assert(
      fc.property(walkArb(), ({ universe, syms }) => {
        runWalk(universe, syms, (room, w) => {
          checkReady(room.state);
          if (w.step === null) return;
          for (const e of room.steps[w.step]?.result.events ?? []) {
            if (e.type !== "task_ready") continue;
            for (const d of room.state.tasks[e.payload.id]?.depends_on ?? []) {
              expect(room.state.tasks[d]?.status).toBe("merged");
            }
          }
        });
      }),
      { numRuns: numRuns() },
    );
  });

  it("a diamond becomes ready in dependency order", () => {
    const room = new Room();
    room.tasks([
      task("base"),
      task("left", { depends_on: ["base"] }),
      task("right", { depends_on: ["base"] }),
      task("top", { depends_on: ["left", "right"] }),
    ]);
    const status = () =>
      Object.fromEntries(Object.values(room.state.tasks).map((t) => [t.id, t.status]));
    expect(status()).toEqual({ base: "ready", left: "todo", right: "todo", top: "todo" });
    merge(room, "a1", "base");
    expect(status()).toMatchObject({ left: "ready", right: "ready", top: "todo" });
    merge(room, "a2", "left");
    expect(status()).toMatchObject({ top: "todo" });
    merge(room, "a4", "right");
    expect(status()).toMatchObject({ top: "ready" });
  });

  it("a cancelled dependency keeps its dependents out of ready", () => {
    const room = new Room();
    room.tasks([task("a"), task("b", { depends_on: ["a"] })]);
    room.admin("task_cancel", { id: "a" });
    expect(room.state.tasks.b?.status).toBe("todo");
  });

  it("re-importing a ready task with an unmerged dependency moves it back to todo", () => {
    const room = new Room();
    room.tasks([task("a"), task("b")]);
    expect(room.state.tasks.b?.status).toBe("ready");
    room.tasks([task("b", { depends_on: ["a"] })]);
    expect(room.state.tasks.b?.status).toBe("todo");
  });

  it("refuses cycles and unknown dependencies", () => {
    const room = new Room();
    const cyc = room.admin("task_import", {
      tasks: [task("x", { depends_on: ["y"] }), task("y", { depends_on: ["x"] })],
      approve: true,
    });
    expect(cyc.outcome.ok ? "ok" : cyc.outcome.error.code).toBe("bad_request");
    const unknown = room.admin("task_import", {
      tasks: [task("x", { depends_on: ["ghost"] })],
      approve: true,
    });
    expect(unknown.outcome.ok ? "ok" : unknown.outcome.error.code).toBe("not_found");
    const self = room.admin("task_import", { tasks: [task("x", { depends_on: ["x"] })] });
    expect(self.outcome.ok ? "ok" : self.outcome.error.code).toBe("bad_request");
  });
});
