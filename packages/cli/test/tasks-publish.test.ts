// SPDX-License-Identifier: Apache-2.0
// `crewlatch tasks publish` (A10, A20): how finish conditions get onto the
// integration branch, where merges read them. Only a person can do it, and it
// leaves the checkout, the local branches and what is staged as they were.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadRepo } from "../../local/src/repo.js";
import { publish as publishFiles } from "../src/tasks/publish.js";
import { Bench, git } from "./support/bench.js";

let b: Bench;
const plan = (more: Record<string, string> = {}): string =>
  Object.entries({ api: "pnpm test api", page: "pnpm test page", ...more })
    .map(([id, d]) => `- id: ${id}\n  title: T ${id}\n  goal: G\n  done_when: ${d}\n`)
    .join("\n");
const file = (repo = b.repo): string => join(repo, "tasks.yaml");
const origin = (): string => join(b.dir, "origin.git");
const onOrigin = (path = "tasks.yaml"): string => git(origin(), "show", `hack/main:${path}`);
const subjects = (): string => git(origin(), "log", "--format=%s", "hack/main");
/** Everything that publishing must not touch. */
const here = (repo = b.repo) => ({
  heads: git(repo, "for-each-ref", "refs/heads", "refs/tags"),
  head: git(repo, "symbolic-ref", "HEAD"),
  index: git(repo, "ls-files", "--stage"),
  status: git(repo, "status", "--porcelain"),
  files: [".crewlatch.json", "tasks.yaml"].map((f) =>
    existsSync(join(repo, f)) ? readFileSync(join(repo, f), "utf8") : null,
  ),
  remote: git(origin(), "for-each-ref"),
});
const publish = (...more: string[]) => b.run(["tasks", "publish", ...more]);

beforeEach(async () => {
  b = new Bench();
  await b.create();
  git(b.dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(b.repo, "remote", "add", "origin", origin());
  for (const [k, v] of [
    ["user.name", "t"],
    ["user.email", "t@example.invalid"],
    ["core.autocrlf", "false"],
  ] as const) {
    git(b.repo, "config", k, v);
  }
  git(b.repo, "push", "-q", "origin", "main", "hack/main");
  writeFileSync(file(), plan());
});
afterEach(() => b.remove());
/** Someone else's push, unknown to this clone. */
const theyPush = (name: string, text: string): void => {
  const other = join(b.dir, "other");
  if (!existsSync(other)) git(b.dir, "clone", "-q", "-c", "core.autocrlf=false", origin(), "other");
  git(other, "fetch", "-q");
  git(other, "switch", "-q", "--detach", "origin/hack/main");
  writeFileSync(join(other, name), text);
  git(other, "add", name);
  git(other, "commit", "-q", "-m", `their ${name}`);
  git(other, "push", "-q", "origin", "HEAD:hack/main");
};

describe("tasks publish", () => {
  it("is refused in a Claude Code session, with nothing read or changed", async () => {
    const before = here();
    b.env.CLAUDE_CODE_SESSION_ID = "s-1";
    for (const args of [[], ["--replace"]]) {
      expect(await publish(...args)).toBe(1);
      expect(b.out).toBe(
        "crewlatch: only a person can run `crewlatch tasks publish`, in a terminal outside Claude Code. Nothing was changed\n",
      );
    }
    expect(here()).toEqual(before);
    // It comes first: not even the file's own problems are told.
    writeFileSync(file(), "- id: [");
    await publish();
    expect(b.out).toContain("only a person");
    writeFileSync(file(), plan());
    // What does the publishing refuses by itself too, whoever calls it.
    const at = loadRepo(b.repo);
    if (at.kind !== "ready") throw new Error("the repo isn't joined");
    await expect(publishFiles(b.io(), at, { replace: false })).rejects.toThrow("only a person");
    expect(here()).toEqual(before);
    // The same call, from a person's own terminal. An IDE's has CLAUDECODE.
    b.env = { ...b.env, CLAUDE_CODE_SESSION_ID: undefined, CLAUDECODE: "1" };
    expect(await publish(), b.out).toBe(0);
    expect(onOrigin()).toBe(plan().trim());
  });

  it("puts both files there, shows what that approves, and leaves the checkout alone", async () => {
    git(b.repo, "commit", "-q", "--allow-empty", "-m", "unrelated work of mine");
    writeFileSync(join(b.repo, "staged.txt"), "mine too");
    git(b.repo, "add", "staged.txt");
    const c = JSON.parse(readFileSync(join(b.repo, ".crewlatch.json"), "utf8")) as object;
    writeFileSync(join(b.repo, ".crewlatch.json"), JSON.stringify({ ...c, test_cmd: "pnpm test" }));
    theyPush("somebody-elses-work", "x");
    const { remote: _, ...before } = here();
    await b.run(["tasks", "check"]);
    expect(b.out).toContain(
      "These can't be merged until this tasks.yaml is on hack/main: api, page.",
    );
    expect(b.out).toMatch(
      /not through Claude Code, run this in the repo:\n.*crewlatch"? tasks publish\n/,
    );
    expect(await publish(), b.out).toBe(0);
    expect(b.out).toContain(
      [
        "Publishing .crewlatch.json and tasks.yaml to hack/main.",
        "New or changed commands, which merges will run on your team's machines:",
        "  every merge (test_cmd): pnpm test",
        "  api: pnpm test api",
        "  page: pnpm test page",
        "",
      ].join("\n"),
    );
    const { remote: __, ...after } = here();
    expect(after).toEqual(before);
    expect(onOrigin()).toBe(plan().trim());
    expect(onOrigin(".crewlatch.json")).toContain('"test_cmd":"pnpm test"');
    expect(git(origin(), "ls-tree", "--name-only", "hack/main")).not.toContain("staged");
    expect(subjects()).toBe(
      "Publish .crewlatch.json and tasks.yaml\ntheir somebody-elses-work\nfirst",
    );
    await b.run(["tasks", "check"]);
    expect(b.out).not.toContain("can't be merged");
    expect(await publish()).toBe(0);
    expect(b.out).toContain("nothing to publish");
    // Only what is new needs a look the next time, from the same uncommitted file.
    writeFileSync(file(), plan({ page: "pnpm test the-page" }));
    expect(await publish()).toBe(0);
    expect(b.out).toContain("  page: pnpm test the-page\n");
    expect(b.out).not.toContain("api:");
    expect(b.out).not.toContain("test_cmd");
  });

  it("says how to settle the uncommitted copies, so that a task's branch can be checked out", async () => {
    expect(await publish()).toBe(0);
    git(b.repo, "branch", "task/api", "origin/hack/main");
    expect(() => git(b.repo, "switch", "-q", "task/api")).toThrow();
    const settle = /^ {2}git (checkout .*)$/m.exec(b.out)?.[1] ?? "";
    git(b.repo, ...settle.split(" "));
    git(b.repo, "switch", "-q", "task/api");
    expect(git(b.repo, "status", "--porcelain")).toBe("");
    expect(await publish()).toBe(0);
    expect(b.out).toContain("nothing to publish");
  });

  it("keeps what others changed there, and gives up when both changed the same", async () => {
    expect(await publish()).toBe(0);
    // Different tasks: both changes stay.
    theyPush("tasks.yaml", plan({ api: "their check" }));
    writeFileSync(file(), plan({ page: "my check" }));
    expect(await publish(), b.out).toBe(0);
    expect(b.out).toContain(
      "Someone else changed tasks.yaml on hack/main. Their changes are kept.",
    );
    expect(onOrigin()).toBe(plan({ api: "their check", page: "my check" }).trim());
    // Nothing changed here since: theirs is newer, and stays.
    writeFileSync(file(), onOrigin());
    git(b.repo, "checkout", "origin/hack/main", "--", "tasks.yaml");
    theyPush("tasks.yaml", plan({ api: "their newer check" }));
    expect(await publish()).toBe(0);
    expect(b.out).toContain("tasks.yaml hasn't changed here, and hack/main has a newer one");
    expect(onOrigin()).toContain("their newer check");
    // The same line on both sides.
    writeFileSync(file(), plan({ api: "my own check" }));
    const before = here();
    expect(await publish()).toBe(1);
    expect(b.out).toContain("it can't be combined with yours, so nothing was published");
    expect(here()).toEqual(before);
    expect(await publish("--replace")).toBe(0);
    expect(onOrigin()).toContain("my own check");
  });

  it("starts from a commit that has the file, whatever branch that is on", async () => {
    git(b.repo, "add", "-A");
    git(b.repo, "commit", "-q", "-m", "a plan on main");
    expect(await publish()).toBe(0);
    expect(b.out).not.toContain("aren't committed");
    expect(onOrigin()).toBe(plan().trim());
    expect(subjects()).not.toContain("a plan on main");
  });

  it("makes the integration branch on origin if it isn't there yet", async () => {
    git(b.repo, "push", "-q", "origin", "--delete", "hack/main");
    expect(await publish(), b.out).toBe(0);
    expect(b.out).toContain("Made hack/main on origin.");
    expect(subjects()).toBe("Publish .crewlatch.json and tasks.yaml\nfirst");
    git(b.repo, "push", "-q", "origin", "--delete", "hack/main");
    git(b.repo, "branch", "-q", "-D", "hack/main");
    expect(await publish()).toBe(1);
    expect(b.out).toContain("origin has no hack/main yet");
  });

  it("publishes nothing that isn't right, and says when it can't", async () => {
    writeFileSync(file(), plan().replace("title: T api\n", ""));
    const before = here();
    expect(await publish()).toBe(1);
    expect(b.out).toContain("tasks.yaml:1");
    expect(b.out).toContain("nothing was published; fix that first");
    expect(here()).toEqual(before);
    writeFileSync(file(), plan());
    const hook = join(origin(), "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho no-entry >&2\nexit 1\n", { mode: 0o755 });
    expect(await publish()).toBe(1);
    expect(b.out).toContain("the push to hack/main failed. git said:");
    expect(b.out).toContain("no-entry");
    git(b.repo, "remote", "remove", "origin");
    expect(await publish()).toBe(1);
    expect(b.out).toContain("no remote called origin");
  });

  it("reads a file that is indented, and never puts a branch's odd name into a command", async () => {
    git(b.repo, "switch", "-q", "-c", "x;touch$IFS$PWD/pwned");
    writeFileSync(file(), plan().replace(/^/gm, "  ").trimEnd());
    expect(await publish(), b.out).toBe(0);
    expect(b.out).not.toContain("pwned");
    await b.run(["tasks", "check"]);
    expect(b.out).toContain("is valid: 2 tasks");
    expect(b.out).not.toContain("can't be merged");
  });
});
