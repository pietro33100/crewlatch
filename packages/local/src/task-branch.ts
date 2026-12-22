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

export interface Known {
  /** Origin was asked just now, or there is none to ask. */
  fresh: boolean;
  /** Branches with commits that this one doesn't have: merged dependencies, or a teammate's work. */
  lacks: string[];
}
export type TaskBranch =
  | ({ kind: "made"; from: string } & Known)
  /** It existed. `at`: where it is checked out. */
  | ({ kind: "here"; at: "this worktree" | "another worktree" | "nowhere" } & Known)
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
    LC_ALL: "C", // for the one message we look for
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "", // set but empty: git then doesn't go on to other helpers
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

const running = new Set<number>();
/** Nothing we started may outlive us: once we're gone, nobody is left to stop it. */
export const endGit = (): void => running.forEach(end);
process.once("exit", endGit);

interface Ran {
  ok: boolean;
  out: string;
  /** Another git was moving the same ref. */
  locked: boolean;
}
const ask = (cwd: string, args: readonly string[], ms: number): Promise<Ran> =>
  new Promise((resolve) => {
    let out = "";
    let err = "";
    const child = spawn("git", [...QUIET, ...args], {
      cwd,
      env: gitEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: !windows, // a session of its own, which has no terminal
    });
    const { pid } = child;
    if (pid !== undefined) running.add(pid);
    const done = (ok: boolean): void => {
      clearTimeout(timer);
      if (pid !== undefined) running.delete(pid);
      resolve({ ok, out: out.trim(), locked: !ok && /\.lock'|cannot lock ref/.test(err) });
    };
    const timer = setTimeout(() => {
      if (pid !== undefined) end(pid);
      done(false);
    }, ms);
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      if (err.length < 10_000) err += d.toString("utf8");
    });
    child.once("error", () => done(false));
    child.once("close", (code) => done(code === 0));
  });

/** What git printed, or null if it failed or took too long. */
const run = async (cwd: string, args: readonly string[]): Promise<string | null> => {
  const r = await ask(cwd, args, LOCAL_MS);
  return r.ok ? r.out : null;
};

/** Fetches, trying again while another claim in this repo is at it. */
const fetched = async (cwd: string, args: readonly string[], ms: number): Promise<boolean> => {
  const until = performance.now() + ms;
  for (;;) {
    const r = await ask(cwd, args, Math.max(1, until - performance.now()));
    if (r.ok || !r.locked) return r.ok;
    const wait = 100 + Math.random() * 200;
    if (performance.now() + wait >= until) return false;
    await new Promise((done) => setTimeout(done, wait));
  }
};

export const prepareBranch = async (repo: RepoRoot, o: BranchAsk): Promise<TaskBranch> => {
  const { branch, integration } = o;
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
    fresh = await fetched(repo.root, args, o.fetchMs ?? FETCH_MS);
  }
  const [mine, pushed, shared, local] = await Promise.all([
    commit(`refs/heads/${branch}`),
    commit(`refs/remotes/origin/${branch}`),
    commit(`refs/remotes/origin/${integration}`),
    commit(`refs/heads/${integration}`),
  ]);
  const base = shared ?? local;
  const baseName = shared === null ? integration : `origin/${integration}`;
  const lacks = async (whole: string): Promise<string[]> => [
    ...(pushed === null || (await contains(whole, pushed)) ? [] : [`origin/${branch}`]),
    ...(base === null || (await contains(whole, base)) ? [] : [baseName]),
  ];
  if (mine !== null) {
    const current = (await git("symbolic-ref", "--quiet", "HEAD")) === `refs/heads/${branch}`;
    const used = await git("for-each-ref", "--format=%(worktreepath)", `refs/heads/${branch}`);
    const at = current ? "this worktree" : (used ?? "") === "" ? "nowhere" : "another worktree";
    return { kind: "here", at, fresh, lacks: await lacks(mine) };
  }
  // Work that was pushed for this task, unless it has been merged since.
  const goOn = pushed !== null && (base === null || !(await contains(base, pushed)));
  const start = goOn ? pushed : base; // a commit, so that the new branch tracks nothing
  if (start === null) return { kind: "failed" };
  if ((await git("branch", branch, start)) === null) return { kind: "failed" };
  const from = goOn ? `origin/${branch}` : baseName;
  return { kind: "made", from, fresh, lacks: goOn ? await lacks(start) : [] };
};
