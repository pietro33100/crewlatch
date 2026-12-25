// SPDX-License-Identifier: Apache-2.0
// The relay on Node (ADR 0015): the same routes and rooms as the Worker, on
// node:http, `ws` and a folder of SQLite files. There is no TLS here; a proxy
// in front does that (docs/self-host.md).
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { FRAME_LIMITS } from "@crewlatch/core";
import { type ServerOptions, WebSocketServer } from "ws";
import type { EngineOptions } from "../../relay-cloudflare/src/engine/engine.js";
import type { HttpReply } from "../../relay-cloudflare/src/engine/host.js";
import {
  type HttpRelay,
  type HttpRequest,
  httpError,
  NEEDS_UPGRADE,
  route,
} from "../../relay-cloudflare/src/engine/http.js";
import { LIMITS_NODE, random, sha256 } from "./room.js";
import { Rooms } from "./rooms.js";
import { type Schedule, wallClock } from "./timer.js";

export interface RelayOptions {
  /** Where the rooms are kept. Made if it doesn't exist. */
  dataDir: string;
  /** What creating a room needs. Unset or empty: nobody can. */
  secret: string | undefined;
  host?: string;
  /** 0 picks a free one. */
  port?: number;
  /** Names that a proxy on this machine passes on, besides localhost. */
  names?: readonly string[];
  log?: (line: string) => void;
  // For tests.
  now?: () => number;
  schedule?: Schedule;
  engine?: EngineOptions;
  pingMs?: number;
  maxQueued?: number;
  idleMs?: number;
  requestMs?: number;
}

export interface Relay {
  /** http://<host>:<port> */
  url: string;
  port: number;
  rooms: Rooms;
  /** Ends every connection and closes the files. The next start goes on from there. */
  stop(): Promise<void>;
}

const PING_MS = 20_000;
/** For a request's headers; its body gets half as long again. */
const REQUEST_MS = 10_000;
/** How long sockets get to say goodbye when the relay stops, or after a close. */
const CLOSE_MS = 2_000;
/**
 * The engine refuses frames over 1 MiB and keeps the socket (A15), so it has to
 * see them. This is where `ws` gives up on one, and closes with 1009.
 */
const MAX_PAYLOAD = FRAME_LIMITS.authed + 65_536;
const GOING_AWAY = { code: 1001, reason: "the relay is restarting" };

const NOT_LOCAL = httpError(403, "forbidden", "this relay only takes local requests");
const FAILED = httpError(500, "internal", "the relay couldn't handle this request");

/** Names for this machine that a Host header may have. */
const isLocalName = (host: string): boolean =>
  /^(localhost|127(\.\d{1,3}){3}|::1|\[::1\])$/i.test(host);
/** Whether an address, as the system writes it, is one that only this machine can reach. */
const isLoopback = (address: string): boolean => /^(::ffff:)?127\.|^::1$/i.test(address);

/** The Host header's name, without the port. */
const hostName = (header: string | undefined): string =>
  (header ?? "").replace(/:\d+$/, "").toLowerCase();

const textOf = (r: HttpReply): string => JSON.stringify(r.body);

const reply = (res: ServerResponse, r: HttpReply): void => {
  const text = textOf(r);
  res.writeHead(r.status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
    // A body that was too large is still on its way in; don't wait for it.
    ...(r.status === 413 ? { Connection: "close" } : {}),
  });
  res.end(text);
};

/** Answers an upgrade request that won't become a WebSocket. */
const refuse = (socket: Duplex, r: HttpReply): void => {
  const text = textOf(r);
  socket.once("finish", () => socket.destroy());
  socket.end(
    [
      `HTTP/1.1 ${r.status} Refused`,
      "Content-Type: application/json",
      `Content-Length: ${Buffer.byteLength(text)}`,
      "Cache-Control: no-store",
      "Connection: close",
      "",
      text,
    ].join("\r\n"),
  );
};

export const startRelay = async (o: RelayOptions): Promise<Relay> => {
  const host = o.host ?? "127.0.0.1";
  const now = o.now ?? Date.now;
  const log = o.log ?? ((line: string) => void process.stdout.write(`crewlatch-relay: ${line}\n`));
  const names = new Set((o.names ?? []).map((n) => n.toLowerCase()));
  const rooms = new Rooms({
    dataDir: o.dataDir,
    now,
    schedule: o.schedule ?? wallClock(now),
    engine: o.engine ?? {},
    log,
    maxQueued: o.maxQueued ?? LIMITS_NODE.queued,
    idleMs: o.idleMs ?? LIMITS_NODE.idleMs,
  });
  const requestMs = o.requestMs ?? REQUEST_MS;
  /** Only this machine can reach the relay. The system says so once it listens: `127.1` is one too. */
  let local = true;

  /**
   * Spec §12: a listener on this machine answers only this machine's programs.
   * A web page could reach it too, but its browser names the page's origin, or
   * the name it was tricked into resolving to 127.0.0.1.
   */
  const welcome = (req: IncomingMessage): boolean => {
    if (!local) return true;
    if (req.headers.origin !== undefined) return false;
    const name = hostName(req.headers.host);
    return isLocalName(name) || names.has(name);
  };

  const relay: HttpRelay = {
    secret: o.secret,
    random,
    sha256,
    create: (id, body) => rooms.create(id, body),
    join: async (id, body) => (await rooms.get(id)?.join(body)) ?? NO_ROOM,
  };
  const asked = (req: IncomingMessage, body: HttpRequest["body"]): HttpRequest => ({
    method: req.method ?? "",
    path: (req.url ?? "").split("?", 1)[0] ?? "",
    header: (name) => {
      const v = req.headers[name];
      return typeof v === "string" ? v : null;
    },
    body,
  });

  const http = createServer(
    {
      // `curl --http2` asks to upgrade as well, and gets an ordinary answer.
      shouldUpgradeCallback: (req) => req.headers.upgrade?.toLowerCase() === "websocket",
      headersTimeout: requestMs,
      requestTimeout: requestMs * 1.5,
      connectionsCheckingInterval: requestMs / 2,
    },
    async (req, res) => {
      try {
        if (!welcome(req)) return reply(res, NOT_LOCAL);
        // By default, leaving the loop early would cut the connection before the answer.
        const r = await route(asked(req, req.iterator({ destroyOnReturn: false })), relay);
        // Node takes an upgrade to the handler below. Only half of one gets here:
        // a proxy passed on `Upgrade` and not `Connection`.
        reply(res, "reply" in r ? r.reply : NEEDS_UPGRADE);
      } catch {
        // The client hung up halfway through its body.
        if (!res.headersSent) reply(res, FAILED);
      }
    },
  );

  // closeTimeout is in ws 8.23.4 and not yet in its types (8.18.2).
  const sockets: ServerOptions & { closeTimeout: number } = {
    noServer: true,
    clientTracking: false,
    perMessageDeflate: false,
    maxPayload: MAX_PAYLOAD,
    closeTimeout: CLOSE_MS,
  };
  const wss = new WebSocketServer(sockets);
  http.on("upgrade", async (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    let answered = false;
    try {
      if (!welcome(req)) return refuse(socket, NOT_LOCAL);
      const r = await route(asked(req, null), relay);
      if ("reply" in r) return refuse(socket, r.reply);
      const room = rooms.get(r.upgrade);
      if (room === null) return refuse(socket, NO_ROOM);
      const admission = await room.admit((attach) => {
        answered = true; // by `ws`, also when it finds the handshake wrong
        wss.handleUpgrade(req, socket, head, attach);
      });
      if (!admission.ok) {
        const code = admission.status === 404 ? "not_found" : "rate_limited";
        refuse(socket, httpError(admission.status, code, admission.message));
      }
    } catch {
      if (answered) socket.destroy();
      else refuse(socket, FAILED);
    }
  });

  const quit = async (): Promise<void> => {
    clearInterval(pings);
    const closed = new Promise<void>((resolve) => http.close(() => resolve()));
    await rooms.stop(GOING_AWAY);
    http.closeIdleConnections();
    // Upgraded sockets aren't the HTTP server's any more: `ws` ends them after CLOSE_MS.
    const hurry = setTimeout(() => http.closeAllConnections(), CLOSE_MS);
    await closed;
    clearTimeout(hurry);
  };

  const pings = setInterval(() => {
    for (const room of rooms.loaded()) room.pingAll();
  }, o.pingMs ?? PING_MS);
  try {
    await rooms.start();
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(o.port ?? 0, host, () => {
        http.off("error", reject);
        local = isLoopback((http.address() as AddressInfo).address);
        resolve();
      });
    });
  } catch (e) {
    clearInterval(pings);
    await rooms.stop(GOING_AWAY);
    throw e;
  }
  const { port } = http.address() as AddressInfo;
  let stopping: Promise<void> | undefined;
  return {
    url: `http://${host.includes(":") ? `[${host}]` : host}:${port}`,
    port,
    rooms,
    stop: () => {
      stopping ??= quit();
      return stopping;
    },
  };
};

const NO_ROOM = httpError(404, "not_found", "no such room");
