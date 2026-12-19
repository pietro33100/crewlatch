// SPDX-License-Identifier: Apache-2.0
// Invariant 9 (execution side) and determinism: core has no I/O, no clock, no
// randomness and no way to execute code. This scans the source.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "src");
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });

const FORBIDDEN: Array<[string, RegExp]> = [
  ["node: imports", /from\s+["']node:/],
  [
    "bare Node builtins",
    /from\s+["'](fs|path|os|child_process|net|http|https|crypto|worker_threads|vm)["']/,
  ],
  ["child_process", /child_process/],
  ["eval", /\beval\s*\(/],
  ["Function constructor", /\bnew\s+Function\b|\bFunction\s*\(/],
  ["Date.now", /Date\.now/],
  ["new Date()", /new\s+Date\s*\(\s*\)/],
  ["Math.random", /Math\.random/],
  ["process", /\bprocess\./],
  ["dynamic import", /\bimport\s*\(/],
  ["require", /\brequire\s*\(/],
  ["timers", /\b(setTimeout|setInterval|setImmediate)\s*\(/],
  ["fetch", /\bfetch\s*\(/],
  ["globalThis", /globalThis/],
];

describe("core is pure", () => {
  const all = files(SRC);
  it("has source files", () => {
    expect(all.length).toBeGreaterThan(5);
  });
  it.each(all.map((f) => [f.slice(SRC.length + 1), f]))(
    "%s has no forbidden constructs",
    (_name, f) => {
      const text = readFileSync(f, "utf8");
      for (const [what, re] of FORBIDDEN) {
        expect(re.test(text), `${what} in ${f}`).toBe(false);
      }
    },
  );
  it("only imports zod and its own modules", () => {
    for (const f of all) {
      const text = readFileSync(f, "utf8");
      for (const m of text.matchAll(/from\s+["']([^"']+)["']/g)) {
        const spec = m[1] as string;
        expect(
          spec === "zod" || spec.startsWith("./") || spec.startsWith("../"),
          `${spec} in ${f}`,
        ).toBe(true);
      }
    }
  });
  it("every file carries the SPDX header", () => {
    for (const f of all) {
      expect(readFileSync(f, "utf8").startsWith("// SPDX-License-Identifier: Apache-2.0"), f).toBe(
        true,
      );
    }
  });
});
