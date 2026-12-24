// SPDX-License-Identifier: Apache-2.0
// Makes the branch of a task that was just claimed (spec §9, ADR 0013). It never
// switches to it, and never touches a branch that exists: the working tree is
// Claude's to change, under its user's permission rules.
//
// Git runs beside the hooks, which have edits to answer for, so all of it is
// asynchronous.
import { isBranchName } from "./git.js";
import { runGit, runGitPatiently } from "./git-run.js";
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

/** What git printed, or null if it failed or took too long. */
const run = async (cwd: string, args: readonly string[]): Promise<string | null> => {
  const r = await runGit(cwd, args, { ms: LOCAL_MS });
  return r.ok ? r.out.trim() : null;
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
    fresh = (await runGitPatiently(repo.root, args, { ms: o.fetchMs ?? FETCH_MS })).ok;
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
