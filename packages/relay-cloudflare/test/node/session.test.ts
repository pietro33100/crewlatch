// SPDX-License-Identifier: Apache-2.0
// Rooms, invites, hello/welcome, agent identity and resume (ADR 0005, 0006, 0010).
import { describe, expect, it } from "vitest";
import { evts, HOUR, MIN, TestRelay, task } from "../support/relay.js";

describe("create and join", () => {
  it("creates a room with an admin token and an invite, and refuses a second create", async () => {
    const r = new TestRelay();
    const c = await r.createRoom({ lease_ttl_min: 20 });
    expect(c.room_id).toMatch(/^r_/);
    expect(c.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(c.invite.code).toMatch(/^[0-9A-Z]{26}$/);
    expect(r.engine.state.settings.lease_ttl_min).toBe(20);
    expect(r.engine.state.members[c.member_id]?.role).toBe("admin");
    const again = await r.engine.create({ room_id: "r_x", admin_name: "Eve" });
    expect(again).toEqual({
      status: 409,
      body: { code: "conflict", message: "the room already exists" },
    });
  });

  it("stores only hashes of tokens and invite codes", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const dump = JSON.stringify(
      ["tokens", "invites", "events", "snapshot", "idem", "meta"].map((t) =>
        r.store.exec(`SELECT * FROM ${t}`),
      ),
    );
    expect(dump).not.toContain(c.token);
    expect(dump).not.toContain(c.invite.code);
  });

  it("refuses bad create bodies with fixed messages", async () => {
    const r = new TestRelay();
    for (const body of [null, {}, { room_id: "r_1" }, { room_id: "r_1", admin_name: "/home/x" }]) {
      expect((await r.engine.create(body)).status).toBe(400);
    }
    const bad = await r.engine.create({ room_id: "r_1", admin_name: "Ada", settings: { x: 1 } });
    expect(bad).toEqual({
      status: 400,
      body: { code: "bad_request", message: "invalid room settings" },
    });
  });

  it("join redeems an invite into a member with its own token; uses run out", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token, {});
    const inv = (await r.ok(conn, "invite_create", { uses: 1 })) as { code: string };
    // Codes are typed by humans: case, spaces and dashes don't matter.
    const typed = `${inv.code.slice(0, 5).toLowerCase()}-${inv.code.slice(5)} `;
    const bo = await r.join(typed, "Bo");
    expect(r.engine.state.members[bo.member_id]).toMatchObject({ name: "Bo", role: "member" });
    expect(evts(conn.take()).map((e) => e.type)).toEqual(["member_joined"]);
    const again = await r.engine.join({ invite: inv.code, name: "Cy" });
    expect(again).toEqual({
      status: 403,
      body: { code: "forbidden", message: "invalid or expired invite" },
    });
  });

  it("join refuses an unknown, revoked or expired invite the same way", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token, {});
    const inv = (await r.ok(conn, "invite_create", { ttl_min: 60 })) as {
      invite_id: string;
      code: string;
    };
    const refused = {
      status: 403,
      body: { code: "forbidden", message: "invalid or expired invite" },
    };
    expect(await r.engine.join({ invite: "0".repeat(26), name: "X" })).toEqual(refused);
    r.clock.advance(60 * MIN - 1);
    expect((await r.engine.join({ invite: inv.code, name: "Early" })).status).toBe(200);
    r.clock.advance(1);
    expect(await r.engine.join({ invite: inv.code, name: "Late" })).toEqual(refused);
    const inv2 = (await r.ok(conn, "invite_create", {})) as { invite_id: string; code: string };
    await r.ok(conn, "invite_revoke", { invite_id: inv2.invite_id });
    expect(await r.engine.join({ invite: inv2.code, name: "X" })).toEqual(refused);
    expect((await r.engine.join({ invite: 5, name: "X" })).status).toBe(400);
  });

  it("invites are admin only; listing shows no codes; a replayed create hides the code", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const bo = await r.join(c.invite.code);
    const { conn: bc } = await r.connect(bo.token, {});
    expect(await r.cmd(bc, "invite_create", {})).toMatchObject({ kind: "err", code: "forbidden" });
    const { conn } = await r.connect(c.token, {});
    const made = (await r.ok(conn, "invite_create", {}, "inv-1")) as { code: string };
    expect(made.code).toMatch(/^[0-9A-Z]{26}$/);
    const replay = (await r.ok(conn, "invite_create", {}, "inv-1")) as { code: string | null };
    expect(replay.code).toBeNull();
    const list = (await r.ok(conn, "invite_list", {})) as { invites: unknown[] };
    expect(list.invites).toHaveLength(2);
    expect(JSON.stringify(list)).not.toContain(made.code);
    expect(await r.cmd(conn, "invite_revoke", { invite_id: "i_nope" })).toMatchObject({
      code: "not_found",
    });
  });
});

describe("hello and identity", () => {
  it("an agent hello registers a named agent and returns a snapshot welcome", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { welcome } = await r.connect(c.token, {
      agent: { machine_label: "machine-1a2b", cc_version: "2.1.353", branch: "main" },
    });
    expect(welcome).toMatchObject({
      v: 1,
      kind: "welcome",
      member: { id: c.member_id, role: "admin" },
      room: { id: c.room_id },
      mode: "snapshot",
      seq: r.engine.state.seq,
    });
    const agent = welcome.agent as { id: string; name: string };
    expect(agent.name).toMatch(/^[a-z]+-[a-z]+$/);
    expect(r.engine.state.agents[agent.id]).toMatchObject({
      status: "online",
      member_id: c.member_id,
    });
    expect(welcome.snapshot).toEqual(JSON.parse(JSON.stringify(r.engine.state)));
  });

  it("agent_id is reused only when it belongs to the token's member", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const bo = await r.join(c.invite.code);
    const first = await r.connect(c.token);
    const id = (first.welcome.agent as { id: string }).id;
    first.conn.close(1000, "");
    await r.engine.onClose(first.conn, 1000);
    const back = await r.connect(c.token, { agent_id: id, agent: { machine_label: "m-2" } });
    expect((back.welcome.agent as { id: string }).id).toBe(id);
    const other = await r.connect(bo.token, { agent_id: id, agent: { machine_label: "m-3" } });
    expect((other.welcome.agent as { id: string }).id).not.toBe(id);
    const unknown = await r.connect(bo.token, {
      agent_id: "a_forged",
      agent: { machine_label: "m" },
    });
    expect((unknown.welcome.agent as { id: string }).id).not.toBe("a_forged");
  });

  it("a second socket for the same agent replaces the first, without an offline blip", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const a = await r.connect(c.token);
    const id = (a.welcome.agent as { id: string }).id;
    const b = await r.connect(c.token, { agent_id: id, agent: { machine_label: "machine-1a2b" } });
    expect(a.conn.closed).toEqual({ code: 4409, reason: "replaced" });
    await r.engine.onClose(a.conn, 4409);
    expect(r.engine.state.agents[id]?.status).toBe("online");
    expect(evts(b.conn.take()).map((e) => e.type)).not.toContain("agent_offline");
  });

  it("a member-only hello (the CLI) has no agent; agent commands need an agent", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { conn, welcome } = await r.connect(c.token, {});
    expect(welcome.agent).toBeNull();
    await r.ok(conn, "task_import", { tasks: [task("t1")], approve: true });
    expect(await r.cmd(conn, "claim_task", { id: "t1" })).toMatchObject({
      kind: "err",
      code: "bad_request",
    });
  });

  it("a bad token gets unauthorized and may retry; the third failure closes 4401", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const conn = await r.open();
    const bad = { v: 1, kind: "hello", token: "nope" };
    expect(await r.send(conn, bad)).toEqual([
      { v: 1, kind: "err", code: "unauthorized", message: "unknown or revoked token" },
    ]);
    expect(conn.closed).toBeNull();
    const good = await r.send(conn, { v: 1, kind: "hello", token: c.token });
    expect(good.map((f) => f.kind)).toEqual(["welcome"]);
    const c2 = await r.open();
    for (let i = 0; i < 3; i++) await r.send(c2, bad);
    expect(c2.closed).toEqual({ code: 4401, reason: "unauthorized" });
  });

  it("the first frame must be hello, and a second hello is refused", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const conn = await r.open();
    const early = await r.send(conn, { v: 1, kind: "cmd", id: "x", type: "tick", payload: {} });
    expect(early).toEqual([
      { v: 1, kind: "err", code: "bad_request", message: "send hello first" },
    ]);
    const { conn: authed } = await r.connect(c.token);
    expect(await r.send(authed, { v: 1, kind: "hello", token: c.token })).toEqual([
      { v: 1, kind: "err", code: "bad_request", message: "already said hello" },
    ]);
  });

  it("an unknown protocol version closes with 1002", async () => {
    const r = new TestRelay();
    await r.createRoom();
    const conn = await r.open();
    await r.send(conn, { v: 2, kind: "hello", token: "x" });
    expect(conn.closed).toEqual({ code: 1002, reason: "protocol" });
  });

  it("revoking a member closes their sockets with 4403, and their token stops working", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const bo = await r.join(c.invite.code);
    const admin = await r.connect(c.token, {});
    const b = await r.connect(bo.token);
    await r.ok(admin.conn, "member_revoke", { member_id: bo.member_id });
    expect(b.conn.closed).toEqual({ code: 4403, reason: "revoked" });
    const again = await r.open();
    expect(await r.send(again, { v: 1, kind: "hello", token: bo.token })).toMatchObject([
      { kind: "err", code: "unauthorized" },
    ]);
  });

  it("a room that doesn't exist refuses sockets before upgrading, and writes nothing", async () => {
    const r = new TestRelay();
    expect(r.engine.admit()).toEqual({ ok: false, status: 404, message: "no such room" });
    expect(await r.engine.join({ invite: "ABC", name: "Bo" })).toEqual({
      status: 404,
      body: { code: "not_found", message: "no such room" },
    });
    await r.engine.onAlarm();
    r.restart();
    // Probing room names creates no storage: not even the tables.
    expect(r.store.rowsWritten()).toBe(0);
    expect(r.store.exec("SELECT name FROM sqlite_master")).toEqual([]);
  });
});

describe("commands and fan-out", () => {
  it("events reach every authenticated socket, then the sender gets its ack", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const bo = await r.join(c.invite.code);
    const admin = await r.connect(c.token, {});
    const a = await r.connect(c.token);
    const b = await r.connect(bo.token);
    for (const x of [admin, a, b]) x.conn.take();
    await r.ok(admin.conn, "task_import", { tasks: [task("t1")], approve: true });
    const sent = admin.conn.take();
    expect(sent.at(-1)?.kind).toBe("ack");
    const types = evts(sent).map((e) => e.type);
    expect(types).toEqual(["task_added", "task_ready"]);
    expect(evts(a.conn.take()).map((e) => e.type)).toEqual(types);
    expect(evts(b.conn.take()).map((e) => e.type)).toEqual(types);
  });

  it("a rejected command gets err with a fixed message and emits nothing", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token);
    conn.take();
    expect(await r.cmd(conn, "claim_task", { id: "nope" })).toMatchObject({
      kind: "err",
      code: "not_found",
    });
    expect(evts(conn.take())).toEqual([]);
  });

  it("members can't send relay-only commands", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token);
    for (const type of ["tick", "agent_connect", "room_create", "member_join"]) {
      expect(await r.cmd(conn, type, {})).toMatchObject({ kind: "err", code: "forbidden" });
    }
  });

  it("a member's own connection may act for one of that member's agents, and only those (A19)", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const bo = await r.join(c.invite.code);
    const admin = await r.connect(c.token, {});
    const mine = await r.connect(bo.token);
    const id = (mine.welcome.agent as { id: string }).id;
    const cli = await r.connect(bo.token, {});
    await r.ok(admin.conn, "task_import", { tasks: [task("t1"), task("t2")], approve: true });
    const claim = (conn: typeof cli.conn, as: string, task_id = "t1", cmd?: string) =>
      r.cmd(conn, "claim_task", { id: task_id }, cmd, as);

    // Someone else's agent, even for an admin, and one that doesn't exist.
    expect(await claim(admin.conn, id)).toMatchObject({ kind: "err", code: "unauthorized" });
    expect(await claim(cli.conn, "a_nobody")).toMatchObject({ kind: "err", code: "unauthorized" });
    // An agent's connection speaks for that agent, whichever name it gives.
    expect(await claim(mine.conn, id)).toMatchObject({ kind: "err", code: "bad_request" });
    expect(r.engine.state.tasks.t1?.status).toBe("ready");

    const done = await claim(cli.conn, id, "t1", "once");
    expect(done).toMatchObject({ kind: "ack" });
    expect(r.engine.state.tasks.t1).toMatchObject({ status: "claimed", claimant: id });
    // The agent stays connected, and hears of it as of any event.
    expect(mine.conn.closed).toBeNull();
    expect(evts(mine.conn.take()).map((e) => e.type)).toContain("task_claimed");
    // A retry gets the first answer; the same id for another command is refused.
    const { seq } = r.engine.state;
    expect(await claim(cli.conn, id, "t1", "once")).toEqual(done);
    expect(await claim(cli.conn, id, "t2", "once")).toMatchObject({ code: "idempotency_conflict" });
    expect(r.engine.state.seq).toBe(seq);

    // `as` lends an agent's name, not a role.
    expect(await r.cmd(cli.conn, "room_pause", {}, undefined, id)).toMatchObject({
      code: "forbidden",
    });
    await r.engine.onClose(mine.conn, 1000);
    r.clock.t += HOUR;
    await r.engine.onAlarm();
    expect(r.engine.state.agents[id]?.status).toBe("offline");
    const later = await r.connect(bo.token, {});
    expect(await claim(later.conn, id, "t2")).toMatchObject({ kind: "err", code: "conflict" });
  });
});

describe("resume (no loss, no duplicates)", () => {
  const setup = async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const admin = await r.connect(c.token, {});
    const a = await r.connect(c.token);
    return { r, c, admin, a, agentId: (a.welcome.agent as { id: string }).id };
  };

  it("a reconnect within the log gets exactly the missed events, then live ones", async () => {
    const { r, c, admin, a, agentId } = await setup();
    a.conn.take();
    const seen = r.engine.state.seq;
    a.conn.close(1006, "");
    await r.engine.onClose(a.conn, 1006);
    await r.ok(admin.conn, "task_import", { tasks: [task("t1"), task("t2")], approve: true });
    const back = await r.connect(c.token, {
      agent_id: agentId,
      agent: { machine_label: "machine-1a2b" },
      last_seq: seen,
    });
    expect(back.welcome.mode).toBe("events");
    const missed = back.welcome.events as Array<{ seq: number }>;
    expect(missed.map((e) => e.seq)).toEqual(
      Array.from({ length: r.engine.state.seq - seen }, (_, i) => seen + 1 + i),
    );
    expect(back.welcome.seq).toBe(r.engine.state.seq);
    await r.ok(admin.conn, "settings_update", { settings: { lease_ttl_min: 45 } });
    const live = evts(back.conn.take());
    expect(live.map((e) => e.seq)).toEqual([r.engine.state.seq]);
  });

  it("falls back to a snapshot when last_seq is ahead, below the log floor or too far behind", async () => {
    const r = new TestRelay({
      snapshotEvery: 5,
      retainEvents: 5,
      retainMs: HOUR,
      maxWelcomeEvents: 20,
    });
    const c = await r.createRoom();
    const admin = await r.connect(c.token, {});
    const mode = async (last_seq: number) => (await r.connect(c.token, { last_seq })).welcome.mode;
    expect(await mode(r.engine.state.seq + 5)).toBe("snapshot");
    for (let i = 0; i < 12; i++) {
      await r.ok(admin.conn, "settings_update", { settings: { lease_ttl_min: 10 + i } });
    }
    const [lo] = r.store.exec("SELECT MIN(seq) AS lo FROM events");
    expect(Number(lo?.lo)).toBeGreaterThan(1);
    expect(await mode(0)).toBe("snapshot");
    expect(await mode(r.engine.state.seq - 2)).toBe("events");
    const r2 = new TestRelay({ maxWelcomeEvents: 3 });
    const c2 = await r2.createRoom();
    const adm2 = await r2.connect(c2.token, {});
    for (let i = 0; i < 5; i++) {
      await r2.ok(adm2.conn, "settings_update", { settings: { lease_ttl_min: 10 + i } });
    }
    expect((await r2.connect(c2.token, { last_seq: 1 })).welcome.mode).toBe("snapshot");
  });
});
