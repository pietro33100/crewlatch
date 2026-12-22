// SPDX-License-Identifier: Apache-2.0
// The command people run, end to end: the bundled `crewlatch doctor`, probing
// the real Claude Code with the plugin it ships in.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { CLAUDE, INTERACTIVE } from "../support/claude.js";
import { brokenPlugin, PLUGIN, removeBrokenPlugins } from "../support/plugins.js";

const homes: string[] = [];
afterAll(() => {
  removeBrokenPlugins();
  for (const h of homes) rmSync(h, { recursive: true, force: true, maxRetries: 5 });
});

const doctor = async (plugin: string): Promise<{ code: number | null; out: string }> => {
  const home = mkdtempSync(join(tmpdir(), "crewlatch-home-"));
  homes.push(home);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CREWLATCH_CLAUDE: CLAUDE,
    PATH: [dirname(process.execPath), process.env.PATH ?? process.env.Path].join(delimiter),
  };
  delete env.CLAUDE_CONFIG_DIR;
  const c = spawn(process.execPath, [join(plugin, "dist", "cli.js"), "doctor", "--probe"], {
    cwd: home,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  for (const s of [c.stdout, c.stderr]) s.on("data", (d) => (out += String(d)));
  const code = await new Promise<number | null>((resolve) => c.once("close", resolve));
  return { code, out };
};

describe.concurrent("crewlatch doctor, for real", () => {
  it("passes this Claude Code, or says plainly what it couldn't check", async () => {
    const { code, out } = await doctor(PLUGIN);
    expect(out).toContain("PASS  U1");
    expect(out).toContain("PASS  U3");
    expect(out).toContain(INTERACTIVE ? "PASS  U2" : "NOT CHECKED  U2");
    expect(out).toContain(INTERACTIVE ? "PASS  U4" : "NOT CHECKED  U4");
    expect(code).toBe(INTERACTIVE ? 0 : 2);
  });

  it("exits 1 with a banner when hooks don't reach the plugin", async () => {
    const { code, out } = await doctor(brokenPlugin("u1"));
    expect(code).toBe(1);
    expect(out).toContain("FAIL  U1");
    expect(out).toContain("CREWLATCH IS NOT WORKING PROPERLY");
    expect(out).toContain("NOT BEING CHECKED");
  });
});
