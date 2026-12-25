// SPDX-License-Identifier: Apache-2.0
// The Node relay as a RelayTarget: a real server on 127.0.0.1 with real files
// and Node's own WebSocket client, on the suite's manual clock. Alarms only go
// off when a test fires them.
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { emptyState, type RoomEvent, type RoomState, replay } from "@crewlatch/core";
import { afterAll } from "vitest";
import {
  type ClientSocket,
  type Created,
  type HttpResult,
  post,
  type RelayTarget,
  T0,
} from "../../relay-cloudflare/test/harness/target.js";
import type { Room } from "../src/room.js";
import { type Relay, type RelayOptions, startRelay } from "../src/server.js";

export const SECRET = "test-create-secret-0123456789";

export const tempDir = (): string => mkdtempSync(join(tmpdir(), "crewlatch-relay-node-"));
export const removeDir = (dir: string): void =>
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

/** One HTTP request, with a WebSocket's headers if asked: Node's client doesn't show a refusal. */
export const ask = (
  url: string,
  method: string,
  headers: Record<string, string> = {},
  body?: string | Uint8Array,
): Promise<HttpResult & { headers: Record<string, unknown> }> =>
  new Promise((resolve, reject) => {
    const req = request(url, { method, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d: string) => {
        text += d;
      });
      res.on("end", () => {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        resolve({ status: res.statusCode ?? 0, body: parsed, headers: res.headers });
      });
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode ?? 0, body: {}, headers: res.headers });
    });
    req.on("error", reject);
    req.end(body);
  });

export const UPGRADE = {
  Connection: "Upgrade",
  Upgrade: "websocket",
  "Sec-WebSocket-Version": "13",
  "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
};

export const openSocket = async (
  base: string,
  roomId: string,
): Promise<ClientSocket | HttpResult> => {
  const path = `/v1/rooms/${roomId}/ws`;
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}${path}`);
  ws.binaryType = "arraybuffer";
  // Whatever arrives before the caller listens would be lost.
  const early: MessageEvent[] = [];
  const keep = (e: MessageEvent): void => void early.push(e);
  ws.addEventListener("message", keep);
  const ok = await new Promise<boolean>((resolve) => {
    ws.addEventListener("open", () => resolve(true));
    ws.addEventListener("error", () => resolve(false));
  });
  if (!ok) {
    const { status, body } = await ask(`${base}${path}`, "GET", UPGRADE);
    return { status, body };
  }
  return {
    send: (t) => ws.send(t),
    close: (code, reason) => ws.close(code, reason),
    onMessage: (cb) => {
      const text = (e: MessageEvent): void => cb(typeof e.data === "string" ? e.data : "<binary>");
      for (const e of early.splice(0)) text(e);
      ws.removeEventListener("message", keep);
      ws.addEventListener("message", text);
    },
    onClose: (cb) => ws.addEventListener("close", (e) => cb(e.code, e.reason)),
  };
};

/** The state that a restart would boot, read from the file with a connection of its own. */
const fromFile = (path: string): RoomState => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const parts = db.prepare("SELECT data FROM snapshot_parts ORDER BY n").all();
    const from =
      parts.length === 0
        ? emptyState()
        : (JSON.parse(parts.map((p) => String(p.data)).join("")) as RoomState);
    const events = db
      .prepare("SELECT seq, at, type, payload_json FROM events WHERE seq > ? ORDER BY seq")
      .all(from.seq)
      .map((r) => ({
        seq: Number(r.seq),
        at: Number(r.at),
        type: String(r.type),
        payload: JSON.parse(String(r.payload_json)),
      })) as RoomEvent[];
    return replay(events, from);
  } finally {
    db.close();
  }
};

export interface NodeTarget extends RelayTarget {
  relay(): Relay;
  dir: string;
}

/** Starts a relay for the test file it is called in, and stops it at the end. */
export const nodeTarget = async (opts: Partial<RelayOptions> = {}): Promise<NodeTarget> => {
  const dir = tempDir();
  const clock = {
    t: T0,
    now: (): number => clock.t,
    set: (ms: number): void => {
      clock.t = ms;
    },
    advance: (ms: number): void => {
      clock.t += ms;
    },
  };
  const relay = await startRelay({
    dataDir: dir,
    secret: SECRET,
    log: () => {},
    now: clock.now,
    schedule: () => () => {},
    // As TestRoom has them, so that tests reach snapshots and pruning.
    engine: { snapshotEvery: 20, retainEvents: 30, maxWelcomeEvents: 100 },
    ...opts,
  });
  afterAll(async () => {
    await relay.stop();
    removeDir(dir);
  });
  const file = (roomId: string): string => join(dir, "rooms", `${roomId}.db`);
  const room = (roomId: string): Room => {
    const r = relay.rooms.get(roomId);
    if (r === null) throw new Error("no such room");
    return r;
  };
  const target: NodeTarget = {
    relay: () => relay,
    dir,
    clock,
    secret: SECRET,
    closeReason: (sent) => sent, // `ws` echoes the client's close frame
    async request(method, path, o = {}) {
      const { status, body } = await ask(`${relay.url}${path}`, method, o.headers, o.body);
      return { status, body };
    },
    async createRoom(settings = {}) {
      const auth = { Authorization: `Bearer ${SECRET}` };
      const r = await post(target, "/v1/rooms", { admin_name: "Ada", settings }, auth);
      if (r.status !== 201) throw new Error(`create failed: ${JSON.stringify(r)}`);
      return r.body as unknown as Created;
    },
    join: (roomId, code, name) => post(target, `/v1/rooms/${roomId}/join`, { invite: code, name }),
    open: (roomId) => openSocket(relay.url, roomId),
    restart: async (roomId) => relay.rooms.restart(roomId, 0),
    fireAlarm: async (roomId) => {
      const r = room(roomId);
      await r.settled();
      return r.fire();
    },
    alarm: async (roomId) => {
      const r = room(roomId);
      await r.settled();
      return r.alarmAt;
    },
    async state(roomId) {
      const r = room(roomId);
      await r.settled();
      const live = JSON.parse(JSON.stringify(r.engine.state)) as RoomState;
      return { live, stored: JSON.parse(JSON.stringify(fromFile(file(roomId)))) as RoomState };
    },
    async tables(roomId) {
      try {
        const db = new DatabaseSync(file(roomId), { readOnly: true });
        const names = db.prepare("SELECT name FROM sqlite_master").all();
        db.close();
        return names.map((r) => String(r.name));
      } catch {
        return []; // no file at all
      }
    },
    clockStepBacks: async (roomId) => room(roomId).engine.stats().clock_step_back,
  };
  return target;
};
