// SPDX-License-Identifier: Apache-2.0
// The engine's Store on node:sqlite (ADR 0004): one database file per room.
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { Row, SqlValue, Store } from "../../relay-cloudflare/src/engine/host.js";

/** SQLite's primary result codes for a disk or a file that can't be trusted any more. */
const UNSOUND = new Set([10 /* IOERR */, 11 /* CORRUPT */, 26 /* NOTADB */]);

const sqliteCode = (e: unknown): number | null => {
  const c = (e as { errcode?: unknown } | null)?.errcode;
  return typeof c === "number" ? c & 0xff : null;
};

export class NodeStore implements Store {
  private written = 0;
  private read = 0;
  private depth = 0;
  private bad = false;
  /** The engine's statements are a fixed set, so this stays small. */
  private readonly statements = new Map<string, StatementSync>();

  constructor(readonly db: DatabaseSync = new DatabaseSync(":memory:")) {}

  /**
   * A room's file. WAL, and FULL so that each commit is on disk before anyone
   * hears of it: with NORMAL a power cut could take back what was acknowledged.
   * On macOS that takes fullfsync too (3 ms a commit): a plain fsync there
   * leaves it in the drive's cache. Elsewhere the setting does nothing.
   */
  static open(path: string): NodeStore {
    const db = new DatabaseSync(path, { timeout: 1_000 });
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA fullfsync = ON;");
      return new NodeStore(db);
    } catch (e) {
      db.close();
      throw e;
    }
  }

  /** True once the disk has failed a write: what is in memory may not be what is on it. */
  get unsound(): boolean {
    return this.bad;
  }

  exec(sql: string, ...params: SqlValue[]): Row[] {
    let st = this.statements.get(sql);
    if (st === undefined) {
      st = this.db.prepare(sql);
      this.statements.set(sql, st);
    }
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
    this.depth += 1;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      const code = sqliteCode(e);
      if (code !== null && UNSOUND.has(code)) this.bad = true;
      // SQLite has already rolled back after some errors, such as a full disk.
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw e;
    } finally {
      this.depth -= 1;
    }
  }

  rowsWritten(): number {
    return this.written;
  }

  /** Rows returned (node:sqlite doesn't count rows scanned; workerd's cursors do). */
  rowsRead(): number {
    return this.read;
  }

  close(): void {
    this.statements.clear();
    if (this.db.isOpen) this.db.close();
  }
}
