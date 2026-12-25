// SPDX-License-Identifier: Apache-2.0
// A Node host for the engine: relay-node's store in memory, a manual clock, and
// sockets that only remember what they were sent.
import { NodeStore } from "../../../relay-node/src/store.js";
import type { Conn, ConnMeta, Host, Row, SqlValue } from "../../src/engine/host.js";

/** The Node relay's own store, in memory, which can be told to fail. */
export class TestStore extends NodeStore {
  /** Statements matching this throw, as SQLite does for a value over its size limit. */
  failOn: RegExp | null = null;

  override exec(sql: string, ...params: SqlValue[]): Row[] {
    if (this.failOn?.test(sql)) throw new Error("string or blob too big: SQLITE_TOOBIG");
    return super.exec(sql, ...params);
  }

  /** Everything stored, as text: for tests of what must never be in it. */
  dump(): string {
    const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    return JSON.stringify(tables.map((t) => this.db.prepare(`SELECT * FROM ${t.name}`).all()));
  }
}

export interface Frame {
  kind: string;
  [k: string]: unknown;
}

export class FakeConn implements Conn {
  private m: ConnMeta = { phase: "closed" };
  readonly sent: string[] = [];
  closed: { code: number; reason: string } | null = null;
  constructor(readonly id: string) {}
  meta(): ConnMeta {
    return this.m;
  }
  setMeta(m: ConnMeta): void {
    this.m = structuredClone(m);
  }
  send(text: string): void {
    if (this.closed !== null) throw new Error("send on a closed socket");
    this.sent.push(text);
  }
  close(code: number, reason: string): void {
    this.closed = { code, reason };
  }
  frames(): Frame[] {
    return this.sent.map((s) => JSON.parse(s) as Frame);
  }
  /** Frames received since the last call. */
  private read = 0;
  take(): Frame[] {
    const out = this.frames().slice(this.read);
    this.read = this.sent.length;
    return out;
  }
}

export class ManualClock {
  calls = 0;
  constructor(public t: number) {}
  now = (): number => {
    this.calls += 1;
    return this.t;
  };
  advance(ms: number): void {
    this.t += ms;
  }
}

export class NodeHost implements Host {
  readonly sockets: FakeConn[] = [];
  readonly alarms: number[] = [];
  readonly logs: string[] = [];
  readonly pings = new Map<string, number>();
  /** Set to make the next durable() reject, as a crash between commit and send. */
  failDurable = false;
  /** While set, hashing waits for it: a test can act while a hello is being checked. */
  hashGate: Promise<void> | null = null;
  private n = 0;
  private seed: number;

  constructor(
    readonly store: TestStore,
    readonly clock: ManualClock,
    seed = 1,
  ) {
    this.seed = seed;
  }

  now(): number {
    return this.clock.now();
  }
  /** Deterministic bytes (xorshift), so tests can name the ids they get. */
  random(n: number): Uint8Array {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      this.seed ^= this.seed << 13;
      this.seed ^= this.seed >>> 17;
      this.seed ^= this.seed << 5;
      out[i] = this.seed & 0xff;
    }
    return out;
  }
  async sha256(text: string): Promise<string> {
    if (this.hashGate !== null) await this.hashGate;
    const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Buffer.from(d).toString("hex");
  }
  conns(): FakeConn[] {
    return this.sockets.filter((c) => c.closed === null);
  }
  pingAt(conn: Conn): number | null {
    return this.pings.get(conn.id) ?? null;
  }
  setAlarm(at: number): void {
    this.alarms.push(at);
  }
  async durable(): Promise<void> {
    if (this.failDurable) {
      this.failDurable = false;
      throw new Error("durable write failed");
    }
  }
  log(line: string): void {
    this.logs.push(line);
  }
  /** A new socket, as the Durable Object would accept it. */
  open(): FakeConn {
    this.n += 1;
    const c = new FakeConn(`c${this.n}`);
    this.sockets.push(c);
    return c;
  }
}
