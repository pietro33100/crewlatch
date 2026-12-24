// SPDX-License-Identifier: Apache-2.0
// Protocol v1 frames (ADR 0005, A15): schemas, size limits, chunking, close codes.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  CLOSE,
  CreateRoomSchema,
  canonicalJson,
  chunkFrame,
  encodeFrame,
  FRAME_LIMITS,
  fitsFrame,
  JoinRequestSchema,
  PartAssembler,
  PING,
  PONG,
  parseClientFrame,
  parseServerFrame,
  RelayCommandSchemas,
  RoomSettingsSchema,
  settingsHash,
  utf8Length,
} from "../src/index.js";
import { numRuns } from "./helpers.js";

const hello = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ v: 1, kind: "hello", token: "t".repeat(43), ...extra });

describe("client frames", () => {
  it("accepts a minimal hello, an agent hello and a cmd", () => {
    expect(parseClientFrame(hello())).toMatchObject({ ok: true, frame: { kind: "hello" } });
    const agent = parseClientFrame(
      hello({
        agent_id: "a_1",
        agent: { machine_label: "machine-1a2b", cc_version: "2.1.353", branch: "task/x" },
        last_seq: 0,
      }),
    );
    expect(agent).toMatchObject({ ok: true, frame: { agent: { machine_label: "machine-1a2b" } } });
    const cmd = parseClientFrame(
      JSON.stringify({ v: 1, kind: "cmd", id: "c1", type: "claim_task", payload: {} }),
    );
    expect(cmd).toEqual({
      ok: true,
      frame: { v: 1, kind: "cmd", id: "c1", type: "claim_task", payload: {} },
    });
    // A member's own connection may name the agent it acts for (A19).
    const as = { v: 1, kind: "cmd", id: "c1", type: "slot_renew", payload: {}, as: "a_1" };
    expect(parseClientFrame(JSON.stringify(as))).toEqual({ ok: true, frame: as });
  });

  it("refuses bad JSON, unknown kinds, extra keys and bad fields with bad_request", () => {
    const bad = [
      "{",
      "null",
      "[]",
      JSON.stringify({ v: 1, kind: "nope" }),
      hello({ extra: 1 }),
      hello({ token: "" }),
      hello({ last_seq: -1 }),
      hello({ last_seq: 1.5 }),
      hello({ agent: { machine_label: "/Users/ada" } }),
      hello({ agent_id: "constructor" }),
      JSON.stringify({ v: 1, kind: "cmd", id: "", type: "x", payload: {} }),
      JSON.stringify({ v: 1, kind: "cmd", id: "x".repeat(129), type: "x", payload: {} }),
      JSON.stringify({ v: 1, kind: "cmd", id: "c", type: "x" }),
      JSON.stringify({ v: 1, kind: "cmd", id: "c", type: "x", payload: {}, as: "" }),
      JSON.stringify({ v: 1, kind: "cmd", id: "c", type: "x", payload: {}, as: null }),
    ];
    for (const text of bad) {
      const r = parseClientFrame(text);
      expect(r.ok, text).toBe(false);
      if (!r.ok) {
        expect(r.code).toBe("bad_request");
        expect(r.close).toBeUndefined();
      }
    }
  });

  it("refuses an unknown protocol version and asks to close with 1002", () => {
    const r = parseClientFrame(JSON.stringify({ v: 2, kind: "hello", token: "t" }));
    expect(r).toEqual({
      ok: false,
      code: "bad_request",
      message: "unsupported protocol version",
      close: CLOSE.protocol,
    });
  });

  it("never echoes frame content in its error messages", async () => {
    // Every message is one of a fixed set. (Checking that the message doesn't
    // contain the input was flaky: an input like "cmd" is part of the fixed text.)
    const FIXED = [
      "a frame is one JSON object",
      "unsupported protocol version",
      "unknown frame kind",
      "invalid hello frame",
      "invalid cmd frame",
    ];
    const junkArb = fc.string({ minLength: 3, maxLength: 60 });
    await fc.assert(
      fc.property(junkArb, fc.constantFrom("cmd", "hello", "x"), (junk, kind) => {
        for (const text of [
          JSON.stringify({ v: 1, kind, id: junk, type: junk }),
          JSON.stringify({ v: 1, kind, token: junk, agent: { machine_label: junk } }),
          JSON.stringify({ v: 1, kind: junk }),
          JSON.stringify({ v: junk, kind }),
          junk,
        ]) {
          const r = parseClientFrame(text);
          if (!r.ok) expect(FIXED).toContain(r.message);
        }
      }),
      { numRuns: numRuns() },
    );
  });
});

describe("server frames", () => {
  it("parse back what the relay encodes", () => {
    const frames = [
      { v: 1, kind: "ack", id: "c1", result: { ok: 1 } },
      { v: 1, kind: "err", id: "c1", code: "conflict", message: "taken" },
      { v: 1, kind: "err", code: "unauthorized", message: "bad token" },
      { v: 1, kind: "evt", seq: 3, at: 10, type: "task_claimed", payload: { id: "t" } },
      {
        v: 1,
        kind: "welcome",
        agent: { id: "a_1", name: "amber-falcon" },
        member: { id: "m_1", role: "admin" },
        room: { id: "r_1", settings_hash: "0123456789abcdef" },
        mode: "events",
        seq: 3,
        events: [],
      },
      { v: 1, kind: "part", id: 1, n: 1, of: 2, data: "{" },
    ] as const;
    for (const f of frames) {
      expect(parseServerFrame(encodeFrame(f))).toEqual({ ok: true, frame: f });
    }
    expect(parseServerFrame(JSON.stringify({ v: 1, kind: "ack" })).ok).toBe(false);
  });
});

describe("sizes (A15)", () => {
  it("counts UTF-8 bytes exactly like TextEncoder, lone surrogates included", async () => {
    const enc = new TextEncoder();
    const units = fc.oneof(
      fc.string({ unit: "binary" }),
      fc.string({ unit: "grapheme" }),
      fc
        .array(fc.integer({ min: 0, max: 0xffff }), { maxLength: 40 })
        .map((cs) => String.fromCharCode(...cs)),
    );
    await fc.assert(
      fc.property(units, (s) => {
        expect(utf8Length(s)).toBe(enc.encode(s).length);
      }),
      { numRuns: numRuns() },
    );
  });

  it("has the limits A15 sets", () => {
    expect(FRAME_LIMITS).toEqual({ preHello: 16_384, authed: 1_048_576, part: 1_048_576 });
  });

  it("fitsFrame is exact at the boundary, in bytes not code units", () => {
    expect(fitsFrame("a".repeat(16_384), FRAME_LIMITS.preHello)).toBe(true);
    expect(fitsFrame("a".repeat(16_385), FRAME_LIMITS.preHello)).toBe(false);
    // 5,461 three-byte chars = 16,383 bytes; one more ASCII byte fits, two don't.
    const wide = "€".repeat(5_461);
    expect(fitsFrame(`${wide}a`, FRAME_LIMITS.preHello)).toBe(true);
    expect(fitsFrame(`${wide}aa`, FRAME_LIMITS.preHello)).toBe(false);
    expect(fitsFrame("a".repeat(1_048_576), FRAME_LIMITS.authed)).toBe(true);
    expect(fitsFrame("a".repeat(1_048_577), FRAME_LIMITS.authed)).toBe(false);
  });

  it("ping and pong are the exact auto-response strings, under 2,048 chars", () => {
    expect(JSON.parse(PING)).toEqual({ v: 1, kind: "ping" });
    expect(JSON.parse(PONG)).toEqual({ v: 1, kind: "pong" });
    expect(PING.length).toBeLessThanOrEqual(2048);
  });

  it("close codes are legal WebSocket codes", () => {
    for (const code of Object.values(CLOSE)) {
      expect([1000, 1002, 1003, 1009].includes(code) || (code >= 4000 && code <= 4999)).toBe(true);
    }
  });
});

describe("chunking", () => {
  it("leaves a frame that fits alone, and splits one that doesn't into frames that fit", async () => {
    const text = fc.oneof(
      fc.string({ unit: "binary", maxLength: 3000 }),
      fc.string({ unit: "grapheme", maxLength: 1000 }),
      fc.constantFrom('"\\'.repeat(400), "\u0001".repeat(700), "\ud83d".repeat(300)),
    );
    await fc.assert(
      fc.property(text, fc.integer({ min: 200, max: 4000 }), fc.nat(), (s, max, id) => {
        const json = JSON.stringify({ v: 1, kind: "welcome", blob: s });
        const out = chunkFrame(json, max, id);
        if (utf8Length(json) <= max) {
          expect(out).toEqual([json]);
          return;
        }
        expect(out.length).toBeGreaterThan(1);
        const asm = new PartAssembler();
        let whole: string | null = null;
        out.forEach((p, i) => {
          expect(utf8Length(p)).toBeLessThanOrEqual(max);
          const r = parseServerFrame(p);
          expect(r.ok).toBe(true);
          if (!r.ok || r.frame.kind !== "part") throw new Error("not a part");
          expect(r.frame).toMatchObject({ id, n: i + 1, of: out.length });
          const got = asm.push(r.frame);
          if (i < out.length - 1) expect(got).toBeNull();
          else whole = got;
        });
        expect(whole).toBe(json);
      }),
      { numRuns: numRuns() },
    );
  });

  it("the assembler refuses parts out of order or from another frame", () => {
    const parts = chunkFrame(JSON.stringify({ x: "y".repeat(1000) }), 300, 7).map((p) => {
      const r = parseServerFrame(p);
      if (!r.ok || r.frame.kind !== "part") throw new Error("not a part");
      return r.frame;
    });
    const asm = new PartAssembler();
    expect(() => asm.push(parts[1] as (typeof parts)[number])).toThrow(/out of order/);
    const b = new PartAssembler();
    b.push(parts[0] as (typeof parts)[number]);
    expect(() => b.push({ ...(parts[1] as (typeof parts)[number]), id: 8 })).toThrow(
      /out of order/,
    );
  });

  it("refuses a limit too small to carry a part", () => {
    expect(() => chunkFrame("x".repeat(500), 100, 1)).toThrow();
  });
});

describe("settingsHash", () => {
  const base = RoomSettingsSchema.parse({});
  it("is 16 hex chars, stable under key order, and changes with any setting", () => {
    const h = settingsHash(base);
    expect(h).toMatch(/^[0-9a-f]{16}$/);
    const reordered = JSON.parse(canonicalJson(base)) as typeof base;
    expect(settingsHash({ ...reordered })).toBe(h);
    expect(settingsHash({ ...base, lease_ttl_min: 31 })).not.toBe(h);
    expect(settingsHash({ ...base, shared_paths: ["a.md"] })).not.toBe(h);
  });
});

describe("relay commands", () => {
  it("slot_token and push_check want whole commit ids", () => {
    const { slot_token, push_check } = RelayCommandSchemas;
    const sha = "a".repeat(40);
    expect(slot_token.safeParse({ task_id: "t1", sha }).success).toBe(true);
    expect(slot_token.safeParse({ task_id: "t1", sha: "a".repeat(64) }).success).toBe(true);
    for (const bad of ["abc1234", "a".repeat(41), "A".repeat(40)]) {
      expect(slot_token.safeParse({ task_id: "t1", sha: bad }).success).toBe(false);
    }
    const push = { token: "x", branch: "hack/main", sha };
    expect(push_check.safeParse(push).success).toBe(true);
    expect(push_check.safeParse({ ...push, branch: "a..b" }).success).toBe(false);
    expect(push_check.safeParse({ ...push, force: true }).success).toBe(false);
  });

  it("invite_create has defaults and is strict", () => {
    expect(RelayCommandSchemas.invite_create.parse({})).toEqual({
      ttl_min: 1440,
      uses: 10,
      role: "member",
    });
    expect(RelayCommandSchemas.invite_create.safeParse({ ttl_min: 0 }).success).toBe(false);
    expect(RelayCommandSchemas.invite_create.safeParse({ ttl_min: 10_081 }).success).toBe(false);
    expect(RelayCommandSchemas.invite_create.safeParse({ uses: 101 }).success).toBe(false);
    expect(RelayCommandSchemas.invite_create.safeParse({ x: 1 }).success).toBe(false);
    expect(RelayCommandSchemas.invite_revoke.safeParse({ invite_id: "i_1" }).success).toBe(true);
    expect(RelayCommandSchemas.invite_list.safeParse({}).success).toBe(true);
  });
});

describe("HTTP bodies", () => {
  it("create needs a room id and an admin name; settings stay for the relay to check", () => {
    expect(CreateRoomSchema.safeParse({ room_id: "r_1", admin_name: "Ada" }).success).toBe(true);
    const withSettings = { room_id: "r_1", admin_name: "Ada", settings: { lease_ttl_min: 5 } };
    expect(CreateRoomSchema.safeParse(withSettings).success).toBe(true);
    for (const bad of [
      null,
      {},
      { room_id: "r_1" },
      { room_id: "../x", admin_name: "Ada" },
      { room_id: "r_1", admin_name: "/home/x" },
      { room_id: "r_1", admin_name: "Ada", extra: 1 },
      { room_id: "r_1", admin_name: "Ada", settings: [] },
    ]) {
      expect(CreateRoomSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("join needs an invite code of at most 64 characters and a name", () => {
    expect(JoinRequestSchema.safeParse({ invite: "abcd-efgh", name: "Bo" }).success).toBe(true);
    for (const bad of [
      { invite: "", name: "Bo" },
      { invite: "x".repeat(65), name: "Bo" },
      { invite: 5, name: "Bo" },
      { invite: "abc", name: "" },
      { invite: "abc", name: "Bo", role: "admin" },
    ]) {
      expect(JoinRequestSchema.safeParse(bad).success).toBe(false);
    }
  });
});
