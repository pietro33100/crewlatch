// SPDX-License-Identifier: Apache-2.0
// `pnpm demo --clean` with the real `claude purge`, in a throwaway config that
// also holds real work and things that only look like a demo.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { repoKey } from "../../../local/src/repo.js";
import { type CleanOptions, clean, MARK, PID_FILE } from "../../demo/clean.js";
import { CLAUDE, VERSION } from "../support/claude.js";

let dir: string;
let config: string;
let temp: string;
let out: string[];
beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "crewlatch-clean-")));
  config = join(dir, "config");
  temp = join(dir, "T");
  for (const d of [config, temp]) mkdirSync(d);
  out = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

const projectsFile = (): string => join(config, ".claude.json");
const run = (o: Partial<CleanOptions> = {}): Promise<number> =>
  clean({
    config,
    projectsFile: projectsFile(),
    temps: [temp],
    claude: (args) =>
      spawnSync(CLAUDE, args, {
        env: { ...process.env, CLAUDE_CONFIG_DIR: config, DISABLE_AUTOUPDATER: "1" },
        stdio: "ignore",
      }).status === 0,
    claudeVersion: VERSION,
    out: (l) => out.push(l),
    ask: null,
    yes: false,
    dryRun: false,
    ...o,
  });

const encode = (p: string): string => p.replace(/[^a-zA-Z0-9]/g, "-");
/** What Claude Code and our plugin remember of a project. */
const remember = (paths: string[]): void => {
  const id = "11111111-1111-4111-8111-111111111111";
  const projects = Object.fromEntries(paths.map((p) => [p, { hasTrustDialogAccepted: true }]));
  writeFileSync(projectsFile(), JSON.stringify({ hasCompletedOnboarding: true, projects }));
  for (const p of paths) {
    const d = join(config, "projects", encode(p));
    mkdirSync(d, { recursive: true });
    const line = { type: "user", sessionId: id, cwd: p };
    writeFileSync(join(d, `${id}.jsonl`), `${JSON.stringify(line)}\n`);
  }
  const prompts = paths.map((p) => JSON.stringify({ display: `typed in ${p}`, project: p }));
  writeFileSync(join(config, "history.jsonl"), `${prompts.join("\n")}\n`);
};
const dataOf = (root: string): string =>
  join(config, "plugins", "data", "crewlatch-inline", "repos", repoKey(join(root, "a", ".git")));
const trusted = (): string[] =>
  Object.keys(JSON.parse(readFileSync(projectsFile(), "utf8")).projects).sort();

it("removes a demo's traces and nothing else", async () => {
  const demo = join(temp, "crewlatch-demo-Ab12Cd");
  const survivors = [
    join(dir, "work", "a"),
    join(temp, "crewlatch-demo-Ab12Cd", "ab"), // not one of its worktrees
    join(temp, "crewlatch-demo-Ab12Cd2", "a"),
    join(dir, "work", "crewlatch-demo-Zz99Zz", "a"), // not in a temporary folder
  ].sort();
  remember([join(demo, "a"), join(demo, "b"), ...survivors]);
  const marked = join(dir, "forgotten");
  const real = join(dir, "work");
  for (const r of [demo, marked, real]) mkdirSync(dataOf(r), { recursive: true });
  writeFileSync(join(dataOf(marked), MARK), "");
  const all = trusted();

  expect(await run({ dryRun: true })).toBe(0);
  expect(await run()).toBe(1); // nobody to ask, and no --yes
  expect(await run({ ask: async () => "" })).toBe(0);
  expect(await run({ claudeVersion: "2.1.352", yes: true })).toBe(1);
  expect(trusted()).toEqual(all);
  expect(existsSync(dataOf(demo))).toBe(true);

  expect(await run({ ask: async () => "y" })).toBe(0);
  expect(out.at(-1)).toBe("Done.");
  expect(trusted()).toEqual(survivors);
  expect(readdirSync(join(config, "projects")).sort()).toEqual(survivors.map(encode).sort());
  const history = readFileSync(join(config, "history.jsonl"), "utf8");
  expect(history.trim().split("\n").length).toBe(survivors.length);
  expect([demo, marked, real].map((r) => existsSync(dataOf(r)))).toEqual([false, false, true]);
  out = [];
  expect(await run({ yes: true })).toBe(0);
  expect(out).toContain("There's nothing of a demo's to remove.");
});

it("leaves a running demo alone, and takes the folder of one that crashed", async () => {
  const [running, crashed, unknown] = ["Runn1n", "Crash3", "Oldone"].map((s) =>
    join(temp, `crewlatch-demo-${s}`),
  ) as [string, string, string];
  for (const r of [running, crashed, unknown]) mkdirSync(join(r, "a"), { recursive: true });
  writeFileSync(join(running, PID_FILE), String(process.pid));
  writeFileSync(join(crashed, PID_FILE), String(2 ** 30));
  remember([running, crashed, unknown].map((r) => join(r, "a")));
  expect(await run({ yes: true })).toBe(0);
  expect([running, crashed, unknown].map((r) => existsSync(r))).toEqual([true, false, true]);
  expect(trusted()).toEqual([join(unknown, "a"), join(running, "a")].sort());
  expect(out.filter((l) => l.startsWith("Skipped:")).length).toBe(2);
});

it("finds a demo by its transcripts alone", async () => {
  const demo = join(temp, "crewlatch-demo-Only1t");
  remember([join(demo, "b"), join(dir, "work", "a")]);
  writeFileSync(projectsFile(), JSON.stringify({ projects: {} }));
  mkdirSync(join(config, "projects", "-elsewhere-crewlatch-demo-Lost12-a"));
  expect(await run({ yes: true })).toBe(0);
  expect(readdirSync(join(config, "projects")).sort()).toEqual(
    ["-elsewhere-crewlatch-demo-Lost12-a", encode(join(dir, "work", "a"))].sort(),
  );
  expect(out.join("\n")).toContain("Left alone: 1 transcript folder that may be a demo's");
});
