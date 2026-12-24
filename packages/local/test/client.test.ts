// SPDX-License-Identifier: Apache-2.0
// The relay client against the real engine: resume without losing events,
// retries that apply once, and knowing when to stop trying.
import { FRAME_LIMITS, PING, type RoomEvent, type RoomState, replay } from "@crewlatch/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ClientOptions,
  type ClientStatus,
  RelayClient,
  TIMING,
  type Welcome,
} from "../src/client/client.js";
import { EngineRelay } from "./support/engine-relay.js";
import { type TestRelay, task } from "./support/relay-imports.js";

let hub: EngineRelay;
let room: Awaited<ReturnType<TestRelay["createRoom"]>>;
const clients: RelayClient[] = [];

class Seen {
  welcomes: Welcome[] = [];
  statuses: ClientStatus[] = [];
  state: RoomState | null = null;
  onWelcome = (w: Welcome): void => {
    this.welcomes.push(w);
    if (w.mode === "snapshot") this.state = w.snapshot as unknown as RoomState;
    else this.onEvents((w.events ?? []) as RoomEvent[]);
  };
  onEvents = (es: RoomEvent[]): void => {
    if (this.state === null) throw new Error("events before a snapshot");
    this.state = replay(es, this.state);
  };
  onStatus = (s: ClientStatus): void => {
    this.statuses.push(s);
  };
  last(): ClientStatus | undefined {
    return this.statuses.at(-1);
  }
}

const start = (extra: Partial<ClientOptions> = {}): { c: RelayClient; seen: Seen } => {
  const seen = new Seen();
  const c = new RelayClient({
    relayUrl: "ws://127.0.0.1:1/",
    room: room.room_id,
    token: room.token,
    agent: { machine_label: "machine-1a2b" },
    open: hub.open,
    random: () => 1,
    handlers: seen,
    ...extra,
  });
  clients.push(c);
  c.start();
  return { c, seen };
};
/** Advances fake time in steps, letting the relay answer in between. */
const pass = async (ms: number): Promise<void> => {
  for (let left = ms; left > 0; left -= 500) {
    await vi.advanceTimersByTimeAsync(Math.min(500, left));
    await hub.settle();
  }
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  hub = new EngineRelay();
  room = await hub.relay.createRoom();
});
afterEach(() => {
  for (const c of clients.splice(0)) c.stop();
  vi.useRealTimers();
});

describe("RelayClient", () => {
  it("speaks for one of the member's agents when asked to", async () => {
    const mine = start();
    const cli = start({ agent: undefined });
    await hub.settle();
    const as = mine.c.agent?.id ?? "";
    const reply = cli.c.cmd("lease_acquire", { patterns: ["a.ts"], mode: "exclusive" }, { as });
    await hub.settle();
    expect(await reply).toMatchObject({ ok: true });
    expect(Object.values(mine.seen.state?.leases ?? {}).map((l) => l.holder)).toEqual([as]);
    const bare = cli.c.cmd("lease_acquire", { patterns: ["b.ts"], mode: "exclusive" });
    await hub.settle();
    expect(await bare).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("connects, gets a snapshot, and follows events", async () => {
    const { c, seen } = start();
    await hub.settle();
    expect(hub.last().url).toBe(`ws://127.0.0.1:1/v1/rooms/${room.room_id}/ws`);
    expect(seen.last()).toEqual({ kind: "online" });
    expect(seen.welcomes[0]?.mode).toBe("snapshot");
    expect(c.agent?.name).toMatch(/^[a-z]+-[a-z]+/);
    const r = await c.cmd("task_import", { tasks: [task("t1")], approve: true });
    expect(r.ok).toBe(true);
    await hub.settle();
    expect(seen.state).toEqual(hub.relay.engine.state);
  });

  it("resumes from last_seq as the same agent, with nothing lost or repeated", async () => {
    const { c, seen } = start();
    const other = start();
    await hub.settle();
    const me = c.agent?.id;
    hub.sockets[0]?.cut();
    expect(seen.last()?.kind).toBe("offline");
    await other.c.cmd("task_import", { tasks: [task("t1"), task("t2")], approve: true });
    await pass(TIMING.backoffMs);
    expect(seen.last()?.kind).toBe("online");
    expect(seen.welcomes[1]?.mode).toBe("events");
    expect(c.agent?.id).toBe(me);
    expect(seen.state).toEqual(hub.relay.engine.state);
  });

  it("sends an unanswered command again after a reconnect, and it applies once", async () => {
    const { c, seen } = start();
    await hub.settle();
    const s = hub.last();
    s.stalled = true; // the command arrives nowhere, and no answer comes back
    const reply = c.cmd("lease_acquire", { patterns: ["src/a.ts"], mode: "exclusive" });
    s.cut();
    await pass(TIMING.backoffMs);
    expect((await reply).ok).toBe(true);
    // And when the relay did apply it but the answer was lost:
    const t = hub.last();
    const lost = c.cmd("lease_acquire", { patterns: ["src/b.ts"], mode: "exclusive" });
    const before = t.onmessage;
    t.onmessage = null;
    await hub.settle();
    t.onmessage = before;
    t.cut();
    await pass(TIMING.backoffMs * 2);
    expect((await lost).ok).toBe(true);
    expect(Object.values(seen.state?.leases ?? {}).map((l) => l.patterns)).toEqual([
      ["src/a.ts"],
      ["src/b.ts"],
    ]);
  });

  it("answers at once when offline and asked not to wait, and otherwise queues", async () => {
    hub.down = true;
    const { c } = start();
    await hub.settle();
    const fast = await c.cmd("agent_status", { status: "idle" }, { queue: false });
    expect(fast).toMatchObject({ ok: false, code: "offline" });
    const never = c.cmd("agent_status", { status: "idle" }, { timeoutMs: 1_000 });
    await pass(1_000);
    expect(await never).toMatchObject({ ok: false, code: "offline" });
    const queued = c.cmd("agent_status", { status: "idle" }, { timeoutMs: 60_000 });
    hub.down = false;
    await pass(10_000);
    expect((await queued).ok).toBe(true);
  });

  it("says timeout, not offline, when a command was sent but not answered", async () => {
    const { c } = start();
    await hub.settle();
    hub.last().stalled = true;
    const r = c.cmd("agent_status", { status: "idle" }, { timeoutMs: 300 });
    await pass(500);
    expect(await r).toMatchObject({ ok: false, code: "timeout" });
  });

  it("passes the relay's refusals through", async () => {
    const { c } = start();
    await hub.settle();
    const r = await c.cmd("claim_task", { id: "nope" });
    expect(r).toMatchObject({ ok: false, code: "not_found" });
  });

  it("notices a half-open connection and replaces it", async () => {
    const { seen } = start();
    await hub.settle();
    const first = hub.last();
    first.stalled = true;
    await pass(TIMING.pingMs + TIMING.pongMs);
    expect(first.sentByClient).toContain(PING);
    expect(seen.statuses.some((s) => s.kind === "offline")).toBe(true);
    await pass(TIMING.backoffMs);
    expect(hub.sockets.length).toBe(2);
    expect(seen.last()?.kind).toBe("online");
  });

  it("stays connected while pings are answered", async () => {
    const { seen } = start();
    await hub.settle();
    await pass(TIMING.pingMs * 4);
    expect(hub.sockets.length).toBe(1);
    expect(seen.last()?.kind).toBe("online");
  });

  it("backs off up to a ceiling while the relay is down", async () => {
    hub.down = true;
    const { seen } = start();
    await hub.settle();
    await pass(300_000);
    const waits = seen.statuses.flatMap((s) => (s.kind === "offline" ? [s.retryInMs] : []));
    expect(waits.slice(0, 4)).toEqual([500, 1_000, 2_000, 4_000]);
    expect(Math.max(...waits)).toBe(TIMING.backoffMaxMs);
  });

  it("stops for good on a bad token, a revoked member, and being replaced", async () => {
    const bad = start({ token: "wrong" });
    await hub.settle();
    expect(bad.seen.last()).toEqual({ kind: "stopped", reason: "unauthorized" });

    const a = start();
    await hub.settle();
    const twin = start({ agentId: a.c.agent?.id ?? "" });
    await hub.settle();
    expect(a.seen.last()).toEqual({ kind: "stopped", reason: "replaced" });
    expect(twin.seen.last()?.kind).toBe("online");

    const invited = await hub.relay.join(room.invite.code);
    const b = start({ token: invited.token });
    await hub.settle();
    await twin.c.cmd("member_revoke", { member_id: invited.member_id });
    await hub.settle();
    expect(b.seen.last()).toEqual({ kind: "stopped", reason: "revoked" });
    expect(await b.c.cmd("agent_status", { status: "idle" })).toMatchObject({ code: "offline" });

    const n = hub.sockets.length;
    await pass(120_000);
    expect(hub.sockets.length).toBe(n);
  });

  it("asks for a fresh snapshot after resync()", async () => {
    const { c, seen } = start();
    await hub.settle();
    c.resync();
    await pass(TIMING.backoffMs);
    expect(seen.welcomes.map((w) => w.mode)).toEqual(["snapshot", "snapshot"]);
  });

  it("reconnects rather than guess when an event is missing or a frame is garbage", async () => {
    const { seen } = start();
    await hub.settle();
    const at = seen.state?.seq ?? 0;
    const evt = { v: 1, kind: "evt", at: 1, type: "room_paused", payload: {} };
    hub.last().onmessage?.({ data: JSON.stringify({ ...evt, seq: at }) }); // a repeat: ignored
    expect(seen.state?.paused).toBe(false);
    expect(hub.sockets.length).toBe(1);
    hub.last().onmessage?.({ data: JSON.stringify({ ...evt, seq: at + 5 }) });
    await pass(TIMING.backoffMs);
    expect(hub.sockets.length).toBe(2);
    expect(seen.state?.paused).toBe(false);
    hub.last().onmessage?.({ data: "{" });
    await pass(TIMING.backoffMs * 2);
    expect(hub.sockets.length).toBe(3);
    expect(seen.last()?.kind).toBe("online");
  });

  it("refuses to send what the scrubber flags, without telling the relay", async () => {
    const { c } = start({ scrub: (v) => JSON.stringify(v).includes("/Users/") });
    await hub.settle();
    const n = hub.last().sentByClient.length;
    const r = await c.cmd("task_update", { id: "t1", action: "progress", note: "/Users/pat/x" });
    expect(r).toMatchObject({ ok: false, code: "bad_request" });
    expect(JSON.stringify(r)).not.toContain("/Users/");
    expect(hub.last().sentByClient.length).toBe(n);
  });

  it("refuses a command over the relay's frame limit instead of waiting for an answer", async () => {
    const { c } = start();
    await hub.settle();
    const n = hub.last().sentByClient.length;
    const r = await c.cmd("task_import", { tasks: "x".repeat(FRAME_LIMITS.authed) });
    expect(r).toMatchObject({ ok: false, code: "too_large" });
    expect(hub.last().sentByClient.length).toBe(n);
  });

  it("reassembles a snapshot sent in parts", async () => {
    const seed = start();
    await hub.settle();
    const long = { goal: "g".repeat(1000), done_when: "d".repeat(1000), notes: "n".repeat(900) };
    for (const half of ["a", "b"]) {
      const tasks = Array.from({ length: 200 }, (_, i) => task(`${half}${i}`, long));
      expect((await seed.c.cmd("task_import", { tasks, approve: true })).ok).toBe(true);
    }
    const { seen } = start();
    await hub.settle();
    expect(hub.last().conn?.sent.some((f) => f.includes('"kind":"part"'))).toBe(true);
    expect(seen.state).toEqual(hub.relay.engine.state);
  });

  it("connects as a member only when no agent is given", async () => {
    const { c, seen } = start({ agent: undefined });
    await hub.settle();
    expect(seen.welcomes[0]?.agent).toBeNull();
    expect((await c.cmd("invite_list", {})).ok).toBe(true);
  });
});
