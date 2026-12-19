// SPDX-License-Identifier: Apache-2.0
// Read-side queries and the corners of the reducer the walks rarely reach.
import { describe, expect, it } from "vitest";
import {
  emptyState,
  foldEvent,
  leasesOf,
  nextDeadline,
  type RoomEvent,
  reduceEvent,
  replay,
} from "../src/index.js";
import { deepFreeze, MIN, memberActor, Room, SYSTEM, task } from "./helpers.js";

const code = (r: { outcome: { ok: boolean; error?: { code: string } } }) =>
  r.outcome.ok ? "ok" : r.outcome.error?.code;

describe("nextDeadline", () => {
  it("is null with nothing pending, then the earliest of leases, slot and abandonment", () => {
    const room = new Room({ shared_paths: [], abandon_grace_min: 5, slot_ttl_min: 10 });
    expect(nextDeadline(room.state)).toBeNull();
    room.okAs("a1", "lease_acquire", { patterns: ["docs/**"], mode: "shared", minutes: 30 });
    expect(nextDeadline(room.state)).toBe(room.now + 30 * MIN);
    room.tasks([task("t0")]);
    room.okAs("a2", "claim_task", { id: "t0" });
    room.okAs("a2", "task_update", { id: "t0", action: "submit" });
    expect(nextDeadline(room.state)).toBe(room.now + 10 * MIN);
    room.disconnect("a2");
    expect(nextDeadline(room.state)).toBe(room.now + 5 * MIN);
  });

  it("ignores offline agents that hold nothing", () => {
    const room = new Room();
    room.disconnect("a3");
    expect(nextDeadline(room.state)).toBeNull();
  });
});

describe("leasesOf", () => {
  it("lists an agent's live leases only", () => {
    const room = new Room({ shared_paths: [] });
    room.okAs("a1", "lease_acquire", { patterns: ["a.ts"], mode: "exclusive", minutes: 5 });
    room.okAs("a1", "lease_acquire", { patterns: ["b.ts"], mode: "shared", minutes: 20 });
    room.okAs("a2", "lease_acquire", { patterns: ["c.ts"], mode: "shared", minutes: 20 });
    expect(leasesOf(room.state, "a1", room.now).map((l) => l.patterns[0])).toEqual([
      "a.ts",
      "b.ts",
    ]);
    expect(leasesOf(room.state, "a1", room.now + 5 * MIN).map((l) => l.patterns[0])).toEqual([
      "b.ts",
    ]);
  });
});

describe("leases linked to a task", () => {
  it("only the claimant links; the lease goes with the task", () => {
    const room = new Room({ shared_paths: [] });
    room.tasks([task("t0"), task("t1")]);
    room.okAs("a1", "claim_task", { id: "t0" });
    const link = { patterns: ["src/extra.ts"], mode: "exclusive", task: "t0" };
    expect(code(room.as("a2", "lease_acquire", link))).toBe("forbidden");
    expect(code(room.as("a1", "lease_acquire", { ...link, task: "ghost" }))).toBe("not_found");
    expect(code(room.as("a1", "lease_acquire", { ...link, task: "t1" }))).toBe("forbidden");
    room.okAs("a1", "lease_acquire", link);
    expect(room.state.tasks.t0?.lease_ids).toHaveLength(1);
    room.okAs("a1", "task_update", { id: "t0", action: "release" });
    expect(Object.keys(room.state.leases)).toHaveLength(0);
  });
});

describe("settings and import corners", () => {
  it("updates each setting independently", () => {
    const room = new Room();
    room.admin("settings_update", {
      settings: {
        integration_branch: "dev/main",
        shared_paths: ["pnpm-lock.yaml", "./README.md"],
        abandon_grace_min: 15,
        slot_ttl_min: 5,
        case_insensitive: true,
      },
    });
    expect(room.state.settings).toMatchObject({
      integration_branch: "dev/main",
      shared_paths: ["pnpm-lock.yaml", "README.md"],
      abandon_grace_min: 15,
      slot_ttl_min: 5,
    });
    expect(code(room.admin("settings_update", { settings: { integration_branch: "a..b" } }))).toBe(
      "bad_request",
    );
  });

  it("re-importing proposed tasks with approve approves them; an identical import is refused", () => {
    const room = new Room();
    room.tasks([task("a"), task("b", { depends_on: ["a"] })], false);
    const r = room.tasks([task("a"), task("b", { depends_on: ["a"] })], true);
    expect(r.outcome.ok && r.outcome.result).toMatchObject({ approved: ["a", "b"], ready: ["a"] });
    const same = room.admin("task_import", { tasks: [task("a")], approve: true });
    expect(code(same)).toBe("conflict");
  });

  it("refuses ids that collide with Object.prototype keys", () => {
    const room = new Room();
    expect(code(room.as("a1", "claim_task", { id: "constructor" }))).toBe("bad_request");
    expect(code(room.as("a1", "contract_subscribe", { name: "toString" }))).toBe("bad_request");
    expect(
      code(room.as("a1", "send", { to: "member:constructor", type: "question", text: "q" })),
    ).toBe("bad_request");
    expect(
      code(
        room.run(SYSTEM, "agent_connect", {
          agent_id: "valueOf",
          member_id: "m1",
          machine_label: "m",
        }),
      ),
    ).toBe("bad_request");
    // A well-formed id that merely isn't there is not found, not a prototype hit.
    expect(code(room.as("a1", "claim_task", { id: "hasownproperty" }))).toBe("not_found");
    expect(code(room.run(memberActor("m1"), "member_revoke", { member_id: "toLocaleStrin" }))).toBe(
      "not_found",
    );
  });
});

describe("reducer", () => {
  it("reduceEvent is pure and agrees with replay", () => {
    const room = new Room();
    room.tasks([task("t0")]);
    room.okAs("a1", "claim_task", { id: "t0" });
    const events = room.log;
    let s = deepFreeze(emptyState());
    for (const e of events) s = deepFreeze(reduceEvent(s, e));
    expect(s).toEqual(room.state);
    expect(replay(events)).toEqual(room.state);
  });

  it("refuses an event out of sequence or for a missing entity", () => {
    const room = new Room();
    const [first] = room.log as [RoomEvent];
    expect(() => foldEvent(room.state, first)).toThrow(/seq/);
    const ghost = {
      seq: room.state.seq + 1,
      at: room.now,
      type: "task_ready",
      payload: { id: "ghost" },
    } as RoomEvent;
    expect(() => reduceEvent(room.state, ghost)).toThrow(/missing/);
  });
});
