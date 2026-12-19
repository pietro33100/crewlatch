// SPDX-License-Identifier: Apache-2.0
// Every row of the DESIGN §10 task state machine, plus the refusals around it.
import { describe, expect, it } from "vitest";
import { MIN, memberActor, Room, task } from "./helpers.js";

const code = (r: { outcome: { ok: boolean; error?: { code: string } } }) =>
  r.outcome.ok ? "ok" : r.outcome.error?.code;
const status = (room: Room, id: string) => room.state.tasks[id]?.status;

describe("task state machine", () => {
  it("proposed → todo → ready through admin approval", () => {
    const room = new Room();
    room.tasks([task("t0"), task("t1", { depends_on: ["t0"] })], false);
    expect(status(room, "t0")).toBe("proposed");
    expect(code(room.run(memberActor("m2"), "task_approve", { ids: ["t0"] }))).toBe("forbidden");
    expect(code(room.as("a1", "claim_task", { id: "t0" }))).toBe("conflict");
    room.admin("task_approve", { ids: ["t0", "t1"] });
    expect(status(room, "t0")).toBe("ready");
    expect(status(room, "t1")).toBe("todo");
    expect(code(room.admin("task_approve", { ids: ["t0"] }))).toBe("conflict");
    expect(code(room.admin("task_approve", { ids: ["ghost"] }))).toBe("not_found");
  });

  it("ready → claimed sets claimant, branch and the touches lease atomically", () => {
    const room = new Room({ shared_paths: ["package.json"] });
    room.tasks([task("t0", { touches: ["src/auth/**", "package.json"] })]);
    const r = room.okAs("a1", "claim_task", { id: "t0" });
    const t = room.state.tasks.t0;
    expect(t).toMatchObject({ status: "claimed", claimant: "a1", branch: "task/t0" });
    expect(t?.lease_ids).toHaveLength(2);
    const leases = (t?.lease_ids ?? []).map((id) => room.state.leases[id]);
    expect(leases.map((l) => [l?.mode, l?.patterns])).toEqual([
      ["exclusive", ["src/auth/**"]],
      ["shared", ["package.json"]],
    ]);
    expect(leases[0]?.expires_at).toBe(room.now + 30 * MIN);
    expect(r.outcome.ok && r.outcome.result).toMatchObject({
      task_id: "t0",
      lease_ids: t?.lease_ids,
    });
  });

  it("claimed ⇄ blocked, by the claimant only, with notes", () => {
    const room = new Room();
    room.tasks([task("t0")]);
    room.okAs("a1", "claim_task", { id: "t0" });
    expect(code(room.as("a2", "task_update", { id: "t0", action: "blocked" }))).toBe("forbidden");
    room.okAs("a1", "task_update", { id: "t0", action: "blocked", note: "waiting on api" });
    expect(room.state.tasks.t0).toMatchObject({ status: "blocked", note: "waiting on api" });
    expect(code(room.as("a1", "task_update", { id: "t0", action: "submit" }))).toBe("conflict");
    expect(code(room.as("a1", "task_update", { id: "t0", action: "blocked" }))).toBe("conflict");
    room.okAs("a1", "task_update", { id: "t0", action: "progress", note: "half" });
    room.okAs("a1", "task_update", { id: "t0", action: "unblocked" });
    expect(status(room, "t0")).toBe("claimed");
    expect(code(room.as("a1", "task_update", { id: "t0", action: "unblocked" }))).toBe("conflict");
  });

  it("claimed → ready on release; the branch stays linked for the next claimant", () => {
    const room = new Room();
    room.tasks([task("t0", { touches: ["src/x/**"] })]);
    room.okAs("a1", "claim_task", { id: "t0" });
    room.okAs("a1", "task_update", { id: "t0", action: "release" });
    expect(room.state.tasks.t0).toMatchObject({
      status: "ready",
      claimant: null,
      branch: "task/t0",
      lease_ids: [],
    });
    expect(Object.keys(room.state.leases)).toHaveLength(0);
    room.okAs("a2", "claim_task", { id: "t0" });
    expect(room.state.tasks.t0).toMatchObject({ claimant: "a2", branch: "task/t0" });
  });

  it("claimed → queued → merging → merged, and bounces go back to claimed", () => {
    const room = new Room();
    room.tasks([task("t0")]);
    room.okAs("a1", "claim_task", { id: "t0" });
    room.okAs("a1", "task_update", { id: "t0", action: "submit" });
    expect(status(room, "t0")).toBe("merging");
    room.okAs("a1", "slot_bounce", { task_id: "t0", reason: "conflict" });
    expect(room.state.tasks.t0).toMatchObject({ status: "claimed", claimant: "a1" });
    room.okAs("a1", "task_update", { id: "t0", action: "submit" });
    room.okAs("a1", "slot_report_merged", { task_id: "t0", sha: "deadbeef", files: ["src/q.ts"] });
    expect(room.state.tasks.t0).toMatchObject({
      status: "merged",
      claimant: "a1",
      merged_sha: "deadbeef",
    });
    expect(code(room.as("a1", "task_update", { id: "t0", action: "progress" }))).toBe("conflict");
  });

  it("any → cancelled by an admin only; merged and cancelled are final", () => {
    const room = new Room();
    room.tasks([task("t0"), task("t1"), task("t2")], false);
    expect(code(room.run(memberActor("m2"), "task_cancel", { id: "t0" }))).toBe("forbidden");
    room.admin("task_cancel", { id: "t0" });
    expect(status(room, "t0")).toBe("cancelled");
    expect(code(room.admin("task_cancel", { id: "t0" }))).toBe("conflict");
    room.admin("task_approve", { ids: ["t1"] });
    room.okAs("a1", "claim_task", { id: "t1" });
    room.admin("task_cancel", { id: "t1" });
    expect(room.state.tasks.t1).toMatchObject({
      status: "cancelled",
      claimant: null,
      lease_ids: [],
    });
    expect(code(room.admin("task_cancel", { id: "ghost" }))).toBe("not_found");
  });

  it("refuses claims while paused, and metadata updates on active tasks", () => {
    const room = new Room();
    room.tasks([task("t0"), task("t1")]);
    room.admin("room_pause", {});
    expect(code(room.as("a1", "claim_task", { id: "t0" }))).toBe("paused");
    expect(code(room.admin("room_pause", {}))).toBe("conflict");
    room.admin("room_resume", {});
    expect(code(room.admin("room_resume", {}))).toBe("conflict");
    room.okAs("a1", "claim_task", { id: "t0" });
    expect(code(room.admin("task_import", { tasks: [task("t0", { title: "new" })] }))).toBe(
      "conflict",
    );
    room.tasks([task("t1", { title: "renamed" })]);
    expect(room.state.tasks.t1?.title).toBe("renamed");
  });

  it("validates task specs", () => {
    const room = new Room();
    const bad = [
      task("Bad_Id"),
      task("t", { touches: ["../x"] }),
      task("t", { priority: 9 }),
      task("t", { size: "XL" }),
      task("t", { title: "" }),
      task("t", { notes: "x".repeat(1001) }),
      task("t", { surprise: true }),
    ];
    for (const spec of bad) {
      expect(
        code(room.admin("task_import", { tasks: [spec] })),
        JSON.stringify(spec).slice(0, 60),
      ).toBe("bad_request");
    }
    expect(code(room.admin("task_import", { tasks: [task("d"), task("d")] }))).toBe("bad_request");
  });
});
