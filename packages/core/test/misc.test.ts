// SPDX-License-Identifier: Apache-2.0
// Agents, members, settings, leases, messages, contracts, checkEdit and limits.
import { describe, expect, it } from "vitest";
import {
  CrewlatchJsonSchema,
  checkEdit,
  emptyState,
  followersOf,
  follows,
  LIMITS,
  RoomSettingsSchema,
  unknownSettings,
} from "../src/index.js";
import { agentActor, applyOnce, MIN, memberActor, Room, SYSTEM, T0, task } from "./helpers.js";

const code = (r: { outcome: { ok: boolean; error?: { code: string } } }) =>
  r.outcome.ok ? "ok" : r.outcome.error?.code;

describe("room and members", () => {
  it("commands before room_create are not_found; room_create runs once", () => {
    expect(code(applyOnce(emptyState(), SYSTEM, "tick", {}, T0))).toBe("not_found");
    const room = new Room();
    expect(
      code(
        room.run(SYSTEM, "room_create", {
          room_id: "r2",
          settings: {},
          admin: { member_id: "mx", name: "X" },
        }),
      ),
    ).toBe("conflict");
    expect(
      code(
        room.run(memberActor("m1"), "room_create", {
          room_id: "r2",
          settings: {},
          admin: { member_id: "mx", name: "X" },
        }),
      ),
    ).toBe("forbidden");
  });

  it("system-only commands refuse members", () => {
    const room = new Room();
    for (const [type, payload] of [
      ["member_join", { member_id: "m9", name: "Z", role: "admin" }],
      ["agent_connect", { agent_id: "a9", member_id: "m1", machine_label: "x" }],
      ["agent_disconnect", { agent_id: "a1" }],
      ["tick", {}],
    ] as const) {
      expect(code(room.admin(type, payload))).toBe("forbidden");
    }
  });

  it("member_join validates names and refuses duplicates", () => {
    const room = new Room();
    expect(
      code(room.run(SYSTEM, "member_join", { member_id: "m2", name: "Bo", role: "member" })),
    ).toBe("conflict");
    expect(
      code(room.run(SYSTEM, "member_join", { member_id: "m9", name: "<script>", role: "member" })),
    ).toBe("bad_request");
    expect(
      code(
        room.run(SYSTEM, "member_join", { member_id: "m9", name: "x".repeat(33), role: "member" }),
      ),
    ).toBe("bad_request");
  });

  it("revocation: admin only, never the last admin, agents go offline, commands become unauthorized", () => {
    const room = new Room();
    expect(code(room.run(memberActor("m2"), "member_revoke", { member_id: "m3" }))).toBe(
      "forbidden",
    );
    expect(code(room.admin("member_revoke", { member_id: "m1" }))).toBe("conflict");
    expect(code(room.admin("member_revoke", { member_id: "ghost" }))).toBe("not_found");
    room.admin("member_revoke", { member_id: "m2" });
    expect(room.state.members.m2?.revoked).toBe(true);
    expect(room.state.agents.a2?.status).toBe("offline");
    expect(room.state.agents.a3?.status).toBe("offline");
    expect(code(room.as("a2", "agent_status", { status: "busy" }))).toBe("unauthorized");
    expect(
      code(room.run(memberActor("m2"), "send", { to: "all", type: "heads_up", text: "hi" })),
    ).toBe("unauthorized");
    expect(code(room.admin("member_revoke", { member_id: "m2" }))).toBe("conflict");
    expect(code(room.connect("a2"))).toBe("unauthorized");
    expect(
      code(
        room.run({ kind: "member", member_id: "nobody" }, "send", {
          to: "all",
          type: "heads_up",
          text: "x",
        }),
      ),
    ).toBe("unauthorized");
  });

  it("settings_update is admin-only and can't flip case_insensitive", () => {
    const room = new Room();
    expect(
      code(room.run(memberActor("m2"), "settings_update", { settings: { lease_ttl_min: 5 } })),
    ).toBe("forbidden");
    room.admin("settings_update", { settings: { lease_ttl_min: 5, edit_policy: "strict" } });
    expect(room.state.settings).toMatchObject({
      lease_ttl_min: 5,
      edit_policy: "strict",
      integration_branch: "hack/main",
    });
    expect(code(room.admin("settings_update", { settings: { case_insensitive: false } }))).toBe(
      "bad_request",
    );
    expect(code(room.admin("settings_update", { settings: { lease_ttl_min: 0 } }))).toBe(
      "bad_request",
    );
  });

  it("settings defaults follow the spec and the approved amendments", () => {
    expect(RoomSettingsSchema.parse({})).toEqual({
      integration_branch: "hack/main",
      shared_paths: [],
      edit_policy: "auto-lease",
      lease_ttl_min: 30,
      abandon_grace_min: 30,
      case_insensitive: true,
      slot_ttl_min: 10,
    });
    const file = CrewlatchJsonSchema.parse({
      relay: "wss://relay.example.com",
      room: "r_7f3k2",
      test_cmd: "pnpm test",
    });
    expect(file).toMatchObject({
      relay: "wss://relay.example.com",
      room: "r_7f3k2",
      test_cmd: "pnpm test",
    });
    expect(
      CrewlatchJsonSchema.safeParse({ relay: "wss://x", room: "r", shared_paths: ["/etc/passwd"] })
        .success,
    ).toBe(false);
    expect(CrewlatchJsonSchema.safeParse({ relay: "ftp://x", room: "r" }).success).toBe(false);
  });

  it("reads a .crewlatch.json from a newer version, and can say what it doesn't know", () => {
    const known = { relay: "wss://relay.example.com", room: "r", guard: { people: "block" } };
    const newer = {
      ...known,
      review_cmd: "x",
      guard: { people: "block", bots: "warn" },
      constructor: 1,
    };
    const r = CrewlatchJsonSchema.parse(newer);
    expect(r).toEqual(CrewlatchJsonSchema.parse(known));
    expect(r.guard).toEqual({ agents: "block", people: "block" });
    expect([...unknownSettings(newer)]).toEqual([
      ["review_cmd", "x"],
      ["constructor", 1],
      ["guard.bots", "warn"],
    ]);
    for (const v of [known, null, 3, [], { guard: "no" }]) expect(unknownSettings(v).size).toBe(0);
    // What the relay is sent is still held to the letter.
    expect(RoomSettingsSchema.safeParse({ review_cmd: "x" }).success).toBe(false);
  });
});

describe("agents", () => {
  it("connect assigns a stable unique name; reconnect keeps it; members can't take others' agents", () => {
    const room = new Room({}, { connect: false });
    const r = room.connect("a1");
    expect(r.events.map((e) => e.type)).toEqual(["agent_registered", "agent_connected"]);
    const name = room.state.agents.a1?.name;
    expect(name).toMatch(/^[a-z]+-[a-z]+/);
    room.connect("a2");
    expect(room.state.agents.a2?.name).not.toBe(name);
    room.disconnect("a1");
    expect(code(room.disconnect("a1"))).toBe("conflict");
    expect(room.connect("a1").events.map((e) => e.type)).toEqual(["agent_connected"]);
    expect(room.state.agents.a1).toMatchObject({ name, status: "online", offline_at: null });
    expect(
      code(
        room.run(SYSTEM, "agent_connect", {
          agent_id: "a1",
          member_id: "m2",
          machine_label: "machine-x",
        }),
      ),
    ).toBe("forbidden");
    expect(
      code(
        room.run(SYSTEM, "agent_connect", {
          agent_id: "a9",
          member_id: "m1",
          machine_label: "/Users/me/laptop",
        }),
      ),
    ).toBe("bad_request");
  });

  it("status and SessionEnd offline", () => {
    const room = new Room();
    room.okAs("a1", "agent_status", { status: "busy", branch: "task/x" });
    expect(room.state.agents.a1).toMatchObject({ status: "busy", branch: "task/x" });
    room.okAs("a1", "agent_offline", {});
    expect(room.state.agents.a1?.status).toBe("offline");
    expect(code(room.as("a1", "agent_status", { status: "idle" }))).toBe("conflict");
    expect(code(room.as("a1", "agent_offline", {}))).toBe("conflict");
    expect(code(room.run(memberActor("m1"), "agent_status", { status: "idle" }))).toBe(
      "bad_request",
    );
  });

  it("caps agents per room", () => {
    const room = new Room({}, { connect: false });
    for (let i = 0; i < LIMITS.agents; i++) {
      room.run(SYSTEM, "agent_connect", { agent_id: `x${i}`, member_id: "m1", machine_label: "m" });
    }
    expect(
      code(
        room.run(SYSTEM, "agent_connect", {
          agent_id: "one-more",
          member_id: "m1",
          machine_label: "m",
        }),
      ),
    ).toBe("too_large");
  });
});

describe("leases and checkEdit", () => {
  it("renew and release by the holder only; renew needs a live lease", () => {
    const room = new Room({ shared_paths: [] });
    const r = room.okAs("a1", "lease_acquire", {
      patterns: ["src/a/**"],
      mode: "exclusive",
      minutes: 10,
    });
    const id = (r.outcome.ok &&
      (r.outcome.result as { lease_ids: string[] }).lease_ids[0]) as string;
    expect(code(room.as("a2", "lease_renew", { lease_ids: [id] }))).toBe("forbidden");
    expect(code(room.as("a2", "lease_release", { lease_ids: [id] }))).toBe("forbidden");
    expect(code(room.as("a1", "lease_renew", { lease_ids: ["L999"] }))).toBe("not_found");
    room.advance(5 * MIN);
    room.okAs("a1", "lease_renew", { lease_ids: [id], minutes: 20 });
    expect(room.state.leases[id]?.expires_at).toBe(room.now + 20 * MIN);
    room.advance(20 * MIN);
    expect(code(room.as("a1", "lease_renew", { lease_ids: [id] }))).toBe("conflict");
    room.tick();
    expect(room.state.leases[id]).toBeUndefined();
    const r2 = room.okAs("a1", "lease_acquire", { patterns: ["docs/**"], mode: "shared" });
    const id2 = (r2.outcome.ok &&
      (r2.outcome.result as { lease_ids: string[] }).lease_ids[0]) as string;
    room.okAs("a1", "lease_release", { lease_ids: [id2] });
    expect(room.state.leases[id2]).toBeUndefined();
  });

  it("exclusive requests on shared paths become shared leases", () => {
    const room = new Room({ shared_paths: ["package.json", "docs/**"] });
    const r = room.okAs("a1", "lease_acquire", {
      patterns: ["package.json", "docs/a.md", "src/x.ts"],
      mode: "exclusive",
    });
    expect(r.outcome.ok && r.outcome.result).toMatchObject({
      shared: ["package.json", "docs/a.md"],
    });
    const modes = Object.values(room.state.leases).map((l) => [l.mode, l.patterns]);
    expect(modes).toEqual([
      ["exclusive", ["src/x.ts"]],
      ["shared", ["package.json", "docs/a.md"]],
    ]);
    expect(
      room.okAs("a2", "lease_acquire", { patterns: ["package.json"], mode: "exclusive" }).outcome
        .ok,
    ).toBe(true);
  });

  it("checkEdit: shared paths, mine, blocked by another's live exclusive, free", () => {
    const room = new Room({ shared_paths: ["package.json"] });
    room.okAs("a1", "lease_acquire", { patterns: ["src/a/**"], mode: "exclusive", minutes: 10 });
    room.okAs("a2", "lease_acquire", { patterns: ["src/a/x.ts"], mode: "shared", minutes: 20 });
    const now = room.now;
    expect(checkEdit(room.state, "a2", "package.json", now).kind).toBe("shared_path");
    expect(checkEdit(room.state, "a1", "src/a/x.ts", now).kind).toBe("mine");
    const b = checkEdit(room.state, "a2", "src/a/x.ts", now);
    expect(b.kind).toBe("blocked");
    expect(b.kind === "blocked" && b.holder.name).toBe(room.state.agents.a1?.name);
    expect(checkEdit(room.state, "a2", "src/b.ts", now).kind).toBe("free");
    expect(checkEdit(room.state, "a2", "src/A/X.ts", now).kind).toBe("blocked");
    expect(checkEdit(room.state, "a2", "src\\a\\x.ts", now).kind).toBe("blocked");
    expect(checkEdit(room.state, "a2", "/abs/x.ts", now).kind).toBe("invalid");
    expect(checkEdit(room.state, "a2", "src/a/x.ts", now + 10 * MIN).kind).toBe("mine");
  });

  it("validates lease requests", () => {
    const room = new Room();
    expect(code(room.as("a1", "lease_acquire", { patterns: [], mode: "exclusive" }))).toBe(
      "bad_request",
    );
    expect(
      code(room.as("a1", "lease_acquire", { patterns: ["src/*.ts"], mode: "exclusive" })),
    ).toBe("bad_request");
    expect(
      code(room.as("a1", "lease_acquire", { patterns: ["x"], mode: "exclusive", minutes: 99999 })),
    ).toBe("bad_request");
    expect(code(room.as("a1", "lease_acquire", { patterns: ["x"], mode: "weird" }))).toBe(
      "bad_request",
    );
  });
});

describe("messages", () => {
  it("validates recipients and threads replies", () => {
    const room = new Room();
    room.tasks([task("t0")]);
    const a2 = room.state.agents.a2?.name as string;
    for (const to of ["all", `agent:${a2}`, "member:m3", "task:t0", "path:src/a/**"]) {
      room.advance(LIMITS.sendBurstMs); // the rate limit has its own tests (sending.test.ts)
      expect(code(room.as("a1", "send", { to, type: "question", text: "q" })), to).toBe("ok");
    }
    for (const to of ["agent:nobody", "member:ghost", "task:ghost"]) {
      expect(code(room.as("a1", "send", { to, type: "question", text: "q" })), to).toBe(
        "not_found",
      );
    }
    for (const to of ["path:../x", "everyone", ""]) {
      expect(code(room.as("a1", "send", { to, type: "question", text: "q" })), to).toBe(
        "bad_request",
      );
    }
    const first = room.state.messages[0];
    room.okAs("a2", "send", {
      to: `agent:${room.state.agents.a1?.name}`,
      type: "answer",
      text: "a",
      reply_to: first?.seq,
    });
    const reply = room.state.messages.at(-1);
    expect(reply).toMatchObject({
      thread: first?.seq,
      reply_to: first?.seq,
      from: { member_id: "m2", agent_id: "a2" },
    });
    expect(
      code(room.as("a2", "send", { to: "all", type: "answer", text: "a", reply_to: 999999 })),
    ).toBe("not_found");
    expect(code(room.as("a2", "send", { to: "all", type: "answer", text: "x".repeat(501) }))).toBe(
      "bad_request",
    );
    expect(code(room.as("a2", "send", { to: "all", type: "answer", text: "" }))).toBe(
      "bad_request",
    );
  });

  it("keeps a bounded ring of messages", () => {
    const room = new Room();
    for (let i = 0; i < LIMITS.messages + 5; i++) {
      room.advance(LIMITS.sendBurstMs); // slowly enough for the rate limit (A18)
      room.ok(memberActor("m1"), "send", { to: "all", type: "heads_up", text: `m${i}` });
    }
    expect(room.state.messages).toHaveLength(LIMITS.messages);
    expect(room.state.messages[0]?.text).toBe("m5");
  });
});

describe("contracts", () => {
  it("publish bumps the version; the owner (or its task's claimant) republishes; subscribers get notice", () => {
    const room = new Room();
    room.tasks([task("t0", { contracts_out: ["User"] })]);
    room.okAs("a2", "contract_subscribe", { name: "User" });
    expect(code(room.as("a2", "contract_subscribe", { name: "User" }))).toBe("conflict");
    room.okAs("a1", "claim_task", { id: "t0" });
    const r = room.okAs("a1", "contract_publish", {
      name: "User",
      summary: "id, email",
      pointer: "src/shared/types.ts#User",
      task: "t0",
    });
    expect(r.outcome.ok && r.outcome.result).toEqual({ name: "User", version: 1 });
    expect(room.state.contracts.User).toMatchObject({
      version: 1,
      owner_agent: "a1",
      owner_task: "t0",
      subscribers: ["a2"],
    });
    const note = room.state.messages.at(-1);
    expect(note).toMatchObject({
      type: "contract_changed",
      from: null,
      refs: { contracts: ["User"] },
    });
    expect(
      code(
        room.as("a4", "contract_publish", { name: "User", summary: "s", pointer: "src/x.ts#Y" }),
      ),
    ).toBe("forbidden");
    // The task's next claimant may republish.
    room.okAs("a1", "task_update", { id: "t0", action: "release" });
    room.okAs("a4", "claim_task", { id: "t0" });
    room.okAs("a4", "contract_publish", { name: "User", summary: "v2", pointer: "src/x.ts#User" });
    expect(room.state.contracts.User?.version).toBe(2);
    expect(
      code(
        room.as("a4", "contract_publish", {
          name: "Bad Name",
          summary: "s",
          pointer: "src/x.ts#Y",
        }),
      ),
    ).toBe("bad_request");
    expect(
      code(room.as("a4", "contract_publish", { name: "Z", summary: "s", pointer: "/etc/x#Y" })),
    ).toBe("bad_request");
    expect(
      code(
        room.as("a2", "contract_publish", {
          name: "Z",
          summary: "s",
          pointer: "src/x.ts#Y",
          task: "t0",
        }),
      ),
    ).toBe("forbidden");
  });

  it("whoever works on a task that builds on a contract follows it, for as long as they do", () => {
    const room = new Room();
    room.tasks([
      task("api", { contracts_out: ["User"] }),
      task("page", { contracts_in: ["User"] }),
      task("mail", { contracts_in: ["User"] }),
    ]);
    const publish = () =>
      room.okAs("a1", "contract_publish", { name: "User", summary: "s", pointer: "src/u.ts#User" });
    const told = () => {
      const from = room.state.messages.at(-1)?.seq ?? 0;
      publish();
      return room.state.messages
        .filter((m) => m.seq > from && m.type === "contract_changed")
        .map((m) => Object.values(room.state.agents).find((a) => `agent:${a.name}` === m.to)?.id);
    };
    expect(told()).toEqual([]);
    expect(followersOf(room.state, "User")).toEqual([]);
    room.okAs("a4", "claim_task", { id: "page" });
    room.okAs("a2", "contract_subscribe", { name: "User" });
    expect(followersOf(room.state, "User")).toEqual(["a2", "a4"]);
    expect(told()).toEqual(["a2", "a4"]);
    // Following twice over still means one notice, and the publisher gets none.
    room.okAs("a2", "claim_task", { id: "mail" });
    room.okAs("a1", "contract_subscribe", { name: "User" });
    expect(told()).toEqual(["a2", "a4"]);
    expect(follows(room.state, "User", "a4")).toBe(true);
    // Nothing is stored, so it ends with the task. A subscription doesn't.
    room.okAs("a4", "task_update", { id: "page", action: "release" });
    room.okAs("a2", "task_update", { id: "mail", action: "release" });
    expect(follows(room.state, "User", "a4")).toBe(false);
    expect(told()).toEqual(["a2"]);
    expect(room.state.contracts.User?.subscribers).toEqual(["a2", "a1"]);
    // Merging ends it as well.
    room.okAs("a4", "claim_task", { id: "page" });
    room.okAs("a4", "task_update", { id: "page", action: "submit" });
    expect(follows(room.state, "User", "a4")).toBe(true);
    room.okAs("a4", "slot_report_merged", { task_id: "page", sha: "a".repeat(40), files: [] });
    expect(room.state.tasks.page?.claimant).toBe("a4");
    expect(follows(room.state, "User", "a4")).toBe(false);
  });

  it("a contract nobody has published yet can be followed through a task", () => {
    const room = new Room();
    room.tasks([task("page", { contracts_in: ["User"] })]);
    room.okAs("a4", "claim_task", { id: "page" });
    expect(followersOf(room.state, "User")).toEqual(["a4"]);
    expect(followersOf(room.state, "constructor")).toEqual([]);
    room.okAs("a1", "contract_publish", { name: "User", summary: "s", pointer: "src/u.ts#User" });
    expect(room.state.messages.at(-1)).toMatchObject({ type: "contract_changed", from: null });
  });
});

describe("envelopes and limits", () => {
  it("rejects malformed envelopes and unknown command types", () => {
    const room = new Room();
    expect(code(room.run(agentActor("a1"), "no_such_command", {}))).toBe("bad_request");
    expect(code(room.run(agentActor("a1"), "send", "not an object"))).toBe("bad_request");
    expect(code(room.run(agentActor("a1"), "send", {}, ""))).toBe("bad_request");
  });

  it("caps tasks and leases", () => {
    const room = new Room({ shared_paths: [] });
    room.tasks(Array.from({ length: LIMITS.tasks }, (_, i) => task(`t${i}`)));
    expect(code(room.admin("task_import", { tasks: [task("over")] }))).toBe("too_large");
    const big = new Room({ shared_paths: [] });
    for (let i = 0; i < LIMITS.leases; i++) {
      big.run(agentActor("a1"), "lease_acquire", { patterns: [`f${i}.ts`], mode: "shared" });
    }
    expect(code(big.as("a1", "lease_acquire", { patterns: ["over.ts"], mode: "shared" }))).toBe(
      "too_large",
    );
  });

  it("tick with nothing due is accepted and emits nothing", () => {
    const room = new Room();
    const r = room.tick();
    expect(r.outcome.ok).toBe(true);
    expect(r.events).toHaveLength(0);
  });
});
