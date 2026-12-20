// SPDX-License-Identifier: Apache-2.0
// The relay Worker (ADR 0010): three routes, each to one room's Durable Object.
//
//   POST /v1/rooms               create a room; needs Authorization: Bearer
//                                <ROOM_CREATE_SECRET>, and fails closed when
//                                the secret isn't set (decision Q2)
//   POST /v1/rooms/:room/join    redeem an invite for a member token
//   GET  /v1/rooms/:room/ws      the WebSocket (protocol v1, ADR 0005)
//
// Everything else is 404. Bodies are capped and must be one JSON object;
// room ids must match IdSchema. Error bodies are {code, message}, fixed text.
import { CreateRoomRequestSchema, IdSchema } from "@crewlatch/core";
import { bearer, secretMatches } from "./engine/auth.js";
import { newId } from "./engine/ids.js";

export { Room } from "./room.js";

/** HTTP bodies are small: a name, an invite code, room settings. */
const MAX_BODY = 16_384;

const json = (status: number, body: Record<string, unknown>): Response =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const error = (status: number, code: string, message: string): Response =>
  json(status, { code, message });
const NOT_FOUND = () => error(404, "not_found", "not found");

/** A room call that failed (the object reset, or a bug): fixed text, never the error's. */
const call = async (fn: () => Promise<{ status: number; body: Record<string, unknown> }>) => {
  try {
    const r = await fn();
    return json(r.status, r.body);
  } catch {
    return error(500, "internal", "the relay couldn't handle this request");
  }
};

const sha256 = async (text: string): Promise<string> => {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
};

/** The body as one JSON object, or a Response refusing it. */
const readObject = async (req: Request): Promise<Record<string, unknown> | Response> => {
  const declared = Number(req.headers.get("Content-Length") ?? "0");
  if (declared > MAX_BODY) return error(413, "too_large", "request body too large");
  if (req.body === null) return error(400, "bad_request", "a JSON object body is required");
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel();
      return error(413, "too_large", "request body too large");
    }
    parts.push(value);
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
    return error(400, "bad_request", "a JSON object body is required");
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    return error(400, "bad_request", "a JSON object body is required");
  }
  return v as Record<string, unknown>;
};

const ROOM_ROUTE = /^\/v1\/rooms\/([^/]+)\/(join|ws)$/;

export default {
  async fetch(req, env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/v1/rooms") {
      if (req.method !== "POST") return NOT_FOUND();
      const given = bearer(req.headers.get("Authorization"));
      if (!(await secretMatches(sha256, given, env.ROOM_CREATE_SECRET))) {
        return error(403, "forbidden", "creating a room needs the relay's create secret");
      }
      const body = await readObject(req);
      if (body instanceof Response) return body;
      // Strict: the Worker picks the room id, so a body can't carry one.
      const p = CreateRoomRequestSchema.safeParse(body);
      if (!p.success) return error(400, "bad_request", "invalid create request");
      const roomId = newId((n) => crypto.getRandomValues(new Uint8Array(n)), "r");
      return call(() => env.ROOM.getByName(roomId).create({ ...p.data, room_id: roomId }));
    }
    const m = ROOM_ROUTE.exec(url.pathname);
    if (m === null || !IdSchema.safeParse(m[1]).success) return NOT_FOUND();
    const stub = env.ROOM.getByName(m[1] as string);
    if (m[2] === "join") {
      if (req.method !== "POST") return NOT_FOUND();
      const body = await readObject(req);
      if (body instanceof Response) return body;
      return call(() => stub.join(body));
    }
    if (req.method !== "GET" || req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return error(426, "bad_request", "this route takes a WebSocket upgrade");
    }
    return stub.fetch(req);
  },
} satisfies ExportedHandler<Env>;
