// SPDX-License-Identifier: Apache-2.0
// The relay Worker (ADR 0010): reads the request, lets engine/http.ts decide,
// and hands rooms to their Durable Objects.
import { type HttpRequest, route } from "./engine/http.js";

export { Room } from "./room.js";

const sha256 = async (text: string): Promise<string> => {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
};

export default {
  async fetch(req, env): Promise<Response> {
    const asked: HttpRequest = {
      method: req.method,
      path: new URL(req.url).pathname,
      header: (name) => req.headers.get(name),
      body: req.body,
    };
    const r = await route(asked, {
      secret: env.ROOM_CREATE_SECRET,
      random: (n) => crypto.getRandomValues(new Uint8Array(n)),
      sha256,
      create: (id, body) => env.ROOM.getByName(id).create(body),
      join: (id, body) => env.ROOM.getByName(id).join(body),
    });
    if ("upgrade" in r) return env.ROOM.getByName(r.upgrade).fetch(req);
    return Response.json(r.reply.body, {
      status: r.reply.status,
      headers: { "Cache-Control": "no-store" },
    });
  },
} satisfies ExportedHandler<Env>;
