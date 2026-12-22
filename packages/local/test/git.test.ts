// SPDX-License-Identifier: Apache-2.0
// Branch facts read from git's files, compared with git's own answers.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { branchExists, currentBranch, defaultBranches } from "../src/git.js";
import { findRepo, type RepoRoot } from "../src/repo.js";

let dir: string;
let root: string;
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
const repo = (at: string): RepoRoot => findRepo(at) as RepoRoot;

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "crewlatch-git-")));
  root = join(dir, "app");
  mkdirSync(root);
  git(root, "init", "-q", "-b", "trunk");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("reads the current branch: unborn, normal, detached and per worktree", () => {
  expect(currentBranch(repo(root))).toBe("trunk");
  git(root, "commit", "-q", "--allow-empty", "-m", "first");
  git(root, "switch", "-q", "-c", "task/a-b");
  expect(currentBranch(repo(root))).toBe("task/a-b");
  const wt = join(dir, "wt");
  git(root, "worktree", "add", "-q", "-b", "side", wt);
  expect(currentBranch(repo(wt))).toBe("side");
  expect(currentBranch(repo(root))).toBe("task/a-b");
  git(root, "switch", "-q", "--detach");
  expect(currentBranch(repo(root))).toBeNull();
});

it("finds loose and packed branches, and only whole names", () => {
  git(root, "commit", "-q", "--allow-empty", "-m", "first");
  git(root, "branch", "task/one");
  git(root, "pack-refs", "--all");
  git(root, "branch", "loose");
  for (const b of ["trunk", "task/one", "loose"]) expect(branchExists(repo(root), b)).toBe(true);
  for (const b of ["task", "one", "nope", "", "../config", "task/one/x"]) {
    expect(branchExists(repo(root), b)).toBe(false);
  }
});

it("takes the default branch from the remote, else guesses main and master", () => {
  git(root, "commit", "-q", "--allow-empty", "-m", "first");
  expect(defaultBranches(repo(root))).toEqual(["main", "master"]);
  const clone = join(dir, "clone");
  git(dir, "clone", "-q", root, clone);
  expect(defaultBranches(repo(clone))).toEqual(["trunk"]);
  writeFileSync(join(clone, ".git/refs/remotes/origin/HEAD"), "garbage");
  expect(defaultBranches(repo(clone))).toEqual(["main", "master"]);
});
