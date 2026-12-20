// SPDX-License-Identifier: Apache-2.0
// How the relay uses time (ADR 0010): one clock read per inbound event, exact
// expiry boundaries, alarms at the next deadline, the liveness sweep, a host
// whose clock is behind, and reconciliation after a restart that lost sockets.
import { nextDeadline } from "@crewlatch/core";
import { describe, expect, it } from "vitest";
import { LIMITS_RELAY } from "../../src/engine/limits.js";
import { evts, HOUR, MIN, SEC, T0, TestRelay, task } from "../support/relay.js";

const room = async (settings: Record<string, unknown> = {}) => {
  const r = new TestRelay();
  const c = await r.createRoom({ abandon_grace_min: 30, lease_ttl_min: 30, ...settings });
  const bo = await r.join(c.invite.code);
  const admin = await r.connect(c.token, {});
  const a = await r.connect(c.token);
  const b = await r.connect(bo.token);
  const id = (x: { welcome: Record<string, unknown> }) => (x.welcome.agent as { id: string }).id;
  return { r, c, admin, a, b, aId: id(a), bId: id(b) };
};

describe("one clock read per inbound event", () => {
  it("every handler calls now() exactly once", async () => {
    const r = new TestRelay();
    const count = async (f: () => Promise<unknown>) => {
      const before = r.clock.calls;
      await f();
      return r.clock.calls - before;
    };
    let token = "";
    let code = "";
    expect(
      await count(async () => {
        const c = await r.createRoom();
        token = c.token;
        code = c.invite.code;
      }),
    ).toBe(1);
    expect(await count(() => r.engine.join({ invite: code, name: "Bo" }))).toBe(1);
    const conn = r.host.open();
    expect(await count(() => r.engine.onOpen(conn))).toBe(1);
    const hello = JSON.stringify({ v: 1, kind: "hello", token, agent: { machine_label: "m" } });
    expect(await count(() => r.engine.onFrame(conn, hello))).toBe(1);
    await r.ok(conn, "task_import", { tasks: [task("t1")], approve: true });
    expect(await count(() => r.cmd(conn, "claim_task", { id: "t1" }))).toBe(1);
    expect(await count(() => r.cmd(conn, "invite_create", {}))).toBe(1);
    expect(await count(() => r.engine.onAlarm())).toBe(1);
    conn.close(1000, "");
    expect(await count(() => r.engine.onClose(conn, 1000))).toBe(1);
  });

  it("all events of one command carry the same time", async () => {
    const { r, admin, a } = await room();
    await r.ok(admin.conn, "task_import", {
      tasks: [task("t1", { touches: ["src/**"] })],
      approve: true,
    });
    a.conn.take();
    await r.ok(a.conn, "claim_task", { id: "t1" });
    const at = evts(a.conn.take()).map((e) => e.at);
    expect(at.length).toBeGreaterThan(1);
    expect(new Set(at)).toEqual(new Set([T0]));
  });
});

describe("exact boundaries", () => {
  it("a lease blocks until expires_at − 1 and not at expires_at, even before any alarm", async () => {
    const { r, a, b } = await room();
    await r.ok(a.conn, "lease_acquire", { patterns: ["src/x.ts"], mode: "exclusive", minutes: 5 });
    r.clock.advance(5 * MIN - 1);
    expect(
      await r.cmd(b.conn, "lease_acquire", { patterns: ["src/x.ts"], mode: "exclusive" }),
    ).toMatchObject({ code: "conflict" });
    r.clock.advance(1);
    await r.ok(b.conn, "lease_acquire", { patterns: ["src/x.ts"], mode: "exclusive" });
  });

  it("abandonment waits for the grace period: not 1 ms before, at the alarm on time", async () => {
    const { r, admin, a, aId } = await room();
    await r.ok(admin.conn, "task_import", { tasks: [task("t1")], approve: true });
    await r.ok(a.conn, "claim_task", { id: "t1" });
    a.conn.close(1006, "");
    await r.engine.onClose(a.conn, 1006);
    const offAt = r.clock.t;
    r.clock.advance(30 * MIN - 1);
    await r.engine.onAlarm();
    expect(r.engine.state.tasks.t1?.status).toBe("claimed");
    r.clock.t = offAt + 30 * MIN;
    await r.engine.onAlarm();
    expect(r.engine.state.tasks.t1).toMatchObject({ status: "ready", claimant: null });
    expect(r.engine.state.agents[aId]?.status).toBe("offline");
  });

  it("idempotency holds for 24 h − 1 ms; at 24 h the id is new", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token, {});
    await r.ok(conn, "room_pause", {}, "p1");
    r.clock.advance(24 * HOUR - 1);
    expect(await r.cmd(conn, "room_pause", {}, "p1")).toMatchObject({ kind: "ack" });
    r.clock.advance(1);
    // A new command now: the room is already paused, so it's refused.
    expect(await r.cmd(conn, "room_pause", {}, "p1")).toMatchObject({ code: "conflict" });
  });

  it("the liveness sweep closes a socket that never said hello after 10 s, and a silent one after 120 s", async () => {
    const { r, a, b, aId, bId } = await room();
    const quiet = await r.open();
    r.host.pings.set(a.conn.id, r.clock.t);
    r.clock.advance(LIMITS_RELAY.helloMs);
    await r.engine.onAlarm();
    expect(quiet.closed).toBeNull();
    r.clock.advance(1);
    await r.engine.onAlarm();
    expect(quiet.closed).toEqual({ code: 4408, reason: "timeout" });
    // b has been silent since it said hello; a pings.
    r.clock.t = T0 + LIMITS_RELAY.staleMs;
    r.host.pings.set(a.conn.id, r.clock.t);
    await r.engine.onAlarm();
    expect(b.conn.closed).toBeNull();
    r.clock.advance(1);
    await r.engine.onAlarm();
    expect(b.conn.closed).toEqual({ code: 4408, reason: "timeout" });
    expect(r.engine.state.agents[bId]?.status).toBe("offline");
    expect(r.engine.state.agents[aId]?.status).toBe("online");
  });
});

describe("alarms", () => {
  it("arms the earliest of the next deadline, the hello deadline and the liveness sweep, without re-arming needlessly", async () => {
    const { r, a } = await room();
    // The first socket's hello deadline came first; once it passes, the sweep.
    const hello = T0 + LIMITS_RELAY.helloMs + 1;
    expect(r.host.alarms.at(-1)).toBe(hello);
    r.clock.t = hello;
    await r.engine.onAlarm();
    expect(r.host.alarms.at(-1)).toBe(hello + LIMITS_RELAY.sweepMs);
    const calls = r.host.alarms.length;
    await r.ok(a.conn, "lease_acquire", { patterns: ["src/x.ts"], mode: "exclusive", minutes: 1 });
    expect(r.host.alarms.at(-1)).toBe(hello + MIN);
    expect(nextDeadline(r.engine.state)).toBe(hello + MIN);
    // A later deadline doesn't need a new alarm: the armed one is earlier.
    await r.ok(a.conn, "lease_acquire", { patterns: ["src/y.ts"], mode: "exclusive", minutes: 9 });
    expect(r.host.alarms.length).toBe(calls + 1);
  });

  it("the alarm expires the lease, broadcasts it and re-arms for the sweep", async () => {
    const { r, a, b } = await room();
    await r.ok(a.conn, "lease_acquire", { patterns: ["src/x.ts"], mode: "exclusive", minutes: 1 });
    b.conn.take();
    r.clock.advance(MIN);
    await r.engine.onAlarm();
    expect(evts(b.conn.take()).map((e) => e.type)).toEqual(["lease_expired"]);
    expect(r.host.alarms.at(-1)).toBe(r.clock.t + LIMITS_RELAY.sweepMs);
  });

  it("an alarm that fires early does nothing and re-arms for the same deadline", async () => {
    const { r, a } = await room();
    await r.ok(a.conn, "lease_acquire", { patterns: ["src/x.ts"], mode: "exclusive", minutes: 1 });
    const seq = r.engine.state.seq;
    r.clock.advance(MIN - 10);
    await r.engine.onAlarm();
    expect(r.engine.state.seq).toBe(seq);
    expect(r.host.alarms.at(-1)).toBe(T0 + MIN);
  });

  it("with no sockets and nothing pending, the alarm isn't re-armed", async () => {
    const r = new TestRelay();
    await r.createRoom();
    const calls = r.host.alarms.length;
    await r.engine.onAlarm();
    expect(r.host.alarms.length).toBe(calls);
  });

  it("a failing tick is logged and retried in 60 s instead of burning the runtime's retries", async () => {
    const { r, a } = await room();
    await r.ok(a.conn, "lease_acquire", { patterns: ["src/x.ts"], mode: "exclusive", minutes: 1 });
    r.clock.advance(MIN);
    const seq = r.engine.state.seq;
    const store = r.store;
    const orig = store.tx.bind(store);
    store.tx = () => {
      throw new Error("disk full");
    };
    await r.engine.onAlarm();
    store.tx = orig;
    expect(r.engine.state.seq).toBe(seq);
    expect(r.host.logs).toContain("alarm failed; retrying in 60 s");
    expect(r.host.alarms.at(-1)).toBe(r.clock.t + 60 * SEC);
  });
});

describe("a host whose clock is behind", () => {
  it("never revives an expired lease, never dates an event earlier, and counts the step back", async () => {
    const { r, a, b } = await room();
    const got = (await r.ok(a.conn, "lease_acquire", {
      patterns: ["src/x.ts"],
      mode: "exclusive",
      minutes: 5,
    })) as { lease_ids: string[] };
    r.clock.advance(6 * MIN);
    // The lease expired at T0 + 5 min. b takes the path at T0 + 6 min.
    await r.ok(b.conn, "lease_acquire", { patterns: ["src/x.ts"], mode: "exclusive", minutes: 30 });
    const lastAt = r.engine.state.clock;
    // The room moves to a host whose clock is 10 minutes behind.
    r.restart({ keepSockets: true, clockBack: 10 * MIN });
    expect(r.clock.t).toBeLessThan(T0 + 5 * MIN);
    // At that clock a's lease would look live; it must not be.
    const renew = await r.cmd(a.conn, "lease_renew", { lease_ids: got.lease_ids });
    expect(renew).toMatchObject({ kind: "err" });
    a.conn.take();
    await r.ok(a.conn, "agent_status", { status: "busy" });
    for (const e of evts(a.conn.take())) expect(e.at as number).toBeGreaterThanOrEqual(lastAt);
    expect(r.engine.stats().clock_step_back).toBeGreaterThan(0);
    expect(r.host.logs).toContain("clock stepped back; acting at the last event's time");
  });
});

describe("reconcile after a restart that lost sockets", () => {
  it("agents left online with no socket go offline at the first event, then are abandoned on time", async () => {
    const { r, admin, a, aId } = await room();
    await r.ok(admin.conn, "task_import", { tasks: [task("t1")], approve: true });
    await r.ok(a.conn, "claim_task", { id: "t1" });
    // A deploy: the runtime drops every socket and delivers no close.
    r.restart({ keepSockets: false });
    expect(r.engine.state.agents[aId]?.status).toBe("online");
    r.clock.advance(SEC);
    const offAt = r.clock.t;
    await r.engine.onAlarm();
    expect(r.engine.state.agents[aId]).toMatchObject({ status: "offline", offline_at: offAt });
    r.clock.t = offAt + 30 * MIN - 1;
    await r.engine.onAlarm();
    expect(r.engine.state.tasks.t1?.status).toBe("claimed");
    r.clock.t = offAt + 30 * MIN;
    await r.engine.onAlarm();
    expect(r.engine.state.tasks.t1?.status).toBe("ready");
  });

  it("after hibernation the sockets are still there, so nobody goes offline", async () => {
    const { r, a, aId } = await room();
    r.restart({ keepSockets: true });
    await r.engine.onAlarm();
    expect(r.engine.state.agents[aId]?.status).toBe("online");
    await r.ok(a.conn, "agent_status", { status: "idle" });
  });
});
