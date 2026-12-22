// SPDX-License-Identifier: Apache-2.0
// Makes the branch of a task that was just claimed (spec §9, ADR 0013). It never
// switches to it, and never touches a branch that exists: the working tree is
// Claude's to change, under its user's permission rules.
//
// Git runs beside the hooks, which have edits to answer for, so all of it is
// asynchronous. A fetch may want a password. Nobody would see it ask, and it
// would take over the person's terminal, so it gets no terminal and no prompt.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { isBranchName } from "./git.js";
import type { RepoRoot } from "./repo.js";

export interface BranchAsk {
  branch: string;
  integration: string;
  /** How long origin may take. */
  fetchMs?: number;
}

/** `fresh`: origin was asked just now, or there is none to ask. */
export type TaskBranch =
  | { kind: "made"; from: string; fresh: boolean }
  /** `behind`: origin has commits on it that it lacks. */
  | { kind: "here"; current: boolean; behind: boolean; fresh: boolean }
  | { kind: "failed" };

const FETCH_MS = 10_000;
/** Everything else reads and writes a few small files. */
const LOCAL_MS = 5_000;

const QUIET = [
  ...["-c", "core.hooksPath=/dev/null"],
  ...["-c", "gc.auto=0"],
  ...["-c", "maintenance.auto=false"],
];

/** Ours, without what would point git at another repo, and with nobody to ask. */
const gitEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[k];
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    SSH_ASKPASS_REQUIRE: "never",
  };
};

const windows = process.platform === "win32";

/** Ends git and whatever it started, such as ssh. */
const end = (pid: number): void => {
  try {
    if (windows) {
      const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
      spawn(taskkill, ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
        .on("error", () => {})
        .unref();
    } else process.kill(-pid, "SIGTERM");
  } catch {
    // It has ended by itself.
  }
};

/** What git printed, or null if it failed or took too long. */
const run = (cwd: string, args: readonly string[], ms = LOCAL_MS): Promise<string | null> =>
  new Promise((resolve) => {
    let out = "";
    const child = spawn("git", [...QUIET, ...args], {
      cwd,
      env: gitEnv(),
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      detached: !windows, // a session of its own, which has no terminal
    });
    const timer = setTimeout(() => {
      if (child.pid !== undefined) end(child.pid);
      resolve(null);
    }, ms);
    const done = (value: string | null): void => {
      clearTimeout(timer);
      resolve(value);
    };
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString("utf8");
    });
    child.once("error", () => done(null));
    child.once("close", (code) => done(code === 0 ? out.trim() : null));
  });

export const prepareBranch = async (repo: RepoRoot, ask: BranchAsk): Promise<TaskBranch> => {
  const { branch, integration } = ask;
  if (!isBranchName(branch) || !isBranchName(integration)) return { kind: "failed" };
  const git = (...args: string[]): Promise<string | null> => run(repo.root, args);
  const commit = (ref: string): Promise<string | null> =>
    git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
  const contains = async (whole: string, part: string): Promise<boolean> =>
    (await git("merge-base", "--is-ancestor", part, whole)) !== null;

  let fresh = true;
  if ((await git("remote", "get-url", "origin")) !== null) {
    // A name with a * may match nothing, where a missing plain one fails the whole fetch.
    const spec = (b: string): string => `+refs/heads/${b}*:refs/remotes/origin/${b}*`;
    const fetch = ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head"];
    const args = [...fetch, "--no-recurse-submodules", "origin", spec(integration), spec(branch)];
    fresh = (await run(repo.root, args, ask.fetchMs ?? FETCH_MS)) !== null;
  }
  const [mine, pushed, shared, local] = await Promise.all([
    commit(`refs/heads/${branch}`),
    commit(`refs/remotes/origin/${branch}`),
    commit(`refs/remotes/origin/${integration}`),
    commit(`refs/heads/${integration}`),
  ]);
  if (mine !== null) {
    const current = (await git("symbolic-ref", "--quiet", "HEAD")) === `refs/heads/${branch}`;
    return {
      kind: "here",
      current,
      behind: pushed !== null && !(await contains(mine, pushed)),
      fresh,
    };
  }
  const base = shared ?? local;
  // Work that was pushed for this task, unless it has been merged since.
  const goOn = pushed !== null && (base === null || !(await contains(base, pushed)));
  const start = goOn ? pushed : base; // a commit, so that the new branch tracks nothing
  if (start === null) return { kind: "failed" };
  if ((await git("branch", branch, start)) === null) return { kind: "failed" };
  const from = goOn ? `origin/${branch}` : shared === null ? integration : `origin/${integration}`;
  return { kind: "made", from, fresh };
};
