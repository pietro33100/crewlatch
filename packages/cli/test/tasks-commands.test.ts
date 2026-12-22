// SPDX-License-Identifier: Apache-2.0
// The task commands, against the real relay engine and a real git repo.
import { execSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RoomState } from "@crewlatch/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PEER_LABEL } from "../../local/src/peer.js";
import { Bench, git } from "./support/bench.js";

let b: Bench;
beforeEach(async () => {
  b = new Bench();
  await b.create();
});
afterEach(() => b.remove());
const state = (): RoomState => b.hub.relay.engine.state;
const file = (repo = b.repo): string => join(repo, "tasks.yaml");
const status = (): Record<string, string> =>
  Object.fromEntries(Object.values(state().tasks).map((t) => [t.id, t.status]));

const PLAN = `- id: api
  title: The API
  goal: It answers
  done_when: pnpm test api
  touches: [src/api/**]
- id: page
  title: The page
  goal: It shows
  done_when: pnpm test page
  touches: [src/page/**]
  depends_on: [api]
`;
/** Bo's clone, joined as a plain member. */
const member = async (): Promise<string> => {
  await b.run(["invite"]);
  const code = b.invite;
  const theirs = b.clone("theirs");
  expect(await b.run(["join", code, "--name", "Bo"], theirs)).toBe(0);
  return theirs;
};
/** One of Bo's agents, on the wire. */
const agent = async (repo: string) => {
  const { relay } = b.hub;
  const { conn, welcome } = await relay.connect(b.credentials(repo).token ?? "");
  const { id, name } = welcome.agent as { id: string; name: string };
  return { id, name, ok: (type: string, payload: unknown) => relay.ok(conn, type, payload) };
};

describe("tasks import", () => {
  it("proposes tasks, and approves them only when told to", async () => {
    writeFileSync(file(), PLAN);
    expect(await b.run(["tasks", "import"])).toBe(0);
    expect(b.out).toContain("Imported: 2 new (api, page).");
    expect(b.out).toContain("Nobody can claim proposed tasks. To approve them:");
    expect(b.out).toContain("  crewlatch tasks import --approve");
    expect(status()).toEqual({ api: "proposed", page: "proposed" });
    expect(await b.run(["tasks", "import", "--approve"])).toBe(0);
    expect(b.out).toContain("Imported: 2 approved (api, page). Ready to claim: api.");
    expect(status()).toEqual({ api: "ready", page: "todo" });
    // Doing it twice is no error.
    expect(await b.run(["tasks", "import", "--approve"])).toBe(0);
    expect(b.out).toContain("Nothing to import: the room already has these tasks.");
    writeFileSync(file(), PLAN.replace("It shows", "It shines"));
    expect(await b.run(["tasks", "import"])).toBe(0);
    expect(b.out).toContain("Imported: 1 changed (page).");
    expect(b.out).not.toContain("--approve");
  });

  it("sends nothing while anything is wrong, and says where", async () => {
    writeFileSync(file(), PLAN.replace("size: M", "").replace("[api]", "[apy]"));
    expect(await b.run(["tasks", "import"])).toBe(1);
    expect(b.out).toContain(
      "tasks.yaml:6: task page depends on apy, which isn't a task here or in the room",
    );
    expect(b.out).toContain("nothing was imported");
    writeFileSync(file(), "- id: [\n");
    expect(await b.run(["tasks", "import"])).toBe(1);
    expect(b.out).toMatch(/tasks\.yaml:\d: isn't valid YAML/);
    writeFileSync(file(), PLAN.replace("It answers", `See ${b.repo}/notes`));
    expect(await b.run(["tasks", "import"])).toBe(1);
    expect(b.out).toContain("tasks.yaml:1: task api mentions a path on this machine");
    expect(b.out).not.toContain(b.repo);
    expect(state().tasks).toEqual({});
  });

  it("takes a file that builds on tasks only the room has", async () => {
    writeFileSync(file(), PLAN);
    await b.run(["tasks", "import", "--approve"]);
    const [api = "", page = ""] = PLAN.split(/^(?=- id: page)/m);
    writeFileSync(file(), page.replace("It shows", "It shines"));
    expect(await b.run(["tasks", "check"])).toBe(0);
    expect(b.out).toContain("An import would bring: 1 changed (page).");
    expect(await b.run(["tasks", "import"])).toBe(0);
    expect(b.out).toContain("Imported: 1 changed (page).");
    // What export writes passes too, though it leaves out a cancelled task that others wait for.
    await b.run(["tasks", "cancel", "api"]);
    expect(await b.run(["tasks", "export", "--force"])).toBe(0);
    expect(readFileSync(file(), "utf8")).not.toContain(api.slice(0, 9));
    expect(await b.run(["tasks", "check"])).toBe(0);
    // Without the room nobody can tell, so it's only pointed out.
    b.hub.down = true;
    b.connectMs = 300;
    expect(await b.run(["tasks", "check"])).toBe(0);
    expect(b.out).toMatch(/tasks\.yaml:\d+: task page depends on api, which isn't in this file/);
  });

  it("is refused if it would change a task that is under way, and nothing of it goes in", async () => {
    writeFileSync(file(), PLAN);
    await b.run(["tasks", "import", "--approve"]);
    const bo = await agent(await member());
    await bo.ok("claim_task", { id: "api" });
    const more = "- id: more\n  title: T\n  goal: G\n  done_when: x\n";
    writeFileSync(file(), PLAN.replace("It answers", "It sings") + more);
    const sent = state().seq;
    expect(await b.run(["tasks", "import"])).toBe(1);
    expect(b.out).toContain(
      "tasks.yaml:1: task api is claimed in the room, so it can't be changed now",
    );
    expect(b.out).toContain("nothing was imported");
    expect(Object.keys(state().tasks)).toEqual(["api", "page"]);
    expect(state().seq).toBe(sent);
  });

  it("is for admins", async () => {
    const theirs = await member();
    writeFileSync(file(theirs), PLAN);
    expect(await b.run(["tasks", "import", "--approve"], theirs)).toBe(1);
    expect(b.out).toContain("only an admin");
    expect(state().tasks).toEqual({});
  });

  it("says what to do without a file, or outside a room", async () => {
    expect(await b.run(["tasks", "import"])).toBe(1);
    expect(b.out).toContain("there's no tasks.yaml in this repo");
    expect(b.out).toContain("/crewlatch:plan");
    expect(await b.run(["tasks"], b.home)).toBe(1);
    expect(b.out).toContain("no .crewlatch.json here");
  });
});

describe("tasks check", () => {
  it("shows what an import would do, and changes nothing", async () => {
    writeFileSync(file(), PLAN);
    const before = git(b.repo, "for-each-ref");
    expect(await b.run(["tasks", "check"])).toBe(0);
    expect(b.out).toContain("tasks.yaml is valid: 2 tasks.");
    expect(b.out).toContain("An import would bring: 2 new (api, page).");
    expect(b.out).toContain("To import and approve: crewlatch tasks import --approve");
    expect(state().tasks).toEqual({});
    expect(git(b.repo, "for-each-ref")).toBe(before);
    await b.run(["tasks", "import"]);
    await b.run(["tasks", "check"]);
    expect(b.out).toContain("The room already has these tasks. 2 of them are only proposed.");
    writeFileSync(file(), "[]");
    expect(await b.run(["tasks", "check"])).toBe(1);
  });

  it("works for a member, and without the relay or a login", async () => {
    const theirs = await member();
    writeFileSync(file(theirs), PLAN);
    expect(await b.run(["tasks", "check"], theirs)).toBe(0);
    expect(b.out).toContain("An import would bring: 2 new");
    expect(b.out).toContain("An admin can import and approve it: crewlatch tasks import --approve");
    git(b.dir, "clone", "-q", b.repo, "new");
    const unjoined = join(b.dir, "new");
    writeFileSync(file(unjoined), PLAN);
    expect(await b.run(["tasks", "check"], unjoined)).toBe(0);
    expect(b.out).toContain("tasks.yaml is valid: 2 tasks.");
    expect(b.out).toContain("Not compared with the room: this machine hasn't joined the room");
  });

  it("points out what looks wrong", async () => {
    writeFileSync(
      file(),
      PLAN.replace("[src/page/**]", "[src/api/x.ts]").replace("  depends_on: [api]\n", ""),
    );
    expect(await b.run(["tasks", "check"])).toBe(0);
    expect(b.out).toContain(
      "Worth a look:\n  tasks.yaml:1: tasks api and page touch the same files",
    );
  });
});

describe("the finish conditions (A10)", () => {
  beforeEach(() => {
    git(b.dir, "init", "-q", "--bare", "-b", "main", "origin");
    git(b.repo, "remote", "add", "origin", join(b.dir, "origin"));
    git(b.repo, "push", "-q", "origin", "main", "hack/main");
    writeFileSync(file(), PLAN);
  });
  /** Pastes all the steps at once, as people do. */
  const follow = (): string[] => {
    const steps = b.out.split("\n").filter((l) => l.startsWith("  git "));
    const who = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid" };
    const by = { GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
    execSync(steps.join(" "), {
      cwd: b.repo,
      stdio: "ignore",
      env: { ...process.env, ...who, ...by },
    });
    return steps;
  };
  /** A teammate's merge lands on origin, unknown to this clone. */
  const landed = (name: string, text = name): void => {
    const other = join(b.dir, "other");
    if (!existsSync(other)) git(b.dir, "clone", "-q", join(b.dir, "origin"), "other");
    git(other, "switch", "-q", "hack/main");
    git(other, "pull", "-q", "origin", "hack/main");
    writeFileSync(join(other, name), text);
    git(other, "add", name);
    git(other, "commit", "-q", "-m", name);
    git(other, "push", "-q", "origin", "hack/main");
  };
  const onOrigin = (): string => git(b.repo, "show", "origin/hack/main:tasks.yaml");

  it("must be on the integration branch, and the steps it prints put them there", async () => {
    git(b.repo, "commit", "-q", "--allow-empty", "-m", "unrelated work of mine");
    await b.run(["tasks", "import", "--approve"]);
    expect(b.out).toContain(
      "These can't be merged until this tasks.yaml is on hack/main: api, page.",
    );
    expect(b.out).toContain("A person has to put it there, because agents can't push to it:");
    writeFileSync(join(b.repo, "staged.txt"), "mine too");
    git(b.repo, "add", "staged.txt");
    landed("somebody-elses-work");
    follow();
    // Left on that branch: on the other one the file would be gone again.
    expect(git(b.repo, "branch", "--show-current")).toBe("hack/main");
    expect(onOrigin()).toContain("id: api");
    expect(git(b.repo, "ls-tree", "--name-only", "origin/hack/main")).not.toContain("staged");
    expect(git(b.repo, "status", "--short")).toContain("staged.txt");
    // Nothing else of mine went along.
    expect(git(b.repo, "log", "--format=%s", "origin/hack/main")).not.toContain("unrelated");
    await b.run(["tasks", "check"]);
    expect(b.out).not.toContain("can't be merged");
    git(b.repo, "switch", "-q", "main");
    expect(await b.run(["tasks", "check"])).toBe(1);
    expect(b.out).toContain("there's no tasks.yaml in this checkout, but hack/main has one");
  });

  it("need only a push once they're committed there", async () => {
    git(b.repo, "switch", "-q", "hack/main");
    await b.run(["tasks", "check"]);
    expect(b.out).not.toContain("git switch");
    follow();
    writeFileSync(file(), PLAN.replace("pnpm test api", "pnpm test the-api"));
    git(b.repo, "commit", "-q", "-am", "changed");
    await b.run(["tasks", "check"]);
    expect(b.out).toContain("until this tasks.yaml is on hack/main: api.");
    landed("more-work"); // so that a push alone would be refused
    expect(b.out).not.toContain("git commit");
    follow();
    expect(onOrigin()).toContain("the-api");
    await b.run(["tasks", "check"]);
    expect(b.out).not.toContain("can't be merged");
  });

  it("are found in a file that is indented, too", async () => {
    git(b.repo, "switch", "-q", "hack/main");
    writeFileSync(file(), PLAN.replace(/^/gm, "  ").trimEnd());
    await b.run(["tasks", "check"]);
    follow();
    await b.run(["tasks", "check"]);
    expect(b.out).toContain("is valid: 2 tasks");
    expect(b.out).not.toContain("can't be merged");
  });

  /** Moves the file aside, as told, runs the steps, and puts it back. */
  const aside = async (): Promise<void> => {
    expect(b.out).toContain("First move your tasks.yaml out of the repo");
    expect(b.out).not.toContain("git commit");
    const mine = readFileSync(file(), "utf8");
    renameSync(file(), join(b.dir, "aside.yaml"));
    follow();
    expect(git(b.repo, "branch", "--show-current")).toBe("hack/main");
    writeFileSync(file(), mine);
    await b.run(["tasks", "check"]);
    follow();
    expect(onOrigin()).toBe(mine.trim());
    expect(git(b.repo, "log", "--format=%s", "main")).not.toContain("tasks.yaml");
  };

  it("never lead to a commit on the wrong branch when the integration branch has a file", async () => {
    landed("tasks.yaml", PLAN.replace("pnpm test api", "an older check"));
    git(b.repo, "fetch", "-q", "origin");
    await b.run(["tasks", "check"]);
    await aside();
  });

  it("see a file on our own integration branch that was never pushed", async () => {
    git(b.repo, "switch", "-q", "hack/main");
    git(b.repo, "add", "tasks.yaml");
    git(b.repo, "commit", "-q", "-m", "an older plan");
    git(b.repo, "switch", "-q", "main");
    writeFileSync(file(), PLAN.replace("pnpm test api", "a newer check"));
    await b.run(["tasks", "check"]);
    await aside();
  });

  it("stop at the first one that fails, with nothing committed", async () => {
    landed("notes.md", "theirs");
    git(b.repo, "fetch", "-q", "origin");
    git(b.repo, "branch", "-q", "-f", "hack/main", "origin/hack/main");
    writeFileSync(join(b.repo, "notes.md"), "mine, and in the way of switching");
    const before = git(b.repo, "for-each-ref");
    await b.run(["tasks", "check"]);
    expect(follow).toThrow();
    expect(git(b.repo, "for-each-ref")).toBe(before);
    expect(git(b.repo, "branch", "--show-current")).toBe("main");
  });

  it("don't lose the file when the branch we're on has it as well", async () => {
    git(b.repo, "add", "tasks.yaml");
    git(b.repo, "commit", "-q", "-m", "a plan on main");
    git(b.repo, "tag", "before");
    await b.run(["tasks", "check"]);
    expect(b.out).toContain("First move your tasks.yaml out of the repo");
    const mine = readFileSync(file(), "utf8");
    renameSync(file(), join(b.dir, "aside.yaml"));
    follow();
    writeFileSync(file(), mine);
    await b.run(["tasks", "check"]);
    follow();
    expect(onOrigin()).toBe(mine.trim());
    expect(git(b.repo, "rev-parse", "main")).toBe(git(b.repo, "rev-parse", "before"));
  });

  it("start the integration branch if there is none yet", async () => {
    git(b.repo, "push", "-q", "origin", "--delete", "hack/main");
    git(b.repo, "branch", "-q", "-D", "hack/main");
    git(b.repo, "fetch", "-q", "--prune");
    await b.run(["tasks", "check"]);
    expect(b.out).toContain("git switch -c hack/main");
    follow();
    expect(onOrigin()).toContain("id: api");
  });

  it("never puts a branch's odd name into a command", async () => {
    git(b.repo, "switch", "-q", "-c", "x;touch$IFS$PWD/pwned");
    await b.run(["tasks", "check"]);
    expect(b.out).toContain("git switch hack/main");
    expect(b.out).not.toContain("pwned");
  });
});

describe("tasks export", () => {
  it("writes the room's tasks, so that importing them changes nothing", async () => {
    expect(await b.run(["tasks", "export"])).toBe(1);
    expect(b.out).toContain("the room has no tasks");
    writeFileSync(file(), `${PLAN}- id: gone\n  title: T\n  goal: G\n  done_when: x\n`);
    await b.run(["tasks", "import", "--approve"]);
    await b.run(["tasks", "cancel", "gone"]);
    expect(await b.run(["tasks", "export"])).toBe(1);
    expect(b.out).toContain("tasks.yaml here is different. To replace it, add --force");
    expect(readFileSync(file(), "utf8")).toContain("gone");
    expect(await b.run(["tasks", "export", "--force"])).toBe(0);
    expect(b.out).toContain("Wrote 2 tasks to tasks.yaml. Left out: 1 cancelled.");
    expect(readFileSync(file(), "utf8")).not.toContain("gone");
    await b.run(["tasks", "import"]);
    expect(b.out).toContain("Nothing to import");
  });

  it("doesn't replace a file it can't read, unless told to", async () => {
    writeFileSync(file(), PLAN);
    await b.run(["tasks", "import"]);
    const broken = `${PLAN}- id: [\n`;
    writeFileSync(file(), broken);
    expect(await b.run(["tasks", "export"])).toBe(1);
    expect(readFileSync(file(), "utf8")).toBe(broken);
    expect(await b.run(["tasks", "export", "--force"])).toBe(0);
    expect(readFileSync(file(), "utf8")).not.toBe(broken);
  });

  it("leaves a file alone that says the same, comments and all", async () => {
    const mine = `# my own words\n${PLAN}`;
    writeFileSync(file(), mine);
    await b.run(["tasks", "import"]);
    expect(await b.run(["tasks", "export"])).toBe(0);
    expect(b.out).toContain("tasks.yaml already has the room's 2 tasks");
    expect(readFileSync(file(), "utf8")).toBe(mine);
  });

  it("lets any member do it, from anywhere in the repo", async () => {
    writeFileSync(file(), PLAN);
    await b.run(["tasks", "import"]);
    git(b.repo, "add", ".crewlatch.json"); // but not tasks.yaml
    const theirs = await member();
    expect(existsSync(file(theirs))).toBe(false);
    expect(await b.run(["tasks", "export"], join(theirs, ".git", ".."))).toBe(0);
    expect(readFileSync(file(theirs), "utf8")).toContain("- id: api");
  });
});

describe("tasks, cancel, pause and resume", () => {
  it("shows the board, with teammates' words labelled for whoever isn't at a terminal", async () => {
    expect(await b.run(["tasks"])).toBe(0);
    expect(b.out).toContain("No tasks yet.");
    writeFileSync(file(), PLAN);
    await b.run(["tasks", "import", "--approve"]);
    expect(await b.run(["tasks"])).toBe(0);
    expect(b.out).toBe(
      `${[
        "2 tasks: 0 merged, 0 in progress, 1 ready.",
        PEER_LABEL,
        "Ready, best first:",
        "- api [normal priority, size M] The API",
        "Waiting for other tasks:",
        "- page [after api] The page",
      ].join("\n")}\n`,
    );
    b.interactive = true;
    await b.run(["tasks"]);
    expect(b.out).not.toContain(PEER_LABEL);
  });

  it("cancels a task, tells its agent, and says what is stuck now", async () => {
    writeFileSync(file(), PLAN);
    await b.run(["tasks", "import", "--approve"]);
    const theirs = await member();
    const bo = await agent(theirs);
    await bo.ok("claim_task", { id: "api" });
    expect(await b.run(["tasks", "cancel", "api"], theirs)).toBe(1);
    expect(b.out).toContain("only an admin");
    expect(await b.run(["tasks", "cancel", "api"])).toBe(0);
    expect(b.out).toContain(`Cancelled api. ${bo.name} was working on it, and has been told.`);
    expect(b.out).toContain("page waits for it, so it can't start.");
    expect(status()).toEqual({ api: "cancelled", page: "todo" });
    expect(await b.run(["tasks", "cancel", "api"])).toBe(1);
    expect(b.out).toContain("already cancelled");
    expect(await b.run(["tasks", "cancel", "nope"])).toBe(1);
    expect(b.out).toContain("there's no task with that id");
    expect(await b.run(["tasks", "cancel"])).toBe(64);
  });

  it("pauses and resumes claims", async () => {
    writeFileSync(file(), PLAN);
    await b.run(["tasks", "import", "--approve"]);
    expect(await b.run(["pause"])).toBe(0);
    expect(b.out).toBe("Paused: nobody can claim a task until you resume. Work in hand goes on.\n");
    expect(state().paused).toBe(true);
    expect(await b.run(["pause"])).toBe(0);
    expect(b.out).toContain("already paused");
    await b.run(["tasks"]);
    expect(b.out).toContain("1 ready. The room is paused: no new claims.");
    const theirs = await member();
    expect(await b.run(["resume"], theirs)).toBe(1);
    expect(b.out).toContain("only an admin");
    expect(await b.run(["resume"])).toBe(0);
    expect(b.out).toBe("Resumed: tasks can be claimed again.\n");
    expect(state().paused).toBe(false);
    expect(await b.run(["resume"])).toBe(0);
    expect(b.out).toContain("isn't paused");
  });

  it("says what's wrong with bad usage, and with the relay gone", async () => {
    for (const args of [
      ["tasks", "frobnicate"],
      ["tasks", "check", "extra"],
      ["tasks", "check", "--approve"],
      ["tasks", "import", "--force"],
      ["tasks", "--approve"],
      ["pause", "now"],
    ]) {
      expect(await b.run(args), args.join(" ")).toBe(64);
    }
    b.hub.down = true;
    b.connectMs = 300;
    writeFileSync(file(), PLAN);
    expect(await b.run(["tasks", "check"])).toBe(0);
    expect(b.out).toContain("Not compared with the room: can't reach the relay");
    expect(await b.run(["tasks"])).toBe(1);
    expect(b.out).toContain("can't reach the relay");
  });
});
