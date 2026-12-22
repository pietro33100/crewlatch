// SPDX-License-Identifier: Apache-2.0
// Writes this Claude Code version into compat.json, so `crewlatch doctor` can
// trust it without a probe. Only after a contract run in which every test
// passed and U1 to U4 were each proved; never from a filtered run.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Reporter, TestModule } from "vitest/node";
import type { Behaviour } from "../../../local/src/data.js";

export type Proved = Behaviour;
/** All of them: the compiler minds if one is missing. (vitest loads this file without our aliases.) */
const EACH: Readonly<Record<Proved, true>> = { u1: true, u2: true, u3: true, u4: true };
declare module "vitest" {
  interface TaskMeta {
    /** The behaviours this test proves, if it passes, and on which Claude Code. */
    proves?: { version: string; what: Proved[] };
  }
}

export class Recorder implements Reporter {
  constructor(private readonly plugin: string) {}

  onTestRunEnd(
    modules: ReadonlyArray<TestModule>,
    errors: ReadonlyArray<unknown>,
    reason: "passed" | "interrupted" | "failed",
  ): void {
    if (reason !== "passed" || errors.length > 0) return;
    const proved = new Set<Proved>();
    const versions = new Set<string>();
    for (const m of modules) {
      for (const t of m.children.allTests("passed")) {
        const p = t.meta().proves;
        if (p === undefined) continue;
        versions.add(p.version);
        for (const u of p.what) proved.add(u);
      }
    }
    const [version, another] = versions;
    if (proved.size < Object.keys(EACH).length || version === undefined || another !== undefined)
      return;
    const path = join(this.plugin, "compat.json");
    const compat = JSON.parse(readFileSync(path, "utf8")) as {
      passed: Record<string, Record<string, string>>;
    };
    if (compat.passed[version]?.[process.platform] !== undefined) return;
    const day = new Date().toISOString().slice(0, 10);
    compat.passed[version] = { ...compat.passed[version], [process.platform]: day };
    writeFileSync(path, `${JSON.stringify(compat, null, 2)}\n`);
    console.log(`Recorded Claude Code ${version} on ${process.platform} in compat.json.`);
  }
}
