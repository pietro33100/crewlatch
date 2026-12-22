// SPDX-License-Identifier: Apache-2.0
// The few git facts the hooks need, read from git's own files so that no hook
// has to spawn a process. Anything unexpected reads as "unknown".
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { RepoRoot } from "./repo.js";

const read = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

const symref = (path: string, prefix: string): string | null => {
  const m = /^ref: (\S+)\s*$/.exec(read(path) ?? "");
  const ref = m?.[1];
  return ref?.startsWith(prefix) === true ? ref.slice(prefix.length) : null;
};

/** The branch names Crewlatch puts into a command or sends: a safe part of what git allows. */
export const isBranchName = (name: string): boolean =>
  /^(?![-/.])(?!.*\.\.)(?!.*\/\/)(?!.*[/.]$)(?!.*\.lock$)[A-Za-z0-9._/-]{1,200}$/.test(name);

/** The checked-out branch of this worktree, or null when detached. */
export const currentBranch = (repo: RepoRoot): string | null =>
  symref(join(repo.gitDir, "HEAD"), "refs/heads/");

export const branchExists = (repo: RepoRoot, name: string): boolean => {
  if (!/^[^\s~^:?*[\\]+$/.test(name) || name.split("/").some((s) => s === "" || s === "..")) {
    return false;
  }
  try {
    const st = statSync(join(repo.commonDir, "refs", "heads", name), { throwIfNoEntry: false });
    if (st?.isFile() === true) return true;
  } catch {
    // Not a loose ref; it may be packed.
  }
  const packed = read(join(repo.commonDir, "packed-refs")) ?? "";
  return packed.split("\n").some((l) => l.endsWith(` refs/heads/${name}`));
};

/** The remote's default branch, or the two usual names when it isn't known. */
export const defaultBranches = (repo: RepoRoot): string[] => {
  const head = symref(
    join(repo.commonDir, "refs", "remotes", "origin", "HEAD"),
    "refs/remotes/origin/",
  );
  return head === null ? ["main", "master"] : [head];
};
