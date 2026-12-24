// SPDX-License-Identifier: Apache-2.0
// A Node host for the engine: node:sqlite as the store, a manual clock, and
// in-memory sockets. Phase 7's relay-node grows from the store half of this.
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Conn, ConnMeta, Host, Row, SqlValue, Store } from "../../src/engine/host.js";

export class NodeStore implements Store {
  private written = 0;
  private read = 0;
  private depth = 0;
  /** Statements matching this throw, as SQLite does for a value over its size limit. */
  failOn: RegExp | null = null;
  constructor(readonly db: DatabaseSync = new DatabaseSync(":memory:")) {}

  exec(sql: string, ...params: SqlValue[]): Row[] {
    if (this.failOn?.test(sql)) throw new Error("string or blob too big: SQLITE_TOOBIG");
    const st = this.db.prepare(sql);
    if (/^\s*(SELECT|WITH)\b/i.test(sql)) {
      const rows = st.all(...(params as SQLInputValue[])) as Row[];
      this.read += rows.length;
      return rows;
    }
    const r = st.run(...(params as SQLInputValue[]));
    this.written += Number(r.changes);
    return [];
  }

  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.depth += 1;
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    } finally {
      this.depth -= 1;
    }
  }

  rowsWritten(): number {
    return this.written;
  }
  /** Everything stored, as text: for tests of what must never be in it. */
  dump(): string {
    const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    return JSON.stringify(tables.map((t) => this.db.prepare(`SELECT * FROM ${t.name}`).all()));
  }

  /** Rows returned (node:sqlite doesn't count rows scanned; workerd's cursors do). */
  rowsRead(): number {
    return this.read;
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
    readonly store: NodeStore,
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
