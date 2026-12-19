// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { MIN, Room, task } from "./helpers.js";

const code = (r: { outcome: { ok: boolean; error?: { code: string } } }) =>
  r.outcome.ok ? "ok" : r.outcome.error?.code;

const submit = (room: Room, agent: string, id: string) => {
  room.okAs(agent, "claim_task", { id });
  room.okAs(agent, "task_update", { id, action: "submit" });
};

describe("merge slot", () => {
  it("grants the slot at once when free, with the slot TTL", () => {
    const room = new Room({ slot_ttl_min: 10 });
    room.tasks([task("t0")]);
    submit(room, "a1", "t0");
    expect(room.state.slot).toEqual({ holder: "t0", expires_at: room.now + 10 * MIN, queue: [] });
    expect(room.state.tasks.t0?.status).toBe("merging");
  });

  it("only the holder's claimant renews, and only before expiry", () => {
    const room = new Room({ slot_ttl_min: 10 });
    room.tasks([task("t0"), task("t1")]);
    submit(room, "a1", "t0");
    submit(room, "a2", "t1");
    expect(code(room.as("a2", "slot_renew", { task_id: "t0" }))).toBe("forbidden");
    expect(code(room.as("a2", "slot_renew", { task_id: "t1" }))).toBe("conflict");
    room.advance(5 * MIN);
    expect(code(room.as("a1", "slot_renew", { task_id: "t0" }))).toBe("ok");
    expect(room.state.slot.expires_at).toBe(room.now + 10 * MIN);
    room.advance(10 * MIN);
    // Expired: the renew is refused, and expiry is processed on read.
    expect(code(room.as("a1", "slot_renew", { task_id: "t0" }))).toBe("conflict");
    room.tick();
    expect(room.state.tasks.t0).toMatchObject({
      status: "claimed",
      claimant: "a1",
      note: "slot expired",
    });
    expect(room.state.slot.holder).toBe("t1");
  });

  it("a merge report from the holder lands the task, frees leases, readies dependents, notifies overlaps", () => {
    const room = new Room({ shared_paths: [] });
    room.tasks([task("base", { touches: ["src/a/**"] }), task("next", { depends_on: ["base"] })]);
    room.okAs("a2", "lease_acquire", { patterns: ["src/b/y.ts"], mode: "shared" });
    room.okAs("a4", "lease_acquire", { patterns: ["docs/**"], mode: "exclusive" });
    submit(room, "a1", "base");
    expect(
      code(room.as("a2", "slot_report_merged", { task_id: "base", sha: "abc1234", files: [] })),
    ).toBe("forbidden");
    const r = room.okAs("a1", "slot_report_merged", {
      task_id: "base",
      sha: "abc1234",
      files: ["src/a/x.ts", "src/b/y.ts"],
    });
    expect(room.state.tasks.base).toMatchObject({
      status: "merged",
      merged_sha: "abc1234",
      lease_ids: [],
    });
    expect(Object.values(room.state.leases).some((l) => l.holder === "a1")).toBe(false);
    expect(room.state.tasks.next?.status).toBe("ready");
    expect(room.state.slot.holder).toBeNull();
    const notices = r.events.filter((e) => e.type === "message_sent");
    const to = notices.map((e) => (e.type === "message_sent" ? e.payload.message.to : ""));
    const a2name = room.state.agents.a2?.name;
    expect(to).toEqual([`agent:${a2name}`]);
    const msg = notices[0];
    expect(msg?.type === "message_sent" && msg.payload.message).toMatchObject({
      type: "rebase_needed",
      from: null,
      refs: { paths: ["src/b/y.ts"] },
    });
  });

  it("a bounce returns the task to its author and passes the slot on", () => {
    const room = new Room();
    room.tasks([task("t0"), task("t1"), task("t2")]);
    submit(room, "a1", "t0");
    submit(room, "a2", "t1");
    submit(room, "a4", "t2");
    expect(
      code(room.okAs("a2", "slot_bounce", { task_id: "t1", reason: "tests", note: "red" })),
    ).toBe("ok");
    expect(room.state.tasks.t1).toMatchObject({ status: "claimed", claimant: "a2", note: "red" });
    expect(room.state.slot.queue).toEqual(["t2"]);
    room.okAs("a1", "slot_bounce", { task_id: "t0", reason: "conflict" });
    expect(room.state.slot.holder).toBe("t2");
    expect(code(room.as("a1", "slot_bounce", { task_id: "t0", reason: "conflict" }))).toBe(
      "conflict",
    );
  });

  it("cancelling the holder frees the slot for the next task", () => {
    const room = new Room();
    room.tasks([task("t0"), task("t1")]);
    submit(room, "a1", "t0");
    submit(room, "a2", "t1");
    room.admin("task_cancel", { id: "t0" });
    expect(room.state.slot.holder).toBe("t1");
    expect(room.state.tasks.t0?.status).toBe("cancelled");
  });

  it("abandonment of the holder frees the slot", () => {
    const room = new Room({ abandon_grace_min: 5, slot_ttl_min: 60 });
    room.tasks([task("t0"), task("t1")]);
    submit(room, "a1", "t0");
    submit(room, "a2", "t1");
    room.disconnect("a1");
    room.advance(5 * MIN);
    room.tick();
    expect(room.state.tasks.t0).toMatchObject({
      status: "ready",
      claimant: null,
      branch: "task/t0",
    });
    expect(room.state.slot.holder).toBe("t1");
  });
});
