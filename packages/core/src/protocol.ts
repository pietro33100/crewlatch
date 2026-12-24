// SPDX-License-Identifier: Apache-2.0
// Protocol v1 (ADR 0005, A15): WebSocket text frames holding one JSON object.
// Client → relay: hello, cmd. Relay → client: welcome, ack, err, evt, and part
// for a frame too big to send whole. Every frame is validated with these
// schemas on both ends; error messages are fixed text, never frame content.
import { z } from "zod";
import { canonicalJson } from "./canon.js";
import { ERROR_CODES, type ErrorCode } from "./errors.js";
import {
  BranchSchema,
  CommitSchema,
  IdSchema,
  NameSchema,
  type RoomSettings,
  TaskIdSchema,
} from "./schemas.js";

export const PROTOCOL_VERSION = 1;

/**
 * Inbound frame caps in UTF-8 bytes (A15): 16 KiB until a hello succeeds, so an
 * unauthenticated socket can't make the relay parse megabytes, then 1 MiB.
 * Outbound frames above `part` are split into part frames.
 */
export const FRAME_LIMITS = { preHello: 16_384, authed: 1_048_576, part: 1_048_576 } as const;

/** WebSocket close codes the relay uses. 1xxx are standard; 4xxx are Crewlatch's. */
export const CLOSE = {
  normal: 1000,
  /** Unknown protocol version (ADR 0005). */
  protocol: 1002,
  /** A binary frame. */
  unsupported: 1003,
  /** A frame over the pre-hello cap (A15). */
  tooLarge: 1009,
  unauthorized: 4401,
  /** The member was revoked. */
  revoked: 4403,
  /** No hello in time, or no sign of life for too long. */
  timeout: 4408,
  /** The same agent connected again on another socket. */
  replaced: 4409,
  /** The room can't take another agent (agent_connect refused; too many sockets is HTTP 429). */
  full: 4429,
} as const;

/** The exact auto-response pair: the relay answers it without waking (R6). */
export const PING = '{"v":1,"kind":"ping"}';
export const PONG = '{"v":1,"kind":"pong"}';

// ------------------------------------------------------------------ sizes

/** UTF-8 byte length, as TextEncoder would encode it (a lone surrogate becomes U+FFFD). */
export const utf8Length = (s: string): number => {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i += 1;
      } else n += 3;
    } else n += 3;
  }
  return n;
};

/** Whether a text frame is at most `max` UTF-8 bytes, without encoding it when the answer is clear. */
export const fitsFrame = (s: string, max: number): boolean => {
  if (s.length > max) return false;
  if (s.length * 3 <= max) return true;
  return utf8Length(s) <= max;
};

// --------------------------------------------------------- client frames

const VersionLabelSchema = z.string().regex(/^[0-9A-Za-z.+-]{1,32}$/);

export const HelloFrameSchema = z.strictObject({
  v: z.literal(PROTOCOL_VERSION),
  kind: z.literal("hello"),
  token: z.string().min(1).max(200),
  agent_id: IdSchema.optional(),
  /** Present for an agent; absent for a member-only connection (the CLI). */
  agent: z
    .strictObject({
      machine_label: NameSchema,
      cc_version: VersionLabelSchema.optional(),
      branch: BranchSchema.optional(),
    })
    .optional(),
  last_seq: z.number().int().min(0).optional(),
});
export type HelloFrame = z.output<typeof HelloFrameSchema>;

export const CmdFrameSchema = z.strictObject({
  v: z.literal(PROTOCOL_VERSION),
  kind: z.literal("cmd"),
  id: z.string().min(1).max(128),
  type: z.string().min(1).max(64),
  payload: z.unknown().refine((p) => p !== undefined),
  /**
   * The agent a member's own connection acts for (A19). Core checks that it is
   * that member's. An agent's connection always speaks for itself.
   */
  as: IdSchema.optional(),
});
export type CmdFrame = z.output<typeof CmdFrameSchema>;

export type ClientFrame = HelloFrame | CmdFrame;

export type FrameParse<F> =
  { ok: true; frame: F } | { ok: false; code: ErrorCode; message: string; close?: number };

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Parses a client frame. The caller has already checked its size. */
export const parseClientFrame = (text: string): FrameParse<ClientFrame> => {
  const v = parseJson(text);
  if (!isObject(v))
    return { ok: false, code: "bad_request", message: "a frame is one JSON object" };
  if (v.v !== PROTOCOL_VERSION) {
    return {
      ok: false,
      code: "bad_request",
      message: "unsupported protocol version",
      close: CLOSE.protocol,
    };
  }
  const kind = v.kind === "hello" ? "hello" : v.kind === "cmd" ? "cmd" : null;
  if (kind === null) return { ok: false, code: "bad_request", message: "unknown frame kind" };
  const r = (kind === "hello" ? HelloFrameSchema : CmdFrameSchema).safeParse(v);
  return r.success
    ? { ok: true, frame: r.data }
    : { ok: false, code: "bad_request", message: `invalid ${kind} frame` };
};

// --------------------------------------------------------- server frames

const EvtBody = {
  seq: z.number().int().min(1),
  at: z.number().int(),
  type: z.string().min(1).max(64),
  payload: z.unknown(),
};

export const ServerFrameSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    v: z.literal(PROTOCOL_VERSION),
    kind: z.literal("welcome"),
    agent: z.strictObject({ id: IdSchema, name: z.string() }).nullable(),
    member: z.strictObject({ id: IdSchema, role: z.enum(["admin", "member"]) }),
    room: z.strictObject({ id: IdSchema, settings_hash: z.string() }),
    mode: z.enum(["events", "snapshot"]),
    seq: z.number().int().min(0),
    events: z.array(z.strictObject(EvtBody)).optional(),
    snapshot: z.record(z.string(), z.unknown()).optional(),
  }),
  z.strictObject({
    v: z.literal(PROTOCOL_VERSION),
    kind: z.literal("ack"),
    id: z.string(),
    result: z.unknown(),
  }),
  z.strictObject({
    v: z.literal(PROTOCOL_VERSION),
    kind: z.literal("err"),
    id: z.string().optional(),
    code: z.enum(ERROR_CODES),
    message: z.string(),
  }),
  z.strictObject({ v: z.literal(PROTOCOL_VERSION), kind: z.literal("evt"), ...EvtBody }),
  z.strictObject({
    v: z.literal(PROTOCOL_VERSION),
    kind: z.literal("part"),
    /** Which oversized frame this part belongs to; parts of one frame are sent back to back. */
    id: z.number().int().min(0),
    n: z.number().int().min(1),
    of: z.number().int().min(2),
    data: z.string(),
  }),
]);
export type ServerFrame = z.output<typeof ServerFrameSchema>;
export type PartFrame = Extract<ServerFrame, { kind: "part" }>;

export const parseServerFrame = (text: string): FrameParse<ServerFrame> => {
  const r = ServerFrameSchema.safeParse(parseJson(text));
  return r.success
    ? { ok: true, frame: r.data }
    : { ok: false, code: "bad_request", message: "invalid server frame" };
};

export const encodeFrame = (frame: Record<string, unknown>): string => JSON.stringify(frame);

// -------------------------------------------------------------- chunking

/** A part frame's own JSON, around the data: kept generous so a part always fits. */
const PART_OVERHEAD = 128;
/** JSON escaping makes one UTF-16 code unit at most 6 bytes (`\u0001`, a lone surrogate). */
const MAX_BYTES_PER_UNIT = 6;

/**
 * Splits an encoded frame into part frames of at most `max` UTF-8 bytes each,
 * or returns it alone when it fits. Reassembly concatenates the data in order.
 */
export const chunkFrame = (json: string, max: number, id: number): string[] => {
  if (fitsFrame(json, max)) return [json];
  const per = Math.floor((max - PART_OVERHEAD) / MAX_BYTES_PER_UNIT);
  if (per < 1) throw new Error("frame limit too small to carry a part");
  const of = Math.ceil(json.length / per);
  const out: string[] = [];
  for (let n = 1; n <= of; n++) {
    const data = json.slice((n - 1) * per, n * per);
    out.push(encodeFrame({ v: PROTOCOL_VERSION, kind: "part", id, n, of, data }));
  }
  return out;
};

/** Reassembles part frames. They must arrive in order, one frame at a time. */
export class PartAssembler {
  private id: number | null = null;
  private got = 0;
  private buf: string[] = [];

  /** Returns the whole frame's JSON after its last part, else null. Throws on a gap. */
  push(p: PartFrame): string | null {
    const expected = this.id === null ? 1 : this.got + 1;
    if ((this.id !== null && p.id !== this.id) || p.n !== expected) {
      this.reset();
      throw new Error("part frames out of order");
    }
    this.id = p.id;
    this.got = p.n;
    this.buf.push(p.data);
    if (p.n < p.of) return null;
    const whole = this.buf.join("");
    this.reset();
    return whole;
  }

  private reset(): void {
    this.id = null;
    this.got = 0;
    this.buf = [];
  }
}

// ------------------------------------------------------------- settings

/**
 * FNV-1a (64-bit) of the settings' canonical JSON, as 16 hex chars: lets a
 * client see that its cached settings or `.crewlatch.json` drifted. Not a
 * security hash.
 */
export const settingsHash = (settings: RoomSettings): string => {
  const s = canonicalJson(settings);
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < s.length; i++) {
    h ^= BigInt(s.charCodeAt(i));
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, "0");
};

// ------------------------------------------------------------ HTTP API

/** `POST /v1/rooms` (with the relay's create secret). */
export const CreateRoomRequestSchema = z.strictObject({
  admin_name: NameSchema,
  /** Room settings (RoomSettingsSchema); validated by the relay with its own message. */
  settings: z.record(z.string(), z.unknown()).optional(),
});
/** What the Worker passes the room's Durable Object: the request plus the room id it chose. */
export const CreateRoomSchema = CreateRoomRequestSchema.extend({ room_id: IdSchema });

/** `POST /v1/rooms/:room/join`. The code is typed by a human: case, spaces and dashes are ignored. */
export const JoinRequestSchema = z.strictObject({
  invite: z.string().min(1).max(64),
  name: NameSchema,
});

// ------------------------------------------------------- relay commands

/**
 * Commands the relay handles itself, outside room state, because they are about
 * secrets that everyone in the room would see there. It stores them hashed.
 * Invites are for admins (ADR 0004, DESIGN §9). `slot_token` is for the agent
 * whose task holds the merge slot; `push_check` uses the token up (A20).
 */
export const RelayCommandSchemas = {
  invite_create: z.strictObject({
    /** Minutes until it expires: up to 7 days (DESIGN §12 default 24 h). */
    ttl_min: z.number().int().min(1).max(10_080).default(1440),
    uses: z.number().int().min(1).max(100).default(10),
    role: z.enum(["admin", "member"]).default("member"),
  }),
  invite_revoke: z.strictObject({ invite_id: IdSchema }),
  invite_list: z.strictObject({}),
  slot_token: z.strictObject({ task_id: TaskIdSchema, sha: CommitSchema }),
  push_check: z.strictObject({
    token: z.string().min(1).max(200),
    branch: BranchSchema,
    sha: CommitSchema,
  }),
} as const;
export type RelayCommandType = keyof typeof RelayCommandSchemas;
