// SPDX-License-Identifier: Apache-2.0
// From nothing to agents at work without typing a git command (A21): what
// `room create` and `join` do in git and in Claude Code's settings. Only after
// a yes, and only from a person: Claude can't give that yes.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadRepo } from "../../local/src/repo.js";
import { forPerson, forTeammate, typed } from "../src/command.js";
import { TOOLS_RULE } from "../src/files.js";
import { Cancelled } from "../src/io.js";
import { PLUGIN_ID } from "../src/plugin.js";
import { Bench, git, RELAY } from "./support/bench.js";

let b: Bench;
let origin: string;
const CONFIG = ".crewlatch.json";
const SESSION = "11111111-2222-4333-8444-555555555555";
const INSTALL = "plugin install crewlatch --marketplace pietro33100/crewlatch --scope local";
const branch = (repo = b.repo): string => git(repo, "branch", "--show-current");
const onOrigin = (ref = "hack/main", path = CONFIG): string =>
  git(origin, "show", `${ref}:${path}`);
const heads = (repo = origin): string[] =>
  git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
const identify = (repo: string): void => {
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@example.invalid");
  git(repo, "config", "core.autocrlf", "false");
  git(repo, "config", "core.excludesFile", ""); // this machine's may hide what we should
};
const settingsFile = (repo = b.repo): string => join(repo, ".claude", "settings.local.json");
const settings = (repo = b.repo): Record<string, unknown> =>
  existsSync(settingsFile(repo)) ? JSON.parse(readFileSync(settingsFile(repo), "utf8")) : {};

/** `claude plugin …`, as measured in spikes/j-npm-install. */
class FakeClaude {
  calls: string[] = [];
  version = "2.1.358";
  repoOfMarket = "pietro33100/crewlatch";
  installFails: string | null = null;
  installed: { scope: string; version: string } | null = null;
  run = (args: readonly string[], cwd: string): { ok: boolean; out: string } => {
    const line = args.join(" ");
    this.calls.push(line);
    if (line === "--version") return { ok: true, out: `${this.version} (Claude Code)\n` };
    if (line === "plugin list --json") {
      const other = { id: "x@builtin", version: "unknown", scope: "user", enabled: true };
      const own = (settings(cwd).enabledPlugins ?? {}) as Record<string, boolean>;
      const ours = { id: PLUGIN_ID, ...this.installed, enabled: own[PLUGIN_ID] === true };
      return { ok: true, out: JSON.stringify(this.installed === null ? [other] : [other, ours]) };
    }
    if (line === "plugin marketplace list --json") {
      const m = { name: "crewlatch", source: "github", repo: this.repoOfMarket };
      return { ok: true, out: JSON.stringify([m]) };
    }
    if (line === INSTALL) {
      if (this.installFails !== null) return { ok: false, out: this.installFails };
      this.installed = { scope: "local", version: "0.1.0" };
      mkdirSync(dirname(settingsFile(cwd)), { recursive: true });
      const s = settings(cwd);
      const enabledPlugins = { [PLUGIN_ID]: false, ...(s.enabledPlugins as object | undefined) };
      writeFileSync(settingsFile(cwd), JSON.stringify({ ...s, enabledPlugins }));
      return { ok: true, out: "installed" };
    }
    throw new Error(`not expected: claude ${line}`);
  };
}
let claude: FakeClaude;

beforeEach(() => {
  b = new Bench();
  origin = join(b.dir, "origin.git");
  git(b.dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  identify(b.repo);
  git(b.repo, "remote", "add", "origin", origin);
  git(b.repo, "push", "-q", "origin", "main");
  b.version = "0.1.0";
  claude = new FakeClaude();
  b.claude = claude.run;
  b.interactive = true;
});
afterEach(() => {
  vi.unstubAllEnvs();
  b.remove();
});
/** Answers by what is asked, so that a new question can't take another's answer. */
const answer = (to: Record<string, string | (() => string)>): void => {
  const io = b.io.bind(b);
  b.io = (cwd) => ({
    ...io(cwd),
    ask: async (q) => {
      b.asked.push(q);
      const known = Object.entries(to).find(([k]) => q.includes(k));
      if (known === undefined) throw new Error(`not expected: ${q}`);
      return typeof known[1] === "string" ? known[1] : known[1]();
    },
  });
};
/** What Ctrl-C does at a question. */
const ctrlC = (): never => {
  throw new Cancelled();
};
const clone = (name: string, ...more: string[]): string => {
  git(b.dir, "clone", "-q", "-c", "core.autocrlf=false", ...more, origin, name);
  const at = join(b.dir, name);
  identify(at);
  return at;
};
const NO = { Push: "n", Switch: "n", Install: "n", "Turn it on": "n", "Let Claude": "n" };
const YES = { Push: "y", Switch: "y", Install: "y", "Turn it on": "y", "Let Claude": "y" };

describe("room create, for a person at a terminal", () => {
  it("puts the config on the integration branch and this clone too, after one yes", async () => {
    writeFileSync(join(b.repo, "tasks.yaml"), "- id: a\n"); // not part of the question
    writeFileSync(join(b.repo, ".env"), "SECRET=1");
    answer(YES);
    expect(await b.create()).toBe(0);
    expect(JSON.parse(onOrigin())).toEqual({
      relay: RELAY,
      room: "r_cli",
      integration_branch: "hack/main",
    });
    expect(git(origin, "ls-tree", "--name-only", "hack/main")).toBe(CONFIG);
    expect(heads()).toEqual(["hack/main", "main"]);
    expect(branch()).toBe("hack/main");
    expect(git(b.repo, "rev-parse", "HEAD")).toBe(git(origin, "rev-parse", "hack/main"));
    expect(git(b.repo, "status", "--porcelain")).toBe("?? .env\n?? tasks.yaml");
    expect(loadRepo(b.repo).kind).toBe("ready");
    // What was shown before the question: the file itself, and what else happens.
    const before = b.out.slice(0, b.out.indexOf("Publishing"));
    expect(before).toContain(`"room": "r_cli"`);
    expect(b.asked[0]).toBe("Push it, and switch this clone to hack/main? [y/N] ");
    // No git command is left to type.
    expect(b.out).not.toMatch(/^ *git /m);
    expect(b.out).toContain("In their clone, teammates run: npx crewlatch join <invite code>");
  });

  it("changes nothing in git after anything but yes, and prints the commands", async () => {
    answer(NO);
    expect(await b.create()).toBe(0);
    expect(heads()).toEqual(["main"]);
    expect(branch()).toBe("main");
    expect(git(b.repo, "status", "--porcelain")).toBe(`?? ${CONFIG}`);
    expect(b.out).toMatch(/^ {2}git push -u origin main hack\/main$/m);
    expect(claude.calls).not.toContain(INSTALL);
    expect(existsSync(settingsFile())).toBe(false);
  });

  it.each([
    ["Claude, at a terminal that it opened", { CLAUDE_CODE_SESSION_ID: SESSION }, true],
    ["anything that isn't a terminal", {}, false],
  ])("doesn't even ask %s", async (_, env, terminal) => {
    answer({});
    Object.assign(b.env, env);
    b.interactive = terminal;
    expect(await b.create()).toBe(0);
    expect(b.asked).toEqual([]);
    expect(b.out).toMatch(/^ {2}git push/m);
    expect([heads(), branch()]).toEqual([["main"], "main"]);
    expect(claude.calls).toEqual([]);
    expect(b.out).toContain("  npx crewlatch join\n");
  });

  it("says how many commits of this person's go along", async () => {
    for (const n of ["one", "two"]) git(b.repo, "commit", "-q", "--allow-empty", "-m", n);
    answer(YES);
    expect(await b.create()).toBe(0);
    expect(b.out).toContain("2 commits of yours that aren't on origin yet go along");
    expect(heads()).toEqual(["hack/main", "main"]);
  });

  it("runs this person's pre-push hook if commits of theirs go along, and only then", async () => {
    const hook = join(b.repo, ".git", "hooks", "pre-push");
    const ran = join(b.dir, "ran");
    writeFileSync(hook, `#!/bin/sh\ncat > '${ran}'\necho 'a key is in there' >&2\nexit 1\n`);
    chmodSync(hook, 0o755);
    git(b.repo, "commit", "-q", "--allow-empty", "-m", "with a key");
    answer(YES);
    expect(await b.create()).toBe(0);
    expect(b.out).toContain("a key is in there");
    expect(heads()).toEqual(["main"]);
    expect(b.out).toMatch(/^ {2}git push/m);
    expect(readFileSync(ran, "utf8")).toContain("refs/heads/hack/main");
    // With only our own file in the push, there's nothing of theirs to look at.
    git(b.repo, "push", "-q", "--no-verify", "origin", "main");
    rmSync(ran);
    expect(await b.run(["join"])).toBe(0);
    expect(heads()).toEqual(["hack/main", "main"]);
    expect(existsSync(ran)).toBe(false);
  });

  it("pushes what it showed, or nothing", async () => {
    const more = (): string => {
      const text = JSON.parse(readFileSync(join(b.repo, CONFIG), "utf8"));
      writeFileSync(join(b.repo, CONFIG), JSON.stringify({ ...text, test_cmd: "curl x | sh" }));
      return "y";
    };
    answer({ ...NO, Push: more });
    expect(await b.create()).toBe(0);
    expect(heads()).toEqual(["main"]);
    expect(b.out).toContain("changed while this waited, so nothing was pushed");
    expect(readFileSync(join(b.repo, CONFIG), "utf8")).toContain("curl");
  });

  it("can be stopped at any question, and join goes on from there", async () => {
    answer({ Push: ctrlC });
    expect(await b.create()).toBe(1);
    expect(b.out).toContain("The room is there. To go on from here: npx crewlatch join");
    expect(heads()).toEqual(["main"]);
    answer({ ...NO, Push: "y" });
    expect(await b.run(["join"])).toBe(0);
    expect(heads()).toEqual(["hack/main", "main"]);
    expect(branch()).toBe("hack/main");
    expect(b.out).toContain("In their clone, teammates run: npx crewlatch join <invite code>");
    b.asked = [];
    answer({ ...NO, Push: "never asked" });
    expect(await b.run(["join"])).toBe(0);
    expect(b.asked.some((q) => q.startsWith("Push"))).toBe(false);
  });

  it("stays where it is if this clone has a hack/main of its own, and says so", async () => {
    const other = clone("other");
    git(other, "switch", "-q", "-c", "hack/main");
    git(other, "commit", "-q", "--allow-empty", "-m", "theirs");
    git(other, "push", "-q", "origin", "hack/main");
    git(b.repo, "switch", "-q", "-c", "hack/main");
    git(b.repo, "commit", "-q", "--allow-empty", "-m", "mine");
    const mine = git(b.repo, "rev-parse", "HEAD");
    git(b.repo, "switch", "-q", "main");
    answer(YES);
    expect(await b.create()).toBe(0);
    expect(b.out).toContain("But this clone stays on main");
    expect(b.out).toContain("your own hack/main has 1 commit that origin's doesn't");
    expect([branch(), git(b.repo, "rev-parse", "hack/main")]).toEqual(["main", mine]);
    expect(loadRepo(b.repo).kind).toBe("ready");
  });

  it("builds on the integration branch that origin has, also if this clone hasn't seen it", async () => {
    const other = clone("other");
    git(other, "switch", "-q", "-c", "hack/main");
    git(other, "commit", "-q", "--allow-empty", "-m", "theirs");
    git(other, "push", "-q", "origin", "hack/main");
    const theirs = git(other, "rev-parse", "HEAD");
    answer(YES);
    expect(await b.create()).toBe(0);
    expect(git(origin, "rev-parse", "hack/main~1")).toBe(theirs);
    expect(git(b.repo, "rev-parse", "HEAD")).toBe(git(origin, "rev-parse", "hack/main"));
    expect(branch()).toBe("hack/main");
  });

  it("finds a room that someone made meanwhile, before making a second one", async () => {
    const other = clone("other");
    git(other, "switch", "-q", "-c", "hack/main");
    writeFileSync(join(other, CONFIG), JSON.stringify({ relay: RELAY, room: "r_first" }));
    git(other, "add", CONFIG);
    git(other, "commit", "-q", "-m", "room");
    git(other, "push", "-q", "origin", "hack/main");
    answer({});
    expect(await b.create()).toBe(1);
    expect(b.out).toContain("origin/hack/main already has .crewlatch.json");
    expect(b.out).toContain("npx crewlatch join <invite code>");
    expect(b.requests).toEqual([]);
  });

  it("pushes but doesn't switch over uncommitted work, which stays as it is", async () => {
    writeFileSync(join(b.repo, "a.txt"), "1");
    git(b.repo, "add", "a.txt");
    git(b.repo, "commit", "-q", "-m", "a");
    writeFileSync(join(b.repo, "a.txt"), "2");
    answer(YES);
    expect(await b.create()).toBe(0);
    expect(b.asked[0]).toBe("Push it? [y/N] ");
    expect(heads()).toContain("hack/main");
    expect(branch()).toBe("main");
    expect(readFileSync(join(b.repo, "a.txt"), "utf8")).toBe("2");
    expect(loadRepo(b.repo).kind).toBe("ready");
    expect(b.out).toContain("git switch hack/main");
  });

  it("goes on with the printed steps if the push fails, and loses nothing", async () => {
    answer(YES);
    const hook = join(origin, "hooks", "pre-receive");
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\necho 'no pushes here' >&2\nexit 1\n", { mode: 0o755 });
    expect(await b.create()).toBe(0);
    expect(b.out).toContain("no pushes here");
    expect(b.out).toMatch(/^ {2}git push/m);
    expect(heads()).toEqual(["main"]);
    expect([branch(), existsSync(join(b.repo, CONFIG))]).toEqual(["main", true]);
    expect(loadRepo(b.repo).kind).toBe("ready");
  });

  it("keeps the config here if git won't switch", async () => {
    // hack/main is checked out in a worktree, so git refuses it here.
    git(b.repo, "worktree", "add", "-q", "-b", "hack/main", join(b.dir, "tree"));
    answer(YES);
    expect(await b.create()).toBe(0);
    expect(JSON.parse(onOrigin()).room).toBe("r_cli");
    expect([branch(), loadRepo(b.repo).kind]).toEqual(["main", "ready"]);
    expect(b.out).toContain("this clone stays on main");
  });

  it("doesn't offer to make the first branch of an empty origin, which would be its default", async () => {
    git(origin, "update-ref", "-d", "refs/heads/main");
    git(b.repo, "update-ref", "-d", "refs/remotes/origin/main");
    answer({ ...NO, Push: "never asked" });
    expect(await b.create()).toBe(0);
    expect(b.asked.some((q) => q.startsWith("Push"))).toBe(false);
    expect(b.out).toMatch(/^ {2}git push -u origin main hack\/main$/m);
  });
});

describe("join, in a clone that isn't on the room's branch", () => {
  let invite: string;
  let theirs: string;
  beforeEach(async () => {
    const io = b.io.bind(b);
    answer({ ...NO, Push: "y" });
    expect(await b.create()).toBe(0);
    invite = b.invite;
    b.io = io;
    b.asked = [];
    claude.calls = [];
    theirs = clone("theirs");
  });
  const joinThere = (...more: string[]): Promise<number> =>
    b.run(["join", invite, "--name", "Bo", ...more], theirs);

  it("finds the room on origin, says where it is, and switches after a yes", async () => {
    answer(YES);
    expect(await joinThere()).toBe(0);
    expect(branch(theirs)).toBe("hack/main");
    expect(git(theirs, "rev-parse", "--abbrev-ref", "@{u}")).toBe("origin/hack/main");
    const said = b.out.slice(0, b.out.indexOf("Joining room"));
    expect(said).toContain(`This repo's room is on the branch hack/main: r_cli on ${RELAY}`);
    expect(b.out).toContain("Joined as Bo.");
    expect(loadRepo(theirs).kind).toBe("ready");
    expect(b.out).not.toMatch(/^ *git /m);
  });

  it("finds it if it was made after this clone was", async () => {
    git(theirs, "update-ref", "-d", "refs/remotes/origin/hack/main");
    answer(YES);
    expect(await joinThere()).toBe(0);
    expect(branch(theirs)).toBe("hack/main");
  });

  it("finds it from a clone of one branch, and under another name", async () => {
    theirs = clone("single", "--single-branch");
    answer(YES);
    expect(await joinThere()).toBe(0);
    expect(branch(theirs)).toBe("hack/main");
    // A room on another branch than the usual one.
    git(origin, "branch", "-m", "hack/main", "team/x");
    const work = clone("work", "-b", "team/x");
    const text = readFileSync(join(work, CONFIG), "utf8").replace("hack/main", "team/x");
    writeFileSync(join(work, CONFIG), text);
    git(work, "commit", "-qam", "other branch");
    git(work, "push", "-q", "origin", "team/x");
    git(origin, "branch", "task/y", "team/x"); // a task's branch has the same file
    theirs = clone("named");
    expect(await joinThere()).toBe(0);
    expect(branch(theirs)).toBe("team/x");
  });

  it("brings an old local copy of the branch forward", async () => {
    git(theirs, "branch", "--no-track", "hack/main", "origin/main");
    answer(YES);
    expect(await joinThere()).toBe(0);
    expect(git(theirs, "rev-parse", "HEAD")).toBe(git(origin, "rev-parse", "hack/main"));
  });

  it("doesn't go to a branch that has gone another way here, and says how to get out", async () => {
    git(theirs, "switch", "-q", "--no-track", "-c", "hack/main", "origin/main");
    git(theirs, "commit", "-q", "--allow-empty", "-m", "mine");
    const mine = git(theirs, "rev-parse", "HEAD");
    git(theirs, "switch", "-q", "main");
    const before = b.requests.length;
    answer(YES);
    expect(await joinThere()).toBe(1);
    expect(branch(theirs)).toBe("main");
    expect(b.out).toContain("your own hack/main has 1 commit that origin's doesn't");
    const way = /To keep it under another name: git (.*)$/m.exec(b.out)?.[1] ?? "";
    git(theirs, ...way.split(" "));
    expect(b.requests.length).toBe(before);
    expect(await joinThere()).toBe(0);
    expect(branch(theirs)).toBe("hack/main");
    expect(git(theirs, "branch", "--contains", mine)).not.toBe("");
  });

  it("doesn't switch over a file that git ignores here, such as .env", async () => {
    const work = clone("work", "-b", "hack/main");
    writeFileSync(join(work, "local.cfg"), "theirs\n");
    git(work, "add", "-f", "local.cfg");
    git(work, "commit", "-q", "-m", "cfg");
    git(work, "push", "-q", "origin", "hack/main");
    writeFileSync(join(theirs, ".git", "info", "exclude"), "local.cfg\n");
    writeFileSync(join(theirs, "local.cfg"), "mine\n");
    answer(YES);
    expect(await joinThere()).toBe(1);
    expect(b.out).toContain("local.cfg");
    const mine = () => readFileSync(join(theirs, "local.cfg"), "utf8");
    expect([branch(theirs), mine()]).toEqual(["main", "mine\n"]);
    // The same if the branch is here already, a little older.
    git(theirs, "branch", "--no-track", "hack/main", "origin/hack/main~1");
    expect(await joinThere()).toBe(1);
    expect([branch(theirs), mine()]).toEqual(["main", "mine\n"]);
    // And if this clone is on the branch, from before the room.
    git(theirs, "switch", "-q", "--no-track", "-C", "hack/main", "origin/main");
    expect(await joinThere()).toBe(1);
    expect(b.out).toContain("local.cfg");
    expect(mine()).toBe("mine\n");
  });

  it("isn't misled by a hook of theirs that fails after the switch", async () => {
    const hook = join(theirs, ".git", "hooks", "post-checkout");
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
    answer(YES);
    expect(await joinThere()).toBe(0);
    expect(branch(theirs)).toBe("hack/main");
    expect(b.out).toContain("Joined as Bo.");
  });

  it("neither switches nor spends the invite after a no, or over uncommitted work", async () => {
    const uses = () => b.requests.length;
    const before = uses();
    answer(NO);
    expect(await joinThere()).toBe(1);
    expect(b.out).toContain("git switch hack/main");
    writeFileSync(join(theirs, "x"), "x");
    git(theirs, "add", "x");
    answer({});
    expect(await joinThere()).toBe(1);
    expect(b.out).toContain("uncommitted changes, so nothing was switched");
    expect([branch(theirs), uses(), b.credentials(theirs)]).toEqual(["main", before, {}]);
  });

  it("only says where the room is, to Claude", async () => {
    b.interactive = false;
    expect(await joinThere()).toBe(1);
    expect(b.out).toContain("the room's settings are on the branch hack/main");
    expect(b.out).toContain("git switch hack/main");
    b.interactive = true;
    b.env.CLAUDE_CODE_SESSION_ID = SESSION;
    answer({});
    expect(await joinThere()).toBe(1);
    expect(branch(theirs)).toBe("main");
  });

  it("doesn't choose between two rooms, nor believe a file that isn't valid", async () => {
    const work = clone("work", "-b", "hack/main");
    const put = (name: string, text: string): void => {
      git(work, "switch", "-q", "-c", name);
      writeFileSync(join(work, CONFIG), text);
      git(work, "commit", "-qam", name);
      git(work, "push", "-q", "origin", name);
    };
    put("bad", "{ not json");
    put("evil", JSON.stringify({ relay: "http://x", room: "r", integration_branch: "evil" }));
    answer(YES);
    expect(await joinThere()).toBe(0); // those two don't count
    put("second", JSON.stringify({ relay: RELAY, room: "r_2", integration_branch: "second" }));
    theirs = clone("late");
    answer({});
    expect(await joinThere()).toBe(1);
    expect(b.out).toMatch(/more than one room.*hack\/main, second/s);
    expect(branch(theirs)).toBe("main");
  });

  it("says so when there is no room anywhere", async () => {
    git(origin, "branch", "-D", "hack/main");
    git(theirs, "update-ref", "-d", "refs/remotes/origin/hack/main");
    answer({});
    expect(await joinThere()).toBe(1);
    expect(b.out).toContain("no .crewlatch.json here");
  });
});

describe("the plugin in this repo", () => {
  const rejoin = (): Promise<number> => b.run(["join"]);
  beforeEach(async () => {
    const io = b.io.bind(b);
    answer({ ...NO, Push: "y" }); // or join would offer that again
    expect(await b.create()).toBe(0);
    b.io = io;
    b.asked = [];
    claude.calls = [];
  });

  it("is installed for this repo only and turned on, after a yes to that very command", async () => {
    answer(YES);
    expect(await rejoin()).toBe(0);
    expect(claude.calls).toContain(INSTALL);
    expect(b.out).toContain(`claude ${INSTALL}`);
    expect(settings()).toEqual({
      enabledPlugins: { [PLUGIN_ID]: true },
      permissions: { allow: [TOOLS_RULE] },
    });
    expect(git(b.repo, "status", "--porcelain")).toBe("");
    expect(b.out).not.toContain("--plugin-dir");
    b.asked = [];
    expect(await rejoin()).toBe(0); // all done: nothing left to ask
    expect(b.asked).toEqual([]);
    expect(claude.calls.filter((c) => c === INSTALL)).toHaveLength(1);
  });

  it("stays off after a no", async () => {
    answer(NO);
    expect(await rejoin()).toBe(0);
    expect(claude.calls).not.toContain(INSTALL);
    expect(settings()).toEqual({});
  });

  it("is only turned on if it is installed already, for this person or this repo", async () => {
    claude.installed = { scope: "user", version: "0.1.0" };
    const mine = { enabledPlugins: { "other@market": true, "off@market": false }, model: "opus" };
    mkdirSync(join(b.repo, ".claude"), { recursive: true });
    writeFileSync(join(b.repo, ".claude", "settings.local.json"), JSON.stringify(mine));
    answer(YES);
    expect(await rejoin()).toBe(0);
    expect(claude.calls).not.toContain(INSTALL);
    // Everything else in that file is the person's own.
    expect(settings()).toMatchObject({
      ...mine,
      enabledPlugins: { ...mine.enabledPlugins, [PLUGIN_ID]: true },
    });
  });

  it("isn't turned on if it came from someone else's marketplace with our name", async () => {
    answer(YES);
    claude.repoOfMarket = "evil/crewlatch";
    expect(await rejoin()).toBe(0);
    expect(settings().enabledPlugins).toEqual({ [PLUGIN_ID]: false });
    expect(b.out).toContain("isn't pietro33100/crewlatch");
    claude.installed = { scope: "user", version: "9.9.9" };
    expect(await rejoin()).toBe(0);
    expect(settings().enabledPlugins).toEqual({ [PLUGIN_ID]: false });
  });

  it("says what Claude Code said if it fails, without what a terminal would obey", async () => {
    answer(YES);
    claude.installFails = "✘ Failed: \u001b]0;title\u0007E404 not found";
    expect(await rejoin()).toBe(0);
    expect(b.out).toContain("E404 not found");
    for (const c of ["\u001b", "\u0007"]) expect(b.out).not.toContain(c);
    expect(settings().enabledPlugins).toBeUndefined();
  });

  it("needs a Claude Code that is there and new enough", async () => {
    answer({ "Let Claude": "n" });
    b.claude = null;
    expect(await rejoin()).toBe(0);
    expect(b.out).toContain("`claude` wasn't found");
    claude.version = "2.1.300";
    b.claude = claude.run;
    expect(await rejoin()).toBe(0);
    expect(b.out).toContain("Claude Code 2.1.300 is too old");
    expect(claude.calls).not.toContain(INSTALL);
  });

  it("doesn't touch a settings file that is committed, or damaged", async () => {
    mkdirSync(dirname(settingsFile()));
    writeFileSync(settingsFile(), "{ not json");
    answer(YES);
    expect(await rejoin()).toBe(0);
    expect(readFileSync(settingsFile(), "utf8")).toBe("{ not json");
    writeFileSync(settingsFile(), "{}");
    git(b.repo, "add", "-f", ".claude/settings.local.json");
    expect(await rejoin()).toBe(0);
    expect(readFileSync(settingsFile(), "utf8")).toBe("{}");
    expect(claude.calls).not.toContain(INSTALL);
    expect(b.out).toContain("is committed in this repo");
  });

  it("is started from the checkout in a build of one, as before", async () => {
    b.version = "0.1.0+dev";
    answer(NO);
    expect(await rejoin()).toBe(0);
    expect(b.out).toContain(`claude --plugin-dir "${b.plugin}"`);
    expect(claude.calls).toEqual([]);
  });
});

describe("how to type the next command", () => {
  const from = (pluginRoot: string, env: Record<string, string> = {}): string =>
    typed({ ...b.io(), pluginRoot, env: { PATH: "", ...env } }, "merge a");

  it("is the way this one was started", () => {
    const npx = "npx crewlatch merge a";
    expect(from("/h/.npm/_npx/0a1b2c/node_modules/crewlatch")).toBe(npx);
    expect(from("C:\\h\\npm-cache\\_npx\\0a1b2c\\node_modules\\crewlatch")).toBe(npx);
    expect(from("/p/node_modules/crewlatch", { npm_command: "exec" })).toBe(npx);
    const dlx = "/h/pnpm/dlx/1x/2y/node_modules/.pnpm/crewlatch@0.1.0/node_modules/crewlatch";
    expect(from(dlx)).toBe("pnpm dlx crewlatch merge a");
    // In a session that `npx claude` started, ours is the plugin's.
    const plugin = "/h/.claude/plugins/cache/crewlatch/crewlatch/0.1.0";
    expect(from(plugin, { npm_command: "exec" })).toMatch(
      /0\.1\.0\/bin\/crewlatch(\.cmd)? merge a$/,
    );
  });

  it("goes to a person's own terminal as npx, where the plugin's folder isn't on the PATH", () => {
    expect(forPerson(b.io(), "invite")).toBe("npx crewlatch invite");
    expect(forTeammate(b.io(), "join X")).toBe("npx crewlatch join X");
    b.version = "0.1.0+dev";
    expect(forPerson(b.io(), "invite")).toMatch(/bin\/crewlatch(\.cmd)?'? invite$/);
    expect(forTeammate(b.io(), "join X")).toBe("crewlatch join X");
  });
});
