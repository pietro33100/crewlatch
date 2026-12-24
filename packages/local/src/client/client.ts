// SPDX-License-Identifier: Apache-2.0
// The relay client: one agent's (or the CLI's) WebSocket to its room. It
// resumes from the last event it saw, sends unanswered commands again with the
// same id (the relay applies each id once), and stops for good when retrying
// can't help. It never throws and its promises never reject.
import {
  CLOSE,
  type ErrorCode,
  encodeFrame,
  FRAME_LIMITS,
  fitsFrame,
  PartAssembler,
  PING,
  PONG,
  PROTOCOL_VERSION,
  parseServerFrame,
  type RoomEvent,
  type ServerFrame,
} from "@crewlatch/core";

export const TIMING = {
  pingMs: 30_000,
  /** How long a ping may go unanswered before the connection counts as dead. */
  pongMs: 10_000,
  /** From opening a socket to its welcome. */
  welcomeMs: 15_000,
  backoffMs: 500,
  backoffMaxMs: 30_000,
  /** A connection this old was healthy, so the next retry starts from the shortest wait. */
  stableMs: 10_000,
  commandMs: 10_000,
} as const;

export type Welcome = Extract<ServerFrame, { kind: "welcome" }>;

export type StopReason =
  /** The relay doesn't know this token. */
  | "unauthorized"
  | "revoked"
  /** The same agent connected from another process. */
  | "replaced"
  /** The relay doesn't speak this protocol version. */
  | "protocol"
  /** stop() was called. */
  | "closed";

export type ClientStatus =
  | { kind: "connecting" }
  | { kind: "online" }
  | { kind: "offline"; retryInMs: number }
  | { kind: "stopped"; reason: StopReason };

/** `offline`: never sent, so it didn't happen. `timeout`: sent, so it may have. */
export type Reply =
  | { ok: true; result: unknown }
  | { ok: false; code: ErrorCode | "offline" | "timeout"; message: string };

export interface CmdOptions {
  timeoutMs?: number;
  /** False: answer `offline` at once instead of waiting for a connection. */
  queue?: boolean;
  /** One of this member's agents, to act for. Only on a connection that has none itself. */
  as?: string;
}

/** What the client needs from a WebSocket. */
export interface ClientSocket {
  onopen: (() => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: ((e: { code: number; reason: string }) => void) | null;
  onerror: (() => void) | null;
  send(text: string): void;
  close(code?: number, reason?: string): void;
}

export interface AgentHello {
  machine_label: string;
  cc_version?: string;
  branch?: string;
}

export interface ClientHandlers {
  onWelcome(w: Welcome): void;
  /** New events, in order, with no gap and no repeat. */
  onEvents(events: RoomEvent[]): void;
  onStatus(s: ClientStatus): void;
}

export interface ClientOptions {
  relayUrl: string;
  room: string;
  token: string;
  /** Absent for a member-only connection (the CLI). */
  agent?: AgentHello | undefined;
  /** The agent to come back as, if known. */
  agentId?: string | undefined;
  handlers: ClientHandlers;
  /** True for a payload that must not leave this machine. */
  scrub?: (payload: unknown) => boolean;
  open?: (url: string) => ClientSocket;
  random?: () => number;
  newId?: () => string;
}

interface Pending {
  text: string;
  sent: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (r: Reply) => void;
}

const FATAL: Readonly<Record<number, StopReason>> = {
  [CLOSE.unauthorized]: "unauthorized",
  [CLOSE.revoked]: "revoked",
  [CLOSE.replaced]: "replaced",
  [CLOSE.protocol]: "protocol",
};

const offline = (): Reply => ({
  ok: false,
  code: "offline",
  message: "not connected to the relay",
});

export class RelayClient {
  /** The agent the relay gave us, from the last welcome. */
  agent: { id: string; name: string } | null = null;
  status: ClientStatus = { kind: "connecting" };
  private ws: ClientSocket | null = null;
  private asm = new PartAssembler();
  private readonly pending = new Map<string, Pending>();
  private lastSeq: number | null = null;
  private agentId: string | undefined;
  private attempts = 0;
  private onlineAt = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private watchdog: ReturnType<typeof setTimeout> | undefined;
  private readonly url: string;

  constructor(private readonly o: ClientOptions) {
    this.agentId = o.agentId;
    this.url = `${o.relayUrl.replace(/\/+$/, "")}/v1/rooms/${o.room}/ws`;
  }

  start(): void {
    if (this.ws === null && this.status.kind !== "stopped") this.connect();
  }

  stop(): void {
    this.halt("closed");
  }

  /** Forgets the last event seen and reconnects, to start again from a snapshot. */
  resync(): void {
    this.lastSeq = null;
    if (this.ws !== null) this.lost(this.ws, CLOSE.normal);
  }

  cmd(type: string, payload: unknown, opts: CmdOptions = {}): Promise<Reply> {
    if (this.o.scrub?.(payload) === true) {
      return Promise.resolve({
        ok: false,
        code: "bad_request",
        message: "that text looks like a local path or a secret; use repo-relative paths",
      });
    }
    const online = this.status.kind === "online";
    if (this.status.kind === "stopped" || (!online && opts.queue === false)) {
      return Promise.resolve(offline());
    }
    const id = (this.o.newId ?? (() => crypto.randomUUID()))();
    const { as } = opts;
    const text = encodeFrame({ v: PROTOCOL_VERSION, kind: "cmd", id, type, payload, as });
    // The relay refuses these without naming the command, so nothing would answer it.
    if (!fitsFrame(text, FRAME_LIMITS.authed)) {
      return Promise.resolve({ ok: false, code: "too_large", message: "that command is too big" });
    }
    return new Promise((resolve) => {
      const p: Pending = {
        text,
        sent: false,
        resolve,
        timer: setTimeout(() => {
          this.pending.delete(id);
          resolve(
            p.sent
              ? { ok: false, code: "timeout", message: "the relay didn't answer in time" }
              : offline(),
          );
        }, opts.timeoutMs ?? TIMING.commandMs),
      };
      this.pending.set(id, p);
      if (online) this.transmit(p);
    });
  }

  // ------------------------------------------------------------- connection

  private setStatus(s: ClientStatus): void {
    this.status = s;
    this.o.handlers.onStatus(s);
  }

  private connect(): void {
    this.setStatus({ kind: "connecting" });
    this.asm = new PartAssembler();
    let ws: ClientSocket;
    try {
      ws = (this.o.open ?? ((u) => new WebSocket(u) as unknown as ClientSocket))(this.url);
    } catch {
      this.backOff(CLOSE.normal);
      return;
    }
    this.ws = ws;
    this.watch(ws, TIMING.welcomeMs);
    ws.onopen = () => {
      const { agent, token } = this.o;
      const hello = {
        v: PROTOCOL_VERSION,
        kind: "hello",
        token,
        ...(agent === undefined ? {} : { agent }),
        ...(agent === undefined || this.agentId === undefined ? {} : { agent_id: this.agentId }),
        ...(this.lastSeq === null ? {} : { last_seq: this.lastSeq }),
      };
      this.sendRaw(ws, encodeFrame(hello));
    };
    ws.onmessage = (e) => this.onText(ws, e.data);
    ws.onclose = (e) => this.lost(ws, e.code);
    ws.onerror = () => {}; // a close always follows
  }

  /** The socket is gone, or no longer trusted: let go of it and decide what's next. */
  private lost(ws: ClientSocket, code: number): void {
    if (ws !== this.ws) return;
    this.release(ws);
    const fatal = FATAL[code];
    if (fatal !== undefined) this.halt(fatal);
    else this.backOff(code);
  }

  private release(ws: ClientSocket): void {
    clearTimeout(this.watchdog);
    this.ws = null;
    // Detached first: a dead connection's close event can come much later.
    ws.onopen = ws.onmessage = ws.onclose = null;
    try {
      ws.close(CLOSE.normal);
    } catch {
      // Already closed, or never opened.
    }
  }

  private backOff(code: number): void {
    if (this.onlineAt > 0 && Date.now() - this.onlineAt >= TIMING.stableMs) this.attempts = 0;
    this.onlineAt = 0;
    // A full room won't have space in half a second.
    if (code === CLOSE.full) this.attempts = Math.max(this.attempts, 5);
    const ceiling = Math.min(TIMING.backoffMaxMs, TIMING.backoffMs * 2 ** this.attempts);
    this.attempts = Math.min(this.attempts + 1, 16);
    const retryInMs = Math.round(ceiling * (0.5 + 0.5 * (this.o.random ?? Math.random)()));
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.connect(), retryInMs);
    this.setStatus({ kind: "offline", retryInMs });
  }

  private halt(reason: StopReason): void {
    if (this.status.kind === "stopped") return;
    clearTimeout(this.retry);
    if (this.ws !== null) this.release(this.ws);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.resolve(offline());
    }
    this.pending.clear();
    this.setStatus({ kind: "stopped", reason });
  }

  /** Gives up on the connection unless something arrives within `ms`. */
  private watch(ws: ClientSocket, ms: number): void {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => this.lost(ws, CLOSE.timeout), ms);
  }

  /** Something arrived: ping after a quiet spell, and expect an answer. */
  private heard(ws: ClientSocket): void {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      this.watch(ws, TIMING.pongMs);
      this.sendRaw(ws, PING);
    }, TIMING.pingMs);
  }

  private sendRaw(ws: ClientSocket, text: string): boolean {
    try {
      ws.send(text);
      return true;
    } catch {
      return false; // closing; its close event decides what's next
    }
  }

  private transmit(p: Pending): void {
    if (this.ws !== null && this.sendRaw(this.ws, p.text)) p.sent = true;
  }

  // ----------------------------------------------------------------- frames

  private onText(ws: ClientSocket, data: unknown): void {
    if (ws !== this.ws) return;
    const online = this.status.kind === "online";
    if (online) this.heard(ws);
    if (data === PONG) return;
    let r = typeof data === "string" ? parseServerFrame(data) : null;
    if (r?.ok && r.frame.kind === "part") {
      try {
        const whole = this.asm.push(r.frame);
        if (whole === null) return;
        r = parseServerFrame(whole);
      } catch {
        r = null;
      }
    }
    if (r === null || !r.ok || r.frame.kind === "part") {
      this.lost(ws, CLOSE.normal);
      return;
    }
    const f = r.frame;
    if (f.kind === "welcome") this.onWelcome(ws, f);
    else if (f.kind === "evt") {
      const { seq, at, type, payload } = f;
      if (online) this.onEvents(ws, [{ seq, at, type, payload } as RoomEvent]);
    } else if (f.id !== undefined) {
      const p = this.pending.get(f.id);
      if (p === undefined) return;
      this.pending.delete(f.id);
      clearTimeout(p.timer);
      p.resolve(
        f.kind === "ack"
          ? { ok: true, result: f.result }
          : { ok: false, code: f.code, message: f.message },
      );
    } else if (!online && f.kind === "err" && f.code === "unauthorized") {
      this.halt("unauthorized");
    }
  }

  private onWelcome(ws: ClientSocket, f: Welcome): void {
    if (f.mode === "events") {
      const events = (f.events ?? []) as RoomEvent[];
      const last = this.lastSeq;
      const whole = last !== null && events.every((e, i) => e.seq === last + 1 + i);
      if (!whole || last + events.length !== f.seq) {
        this.lastSeq = null;
        this.lost(ws, CLOSE.normal);
        return;
      }
    }
    this.lastSeq = f.seq;
    this.agent = f.agent;
    this.agentId = f.agent?.id ?? this.agentId;
    this.onlineAt = Date.now();
    this.heard(ws);
    this.o.handlers.onWelcome(f);
    if (ws !== this.ws) return; // the handler stopped or resynced us
    // Listed first: the status handler may send commands of its own.
    const waiting = [...this.pending.values()];
    this.setStatus({ kind: "online" });
    for (const p of waiting) this.transmit(p);
  }

  private onEvents(ws: ClientSocket, events: RoomEvent[]): void {
    const last = this.lastSeq ?? 0;
    const fresh = events.filter((e) => e.seq > last);
    if (fresh.length === 0) return;
    if (fresh[0]?.seq !== last + 1) {
      this.lost(ws, CLOSE.normal); // a gap: resume from the last event we do have
      return;
    }
    this.lastSeq = fresh.at(-1)?.seq ?? last;
    this.o.handlers.onEvents(fresh);
  }
}
