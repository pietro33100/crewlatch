// SPDX-License-Identifier: Apache-2.0
// Phase 5 in the real Claude Code: two simulated agents and one real session
// work through six tasks that depend on each other (spec §11). The relay, git
// and Claude Code are real; the model is scripted, and the harness does what
// `crewlatch merge` will do in Phase 6.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { sleep, until } from "../../../cli/src/probe/sandbox.js";
import type { Block, Body, Script } from "../../../cli/src/probe/stub.js";
import type { RoomState } from "../../../core/src/index.js";
import type { Client } from "../../../relay-cloudflare/scripts/client.ts";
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

/** Gives the session's repo an origin with an integration branch, and returns a way to clone it. */
const shareRepo = (s: Side): ((name: string) => string) => {
  const { proj, root } = s.sb;
  const origin = join(root, "origin.git");
  git(proj, "config", "user.name", "t");
  git(proj, "config", "user.email", "t@example.invalid");
  git(proj, "add", ".");
  git(proj, "commit", "-q", "-m", "first");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(proj, "remote", "add", "origin", origin);
  git(proj, "push", "-q", "origin", "main", "main:hack/main");
  return (name) => {
    git(root, "clone", "-q", origin, name);
    return join(root, name);
  };
};

/** Stands in for Phase 6: whatever holds the merge slot is merged, pushed and reported. */
const merger = (
  dir: string,
  w: Watch,
): { merged: Map<string, string>; stop: () => Promise<void> } => {
  const merged = new Map<string, string>();
  let going = true;
  const loop = (async () => {
    while (going) {
      const id = w.state().slot.holder;
      const by = id === null ? undefined : w.state().tasks[id]?.claimant;
      if (id === null || merged.has(id) || typeof by !== "string") {
        await sleep(20);
        continue;
      }
      git(dir, "fetch", "-q", "origin");
      git(dir, "switch", "-q", "--detach", "origin/hack/main");
      git(dir, "merge", "-q", "--no-ff", "-m", `merge ${id}`, `origin/task/${id}`);
      git(dir, "push", "-q", "origin", "HEAD:refs/heads/hack/main");
      const sha = git(dir, "rev-parse", "HEAD");
      merged.set(id, sha);
      await report(w, id, sha, by);
    }
  })();
  return {
    merged,
    stop: () => {
      going = false;
      return loop;
    },
  };
};
/** As the person whose agent it is: Ada's connection may act for Ada's agent, and Bo's agent is Bo's. */
const owners = new Map<string, Client>();
const report = async (w: Watch, task_id: string, sha: string, by: string): Promise<void> => {
  const own = owners.get(by);
  const payload = { task_id, sha, files: [`out/${task_id}/made.txt`] };
  const r = await (own ?? w.client).cmd(
    "slot_report_merged",
    payload,
    undefined,
    own === undefined ? by : undefined,
  );
  if (r.kind !== "ack")
    throw new Error(`the merge of ${task_id} wasn't taken: ${JSON.stringify(r)}`);
};

/** The model's side of doing tasks: claim, switch, write, commit, push, submit, and wait for the merge. */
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
    () => bash(`git push -q origin task/${id}`),
    async () => {
      await o.beforeSubmit?.(id, claimed);
      return { tool: `${TOOLS}task_update`, input: { id, action: "submit" } };
    },
    async () => {
      if (!(await until(() => w.state().tasks[id]?.status === "merged", 20_000, 20))) {
        throw new Error(`${id} was never merged`);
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
const ALLOW = [`--allowedTools=${TOOLS}*,Bash(git:*),Write`];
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
        beforeSubmit: async (_, nth) => nth === 2 && (await until(others, 30_000, 20)),
      }),
    );
    const clone = shareRepo(s);
    const m = merger(clone("merger"), w);
    let working = true;
    const claims = new Map<string, number>();
    const refused: string[] = [];
    const simulated = async (member: string): Promise<void> => {
      const { client, id: me } = await room.teammate([], member);
      owners.set(me, client);
      claims.set(me, 0);
      const dir = clone(member);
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
        git(dir, "push", "-q", "origin", branch);
        await client.cmd("task_update", { id, action: "submit" });
        await until(() => statusOf(id) === "merged", 20_000, 20);
      }
    };
    try {
      await room.import(TASKS);
      const team = [simulated("Bo"), simulated("Cy")];
      const r = await s.sb.print([...ALLOW, "claim tasks and do them"], 80_000);
      working = false;
      await Promise.all(team);
      await m.stop();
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

      // Each branch that was made for it holds the work it builds on.
      const holds = (id: string, d: string) =>
        succeeds(() =>
          git(s.sb.proj, "merge-base", "--is-ancestor", m.merged.get(d) ?? "-", `task/${id}`),
        );
      for (const id of mine) {
        for (const d of st.tasks[id]?.depends_on ?? [])
          expect(holds(id, d), `${id}: ${d}`).toBe(true);
      }
      expect(holds("base", "solo")).toBe(false); // so the check can fail
      const end = clone("end");
      git(end, "switch", "-q", "--detach", "origin/hack/main");
      expect(TASKS.every((t) => existsSync(made(end, t.id)))).toBe(true);
    } finally {
      working = false;
      await m.stop().catch(() => {});
      await end(room, s);
    }
  });

  /** A session does one task with nobody else around, and `then` happens just before its turn ends. */
  const oneTask = async (
    tasks: unknown[],
    then: (w: Watch, room: TestRoom) => Promise<unknown>,
  ) => {
    const room = await makeRoom();
    const w = await room.watch();
    const s = await side(room, (me) => worker(me, w, { beforeEnd: () => then(w, room) }));
    const m = merger(shareRepo(s)("merger"), w);
    try {
      await room.import(tasks);
      const r = await s.sb.print([...ALLOW, "claim a task and do it"]);
      expect(r.code, r.err).toBe(0);
      expect(w.state().tasks.one?.status).toBe("merged");
      return s.stub.requests.map(news).filter((n) => n.includes(NUDGE)).length;
    } finally {
      await m.stop();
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
      const yaml =
        "- id: one\n  title: One\n  goal: Do it\n  done_when: 'true'\n  touches: [one.txt]\n";
      writeFileSync(join(s.sb.proj, "tasks.yaml"), yaml);
      shareRepo(s);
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
});
