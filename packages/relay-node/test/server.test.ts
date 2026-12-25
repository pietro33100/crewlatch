// SPDX-License-Identifier: Apache-2.0
// The Node relay's own network rules: who may ask, and connections that go bad.
import { connect, type Socket } from "node:net";
import { describe, expect, it, type TestContext } from "vitest";
import { WebSocket as WsClient } from "ws";
import { SimAgent } from "../../relay-cloudflare/test/harness/sim-agent.js";
import { internalError, refusedCreate } from "../../relay-cloudflare/test/harness/suite/http.js";
import type { ClientSocket, Created } from "../../relay-cloudflare/test/harness/target.js";
import { LIMITS_NODE, WsConn } from "../src/room.js";
import { type Relay, type RelayOptions, startRelay } from "../src/server.js";
import { ask, openSocket, removeDir, SECRET, tempDir, UPGRADE } from "./target.js";

/** A relay for one test. The test's own context, since they run side by side. */
const start = async (t: TestContext, o: Partial<RelayOptions> = {}): Promise<Relay> => {
  const dir = tempDir();
  const r = await startRelay({ dataDir: dir, secret: SECRET, log: () => {}, ...o });
  t.onTestFinished(async () => {
    await r.stop();
    removeDir(dir);
  });
  return r;
};
const AUTH = { Authorization: `Bearer ${SECRET}` };
const create = async (r: Relay): Promise<Created> => {
  const res = await ask(`${r.url}/v1/rooms`, "POST", AUTH, '{"admin_name":"Ada"}');
  if (res.status !== 201) throw new Error(`create failed: ${JSON.stringify(res)}`);
  return res.body as unknown as Created;
};
const agent = (r: Relay, c: Created, label: string | null = "machine-a"): SimAgent =>
  new SimAgent({ open: (id: string) => openSocket(r.url, id) } as never, c.room_id, c.token, {
    machineLabel: label,
  });
/** A client whose manners the test decides. */
const client = async (r: Relay, c: Created, o: object = {}): Promise<WsClient> => {
  const ws = new WsClient(`${r.url.replace("http", "ws")}/v1/rooms/${c.room_id}/ws`, o);
  ws.on("error", () => {});
  await new Promise((resolve) => ws.once("open", resolve));
  return ws;
};
const hello = async (ws: WsClient, c: Created): Promise<void> => {
  const welcome = new Promise((resolve) => ws.once("message", resolve));
  const agentPart = { agent: { machine_label: "machine-b" } };
  ws.send(JSON.stringify({ v: 1, kind: "hello", token: c.token, ...agentPart }));
  await welcome;
};
const closed = (ws: WsClient): Promise<number> =>
  new Promise((resolve) => ws.once("close", (code) => resolve(code)));

describe.concurrent("who may ask (spec §12)", () => {
  const notLocal = {
    status: 403,
    body: { code: "forbidden", message: "this relay only takes local requests" },
  };
  const both = async (r: Relay, c: Created, headers: Record<string, string>) => {
    const h = await ask(`${r.url}/v1/rooms`, "POST", { ...AUTH, ...headers }, '{"admin_name":"A"}');
    const w = await ask(`${r.url}/v1/rooms/${c.room_id}/ws`, "GET", { ...UPGRADE, ...headers });
    return [
      { status: h.status, body: h.body },
      { status: w.status, body: w.body },
    ];
  };

  it("on this machine: no web page, whatever name it goes by", async (ctx) => {
    const { expect } = ctx;
    const r = await start(ctx);
    const c = await create(r);
    for (const headers of [
      { Origin: "https://evil.example" },
      { Origin: "null" },
      { Origin: `http://127.0.0.1:${r.port}` },
      { Host: "evil.example" },
      { Host: `evil.example:${r.port}` },
      { Host: "127.0.0.1.evil.example" },
      { Host: "localhost.evil.example" },
    ]) {
      expect(await both(r, c, headers), JSON.stringify(headers)).toEqual([notLocal, notLocal]);
    }
    for (const host of ["localhost", `LOCALHOST:${r.port}`, "127.0.0.1", `[::1]:${r.port}`]) {
      const got = await both(r, c, { Host: host });
      expect(
        got.map((g) => g.status),
        host,
      ).toEqual([201, 101]);
    }
  });

  it("behind a proxy on this machine: also the names it was given", async (ctx) => {
    const { expect } = ctx;
    const r = await start(ctx, { names: ["Relay.Example.com"] });
    const c = await create(r);
    const ok = await both(r, c, { Host: "relay.example.com" });
    expect(ok.map((g) => g.status)).toEqual([201, 101]);
    const other = await both(r, c, { Host: "other.example.com" });
    expect(other).toEqual([notLocal, notLocal]);
  });

  it("listening for others: any name, since only the proxy in front knows it", async (ctx) => {
    const { expect } = ctx;
    const r = await start(ctx, { host: "0.0.0.0" });
    const local = { ...r, url: `http://127.0.0.1:${r.port}` };
    const c = await create(local);
    const got = await both(local, c, { Host: "relay.example.com" });
    expect(got.map((g) => g.status)).toEqual([201, 101]);
  });
});

describe.concurrent("requests", () => {
  it("without a create secret nobody makes a room", async (ctx) => {
    const { expect } = ctx;
    for (const secret of [undefined, ""]) {
      const r = await start(ctx, { secret });
      for (const token of [SECRET, "x", "undefined"]) {
        const headers = { Authorization: `Bearer ${token}` };
        const res = await ask(`${r.url}/v1/rooms`, "POST", headers, '{"admin_name":"Ada"}');
        expect({ status: res.status, body: res.body }).toEqual(refusedCreate);
      }
    }
  });

  it("answers a room that fails with a fixed text", async (ctx) => {
    const { expect } = ctx;
    const r = await start(ctx);
    const c = await create(r);
    r.rooms.get = () => {
      throw new Error("a path that must not be shown");
    };
    const j = await ask(`${r.url}/v1/rooms/${c.room_id}/join`, "POST", {}, "{}");
    const w = await ask(`${r.url}/v1/rooms/${c.room_id}/ws`, "GET", UPGRADE);
    for (const x of [j, w]) expect({ status: x.status, body: x.body }).toEqual(internalError);
  });

  it("an upgrade to something else is an ordinary request", async (ctx) => {
    const { expect } = ctx;
    const r = await start(ctx);
    const h2 = { ...AUTH, Connection: "Upgrade, HTTP2-Settings", Upgrade: "h2c" };
    const res = await ask(`${r.url}/v1/rooms`, "POST", h2, '{"admin_name":"Ada"}');
    expect(res.status).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("a handshake that is no WebSocket's leaves no socket behind", async (ctx) => {
    const { expect } = ctx;
    const r = await start(ctx);
    const c = await create(r);
    const keep = agent(r, c, null);
    await keep.connect();
    const text = await new Promise<string>((resolve) => {
      let got = "";
      const s = connect(r.port, "127.0.0.1", () =>
        s.write(
          `GET /v1/rooms/${c.room_id}/ws HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
        ),
      );
      s.on("data", (d) => {
        got += String(d);
      });
      s.on("close", () => resolve(got));
    });
    expect(text).toMatch(/^HTTP\/1\.1 400 /);
    expect(r.rooms.get(c.room_id)?.engine.stats().sockets).toBe(1);
    await keep.ok("room_pause", {});
  });

  it("a body that is too large is answered, though it never ends", async (ctx) => {
    const { expect } = ctx;
    const r = await start(ctx);
    const t = Date.now();
    const text = await new Promise<string>((resolve) => {
      let got = "";
      const s = connect(r.port, "127.0.0.1", () => {
        s.write(
          `POST /v1/rooms HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${SECRET}\r\nTransfer-Encoding: chunked\r\n\r\n`,
        );
        for (let i = 0; i < 20; i++) s.write(`400\r\n${"x".repeat(1024)}\r\n`);
      });
      s.on("error", () => {});
      s.on("data", (d) => {
        got += String(d);
      });
      s.on("close", () => resolve(got));
    });
    expect(text).toMatch(/^HTTP\/1\.1 413 /);
    expect(text).toContain("request body too large");
    expect(Date.now() - t).toBeLessThan(5_000); // and hung up on, not waited for
  });
});

describe.concurrent("frames", () => {
  it("that arrive in one piece are taken one after the other", async (ctx) => {
    const { expect } = ctx;
    const r = await start(ctx);
    const c = await create(r);
    const ws = await client(r, c);
    const got: Array<{ kind: string; id?: string }> = [];
    const all = new Promise<void>((resolve) =>
      ws.on("message", (d) => {
        const f = JSON.parse(String(d)) as { kind: string; id?: string };
        if (f.kind !== "evt") got.push(f);
        if (got.length === 4) resolve();
      }),
    );
    // One write to the socket: the commands are there before the hello has been answered.
    const { _socket: socket } = ws as unknown as { _socket: Socket };
    socket.cork();
    ws.send(
      JSON.stringify({ v: 1, kind: "hello", token: c.token, agent: { machine_label: "m-1" } }),
    );
    for (const [i, status] of ["busy", "idle", "busy"].entries()) {
      const cmd = { v: 1, kind: "cmd", id: `c${i}`, type: "agent_status", payload: { status } };
      ws.send(JSON.stringify(cmd));
    }
    socket.uncork();
    await all;
    expect(got.map((f) => [f.kind, f.id])).toEqual([
      ["welcome", undefined],
      ["ack", "c0"],
      ["ack", "c1"],
      ["ack", "c2"],
    ]);
  });
});

describe.concurrent("connections that go bad", () => {
  it("a silent socket is closed after 10 s, by the real timer", async (ctx) => {
    const { expect } = ctx;
    const r = await start(ctx);
    const c = await create(r);
    const t = Date.now(); // before the relay's own count begins
    const s = (await openSocket(r.url, c.room_id)) as ClientSocket;
    const got = await new Promise((resolve) =>
      s.onClose((code, reason) => resolve({ code, reason })),
    );
    expect(got).toEqual({ code: 4408, reason: "timeout" });
    expect(Date.now() - t).toBeGreaterThan(9_900);
    expect(Date.now() - t).toBeLessThan(20_000);
  });

  it("a client that stops answering pings is let go; one that answers stays", async (ctx) => {
    const { expect } = ctx;
    const r = await start(ctx, { pingMs: 100 });
    const c = await create(r);
    const stays = agent(r, c, null);
    await stays.connect();
    const deaf = await client(r, c, { autoPong: false });
    await hello(deaf, c);
    const t = Date.now();
    expect(await closed(deaf)).toBe(1006);
    // Two pings unanswered, then the third time it is hung up on.
    expect(Date.now() - t).toBeGreaterThan(150);
    await stays.until(() => stays.types().includes("agent_offline"));
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(stays.closed).toBeNull();
    await stays.ok("room_pause", {});
  });

  it("a client that stops reading is dropped, and misses nothing when it comes back", async (ctx) => {
    const { expect } = ctx;
    const r = await start(ctx, { maxQueued: 200_000 });
    const c = await create(r);
    const admin = agent(r, c, null);
    await admin.connect();
    const stuck = await client(r, c);
    await hello(stuck, c);
    stuck.pause();
    const notes = "n".repeat(1_000);
    for (let i = 0; i < 40 && !admin.types().includes("agent_offline"); i++) {
      // The same tasks with other texts: events without a room that grows.
      const tasks = Array.from({ length: 100 }, (_, k) => ({
        id: `t${k}`,
        title: `T${i}`,
        goal: notes,
        done_when: notes,
        notes,
      }));
      await admin.ok("task_import", { tasks });
    }
    expect(admin.types()).toContain("agent_offline");
    expect(r.rooms.get(c.room_id)?.engine.stats().sockets).toBe(1);
    admin.assertClean();
    stuck.terminate();
  });

  it("a frame too large for the engine to see closes the socket with 1009", async (ctx) => {
    const { expect } = ctx;
    const r = await start(ctx);
    const c = await create(r);
    const ws = await client(r, c);
    await hello(ws, c);
    ws.send("x".repeat(1_048_576 + 65_537));
    expect(await closed(ws)).toBe(1009);
    const again = agent(r, c, null);
    await again.connect();
  });
});

describe("a slow client", () => {
  const fake = () => {
    const ws = { readyState: 1, bufferedAmount: 0, pings: 0, gone: false };
    const full = {
      ...ws,
      ping() {
        this.pings += 1;
      },
      terminate() {
        this.gone = true;
      },
      send() {},
    };
    return { ws: full, conn: new WsConn("c1", full as never, LIMITS_NODE.queued) };
  };

  it("stays for as long as it goes on reading, though its pongs are late", () => {
    const { ws, conn } = fake();
    ws.bufferedAmount = 10_000_000;
    for (let i = 0; i < 10; i++) {
      conn.ping();
      ws.bufferedAmount -= 500_000;
    }
    expect(ws.gone).toBe(false);
    // From here on it reads nothing more.
    for (let i = 0; i < 4; i++) conn.ping();
    expect(ws.gone).toBe(true);
  });
});
