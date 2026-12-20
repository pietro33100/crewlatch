// SPDX-License-Identifier: Apache-2.0
// Reference models (ADR 0007): pattern relations are checked against brute
// force over every path of a small generated alphabet, and the lease index is
// checked against a naive scan of every lease.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  covers,
  emptyState,
  type Lease,
  overlappingLeases,
  overlaps,
  type RoomState,
  within,
} from "../src/index.js";
import { numRuns } from "./helpers.js";

// "a" and "A" collide when folding case; "ab" shares a prefix with "a" as text
// but not as a path segment; "[a]" and "(a)" are literal (A14), so they must
// never match "a".
const ALPHABET = ["a", "A", "ab", "[a]", "(a)"];

/** Every path of 1 to `depth` segments. */
const allPaths = (depth: number): string[] => {
  let level = [...ALPHABET];
  const out = [...level];
  for (let d = 2; d <= depth; d++) {
    level = level.flatMap((p) => ALPHABET.map((s) => `${p}/${s}`));
    out.push(...level);
  }
  return out;
};

// Patterns have bases of at most 3 segments, so depth 4 holds a witness path
// for every pattern and for every overlap.
const UNIVERSE = allPaths(4);

const baseArb = fc
  .array(fc.constantFrom(...ALPHABET), { minLength: 1, maxLength: 3 })
  .map((segs) => segs.join("/"));
const patternArb = fc
  .tuple(baseArb, fc.boolean())
  .map(([base, prefix]) => (prefix ? `${base}/**` : base));

/** The set of paths a pattern names, by definition (spec §5). */
const matches = (pattern: string, path: string, ci: boolean): boolean => {
  const fold = (x: string) => (ci ? x.toLowerCase() : x);
  const p = fold(pattern);
  const q = fold(path);
  return p.endsWith("/**") ? q.startsWith(p.slice(0, -2)) : q === p;
};
const named = (pattern: string, ci: boolean): string[] =>
  UNIVERSE.filter((u) => matches(pattern, u, ci));

describe("pattern relations match the set model", () => {
  it("overlaps(a, b) iff some path is named by both", async () => {
    await fc.assert(
      fc.property(patternArb, patternArb, fc.boolean(), (a, b, ci) => {
        const ref = named(a, ci).some((u) => matches(b, u, ci));
        expect(overlaps(a, b, { caseInsensitive: ci })).toBe(ref);
      }),
      { numRuns: numRuns(500) },
    );
  });

  it("covers(p, path) iff the pattern names the path", async () => {
    await fc.assert(
      fc.property(patternArb, baseArb, fc.boolean(), (p, path, ci) => {
        expect(covers(p, path, { caseInsensitive: ci })).toBe(matches(p, path, ci));
      }),
      { numRuns: numRuns(500) },
    );
  });

  it("within(inner, outer) iff every path inner names, outer names too", async () => {
    await fc.assert(
      fc.property(patternArb, patternArb, fc.boolean(), (inner, outer, ci) => {
        const ref = named(inner, ci).every((u) => matches(outer, u, ci));
        expect(within(inner, outer, { caseInsensitive: ci })).toBe(ref);
      }),
      { numRuns: numRuns(500) },
    );
  });
});

const leaseArb = fc.record({
  holder: fc.constantFrom("a1", "a2", "a3"),
  mode: fc.constantFrom("exclusive" as const, "shared" as const),
  patterns: fc.uniqueArray(patternArb, { minLength: 1, maxLength: 4 }),
  expires_at: fc.integer({ min: 0, max: 10 }),
});

const stateWith = (base: RoomState, leases: Lease[], ci: boolean, seq: number): RoomState => ({
  ...base,
  seq,
  settings: { ...base.settings, case_insensitive: ci },
  leases: Object.fromEntries(leases.map((l) => [l.id, l])),
});

const naive = (s: RoomState, patterns: string[], now: number): string[] =>
  Object.values(s.leases)
    .filter(
      (l) =>
        l.expires_at > now &&
        l.patterns.some((q) =>
          patterns.some((p) => overlaps(p, q, { caseInsensitive: s.settings.case_insensitive })),
        ),
    )
    .map((l) => l.id)
    .sort();

describe("the lease index matches a naive scan", () => {
  it("as leases are added, replaced and removed, and as states alternate", async () => {
    await fc.assert(
      fc.property(
        fc.array(
          fc.record({
            // Which earlier state to start from: the index must cope with going back.
            from: fc.nat(),
            add: fc.array(leaseArb, { maxLength: 4 }),
            drop: fc.array(fc.nat(), { maxLength: 2 }),
            ci: fc.boolean(),
            query: fc.uniqueArray(patternArb, { minLength: 1, maxLength: 3 }),
            now: fc.integer({ min: 0, max: 10 }),
            // Rooms share the cache; 20 of them overflow it.
            room: fc.constantFrom("r1", "r2", ...Array.from({ length: 18 }, (_, i) => `x${i}`)),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        (steps) => {
          const states: RoomState[] = [emptyState()];
          let n = 0;
          for (const step of steps) {
            const prev = states[step.from % states.length] as RoomState;
            const kept = Object.values(prev.leases).filter((_, i) => !step.drop.includes(i));
            const added = step.add.map((l): Lease => {
              n += 1;
              // Reuse an id now and then, so an id can point at a different lease object.
              const id = n % 3 === 0 && kept.length > 0 ? (kept[0] as Lease).id : `L${n}`;
              return { ...l, id, task: null, acquired_at: 0, auto: false };
            });
            const byId = new Map([...kept, ...added].map((l) => [l.id, l]));
            const s = { ...stateWith(prev, [...byId.values()], step.ci, n), room_id: step.room };
            states.push(s);
            const got = overlappingLeases(s, step.query, step.now).map((l) => l.id);
            expect(got).toEqual(naive(s, step.query, step.now));
          }
        },
      ),
      { numRuns: numRuns(300) },
    );
  });
});
