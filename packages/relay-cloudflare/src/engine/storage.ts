// SPDX-License-Identifier: Apache-2.0
// The room's tables (core's SCHEMA and SQL, ADR 0004): boot from the snapshot
// plus the tail, one transaction per commit, and every `snapshotEvery` events
// a new snapshot (in parts, since a row is capped at 8 MB (R5)) with pruning in
// the same transaction. Idem rows are pruned once a day: that delete scans
// the table, and rows read are billed.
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
  splitText,
} from "@crewlatch/core";
import type { Row, SqlValue, Store } from "./host.js";

export interface StorageOptions {
  snapshotEvery: number;
  retainEvents: number;
  retainMs: number;
  /** UTF-16 units per stored snapshot part. */
  snapshotPartUnits: number;
}

const IDEM_PRUNED_AT = "idem_pruned_at";
const PUSH_TOKEN = "push_token";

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
  created_by?: string;
}

/** The one push that the merge slot's holder may make (A20). */
export interface PushToken {
  /** SHA-256 of the token. */
  hash: string;
  task_id: string;
  sha: string;
  member_id: string;
  /** The room's last event when it was issued. */
  seq: number;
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
  if (r.created_by !== undefined) out.created_by = String(r.created_by);
  return out;
};

export class Storage {
  private snapSeq = 0;
  private ready = false;
  private idemPrunedAt = 0;
  constructor(
    private readonly store: Store,
    private readonly opts: StorageOptions,
  ) {}

  /**
   * Rebuilds the state: the snapshot, then the events after it. A room that
   * was never created has no tables, and they are made by its first commit,
   * so a request for an unknown room writes nothing.
   */
  boot(): RoomState {
    this.ready = this.store.exec(SQL.tableExists, "events").length > 0;
    if (!this.ready) return emptyState();
    const [meta] = this.store.exec(SQL.getMeta, "schema_version");
    if (meta === undefined || n(meta.value) !== SCHEMA_VERSION) {
      throw new Error("unsupported storage schema version");
    }
    const [pruned] = this.store.exec(SQL.getMeta, IDEM_PRUNED_AT);
    this.idemPrunedAt = n(pruned?.value ?? 0);
    const [snap] = this.store.exec(SQL.selectSnapshot);
    let from = emptyState();
    if (snap !== undefined) {
      const parts = this.store.exec(SQL.selectSnapshotParts);
      if (parts.length !== n(snap.parts) || parts.some((p, i) => n(p.n) !== i)) {
        throw new Error("the stored snapshot is incomplete");
      }
      from = JSON.parse(parts.map((p) => String(p.data)).join("")) as RoomState;
      this.snapSeq = n(snap.seq);
    }
    const tail = this.eventsAfter(this.snapSeq, -1);
    return tail.length === 0 ? from : replay(tail, from);
  }

  eventsAfter(seq: number, limit: number): RoomEvent[] {
    if (!this.ready) return [];
    return this.store.exec(SQL.selectEventsAfter, seq, limit).map(toEvent);
  }

  /** The retained log's first seq, or null when it's empty. */
  logFloor(): number | null {
    if (!this.ready) return null;
    const [b] = this.store.exec(SQL.logFloor);
    return b?.lo === null || b?.lo === undefined ? null : n(b.lo);
  }

  idem(key: string): { hash: string; entry: IdemEntry } | undefined {
    if (!this.ready) return undefined;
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
    if (!this.ready) return null;
    const [r] = this.store.exec(SQL.selectToken, hash);
    return r === undefined ? null : String(r.member_id);
  }

  inviteByHash(hash: string): InviteRow | undefined {
    if (!this.ready) return undefined;
    const [r] = this.store.exec(SQL.selectInviteByHash, hash);
    return r === undefined ? undefined : toInvite(r);
  }

  inviteById(id: string): InviteRow | undefined {
    if (!this.ready) return undefined;
    const [r] = this.store.exec(SQL.selectInviteById, id);
    return r === undefined ? undefined : toInvite(r);
  }

  invites(): InviteRow[] {
    if (!this.ready) return [];
    return this.store.exec(SQL.selectInvites).map(toInvite);
  }

  usableInvites(now: number): number {
    if (!this.ready) return 0;
    const [r] = this.store.exec(SQL.countInvites, now);
    return n(r?.n);
  }

  pushToken(): PushToken | null {
    if (!this.ready) return null;
    const [r] = this.store.exec(SQL.getMeta, PUSH_TOKEN);
    return r === undefined ? null : (JSON.parse(String(r.value)) as PushToken);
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
    const pruneIdem = this.ready && now - this.idemPrunedAt >= LIMITS.idempotencyMs;
    this.store.tx(() => {
      if (!this.ready) {
        for (const ddl of SCHEMA) this.store.exec(ddl);
        this.store.exec(SQL.setMeta, "schema_version", String(SCHEMA_VERSION));
        this.store.exec(SQL.setMeta, IDEM_PRUNED_AT, String(now));
      }
      for (const e of events) {
        this.store.exec(SQL.insertEvent, e.seq, e.at, e.type, JSON.stringify(e.payload));
      }
      if (idem !== null) {
        this.store.exec(SQL.upsertIdem, idem.key, idem.hash, JSON.stringify(idem.outcome), idem.at);
      }
      extra();
      if (due) this.snapshot(state, now);
      if (pruneIdem) {
        // Rows first run 24 h ago or more can't be replayed: checkRetry sees them as stale.
        this.store.exec(SQL.pruneIdem, now - LIMITS.idempotencyMs);
        this.store.exec(SQL.setMeta, IDEM_PRUNED_AT, String(now));
      }
    });
    // Only once the transaction has committed.
    if (!this.ready) this.idemPrunedAt = now;
    this.ready = true;
    if (due) this.snapSeq = state.seq;
    if (pruneIdem) this.idemPrunedAt = now;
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

  revokeInvitesBy(memberId: string): void {
    this.store.exec(SQL.revokeInvitesBy, memberId);
  }

  setPushToken(t: PushToken): void {
    this.store.exec(SQL.setMeta, PUSH_TOKEN, JSON.stringify(t));
  }

  dropPushToken(): void {
    this.store.exec(SQL.deleteMeta, PUSH_TOKEN);
  }

  private snapshot(state: RoomState, now: number): void {
    const parts = splitText(JSON.stringify(state), this.opts.snapshotPartUnits);
    this.store.exec(SQL.upsertSnapshot, state.seq, now, parts.length);
    for (const [i, data] of parts.entries()) this.store.exec(SQL.upsertSnapshotPart, i, data);
    this.store.exec(SQL.pruneSnapshotParts, parts.length);
    // Events the snapshot covers that are beyond the retained count or older
    // than the retained age. Event times never decrease, so the old ones are
    // a prefix of the log: find where it ends, then delete by key range.
    const [young] = this.store.exec(SQL.firstEventSince, now - this.opts.retainMs);
    const ageCut = young === undefined ? state.seq : n(young.seq) - 1;
    const cut = Math.min(state.seq, Math.max(state.seq - this.opts.retainEvents, ageCut));
    if (cut > 0) this.store.exec(SQL.pruneEventsThrough, cut);
    this.store.exec(SQL.pruneInvites, now);
  }
}
