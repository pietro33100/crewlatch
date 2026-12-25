// SPDX-License-Identifier: Apache-2.0
// One room on Node: the engine's Host on a SQLite file, `ws` sockets and one
// timer (ADR 0015). What the Durable Object gets from its runtime is done here:
// one event at a time, an alarm, and a fresh start after a failed write.
import { createHash, randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import type { Admission } from "../../relay-cloudflare/src/engine/engine.js";
import { type EngineOptions, RoomEngine } from "../../relay-cloudflare/src/engine/engine.js";
import type { Conn, ConnMeta, Host, HttpReply } from "../../relay-cloudflare/src/engine/host.js";
import type { NodeStore } from "./store.js";
import type { Schedule } from "./timer.js";

export const LIMITS_NODE = {
  /** Bytes waiting to be sent to a client that isn't reading, before it is dropped. */
  queued: 64 * 1024 * 1024,
  /** Pings in a row that may go unanswered. */
  missedPings: 2,
  /**
   * How long a room stays open after its last use. Opening a large one takes
   * milliseconds that every room waits for, and anybody who knows its id can ask.
   */
  idleMs: 60_000,
} as const;

export const sha256 = (text: string): Promise<string> =>
  Promise.resolve(createHash("sha256").update(text, "utf8").digest("hex"));
export const random = (n: number): Uint8Array => new Uint8Array(randomBytes(n));

export interface RoomDeps {
  now(): number;
  schedule: Schedule;
  engine: EngineOptions;
  /** Fixed-text lines only; never peer content. */
  log(line: string): void;
  /** Bytes a client may leave unread. */
  maxQueued: number;
  idleMs: number;
  /** A write failed: this room is finished and has to be opened again. */
  onBroken(room: Room): void;
  /** No sockets, no alarm, nothing under way and not used lately: the room can be closed. */
  onIdle(room: Room): void;
}

export class WsConn implements Conn {
  private m: ConnMeta = { phase: "closed" };
  pongAt: number | null = null;
  private missed = 0;
  private waiting = 0;

  constructor(
    readonly id: string,
    readonly ws: WebSocket,
    private readonly maxQueued: number,
  ) {}

  meta(): ConnMeta {
    return this.m;
  }
  setMeta(m: ConnMeta): void {
    this.m = m;
  }
  send(text: string): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    // It resumes from the last event it read, so nothing is lost by hanging up.
    if (this.ws.bufferedAmount > this.maxQueued) this.ws.terminate();
    else this.ws.send(text);
  }
  close(code: number, reason: string): void {
    this.ws.close(code, reason);
  }

  alive(): void {
    this.missed = 0;
  }
  /** Asks for a sign of life, or hangs up when the last ones never came. */
  ping(): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    // Still reading what was sent before: slow, not gone.
    if (this.ws.bufferedAmount < this.waiting) this.missed = 0;
    this.waiting = this.ws.bufferedAmount;
    if (this.missed >= LIMITS_NODE.missedPings) {
      this.ws.terminate();
      return;
    }
    this.missed += 1;
    this.ws.ping();
  }
}

export class Room {
  readonly engine: RoomEngine;
  private readonly conns = new Set<WsConn>();
  private tail: Promise<unknown> = Promise.resolve();
  private running = 0;
  private alarm: { at: number; cancel: () => void } | null = null;
  /** The last time somebody wanted something of it; its own alarm doesn't count. */
  private usedAt: number | null = null;
  private idle: (() => void) | null = null;
  private ended = false;
  private n = 0;

  constructor(
    readonly id: string,
    readonly store: NodeStore,
    private readonly deps: RoomDeps,
  ) {
    const host: Host = {
      store,
      now: deps.now,
      random,
      sha256,
      conns: () => [...this.conns],
      pingAt: (c) => (c as WsConn).pongAt,
      setAlarm: (at) => this.setAlarm(at),
      // A commit is on disk when COMMIT returns (synchronous = FULL).
      durable: () =>
        store.unsound ? Promise.reject(new Error("a write failed")) : Promise.resolve(),
      log: deps.log,
    };
    this.engine = new RoomEngine(host, deps.engine);
  }

  /** When the room's alarm is due, or null. */
  get alarmAt(): number | null {
    return this.alarm?.at ?? null;
  }

  /** After a restart: whatever fell due meanwhile, and agents whose sockets are gone. */
  wake(): void {
    this.setAlarm(this.deps.now());
  }

  create(body: unknown): Promise<HttpReply> {
    return this.run(() => this.engine.create(body));
  }
  join(body: unknown): Promise<HttpReply> {
    return this.run(() => this.engine.join(body));
  }

  /**
   * Lets a socket in, or says why not. `accept` finishes the handshake and
   * hands the socket over in the same step, so that the room can't be closed
   * as idle in between.
   */
  admit(accept: (attach: (ws: WebSocket) => void) => void): Promise<Admission> {
    return this.run(async () => {
      const admission = this.engine.admit();
      if (!admission.ok) return admission;
      let conn: WsConn | null = null;
      accept((ws) => {
        conn = this.attach(ws);
      });
      // Null if the handshake was no good; `ws` has answered it by itself.
      if (conn !== null) await this.engine.onOpen(conn);
      return admission;
    });
  }

  /** The alarm, now. False if none is armed. */
  async fire(): Promise<boolean> {
    if (this.alarm === null) return false;
    this.clearAlarm();
    await this.run(() => this.engine.onAlarm(), false);
    return true;
  }

  pingAll(): void {
    for (const c of this.conns) c.ping();
  }

  /** Resolves when nothing is under way. */
  async settled(): Promise<void> {
    while (this.running > 0) await this.tail;
  }

  /**
   * Lets go of the room without telling the engine, as a crash would: the next
   * start finds the agents online without sockets and takes it from there.
   */
  end(close?: { code: number; reason: string }): void {
    if (this.ended) return;
    this.ended = true;
    this.clearAlarm();
    this.idle?.();
    for (const c of this.conns) {
      if (close === undefined) c.ws.terminate();
      else c.ws.close(close.code, close.reason);
    }
    this.conns.clear();
    this.store.close();
  }

  private attach(ws: WebSocket): WsConn {
    this.n += 1;
    const conn = new WsConn(`c${this.n}`, ws, this.deps.maxQueued);
    this.conns.add(conn);
    ws.on("message", (data, binary) => {
      conn.alive();
      const frame = binary ? new ArrayBuffer(0) : String(data);
      this.event(() => this.engine.onFrame(conn, frame));
    });
    ws.on("pong", () => {
      conn.alive();
      conn.pongAt = this.deps.now();
    });
    // The close that follows says all there is to say.
    ws.on("error", () => {});
    ws.on("close", (code) => {
      this.conns.delete(conn);
      this.event(() => this.engine.onClose(conn, code));
    });
    return conn;
  }

  /** Something a socket or the timer brought. Nobody waits for the answer. */
  private event(fn: () => Promise<void>): void {
    if (this.ended) return;
    this.run(fn).catch(() => {
      if (!this.ended) this.deps.log("an event failed");
    });
  }

  /** One event at a time, in the order they came (ADR 0003). */
  private run<T>(fn: () => Promise<T>, use = true): Promise<T> {
    this.running += 1;
    if (use) this.usedAt = this.deps.now();
    const step = async (): Promise<T> => {
      try {
        if (this.ended) throw new Error("the room was closed");
        return await fn();
      } finally {
        this.running -= 1;
        this.after();
      }
    };
    const p = this.tail.then(step);
    this.tail = p.catch(() => {});
    return p;
  }

  private after(): void {
    if (this.ended) return;
    this.idle?.();
    this.idle = null;
    if (this.engine.failed) {
      this.deps.onBroken(this);
      return;
    }
    if (this.running > 0 || this.conns.size > 0 || this.alarm !== null) return;
    const until = this.usedAt === null ? 0 : this.usedAt + this.deps.idleMs;
    if (until <= this.deps.now()) this.deps.onIdle(this);
    else this.idle = this.deps.schedule(until, () => this.after());
  }

  private setAlarm(at: number): void {
    this.clearAlarm();
    const cancel = this.deps.schedule(at, () => {
      this.fire().catch(() => {
        if (!this.ended) this.deps.log("the alarm failed");
      });
    });
    this.alarm = { at, cancel };
  }

  private clearAlarm(): void {
    this.alarm?.cancel();
    this.alarm = null;
  }
}
