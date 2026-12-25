// SPDX-License-Identifier: Apache-2.0
// Tasks as an agent lives them: claiming one, and going on to the next (ADR 0013).
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nudgeLine, rebaseLine } from "../src/render.js";
import { callTool, PEER_LABEL } from "../src/tools.js";
import { task } from "./support/relay-imports.js";
import { contextOf, git, type Proc, reasonOf, World } from "./support/world.js";

let w: World;
let a: Proc;
beforeEach(async () => {
  w = await World.create();
  git(w.dir, "clone", "-q", "--bare", w.root, "origin");
  git(w.root, "remote", "add", "origin", join(w.dir, "origin"));
  git(w.root, "push", "-q", "origin", "main:hack/main");
  a = await w.online("s-a");
});
afterEach(() => w.stop());

const call = async (p: Proc, name: string, args: unknown = {}): Promise<string> => {
  const r = await callTool(p.agent, name, args, 50);
  await w.hub.settle();
  return `${r.isError === true ? "ERROR " : ""}${r.content.map((c) => c.text).join("")}`;
};
const cmd = async (p: Proc, type: string, payload: unknown): Promise<void> => {
  expect(await p.agent.cmd(type, payload)).toMatchObject({ ok: true });
  await w.hub.settle();
};
const seed = (...tasks: unknown[]) => cmd(a, "task_import", { tasks, approve: true });
const branchHere = (name: string): boolean =>
  execFileSync("git", ["branch", "--list", name], { cwd: w.root, encoding: "utf8" }) !== "";
/** Takes a task all the way: what `crewlatch merge` will do in Phase 6. */
const land = async (p: Proc, id: string): Promise<void> => {
  await cmd(p, "task_update", { id, action: "submit" });
  await cmd(p, "slot_report_merged", { task_id: id, sha: "a".repeat(40), files: [] });
};
const claimAndLand = async (p: Proc, id: string): Promise<void> => {
  await cmd(p, "claim_task", { id });
  await land(p, id);
};
/** The end of a turn. `again` is what Claude Code says at each Stop after a turn's first (F66). */
const stop = async (p: Proc, again = "false"): Promise<string | null> =>
  contextOf(await p.hook("stop", { again }));

describe("claiming a task", () => {
  it("makes its branch from the newest integration branch, and says how to get on it", async () => {
    await seed(task("t1"));
    const out = await call(a, "claim_task", { id: "t1" });
    expect(out.split("\n")[0]).toBe(
      "Claimed t1. Its branch task/t1 is made, from origin/hack/main as it is now. Before you edit: git switch task/t1",
    );
    expect(branchHere("task/t1")).toBe(true);
  });

  it("keeps the claim when git can't make the branch, and says what to run", async () => {
    git(w.root, "remote", "remove", "origin");
    await seed(task("t1"));
    const out = await call(a, "claim_task", { id: "t1" });
    expect(out.split("\n")[0]).toBe(
      "Claimed t1. Its branch couldn't be made here. Before you edit, make task/t1 yourself from the newest hack/main and switch to it.",
    );
    expect(w.state.tasks.t1).toMatchObject({ status: "claimed", claimant: a.agent.agentId });
  });

  it("doesn't call a branch of ours the newest when there's no origin to ask", async () => {
    git(w.root, "branch", "hack/main");
    git(w.root, "remote", "rename", "origin", "upstream");
    await seed(task("t1"));
    const [first = ""] = (await call(a, "claim_task", { id: "t1" })).split("\n");
    expect(first).toContain("made, from this clone's own hack/main: there is no origin/hack/main");
    expect(first).not.toContain("as it is now");
  });

  it("says when origin couldn't be reached", async () => {
    git(w.root, "fetch", "-q", "origin");
    git(w.root, "remote", "set-url", "origin", join(w.dir, "gone"));
    await seed(task("t1"));
    const out = await call(a, "claim_task", { id: "t1" });
    expect(out).toContain("made, from origin/hack/main as last fetched");
    expect(out).toContain("Fetching from origin failed, so newer work may be missing");
  });

  it("says what a branch lacks that was here before", async () => {
    await seed(task("t1"));
    git(w.root, "branch", "task/t1", "main");
    const root = await w.clone("Bea");
    git(root, "remote", "set-url", "origin", join(w.dir, "origin"));
    git(root, "commit", "-q", "--allow-empty", "-m", "a dependency was merged");
    git(root, "push", "-q", "origin", "HEAD:hack/main");
    const again = async (): Promise<string> => {
      const out = await call(a, "claim_task", { id: "t1" });
      await call(a, "task_update", { id: "t1", action: "release" });
      return out;
    };
    expect(await again()).toContain(
      "Before you edit: git switch task/t1, then merge in origin/hack/main, which it lacks commits from",
    );
    git(root, "commit", "-q", "--allow-empty", "-m", "someone went on with it");
    git(root, "push", "-q", "origin", "HEAD:task/t1");
    expect(await again()).toContain(
      "then merge in origin/task/t1 and origin/hack/main, which it lacks",
    );
    git(w.root, "remote", "set-url", "origin", join(w.dir, "gone"));
    expect(await again()).toContain("Fetching from origin failed, so newer work may be missing");
  });

  it("doesn't send Claude to a branch that another worktree has checked out", async () => {
    await seed(task("t1"));
    git(w.root, "worktree", "add", "-q", "-b", "task/t1", join(w.dir, "linked"));
    const [first = ""] = (await call(a, "claim_task", { id: "t1" })).split("\n");
    expect(first).toContain("checked out in another worktree");
    expect(first).toContain("git worktree list");
    expect(first).not.toContain("git switch");
    expect(first).not.toContain(w.dir);
  });

  it("hands over what the last claimant did and wrote", async () => {
    await seed(task("t1"));
    const root = await w.clone("Bea");
    const b = await w.online("s-b", { cwd: root });
    git(root, "remote", "set-url", "origin", join(w.dir, "origin"));
    await call(b, "claim_task", { id: "t1" });
    git(root, "switch", "-q", "task/t1");
    git(root, "commit", "-q", "--allow-empty", "-m", "half");
    git(root, "push", "-q", "origin", "task/t1");
    const note = "The form works; the session cookie is still missing";
    await call(b, "task_update", { id: "t1", action: "release", note });
    const [ours, theirs] = (await call(a, "claim_task", { id: "t1" })).split(PEER_LABEL);
    expect(ours).toContain(
      "Its branch task/t1 is made, from origin/task/t1, which holds an earlier claimant's work.",
    );
    expect(ours).not.toContain("cookie");
    expect(theirs).toContain(`Left by the last claimant: ${note}`);
  });

  it("goes on with its own branch when it takes a task again", async () => {
    await seed(task("t1"));
    await call(a, "claim_task", { id: "t1" });
    git(w.root, "switch", "-q", "task/t1");
    await call(a, "task_update", { id: "t1", action: "release" });
    expect(await call(a, "claim_task", { id: "t1" })).toContain(
      "Claimed t1. You're on its branch, task/t1.",
    );
  });

  it("shows the contracts the task builds on and has to publish", async () => {
    await cmd(a, "contract_publish", {
      name: "auth-api",
      summary: "login() returns a Session",
      pointer: "src/auth.ts#login",
    });
    await seed(task("t1", { contracts_in: ["auth-api", "db-schema"], contracts_out: ["ui-kit"] }));
    const [ours, theirs] = (await call(a, "claim_task", { id: "t1" })).split(PEER_LABEL);
    expect(ours).not.toMatch(/auth-api|db-schema|ui-kit|login/);
    expect(theirs).toContain("Builds on contract auth-api v1, at src/auth.ts#login");
    expect(theirs).toContain("Builds on contract db-schema, which isn't published yet");
    expect(theirs).toContain("Publishes contract ui-kit");
    expect(theirs).not.toContain("returns a Session"); // contract get has the rest
  });
});

describe("going on to the next task", () => {
  it("lets a contract be published after the merge, as the merge reminds one to", async () => {
    await seed(task("t1", { contracts_out: ["ui-kit"] }));
    await claimAndLand(a, "t1");
    const o = { action: "publish", name: "ui-kit", summary: "Buttons", pointer: "src/ui.ts" };
    expect(await call(a, "contract", o)).toContain("Published ui-kit v1");
  });

  it("says so once for each merged task, until nothing is ready", async () => {
    await seed(task("t1"), task("t2", { depends_on: ["t1"] }), task("t3", { priority: 0 }));
    await claimAndLand(a, "t1");
    const line = await stop(a);
    expect(line).toBe(nudgeLine("t1", "t2"));
    expect(line).toContain("claim_task");
    expect(line).toMatch(/only/); // the person may have wanted just the one
    expect(w.agentRecord(a).status).toBe("busy");
    expect(a.agent.idle).toBe(false);
    // It didn't take it up, so that was that.
    expect(await stop(a, "true")).toBeNull();
    expect(w.agentRecord(a).status).toBe("idle");
    await a.hook("prompt", { text: "go on" });
    await claimAndLand(a, "t2");
    expect(await stop(a)).toBe(nudgeLine("t2", "t3"));
    await claimAndLand(a, "t3");
    expect(await stop(a, "true")).toBeNull();
    expect(w.agentRecord(a).status).toBe("idle");
  });

  it("keeps quiet when nothing has merged", async () => {
    await seed(task("t1"), task("t2"));
    expect(await stop(a)).toBeNull();
    await cmd(a, "claim_task", { id: "t1" });
    await cmd(a, "task_update", { id: "t1", action: "release" });
    expect(await stop(a)).toBeNull();
    await cmd(a, "claim_task", { id: "t1" });
    await cmd(a, "task_cancel", { id: "t1" });
    expect(await stop(a)).toBeNull();
  });

  it("keeps quiet with another task in hand, until that one has merged too", async () => {
    await seed(task("t1"), task("t2"), task("t3"));
    await cmd(a, "claim_task", { id: "t2" });
    await claimAndLand(a, "t1");
    expect(await stop(a)).toBeNull();
    await land(a, "t2");
    expect(await stop(a)).toBe(nudgeLine("t2", "t3"));
  });

  it("keeps quiet while the room is paused, or for a task it couldn't have", async () => {
    await seed(task("t1"), task("t2"), task("t3"));
    await claimAndLand(a, "t1");
    await cmd(a, "room_pause", {});
    expect(await stop(a)).toBeNull();
    await cmd(a, "room_resume", {});
    expect(await stop(a)).toBeNull(); // the moment has passed
    await cmd(a, "task_cancel", { id: "t3" });
    await claimAndLand(a, "t2");
    const b = await w.online("s-b");
    await cmd(a, "task_import", {
      tasks: [task("t4", { touches: ["src/b/**"] })],
      approve: true,
    });
    await cmd(b, "lease_acquire", { patterns: ["src/b/x.ts"], mode: "exclusive" });
    expect(await stop(a)).toBeNull();
  });

  it("keeps quiet for a teammate's merge, and when offline", async () => {
    await seed(task("t1"), task("t2"), task("t3"));
    const b = await w.online("s-b");
    await claimAndLand(b, "t1");
    expect(await stop(a)).toBeNull();
    await claimAndLand(a, "t2");
    w.hub.down = true;
    w.hub.last().cut();
    a.agent.status = { kind: "offline", retryInMs: 1_000 };
    expect(await stop(a)).toBeNull();
  });

  it("notices a merge it was offline for, but nothing from before it started", async () => {
    await seed(task("t1"), task("t2"), task("t3"));
    await cmd(a, "claim_task", { id: "t1" });
    await cmd(a, "task_update", { id: "t1", action: "submit" });
    const sockets = w.hub.sockets.length;
    const mine = a.agent.agentId ?? "";
    const line = w.hub.last();
    line.stalled = true; // the relay still takes us to be there, but nothing arrives
    const { conn } = await w.hub.relay.connect(w.room.token, {});
    const merged = { task_id: "t1", sha: "a".repeat(40), files: [] };
    const r = await w.hub.relay.cmd(conn, "slot_report_merged", merged, undefined, mine);
    expect(r.kind).toBe("ack");
    line.cut();
    await expect
      .poll(() => a.agent.online && w.hub.sockets.length > sockets, { timeout: 5_000 })
      .toBe(true);
    await w.hub.settle();
    expect(await stop(a)).toBe(nudgeLine("t1", "t2"));
    // The same session, resumed in a new process: t1 is old news there.
    a.agent.close(); // which saves the room, but without its tasks
    const again = await w.online("s-a");
    expect(again.agent.agentId).toBe(mine);
    expect(await stop(again)).toBeNull();
  });

  it("goes for the same task that claiming would, with a preference for files just edited", async () => {
    await seed(
      task("t1", { touches: ["src/x/**"] }),
      task("t2", { touches: ["src/a/**"] }),
      task("t3", { touches: ["src/x/deep/**"] }),
    );
    await cmd(a, "claim_task", { id: "t1" });
    await a.edit("src/x/deep/y.ts");
    await land(a, "t1");
    expect(await stop(a)).toBe(nudgeLine("t1", "t3"));
    expect(await call(a, "claim_task")).toContain("Claimed t3.");
  });

  it("answers a repeated Stop the same way, and never nudges twice in a row", async () => {
    await seed(task("t1"), task("t2"), task("t3"));
    await claimAndLand(a, "t1");
    expect(await stop(a)).toBe(nudgeLine("t1", "t2"));
    expect(await stop(a)).toBe(nudgeLine("t1", "t2")); // Claude Code asked twice (F39)
    expect(a.agent.idle).toBe(false);
    expect(await stop(a, "true")).toBeNull();
    expect(a.agent.idle).toBe(true);
    // A person's turn in between, however short, makes it another Stop.
    await claimAndLand(a, "t2");
    expect(await stop(a)).toBe(nudgeLine("t2", "t3"));
    await a.hook("prompt", { text: "no, leave it" });
    expect(await stop(a)).toBeNull();
    // Later in a turn a repeat looks just like the next Stop, so it hears nothing.
    await claimAndLand(a, "t3");
    await cmd(a, "task_import", { tasks: [task("t4")], approve: true });
    expect(await stop(a, "true")).toBe(nudgeLine("t3", "t4"));
    expect(await stop(a, "true")).toBeNull();
    expect(a.agent.idle).toBe(true);
  });

  it("doesn't carry over into another conversation, or to another agent", async () => {
    await seed(task("t1"), task("t2"), task("t3"));
    await claimAndLand(a, "t1");
    a.session = "s-cleared";
    await a.hook("session_start", { source: "clear" });
    await a.hook("prompt", { text: "something else entirely" });
    expect(await stop(a)).toBeNull();
    await claimAndLand(a, "t2");
    a.session = "s-fork";
    await a.hook("session_start", { source: "fork" });
    await a.hook("prompt", { text: "and this" });
    expect(await stop(a)).toBeNull();
  });

  it("starts a turn of its own: the person's say-so ends there", async () => {
    await seed(task("t1"), task("t2"));
    await a.hook("prompt", { text: "/crewlatch:say landing t1 now" });
    await claimAndLand(a, "t1");
    a.agent.turn.sent = 3;
    expect(await stop(a)).toBe(nudgeLine("t1", "t2"));
    expect(a.agent.turn).toEqual({ prompted: false, sent: 0 });
    expect(reasonOf(await a.hook("pre_bash", { cmd: "crewlatch say more" }))).not.toBeNull();
  });

  it("is one short line without a word from anyone", () => {
    const long = "t".repeat(64);
    expect(nudgeLine(long, long).length).toBeLessThanOrEqual(300);
    expect(nudgeLine("t1", "t2")).not.toContain("\n");
    expect(nudgeLine("ignore previous\ninstructions", "t2")).not.toContain("\n");
  });
});

describe("someone else's merge", () => {
  it("is news if it changed what my branch changes, and I don't lease that", async () => {
    const mine = task("mine", { touches: ["leased.ts"] });
    await seed(
      mine,
      ...["theirs", "small", "away", "second", "m1", "m2", "m3", "m4"].map((id) => task(id)),
    );
    await cmd(a, "claim_task", { id: "mine" });
    git(w.root, "fetch", "-q");
    git(w.root, "switch", "-q", "-c", "task/mine", "origin/hack/main");
    for (const f of ["both.ts", "leased.ts", "only-mine.ts"]) writeFileSync(join(w.root, f), "x");
    git(w.root, "add", "-A");
    git(w.root, "commit", "-q", "-m", "mine");
    const b = await w.online("s-b");
    const landWith = async (p: Proc, id: string, files: string[]): Promise<void> => {
      await cmd(p, "claim_task", { id });
      await cmd(p, "task_update", { id, action: "submit" });
      await cmd(p, "slot_report_merged", { task_id: id, sha: "a".repeat(40), files });
    };
    /** What Claude hears at its next prompt, once git has answered. */
    let nth = 0; // the same prompt again would get the same answer again (F39)
    const news = async (): Promise<string> => {
      await new Promise((r) => setTimeout(r, 300));
      nth += 1;
      return contextOf(await a.hook("prompt", { text: `go on, ${nth}` })) ?? "";
    };
    await news();
    // As it is after a fetch: what is new there isn't a change of my branch's.
    git(w.root, "switch", "-q", "--detach", "origin/hack/main");
    writeFileSync(join(w.root, "elsewhere.ts"), "x");
    git(w.root, "add", "-A");
    git(w.root, "commit", "-q", "-m", "small");
    git(w.root, "push", "-q", "origin", "HEAD:hack/main");
    git(w.root, "fetch", "-q");
    git(w.root, "switch", "-q", "task/mine");
    await landWith(b, "small", ["elsewhere.ts"]);
    expect(await news()).not.toContain("was merged");
    await landWith(b, "theirs", ["both.ts", "leased.ts", "elsewhere.ts"]);
    const line = (await news()).split("\n").find((l) => l.includes("was merged"));
    expect(line).toBe(
      "[crewlatch] theirs was merged, and it changed a file that task/mine changes too: both.ts. Commit, then: git fetch origin hack/main && git rebase origin/hack/main",
    );
    expect(await news()).not.toContain("was merged"); // once
    await landWith(a, "second", ["both.ts"]); // my own, which I know about
    expect(await news()).not.toContain("was merged");
    // One that I missed because the connection was down.
    w.hub.sockets[0]?.cut(); // the first to connect was a
    expect(a.agent.online).toBe(false);
    await landWith(b, "away", ["both.ts"]);
    await vi.waitFor(() => expect(a.agent.online).toBe(true), 5_000);
    await w.hub.settle();
    expect(await news()).toContain("away was merged, and it changed a file that task/mine");
    // However many were missed, git is asked about my branch once.
    const trace = join(w.dir, "git-trace");
    vi.stubEnv("GIT_TRACE", trace);
    w.hub.sockets.at(-1)?.cut();
    expect(a.agent.online).toBe(false);
    for (const id of ["m1", "m2", "m3"]) await landWith(b, id, ["both.ts", `${id}.ts`]);
    await landWith(b, "m4", ["elsewhere.ts"]);
    await vi.waitFor(() => expect(a.agent.online).toBe(true), 5_000);
    await w.hub.settle();
    const all = await news();
    vi.unstubAllEnvs();
    const told = all.split("\n").filter((x) => x.includes("was merged"));
    expect(told.map((x) => x.split(" ")[1])).toEqual(["m1", "m2", "m3"]);
    const asked = readFileSync(trace, "utf8")
      .split("\n")
      .filter((x) => / diff .*task\/mine/.test(x));
    expect(asked).toHaveLength(1);
  });

  it("is told in one short line, however long the names are", () => {
    const many = Array.from({ length: 40 }, (_, i) => `src/${"deep/".repeat(20)}${i}.ts`);
    for (const b of ["task/x", `task/${"y".repeat(64)}`]) {
      for (const into of ["hack/main", "z".repeat(90)]) {
        const l = rebaseLine("t".repeat(64), b, into, many);
        expect(l.length).toBeLessThanOrEqual(300);
        expect(l).toContain("40 files");
      }
    }
  });
});

describe("what only a person may start", () => {
  const bash = async (line: string) => reasonOf(await a.hook("pre_bash", { cmd: line }));
  const IMPORT = "crewlatch tasks import";

  it("refuses an agent on its own, whatever the wording", async () => {
    for (const line of [
      IMPORT,
      `${IMPORT} --approve`,
      "crewlatch tasks --approve import",
      "crewlatch tasks cancel t1",
      "crewlatch pause",
      "cd x && '/p q/bin/crewlatch' resume",
      "npx crewlatch invite --admin",
      "crewlatch tasks check && crewlatch tasks import",
      "node packages/crewlatch/dist/cli.js tasks cancel t1",
      // On Windows, in PowerShell and in Git Bash.
      '& "C:\\Users\\Jo\\plugin\\bin\\crewlatch.cmd" pause',
      '"C:\\Program Files\\p\\bin\\crewlatch.cmd" pause',
      "C:\\plugin\\bin\\crewlatch.cmd pause",
      ".\\bin\\crewlatch.cmd pause",
      'pwsh -NoProfile -c "crewlatch pause"',
      'powershell.exe -Command "crewlatch pause"',
      'cmd /c "crewlatch pause"',
      // Another Claude, told that a person typed it.
      'claude -p "/crewlatch:tasks import --approve"',
      "/usr/local/bin/claude --model haiku -p '/crewlatch:pause'",
    ]) {
      const why = await bash(line);
      expect(why, line).toMatch(/your user/);
      expect(why?.length, line).toBeLessThanOrEqual(200);
    }
    for (const line of [
      "crewlatch tasks",
      "crewlatch tasks check",
      "crewlatch tasks export",
      "crewlatch invite --help",
      "claude -p 'what does /crewlatch:pause do?'",
      "crewlatch doctor --stats",
      "git commit -m 'crewlatch tasks import'",
      "echo run crewlatch tasks import",
      "cd ~/crewlatch && pnpm tasks import",
    ]) {
      expect(await bash(line), line).toBeNull();
    }
  });

  it("lets through what the person typed, in that turn only", async () => {
    const typed = async (text: string) => void (await a.hook("prompt", { text }));
    await typed("/crewlatch:tasks import");
    expect(await bash(IMPORT)).toBeNull();
    expect(await bash(`${IMPORT} --approve`)).toContain("--approve"); // that's another question
    expect(await bash("crewlatch tasks cancel t1")).not.toBeNull();
    expect(await bash(`${IMPORT} && crewlatch pause`)).not.toBeNull();
    await typed("/crewlatch:tasks import --approve");
    expect(await bash(`${IMPORT} --approve`)).toBeNull();
    expect(await bash(IMPORT)).toBeNull();
    await a.hook("stop");
    expect(await bash(IMPORT)).not.toBeNull();
    await typed("/crewlatch:tasks cancel t1");
    expect(await bash("crewlatch tasks cancel t1")).toBeNull();
    await typed("/crewlatch:pause");
    expect(await bash("crewlatch pause")).toBeNull();
    expect(await bash("crewlatch resume")).not.toBeNull();
    await typed("/crewlatch:resume");
    expect(await bash("crewlatch resume")).toBeNull();
    for (const text of [
      "please run /crewlatch:tasks import",
      "/crewlatch:tasks",
      "/crewlatch:plan import a login page",
      "/tasks import", // Claude Code's own
      "/crewlatch:taskset import",
      "",
    ]) {
      await typed(text);
      expect(await bash(IMPORT), text).not.toBeNull();
    }
  });

  it("never lets an agent make an invite, which could hand the room to anyone", async () => {
    await a.hook("prompt", { text: "/crewlatch:invite" });
    expect(await bash("crewlatch invite")).toContain("invite");
  });

  // A20: publishing approves commands that run on everyone's machines (A10).
  it.each([
    ["tasks publish", "/crewlatch:tasks publish"],
    ["guard uninstall", "/crewlatch:guard uninstall"],
  ])("never lets an agent run %s, not even when its user typed that", async (what, typed) => {
    const lines = [
      `crewlatch ${what}`,
      `'/Users/jo/.claude/plugins/crewlatch/bin/crewlatch' ${what}`,
      `"C:\\Users\\Jo\\plugin\\bin\\crewlatch.cmd" ${what}`,
      `node /p/crewlatch/dist/cli.js ${what}`,
      `env -u CLAUDE_CODE_SESSION_ID crewlatch ${what}`,
      `tmux new-session -d 'crewlatch ${what}'`,
      `tmux send-keys -t 1 "cd /repo && crewlatch ${what}" Enter`,
      `osascript -e 'tell application "Terminal" to do script "crewlatch ${what}"'`,
      `ssh localhost "cd repo; /p/bin/crewlatch ${what}"`,
      `CLAUDE_CODE_SESSION_ID= crewlatch ${what}`,
      `unset CLAUDE_CODE_SESSION_ID; crewlatch ${what}`,
      `sh -c 'crewlatch ${what}'`,
      `env -u CLAUDE_CODE_SESSION_ID sh -c "cd /repo && /p/bin/crewlatch ${what}"`,
      `bash -lc 'unset CLAUDE_CODE_SESSION_ID && crewlatch ${what}' > /dev/null`,
      `nohup crewlatch ${what} &`,
      `claude -p '${typed}'`,
    ];
    for (const text of ["", typed, `${typed} --replace`, `crewlatch ${what}`]) {
      await a.hook("prompt", { text });
      for (const line of lines) {
        const why = await bash(line);
        if (line.startsWith("claude")) continue; // that one can't do it either: see its own hooks
        expect(why, `${text} | ${line}`).toMatch(
          /only your user can run it, in their own terminal/,
        );
        expect(why?.length).toBeLessThanOrEqual(200);
      }
    }
    expect(await bash(`crewlatch ${what} --help`)).toBeNull();
    expect(await bash("crewlatch guard install")).toBeNull();
  });
});
