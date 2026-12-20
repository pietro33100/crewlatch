// SPDX-License-Identifier: Apache-2.0
// A simulated client: says hello, sends commands and matches their replies,
// reassembles parts, and records every event. It checks what the protocol
// promises: events arrive in seq order with no gap and no duplicate, across
// reconnects (from last_seq) and snapshot resumes.
import { PartAssembler, parseServerFrame, type ServerFrame } from "@crewlatch/core";
import type { ClientSocket, RelayTarget } from "./target.js";

type Welcome = Extract<ServerFrame, { kind: "welcome" }>;
type Evt = Extract<ServerFrame, { kind: "evt" }>;
type Reply = Extract<ServerFrame, { kind: "ack" | "err" }>;

export interface SimOptions {
  /** Set for an agent; null for a member-only connection (the CLI). */
  machineLabel?: string | null;
}

let ids = 0;

export class SimAgent {
  socket: ClientSocket | null = null;
  welcome: Welcome | null = null;
  agentId: string | undefined;
  lastSeq: number | null = null;
  readonly events: Evt[] = [];
  /** Frames without an id (errors about the connection itself). */
  readonly notices: ServerFrame[] = [];
  /** Protocol violations seen; assertClean() fails on any. */
  readonly problems: string[] = [];
  closed: { code: number; reason: string } | null = null;
  private asm = new PartAssembler();
  private pending = new Map<string, { resolve: (f: Reply) => void; reject: (e: Error) => void }>();
  private waiters: Array<() => void> = [];

  constructor(
    readonly target: RelayTarget,
    readonly roomId: string,
    readonly token: string,
    readonly opts: SimOptions = {},
  ) {}

  /** Opens a socket and says hello, resuming from lastSeq if it has one. */
  async connect(extra: Record<string, unknown> = {}): Promise<Welcome> {
    const s = await this.target.open(this.roomId);
    if (!("send" in s)) throw new Error(`refused: ${s.status} ${JSON.stringify(s.body)}`);
    this.socket = s;
    this.closed = null;
    this.welcome = null;
    s.onMessage((t) => this.onText(t));
    s.onClose((code, reason) => {
      this.closed = { code, reason };
      for (const p of this.pending.values()) p.reject(new Error(`socket closed ${code}`));
      this.pending.clear();
      this.wake();
    });
    const label = this.opts.machineLabel === undefined ? "machine-sim" : this.opts.machineLabel;
    s.send(
      JSON.stringify({
        v: 1,
        kind: "hello",
        token: this.token,
        ...(this.agentId === undefined ? {} : { agent_id: this.agentId }),
        ...(label === null ? {} : { agent: { machine_label: label } }),
        ...(this.lastSeq === null ? {} : { last_seq: this.lastSeq }),
        ...extra,
      }),
    );
    await this.until(
      () => this.welcome !== null || this.notices.length > 0 || this.closed !== null,
    );
    if (this.welcome === null) {
      throw new Error(`no welcome: ${JSON.stringify(this.notices)} ${JSON.stringify(this.closed)}`);
    }
    return this.welcome;
  }

  /** Sends a command; resolves with its ack or err. */
  cmd(type: string, payload: unknown, id = `sim-${++ids}`): Promise<Reply> {
    const s = this.socket;
    if (s === null || this.closed !== null) return Promise.reject(new Error("not connected"));
    const reply = new Promise<Reply>((resolve, reject) =>
      this.pending.set(id, { resolve, reject }),
    );
    s.send(JSON.stringify({ v: 1, kind: "cmd", id, type, payload }));
    return reply;
  }

  async ok(type: string, payload: unknown, id?: string): Promise<unknown> {
    const r = await this.cmd(type, payload, id);
    if (r.kind !== "ack") throw new Error(`${type} failed: ${r.code} ${r.message}`);
    return r.result;
  }

  close(code = 1000): void {
    this.socket?.close(code, "bye");
  }

  /** Waits until a condition holds, re-checking after every frame. */
  async until(cond: () => boolean, ms = 10_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > deadline) {
        const seen = this.events.slice(-5).map((e) => `${e.seq}:${e.type}`);
        throw new Error(
          `timed out waiting (last_seq ${this.lastSeq}, closed ${JSON.stringify(this.closed)}, last events ${seen.join(" ")}, problems ${this.problems.length})`,
        );
      }
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  }

  types(): string[] {
    return this.events.map((e) => e.type);
  }

  assertClean(): void {
    if (this.problems.length > 0) throw new Error(this.problems.join("; "));
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  private onText(text: string): void {
    const p = parseServerFrame(text);
    if (!p.ok) {
      this.problems.push("unparseable frame");
      return;
    }
    let f = p.frame;
    if (f.kind === "part") {
      const whole = this.asm.push(f);
      if (whole === null) return;
      const q = parseServerFrame(whole);
      if (!q.ok || q.frame.kind === "part") {
        this.problems.push("bad reassembled frame");
        return;
      }
      f = q.frame;
    }
    if (f.kind === "welcome") {
      if (f.mode === "events") {
        for (const e of f.events ?? []) this.apply({ v: 1, kind: "evt", ...e });
        if (this.lastSeq !== f.seq) this.problems.push(`welcome seq ${f.seq} != ${this.lastSeq}`);
      } else {
        // A snapshot from before what this agent has already seen would lose events.
        if (this.lastSeq !== null && f.seq < this.lastSeq) {
          this.problems.push(`snapshot at ${f.seq} after ${this.lastSeq}`);
        }
        this.lastSeq = f.seq;
      }
      this.agentId = f.agent?.id ?? this.agentId;
      this.welcome = f;
    } else if (f.kind === "evt") {
      this.apply(f);
    } else if ((f.kind === "ack" || f.kind === "err") && f.id !== undefined) {
      const p = this.pending.get(f.id);
      this.pending.delete(f.id);
      p?.resolve(f);
    } else {
      this.notices.push(f);
    }
    this.wake();
  }

  private apply(e: Evt): void {
    if (this.lastSeq !== null && e.seq !== this.lastSeq + 1) {
      this.problems.push(`event ${e.seq} after ${this.lastSeq}`);
    }
    this.lastSeq = e.seq;
    this.events.push(e);
  }
}
