// SPDX-License-Identifier: Apache-2.0
// The branch made when a task is claimed, with real git in every state it may
// find: newer work on origin, no origin, one that doesn't answer, and so on.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { endGit } from "../src/git-run.js";
import { findRepo, type RepoRoot } from "../src/repo.js";
import { prepareBranch } from "../src/task-branch.js";

const posix = process.platform !== "win32";
let dir: string;
let repo: RepoRoot;
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
const at = (name: string): string => join(dir, name);
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
/** A commit on a branch of the teammate's clone, pushed. Returns its hash. */
const theyPush = (branch: string, file: string, from = "origin/hack/main"): string => {
  git(at("theirs"), "fetch", "-q");
  git(at("theirs"), "switch", "-q", "--detach", from);
  writeFileSync(join(at("theirs"), file), file);
  git(at("theirs"), "add", file);
  git(at("theirs"), "commit", "-q", "-m", file);
  git(at("theirs"), "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  return git(at("theirs"), "rev-parse", "HEAD");
};
const sha = (ref: string): string => git(at("mine"), "rev-parse", ref);
const make = (more: Partial<Parameters<typeof prepareBranch>[1]> = {}) =>
  prepareBranch(repo, { branch: "task/x", integration: "hack/main", ...more });

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "crewlatch-branch-")));
  git(dir, "init", "-q", "--bare", "-b", "main", "origin");
  git(dir, "clone", "-q", at("origin"), "mine");
  git(at("mine"), "switch", "-q", "-c", "main");
  git(at("mine"), "commit", "-q", "--allow-empty", "-m", "first");
  git(at("mine"), "push", "-q", "origin", "main", "main:hack/main");
  git(at("mine"), "fetch", "-q");
  git(dir, "clone", "-q", at("origin"), "theirs");
  repo = findRepo(at("mine")) as RepoRoot;
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe("the branch of a claimed task", () => {
  it("starts from the integration branch as it is on origin now", async () => {
    const newest = theyPush("hack/main", "merged-just-now");
    expect(sha("origin/hack/main")).not.toBe(newest);
    writeFileSync(join(at("mine"), "unsaved"), "work in progress");
    const fetchHead = readFileSync(join(at("mine"), ".git", "FETCH_HEAD"), "utf8");
    git(at("theirs"), "tag", "their-tag");
    git(at("theirs"), "push", "-q", "origin", "their-tag");
    git(at("mine"), "branch", "hack/main", "origin/hack/main"); // ours is old
    expect(await make()).toEqual({
      kind: "made",
      from: "origin/hack/main",
      fresh: true,
      lacks: [],
    });
    expect(sha("task/x")).toBe(newest);
    expect(git(at("mine"), "tag")).toBe("");
    // Nothing else moved: that's for Claude to do, and for the person to allow.
    expect(git(at("mine"), "branch", "--show-current")).toBe("main");
    expect(git(at("mine"), "status", "--short")).toBe("?? unsaved");
    expect(() => git(at("mine"), "config", "branch.task/x.merge")).toThrow();
    // `git merge FETCH_HEAD` still means what the person fetched last.
    expect(readFileSync(join(at("mine"), ".git", "FETCH_HEAD"), "utf8")).toBe(fetchHead);
  });

  it("goes on from what an earlier claimant pushed", async () => {
    const theirs = theyPush("task/x", "half-done");
    theyPush("hack/main", "other-work");
    theyPush("task/x-2", "another task");
    const lacks = ["origin/hack/main"];
    expect(await make()).toEqual({ kind: "made", from: "origin/task/x", fresh: true, lacks });
    expect(sha("task/x")).toBe(theirs);
  });

  it("doesn't go back to a pushed branch that has been merged already", async () => {
    const old = theyPush("task/x", "done");
    git(at("theirs"), "push", "-q", "origin", `${old}:refs/heads/hack/main`);
    const newest = theyPush("hack/main", "more");
    expect(await make()).toMatchObject({ kind: "made", from: "origin/hack/main" });
    expect(sha("task/x")).toBe(newest);
  });

  it("leaves a branch alone that is already here, and says if origin has more", async () => {
    git(at("mine"), "switch", "-q", "-c", "task/x");
    git(at("mine"), "commit", "-q", "--allow-empty", "-m", "mine");
    git(at("mine"), "push", "-q", "origin", "task/x");
    const mine = sha("task/x");
    const here = { kind: "here", at: "this worktree", lacks: [], fresh: true };
    expect(await make()).toEqual(here);
    git(at("mine"), "switch", "-q", "main");
    theyPush("task/x", "by-the-next-one", "origin/task/x");
    expect(await make()).toEqual({ ...here, at: "nowhere", lacks: ["origin/task/x"] });
    git(at("mine"), "worktree", "add", "-q", at("linked"), "task/x");
    expect(await make()).toMatchObject({ at: "another worktree" });
    expect(sha("task/x")).toBe(mine);
  });

  it("works without an origin", async () => {
    git(at("mine"), "branch", "hack/main");
    git(at("mine"), "remote", "remove", "origin");
    expect(await make()).toEqual({ kind: "made", from: "hack/main", fresh: true, lacks: [] });
    expect(sha("task/x")).toBe(sha("hack/main"));
  });

  it("makes do with what is here when origin can't be reached, and says so", async () => {
    const known = sha("origin/hack/main");
    theyPush("hack/main", "unseen");
    git(at("mine"), "remote", "set-url", "origin", at("gone"));
    const from = "origin/hack/main";
    expect(await make()).toEqual({ kind: "made", from, fresh: false, lacks: [] });
    expect(sha("task/x")).toBe(known);
  });

  it.runIf(posix)("gives up on an origin that hangs, and leaves nothing running", async () => {
    const pid = at("pid");
    const ssh = at("ssh.sh");
    writeFileSync(ssh, `#!/bin/sh\necho $$ > '${pid}'\nexec sleep 60\n`);
    chmodSync(ssh, 0o755);
    git(at("mine"), "config", "core.sshCommand", ssh);
    git(at("mine"), "remote", "set-url", "origin", "ssh://nobody@relay.invalid/x");
    const start = performance.now();
    const r = await make({ fetchMs: 1_000 });
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(r).toMatchObject({ kind: "made", fresh: false });
    const alive = (): boolean => {
      try {
        process.kill(Number(readFileSync(pid, "utf8")), 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let n = 0; n < 40 && alive(); n++) await new Promise((done) => setTimeout(done, 50));
    expect(alive()).toBe(false);
  });

  it("leaves submodules alone: they can have an origin of their own that is slow", async () => {
    const file = ["-c", "protocol.file.allow=always"];
    git(dir, "clone", "-q", "--bare", at("origin"), "lib");
    git(at("mine"), ...file, "submodule", "add", "-q", at("lib"), "lib");
    const seen = (): string => git(at("mine"), "-C", "lib", "rev-parse", "origin/hack/main");
    const before = seen();
    theyPush("hack/main", "newer");
    git(at("theirs"), "push", "-q", at("lib"), "origin/hack/main:hack/main");
    git(at("mine"), "config", "fetch.recurseSubmodules", "true");
    git(at("mine"), "config", "protocol.file.allow", "always");
    git(at("mine"), "-C", "lib", "config", "protocol.file.allow", "always");
    expect(await make()).toMatchObject({ kind: "made", fresh: true });
    expect(seen()).toBe(before);
  });

  it("isn't put off by another claim that fetches at the same time", async () => {
    theyPush("hack/main", "newer");
    // Git takes this lock to move the ref, and gives up at once if someone else has it.
    const lock = join(at("mine"), ".git", "refs", "remotes", "origin", "hack", "main.lock");
    mkdirSync(join(lock, ".."), { recursive: true });
    writeFileSync(lock, "");
    setTimeout(() => rmSync(lock), 400);
    expect(await make()).toMatchObject({ kind: "made", from: "origin/hack/main", fresh: true });
  });

  it.runIf(posix)("takes git with it when the process ends in the middle of a fetch", async () => {
    const pid = at("pid");
    const ssh = at("ssh.sh");
    writeFileSync(ssh, `#!/bin/sh\necho $$ > '${pid}'\nexec sleep 60\n`);
    chmodSync(ssh, 0o755);
    git(at("mine"), "config", "core.sshCommand", ssh);
    git(at("mine"), "remote", "set-url", "origin", "ssh://nobody@relay.invalid/x");
    const making = make();
    for (let n = 0; n < 100 && !existsSync(pid); n++) await pause(20);
    await pause(100);
    expect(process.listeners("exit")).toContain(endGit);
    endGit();
    const alive = (): boolean => {
      try {
        process.kill(Number(readFileSync(pid, "utf8")), 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let n = 0; n < 40 && alive(); n++) await pause(50);
    expect(alive()).toBe(false);
    await making;
  });

  it.runIf(posix)("asks nobody for a password: no terminal, no dialog, no helper", async () => {
    const seen = at("seen");
    const ssh = at("ssh.sh");
    const env = "$GIT_TERMINAL_PROMPT $GCM_INTERACTIVE $SSH_ASKPASS_REQUIRE";
    writeFileSync(
      ssh,
      `#!/bin/sh\necho "${env}" > '${seen}'\n(: < /dev/tty) 2>/dev/null && echo terminal >> '${seen}'\nexit 1\n`,
    );
    chmodSync(ssh, 0o755);
    git(at("mine"), "config", "core.sshCommand", ssh);
    git(at("mine"), "remote", "set-url", "origin", "ssh://nobody@relay.invalid/x");
    expect(await make()).toMatchObject({ kind: "made", fresh: false });
    expect(readFileSync(seen, "utf8")).toBe("0 never never\n");
    // Over https git itself runs a helper, which may open a window (VS Code's does).
    const server = createServer((_, res) => {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="x"' }).end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    git(at("mine"), "remote", "set-url", "origin", `http://127.0.0.1:${port}/x.git`);
    git(at("mine"), "config", "credential.helper", "");
    const helper = at("askpass.sh");
    writeFileSync(helper, `#!/bin/sh\necho asked >> '${at("asked")}'\n`);
    chmodSync(helper, 0o755);
    try {
      for (const name of ["GIT_ASKPASS", "SSH_ASKPASS"]) {
        const old = process.env[name];
        process.env[name] = helper;
        expect(await make({ branch: `task/${name.toLowerCase()}` })).toMatchObject({
          fresh: false,
        });
        if (old === undefined) delete process.env[name];
        else process.env[name] = old;
      }
    } finally {
      server.close();
    }
    expect(existsSync(at("asked"))).toBe(false);
  });

  it.runIf(posix)("runs none of the repo's hooks", async () => {
    const hooks = join(at("mine"), ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "reference-transaction"), `#!/bin/sh\necho ran >> '${at("ran")}'\n`);
    chmodSync(join(hooks, "reference-transaction"), 0o755);
    theyPush("hack/main", "newer");
    expect(await make()).toMatchObject({ kind: "made", fresh: true });
    expect(existsSync(at("ran"))).toBe(false);
  });

  it("isn't led astray by git's own environment variables", async () => {
    process.env.GIT_DIR = join(at("theirs"), ".git");
    try {
      expect(await make()).toMatchObject({ kind: "made" });
    } finally {
      delete process.env.GIT_DIR;
    }
    expect(git(at("mine"), "branch", "--list", "task/x")).toContain("task/x");
    expect(git(at("theirs"), "branch", "--list", "task/x")).toBe("");
  });

  it("serves a linked worktree as well", async () => {
    git(at("mine"), "worktree", "add", "-q", "--detach", at("linked"));
    repo = findRepo(at("linked")) as RepoRoot;
    expect(await make()).toMatchObject({ kind: "made" });
    expect(sha("task/x")).toBe(sha("origin/hack/main"));
  });

  it("says so when it can't be done", async () => {
    const failed = { kind: "failed" };
    git(at("mine"), "branch", "task"); // so refs/heads/task/x can't be
    expect(await make()).toMatchObject(failed);
    git(at("mine"), "branch", "-D", "task");
    expect(await make({ integration: "no/such" })).toMatchObject(failed);
    for (const branch of ["-D", "a b", "../x", "x..y", "task/*", ""]) {
      expect(await make({ branch }), branch).toMatchObject(failed);
      expect(await make({ integration: branch }), branch).toMatchObject(failed);
    }
    expect(git(at("mine"), "branch", "--format=%(refname:short)")).toBe("main");
  });
});
