// SPDX-License-Identifier: Apache-2.0
// The relay storage schema both relays share (ADR 0004, DESIGN §11), as plain
// SQL strings. Rules: no transaction control (a Durable Object refuses it; each
// relay wraps commits its own way), no secondary indexes (each indexed column
// costs an extra row written on Cloudflare), and ≤ 100 bound parameters.
//
// - events: the log. A command's events and its idem row commit together.
// - snapshot: the latest state's seq and time, and its JSON in snapshot_parts
//   (pieces of SNAPSHOT_PART_UNITS, since a row is capped at 8 MB (R5));
//   boot = snapshot + tail.
// - idem: (member or system) + command id → hash of the canonical command,
//   the outcome, and the first-run time (invariant 6, 24 h).
// - tokens: SHA-256 of each member token → member. Tokens are never stored.
// - invites: SHA-256 of each invite code, with expiry, uses and revocation.
// - meta: small key/value settings of the store itself, and the push token of
//   the merge slot (hashed too), of which there is at most one.
//
// Tables keyed by text are WITHOUT ROWID: in a rowid table a TEXT primary key
// is a second b-tree, and Cloudflare bills its entry as another row written
// (measured on workerd 1.20261216.1: 2 rows per insert, against 1).

export const SCHEMA_VERSION = 1;

export const SCHEMA: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, type TEXT NOT NULL, payload_json TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER NOT NULL, at INTEGER NOT NULL, parts INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS snapshot_parts (n INTEGER PRIMARY KEY, data TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS idem (key TEXT PRIMARY KEY, canon TEXT NOT NULL, outcome_json TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS tokens (hash TEXT PRIMARY KEY, member_id TEXT NOT NULL, created_at INTEGER NOT NULL) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS invites (id TEXT PRIMARY KEY, hash TEXT NOT NULL, role TEXT NOT NULL, expires_at INTEGER NOT NULL, uses_left INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, created_by TEXT NOT NULL) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID",
];

export const SQL = {
  /** Whether a table exists: a read, so probing a room that was never created writes nothing. */
  tableExists: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
  insertEvent: "INSERT INTO events (seq, at, type, payload_json) VALUES (?, ?, ?, ?)",
  /** Events after a seq, oldest first, at most `limit`. */
  selectEventsAfter:
    "SELECT seq, at, type, payload_json FROM events WHERE seq > ? ORDER BY seq LIMIT ?",
  /** The retained log's first seq (null when empty). MIN alone is a lookup; MIN and MAX together scan. */
  logFloor: "SELECT MIN(seq) AS lo FROM events",
  /**
   * The first event at or after a time. Event times never decrease (core's
   * clock clamp), so everything before it is older: it reads only those rows.
   */
  firstEventSince: "SELECT seq FROM events WHERE at >= ? ORDER BY seq LIMIT 1",
  /** A primary-key range: reads only the rows it deletes. */
  pruneEventsThrough: "DELETE FROM events WHERE seq <= ?",
  selectSnapshot: "SELECT seq, at, parts FROM snapshot WHERE id = 1",
  upsertSnapshot:
    "INSERT INTO snapshot (id, seq, at, parts) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET seq = excluded.seq, at = excluded.at, parts = excluded.parts",
  selectSnapshotParts: "SELECT n, data FROM snapshot_parts ORDER BY n",
  upsertSnapshotPart:
    "INSERT INTO snapshot_parts (n, data) VALUES (?, ?) ON CONFLICT (n) DO UPDATE SET data = excluded.data",
  /** Parts left over from a larger snapshot. */
  pruneSnapshotParts: "DELETE FROM snapshot_parts WHERE n >= ?",
  selectIdem: "SELECT canon, outcome_json, at FROM idem WHERE key = ?",
  upsertIdem:
    "INSERT INTO idem (key, canon, outcome_json, at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET canon = excluded.canon, outcome_json = excluded.outcome_json, at = excluded.at",
  /**
   * Drop entries first run at or before the cutoff (now − 24 h): no longer
   * fresh. A scan of the table (`at` has no index), so the relay runs it once a day.
   */
  pruneIdem: "DELETE FROM idem WHERE at <= ?",
  insertToken: "INSERT INTO tokens (hash, member_id, created_at) VALUES (?, ?, ?)",
  selectToken: "SELECT member_id FROM tokens WHERE hash = ?",
  insertInvite:
    "INSERT INTO invites (id, hash, role, expires_at, uses_left, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
  /** A scan, not an index: a room keeps at most a hundred invites. */
  selectInviteByHash:
    "SELECT id, role, expires_at, uses_left, revoked, created_by FROM invites WHERE hash = ?",
  selectInviteById:
    "SELECT id, role, expires_at, uses_left, revoked, created_by FROM invites WHERE id = ?",
  selectInvites:
    "SELECT id, role, expires_at, uses_left, revoked, created_at FROM invites ORDER BY created_at, id",
  /** Invites that can still be used at the given time. */
  countInvites:
    "SELECT COUNT(*) AS n FROM invites WHERE revoked = 0 AND uses_left > 0 AND expires_at > ?",
  useInvite: "UPDATE invites SET uses_left = uses_left - 1 WHERE id = ? AND uses_left > 0",
  revokeInvite: "UPDATE invites SET revoked = 1 WHERE id = ?",
  /** A revoked member's invites die with it, in the same commit. */
  revokeInvitesBy: "UPDATE invites SET revoked = 1 WHERE created_by = ? AND revoked = 0",
  /** Drop invites that can never be used again: expired (at or before ?), used up, or revoked. */
  pruneInvites: "DELETE FROM invites WHERE expires_at <= ? OR uses_left <= 0 OR revoked = 1",
  getMeta: "SELECT value FROM meta WHERE key = ?",
  setMeta:
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
  deleteMeta: "DELETE FROM meta WHERE key = ?",
} as const;

/**
 * UTF-16 units per stored snapshot part. Each unit is at most 3 UTF-8 bytes,
 * so a part stays under 1.5 MB: below the Durable Object's row limit (R5).
 */
export const SNAPSHOT_PART_UNITS = 500_000;

/**
 * Splits text into pieces of at most `max` UTF-16 units, never between the two
 * halves of a surrogate pair (SQLite would store a lone half as U+FFFD).
 */
export const splitText = (text: string, max: number): string[] => {
  if (max < 2) throw new Error("a part must hold at least two units");
  const out: string[] = [];
  let i = 0;
  do {
    let end = Math.min(i + max, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    out.push(text.slice(i, end));
    i = end;
  } while (i < text.length);
  return out;
};
