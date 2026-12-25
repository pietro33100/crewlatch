// SPDX-License-Identifier: Apache-2.0
// What only the Node relay has to get right about its files (ADR 0015).
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SimAgent } from "../../relay-cloudflare/test/harness/sim-agent.js";
import { internalError } from "../../relay-cloudflare/test/harness/suite/http.js";
import type { Created } from "../../relay-cloudflare/test/harness/target.js";
import type { Room } from "../src/room.js";
import { FolderInUse } from "../src/rooms.js";
import { type Relay, type RelayOptions, startRelay } from "../src/server.js";
import { ask, openSocket, removeDir, SECRET, tempDir, UPGRADE } from "./target.js";

const MIN = 60_000;
const NO_ROOM = { status: 404, body: { code: "not_found", message: "no such room" } };
let dir: string;
let relays: Relay[];
let logs: string[];

beforeEach(() => {
  dir = tempDir();
  relays = [];
  logs = [];
});
afterEach(async () => {
  for (const r of relays) await r.stop();
  removeDir(dir);
});

const start = async (o: Partial<RelayOptions> = {}): Promise<Relay> => {
  const r = await startRelay({ dataDir: dir, secret: SECRET, log: (l) => logs.push(l), ...o });
  relays.push(r);
  return r;
};
const create = async (r: Relay, settings: Record<string, unknown> = {}): Promise<Created> => {
  const res = await ask(
    `${r.url}/v1/rooms`,
    "POST",
    { Authorization: `Bearer ${SECRET}` },
    JSON.stringify({ admin_name: "Ada", settings }),
  );
  if (res.status !== 201) throw new Error(`create failed: ${JSON.stringify(res)}`);
  return res.body as unknown as Created;
};
const join_ = async (r: Relay, room: string, invite: string) => {
  const { status, body } = await ask(
    `${r.url}/v1/rooms/${room}/join`,
    "POST",
    {},
    JSON.stringify({ invite, name: "Bo" }),
  );
  return { status, body };
};
const agent = (r: Relay, c: Created, label: string | null = "machine-a"): SimAgent =>
  new SimAgent({ open: (id: string) => openSocket(r.url, id) } as never, c.room_id, c.token, {
    machineLabel: label,
  });
const task = (id: string) => ({ id, title: "T", goal: "Do it", done_when: "true" });
const until = async (cond: () => boolean, ms = 5_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
const roomOf = (r: Relay, id: string): Room => {
  const room = r.rooms.get(id);
  if (room === null) throw new Error("no such room");
  return room;
};

describe("the data folder", () => {
  it("is one relay's at a time, and free again once that one stops", async () => {
    const first = await start();
    await expect(start()).rejects.toThrow(FolderInUse);
    const c = await create(first); // the first one goes on
    await first.stop();
    const second = await start();
    expect((await join_(second, c.room_id, c.invite.code)).status).toBe(200);
  });

  it("isn't touched any more once the relay is stopping: the next one may have it", async () => {
    const r = await start();
    const c = await create(r);
    const stopped = r.stop();
    expect(() => r.rooms.get(c.room_id)).toThrow("stopping");
    await expect(r.rooms.create("r_0123456789abcdef", { admin_name: "Ada" })).rejects.toThrow(
      "stopping",
    );
    await stopped;
    expect(() => r.rooms.get(c.room_id)).toThrow("stopping");
    expect(readdirSync(join(dir, "rooms"))).toEqual([`${c.room_id}.db`]);
  });

  it.skipIf(process.platform === "win32")("can be read by nobody else", async () => {
    const r = await start();
    const c = await create(r);
    const a = agent(r, c);
    await a.connect(); // so that the file is open, with its -wal and -shm
    const files = readdirSync(join(dir, "rooms"));
    expect(files.length).toBe(3);
    for (const f of files) expect(statSync(join(dir, "rooms", f)).mode & 0o777, f).toBe(0o600);
    expect(statSync(join(dir, "rooms")).mode & 0o777).toBe(0o700);
  });

  it("holds hashes, not the tokens and codes themselves", async () => {
    const r = await start();
    const c = await create(r);
    const all = JSON.stringify(
      ["tokens", "invites", "events", "idem", "meta"].map((t) =>
        roomOf(r, c.room_id).store.exec(`SELECT * FROM ${t}`),
      ),
    );
    expect(all).toContain(c.member_id);
    expect(all).not.toContain(c.token);
    expect(all).not.toContain(c.invite.code);
  });
});

describe("a commit", () => {
  it("is on the disk before anyone hears of it", async () => {
    const r = await start();
    const c = await create(r);
    const { db } = roomOf(r, c.room_id).store;
    const pragma = (name: string): unknown =>
      Object.values(db.prepare(`PRAGMA ${name}`).get() ?? {})[0];
    expect(pragma("journal_mode")).toBe("wal");
    expect(pragma("synchronous")).toBe(2); // FULL
    expect(pragma("fullfsync")).toBe(1);
  });
});

describe("stopping", () => {
  it("waits for what is under way: a join that has begun gets its answer", async () => {
    const r = await start();
    const c = await create(r);
    const joined = roomOf(r, c.room_id).join({ invite: c.invite.code, name: "Bo" });
    const stopped = r.stop();
    expect((await joined).status).toBe(200);
    await stopped;
  });
});

describe("room ids as file names", () => {
  it("takes only the ids it makes, so that two spellings can't be one file", async () => {
    const r = await start();
    const c = await create(r);
    const odd = [
      c.room_id.toUpperCase(),
      `R${c.room_id.slice(1)}`,
      `${c.room_id}x`,
      c.room_id.slice(0, -1),
      "relay",
      "CON",
    ];
    for (const id of odd) {
      expect(r.rooms.get(id), id).toBeNull();
      expect(await join_(r, id, c.invite.code), id).toEqual(NO_ROOM);
    }
    expect((await join_(r, c.room_id, c.invite.code)).status).toBe(200);
    expect(r.rooms.loaded().length).toBeLessThanOrEqual(1);
  });

  it("makes no file for a room that doesn't exist, or for one that is refused", async () => {
    const r = await start();
    expect(await join_(r, "r_0000000000000000", "ABC")).toEqual(NO_ROOM);
    const refused = await ask(
      `${r.url}/v1/rooms`,
      "POST",
      { Authorization: `Bearer ${SECRET}` },
      JSON.stringify({ admin_name: "Ada", settings: { lease_ttl_min: -1 } }),
    );
    expect(refused.status).toBe(400);
    expect(readdirSync(join(dir, "rooms"))).toEqual([]);
  });

  it("clears away a room that a crash left half made", async () => {
    const r = await start();
    const id = "r_0123456789abcdef";
    writeFileSync(join(dir, "rooms", `${id}.db`), "");
    writeFileSync(join(dir, "rooms", `${id}.db-wal`), "");
    expect(await join_(r, id, "ABC")).toEqual(NO_ROOM);
    expect(readdirSync(join(dir, "rooms"))).toEqual([]);
    expect(logs).toEqual([`room ${id}: removed; it was never finished`]);
  });

  it("says so when it can't make one", async () => {
    const r = await start();
    rmSync(join(dir, "rooms"), { recursive: true });
    for (let i = 0; i < 3; i++) await expect(create(r)).rejects.toThrow("500");
    expect(logs).toEqual(["a room couldn't be made"]);
  });
});

describe("files that aren't a room's", () => {
  it("are never deleted if there is anything in them", async () => {
    const r = await start();
    const id = "r_0123456789abcdef";
    const file = join(dir, "rooms", `${id}.db`);
    const other = new DatabaseSync(file);
    other.exec("CREATE TABLE mine (a TEXT); INSERT INTO mine VALUES ('keep me')");
    other.close();
    expect(await join_(r, id, "ABC")).toEqual(internalError);
    await r.stop();
    const again = await start(); // the start looks at every file too
    expect(logs.some((l) => l.includes(id) && l.includes("can't be opened"))).toBe(true);
    await again.stop();
    const look = new DatabaseSync(file, { readOnly: true });
    expect(look.prepare("SELECT a FROM mine").all()).toEqual([{ a: "keep me" }]);
    look.close();
  });

  it("nor is an emptied one whose newest entries are still beside it", async () => {
    const first = await start();
    const c = await create(first);
    await agent(first, c).connect(); // the room is open, so its -wal is there
    const file = join(dir, "rooms", `${c.room_id}.db`);
    const wal = readFileSync(`${file}-wal`);
    await first.stop();
    expect(wal.length).toBeGreaterThan(0);
    writeFileSync(file, ""); // a restore that was cut short, after a kill -9
    writeFileSync(`${file}-wal`, wal);
    const again = await start();
    expect(await join_(again, c.room_id, c.invite.code)).toEqual(internalError);
    await again.stop();
    expect(readFileSync(`${file}-wal`).equals(wal)).toBe(true);
    expect(logs.some((l) => l.includes(c.room_id) && l.includes("can't be opened"))).toBe(true);
  });

  it("don't get in the way", async () => {
    mkdirSync(join(dir, "rooms"), { mode: 0o755 });
    writeFileSync(join(dir, "rooms", "notes.txt"), "hello");
    writeFileSync(join(dir, "rooms", "R_0123456789ABCDEF.db.bak"), "hello");
    const r = await start();
    await create(r);
    expect(logs).toEqual([]);
    expect(existsSync(join(dir, "rooms", "notes.txt"))).toBe(true);
    // A folder that was there already is closed to others as well.
    if (process.platform !== "win32") {
      expect(statSync(join(dir, "rooms")).mode & 0o777).toBe(0o700);
    }
  });
});

describe("rooms that nobody is using", () => {
  it("stay open for a minute, so that knocking on one costs little", async () => {
    let t = Date.now();
    const timers = new Map<object, { at: number; fn: () => void }>();
    const r = await start({
      now: () => t,
      schedule: (at, fn) => {
        const key = {};
        timers.set(key, { at, fn });
        return () => void timers.delete(key);
      },
    });
    const c = await create(r);
    const room = roomOf(r, c.room_id);
    for (let i = 0; i < 5; i++) {
      t += 50_000;
      await join_(r, c.room_id, "nonsense");
      expect([...timers.values()].map((x) => x.at)).toEqual([t + MIN]);
    }
    expect(r.rooms.loaded()).toEqual([room]);
    t += MIN;
    for (const [key, x] of timers) {
      timers.delete(key);
      x.fn();
    }
    expect(r.rooms.loaded()).toEqual([]);

    await join_(r, c.room_id, "nonsense");
    expect(timers.size).toBe(1);
    await r.stop();
    expect(timers.size).toBe(0);
  });

  it("are closed, and open again as they were", async () => {
    const r = await start({ idleMs: 30 });
    const c = await create(r);
    await until(() => r.rooms.loaded().length === 0);
    const a = agent(r, c, null);
    await a.connect();
    expect(r.rooms.loaded().length).toBe(1);
    await a.ok("task_import", { tasks: [task("t1")], approve: true });
    a.close();
    // The hello deadline or the sweep is still armed; without them there is nothing to wait for.
    await until(() => a.closed !== null);
    const room = r.rooms.loaded()[0];
    if (room !== undefined) await room.fire();
    await until(() => r.rooms.loaded().length === 0);
    const b = agent(r, c, null);
    const w = await b.connect();
    expect((w.snapshot as { tasks: object }).tasks).toHaveProperty("t1");
  });
});

describe("timers", () => {
  it("are at most one per room, and none once the relay has stopped", async () => {
    const armed = new Set<object>();
    const r = await start({
      schedule: (at, fn) => {
        const timer = setTimeout(() => {
          armed.delete(timer);
          fn();
        }, at - Date.now());
        armed.add(timer);
        return () => {
          clearTimeout(timer);
          armed.delete(timer);
        };
      },
    });
    const c = await create(r);
    const a = agent(r, c);
    await a.connect();
    for (const minutes of [50, 40, 30, 20, 10]) {
      // Each ends sooner than the one before it, so the alarm moves every time.
      await a.ok("lease_acquire", { patterns: [`src/${minutes}.ts`], mode: "exclusive", minutes });
      expect(armed.size).toBeLessThanOrEqual(2); // the alarm, and the one that closes idle rooms
    }
    await r.stop();
    expect(armed.size).toBe(0);
  });
});

describe("what fell due while the relay was down", () => {
  it("is done at the start: a lease that ran out, and work whose grace period did", async () => {
    let t = Date.now();
    const now = () => t;
    const first = await start({ now });
    const c = await create(first, { abandon_grace_min: 10 });
    const admin = agent(first, c, null);
    await admin.connect();
    await admin.ok("task_import", { tasks: [task("t1")], approve: true });
    const a = agent(first, c);
    await a.connect();
    await a.ok("claim_task", { id: "t1" });
    a.close();
    await admin.until(() => admin.types().includes("agent_offline"));
    await first.stop();

    t += 9 * MIN; // still within the grace period
    const second = await start({ now });
    await until(() => second.rooms.loaded()[0]?.alarmAt === t + MIN);
    expect(roomOf(second, c.room_id).engine.state.tasks.t1?.status).toBe("claimed");
    await second.stop();

    t += 2 * MIN;
    const third = await start({ now, idleMs: 30 });
    // Nobody connects: the start alone does it.
    await until(() => third.rooms.loaded().length === 0);
    const { state } = roomOf(third, c.room_id).engine;
    expect(state.tasks.t1).toMatchObject({ status: "ready", claimant: null });
  });

  it("an agent that was connected then gets its grace period from the start on", async () => {
    let t = Date.now();
    const now = () => t;
    const first = await start({ now });
    const c = await create(first, { abandon_grace_min: 10 });
    const a = agent(first, c);
    await a.connect();
    await a.ok("task_import", { tasks: [task("t1")], approve: true });
    await a.ok("claim_task", { id: "t1" });
    await first.stop();
    await until(() => a.closed !== null);
    expect(a.closed).toEqual({ code: 1001, reason: "the relay is restarting" });

    t += 60 * MIN; // it couldn't have come back earlier
    const second = await start({ now });
    await until(() => second.rooms.loaded()[0]?.alarmAt === t + 10 * MIN);
    const { state } = roomOf(second, c.room_id).engine;
    expect(state.tasks.t1?.status).toBe("claimed");
    expect(state.agents[a.agentId as string]?.status).toBe("offline");
  });
});

describe("a disk that fails", () => {
  it("full: the command is refused, nothing changes, and it works again with room", async () => {
    const r = await start();
    const c = await create(r);
    const a = agent(r, c, null);
    await a.connect();
    const room = roomOf(r, c.room_id);
    const pages = Number(room.store.db.prepare("PRAGMA page_count").get()?.page_count);
    room.store.db.exec(`PRAGMA max_page_count = ${pages}`);
    const before = JSON.stringify(room.engine.state);
    const big = Array.from({ length: 50 }, (_, i) => ({
      ...task(`t${i}`),
      notes: "n".repeat(900),
    }));
    expect(await a.cmd("task_import", { tasks: big }, "import")).toMatchObject({
      kind: "err",
      code: "internal",
    });
    expect(JSON.stringify(room.engine.state)).toBe(before);
    expect(a.closed).toBeNull();
    room.store.db.exec("PRAGMA max_page_count = 1000000");
    await a.ok("task_import", { tasks: big }, "import");
    a.assertClean();
  });

  it.each([
    ["an I/O error", 10],
    ["a short read, an I/O error with more to it", 522],
    ["a damaged file", 11],
    ["a file that is no database any more", 26],
  ])(
    "broken (%s): nothing is acknowledged, and the room starts again from its file",
    async (_, errcode) => {
      const r = await start();
      const c = await create(r);
      const a = agent(r, c);
      await a.connect();
      await a.ok("agent_status", { status: "busy" });
      const room = roomOf(r, c.room_id);
      const { db } = room.store;
      const exec = db.exec.bind(db);
      db.exec = (sql: string) => {
        if (sql === "COMMIT") throw Object.assign(new Error("disk I/O error"), { errcode });
        exec(sql);
      };
      const reply = a.cmd("task_import", { tasks: [task("lost")] }).catch((e: Error) => e.message);
      expect(await reply).toMatch(/^socket closed/); // no ack, and no err that would settle it
      await until(() => !r.rooms.loaded().includes(room));
      const again = await a.connect();
      expect(again.mode).toBe("events");
      a.assertClean();
      const fresh = roomOf(r, c.room_id);
      expect(fresh).not.toBe(room);
      expect(fresh.engine.state.tasks).toEqual({});
      await a.ok("task_import", { tasks: [task("t1")] });
      expect(logs.filter((l) => l.includes("a write failed"))).toHaveLength(1);
    },
  );

  it("broken: the room comes back by itself, for the deadlines that are waiting", async () => {
    const r = await start();
    const c = await create(r);
    const a = agent(r, c);
    await a.connect();
    await a.ok("task_import", { tasks: [task("t1")], approve: true });
    await a.ok("claim_task", { id: "t1" });
    const room = roomOf(r, c.room_id);
    room.store.db.exec = () => {
      throw Object.assign(new Error("disk I/O error"), { errcode: 10 });
    };
    a.cmd("task_import", { tasks: [task("lost")] }).catch(() => {});
    await until(() => a.closed !== null);
    // Nobody connects again. The agent goes offline, and its task's grace period runs.
    const status = () =>
      r.rooms.loaded().find((x) => x !== room)?.engine.state.agents[a.agentId as string]?.status;
    await until(() => status() === "offline");
    expect(r.rooms.loaded()[0]?.alarmAt).toBeGreaterThan(Date.now() + 25 * MIN);
  });

  it("broken for good: it is tried again after a second, and then once a minute", async () => {
    let t = Date.now();
    const timers = new Map<object, { at: number; fn: () => void }>();
    const r = await start({
      now: () => t,
      schedule: (at, fn) => {
        const key = {};
        timers.set(key, { at, fn });
        return () => void timers.delete(key);
      },
    });
    /** Goes to the next timer and runs it. */
    const next = async (): Promise<number> => {
      const [key, first] = [...timers].sort((x, y) => x[1].at - y[1].at)[0] ?? [];
      if (key === undefined || first === undefined) throw new Error("no timer");
      const waited = Math.max(first.at - t, 0);
      timers.delete(key);
      t += waited;
      first.fn();
      for (const room of r.rooms.loaded()) await room.settled();
      return waited;
    };
    const c = await create(r);
    const a = agent(r, c);
    await a.connect();
    // From here on every write fails, also after the file has been opened again.
    const prototype = Object.getPrototypeOf(roomOf(r, c.room_id).store) as { tx: () => unknown };
    const { tx } = prototype;
    prototype.tx = function (this: { bad: boolean }) {
      this.bad = true;
      throw Object.assign(new Error("disk I/O error"), { errcode: 10 });
    };
    try {
      a.cmd("agent_status", { status: "busy" }).catch(() => {});
      await until(() => r.rooms.loaded().length === 0);
      const waits: number[] = [];
      for (let i = 0; i < 9; i++) waits.push(await next());
      const total = waits.reduce((x, y) => x + y, 0);
      expect(waits.filter((ms) => ms > 0)[0]).toBe(1_000);
      expect(total).toBeGreaterThan(3 * MIN);
      expect(logs.length).toBeLessThan(20);
    } finally {
      prototype.tx = tx;
    }
    // And when the disk is well again, so is the room.
    while (timers.size > 0) await next();
    expect(roomOf(r, c.room_id).engine.state.agents[a.agentId as string]?.status).toBe("offline");
  });

  it("a room that can't be opened is tried again every minute, and named once in it", async () => {
    let t = Date.now();
    const waits: number[] = [];
    const first = await start();
    const c = await create(first);
    await first.stop();
    const file = join(dir, "rooms", `${c.room_id}.db`);
    writeFileSync(file, "this isn't a database, not at all".repeat(200));
    const r = await start({
      now: () => t,
      schedule: (at) => {
        waits.push(at - t);
        return () => {};
      },
    });
    expect(waits).toEqual([MIN]);
    const line = `room ${c.room_id}: can't be opened`;
    expect(logs).toEqual([line]);
    for (let i = 0; i < 5; i++) expect((await join_(r, c.room_id, "x")).status).toBe(500);
    expect(logs).toEqual([line]);
    t += MIN;
    await join_(r, c.room_id, "x");
    expect(logs).toEqual([line, line]);
  });

  it("a room whose file is damaged doesn't stop the relay or the other rooms", async () => {
    const first = await start();
    const bad = await create(first);
    const good = await create(first);
    await first.stop();
    writeFileSync(
      join(dir, "rooms", `${bad.room_id}.db`),
      "this isn't a database, not at all".repeat(200),
    );
    const second = await start();
    expect(await join_(second, bad.room_id, bad.invite.code)).toEqual(internalError);
    const ws = await ask(`${second.url}/v1/rooms/${bad.room_id}/ws`, "GET", UPGRADE);
    expect({ status: ws.status, body: ws.body }).toEqual(internalError);
    expect((await join_(second, good.room_id, good.invite.code)).status).toBe(200);
    expect(logs.some((l) => l.includes(bad.room_id) && l.includes("can't be opened"))).toBe(true);
    expect(logs.join()).not.toContain(dir);
  });
});
