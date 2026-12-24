// SPDX-License-Identifier: Apache-2.0
// The point of Phase 3, in the real Claude Code with a real relay: a leased
// file can't be edited, ordinary work costs no context, and if our server
// dies the edits go on and Claude is told within one turn (A11).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Sandbox, until } from "../../../cli/src/probe/sandbox.js";
import { type Body, type Script, type Stub, startStub } from "../../../cli/src/probe/stub.js";
import type { RoomState } from "../../../core/src/index.js";
import { FORKED } from "../../../local/src/render.js";
import { LINES } from "../../../local/src/shim.js";
import { CLAUDE, INTERACTIVE } from "../support/claude.js";
import { PLUGIN } from "../support/plugins.js";
import { makeRoom, type TestRoom } from "../support/room.js";

const ACCEPT = ["--permission-mode", "acceptEdits"];
interface World {
  sb: Sandbox;
  stub: Stub;
  room: TestRoom;
}
const world = async (
  script: (w: World) => Script,
  use: (w: World) => Promise<void>,
): Promise<void> => {
  const w = {} as World;
  w.room = await makeRoom();
  let answer: Script = () => [{ text: "ok" }];
  w.stub = await startStub((b, n) => answer(b, n));
  w.sb = new Sandbox(CLAUDE, PLUGIN, w.stub, process.env, w.room);
  answer = script(w);
  try {
    await use(w);
  } catch (e) {
    // What Claude Code itself says about our hooks and server, for a failure seen only in CI.
    const log = w.sb.debug().split("\n");
    console.error(
      log
        .filter((l) => /hook|crewlatch|rewake/i.test(l))
        .slice(-80)
        .join("\n"),
    );
    // And how long our side took over each hook, to tell a slow answer from a late one.
    const own = join(w.sb.data.repo(w.sb.key).dir, "metrics.jsonl");
    if (existsSync(own)) console.error(readFileSync(own, "utf8"));
    throw e;
  } finally {
    await w.stub.close();
    w.sb.remove();
    w.room.close();
  }
};
const write = (w: World, path: string) => ({
  tool: "Write",
  input: { file_path: join(w.sb.proj, path), content: "mine\n" },
});
/**
 * Waits until the n-th session's agent is in the room, as it is by the time a real
 * model answers. What an edit does before that is covered in local's hooks.test.ts.
 */
const inRoom = async (w: World, n: number): Promise<void> => {
  const dir = join(w.sb.data.repo(w.sb.key).dir, "sessions");
  const there = (): boolean => existsSync(dir) && readdirSync(dir).length >= n;
  if (!(await until(there, 20_000))) throw new Error("our agent never reached the room");
};
const texts = (b: Body | undefined): string => JSON.stringify(b?.messages ?? []);
/**
 * Claude has been told. If the kill met a hook call, Claude Code started another
 * server for it, which is deaf if it was so slow to start that the call was cancelled.
 */
const saysSo = (w: World): boolean => {
  const all = texts(w.stub.requests.at(-1));
  return [LINES.dead, LINES.lost, LINES.deaf].some((l) => all.includes(l));
};
const count = (s: string, part: string): number => s.split(part).length - 1;

describe.concurrent("in the real Claude Code", () => {
  it("denies an edit of a file a teammate holds, and names them", async () => {
    await world(
      (w) => async (_, n) => {
        if (n > 0) return [{ text: "blocked, so I stopped" }];
        await inRoom(w, 1);
        return [write(w, "src/held.ts")];
      },
      async (w) => {
        const bo = await w.room.teammate(["src/**"]);
        await w.sb.print([...ACCEPT, "edit it"]);
        expect(texts(w.stub.requests[1])).toContain(
          `src/held.ts is leased by ${bo.name} (Bo) until`,
        );
        expect(existsSync(join(w.sb.proj, "src/held.ts"))).toBe(false);
      },
    );
  });

  it("leases free files silently: the hooks add nothing to the conversation", async () => {
    await world(
      (w) => async (_, n) => {
        // One short session first, so that the next one finds the room's state on file.
        await inRoom(w, n === 0 ? 1 : 2);
        const path = ["src/a.ts", "src/b.ts", "src/c.ts"][n - 1];
        return path === undefined ? [{ text: "done" }] : [write(w, path)];
      },
      async (w) => {
        await w.sb.print(["hello"]);
        await w.sb.print([...ACCEPT, "edit three files"]);
        expect(readFileSync(join(w.sb.proj, "src/c.ts"), "utf8")).toBe("mine\n");
        // Who and where we are, once, before the first turn.
        const all = w.stub.requests.at(-1)?.messages ?? [];
        const turn = all.findIndex((m) => (m as { role?: string }).role === "assistant");
        expect(turn).toBeGreaterThan(0);
        expect(count(JSON.stringify(all.slice(0, turn)), "[crewlatch")).toBe(1);
        // After that, three edits and their results, and not a word from any hook.
        const rest = all.slice(turn) as Array<{ content: Array<{ type: string }> }>;
        expect(rest.flatMap((m) => m.content.map((c) => c.type))).toEqual([
          "tool_use",
          "tool_result",
          "tool_use",
          "tool_result",
          "tool_use",
          "tool_result",
        ]);
        expect(JSON.stringify(rest)).not.toMatch(/crewlatch\]|hook|lease/i);
        // The end of `claude -p` isn't a crash, so nobody was woken to hear of one.
        expect(JSON.stringify(w.stub.requests)).not.toContain("reconnect plugin:crewlatch");
        const bo = await w.room.teammate(["elsewhere/**"]);
        const taken = await bo.client.cmd("lease_acquire", {
          patterns: ["src/b.ts"],
          mode: "exclusive",
        });
        expect(taken).toMatchObject({ kind: "err", code: "conflict" });
      },
    );
  });

  it("lets a new session edit what the last one was editing, but not a teammate (A16)", async () => {
    const file = (w: World) => join(w.sb.proj, "src/farewell.js");
    await world(
      (w) => async (_, n) => {
        if (n === 0) {
          await inRoom(w, 1);
          return [write(w, "src/farewell.js")];
        }
        if (n === 2) {
          await inRoom(w, 2);
          return [{ tool: "Read", input: { file_path: file(w) } }];
        }
        if (n !== 3) return [{ text: "done" }];
        return [{ tool: "Write", input: { file_path: file(w), content: "changed\n" } }];
      },
      async (w) => {
        await w.sb.print([...ACCEPT, "edit it"]);
        expect(readFileSync(file(w), "utf8")).toBe("mine\n");
        await w.sb.print([...ACCEPT, "edit it again"]);
        expect(texts(w.stub.requests.at(-1))).not.toContain("is leased by");
        expect(readFileSync(file(w), "utf8")).toBe("changed\n");
        const bo = await w.room.teammate(["elsewhere/**"]);
        // One lease on it, held by the second of Ada's two agents.
        const { agents, leases } = (await bo.client.welcome).snapshot as RoomState;
        const [first, second, ...more] = Object.values(agents)
          .filter((a) => a.name !== bo.name)
          .sort((a, b) => a.last_seen - b.last_seen);
        expect([first?.status, second?.status, more]).toEqual(["offline", "offline", []]);
        expect(Object.values(leases).map((l) => [l.patterns, l.holder])).toEqual([
          [["src/farewell.js"], second?.id],
        ]);
        const taken = await bo.client.cmd("lease_acquire", {
          patterns: ["src/farewell.js"],
          mode: "exclusive",
          auto: true,
        });
        expect(taken).toMatchObject({ kind: "err", code: "conflict" });
      },
    );
  });

  it.runIf(INTERACTIVE)("makes a /branch a new agent, and tells Claude so", async () => {
    await world(
      () => () => [{ text: "ok" }],
      async (w) => {
        const s = w.sb.interactive(ACCEPT);
        try {
          const run = () => w.sb.data.runs()[0];
          const agentOf = (session: string | null | undefined) =>
            w.sb.data.repo(w.sb.key).agentOf(session ?? "");
          expect(await s.open(() => run() !== undefined)).toBe(true);
          expect(await s.say("hello", () => w.stub.requests.length > 0)).toBe(true);
          expect(await until(() => agentOf(run()?.session) !== null, 5_000)).toBe(true);
          const first = { ...run() };
          expect(await s.say("/branch", () => run()?.session !== first.session)).toBe(true);
          expect(await until(() => agentOf(run()?.session) !== null, 5_000)).toBe(true);
          expect(run()?.pid).toBe(first.pid);
          expect(agentOf(run()?.session)).not.toBe(agentOf(first.session));
          const n = w.stub.requests.length;
          expect(await s.say("who am I?", () => w.stub.requests.length > n)).toBe(true);
          expect(texts(w.stub.requests.at(-1))).toContain(FORKED);
        } finally {
          await s.quit();
        }
      },
    );
  });

  // `kill` and `pkill node` send SIGTERM, which the server hears and could mistake for a goodbye.
  it.runIf(INTERACTIVE).each(["SIGKILL", "SIGTERM"] as const)(
    "goes on without our server after %s, and says so within one turn",
    async (signal) => {
      let killed = false;
      let wrote = false;
      await world(
        (w) => () => {
          if (!killed || wrote) return [{ text: "ok" }];
          wrote = true;
          return [write(w, "src/after.ts")];
        },
        async (w) => {
          const s = w.sb.interactive(ACCEPT);
          try {
            const run = () => w.sb.data.runs()[0];
            expect(await s.open(() => run() !== undefined)).toBe(true);
            expect(await s.say("hello", () => w.stub.requests.length > 0)).toBe(true);
            await until(() => run()?.session != null, 5_000);
            process.kill(run()?.pid ?? 0, signal);
            killed = true;
            expect(await s.say("edit it", () => wrote)).toBe(true);
            const path = join(w.sb.proj, "src/after.ts");
            expect(await until(() => existsSync(path), 10_000)).toBe(true);
            // No new prompt from the user: the waiter wakes Claude by itself.
            const told = (): boolean => saysSo(w);
            expect(await until(told, 10_000)).toBe(true);
          } finally {
            await s.quit();
          }
        },
      );
    },
  );

  // The likeliest crash is one while a hook is being answered. Claude Code then starts a new
  // server for that one call, and never calls it again: alive, but of no use.
  it.runIf(INTERACTIVE)("says so when the server dies as a hook calls it", async () => {
    await world(
      (w) => (_, n) => {
        const run = w.sb.data.runs()[0];
        // The Stop hook comes right after this answer.
        if (n === 0 && run !== undefined) process.kill(run.pid, "SIGKILL");
        return [{ text: "ok" }];
      },
      async (w) => {
        const s = w.sb.interactive(ACCEPT);
        try {
          expect(await s.open(() => w.sb.data.runs().length > 0)).toBe(true);
          expect(await s.say("hello", () => w.stub.requests.length > 0)).toBe(true);
          expect(await s.say("and again", () => w.stub.requests.length > 1)).toBe(true);
          expect(await until(() => saysSo(w), 10_000)).toBe(true);
        } finally {
          await s.quit();
        }
      },
    );
  });
});
