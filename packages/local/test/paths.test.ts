// SPDX-License-Identifier: Apache-2.0
// Which repo-relative path an edit touches. A wrong answer here is a lease
// bypass, so every way to name the same file must give the same path.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveEdit, toPosixRelative } from "../src/paths.js";
import { findRepo, type RepoRoot } from "../src/repo.js";

let dir: string;
let root: string;
let home: RepoRoot;
const git = (cwd: string, ...args: string[]): void => {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    stdio: "ignore",
  });
};
const repo = (path: string): void => {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q");
  git(path, "commit", "-q", "--allow-empty", "-m", "first");
};
const inRepo = (path: string) => ({ kind: "repo", path });

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "crewlatch-paths-")));
  root = join(dir, "app");
  repo(root);
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/a.ts"), "a");
  home = findRepo(root) as RepoRoot;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("resolveEdit", () => {
  it("makes absolute and relative paths repo-relative", () => {
    expect(resolveEdit(join(root, "src/a.ts"), root, home)).toMatchObject(inRepo("src/a.ts"));
    expect(resolveEdit("a.ts", join(root, "src"), home)).toMatchObject(inRepo("src/a.ts"));
    expect(resolveEdit(join(root, "src/../src/a.ts"), root, home)).toMatchObject(
      inRepo("src/a.ts"),
    );
  });

  it("handles files and directories that don't exist yet", () => {
    expect(resolveEdit(join(root, "new/deep/b.ts"), root, home)).toMatchObject(
      inRepo("new/deep/b.ts"),
    );
  });

  it("maps a linked worktree nested in the repo to the same path (no bypass)", () => {
    const wt = join(root, ".claude/worktrees/x");
    git(root, "worktree", "add", "-q", "-b", "side", wt);
    expect(resolveEdit(join(wt, "src/a.ts"), root, home)).toMatchObject(inRepo("src/a.ts"));
    // And from a session that lives in the worktree, editing the main checkout.
    const side = findRepo(wt) as RepoRoot;
    expect(resolveEdit(join(root, "src/a.ts"), wt, side)).toMatchObject(inRepo("src/a.ts"));
  });

  it("is outside for other repos, nested repos, temp files and .git itself", () => {
    const other = join(dir, "other");
    repo(other);
    repo(join(root, "vendor/lib"));
    for (const p of [
      join(other, "src/a.ts"),
      join(root, "vendor/lib/x.ts"),
      join(dir, "notes.txt"),
      join(root, ".git/config"),
      root,
      "",
    ]) {
      expect(resolveEdit(p, root, home)).toEqual({ kind: "outside" });
    }
  });

  it.skipIf(process.platform === "win32")("follows symlinks to the file that changes", () => {
    symlinkSync(join(root, "src"), join(root, "alias"));
    symlinkSync("a.ts", join(root, "src/link.ts"));
    symlinkSync("not-yet.ts", join(root, "src/dangling.ts"));
    symlinkSync(join(root, "src/loop.ts"), join(root, "src/loop.ts"));
    symlinkSync(join(dir, "elsewhere.txt"), join(root, "src/out.ts"));
    expect(resolveEdit(join(root, "alias/a.ts"), root, home)).toMatchObject(inRepo("src/a.ts"));
    expect(resolveEdit(join(root, "src/link.ts"), root, home)).toMatchObject(inRepo("src/a.ts"));
    expect(resolveEdit(join(root, "src/dangling.ts"), root, home)).toMatchObject(
      inRepo("src/not-yet.ts"),
    );
    expect(resolveEdit(join(root, "src/out.ts"), root, home)).toEqual({ kind: "outside" });
    expect(resolveEdit(join(root, "src/loop.ts"), root, home)).toEqual({ kind: "outside" });
    // A symlinked way into the repo from outside is still the repo.
    symlinkSync(root, join(dir, "shortcut"));
    expect(resolveEdit(join(dir, "shortcut/src/a.ts"), root, home)).toMatchObject(
      inRepo("src/a.ts"),
    );
  });
});

describe("toPosixRelative", () => {
  it("handles Windows separators and drive-letter case", () => {
    const win = (a: string, b: string) => toPosixRelative(a, b, "win32");
    expect(win("C:\\repo", "c:\\repo\\src\\a.ts")).toBe("src/a.ts");
    expect(win("c:\\Repo", "C:\\repo\\SRC\\a.ts")).toBe("SRC/a.ts");
    expect(win("C:\\repo", "D:\\repo\\a.ts")).toBeNull();
    expect(win("C:\\repo", "C:\\repo2\\a.ts")).toBeNull();
    expect(win("\\\\srv\\share\\repo", "\\\\srv\\share\\repo\\a.ts")).toBe("a.ts");
  });

  it("refuses the root itself and anything above it", () => {
    expect(toPosixRelative("/repo", "/repo", "linux")).toBeNull();
    expect(toPosixRelative("/repo", "/other/a.ts", "linux")).toBeNull();
    expect(toPosixRelative("/repo", "/repo/..a/b.ts", "linux")).toBe("..a/b.ts");
  });
});
