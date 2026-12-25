// SPDX-License-Identifier: Apache-2.0
// Relay limits: the A15 frame caps, binary frames, the per-connection rate
// limit, socket caps, and outgoing frames over 1 MiB sent as parts.
import { PartAssembler, parseServerFrame } from "@crewlatch/core";
import { describe, expect, it } from "vitest";
import { LIMITS_RELAY } from "../../src/engine/limits.js";
import type { FakeConn } from "../support/node-host.js";
import { TestRelay, task } from "../support/relay.js";

/** A cmd frame of exactly `bytes` UTF-8 bytes (ASCII padding), of an unknown type. */
const cmdOfSize = (bytes: number, id = "pad"): string => {
  const head = `{"v":1,"kind":"cmd","id":"${id}","type":"noop","payload":{"pad":"`;
  const tail = `"}}`;
  return head + "x".repeat(bytes - head.length - tail.length) + tail;
};
/** A hello-looking frame of exactly `bytes` bytes. */
const helloOfSize = (bytes: number): string => {
  const head = `{"v":1,"kind":"hello","token":"`;
  const tail = `"}`;
  return head + "x".repeat(bytes - head.length - tail.length) + tail;
};

const tooLarge = { v: 1, kind: "err", code: "too_large", message: "frame too large" };

describe("A15: 16 KiB before hello", () => {
  it("passes exactly 16,384 bytes to the parser, and refuses 16,385 with close 1009", async () => {
    const r = new TestRelay();
    await r.createRoom();
    const a = await r.open();
    const at = await r.send(a, helloOfSize(16_384));
    expect(at).toMatchObject([{ kind: "err", code: "bad_request" }]);
    expect(a.closed).toBeNull();
    const b = await r.open();
    expect(await r.send(b, helloOfSize(16_385))).toEqual([tooLarge]);
    expect(b.closed).toEqual({ code: 1009, reason: "too large" });
  });

  it("a failed hello leaves the 16 KiB cap in place", async () => {
    const r = new TestRelay();
    await r.createRoom();
    const a = await r.open();
    expect(await r.send(a, { v: 1, kind: "hello", token: "wrong" })).toMatchObject([
      { code: "unauthorized" },
    ]);
    expect(await r.send(a, cmdOfSize(16_385))).toEqual([tooLarge]);
    expect(a.closed).toEqual({ code: 1009, reason: "too large" });
  });
});

describe("A15: 1 MiB after hello", () => {
  it("accepts exactly 1,048,576 bytes, refuses 1,048,577 and keeps the socket open", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token, {});
    conn.take();
    const at = await r.send(conn, cmdOfSize(1_048_576, "big"));
    expect(at).toEqual([
      { v: 1, kind: "err", id: "big", code: "bad_request", message: "unknown command type" },
    ]);
    expect(await r.send(conn, cmdOfSize(1_048_577, "over"))).toEqual([tooLarge]);
    expect(conn.closed).toBeNull();
    // Nothing about the refused frame was stored: its id is still fresh.
    expect(r.store.exec("SELECT key FROM idem WHERE key LIKE ?", "%|over")).toEqual([]);
    await r.ok(conn, "room_pause", {}, "over");
  });

  it("refuses binary frames and closes 1003", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token, {});
    conn.take();
    await r.engine.onFrame(conn, new ArrayBuffer(4));
    expect(conn.take()).toEqual([
      { v: 1, kind: "err", code: "bad_request", message: "binary frames aren't supported" },
    ]);
    expect(conn.closed).toEqual({ code: 1003, reason: "binary" });
  });
});

describe("rate limit (20/s, burst 40)", () => {
  it("lets a burst of 40 through at one instant, refuses the 41st, and refills over time", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token, {});
    const codes: string[] = [];
    for (let i = 0; i < 41; i++) {
      const f = await r.cmd(conn, "noop", {});
      codes.push(f.kind === "err" ? String(f.code) : "ok");
    }
    expect(codes.filter((x) => x === "rate_limited")).toHaveLength(1);
    expect(codes.at(-1)).toBe("rate_limited");
    // 50 ms refills one token at 20/s.
    r.clock.advance(49);
    expect(await r.cmd(conn, "noop", {})).toMatchObject({ code: "rate_limited" });
    r.clock.advance(1);
    expect(await r.cmd(conn, "noop", {})).toMatchObject({ code: "bad_request" });
  });

  it("a clock that steps back never adds tokens", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { conn } = await r.connect(c.token, {});
    for (let i = 0; i < 40; i++) await r.cmd(conn, "noop", {});
    r.clock.t -= 60_000;
    expect(await r.cmd(conn, "noop", {})).toMatchObject({ code: "rate_limited" });
  });
});

describe("socket caps", () => {
  it("keeps at most 32 sockets that haven't said hello: a 33rd closes the oldest", async () => {
    // Refusing the 33rd instead would let 32 silent sockets lock a room (review).
    const r = new TestRelay();
    await r.createRoom();
    const silent = [];
    for (let i = 0; i < LIMITS_RELAY.unauthedSockets; i++) {
      expect(r.engine.admit()).toEqual({ ok: true });
      silent.push(await r.open());
    }
    expect(silent.every((s) => s.closed === null)).toBe(true);
    expect(r.engine.admit()).toEqual({ ok: true });
    await r.open();
    expect(silent.map((s) => s.closed?.code ?? null)).toEqual([
      4408,
      ...Array(LIMITS_RELAY.unauthedSockets - 1).fill(null),
    ]);
  });

  it("caps the room at 256 sockets", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const tokens = [c.token];
    for (const name of ["Bo", "Cy"]) tokens.push((await r.join(c.invite.code, name)).token);
    for (let i = 0; i < LIMITS_RELAY.sockets; i++) await r.connect(tokens[i % 3] as string, {});
    expect(r.engine.admit()).toEqual({ ok: false, status: 429, message: "too many connections" });
  });

  it("caps one member's share", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { token, member_id } = await r.join(c.invite.code);
    const hello = (more: object = {}): string =>
      JSON.stringify({ v: 1, kind: "hello", token, ...more });
    const agent = { machine_label: "bo" };
    const first = await r.open();
    await r.engine.onFrame(first, hello({ agent }));
    const id = Object.keys(r.engine.state.agents)[0];
    for (let i = 1; i < LIMITS_RELAY.socketsPerMember; i++) {
      const s = await r.open();
      await r.engine.onFrame(s, hello());
      expect(s.closed).toBeNull();
    }
    const over = await r.open();
    await r.engine.onFrame(over, hello({ agent }));
    expect(over.closed?.code).toBe(4429);
    expect(Object.keys(r.engine.state.agents)).toHaveLength(1);
    // An agent that comes back takes the place of its old connection.
    const again = await r.open();
    await r.engine.onFrame(again, hello({ agent, agent_id: id }));
    expect([again.closed, first.closed?.code]).toEqual([null, 4409]);
    // The admin gets in, and puts an end to it.
    expect(r.engine.admit()).toEqual({ ok: true });
    const { conn: admin } = await r.connect(c.token, {});
    await r.ok(admin, "member_revoke", { member_id });
    expect(r.engine.stats().sockets).toBeLessThanOrEqual(2);
  });

  it("keeps places for admins, however often one person joins with one invite", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const joined = [];
    for (const name of ["Bo", "Bo 2", "Bo 3"]) joined.push(await r.join(c.invite.code, name));
    let open = 0;
    for (const { token } of joined) {
      for (let i = 0; i < LIMITS_RELAY.socketsPerMember; i++) {
        if (!r.engine.admit().ok) break;
        const s = await r.open();
        await r.engine.onFrame(s, JSON.stringify({ v: 1, kind: "hello", token }));
        if (s.closed === null) open += 1;
        else expect(s.closed.code).toBe(4429);
      }
    }
    expect(open).toBe(
      LIMITS_RELAY.sockets - LIMITS_RELAY.unauthedSockets - LIMITS_RELAY.adminSockets,
    );
    // Every place that is kept can be used, and one is enough to end it.
    const admins = [];
    for (let i = 0; i < LIMITS_RELAY.adminSockets; i++) {
      expect(r.engine.admit()).toEqual({ ok: true });
      admins.push((await r.connect(c.token, {})).conn);
    }
    expect(admins.every((a) => a.closed === null)).toBe(true);
    for (const { member_id } of joined) {
      await r.ok(admins[0] as FakeConn, "member_revoke", { member_id });
    }
    expect(r.engine.stats().sockets).toBe(LIMITS_RELAY.adminSockets);
  });

  it("gives nobody a place for naming another member's agent", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const [bo, cy, dee] = [
      await r.join(c.invite.code, "Bo"),
      await r.join(c.invite.code, "Cy"),
      await r.join(c.invite.code, "Dee"),
    ];
    const agent = { machine_label: "x" };
    await r.connect(bo.token, { agent });
    const [agent_id] = Object.keys(r.engine.state.agents);
    for (let i = 1; i < LIMITS_RELAY.socketsPerMember; i++) await r.connect(bo.token, {});
    for (let i = 0; i < LIMITS_RELAY.socketsPerMember; i++) await r.connect(cy.token, {});
    const s = await r.open();
    const hello = { v: 1, kind: "hello", token: dee.token, agent, agent_id };
    await r.engine.onFrame(s, JSON.stringify(hello));
    expect(s.closed?.code).toBe(4429);
  });

  it("counts a connection that names an agent and doesn't take its place", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { token } = await r.join(c.invite.code);
    const say = async (more: object): Promise<FakeConn> => {
      const s = await r.open();
      await r.engine.onFrame(s, JSON.stringify({ v: 1, kind: "hello", token, ...more }));
      return s;
    };
    await say({ agent: { machine_label: "bo" } });
    const agent_id = Object.keys(r.engine.state.agents)[0];
    for (let i = 1; i < LIMITS_RELAY.socketsPerMember; i++) await say({});
    expect((await say({ agent_id })).closed?.code).toBe(4429);
  });
});

describe("outgoing frames over 1 MiB", () => {
  it("a big snapshot arrives as parts that reassemble to the live state", async () => {
    const r = new TestRelay();
    const c = await r.createRoom();
    const { conn: admin } = await r.connect(c.token, {});
    const long = "y".repeat(1000);
    for (let batch = 0; batch < 5; batch++) {
      const tasks = Array.from({ length: 100 }, (_, i) =>
        task(`t${batch * 100 + i}`, { goal: long, done_when: long, notes: long }),
      );
      await r.ok(admin, "task_import", { tasks });
    }
    const conn: FakeConn = await r.open();
    await r.engine.onFrame(conn, JSON.stringify({ v: 1, kind: "hello", token: c.token }));
    const raw = conn.sent;
    expect(raw.length).toBeGreaterThan(1);
    const asm = new PartAssembler();
    let whole: string | null = null;
    for (const text of raw) {
      expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(1_048_576);
      const p = parseServerFrame(text);
      if (!p.ok || p.frame.kind !== "part") throw new Error("expected only parts");
      whole = asm.push(p.frame) ?? whole;
    }
    const welcome = JSON.parse(whole ?? "null") as { kind: string; snapshot: unknown };
    expect(welcome.kind).toBe("welcome");
    expect(welcome.snapshot).toEqual(JSON.parse(JSON.stringify(r.engine.state)));
  });
});
