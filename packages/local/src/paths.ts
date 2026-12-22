// SPDX-License-Identifier: Apache-2.0
// Turns the path an edit tool was given into the repo-relative path leases are
// about. The file's own nearest git root decides, not the session's directory:
// a subagent's worktree nested in the repo (`.claude/worktrees/x/src/a.ts`) is
// still `src/a.ts`, so it can't get around a lease.
import { dirname, posix, resolve, win32 } from "node:path";
import { findRepo, type RepoRoot, realTarget } from "./repo.js";

export type EditTarget =
  /** Not a file this room coordinates: another repo, a temp file, or git's own files. */
  { kind: "outside" } | { kind: "repo"; path: string; root: string };

const OUTSIDE: EditTarget = { kind: "outside" };

/** `abs` relative to `root` with `/` separators, or null if it isn't strictly inside. */
export const toPosixRelative = (
  root: string,
  abs: string,
  platform: NodeJS.Platform = process.platform,
): string | null => {
  const p = platform === "win32" ? win32 : posix;
  const rel = p.relative(root, abs); // win32: ignores case, drive letter included
  if (rel === "" || rel === ".." || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel)) return null;
  return platform === "win32" ? rel.replaceAll("\\", "/") : rel;
};

/**
 * No lease can name a file with a control character in its name, or a very long
 * one, but a lease on its folder still covers it. This is a name to check that by.
 */
export const standIn = (path: string): string =>
  path
    .replace(/[\p{Cc}*:]/gu, "_")
    .slice(0, 500)
    .replace(/\/+$/, "");

/** Where an edit of `path` (as the tool got it, relative to `cwd`) lands. */
export const resolveEdit = (path: string, cwd: string, home: RepoRoot): EditTarget => {
  if (path === "") return OUTSIDE;
  const real = realTarget(resolve(cwd, path));
  if (real === null) return OUTSIDE;
  const repo = findRepo(dirname(real));
  if (repo === null || repo.commonDir !== home.commonDir) return OUTSIDE;
  const rel = toPosixRelative(repo.root, real);
  if (rel === null || /^\.git(?:\/|$)/i.test(rel)) return OUTSIDE;
  return { kind: "repo", path: rel, root: repo.root };
};
