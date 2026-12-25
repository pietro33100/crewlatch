// SPDX-License-Identifier: Apache-2.0
// Time on workerd (ADR 0010). TestRoom reads the test's clock, which shows the
// engine uses the clock it's given; the production Room reads Date.now(). The
// frozen clock of production can't be reproduced locally (workerd doesn't
// freeze); the engine reads the clock once per event, so it doesn't matter.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { PING, PONG } from "@crewlatch/core";
import { describe, expect, it } from "vitest";
import type { Room } from "../../src/room.js";
import { time } from "../harness/suite/time.js";
import { workerd } from "./target.js";

time(workerd);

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
