// SPDX-License-Identifier: Apache-2.0
// Each problem the Phase 2 review found, reproduced: revoked members'
// invites, snapshots too big for one row, failed commits, pre-hello sockets
// crowding a room out, a socket closing mid-hello, pings on a host without
// auto-response, the invite cap, and idem rows piling up without snapshots.
import { PING, PONG } from "@crewlatch/core";
import { describe, expect, it } from "vitest";
import { LIMITS_RELAY } from "../../src/engine/limits.js";
import { HOUR, MIN, SEC, T0, TestRelay, task } from "../support/relay.js";

const count = (r: TestRelay, sql: string, ...p: Array<string | number>): number =>
  Number((r.store.db.prepare(sql).get(...p) as { n: number }).n);

describe("a revoked member's invites", () => {
  const setup = async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const ada = await r.connect(c.token, {});
    const inv = (await r.ok(ada.conn, "invite_create", { role: "admin" })) as { code: string };
    const eve = await r.join(inv.code, "Eve");
    const ev = await r.connect(eve.token, {});
    const hers = (await r.ok(ev.conn, "invite_create", {
      role: "admin",
      uses: 100,
      ttl_min: 10_080,
    })) as { invite_id: string; code: string };
    return { r, ada, eve, hers };
  };

  it("are revoked in the same commit as the member, so they can't bring anyone back", async () => {
    const { r, ada, eve, hers } = await setup();
    await r.ok(ada.conn, "member_revoke", { member_id: eve.member_id });
    expect(count(r, "SELECT revoked AS n FROM invites WHERE id = ?", hers.invite_id)).toBe(1);
    r.clock.advance(6 * 24 * HOUR);
    const back = await r.engine.join({ invite: hers.code, name: "Eve2" });
    expect(back).toEqual({
      status: 403,
      body: { code: "forbidden", message: "invalid or expired invite" },
    });
    const list = (await r.ok(ada.conn, "invite_list", {})) as {
      invites: Array<{ invite_id: string }>;
    };
    expect(list.invites.map((i) => i.invite_id)).not.toContain(hers.invite_id);
  });

  it("are refused at join even if the invite row was never marked", async () => {
    const { r, ada, eve, hers } = await setup();
    await r.ok(ada.conn, "member_revoke", { member_id: eve.member_id });
    r.store.db.prepare("UPDATE invites SET revoked = 0").run();
    const back = await r.engine.join({ invite: hers.code, name: "Eve2" });
    expect(back.status).toBe(403);
  });
});

describe("snapshots in parts", () => {
  it("a state larger than one part is stored in several and boots back equal", async () => {
    const r = new TestRelay({ snapshotEvery: 5, snapshotPartUnits: 1_000 });
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token, {});
    const big = (id: string) => task(id, { goal: `${id} 😀 `.repeat(100).slice(0, 1_000) });
    await r.ok(conn, "task_import", { tasks: ["t1", "t2", "t3", "t4"].map(big), approve: true });
    const parts = count(r, "SELECT parts AS n FROM snapshot");
    expect(parts).toBeGreaterThan(3);
    expect(count(r, "SELECT COUNT(*) AS n FROM snapshot_parts")).toBe(parts);
    const live = r.engine.state;
    r.restart({ keepSockets: true });
    expect(r.engine.state).toStrictEqual(live);
  });

  it("refuses to boot from a snapshot with a missing part", async () => {
    const r = new TestRelay({ snapshotEvery: 5, snapshotPartUnits: 1_000 });
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token, {});
    await r.ok(conn, "task_import", {
      tasks: ["t1", "t2", "t3"].map((id) => task(id, { goal: "g".repeat(1_000) })),
      approve: true,
    });
    r.store.db.prepare("DELETE FROM snapshot_parts WHERE n = 1").run();
    expect(() => r.restart({ keepSockets: true })).toThrow("the stored snapshot is incomplete");
  });
});

describe("a commit that fails", () => {
  it("gets err internal, changes nothing, and the room keeps working", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token, {});
    const before = r.engine.state;
    r.store.failOn = /^INSERT INTO events/;
    expect(await r.cmd(conn, "room_pause", {}, "p1")).toEqual({
      v: 1,
      kind: "err",
      id: "p1",
      code: "internal",
      message: "the relay couldn't handle this frame",
    });
    expect(r.engine.state).toBe(before);
    expect(r.host.logs).toContain("a frame failed; replied internal");
    r.store.failOn = null;
    // Nothing was stored, so the same id now runs.
    expect(await r.cmd(conn, "room_pause", {}, "p1")).toMatchObject({ kind: "ack" });
    expect(r.engine.state.paused).toBe(true);
  });

  it("during a reconnect leaves the agent's older socket open", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const first = await r.connect(c.token);
    const id = (first.welcome.agent as { id: string }).id;
    r.store.failOn = /^INSERT INTO events/;
    const conn = await r.open();
    const got = await r.send(conn, {
      v: 1,
      kind: "hello",
      token: c.token,
      agent_id: id,
      agent: { machine_label: "machine-1a2b" },
    });
    expect(got).toEqual([
      { v: 1, kind: "err", code: "internal", message: "the relay couldn't handle this frame" },
    ]);
    expect(first.conn.closed).toBeNull();
    expect(r.engine.state.agents[id]?.status).toBe("online");
    r.store.failOn = null;
  });
});

describe("an agent that goes while nothing can be stored", () => {
  const GRACE = 10 * MIN;
  const setup = async () => {
    const r = new TestRelay();
    const c = await r.createRoom({ abandon_grace_min: 10 });
    const admin = await r.connect(c.token, {});
    await r.ok(admin.conn, "task_import", { tasks: [task("t1")], approve: true });
    const a = await r.connect(c.token);
    await r.ok(a.conn, "claim_task", { id: "t1" });
    const id = (a.welcome.agent as { id: string }).id;
    const status = () => r.engine.state.agents[id]?.status;
    /** Goes to the time that the relay last asked to be woken at, and wakes it. */
    const alarm = async () => {
      r.clock.t = Math.max(r.clock.t, r.host.alarms.at(-1) ?? 0);
      await r.engine.onAlarm();
    };
    return { r, admin, a, status, alarm, token: c.token };
  };
  const full = /^INSERT INTO events/;

  it("is taken offline by the next alarm, and its task is given up on time", async () => {
    for (const how of ["its socket closes", "it falls silent", "the relay restarts"]) {
      const { r, admin, a, status, alarm, token } = await setup();
      if (how === "the relay restarts") await r.connect(token); // a second agent
      r.store.failOn = full;
      if (how === "its socket closes") {
        // The host may list a socket for a while after its close: it isn't marked closed here.
        await r.engine.onClose(a.conn, 1006);
        await r.engine.onClose(admin.conn, 1006);
      } else if (how === "it falls silent") {
        r.clock.advance(LIMITS_RELAY.staleMs + 1);
        await r.engine.onAlarm();
        expect(a.conn.closed, how).toEqual({ code: 4408, reason: "timeout" });
      } else {
        r.restart({ keepSockets: false });
        await r.engine.onAlarm();
        // Two agents are gone, and it doesn't go on trying for each of them.
        expect(r.host.logs.filter((l) => l.startsWith("an agent left"))).toHaveLength(1);
      }
      expect(status(), how).toBe("online");
      expect(r.host.alarms.at(-1), how).toBeLessThanOrEqual(r.clock.t + MIN);
      await alarm(); // still full
      expect(status(), how).toBe("online");
      expect(r.host.alarms.at(-1), how).toBeLessThanOrEqual(r.clock.t + MIN);
      r.store.failOn = null;
      await alarm();
      expect(status(), how).toBe("offline");
      r.clock.advance(GRACE);
      await r.engine.onAlarm();
      expect(r.engine.state.tasks.t1, how).toMatchObject({ status: "ready", claimant: null });
    }
  });

  it("doesn't keep the others from hearing an answer", async () => {
    const { r, admin, a, status } = await setup();
    r.store.failOn = full;
    a.conn.closed = { code: 1006, reason: "" };
    await r.engine.onClose(a.conn, 1006);
    expect(await r.cmd(admin.conn, "room_pause", {}, "p1")).toMatchObject({ code: "internal" });
    r.store.failOn = null;
    expect(await r.cmd(admin.conn, "room_pause", {}, "p1")).toMatchObject({ kind: "ack" });
    expect(status()).toBe("offline"); // with the first event that can be stored
  });

  it("stays online, with its task, if it is back by then", async () => {
    const { r, a, status, alarm, token } = await setup();
    r.store.failOn = full;
    a.conn.closed = { code: 1006, reason: "" };
    await r.engine.onClose(a.conn, 1006);
    r.store.failOn = null;
    const agent_id = (a.welcome.agent as { id: string }).id;
    await r.connect(token, { agent_id, agent: { machine_label: "machine-1a2b" } });
    expect(status()).toBe("online");
    await alarm();
    expect(status()).toBe("online");
    expect(r.engine.state.tasks.t1).toMatchObject({ status: "claimed", claimant: agent_id });
  });
});

describe("sockets that never say hello", () => {
  it("can't crowd a room out: the oldest makes way for a newcomer", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const silent = [];
    for (let i = 0; i < LIMITS_RELAY.unauthedSockets; i++) silent.push(await r.open());
    expect(r.engine.admit()).toEqual({ ok: true });
    const { welcome } = await r.connect(c.token);
    expect(welcome.kind).toBe("welcome");
    expect(silent[0]?.closed).toEqual({ code: 4408, reason: "timeout" });
    expect(silent.slice(1).every((s) => s.closed === null)).toBe(true);
    const open = r.host.conns().filter((s) => s.meta().phase === "open");
    expect(open.length).toBe(LIMITS_RELAY.unauthedSockets - 1);
  });

  it("are closed 10 s after they open, by an alarm armed for it", async () => {
    const r = new TestRelay();
    await r.createRoom();
    const s = await r.open();
    const at = r.host.alarms.at(-1) as number;
    expect(at).toBe(T0 + LIMITS_RELAY.helloMs + 1);
    r.clock.t = at - 1;
    await r.engine.onAlarm();
    expect(s.closed).toBeNull();
    r.clock.t = at;
    await r.engine.onAlarm();
    expect(s.closed).toEqual({ code: 4408, reason: "timeout" });
  });
});

describe("a socket that closes while its hello is checked", () => {
  it("connects no agent", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const conn = await r.open();
    let release = () => {};
    r.host.hashGate = new Promise((done) => {
      release = done;
    });
    const hello = r.engine.onFrame(
      conn,
      JSON.stringify({ v: 1, kind: "hello", token: c.token, agent: { machine_label: "m-1" } }),
    );
    conn.close(1006, "");
    await r.engine.onClose(conn, 1006);
    r.host.hashGate = null;
    release();
    await hello;
    expect(Object.keys(r.engine.state.agents)).toEqual([]);
    expect(conn.sent).toEqual([]);
  });
});

describe("pings on a host without auto-response", () => {
  it("count as hearing from the socket", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const a = await r.connect(c.token);
    const id = (a.welcome.agent as { id: string }).id;
    for (let i = 0; i < 10; i++) {
      r.clock.advance(30 * SEC);
      expect(await r.send(a.conn, PING)).toEqual([JSON.parse(PONG)]);
      await r.engine.onAlarm();
    }
    expect(a.conn.closed).toBeNull();
    expect(r.engine.state.agents[id]?.status).toBe("online");
  });
});

describe("the invite cap", () => {
  it("allows 100 usable invites per room and refuses the 101st", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token, {});
    for (let i = 1; i < LIMITS_RELAY.invites; i++) {
      r.clock.advance(60);
      await r.ok(conn, "invite_create", {});
    }
    r.clock.advance(60);
    expect(await r.cmd(conn, "invite_create", {})).toMatchObject({
      kind: "err",
      code: "too_large",
      message: "the room has too many invites",
    });
  });
});

describe("idem rows", () => {
  it("are pruned once a day even when no snapshot is due", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token, {});
    for (let i = 0; i < 5; i++) {
      r.clock.advance(60);
      expect(await r.cmd(conn, "lease_release", { lease_ids: ["l_nope"] })).toMatchObject({
        kind: "err",
      });
    }
    expect(count(r, "SELECT COUNT(*) AS n FROM idem")).toBe(5);
    expect(count(r, "SELECT COUNT(*) AS n FROM snapshot")).toBe(0);
    r.clock.advance(24 * HOUR);
    await r.cmd(conn, "lease_release", { lease_ids: ["l_nope"] });
    expect(count(r, "SELECT COUNT(*) AS n FROM idem")).toBe(1);
  });

  it("stay fresh for the full 24 h however the daily prune falls", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token, {});
    r.clock.advance(23 * HOUR + 59 * MIN);
    await r.ok(conn, "room_pause", {}, "p1");
    r.clock.advance(2 * MIN);
    // The daily prune runs here; p1 is 2 minutes old and must survive it.
    await r.ok(conn, "room_resume", {}, "r1");
    expect(await r.cmd(conn, "room_pause", {}, "p1")).toMatchObject({ kind: "ack" });
    expect(r.engine.state.paused).toBe(false);
  });
});
