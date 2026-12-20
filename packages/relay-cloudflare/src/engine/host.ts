// SPDX-License-Identifier: Apache-2.0
// What the room engine needs from the runtime (ADR 0003's RoomHost). The
// engine itself never touches a clock, randomness, crypto or the network: a
// Durable Object (src/room.ts) or a test (test/support) provides these.

export type SqlValue = string | number | null;
export type Row = Record<string, SqlValue>;

export interface Store {
  /** Runs one statement with bound parameters and returns its rows. */
  exec(sql: string, ...params: SqlValue[]): Row[];
  /** Runs `fn` atomically: all of its writes or none. `fn` must be synchronous. */
  tx<T>(fn: () => T): T;
  /** Rows written so far by this store object, for the cost note. */
  rowsWritten(): number;
  /** Rows read so far (scanned, where the host can tell), for the cost note. */
  rowsRead(): number;
}

/** What the relay remembers about a socket. It survives hibernation (serializeAttachment). */
export type ConnMeta =
  | { phase: "open"; opened_at: number; failures: number }
  | {
      phase: "authed";
      opened_at: number;
      authed_at: number;
      member_id: string;
      agent_id: string | null;
    }
  /** Closed by the relay (replaced, revoked, stale): later frames and its close are ignored. */
  | { phase: "closed" };

export interface Conn {
  /** Unique per socket, assigned when it opens. */
  readonly id: string;
  meta(): ConnMeta;
  setMeta(m: ConnMeta): void;
  send(text: string): void;
  close(code: number, reason: string): void;
}

export interface Host {
  readonly store: Store;
  /** The clock: milliseconds since the epoch. The engine reads it once per inbound event. */
  now(): number;
  /** Cryptographically random bytes. */
  random(n: number): Uint8Array;
  /** SHA-256 of the UTF-8 text, as lowercase hex. */
  sha256(text: string): Promise<string>;
  /** The sockets currently attached to this room. */
  conns(): Conn[];
  /** When the runtime last auto-answered this socket's ping, if ever. */
  pingAt(conn: Conn): number | null;
  /** Arms the room's single alarm. Not awaited: it is part of the next durable batch. */
  setAlarm(at: number): void;
  /** Resolves once every write so far is durable. Frames reporting a commit wait for it. */
  durable(): Promise<void>;
  /** Fixed-text operational log lines only; never peer content. */
  log(line: string): void;
}

export interface HttpReply {
  status: number;
  body: Record<string, unknown>;
}
