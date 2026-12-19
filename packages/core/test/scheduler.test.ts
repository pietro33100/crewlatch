// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { pickTask, rankTasks } from "../src/index.js";
import { MIN, Room, task } from "./helpers.js";

describe("scheduler", () => {
  it("ranks by priority, then tasks unblocked, then warm paths, then size, then id", () => {
    const room = new Room();
    room.tasks([
      task("p-low", { priority: 0 }),
      task("p-high", { priority: 3 }),
      task("unblocker", { priority: 2 }),
      task("plain", { priority: 2 }),
      task("dep1", { depends_on: ["unblocker"] }),
      task("dep2", { depends_on: ["unblocker"] }),
    ]);
    expect(rankTasks(room.state, "a1", [], room.now)).toEqual([
      "p-high",
      "unblocker",
      "plain",
      "p-low",
    ]);
  });

  it("prefers tasks touching recently used paths, then smaller ones, then by id", () => {
    const room = new Room();
    room.tasks([
      task("b-large", { size: "L", touches: ["src/x/**"] }),
      task("a-large", { size: "L", touches: ["src/y/**"] }),
      task("small", { size: "S", touches: ["src/z/**"] }),
    ]);
    expect(rankTasks(room.state, "a1", [], room.now)).toEqual(["small", "a-large", "b-large"]);
    expect(rankTasks(room.state, "a1", ["src/x/q.ts"], room.now)[0]).toBe("b-large");
  });

  it("skips tasks whose touches conflict with another agent's live exclusive lease", () => {
    const room = new Room({ shared_paths: [] });
    room.tasks([
      task("t-a", { priority: 3, touches: ["src/a/**"] }),
      task("t-b", { touches: ["src/b/**"] }),
    ]);
    room.okAs("a2", "lease_acquire", { patterns: ["src/a/x.ts"], mode: "exclusive", minutes: 10 });
    expect(pickTask(room.state, "a1", [], room.now)).toBe("t-b");
    // The holder itself isn't blocked by its own lease.
    expect(pickTask(room.state, "a2", [], room.now)).toBe("t-a");
    // Expired leases don't count.
    room.advance(10 * MIN);
    expect(pickTask(room.state, "a1", [], room.now)).toBe("t-a");
  });

  it("claim_task without an id claims the scheduler's pick", () => {
    const room = new Room();
    room.tasks([task("x", { priority: 0 }), task("y", { priority: 3 })]);
    const r = room.okAs("a1", "claim_task", {});
    expect(r.outcome.ok && r.outcome.result).toMatchObject({ task_id: "y", branch: "task/y" });
    room.okAs("a2", "claim_task", {});
    const none = room.as("a4", "claim_task", {});
    expect(none.outcome.ok ? "ok" : none.outcome.error.code).toBe("not_found");
    expect(pickTask(room.state, "a4", [], room.now)).toBeNull();
  });
});
