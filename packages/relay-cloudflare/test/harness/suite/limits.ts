// SPDX-License-Identifier: Apache-2.0
// A15 on both relays: 16 KiB before hello, 1 MiB after, binary frames, and an
// outgoing snapshot over 1 MiB sent as parts.
import { beforeEach, describe, expect, it } from "vitest";
import { SimAgent } from "../sim-agent.js";
import { type ClientSocket, type RelayTarget, T0 } from "../target.js";

const cmdOfSize = (bytes: number, id: string): string => {
  const head = `{"v":1,"kind":"cmd","id":"${id}","type":"noop","payload":{"pad":"`;
  const tail = `"}}`;
  return head + "x".repeat(bytes - head.length - tail.length) + tail;
};
const helloOfSize = (bytes: number): string => {
  const head = `{"v":1,"kind":"hello","token":"`;
  const tail = `"}`;
  return head + "x".repeat(bytes - head.length - tail.length) + tail;
};

/** A raw socket that records frames and its close. */
const raw = async (R: RelayTarget, roomId: string) => {
  const s = (await R.open(roomId)) as ClientSocket;
  const got: Array<Record<string, unknown>> = [];
  let closed: { code: number; reason: string } | null = null;
  s.onMessage((t) => got.push(JSON.parse(t) as Record<string, unknown>));
  s.onClose((code, reason) => {
    closed = { code, reason };
  });
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
    if (!cond()) throw new Error("timed out");
  };
  return { s, got, closed: () => closed, until };
};

export const limits = (R: RelayTarget): void => {
  beforeEach(() => R.clock.set(T0));

  describe("A15 frame limits", () => {
    it("before hello: 16,384 bytes reach the parser; 16,385 get too_large and close 1009", async () => {
      const c = await R.createRoom();
      const a = await raw(R, c.room_id);
      a.s.send(helloOfSize(16_384));
      await a.until(() => a.got.length === 1);
      expect(a.got[0]).toMatchObject({ kind: "err", code: "bad_request" });
      a.s.send(helloOfSize(16_385));
      await a.until(() => a.closed() !== null);
      expect(a.got[1]).toEqual({
        v: 1,
        kind: "err",
        code: "too_large",
        message: "frame too large",
      });
      expect(a.closed()).toEqual({ code: 1009, reason: "too large" });
    });

    it("after hello: 1,048,576 bytes are accepted; 1,048,577 are refused and the socket stays open", async () => {
      const c = await R.createRoom();
      const a = new SimAgent(R, c.room_id, c.token, { machineLabel: null });
      await a.connect();
      const sock = a.socket as ClientSocket;
      const fits = new Promise<void>((resolve) => {
        sock.onMessage((t) => {
          if (t.includes('"id":"big"')) resolve();
        });
      });
      sock.send(cmdOfSize(1_048_576, "big"));
      await fits;
      sock.send(cmdOfSize(1_048_577, "over"));
      await a.until(() => a.notices.some((n) => n.kind === "err" && n.code === "too_large"));
      expect(a.closed).toBeNull();
      await a.ok("room_pause", {}, "over");
    });

    it("a binary frame closes the socket with 1003", async () => {
      const c = await R.createRoom();
      const a = await raw(R, c.room_id);
      (a.s as unknown as { send(b: ArrayBuffer): void }).send(new ArrayBuffer(8));
      await a.until(() => a.closed() !== null);
      expect(a.closed()).toEqual({ code: 1003, reason: "binary" });
    });
  });

  describe("outgoing frames over 1 MiB", () => {
    it("a 1.5 MB snapshot arrives as parts and equals the live state", async () => {
      const c = await R.createRoom();
      const admin = new SimAgent(R, c.room_id, c.token, { machineLabel: null });
      await admin.connect();
      const long = "y".repeat(1000);
      for (let b = 0; b < 5; b++) {
        const tasks = Array.from({ length: 100 }, (_, i) => ({
          id: `t${b * 100 + i}`,
          title: "T",
          goal: long,
          done_when: long,
          notes: long,
        }));
        await admin.ok("task_import", { tasks });
      }
      const late = new SimAgent(R, c.room_id, c.token, { machineLabel: null });
      const w = await late.connect();
      expect(w.mode).toBe("snapshot");
      const { live } = await R.state(c.room_id);
      expect(JSON.stringify(live).length).toBeGreaterThan(1_048_576);
      expect(w.snapshot).toEqual(live);
      late.assertClean();
    });

    it("a state over the 8 MB row limit is stored in parts: commands, restarts and resumes keep working", async () => {
      // Before parts, the first snapshot past a row's limit threw SQLITE_TOOBIG
      // inside every later commit, and the room never recovered (review).
      const c = await R.createRoom();
      const admin = new SimAgent(R, c.room_id, c.token, { machineLabel: null });
      await admin.connect();
      const text = (n: number, k: number) => `${k}`.padEnd(n, "é");
      const path = (k: number, j: number) => `src/${k}/${j}/${"p".repeat(480)}.ts`;
      for (let b = 0; b < 15; b++) {
        const tasks = Array.from({ length: 25 }, (_, i) => {
          const k = b * 25 + i;
          return {
            id: `t${k}`,
            title: text(200, k),
            goal: text(1000, k),
            done_when: text(1000, k),
            notes: text(1000, k),
            touches: Array.from({ length: 50 }, (_, j) => path(k, j)),
          };
        });
        R.clock.advance(100);
        await admin.ok("task_import", { tasks });
      }
      const { live } = await R.state(c.room_id);
      expect(JSON.stringify(live).length).toBeGreaterThan(9_000_000);
      R.clock.advance(100);
      await admin.ok("settings_update", { settings: { lease_ttl_min: 42 } });
      await R.restart(c.room_id);
      await admin.until(() => admin.closed !== null);
      const w = await admin.connect();
      expect(w.mode).toBe("events");
      R.clock.advance(100);
      await admin.ok("settings_update", { settings: { lease_ttl_min: 43 } });
      const after = await R.state(c.room_id);
      expect(after.stored).toEqual(after.live);
      expect(Object.keys(after.live.tasks).length).toBe(375);
      expect(after.live.settings.lease_ttl_min).toBe(43);
      admin.assertClean();
    }, 120_000);
  });
};
