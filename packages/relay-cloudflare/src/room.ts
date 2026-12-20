// SPDX-License-Identifier: Apache-2.0
// The room's Durable Object: the WebSocket Hibernation API and SQLite storage
// as the engine's Host (ADR 0010). Everything else is in src/engine.
//
// - Time: now() is Date.now(), read by the engine once per event. Tests
//   override it (test/workerd/worker.ts); nothing else here reads a clock.
// - Sockets: accepted with acceptWebSocket, so the object can hibernate.
//   What the relay knows about a socket (its id, phase, member and agent)
//   lives in its attachment, which survives hibernation.
// - Pings: the runtime answers PING with PONG itself, without waking the
//   object; getWebSocketAutoResponseTimestamp tells the sweep it happened.
// - Durability: commits are transactionSync; durable() is storage.sync().
//   If sync() fails the engine refuses further work and the object aborts,
//   so the runtime starts a fresh one from storage.
import { DurableObject } from "cloudflare:workers";
import { PING, PONG } from "@crewlatch/core";
import { type EngineOptions, RoomEngine } from "./engine/engine.js";
import type { Conn, ConnMeta, Host, HttpReply, Row, SqlValue, Store } from "./engine/host.js";
import { base32 } from "./engine/ids.js";

interface Attachment {
  id: string;
  meta: ConnMeta;
}

class DoStore implements Store {
  private written = 0;
  private read = 0;
  constructor(private readonly storage: DurableObjectStorage) {}

  exec(sql: string, ...params: SqlValue[]): Row[] {
    const cur = this.storage.sql.exec<Row>(sql, ...params);
    const rows = cur.toArray();
    this.written += cur.rowsWritten;
    this.read += cur.rowsRead;
    return rows;
  }

  tx<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }

  rowsWritten(): number {
    return this.written;
  }
  rowsRead(): number {
    return this.read;
  }
}

/** A socket as the engine sees it. Metadata is read from the attachment each time. */
class WsConn implements Conn {
  readonly id: string;
  constructor(readonly ws: WebSocket) {
    this.id = (ws.deserializeAttachment() as Attachment | null)?.id ?? "";
  }
  meta(): ConnMeta {
    return (this.ws.deserializeAttachment() as Attachment | null)?.meta ?? { phase: "closed" };
  }
  setMeta(m: ConnMeta): void {
    this.ws.serializeAttachment({ id: this.id, meta: m } satisfies Attachment);
  }
  send(text: string): void {
    this.ws.send(text);
  }
  close(code: number, reason: string): void {
    this.ws.close(code, reason);
  }
}

const hex = (buf: ArrayBuffer): string =>
  Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");

export class Room extends DurableObject<Env> {
  private readonly engine: RoomEngine;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const host: Host = {
      store: new DoStore(ctx.storage),
      now: () => this.now(),
      random: (n) => crypto.getRandomValues(new Uint8Array(n)),
      sha256: async (text) =>
        hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
      conns: () => ctx.getWebSockets().map((ws) => new WsConn(ws)),
      pingAt: (c) => this.pingAt((c as WsConn).ws),
      setAlarm: (at) => {
        ctx.storage.setAlarm(at).catch(() => this.log("setAlarm failed"));
      },
      durable: () => ctx.storage.sync(),
      log: (line) => this.log(line),
    };
    this.engine = new RoomEngine(host, this.options());
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    void ctx.blockConcurrencyWhile(async () => {
      this.engine.armed(await ctx.storage.getAlarm());
    });
  }

  /** The clock. The only one the relay reads. */
  protected now(): number {
    return Date.now();
  }

  /** When the runtime last answered this socket's ping. */
  protected pingAt(ws: WebSocket): number | null {
    return this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? null;
  }

  /** Engine options; tests use smaller snapshot and retention settings. */
  protected options(): EngineOptions {
    return {};
  }

  private log(line: string): void {
    // Fixed operational text only; never peer content (invariant 9).
    console.log(`crewlatch-relay: ${line}`);
  }

  /** Runs an engine call; if storage failed, resets the object so it boots again from disk. */
  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (this.engine.failed) this.ctx.abort("storage failed");
      throw e;
    }
  }

  // RPC from the Worker (src/index.ts); bodies are untrusted JSON values.
  async create(body: unknown): Promise<HttpReply> {
    return this.guard(() => this.engine.create(body));
  }

  async join(body: unknown): Promise<HttpReply> {
    return this.guard(() => this.engine.join(body));
  }

  /** The engine's counters (rows written, clock step-backs), for tests and the cost note. */
  stats(): ReturnType<RoomEngine["stats"]> {
    return this.engine.stats();
  }

  /** The room's state, for tests inside the object (runInDurableObject). */
  get roomState(): RoomEngine["state"] {
    return this.engine.state;
  }

  /** Only the WebSocket upgrade arrives here; the Worker checks the route and method. */
  override async fetch(req: Request): Promise<Response> {
    if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return Response.json({ code: "not_found", message: "not found" }, { status: 404 });
    }
    const admit = this.engine.admit();
    if (!admit.ok) {
      const code = admit.status === 404 ? "not_found" : "rate_limited";
      return Response.json({ code, message: admit.message }, { status: admit.status });
    }
    const pair = new WebSocketPair();
    const ws = pair[1];
    const id = `c_${base32(crypto.getRandomValues(new Uint8Array(10))).toLowerCase()}`;
    ws.serializeAttachment({ id, meta: { phase: "closed" } } satisfies Attachment);
    this.ctx.acceptWebSocket(ws);
    await this.guard(() => this.engine.onOpen(new WsConn(ws)));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.guard(() => this.engine.onFrame(new WsConn(ws), message));
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    // Answer the peer's close frame. Without this the client's close waits
    // about 10 s for the runtime to give up (measured on workerd 1.20261216.1,
    // despite the 2026-04-07 auto-reply date). 1005 and 1006 can't be sent.
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "closed");
    } catch {
      // Already closed (the runtime answered, or the relay closed it first).
    }
    await this.guard(() => this.engine.onClose(new WsConn(ws), code));
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.guard(() => this.engine.onClose(new WsConn(ws), 1006));
  }

  override async alarm(): Promise<void> {
    await this.guard(() => this.engine.onAlarm());
  }
}
