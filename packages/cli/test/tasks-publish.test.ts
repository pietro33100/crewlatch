// SPDX-License-Identifier: Apache-2.0
// `crewlatch tasks publish` (A10, A20): how finish conditions get onto the
// integration branch, where merges read them. Only a person can do it, and it
// leaves the checkout, the local branches and what is staged as they were.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadRepo } from "../../local/src/repo.js";
import { publish as publishFiles } from "../src/tasks/publish.js";
import { Bench, git } from "./support/bench.js";

const posix = process.platform !== "win32";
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
afterEach(() => {
  vi.unstubAllEnvs();
  b.remove();
});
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
      /not through Claude Code, run this in the repo:\n.*crewlatch(?:\.cmd)?'? tasks publish\n/,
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
    expect(b.asked).toEqual([]); // nobody is there to answer
    git(b.repo, "branch", "task/api", "origin/hack/main");
    expect(() => git(b.repo, "switch", "-q", "task/api")).toThrow();
    const settle = /^ {2}git (checkout .*)$/m.exec(b.out)?.[1] ?? "";
    git(b.repo, ...settle.split(" "));
    git(b.repo, "switch", "-q", "task/api");
    expect(git(b.repo, "status", "--porcelain")).toBe("");
    expect(await publish()).toBe(0);
    expect(b.out).toContain("nothing to publish");
  });

  it("settles them itself after a person's yes, and brings the integration branch along", async () => {
    b.interactive = true;
    const question = "Do that now? [y/N] ";
    git(b.repo, "branch", "task/api", "main");
    b.answers = ["n"];
    expect(await publish()).toBe(0);
    expect(b.asked.at(-1)).toBe(question);
    expect(git(b.repo, "status", "--porcelain")).not.toBe("");
    // From a branch of their own: the copies are as published, and that branch stays where it is.
    writeFileSync(file(), plan({ page: "test -d page" }));
    const main = git(b.repo, "rev-parse", "HEAD");
    b.answers = ["y"];
    expect(await publish(), b.out).toBe(0);
    expect(git(b.repo, "rev-parse", "HEAD")).toBe(main);
    expect(git(b.repo, "diff", "origin/hack/main", "--", "tasks.yaml", ".crewlatch.json")).toBe("");
    // On the integration branch itself, nothing is left over.
    git(b.repo, "switch", "-q", "hack/main");
    writeFileSync(file(), plan({ last: "test -d last" }));
    writeFileSync(join(b.repo, "mine.txt"), "mine\n");
    b.answers = ["y"];
    expect(await publish(), b.out).toBe(0);
    expect(git(b.repo, "rev-parse", "HEAD")).toBe(git(b.repo, "rev-parse", "origin/hack/main"));
    expect(git(b.repo, "status", "--porcelain")).toBe("?? mine.txt");
    expect(b.out).toContain("This clone's copies are the published ones now.");
  });

  it("doesn't touch copies that changed while it asked", async () => {
    b.interactive = true;
    const io = b.io.bind(b);
    b.io = (cwd) => ({
      ...io(cwd),
      ask: async () => {
        writeFileSync(file(), plan({ later: "test -d later" }));
        return "y";
      },
    });
    expect(await publish()).toBe(0);
    expect(readFileSync(file(), "utf8")).toBe(plan({ later: "test -d later" }));
    expect(b.out).toContain("changed while this waited, so they stay as they are");
  });

  it("settles them with what it published, also in a clone that follows one other branch", async () => {
    // As `git clone --single-branch` makes it: a push doesn't move origin/hack/main here.
    git(b.repo, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
    expect(await publish()).toBe(0);
    writeFileSync(file(), plan({ page: "test -d page" }));
    b.interactive = true;
    b.answers = ["y"];
    expect(await publish(), b.out).toBe(0);
    expect(readFileSync(file(), "utf8")).toBe(plan({ page: "test -d page" }));
    expect(git(b.repo, "rev-parse", "origin/hack/main")).toBe(
      git(origin(), "rev-parse", "hack/main"),
    );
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

  it("never takes back a teammate's tasks that this clone hasn't got", async () => {
    const theirs = { theirs: "pnpm test theirs" };
    const setTest = (test_cmd: string): void => {
      const f = join(b.repo, ".crewlatch.json");
      const c = JSON.parse(readFileSync(f, "utf8")) as object;
      writeFileSync(f, JSON.stringify({ ...c, test_cmd }));
    };
    expect(await publish()).toBe(0);
    theyPush("tasks.yaml", plan(theirs));
    // Only the config changed here, and then nothing at all.
    setTest("pnpm test");
    expect(await publish()).toBe(0);
    expect(b.out).toContain("tasks.yaml hasn't changed here, and hack/main has a newer one");
    expect(await publish()).toBe(0);
    expect(b.out).toContain("nothing to publish");
    expect(onOrigin()).toBe(plan(theirs).trim());
    // A change here goes in beside theirs, and so does the next one.
    for (const mine of ["api2", "api3"]) {
      writeFileSync(file(), plan({ api: mine }));
      expect(await publish(), b.out).toBe(0);
      expect(b.out).not.toContain("no longer has");
      expect(onOrigin()).toBe(plan({ api: mine, ...theirs }).trim());
    }
    // Once their version is here, leaving a task out is meant, and is said.
    git(b.repo, "checkout", "origin/hack/main", "--", "tasks.yaml");
    writeFileSync(file(), plan({ api: "api3" }));
    expect(await publish(), b.out).toBe(0);
    expect(b.out).toContain("Also changed, for everyone:\n  tasks.yaml no longer has theirs\n");
    expect(onOrigin()).toBe(plan({ api: "api3" }).trim());
  });

  it("says what else changes for everyone", async () => {
    expect(await publish()).toBe(0);
    const f = join(b.repo, ".crewlatch.json");
    const c = JSON.parse(readFileSync(f, "utf8")) as { relay: string };
    const guard = { agents: "warn", people: "warn" };
    writeFileSync(f, JSON.stringify({ ...c, relay: "wss://elsewhere.example", guard }));
    expect(await publish()).toBe(0);
    expect(b.out).toContain(`  relay is "wss://elsewhere.example" now, and was "${c.relay}"\n`);
    expect(b.out).toContain('  guard is {"agents":"warn","people":"warn"} now, and was {');
    expect(b.out).not.toContain("room is");
  });

  it("doesn't publish a setting it doesn't know: a typo would switch a check off unseen", async () => {
    const f = join(b.repo, ".crewlatch.json");
    const c = JSON.parse(readFileSync(f, "utf8")) as object;
    const before = git(origin(), "rev-parse", "hack/main");
    writeFileSync(f, JSON.stringify({ ...c, tset_cmd: "pnpm test", guard: { person: "block" } }));
    expect(await publish()).toBe(1);
    expect(b.out).toContain("doesn't know these settings: tset_cmd, guard.person");
    expect(git(origin(), "rev-parse", "hack/main")).toBe(before);
    // One that a teammate's newer version put there is no reason to stop publishing tasks.
    const newer = JSON.stringify({ ...c, from_the_future: 1 });
    theyPush(".crewlatch.json", newer);
    writeFileSync(f, newer);
    expect(await publish(), b.out).toBe(0);
    expect(onOrigin()).toBe(plan().trim());
    // Nor is it in the way of a setting that this version does know.
    writeFileSync(f, JSON.stringify({ ...c, from_the_future: 1, test_cmd: "pnpm test" }));
    expect(await publish(), b.out).toBe(0);
    expect(onOrigin(".crewlatch.json")).toContain('"from_the_future":1,"test_cmd":"pnpm test"');
    writeFileSync(f, JSON.stringify({ ...c, from_the_future: 2 }));
    expect(await publish()).toBe(1);
    expect(b.out).toContain("doesn't know these settings: from_the_future");
  });

  it.runIf(posix)("lets git and ssh ask the person at the terminal, and only them", async () => {
    const log = join(b.dir, "ssh-log");
    const ssh = join(b.dir, "ssh");
    const vars = ["GIT_TERMINAL_PROMPT", "SSH_ASKPASS_REQUIRE", "GCM_INTERACTIVE"];
    const show = vars.map((v) => `\${${v}-unset}`).join(" ");
    const group = '$(ps -o pgid= -p $$ | tr -d " ")';
    writeFileSync(ssh, `#!/bin/sh\necho "${show} ${group}" >> "${log}"\nexit 1\n`, { mode: 0o755 });
    vi.stubEnv("GIT_SSH_COMMAND", ssh);
    git(b.repo, "remote", "set-url", "origin", "ssh://git@example.invalid/x.git");
    const mine = execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], {
      encoding: "utf8",
    });
    for (const [interactive, says] of [
      [true, `unset unset unset ${mine.trim()}`],
      [false, "0 never never "],
    ] as const) {
      b.interactive = interactive;
      rmSync(log, { force: true });
      expect(await publish()).toBe(1);
      expect(b.out).toContain("can't reach origin");
      const heard = readFileSync(log, "utf8").trim();
      if (interactive) expect(heard).toBe(says);
      else expect(heard.startsWith(says) && !heard.endsWith(` ${mine.trim()}`)).toBe(true);
    }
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
