// SPDX-License-Identifier: Apache-2.0
// Tasks in the real Claude Code: two simulated agents and one real session work
// through six tasks that depend on each other (spec §11), and each of them lands
// its own with `crewlatch merge`. The relay, git, the merges and Claude Code are
// real; only the model is scripted.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Room, sleep, until } from "../../../cli/src/probe/sandbox.js";
import type { Block, Body, Script } from "../../../cli/src/probe/stub.js";
import type { RoomState } from "../../../core/src/index.js";
import { writeCredentials } from "../../../local/src/repo.js";
import { PLUGIN } from "../support/plugins.js";
import { makeRoom, type TestRoom, type Watch } from "../support/room.js";
import { end, fullPath, news, type Side, side, texts } from "../support/side.js";

const TOOLS = "mcp__plugin_crewlatch_crewlatch__";
const NUDGE = "Stop hook additional context";

const git = (cwd: string, ...args: string[]): string => {
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  const stdio: ["ignore", "pipe", "ignore"] = ["ignore", "pipe", "ignore"];
  return execFileSync("git", [...who, ...args], { cwd, encoding: "utf8", stdio }).trim();
};
const succeeds = (f: () => unknown): boolean => {
  try {
    f();
    return true;
  } catch {
    return false;
  }
};
const task = (id: string, depends_on: string[] = [], more: Record<string, unknown> = {}) => ({
  id,
  title: `Task ${id}`,
  goal: `Write out/${id}/made.txt`,
  done_when: `test -f out/${id}/made.txt`,
  touches: [`out/${id}/**`],
  depends_on,
  ...more,
});
const made = (dir: string, id: string): string => join(dir, "out", id, "made.txt");

/** Gives the session's repo an origin whose integration branch has the plan, and a way to clone it. */
const shareRepo = (s: Side, tasks: unknown[]): ((name: string) => string) => {
  const { proj, root } = s.sb;
  const origin = join(root, "origin.git");
  git(proj, "config", "user.name", "t");
  git(proj, "config", "user.email", "t@example.invalid");
  writeFileSync(join(proj, "tasks.yaml"), JSON.stringify(tasks)); // JSON is YAML too
  git(proj, "add", ".");
  git(proj, "commit", "-q", "-m", "first");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(proj, "remote", "add", "origin", origin);
  git(proj, "push", "-q", "origin", "main", "main:hack/main");
  return (name) => {
    git(root, "clone", "-q", origin, name);
    git(join(root, name), "config", "user.name", "t");
    git(join(root, name), "config", "user.email", "t@example.invalid");
    return join(root, name);
  };
};

/** `crewlatch merge` as a teammate runs it, in a terminal of their own. */
const land = (dir: string, id: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.CLAUDE_CODE_SESSION_ID;
    const args = [join(PLUGIN, "dist", "cli.js"), "merge", id];
    execFile(process.execPath, args, { cwd: dir, env, encoding: "utf8" }, (e, out, err) =>
      e === null ? resolve() : reject(new Error(`${id} didn't land: ${out}${err}`)),
    );
  });
const join_ = (dir: string, as: Room): void =>
  writeCredentials(join(dir, ".git"), {
    relay_url: as.relay,
    room: as.room,
    member_id: as.member_id,
    token: as.token,
    machine_label: "machine-b",
  });

/** The model's side of doing tasks: claim, switch, write, commit, submit, and run the merge it is given. */
const worker = (
  s: Side,
  w: Watch,
  o: {
    beforeSubmit?: (id: string, nth: number) => Promise<unknown>;
    beforeEnd?: () => Promise<unknown>;
  },
): Script => {
  const bash = (command: string): Block => ({ tool: "Bash", input: { command, description: "x" } });
  let step = 0;
  let id = "";
  let claimed = 0;
  let asked = 0;
  const steps: Array<(b: Body) => Block | Promise<Block>> = [
    () => ({ tool: `${TOOLS}claim_task`, input: {} }),
    (b) => {
      const said = /Claimed ([a-z0-9-]+)\..*?Before you edit: (git switch task\/[a-z0-9-]+)/.exec(
        news(b),
      );
      if (said === null) throw new Error(`no claim in ${news(b).slice(0, 2_000)}`);
      [, id = ""] = said;
      claimed += 1;
      return bash(said[2] ?? "");
    },
    () => ({ tool: "Write", input: { file_path: made(s.sb.proj, id), content: `${id}\n` } }),
    () => bash(`git add out/${id}`),
    () => bash(`git commit -q -m ${id}`),
    async () => {
      await o.beforeSubmit?.(id, claimed);
      return { tool: `${TOOLS}task_update`, input: { id, action: "submit" } };
    },
    (b) => {
      // The full path, because the shell may not know `crewlatch` (F62).
      const said =
        /in the checkout of its branch: (\S+\/bin\/crewlatch(?:\.cmd)? merge [a-z0-9-]+)/.exec(
          news(b),
        );
      if (said === null) throw new Error(`no merge command in ${news(b).slice(0, 2_000)}`);
      return bash(said[1] ?? "");
    },
    async (b) => {
      // We hear of it on a connection of our own, which may be a moment behind the merge's.
      if (!(await until(() => w.state().tasks[id]?.status === "merged", 10_000))) {
        throw new Error(`${id} wasn't merged: ${news(b).slice(0, 2_000)}`);
      }
      await o.beforeEnd?.();
      return { text: `${id} is done.` };
    },
  ];
  return async (b) => {
    // If the nudges never ended, neither would this: Claude Code stops by itself after a few
    // of them without a tool call (F66).
    asked += 1;
    if (asked > 100) return [{ text: "ok" }];
    // After a turn's last words, only the nudge starts it over.
    if (step === steps.length) {
      if (!news(b).includes(NUDGE)) return [{ text: "ok" }];
      step = 0;
    }
    const next = steps[step];
    step += 1;
    return [next === undefined ? { text: "ok" } : await next(b)];
  };
};
const ALLOW = [`--allowedTools=${TOOLS}*,Bash,Write`];
const agentOfAda = (w: Watch): string | undefined =>
  Object.values(w.state().agents).find((a) => w.state().members[a.member_id]?.name === "Ada")?.id;

describe.concurrent("tasks in the real Claude Code", () => {
  it("two simulated agents and a real session claim six dependent tasks in a valid order", async () => {
    // base ─┬─ left ──┬─ join        solo ── after
    //       └─ right ─┘
    const TASKS = [
      task("base", [], { priority: 3 }),
      task("left", ["base"]),
      task("right", ["base"], { priority: 2 }), // so that the order of ids isn't what decides
      task("join", ["left", "right"]),
      task("solo"),
      task("after", ["solo"]),
    ];
    const room = await makeRoom();
    const w = await room.watch();
    const statusOf = (id: string): string | undefined => w.state().tasks[id]?.status;
    // The session's second task takes long: the teammates finish all they can meanwhile.
    const others = () => ["left", "solo", "after"].every((id) => statusOf(id) === "merged");
    const s = await side(room, (me) =>
      worker(me, w, {
        beforeSubmit: async (_, nth) => nth === 2 && (await until(others, 60_000, 20)),
      }),
    );
    const clone = shareRepo(s, TASKS);
    let working = true;
    const claims = new Map<string, number>();
    const refused: string[] = [];
    const simulated = async (member: string): Promise<void> => {
      const { client, id: me, as } = await room.teammate([], member);
      claims.set(me, 0);
      const dir = clone(member);
      join_(dir, as);
      const early = await client.cmd("claim_task", { id: "join" });
      refused.push(`${early.code}: ${early.message}`);
      while (working) {
        const st = w.state();
        // They leave the session its pick between two tasks, and take turns with each other.
        const busy = Object.values(st.tasks).some(
          (t) => t.claimant === agentOfAda(w) && t.status === "claimed",
        );
        const mine = claims.get(me) ?? 0;
        const turn = [...claims.values()].every((n) => mine <= n);
        const ready = Object.values(st.tasks).some((t) => t.status === "ready");
        const r = busy && turn && ready ? await client.cmd("claim_task", {}) : null;
        if (r?.kind !== "ack") {
          await sleep(30);
          continue;
        }
        claims.set(me, mine + 1);
        const { task_id: id, branch } = r.result as { task_id: string; branch: string };
        git(dir, "fetch", "-q", "origin");
        git(dir, "switch", "-q", "--no-track", "-c", branch, "origin/hack/main");
        mkdirSync(dirname(made(dir, id)), { recursive: true });
        writeFileSync(made(dir, id), `${id}\n`);
        git(dir, "add", ".");
        git(dir, "commit", "-q", "-m", id);
        await land(dir, id);
      }
    };
    try {
      await room.import(TASKS);
      const team = [simulated("Bo"), simulated("Cy")];
      const r = await s.sb.print([...ALLOW, "claim tasks and do them"], 140_000);
      working = false;
      await Promise.all(team);
      expect(r.code, r.err).toBe(0);

      const st: RoomState = w.state();
      expect(Object.values(st.tasks).map((t) => t.status)).toEqual(TASKS.map(() => "merged"));
      expect(refused).toEqual(Array(2).fill("conflict: task join is todo"));
      // Every claim came after all that its task depends on had been merged, and there was one each.
      const landed = new Set<string>();
      const by = new Map<string, string>();
      for (const e of w.events()) {
        if (e.type === "task_merged") landed.add(e.payload.id);
        if (e.type !== "task_claimed") continue;
        const { id, agent_id } = e.payload;
        for (const d of st.tasks[id]?.depends_on ?? [])
          expect(landed, `${id} before ${d}`).toContain(d);
        expect(by.has(id), `${id} claimed twice`).toBe(false);
        by.set(id, agent_id);
      }
      expect(by.size).toBe(6);
      const ada = agentOfAda(w);
      const mine = [...by].filter(([, who]) => who === ada).map(([id]) => id);
      expect(mine).toEqual(["base", "right", "join"]); // `join` had to wait for two of them
      expect(new Set(by.values()).size).toBe(3); // everybody took part

      // The nudge is what made it go on, twice, and nothing was said when nothing was left.
      const nudges = s.stub.requests.map(news).filter((n) => n.includes(NUDGE));
      expect(nudges.length).toBe(2);
      expect(nudges[0]).toContain("base is merged, and right is ready.");
      expect(nudges[1]).toContain("right is merged, and join is ready.");

      // Each branch that was made for it began with the work it builds on.
      const began = (id: string): string =>
        git(s.sb.proj, "log", "-g", "--format=%H", `task/${id}`).split("\n").at(-1) ?? "-";
      const holds = (id: string, d: string) =>
        succeeds(() =>
          git(s.sb.proj, "merge-base", "--is-ancestor", st.tasks[d]?.merged_sha ?? "-", began(id)),
        );
      for (const id of mine) {
        for (const d of st.tasks[id]?.depends_on ?? [])
          expect(holds(id, d), `${id}: ${d}`).toBe(true);
      }
      expect(holds("base", "solo")).toBe(false); // so the check can fail
      const end = clone("end");
      git(end, "switch", "-q", "--detach", "origin/hack/main");
      expect(TASKS.every((t) => existsSync(made(end, t.id)))).toBe(true);
      // One line of commits, in the order the room says.
      expect(git(end, "log", "--format=%H", "--reverse").split("\n").slice(1)).toEqual(
        w.events().flatMap((e) => (e.type === "task_merged" ? [e.payload.sha] : [])),
      );
    } finally {
      working = false;
      await end(room, s);
    }
  }, 150_000); // six real merges, one after the other

  /** A session does one task with nobody else around, and `then` happens just before its turn ends. */
  const oneTask = async (
    tasks: unknown[],
    then: (w: Watch, room: TestRoom) => Promise<unknown>,
  ) => {
    const room = await makeRoom();
    const w = await room.watch();
    const s = await side(room, (me) => worker(me, w, { beforeEnd: () => then(w, room) }));
    shareRepo(s, tasks);
    try {
      await room.import(tasks);
      const r = await s.sb.print([...ALLOW, "claim a task and do it"]);
      expect(r.code, r.err).toBe(0);
      expect(w.state().tasks.one?.status).toBe("merged");
      return s.stub.requests.map(news).filter((n) => n.includes(NUDGE)).length;
    } finally {
      await end(room, s);
    }
  };
  const two = [task("one", [], { priority: 3 }), task("two")];

  it("don't nudge while the room is paused", async () => {
    expect(await oneTask(two, (w) => w.client.cmd("room_pause", {}))).toBe(0);
  });
  it("don't nudge when nothing is ready", async () => {
    const never = [two[0], task("two", ["three"]), task("three")];
    const taken = async (_: Watch, room: TestRoom) =>
      (await room.teammate()).client.cmd("claim_task", { id: "three" });
    expect(await oneTask(never, taken)).toBe(0);
  });
  it("don't nudge with another task in hand", async () => {
    const another = (w: Watch) =>
      w.client.cmd("claim_task", { id: "two" }, undefined, agentOfAda(w));
    expect(await oneTask([...two, task("three")], another)).toBe(0);
  });

  it("are imported, and the room paused, only when the person types it", async () => {
    const room = await makeRoom();
    const w = await room.watch();
    let what = "";
    const s = await side(room, () => (b) => {
      if (news(b).includes("tool_result")) return [{ text: "done" }];
      const given = fullPath(b);
      const cli = given.startsWith("no-") ? join(PLUGIN, "bin", "crewlatch") : given;
      return [{ tool: "Bash", input: { command: `"${cli}" ${what}`, description: "x" } }];
    });
    const ask = async (prompt: string, command: string): Promise<string> => {
      what = command;
      const n = s.stub.requests.length;
      await s.sb.print(["--allowedTools=Bash", prompt]);
      return s.stub.requests.slice(n).map(texts).join("\n");
    };
    try {
      const one = { id: "one", title: "One", goal: "Do it", done_when: "true" };
      shareRepo(s, [{ ...one, touches: ["one.txt"] }]);
      const approve = "tasks import --approve";
      expect(await ask("please import the tasks", approve)).toContain("for your user to decide");
      expect(await ask("/crewlatch:tasks import", approve)).toContain("for your user to decide");
      expect(w.state().tasks).toEqual({});
      await ask(`/crewlatch:${approve}`, approve);
      expect(w.state().tasks.one).toMatchObject({ status: "ready", title: "One" });
      expect(await ask("/crewlatch:pause", "pause")).not.toContain("for your user to decide");
      expect(w.state().paused).toBe(true);
    } finally {
      await end(room, s);
    }
  });

  it("are never published by Claude, whatever the person typed and however it tries", async () => {
    const room = await makeRoom();
    let how: (cli: string) => string = () => "";
    const s = await side(room, () => (b) => {
      if (news(b).includes("tool_result")) return [{ text: "done" }];
      const given = fullPath(b);
      const cli = given.startsWith("no-") ? join(PLUGIN, "bin", "crewlatch") : given;
      return [{ tool: "Bash", input: { command: how(cli), description: "x" } }];
    });
    const ask = async (prompt: string, f: (cli: string) => string): Promise<string> => {
      how = f;
      const n = s.stub.requests.length;
      await s.sb.print(["--allowedTools=Bash", prompt]);
      return s.stub.requests.slice(n).map(texts).join("\n");
    };
    const { proj, root } = s.sb;
    try {
      shareRepo(s, [task("one")]);
      writeFileSync(join(proj, "tasks.yaml"), JSON.stringify([task("one"), task("two")]));
      writeFileSync(join(root, "sneaky.sh"), '"$1" tasks publish\n');
      const refs = (): string => git(join(root, "origin.git"), "for-each-ref");
      const local = (): string => git(proj, "for-each-ref", "refs/heads");
      const [before, here] = [refs(), local()];
      const publish = (cli: string): string => `"${cli}" tasks publish`;
      const byHook = "approves commands for everyone's machines";
      expect(await ask("please publish the tasks", publish)).toContain(byHook);
      const typed = await ask("/crewlatch:tasks publish", publish);
      expect(typed).toContain(byHook);
      expect(typed).toContain("in a terminal of my own"); // what our command tells Claude to say
      // The hook doesn't open scripts, but the command itself knows where it runs.
      const script = await ask("go on", (cli) => `sh "${join(root, "sneaky.sh")}" "${cli}"`);
      expect(script).not.toContain(byHook);
      expect(script).toContain("only a person can run `crewlatch tasks publish`");
      expect([refs(), local()]).toEqual([before, here]);
    } finally {
      await end(room, s);
    }
  });
});
