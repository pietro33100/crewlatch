// SPDX-License-Identifier: Apache-2.0
// The engine is host-neutral (ADR 0010): everything about time, randomness,
// hashing, storage and sockets comes through Host, so the Durable Object and
// Phase 7's Node relay can both run it, and tests can control all of it.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(import.meta.dirname, "..", "..", "src", "engine");
const FORBIDDEN: Array<[string, RegExp]> = [
  ["cloudflare: imports", /from\s+["']cloudflare:/],
  ["node: imports", /from\s+["']node:/],
  ["Date.now", /Date\.now/],
  ["new Date()", /new\s+Date\s*\(\s*\)/],
  ["performance", /\bperformance\./],
  ["Math.random", /Math\.random/],
  ["crypto", /\bcrypto\./],
  ["process", /\bprocess\./],
  ["timers", /\b(setTimeout|setInterval|setImmediate)\s*\(/],
  ["fetch", /\bfetch\s*\(/],
  ["eval", /\beval\s*\(|\bnew\s+Function\b/],
  ["dynamic import", /\bimport\s*\(/],
];

describe("the engine is host-neutral", () => {
  const files = readdirSync(DIR).filter((f) => f.endsWith(".ts"));
  it("has its files", () => {
    expect(files).toEqual(
      expect.arrayContaining([
        "engine.ts",
        "host.ts",
        "http.ts",
        "ids.ts",
        "limits.ts",
        "outbox.ts",
      ]),
    );
  });
  it.each(files)("%s uses no runtime globals", (f) => {
    const text = readFileSync(join(DIR, f), "utf8");
    expect(text.startsWith("// SPDX-License-Identifier: Apache-2.0")).toBe(true);
    for (const [what, re] of FORBIDDEN) expect(re.test(text), `${what} in ${f}`).toBe(false);
    for (const m of text.matchAll(/from\s+["']([^"']+)["']/g)) {
      const spec = m[1] as string;
      expect(spec === "@crewlatch/core" || spec.startsWith("./"), `${spec} in ${f}`).toBe(true);
    }
  });
});
