// SPDX-License-Identifier: Apache-2.0
// A15 on workerd: 16 KiB before hello, 1 MiB after, binary frames, and an
// outgoing snapshot over 1 MiB sent as parts.
import { beforeEach, describe, expect, it } from "vitest";
import { SimAgent } from "../harness/sim-agent.js";
import type { ClientSocket } from "../harness/target.js";
import { T0 } from "./clock.js";
import { workerd as R } from "./target.js";

beforeEach(() => R.clock.set(T0));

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
const raw = async (roomId: string) => {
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

describe("A15 frame limits", () => {
  it("before hello: 16,384 bytes reach the parser; 16,385 get too_large and close 1009", async () => {
    const c = await R.createRoom();
    const a = await raw(c.room_id);
    a.s.send(helloOfSize(16_384));
    await a.until(() => a.got.length === 1);
    expect(a.got[0]).toMatchObject({ kind: "err", code: "bad_request" });
    a.s.send(helloOfSize(16_385));
    await a.until(() => a.closed() !== null);
    expect(a.got[1]).toEqual({ v: 1, kind: "err", code: "too_large", message: "frame too large" });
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
    const a = await raw(c.room_id);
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
});
