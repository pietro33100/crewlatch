// SPDX-License-Identifier: Apache-2.0
// Writes this Claude Code version into compat.json, so `crewlatch doctor` can
// trust it without a probe. Only after a contract run in which every test
// passed and U1, U2 and U3 were each proved; never from a filtered run.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Reporter, TestModule } from "vitest/node";

export type Proved = "u1" | "u2" | "u3";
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
    if (proved.size < 3 || version === undefined || another !== undefined) return;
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
