// SPDX-License-Identifier: Apache-2.0
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { covers, overlaps, parsePattern } from "../src/index.js";
import { PATTERNS } from "./arb.js";
import { numRuns } from "./helpers.js";

const ok = (s: string) => {
  const r = parsePattern(s);
  if (!r.ok) throw new Error(`expected ${JSON.stringify(s)} to parse: ${r.reason}`);
  return r.value;
};

describe("parsePattern", () => {
  it.each([
    ["src/a.ts", "src/a.ts"],
    ["src/**", "src/**"],
    ["./src//a.ts", "src/a.ts"],
    ["././src/a.ts", "src/a.ts"],
    ["src\\auth\\login.ts", "src/auth/login.ts"],
    ["src\\auth\\**", "src/auth/**"],
    ["e\u0301.ts", "\u00e9.ts"],
    ["a/b/c/**", "a/b/c/**"],
    [".github/workflows/ci.yml", ".github/workflows/ci.yml"],
    // A14: brackets and parentheses are literal, for framework route files.
    ["app/[id]/page.tsx", "app/[id]/page.tsx"],
    ["app/[...slug]/page.tsx", "app/[...slug]/page.tsx"],
    ["app/[[...slug]]/page.tsx", "app/[[...slug]]/page.tsx"],
    ["app/(marketing)/about/page.tsx", "app/(marketing)/about/page.tsx"],
    ["src/routes/[slug]/+page.svelte", "src/routes/[slug]/+page.svelte"],
    ["pages/[id].vue", "pages/[id].vue"],
    ["app/[id]/**", "app/[id]/**"],
    ["app/(group)/**", "app/(group)/**"],
    ["src/[ab].ts", "src/[ab].ts"],
  ])("accepts %j as %j", (input, out) => {
    expect(ok(input)).toBe(out);
  });

  it.each([
    "",
    "/abs/path",
    "C:\\x\\y",
    "C:/x",
    "c:x",
    "\\\\server\\share",
    "../x",
    "a/../b",
    "a/..",
    "a/./b",
    ".",
    "./",
    "a/",
    "**",
    "src/*.ts",
    "src/a?.ts",
    "src/{a,b}.ts",
    "src/{a}.ts",
    "src/a}.ts",
    "app/{x}/**",
    "!src/a.ts",
    "src/a!.ts",
    "src/**/x.ts",
    "src/**/**",
    "a\u0000b",
    "a\nb",
    "x".repeat(600),
  ])("rejects %j", (input) => {
    const r = parsePattern(input);
    expect(r.ok).toBe(false);
  });

  it.each([
    ["src/{a,b}.ts", "braces aren't supported; list each path as its own pattern"],
    ["app/{x}/**", "braces aren't supported; list each path as its own pattern"],
    ["src/*.ts", "wildcards aren't supported; use an exact path or dir/**"],
    ["src/**/x.ts", "wildcards aren't supported; use an exact path or dir/**"],
    ["src/a?.ts", "wildcards aren't supported; use an exact path or dir/**"],
    ["!src/a.ts", "negation (!) isn't supported"],
  ])("explains why %j is refused", (input, reason) => {
    expect(parsePattern(input)).toEqual({ ok: false, reason });
  });

  it("normalization is idempotent", async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 30 }), (s) => {
        const r = parsePattern(s);
        if (r.ok) expect(parsePattern(r.value)).toEqual(r);
      }),
      { numRuns: numRuns(500) },
    );
  });
});

describe("overlaps and covers", () => {
  const cs = { caseInsensitive: false };
  const ci = { caseInsensitive: true };
  it.each([
    // A14: brackets and parentheses match only themselves.
    ["app/[id]/**", "app/[id]/page.tsx", true],
    ["app/[id]/**", "app/x/page.tsx", false],
    ["src/[ab].ts", "src/a.ts", false],
    ["src/[ab].ts", "src/[ab].ts", true],
    ["app/(group)/**", "app/(group)/a/page.tsx", true],
    ["app/(group)/**", "app/a/page.tsx", false],
    ["src/a.ts", "src/a.ts", true],
    ["src/a.ts", "src/b.ts", false],
    ["src/**", "src/a.ts", true],
    ["src/**", "src/deep/a.ts", true],
    ["src/**", "src", false],
    ["src/**", "srcx/a.ts", false],
    ["src/**", "src/a/**", true],
    ["src/a/**", "src/b/**", false],
    ["src/a/**", "src/ab/**", false],
    ["src/A/x.ts", "src/a/x.ts", false],
  ])("case-sensitive %s vs %s → %s", (a, b, want) => {
    expect(overlaps(a, b, cs)).toBe(want);
    expect(overlaps(b, a, cs)).toBe(want);
  });

  it.each([
    ["src/A/x.ts", "src/a/x.ts", true],
    ["SRC/**", "src/a.ts", true],
    ["Src/**", "src/b/**", true],
    ["src/a/**", "src/B/**", false],
  ])("case-insensitive %s vs %s → %s", (a, b, want) => {
    expect(overlaps(a, b, ci)).toBe(want);
  });

  it("covers: a prefix covers descendants only", () => {
    expect(covers("src/**", "src/a.ts", cs)).toBe(true);
    expect(covers("src/**", "src", cs)).toBe(false);
    expect(covers("src/a.ts", "src/a.ts", cs)).toBe(true);
    expect(covers("src/a.ts", "SRC/A.TS", ci)).toBe(true);
    expect(covers("src/a.ts", "SRC/A.TS", cs)).toBe(false);
  });

  it("overlap is symmetric and reflexive over the pool", async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom(...PATTERNS),
        fc.constantFrom(...PATTERNS),
        fc.boolean(),
        (a, b, c) => {
          const o = { caseInsensitive: c };
          expect(overlaps(a, b, o)).toBe(overlaps(b, a, o));
          expect(overlaps(a, a, o)).toBe(true);
        },
      ),
      { numRuns: numRuns() },
    );
  });

  it("case-insensitive overlap is implied by case-sensitive overlap", async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...PATTERNS), fc.constantFrom(...PATTERNS), (a, b) => {
        if (overlaps(a, b, cs)) expect(overlaps(a, b, ci)).toBe(true);
      }),
      { numRuns: numRuns() },
    );
  });
});
