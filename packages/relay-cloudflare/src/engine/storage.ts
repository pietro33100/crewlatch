// SPDX-License-Identifier: Apache-2.0
// The room's tables (core's SCHEMA and SQL, ADR 0004): boot from the snapshot
// plus the tail, one transaction per commit, and every `snapshotEvery` events
// a new snapshot with pruning in the same transaction.
import {
  emptyState,
  type IdemEntry,
  LIMITS,
  type Outcome,
  type RoomEvent,
  type RoomState,
  replay,
  SCHEMA,
  SCHEMA_VERSION,
  SQL,
} from "@crewlatch/core";
import type { Row, SqlValue, Store } from "./host.js";

export interface StorageOptions {
  snapshotEvery: number;
  retainEvents: number;
  retainMs: number;
}

export interface IdemWrite {
  key: string;
  /** SHA-256 of the canonical command (ADR 0010: commands may be 1 MiB). */
  hash: string;
  outcome: Outcome;
  at: number;
}

export interface InviteRow {
  id: string;
  role: "admin" | "member";
  expires_at: number;
  uses_left: number;
  revoked: boolean;
  created_at?: number;
}

const n = (v: SqlValue | undefined): number => Number(v);

const toEvent = (r: Row): RoomEvent =>
  ({
    seq: n(r.seq),
    at: n(r.at),
    type: String(r.type),
    payload: JSON.parse(String(r.payload_json)),
  }) as RoomEvent;

const toInvite = (r: Row): InviteRow => {
  const out: InviteRow = {
    id: String(r.id),
    role: r.role === "admin" ? "admin" : "member",
    expires_at: n(r.expires_at),
    uses_left: n(r.uses_left),
    revoked: n(r.revoked) === 1,
  };
  if (r.created_at !== undefined) out.created_at = n(r.created_at);
  return out;
};

export class Storage {
  private snapSeq = 0;
  constructor(
    private readonly store: Store,
    private readonly opts: StorageOptions,
  ) {}

  /** Creates the tables if needed and rebuilds the state: snapshot, then the events after it. */
  boot(): RoomState {
    for (const ddl of SCHEMA) this.store.exec(ddl);
    const [meta] = this.store.exec(SQL.getMeta, "schema_version");
    if (meta !== undefined && n(meta.value) !== SCHEMA_VERSION) {
      throw new Error("unsupported storage schema version");
    }
    const [snap] = this.store.exec(SQL.selectSnapshot);
    let from = emptyState();
    if (snap !== undefined) {
      from = JSON.parse(String(snap.state_json)) as RoomState;
      this.snapSeq = n(snap.seq);
    }
    const tail = this.eventsAfter(this.snapSeq, -1);
    return tail.length === 0 ? from : replay(tail, from);
  }

  eventsAfter(seq: number, limit: number): RoomEvent[] {
    return this.store.exec(SQL.selectEventsAfter, seq, limit).map(toEvent);
  }

  /** The retained log's first seq, or null when it's empty. */
  logFloor(): number | null {
    const [b] = this.store.exec(SQL.logBounds);
    return b?.lo === null || b?.lo === undefined ? null : n(b.lo);
  }

  idem(key: string): { hash: string; entry: IdemEntry } | undefined {
    const [r] = this.store.exec(SQL.selectIdem, key);
    if (r === undefined) return undefined;
    const hash = String(r.canon);
    // checkRetry compares `canon` strings; the relay stores and compares hashes.
    return {
      hash,
      entry: { canon: hash, outcome: JSON.parse(String(r.outcome_json)), at: n(r.at) },
    };
  }

  memberOfToken(hash: string): string | null {
    const [r] = this.store.exec(SQL.selectToken, hash);
    return r === undefined ? null : String(r.member_id);
  }

  inviteByHash(hash: string): InviteRow | undefined {
    const [r] = this.store.exec(SQL.selectInviteByHash, hash);
    return r === undefined ? undefined : toInvite(r);
  }

  inviteById(id: string): InviteRow | undefined {
    const [r] = this.store.exec(SQL.selectInviteById, id);
    return r === undefined ? undefined : toInvite(r);
  }

  invites(): InviteRow[] {
    return this.store.exec(SQL.selectInvites).map(toInvite);
  }

  usableInvites(now: number): number {
    const [r] = this.store.exec(SQL.countInvites, now);
    return n(r?.n);
  }

  /**
   * One commit: the events, the idem row and any extra writes (tokens, invite
   * uses), atomically. Snapshots and prunes in the same transaction when due.
   * `state` is the state after the events; `now` the clamped time.
   */
  commit(
    events: readonly RoomEvent[],
    idem: IdemWrite | null,
    state: RoomState,
    now: number,
    extra: () => void = () => {},
  ): void {
    const due = state.seq - this.snapSeq >= this.opts.snapshotEvery;
    this.store.tx(() => {
      for (const e of events) {
        this.store.exec(SQL.insertEvent, e.seq, e.at, e.type, JSON.stringify(e.payload));
      }
      if (idem !== null) {
        this.store.exec(SQL.upsertIdem, idem.key, idem.hash, JSON.stringify(idem.outcome), idem.at);
      }
      extra();
      if (due) this.snapshot(state, now);
    });
    // The floor moves only once the transaction has committed.
    if (due) this.snapSeq = state.seq;
  }

  markSchema(): void {
    this.store.exec(SQL.setMeta, "schema_version", String(SCHEMA_VERSION));
  }

  // Writes that ride along in a commit's `extra`.
  insertToken(hash: string, memberId: string, at: number): void {
    this.store.exec(SQL.insertToken, hash, memberId, at);
  }

  insertInvite(i: InviteRow & { hash: string; created_at: number; created_by: string }): void {
    this.store.exec(
      SQL.insertInvite,
      i.id,
      i.hash,
      i.role,
      i.expires_at,
      i.uses_left,
      i.created_at,
      i.created_by,
    );
  }

  useInvite(id: string): void {
    this.store.exec(SQL.useInvite, id);
  }

  revokeInvite(id: string): void {
    this.store.exec(SQL.revokeInvite, id);
  }

  private snapshot(state: RoomState, now: number): void {
    this.store.exec(SQL.upsertSnapshot, state.seq, now, JSON.stringify(state));
    this.store.exec(
      SQL.pruneEvents,
      state.seq,
      state.seq - this.opts.retainEvents,
      now - this.opts.retainMs,
    );
    this.store.exec(SQL.pruneIdem, now - LIMITS.idempotencyMs);
    this.store.exec(SQL.pruneInvites, now);
  }
}
