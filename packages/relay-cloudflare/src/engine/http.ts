// SPDX-License-Identifier: Apache-2.0
// The relay's HTTP rules (ADR 0010), the same on every host: three routes, the
// create secret, capped bodies, room ids, and fixed error texts.
//
//   POST /v1/rooms               create a room; needs Authorization: Bearer
//                                <the create secret>, and fails closed when
//                                the relay has none (decision Q2)
//   POST /v1/rooms/:room/join    redeem an invite for a member token
//   GET  /v1/rooms/:room/ws      the WebSocket (protocol v1, ADR 0005)
//
// Everything else is 404. The host reads the request and writes the reply.
import { CreateRoomRequestSchema, type ErrorCode, IdSchema } from "@crewlatch/core";
import { bearer, secretMatches } from "./auth.js";
import type { HttpReply } from "./host.js";
import { newId } from "./ids.js";

/** HTTP bodies are small: a name, an invite code, room settings. */
export const MAX_BODY = 16_384;

export interface HttpRequest {
  method: string;
  /** The URL's path, still percent-encoded, without the query. */
  path: string;
  /** The Authorization, Content-Length and Upgrade headers. */
  header(name: "authorization" | "content-length" | "upgrade"): string | null;
  /** The body in pieces, or null if there is none. Reading stops once it is too large. */
  body: AsyncIterable<Uint8Array> | null;
}

export interface HttpRelay {
  /** What creating a room needs. Unset or empty: nobody can. */
  secret: string | undefined;
  random(n: number): Uint8Array;
  sha256(text: string): Promise<string>;
  /** The room's engine, by id. */
  create(roomId: string, body: Record<string, unknown>): Promise<HttpReply>;
  join(roomId: string, body: Record<string, unknown>): Promise<HttpReply>;
}

/** Either a reply, or a WebSocket upgrade for the host to do. */
export type Routed = { reply: HttpReply } | { upgrade: string };

export const httpError = (status: number, code: ErrorCode, message: string): HttpReply => ({
  status,
  body: { code, message },
});
export const NOT_FOUND = httpError(404, "not_found", "not found");
export const NEEDS_UPGRADE = httpError(426, "bad_request", "this route takes a WebSocket upgrade");

const NEEDS_OBJECT = httpError(400, "bad_request", "a JSON object body is required");
const TOO_LARGE = httpError(413, "too_large", "request body too large");
const INTERNAL = httpError(500, "internal", "the relay couldn't handle this request");
const ROOM_ROUTE = /^\/v1\/rooms\/([^/]+)\/(join|ws)$/;

type Body = { ok: true; value: Record<string, unknown> } | { ok: false; reply: HttpReply };
const no = (reply: HttpReply): Body => ({ ok: false, reply });

const readObject = async (req: HttpRequest): Promise<Body> => {
  if (Number(req.header("content-length") ?? "0") > MAX_BODY) return no(TOO_LARGE);
  if (req.body === null) return no(NEEDS_OBJECT);
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const p of req.body) {
    size += p.byteLength;
    if (size > MAX_BODY) return no(TOO_LARGE);
    parts.push(p);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.byteLength;
  }
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return no(NEEDS_OBJECT);
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return no(NEEDS_OBJECT);
  return { ok: true, value: v as Record<string, unknown> };
};

/** A room call that failed (the room reset, or a bug): fixed text, never the error's. */
const call = async (fn: () => Promise<HttpReply>): Promise<Routed> => {
  try {
    const { status, body } = await fn();
    return { reply: { status, body } };
  } catch {
    return { reply: INTERNAL };
  }
};

export const route = async (req: HttpRequest, relay: HttpRelay): Promise<Routed> => {
  if (req.path === "/v1/rooms") {
    if (req.method !== "POST") return { reply: NOT_FOUND };
    const given = bearer(req.header("authorization"));
    if (!(await secretMatches(relay.sha256, given, relay.secret))) {
      return {
        reply: httpError(403, "forbidden", "creating a room needs the relay's create secret"),
      };
    }
    const body = await readObject(req);
    if (!body.ok) return { reply: body.reply };
    // Strict: the relay picks the room id, so a body can't carry one.
    const p = CreateRoomRequestSchema.safeParse(body.value);
    if (!p.success) return { reply: httpError(400, "bad_request", "invalid create request") };
    const roomId = newId(relay.random, "r");
    return call(() => relay.create(roomId, { ...p.data, room_id: roomId }));
  }
  const m = ROOM_ROUTE.exec(req.path);
  const roomId = m?.[1];
  if (m === null || roomId === undefined || !IdSchema.safeParse(roomId).success) {
    return { reply: NOT_FOUND };
  }
  if (m[2] === "join") {
    if (req.method !== "POST") return { reply: NOT_FOUND };
    const body = await readObject(req);
    if (!body.ok) return { reply: body.reply };
    return call(() => relay.join(roomId, body.value));
  }
  if (req.method !== "GET" || req.header("upgrade")?.toLowerCase() !== "websocket") {
    return { reply: NEEDS_UPGRADE };
  }
  return { upgrade: roomId };
};
