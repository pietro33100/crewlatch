// SPDX-License-Identifier: Apache-2.0
// Time on workerd (ADR 0010). TestRoom reads the test's clock, which shows the
// engine uses the clock it's given; the production Room reads Date.now(). The
// frozen clock of production can't be reproduced locally (workerd doesn't
// freeze); the engine reads the clock once per event, so it doesn't matter.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { PING, PONG } from "@crewlatch/core";
import { beforeEach, describe, expect, it } from "vitest";
import type { Room } from "../../src/room.js";
import { SimAgent } from "../harness/sim-agent.js";
import { T0 } from "./clock.js";
import { workerd as R, stub } from "./target.js";

const MIN = 60_000;

beforeEach(() => R.clock.set(T0));

describe("TestRoom: the manual clock", () => {
  it("events carry the test clock's time, and the alarm is armed for the next deadline", async () => {
    R.clock.set(T0 + 123);
    const c = await R.createRoom();
    const a = new SimAgent(R, c.room_id, c.token);
    await a.connect();
    R.clock.set(T0 + 5_000);
    await a.ok("lease_acquire", { patterns: ["src/x.ts"], mode: "exclusive", minutes: 1 });
    // Events go out before their ack, so this one has arrived.
    expect(a.events.find((e) => e.type === "lease_acquired")?.at).toBe(T0 + 5_000);
    // The socket's hello deadline (opened at T0 + 123) comes first, then the lease's.
    const hello = T0 + 123 + 10_001;
    expect(await R.alarm(c.room_id)).toBe(hello);
    R.clock.set(hello);
    expect(await R.fireAlarm(c.room_id)).toBe(true);
    expect(await R.alarm(c.room_id)).toBe(T0 + 5_000 + MIN);
  });

  it("a host whose clock is 10 minutes behind can't revive an expired lease", async () => {
    const c = await R.createRoom();
    const j = await R.join(c.room_id, c.invite.code, "Bo");
    const a = new SimAgent(R, c.room_id, c.token);
    const b = new SimAgent(R, c.room_id, String(j.body.token));
    await a.connect();
    await b.connect();
    const got = (await a.ok("lease_acquire", {
      patterns: ["src/x.ts"],
      mode: "exclusive",
      minutes: 5,
    })) as { lease_ids: string[] };
    R.clock.advance(6 * MIN);
    await b.ok("lease_acquire", { patterns: ["src/x.ts"], mode: "exclusive", minutes: 30 });
    const { live: before } = await R.state(c.room_id);
    await R.restart(c.room_id);
    await a.until(() => a.closed !== null);
    R.clock.advance(-10 * MIN);
    await a.connect();
    expect(await a.cmd("lease_renew", { lease_ids: got.lease_ids })).toMatchObject({ kind: "err" });
    await a.ok("agent_status", { status: "busy" });
    for (const e of a.events.filter((x) => x.seq > before.seq)) {
      expect(e.at).toBeGreaterThanOrEqual(before.clock);
    }
    const stats = await runInDurableObject(stub(c.room_id), (inst: Room) => inst.stats());
    expect(stats.clock_step_back).toBeGreaterThan(0);
  });
});

describe("the production Room: the real clock", () => {
  it("times events with Date.now(), arms the alarm in the future, and answers pings itself", async () => {
    const id = `r_prod${Math.floor(Math.random() * 1e9)}`;
    const room = env.ROOM_PROD.getByName(id);
    const before = Date.now();
    const created = await room.create({ room_id: id, admin_name: "Ada" });
    expect(created.status).toBe(201);
    const res = await room.fetch("http://x/ws", { headers: { Upgrade: "websocket" } });
    const ws = res.webSocket;
    if (ws === null) throw new Error("no socket");
    ws.accept();
    const frames: string[] = [];
    ws.addEventListener("message", (e: MessageEvent) => {
      frames.push(String(e.data));
    });
    ws.send(JSON.stringify({ v: 1, kind: "hello", token: created.body.token }));
    for (let i = 0; i < 100 && frames.length === 0; i++)
      await new Promise((r) => setTimeout(r, 20));
    const after = Date.now();
    const { clock, alarm } = await runInDurableObject(room, async (inst: Room, s) => ({
      clock: inst.roomState.clock,
      alarm: await s.storage.getAlarm(),
    }));
    expect(clock).toBeGreaterThanOrEqual(before);
    expect(clock).toBeLessThanOrEqual(after);
    expect(alarm).toBeGreaterThan(after);
    ws.send(PING);
    for (let i = 0; i < 100 && !frames.includes(PONG); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(frames).toContain(PONG);
    const pinged = await runInDurableObject(room, (_i, s) =>
      s.getWebSockets().map((w) => s.getWebSocketAutoResponseTimestamp(w)?.getTime() ?? null),
    );
    expect(pinged[0]).toBeGreaterThanOrEqual(before);
    ws.close(1000, "done");
  });
});
