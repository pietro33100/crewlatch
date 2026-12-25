// SPDX-License-Identifier: Apache-2.0
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { runGit } from "../src/git-run.js";
import { GIT, onWindowsPath } from "../src/program.js";

describe("which git runs on Windows", () => {
  // Windows looks in the current folder before the PATH, and that is a repo
  // that others push to: a git.exe in it would run as this user.
  const has =
    (...files: string[]) =>
    (p: string): boolean =>
      files.includes(p);
  const real = "C:\\Program Files\\Git\\cmd\\git.exe";

  it("is the first one on the PATH, by its full name", () => {
    const path = 'C:\\Windows;"C:\\Program Files\\Git\\cmd";D:\\git';
    expect(onWindowsPath("git.exe", { PATH: path }, has(real, "D:\\git\\git.exe"))).toBe(real);
  });

  it("is never one from a folder that depends on where we are", () => {
    const exists = (p: string): boolean => !win32.isAbsolute(p) || p === real;
    const path = ".;;bin;\\tools;C:x;C:\\Program Files\\Git\\cmd";
    expect(onWindowsPath("git.exe", { PATH: path }, exists)).toBe(real);
  });

  it("is a full name also if there is none, so that Windows doesn't go looking", () => {
    const none = onWindowsPath("git.exe", { PATH: ".", SystemRoot: "C:\\Windows" }, () => false);
    expect(none).toBe("C:\\Windows\\System32\\git.exe");
    expect(win32.isAbsolute(onWindowsPath("git.exe", {}, () => false))).toBe(true);
  });

  it.runIf(process.platform === "win32")("isn't the one that the repo brings", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "crewlatch-program-")));
    try {
      mkdirSync(join(dir, "repo"));
      copyFileSync(process.execPath, join(dir, "repo", "git.exe")); // `git --version` says v24…
      const r = await runGit(join(dir, "repo"), ["--version"], { ms: 20_000 });
      expect(r.out).toMatch(/^git version/);
      expect(win32.isAbsolute(GIT)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});
