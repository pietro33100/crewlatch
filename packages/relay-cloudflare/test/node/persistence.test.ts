// SPDX-License-Identifier: Apache-2.0
// Restarts lose no committed state (Phase 2 acceptance), retries survive
// restarts (invariant 6), and snapshot + tail equals the live state (invariant 5).
import { type RoomEvent, type RoomState, replay } from "@crewlatch/core";
import { describe, expect, it } from "vitest";
import { evts, HOUR, TestRelay, task } from "../support/relay.js";

const plain = (s: RoomState) => JSON.parse(JSON.stringify(s)) as RoomState;

const logEvents = (r: TestRelay): RoomEvent[] =>
  r.store.exec("SELECT seq, at, type, payload_json FROM events ORDER BY seq").map((row) => ({
    seq: Number(row.seq),
    at: Number(row.at),
    type: String(row.type),
    payload: JSON.parse(String(row.payload_json)),
  })) as RoomEvent[];

describe("restart", () => {
  it("a new engine on the same storage has the same state, seq and settings", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token);
    await r.ok(conn, "settings_update", { settings: { lease_ttl_min: 12 } });
    const before = plain(r.engine.state);
    r.restart({ keepSockets: true });
    expect(plain(r.engine.state)).toEqual(before);
    await r.ok(conn, "settings_update", { settings: { lease_ttl_min: 13 } });
    expect(r.engine.state.seq).toBe(before.seq + 1);
  });

  it("a retry after a restart gets the stored outcome and applies nothing again", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token);
    await r.ok(conn, "task_import", { tasks: [task("t1")], approve: true });
    const first = await r.cmd(conn, "claim_task", { id: "t1" }, "claim-1");
    const seq = r.engine.state.seq;
    r.restart({ keepSockets: true });
    conn.take();
    expect(await r.cmd(conn, "claim_task", { id: "t1" }, "claim-1")).toEqual(first);
    expect(evts(conn.take())).toEqual([]);
    expect(r.engine.state.seq).toBe(seq);
    // The same id with another payload is a conflict, and the original stays.
    expect(await r.cmd(conn, "claim_task", {}, "claim-1")).toMatchObject({
      code: "idempotency_conflict",
    });
    expect(await r.cmd(conn, "claim_task", { id: "t1" }, "claim-1")).toEqual(first);
  });

  it("a crash after the commit but before any send: the retry still gets the outcome", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token);
    await r.ok(conn, "task_import", { tasks: [task("t1")], approve: true });
    conn.take();
    r.host.failDurable = true;
    await expect(
      r.engine.onFrame(
        conn,
        JSON.stringify({ v: 1, kind: "cmd", id: "x1", type: "claim_task", payload: { id: "t1" } }),
      ),
    ).rejects.toThrow(/durable/);
    // Nothing reported a commit that might not be durable.
    expect(conn.take()).toEqual([]);
    const committed = r.engine.state.seq;
    r.restart({ keepSockets: true });
    expect(r.engine.state.seq).toBe(committed);
    const again = await r.cmd(conn, "claim_task", { id: "t1" }, "x1");
    expect(again).toMatchObject({ kind: "ack", result: { task_id: "t1" } });
    expect(r.engine.state.seq).toBe(committed);
    expect(logEvents(r).filter((e) => e.type === "task_claimed")).toHaveLength(1);
  });

  it("frames go out only after durable() resolves, and in seq order when handlers interleave", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const watcher = await r.connect(c.token, {});
    const { conn } = await r.connect(c.token, {});
    watcher.conn.take();
    let release: () => void = () => {};
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const orig = r.host.durable.bind(r.host);
    let first = true;
    r.host.durable = async () => {
      if (first) {
        first = false;
        await gate;
      }
      return orig();
    };
    const frame = (id: string, ttl: number) =>
      JSON.stringify({
        v: 1,
        kind: "cmd",
        id,
        type: "settings_update",
        payload: { settings: { lease_ttl_min: ttl } },
      });
    const a = r.engine.onFrame(conn, frame("a", 21));
    await new Promise((res) => setTimeout(res, 5));
    // a has committed but its write isn't known durable: nothing has gone out.
    expect(watcher.conn.take()).toEqual([]);
    expect(conn.take()).toEqual([]);
    const b = r.engine.onFrame(conn, frame("b", 22));
    await b;
    // durable() covers every write so far, so b's resolving covers a's too:
    // both go out, a's first.
    const seqs = evts(watcher.conn.take()).map((e) => e.seq as number);
    expect(seqs).toHaveLength(2);
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    expect(
      conn
        .take()
        .filter((f) => f.kind === "ack")
        .map((f) => f.id),
    ).toEqual(["a", "b"]);
    release();
    await a;
    expect(watcher.conn.take()).toEqual([]);
  });
});

describe("snapshot, tail and retention", () => {
  it("snapshots every N events; boot reads the snapshot plus a short tail", async () => {
    const r = new TestRelay({ snapshotEvery: 10 });
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token);
    for (let i = 0; i < 25; i++) {
      await r.ok(conn, "settings_update", { settings: { lease_ttl_min: 10 + i } });
    }
    const [snap] = r.store.exec("SELECT seq FROM snapshot");
    const json = r.store
      .exec("SELECT data FROM snapshot_parts ORDER BY n")
      .map((p) => String(p.data))
      .join("");
    expect(Number(snap?.seq)).toBeGreaterThanOrEqual(r.engine.state.seq - 10);
    const fromSnap = replay(
      logEvents(r).filter((e) => e.seq > Number(snap?.seq)),
      JSON.parse(json) as RoomState,
    );
    expect(plain(fromSnap)).toEqual(plain(r.engine.state));
    r.restart({ keepSockets: true });
    expect(plain(r.engine.state)).toEqual(plain(fromSnap));
  });

  it("prunes events below the snapshot beyond the retained count, and idem rows after 24 h", async () => {
    const r = new TestRelay({ snapshotEvery: 10, retainEvents: 15 });
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token);
    await r.ok(conn, "room_pause", {}, "old-id");
    for (let i = 0; i < 40; i++) {
      // 50 ms apart: within the 20/s rate limit.
      r.clock.advance(50);
      await r.ok(conn, "settings_update", { settings: { lease_ttl_min: 10 + (i % 5) } });
    }
    const [b] = r.store.exec("SELECT MIN(seq) AS lo, MAX(seq) AS hi FROM events");
    const [snap] = r.store.exec("SELECT seq FROM snapshot");
    expect(Number(b?.lo)).toBeGreaterThan(1);
    // Never below what boot needs: everything after the snapshot is kept.
    expect(Number(b?.lo)).toBeLessThanOrEqual(Number(snap?.seq) + 1);
    expect(Number(b?.hi) - Number(b?.lo) + 1).toBeGreaterThanOrEqual(15);
    expect(r.store.exec("SELECT key FROM idem WHERE key LIKE ?", "%|old-id")).toHaveLength(1);
    r.clock.advance(24 * HOUR);
    for (let i = 0; i < 10; i++) {
      await r.ok(conn, "settings_update", { settings: { lease_ttl_min: 30 + i } });
    }
    expect(r.store.exec("SELECT key FROM idem WHERE key LIKE ?", "%|old-id")).toEqual([]);
  });

  it("counts rows written, for the cost note", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token);
    const before = r.engine.stats().rows_written;
    await r.ok(conn, "settings_update", { settings: { lease_ttl_min: 40 } });
    // One event and one idem row.
    expect(r.engine.stats().rows_written - before).toBe(2);
  });
});
