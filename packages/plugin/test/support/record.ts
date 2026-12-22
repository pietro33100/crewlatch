// SPDX-License-Identifier: Apache-2.0
// Writes this Claude Code version into compat.json once U1, U2 and U3 have all
// passed on it, so `crewlatch doctor` can trust it without a probe.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "./claude.js";
import { PLUGIN } from "./plugins.js";

const PARTS = ["u1", "u2", "u3"] as const;
const dir = join(PLUGIN, "dist", ".passed");
const mark = (p: string): string => join(dir, `${VERSION}-${p}`);

/** Test files run in separate processes, so each leaves a mark; the last one writes. */
export const recordPass = (part: (typeof PARTS)[number]): void => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(mark(part), "");
  if (!PARTS.every((p) => existsSync(mark(p)))) return;
  const path = join(PLUGIN, "compat.json");
  const compat = JSON.parse(readFileSync(path, "utf8")) as {
    passed: Record<string, Record<string, string>>;
  };
  const day = new Date().toISOString().slice(0, 10);
  compat.passed[VERSION] = { ...compat.passed[VERSION], [process.platform]: day };
  writeFileSync(path, `${JSON.stringify(compat, null, 2)}\n`);
  rmSync(dir, { recursive: true, force: true });
};
