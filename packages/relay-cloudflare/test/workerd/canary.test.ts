// SPDX-License-Identifier: Apache-2.0
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { clock, T0 } from "./clock.js";

const open = async (res: Response) => {
  const ws = res.webSocket;
  if (ws === null) throw new Error(`no webSocket, status ${res.status}`);
  ws.accept();
  return ws;
};
const next = (ws: WebSocket) =>
  new Promise<string>((resolve) =>
    ws.addEventListener("message", (e) => resolve(String(e.data)), { once: true }),
  );

describe("toolchain canary", () => {
  it("exports.default.fetch upgrades to a WebSocket, and TestRoom reads the shared clock", async () => {
    clock.set(T0 + 123);
    const ws = await open(
      await exports.default.fetch("http://relay/ws", { headers: { Upgrade: "websocket" } }),
    );
    const got = next(ws);
    ws.send("hi");
    expect(JSON.parse(await got)).toEqual({ echo: "hi", now: T0 + 123 });
    ws.close(1000, "done");
  });
  it("the production class reads the real clock", async () => {
    const before = Date.now();
    const res = await env.ROOM_PROD.getByName("p").fetch("http://x/now");
    const { now } = (await res.json()) as { now: number };
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
  });
  it("storage.sync works, a far-future alarm is kept, and runDurableObjectAlarm fires it", async () => {
    const stub = env.ROOM.getByName("alarm");
    const at = T0 + 3_600_000;
    const res = await stub.fetch(`http://x/alarm?at=${at}`);
    expect(await res.json()).toEqual({ alarm: at });
    expect(await runInDurableObject(stub, (_i, s) => s.storage.getAlarm())).toBe(at);
    clock.set(at + 5);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const rows = await runInDurableObject(stub, (_i, s) =>
      s.storage.sql.exec("SELECT x FROM t").toArray(),
    );
    expect(rows).toEqual([{ x: at + 5 }]);
  });
});
