// SPDX-License-Identifier: Apache-2.0
// The shared relay schema (ADR 0004, DESIGN §11): it must run on both relays'
// SQLite, never control transactions itself (DOs refuse that), add no
// secondary indexes (billed as rows written) and bind ≤ 100 parameters.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { SCHEMA, SCHEMA_VERSION, SNAPSHOT_PART_UNITS, SQL, splitText } from "../src/index.js";

const all = [...SCHEMA, ...Object.values(SQL)];

/** No lone surrogate halves: the text survives a round trip through UTF-8. */
const wellFormed = (t: string): boolean =>
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(t);

describe("relay SQL", () => {
  it("has no transaction control and no secondary indexes", () => {
    for (const s of all) {
      expect(s, s).not.toMatch(/\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|TRANSACTION)\b/i);
      expect(s, s).not.toMatch(/\bCREATE\s+(UNIQUE\s+)?INDEX\b/i);
      expect(s, s).not.toMatch(/\bUNIQUE\b/i);
      expect((s.match(/\?/g) ?? []).length, s).toBeLessThanOrEqual(100);
      expect(s.length).toBeLessThan(100_000);
    }
  });

  it("keys text-keyed tables WITHOUT ROWID: one billed row per insert, not two", () => {
    for (const s of SCHEMA) {
      const textKey = /\(\w+ TEXT PRIMARY KEY/.test(s);
      expect(/WITHOUT ROWID$/.test(s), s).toBe(textKey);
    }
  });

  it("each DDL statement is one statement, and the schema can run twice", () => {
    const db = new DatabaseSync(":memory:");
    for (let i = 0; i < 2; i++) for (const s of SCHEMA) db.exec(s);
    for (const s of SCHEMA) expect(s.trim().replace(/;$/, "")).not.toContain(";");
    for (const s of Object.values(SQL)) expect(() => db.prepare(s), s).not.toThrow();
    db.close();
  });

  it("round-trips events, the snapshot, idem rows, tokens, invites and meta", () => {
    const db = new DatabaseSync(":memory:");
    for (const s of SCHEMA) db.exec(s);
    const run = (sql: string, ...p: Array<string | number>) => db.prepare(sql).run(...p);
    const get = (sql: string, ...p: Array<string | number>) => db.prepare(sql).all(...p);
    for (let seq = 1; seq <= 5; seq++) run(SQL.insertEvent, seq, seq * 10, "x", "{}");
    expect(get(SQL.selectEventsAfter, 3, 10).map((r) => r.seq)).toEqual([4, 5]);
    expect(get(SQL.logFloor)).toEqual([{ lo: 1 }]);
    // Event times never decrease, so "older than" is a prefix of the log.
    expect(get(SQL.firstEventSince, 25)).toEqual([{ seq: 3 }]);
    expect(get(SQL.firstEventSince, 51)).toEqual([]);
    run(SQL.pruneEventsThrough, 3);
    expect(get(SQL.logFloor)).toEqual([{ lo: 4 }]);
    run(SQL.upsertSnapshot, 4, 40, 3);
    for (const [n, d] of ["a", "b", "c"].entries()) run(SQL.upsertSnapshotPart, n, d);
    run(SQL.upsertSnapshot, 5, 50, 2);
    run(SQL.upsertSnapshotPart, 0, "x");
    run(SQL.upsertSnapshotPart, 1, "y");
    run(SQL.pruneSnapshotParts, 2);
    expect(get(SQL.selectSnapshot)).toEqual([{ seq: 5, at: 50, parts: 2 }]);
    expect(get(SQL.selectSnapshotParts)).toEqual([
      { n: 0, data: "x" },
      { n: 1, data: "y" },
    ]);
    run(SQL.upsertIdem, "m:m1|c1", "h1", '{"ok":true}', 100);
    run(SQL.upsertIdem, "m:m1|c1", "h2", '{"ok":false}', 200);
    expect(get(SQL.selectIdem, "m:m1|c1")).toEqual([
      { canon: "h2", outcome_json: '{"ok":false}', at: 200 },
    ]);
    run(SQL.pruneIdem, 200);
    expect(get(SQL.selectIdem, "m:m1|c1")).toEqual([]);
    run(SQL.insertToken, "hash1", "m1", 1);
    expect(get(SQL.selectToken, "hash1")).toEqual([{ member_id: "m1" }]);
    run(SQL.insertInvite, "i_1", "ih", "member", 1000, 2, 1, "m1");
    run(SQL.insertInvite, "i_2", "ih2", "admin", 1000, 2, 1, "m2");
    expect(get(SQL.selectInviteByHash, "ih")).toMatchObject([
      { id: "i_1", uses_left: 2, created_by: "m1" },
    ]);
    run(SQL.useInvite, "i_1");
    run(SQL.revokeInvitesBy, "m2");
    expect(get(SQL.selectInviteById, "i_2")).toMatchObject([{ revoked: 1, created_by: "m2" }]);
    run(SQL.revokeInvite, "i_1");
    expect(get(SQL.selectInvites)).toMatchObject([
      { id: "i_1", uses_left: 1, revoked: 1 },
      { id: "i_2", revoked: 1 },
    ]);
    run(SQL.pruneInvites, 1001);
    expect(get(SQL.selectInvites)).toEqual([]);
    run(SQL.setMeta, "schema", String(SCHEMA_VERSION));
    run(SQL.setMeta, "schema", "2");
    expect(get(SQL.getMeta, "schema")).toEqual([{ value: "2" }]);
    db.close();
  });

  it("finds the log floor, the idem row and the token through a key, not a scan", () => {
    // Rows read are billed: these run on every resume and every snapshot.
    const db = new DatabaseSync(":memory:");
    for (const s of SCHEMA) db.exec(s);
    const plan = (sql: string) =>
      db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...Array((sql.match(/\?/g) ?? []).length).fill(1))
        .map((r) => String(r.detail))
        .join("; ");
    // MIN alone is a b-tree lookup; with MAX beside it, SQLite scans the table.
    expect(plan(SQL.logFloor)).toBe("SEARCH events");
    expect(plan(SQL.pruneEventsThrough)).toMatch(/SEARCH events USING INTEGER PRIMARY KEY/);
    expect(plan(SQL.selectEventsAfter)).toMatch(/SEARCH events USING INTEGER PRIMARY KEY/);
    expect(plan(SQL.selectIdem)).toMatch(/SEARCH idem USING PRIMARY KEY/);
    expect(plan(SQL.selectToken)).toMatch(/SEARCH tokens USING PRIMARY KEY/);
    db.close();
  });

  it("splits text into parts that never break a surrogate pair", () => {
    expect(splitText("abcdef", 4)).toEqual(["abcd", "ef"]);
    expect(splitText("abcd", 4)).toEqual(["abcd"]);
    expect(splitText("", 4)).toEqual([""]);
    // "a😀b": the emoji is two UTF-16 units; a cut at 2 would split it.
    const emoji = "a\u{1F600}b";
    const parts = splitText(emoji, 2);
    expect(parts).toEqual(["a", "\u{1F600}", "b"]);
    for (const p of parts) expect(wellFormed(p)).toBe(true);
    const long = "x\u{1F600}".repeat(1000);
    for (const max of [2, 3, 7, 64]) {
      const ps = splitText(long, max);
      expect(ps.join("")).toBe(long);
      for (const p of ps) {
        expect(p.length).toBeLessThanOrEqual(max);
        expect(wellFormed(p)).toBe(true);
      }
    }
    expect(() => splitText("ab", 1)).toThrow();
    // A part is at most 3 UTF-8 bytes per unit: well under the 2 MB row limit.
    expect(SNAPSHOT_PART_UNITS * 3).toBeLessThan(2_000_000);
  });
});
