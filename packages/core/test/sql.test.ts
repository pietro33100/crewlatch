// SPDX-License-Identifier: Apache-2.0
// The shared relay schema (ADR 0004, DESIGN §11): it must run on both relays'
// SQLite, never control transactions itself (DOs refuse that), add no
// secondary indexes (billed as rows written) and bind ≤ 100 parameters.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { SCHEMA, SCHEMA_VERSION, SQL } from "../src/index.js";

const all = [...SCHEMA, ...Object.values(SQL)];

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
    expect(get(SQL.logBounds)).toEqual([{ lo: 1, hi: 5 }]);
    run(SQL.upsertSnapshot, 4, 40, '{"seq":4}');
    run(SQL.upsertSnapshot, 5, 50, '{"seq":5}');
    expect(get(SQL.selectSnapshot)).toEqual([{ seq: 5, at: 50, state_json: '{"seq":5}' }]);
    // Prune what's at or below seq 3 (count rule) or older than at 15 (age rule), never above 4.
    run(SQL.pruneEvents, 4, 3, 15);
    expect(get(SQL.logBounds)).toEqual([{ lo: 4, hi: 5 }]);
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
    expect(get(SQL.selectInviteByHash, "ih")).toMatchObject([{ id: "i_1", uses_left: 2 }]);
    run(SQL.useInvite, "i_1");
    run(SQL.revokeInvite, "i_1");
    expect(get(SQL.selectInvites)).toMatchObject([{ id: "i_1", uses_left: 1, revoked: 1 }]);
    run(SQL.pruneInvites, 1001);
    expect(get(SQL.selectInvites)).toEqual([]);
    run(SQL.setMeta, "schema", String(SCHEMA_VERSION));
    run(SQL.setMeta, "schema", "2");
    expect(get(SQL.getMeta, "schema")).toEqual([{ value: "2" }]);
    db.close();
  });
});
