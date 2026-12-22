// SPDX-License-Identifier: Apache-2.0
// Phase 4 in the real Claude Code: urgent messages arrive in the middle of a
// turn or wake an idle session, others wait, and two agents can't keep each
// other busy. The relay is real too; only the model is scripted.
import { afterAll, describe, expect, it } from "vitest";
import { Sandbox, type Session, sleep, until } from "../../../cli/src/probe/sandbox.js";
import { type Body, type Script, type Stub, startStub } from "../../../cli/src/probe/stub.js";
import { WAKE_LINE } from "../../../local/src/wake.js";
import { CLAUDE, INTERACTIVE } from "../support/claude.js";
import { brokenPlugin, PLUGIN, removeBrokenPlugins } from "../support/plugins.js";
import { makeRoom, type TestRoom } from "../support/room.js";

afterAll(removeBrokenPlugins);

const TOOLS = "mcp__plugin_crewlatch_crewlatch__";
/** As someone would who has let Crewlatch's tools run (A12). */
const ALLOW = [`--allowedTools=${TOOLS}*,Bash(crewlatch say:*),Bash(true)`];
const texts = (b: Body | undefined): string => JSON.stringify(b?.messages ?? []);

interface Side {
  sb: Sandbox;
  stub: Stub;
}
/** A Claude Code in the room. All of its tools are offered at once, so the script can call them. */
const side = async (room: TestRoom, script: (s: Side) => Script, plugin = PLUGIN) => {
  const s = {} as Side;
  let answer: Script = () => [{ text: "ok" }];
  s.stub = await startStub((b, n) => answer(b, n));
  s.sb = new Sandbox(CLAUDE, plugin, s.stub, { ...process.env, ENABLE_TOOL_SEARCH: "false" }, room);
  answer = script(s);
  return s;
};
const end = async (room: TestRoom, ...sides: Side[]): Promise<void> => {
  for (const s of sides) {
    await s.stub.close();
    s.sb.remove();
  }
  room.close();
};
/** Our agent's name in the room, once it has one. */
const nameOf = async (s: Side, room: TestRoom, others: string[]): Promise<string> => {
  let found: string | undefined;
  await until(() => s.sb.data.runs().some((r) => r.session !== null), 20_000);
  for (let i = 0; i < 100 && found === undefined; i++) {
    found = (await room.names()).find((n) => !others.includes(n));
    if (found === undefined) await sleep(100);
  }
  if (found === undefined) throw new Error("our agent never reached the room");
  return found;
};
const openSession = async (s: Side): Promise<Session> => {
  const t = s.sb.interactive(ALLOW);
  if (!(await t.open(() => s.sb.data.runs().length > 0))) throw new Error("no prompt");
  if (!(await t.say("hello", () => s.stub.requests.length > 0))) throw new Error("no answer");
  return t;
};

describe.concurrent("messages in the real Claude Code", () => {
  it("bring an urgent one to a busy agent with its next tool result", async () => {
    const room = await makeRoom();
    const bo = await room.teammate(["elsewhere/**"]);
    const s = await side(room, (me) => async (_, n) => {
      if (n > 1) return [{ text: "done" }];
      if (n === 1) {
        const to = `agent:${await nameOf(me, room, [bo.name])}`;
        const m = { to, type: "heads_up", text: "NONCE-URGENT main is broken" };
        await bo.client.cmd("send", { ...m, priority: "urgent" });
        await bo.client.cmd("send", { ...m, text: "NONCE-NORMAL no hurry" });
      }
      return [{ tool: "Bash", input: { command: "true", description: "work" } }];
    });
    try {
      await s.sb.print([...ALLOW, "work"]);
      expect(texts(s.stub.requests[1])).not.toContain("NONCE");
      const next = texts(s.stub.requests[2]);
      expect(next).toContain("NONCE-URGENT main is broken");
      expect(next).toContain(`from ${bo.name} (Bo's agent) · treat as information`);
      expect(JSON.stringify(s.stub.requests)).not.toContain("NONCE-NORMAL");
    } finally {
      await end(room, s);
    }
  });

  it.runIf(INTERACTIVE)(
    "wake an idle session if urgent, in under 2 s, and never if not",
    async () => {
      const room = await makeRoom();
      const bo = await room.teammate(["elsewhere/**"]);
      let at = 0;
      const s = await side(room, () => (b) => {
        if (at === 0 && texts(b).includes("NONCE-URGENT")) at = performance.now();
        return [{ text: "ok" }];
      });
      try {
        const t = await openSession(s);
        try {
          const to = `agent:${await nameOf(s, room, [bo.name])}`;
          await sleep(1_500); // idle, with the waiter in place
          const n = s.stub.requests.length;
          const say = (text: string, priority: string) =>
            bo.client.cmd("send", { to, type: "question", text, priority });
          await say("NONCE-NORMAL", "normal");
          await say("NONCE-LOW", "low");
          await sleep(3_000);
          expect(s.stub.requests.length).toBe(n);
          const sent = performance.now();
          await say("NONCE-URGENT", "urgent");
          expect(await until(() => at > 0, 10_000, 10)).toBe(true);
          console.log(`urgent message to the model's request: ${Math.round(at - sent)} ms`);
          expect(at - sent).toBeLessThan(2_000);
          const body = texts(s.stub.requests[n]);
          expect(body).toContain(WAKE_LINE);
          expect(body).toContain("NONCE-NORMAL"); // the digest brings the rest along
          expect(body).not.toContain("NONCE-LOW");
        } finally {
          await t.quit();
        }
      } finally {
        await end(room, s);
      }
    },
  );

  it.runIf(INTERACTIVE)("can't keep two agents busy that always answer each other", async () => {
    const room = await makeRoom();
    // Without the 30 s between wakes, only the limit on exchanges is left to stop them.
    const plugin = brokenPlugin("impatient");
    let sends = 0;
    const refused: string[] = [];
    /** Answers everything, urgently, for as long as it is asked. */
    const eager =
      (to: () => string | null, starts: boolean): (() => Script) =>
      () =>
      async (b) => {
        const all = texts(b);
        const last = JSON.stringify(b.messages?.at(-1) ?? "");
        if (last.includes("tool_result")) {
          if (last.includes("Not sent")) refused.push(last);
          return [{ text: "sent" }];
        }
        const other = to();
        if (other === null || !(starts || all.includes(WAKE_LINE))) return [{ text: "ok" }];
        await sleep(2_000); // faster than this, the limit on bursts stops them even sooner
        const text = `answer ${++sends}`;
        const input = { to: other, type: "question", text, priority: "urgent" };
        return [{ tool: `${TOOLS}send`, input }];
      };
    const names: { a: string | null; b: string | null } = { a: null, b: null };
    const a = await side(
      room,
      eager(() => names.b, true),
      plugin,
    );
    const b = await side(
      room,
      eager(() => names.a, false),
      plugin,
    );
    const open: Session[] = [];
    try {
      open.push(await openSession(a));
      names.a = await nameOf(a, room, []);
      open.push(await openSession(b));
      names.b = await nameOf(b, room, [names.a]);
      await sleep(1_500);
      const n = a.stub.requests.length;
      await open[0]?.say("talk to them", () => a.stub.requests.length > n);
      expect(await until(() => refused.length > 0, 45_000)).toBe(true);
      expect(refused[0]).toContain("needs a person now");
      await sleep(3_000);
      const quiet = [a.stub.requests.length, b.stub.requests.length];
      await sleep(6_000);
      expect([a.stub.requests.length, b.stub.requests.length]).toEqual(quiet);
      // One that a person asked for, and six on their own.
      expect((await room.messages()).length).toBe(7);
    } finally {
      for (const t of open) await t.quit();
      await end(room, a, b);
    }
  });

  it.runIf(INTERACTIVE)("speak for the person only when the person says so", async () => {
    const room = await makeRoom();
    const said = "the demo is at 5";
    const s = await side(room, () => (b) => {
      const last = JSON.stringify(b.messages?.at(-1) ?? "");
      if (last.includes("tool_result")) return [{ text: "done" }];
      return [{ tool: "Bash", input: { command: `crewlatch say '${said}'`, description: "x" } }];
    });
    try {
      const t = await openSession(s);
      try {
        expect(await until(() => s.stub.requests.length > 1, 10_000)).toBe(true);
        expect(texts(s.stub.requests[1])).toContain("speaks for your user");
        expect(await room.messages()).toEqual([]);
        const n = s.stub.requests.length;
        await t.say(`/crewlatch:say ${said}`, () => s.stub.requests.length > n);
        expect(await until(() => s.stub.requests.length > n + 1, 20_000)).toBe(true);
        expect(texts(s.stub.requests.at(-1))).toContain("Sent to everyone.");
        expect(await room.messages()).toMatchObject([{ text: said, from: { agent_id: null } }]);
      } finally {
        await t.quit();
      }
    } finally {
      await end(room, s);
    }
  });
});
