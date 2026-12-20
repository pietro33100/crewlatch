// SPDX-License-Identifier: Apache-2.0
// The relay on workerd as a RelayTarget: requests go through the real Worker
// (exports.default.fetch), rooms are TestRoom (the manual clock), and the
// plugin's helpers stand in for restarts, hibernation and alarms.

import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { emptyState, type RoomEvent, type RoomState, replay } from "@crewlatch/core";
import type { ClientSocket, Created, HttpResult, RelayTarget } from "../harness/target.js";
import { clock } from "./clock.js";
import type { TestRoom } from "./worker.js";

/** Set for the tests in vitest.workerd.config.ts (miniflare bindings). */
export const SECRET = "test-create-secret-0123456789";
const BASE = "http://relay.test";

const wrap = (ws: WebSocket): ClientSocket => {
  ws.accept();
  return {
    send: (t) => ws.send(t),
    close: (code, reason) => ws.close(code, reason),
    onMessage: (cb) =>
      ws.addEventListener("message", (e) => {
        cb(typeof e.data === "string" ? e.data : "<binary>");
      }),
    onClose: (cb) => ws.addEventListener("close", (e) => cb(e.code, e.reason)),
  };
};

export const post = async (
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<HttpResult> => {
  const res = await exports.default.fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

export const stub = (roomId: string) => env.ROOM.getByName(roomId);

/** The state rebuilt from the room's tables: what a restart would boot. */
const fromStorage = (s: DurableObjectStorage): RoomState => {
  const [snap] = s.sql.exec("SELECT seq FROM snapshot").toArray();
  const json = s.sql
    .exec("SELECT data FROM snapshot_parts ORDER BY n")
    .toArray()
    .map((p) => String(p.data))
    .join("");
  const from = snap === undefined ? emptyState() : (JSON.parse(json) as RoomState);
  const events = s.sql
    .exec("SELECT seq, at, type, payload_json FROM events WHERE seq > ? ORDER BY seq", from.seq)
    .toArray()
    .map((r) => ({
      seq: Number(r.seq),
      at: Number(r.at),
      type: String(r.type),
      payload: JSON.parse(String(r.payload_json)),
    })) as RoomEvent[];
  return replay(events, from);
};

export const workerd: RelayTarget = {
  clock,
  async createRoom(settings = {}) {
    const r = await post(
      "/v1/rooms",
      { admin_name: "Ada", settings },
      { Authorization: `Bearer ${SECRET}` },
    );
    if (r.status !== 201) throw new Error(`create failed: ${JSON.stringify(r)}`);
    return r.body as unknown as Created;
  },
  join(roomId, code, name) {
    return post(`/v1/rooms/${roomId}/join`, { invite: code, name });
  },
  async open(roomId) {
    const res = await exports.default.fetch(`${BASE}/v1/rooms/${roomId}/ws`, {
      headers: { Upgrade: "websocket" },
    });
    if (res.webSocket === null) {
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    }
    return wrap(res.webSocket);
  },
  // Only this room: ctx.abort() resets the object as a crash would (sockets
  // dropped with no close delivered, memory gone, storage kept). Other test
  // files' rooms, running in parallel, are untouched.
  restart: async (roomId) => {
    await runInDurableObject(stub(roomId), (_i, s) => s.abort("test restart")).catch(() => {});
  },
  hibernate: (roomId) => evictDurableObject(stub(roomId), { webSockets: "hibernate" }),
  fireAlarm: (roomId) => runDurableObjectAlarm(stub(roomId)),
  alarm: (roomId) => runInDurableObject(stub(roomId), (_i, s) => s.storage.getAlarm()),
  state: (roomId) =>
    runInDurableObject(stub(roomId), (inst: TestRoom, s) => ({
      live: JSON.parse(JSON.stringify(inst.roomState)) as RoomState,
      stored: JSON.parse(JSON.stringify(fromStorage(s.storage))) as RoomState,
    })),
};
