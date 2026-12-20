// SPDX-License-Identifier: Apache-2.0
// Phase 2 acceptance (spec §13, met against the Cloudflare relay on workerd):
// races, resume, abandonment timing, restarts and hibernation, all through
// the real Worker, Durable Object, SQLite storage and WebSockets.
import { beforeEach, describe, expect, it } from "vitest";
import { SimAgent } from "../harness/sim-agent.js";
import { T0 } from "./clock.js";
import { workerd as R } from "./target.js";

const MIN = 60_000;
const task = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `Task ${id}`,
  goal: `Do ${id}`,
  done_when: "pnpm test",
  ...extra,
});

/** A room with an admin CLI connection and `members` joined members. */
const setup = async (members = 1, settings: Record<string, unknown> = {}) => {
  const c = await R.createRoom({ abandon_grace_min: 10, ...settings });
  const admin = new SimAgent(R, c.room_id, c.token, { machineLabel: null });
  await admin.connect();
  const tokens: string[] = [];
  for (let i = 0; i < members; i++) {
    const inv = (await admin.ok("invite_create", { uses: 1 })) as { code: string };
    const j = await R.join(c.room_id, inv.code, `Member-${i}`);
    if (j.status !== 200) throw new Error(`join failed ${JSON.stringify(j)}`);
    tokens.push(String(j.body.token));
  }
  return { c, admin, tokens };
};

beforeEach(() => R.clock.set(T0));

describe("races", () => {
  it("50 agents claim one task at once: exactly one wins, and everyone sees one claim", async () => {
    const { c, admin, tokens } = await setup(5);
    await admin.ok("task_import", { tasks: [task("t1")], approve: true });
    const agents: SimAgent[] = [];
    for (let i = 0; i < 50; i++) {
      const a = new SimAgent(R, c.room_id, tokens[i % 5] as string, { machineLabel: `m-${i}` });
      await a.connect();
      agents.push(a);
    }
    const replies = await Promise.all(agents.map((a) => a.cmd("claim_task", { id: "t1" })));
    expect(replies.filter((r) => r.kind === "ack")).toHaveLength(1);
    const errs = replies.filter((r) => r.kind === "err");
    expect(errs).toHaveLength(49);
    for (const e of errs) expect(e).toMatchObject({ code: "conflict" });
    for (const a of [...agents, admin]) {
      await a.until(() => a.types().includes("task_claimed"));
      expect(a.types().filter((t) => t === "task_claimed")).toHaveLength(1);
      a.assertClean();
    }
    const { live } = await R.state(c.room_id);
    const winner = agents[replies.findIndex((r) => r.kind === "ack")];
    expect(live.tasks.t1?.claimant).toBe(winner?.agentId);
  });

  it("overlapping exclusive leases race: one winner", async () => {
    const { c, tokens } = await setup(2);
    // Pairwise overlapping (all contain src/a/b/c.ts), so at most one can hold.
    const patterns = ["src/**", "src/a/**", "src/a/b/**", "src/a/b/c.ts"];
    const agents: SimAgent[] = [];
    for (let i = 0; i < 12; i++) {
      const a = new SimAgent(R, c.room_id, tokens[i % 2] as string, { machineLabel: `m-${i}` });
      await a.connect();
      agents.push(a);
    }
    const replies = await Promise.all(
      agents.map((a, i) =>
        a.cmd("lease_acquire", { patterns: [patterns[i % patterns.length]], mode: "exclusive" }),
      ),
    );
    expect(replies.filter((r) => r.kind === "ack")).toHaveLength(1);
    for (const r of replies.filter((x) => x.kind === "err")) {
      expect(r).toMatchObject({ code: "conflict" });
    }
    const { live } = await R.state(c.room_id);
    expect(Object.keys(live.leases)).toHaveLength(1);
  });
});

describe("resume: no loss, no duplicates", () => {
  it("a reconnect inside the retained log gets exactly the missed events", async () => {
    const { c, admin, tokens } = await setup(1);
    const a = new SimAgent(R, c.room_id, tokens[0] as string);
    await a.connect();
    a.close();
    await a.until(() => a.closed !== null);
    await admin.ok("task_import", { tasks: [task("t1"), task("t2")], approve: true });
    await admin.ok("settings_update", { settings: { lease_ttl_min: 40 } });
    const w = await a.connect();
    expect(w.mode).toBe("events");
    await admin.ok("settings_update", { settings: { lease_ttl_min: 41 } });
    const { live } = await R.state(c.room_id);
    await a.until(() => a.lastSeq === live.seq);
    a.assertClean();
    // Every seq from the first welcome on, once each, in order.
    const seqs = a.events.map((e) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it("a reconnect from below the log floor gets a snapshot equal to the live state", async () => {
    const { c, admin, tokens } = await setup(1);
    const a = new SimAgent(R, c.room_id, tokens[0] as string);
    await a.connect();
    a.close();
    await a.until(() => a.closed !== null);
    // TestRoom snapshots every 20 events and keeps 30 below the snapshot.
    for (let i = 0; i < 70; i++) {
      R.clock.advance(100);
      await admin.ok("settings_update", { settings: { lease_ttl_min: 10 + (i % 7) } });
    }
    const w = await a.connect();
    expect(w.mode).toBe("snapshot");
    const { live, stored } = await R.state(c.room_id);
    expect(w.snapshot).toEqual(live);
    expect(stored).toEqual(live);
    a.assertClean();
  });
});

describe("abandonment timing", () => {
  it("a disconnected agent's task is released at the grace period, not 1 ms before", async () => {
    const { c, admin, tokens } = await setup(1, { abandon_grace_min: 10 });
    await admin.ok("task_import", { tasks: [task("t1")], approve: true });
    const a = new SimAgent(R, c.room_id, tokens[0] as string);
    await a.connect();
    await a.ok("claim_task", { id: "t1" });
    const offAt = R.clock.now();
    a.close();
    await admin.until(() => admin.types().includes("agent_offline"));
    const deadline = offAt + 10 * MIN;
    // Follow the alarms the room arms (hello deadline, sweeps): one lands exactly on the deadline.
    for (let i = 0; ; i++) {
      expect(i).toBeLessThan(20);
      const armed = await R.alarm(c.room_id);
      if (armed === null) throw new Error("no alarm armed before the deadline");
      if (armed >= deadline) {
        expect(armed).toBe(deadline);
        break;
      }
      R.clock.set(armed);
      expect(await R.fireAlarm(c.room_id)).toBe(true);
      expect((await R.state(c.room_id)).live.tasks.t1?.status).toBe("claimed");
    }
    // An early wake 1 ms before changes nothing; the one on time releases the task.
    R.clock.set(deadline - 1);
    expect(await R.fireAlarm(c.room_id)).toBe(true);
    expect((await R.state(c.room_id)).live.tasks.t1?.status).toBe("claimed");
    expect(await R.alarm(c.room_id)).toBe(deadline);
    R.clock.set(deadline);
    expect(await R.fireAlarm(c.room_id)).toBe(true);
    const { live } = await R.state(c.room_id);
    expect(live.tasks.t1).toMatchObject({ status: "ready", claimant: null });
  });
});

describe("restart and hibernation", () => {
  it("after a restart mid-stream, acked work survives, retries replay, and storage equals state", async () => {
    const { c, admin, tokens } = await setup(1);
    await admin.ok("task_import", { tasks: [task("t1"), task("t2")], approve: true });
    const a = new SimAgent(R, c.room_id, tokens[0] as string);
    await a.connect();
    const claim = await a.cmd("claim_task", { id: "t1" }, "claim-once");
    expect(claim.kind).toBe("ack");
    const pre = (await R.state(c.room_id)).live;
    // Commands in flight while the object resets: some may land, none may half-land.
    const update = (i: number) => ({ settings: { lease_ttl_min: 20 + i } });
    const inflight = [1, 2, 3].map((i) =>
      admin.cmd("settings_update", update(i), `inflight-${i}`).catch(() => null),
    );
    await R.restart(c.room_id);
    const replies = await Promise.all(inflight);
    await a.until(() => a.closed !== null);
    await admin.until(() => admin.closed !== null);
    // A fresh boot from storage: everything acked before the reset, and only
    // the in-flight settings beyond it.
    const booted = (await R.state(c.room_id)).live;
    const { settings: _s0, seq: seq0, clock: _c0, ...restPre } = pre;
    const { settings: _s1, seq: seq1, clock: _c1, ...restBooted } = booted;
    expect(restBooted).toEqual(restPre);
    expect(seq1 - seq0).toBeLessThanOrEqual(3);
    expect([pre.settings.lease_ttl_min, 21, 22, 23]).toContain(booted.settings.lease_ttl_min);
    // Reconnect from last_seq: nothing lost, nothing twice.
    await a.connect();
    await admin.connect();
    expect(await a.cmd("claim_task", { id: "t1" }, "claim-once")).toEqual(claim);
    // A reply that arrived was durable: its retry replays it exactly. One that
    // didn't arrive either landed (and replays) or didn't (and runs now).
    for (const [i, r] of replies.entries()) {
      const again = await admin.cmd("settings_update", update(i + 1), `inflight-${i + 1}`);
      if (r !== null) expect(again).toEqual(r);
      else expect(again.kind).toBe("ack");
    }
    a.assertClean();
    admin.assertClean();
    const { live, stored } = await R.state(c.room_id);
    expect(live.tasks.t1?.claimant).toBe(a.agentId);
    expect(stored).toEqual(live);
    // The agent was online before the restart and is online again after its hello.
    expect(live.agents[a.agentId as string]?.status).toBe("online");
  });

  it("an agent whose socket a restart dropped goes offline at the next event", async () => {
    const { c, admin, tokens } = await setup(1);
    const a = new SimAgent(R, c.room_id, tokens[0] as string);
    await a.connect();
    await R.restart(c.room_id);
    await a.until(() => a.closed !== null);
    await admin.until(() => admin.closed !== null);
    expect(await R.fireAlarm(c.room_id)).toBe(true);
    const { live } = await R.state(c.room_id);
    expect(live.agents[a.agentId as string]?.status).toBe("offline");
  });

  it("hibernation keeps sockets connected and identities intact", async () => {
    const { c, admin, tokens } = await setup(1);
    const a = new SimAgent(R, c.room_id, tokens[0] as string);
    await a.connect();
    await R.hibernate(c.room_id);
    expect(a.closed).toBeNull();
    await a.ok("agent_status", { status: "busy" });
    await admin.until(() => admin.types().includes("agent_status"));
    const { live, stored } = await R.state(c.room_id);
    expect(live.agents[a.agentId as string]?.status).toBe("busy");
    expect(stored).toEqual(live);
    a.assertClean();
    admin.assertClean();
  });
});
