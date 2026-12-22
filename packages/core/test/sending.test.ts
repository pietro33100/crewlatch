// SPDX-License-Identifier: Apache-2.0
// The limits on sending (A18): rates, repeats, threads and who may wake
// everyone. And who a message reaches, and what the room itself announces.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  addressed,
  type ExecuteResult,
  LIMITS,
  reaches,
  sendRefusal,
  threadWith,
} from "../src/index.js";
import { agentActor, MIN, memberActor, numRuns, Room, SEC, task } from "./helpers.js";

const code = (r: ExecuteResult): string => (r.outcome.ok ? "ok" : r.outcome.error.code);
const nameOf = (room: Room, id: string): string => room.state.agents[id]?.name as string;
let n = 0;
const say = (room: Room, from: string, to: string, more: Record<string, unknown> = {}): string =>
  code(
    room.as(from, "send", {
      to: `agent:${nameOf(room, to)}`,
      type: "question",
      text: `message ${++n}`,
      ...more,
    }),
  );

describe("how often one sender may send", () => {
  it("allows a burst of 3, then 6 a minute, and tells senders apart", () => {
    const room = new Room();
    const all = (from: string) =>
      code(room.as(from, "send", { to: "all", type: "heads_up", text: `m ${++n}` }));
    expect([all("a1"), all("a1"), all("a1"), all("a1")]).toEqual([
      "ok",
      "ok",
      "ok",
      "rate_limited",
    ]);
    expect(all("a2")).toBe("ok"); // a3 has the same owner as a2, and its own allowance
    expect(all("a3")).toBe("ok");
    room.advance(LIMITS.sendBurstMs);
    expect([all("a1"), all("a1"), all("a1")]).toEqual(["ok", "ok", "ok"]);
    room.advance(LIMITS.sendBurstMs);
    expect(all("a1")).toBe("rate_limited"); // the seventh within a minute
    room.advance(MIN - 2 * LIMITS.sendBurstMs);
    expect(all("a1")).toBe("ok");
  });

  it("marks only an agent's message as prompted by a person", () => {
    const room = new Room();
    room.admin("send", { to: "all", type: "heads_up", text: "hi", prompted: true });
    expect(room.state.messages.at(-1)).toMatchObject({ prompted: false, from: { agent_id: null } });
  });

  it("holds for a person too, apart from their agents", () => {
    const room = new Room();
    const person = () =>
      code(room.run(memberActor("m1"), "send", { to: "all", type: "heads_up", text: `p ${++n}` }));
    expect([person(), person(), person(), person()]).toEqual(["ok", "ok", "ok", "rate_limited"]);
    expect(say(room, "a1", "a2")).toBe("ok");
  });

  it("never lets more than the limits through, whatever the timing", async () => {
    await fc.assert(
      fc.property(fc.array(fc.nat({ max: 20 * SEC }), { maxLength: 60 }), (gaps) => {
        const room = new Room();
        const sent: number[] = [];
        for (const [i, gap] of gaps.entries()) {
          room.advance(gap);
          const r = room.as("a1", "send", { to: "all", type: "heads_up", text: `m${i}` });
          if (code(r) === "ok") sent.push(room.now);
        }
        for (const t of sent) {
          const within = (ms: number) => sent.filter((x) => x <= t && x > t - ms).length;
          expect(within(LIMITS.sendBurstMs)).toBeLessThanOrEqual(LIMITS.sendBurst);
          expect(within(MIN)).toBeLessThanOrEqual(LIMITS.sendPerMinute);
        }
      }),
      { numRuns: numRuns() },
    );
  });

  it("drops the same text to the same recipient within a minute, however it is spaced", () => {
    const room = new Room();
    const to = (id: string, text: string) => say(room, "a1", id, { text });
    expect(to("a2", "ready?")).toBe("ok");
    expect(to("a2", "ready?")).toBe("conflict");
    expect(to("a2", "  Ready? ")).toBe("conflict");
    expect(to("a4", "ready?")).toBe("ok");
    room.advance(LIMITS.sameTextMs);
    expect(to("a2", "ready?")).toBe("ok");
  });
});

describe("back-and-forth between agents", () => {
  const chat = (room: Room, times: number, more: Record<string, unknown> = {}): string[] =>
    Array.from({ length: times }, (_, i) => {
      room.advance(15 * SEC);
      return i % 2 === 0 ? say(room, "a1", "a2", more) : say(room, "a2", "a1", more);
    });

  it("keeps two agents in one thread, and stops them after 6 messages", () => {
    const room = new Room();
    expect(chat(room, 8)).toEqual([...Array(6).fill("ok"), "rate_limited", "rate_limited"]);
    expect(new Set(room.state.messages.map((m) => m.thread)).size).toBe(1);
    expect(say(room, "a1", "a4")).toBe("ok"); // someone else is another conversation
  });

  it("can't be got around with a new thread, a reply elsewhere or urgency", () => {
    const room = new Room();
    chat(room, 6);
    const first = room.state.messages[0]?.seq;
    room.advance(MIN);
    expect(say(room, "a1", "a2", { priority: "urgent" })).toBe("rate_limited");
    expect(say(room, "a1", "a2", { reply_to: first })).toBe("rate_limited");
    expect(
      code(room.as("a1", "send", { to: "all", type: "answer", text: "x", reply_to: first })),
    ).toBe("rate_limited");
  });

  it("goes on once a person writes in the thread", () => {
    const room = new Room();
    chat(room, 6);
    const last = room.state.messages.at(-1)?.seq;
    room.ok(memberActor("m1"), "send", {
      to: `agent:${nameOf(room, "a2")}`,
      type: "answer",
      text: "go on",
      reply_to: last,
    });
    expect(chat(room, 8)).toEqual([...Array(6).fill("ok"), "rate_limited", "rate_limited"]);
  });

  it("goes on when a person has just prompted the sender", () => {
    const room = new Room();
    chat(room, 6);
    room.advance(MIN);
    expect(say(room, "a1", "a2")).toBe("rate_limited");
    expect(say(room, "a1", "a2", { prompted: true })).toBe("ok");
    expect(room.state.messages.at(-1)?.prompted).toBe(true);
    room.advance(MIN);
    expect(chat(room, 7).filter((c) => c === "ok")).toHaveLength(6);
  });

  it("starts afresh after half an hour of silence, in a new thread", () => {
    const room = new Room();
    chat(room, 7);
    room.advance(LIMITS.threadQuietMs);
    expect(say(room, "a1", "a2")).toBe("ok");
    expect(new Set(room.state.messages.map((m) => m.thread)).size).toBe(2);
  });

  it("stops any two agents that always answer, whatever they say or how fast", async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.record({ gap: fc.nat({ max: 5 * MIN }), who: fc.boolean() }), {
          minLength: 20,
          maxLength: 60,
        }),
        (steps) => {
          const room = new Room();
          for (const { gap, who } of steps) {
            room.advance(gap);
            say(room, who ? "a1" : "a2", who ? "a2" : "a1");
          }
          for (const m of room.state.messages) {
            const recent = room.state.messages.filter(
              (x) => x.at <= m.at && x.at > m.at - LIMITS.threadQuietMs,
            );
            expect(recent.length).toBeLessThanOrEqual(LIMITS.exchanges);
          }
        },
      ),
      { numRuns: numRuns() },
    );
  });
});

describe("back-and-forth, however they address each other", () => {
  /** a1 and a2, each with a task of its own and a lease on its files. */
  const pair = (): Room => {
    const room = new Room();
    room.tasks([task("t1", { touches: ["src/one/**"] }), task("t2", { touches: ["src/two/**"] })]);
    room.okAs("a1", "claim_task", { id: "t1" });
    room.okAs("a2", "claim_task", { id: "t2" });
    return room;
  };
  const ways = (room: Room, them: "a1" | "a2"): string[] => {
    const [task_, dir] = them === "a1" ? ["t1", "one"] : ["t2", "two"];
    const member = room.state.agents[them]?.member_id;
    return [
      `agent:${nameOf(room, them)}`,
      `member:${member}`,
      `task:${task_}`,
      `path:src/${dir}/x.ts`,
    ];
  };

  it("keeps them in one thread, and counts to 6", () => {
    for (const way of [0, 1, 2, 3]) {
      const room = pair();
      const got = Array.from({ length: 8 }, (_, i) => {
        room.advance(15 * SEC);
        const [me, them] = i % 2 === 0 ? (["a1", "a2"] as const) : (["a2", "a1"] as const);
        return say(room, me, them, { to: ways(room, them)[way] as string });
      });
      expect(got, `way ${way}`).toEqual([...Array(6).fill("ok"), "rate_limited", "rate_limited"]);
      expect(new Set(room.state.messages.map((m) => m.thread)).size).toBe(1);
    }
  });

  it("stops them for any mix of addresses and pauses (property)", async () => {
    const step = fc.record({
      gap: fc.nat({ max: 5 * MIN }),
      who: fc.boolean(),
      way: fc.nat({ max: 3 }),
    });
    await fc.assert(
      fc.property(fc.array(step, { minLength: 20, maxLength: 60 }), (steps) => {
        const room = pair();
        for (const { gap, who, way } of steps) {
          room.advance(gap);
          const [me, them] = who ? (["a1", "a2"] as const) : (["a2", "a1"] as const);
          say(room, me, them, { to: ways(room, them)[way] as string });
        }
        // A path nobody leases any more reaches no one, so it can't keep anyone busy.
        const heard = room.state.messages.filter(
          (m) => !m.to.startsWith("path:") || m.reached.length > 0,
        );
        for (const m of heard) {
          const recent = heard.filter((x) => x.at <= m.at && x.at > m.at - LIMITS.threadQuietMs);
          expect(recent.length).toBeLessThanOrEqual(LIMITS.exchanges);
        }
      }),
      { numRuns: numRuns(100) },
    );
  });

  it("doesn't take a message to everyone for a conversation", () => {
    const room = new Room();
    expect(say(room, "a1", "a2", { to: "all" })).toBe("ok");
    expect(say(room, "a1", "a2")).toBe("ok");
    expect(new Set(room.state.messages.map((m) => m.thread)).size).toBe(2);
  });

  it("lets an agent answer a person, by name, in a thread of their own", () => {
    const room = pair();
    for (let i = 0; i < 6; i++) {
      room.advance(15 * SEC);
      say(room, i % 2 === 0 ? "a1" : "a2", i % 2 === 0 ? "a2" : "a1");
    }
    room.advance(MIN);
    const theirs = room.state.agents.a2?.member_id as string;
    expect(say(room, "a1", "a2", { to: `member:${theirs}` })).toBe("rate_limited");
    room.ok(memberActor(theirs), "send", {
      to: `agent:${nameOf(room, "a1")}`,
      type: "question",
      text: "how is it going?",
    });
    expect(say(room, "a1", "a2", { to: `member:${theirs}` })).toBe("ok");
  });
});

describe("whom a message was meant for", () => {
  it("is settled when it is sent, not when it is read", () => {
    const room = new Room();
    room.tasks([task("t1", { touches: ["src/a.ts"] })]);
    room.okAs("a1", "claim_task", { id: "t1" });
    for (const to of ["path:src/a.ts", "task:t1"]) {
      expect(say(room, "a2", "a1", { to })).toBe("ok");
    }
    room.okAs("a1", "task_update", { id: "t1", action: "release" });
    room.okAs("a4", "claim_task", { id: "t1" });
    for (const m of room.state.messages.filter((x) => x.from !== null)) {
      expect(m.reached).toEqual(["a1"]);
      expect(["a1", "a2", "a3", "a4"].filter((id) => addressed(room.state, m, id))).toEqual(["a1"]);
    }
  });
});

describe("urgent messages to everyone", () => {
  it("are for people only", () => {
    const room = new Room();
    const shout = { to: "all", type: "heads_up", text: "stop", priority: "urgent" };
    expect(code(room.as("a1", "send", { ...shout, prompted: true }))).toBe("forbidden");
    expect(code(room.run(memberActor("m2"), "send", shout))).toBe("ok");
    expect(say(room, "a1", "a2", { priority: "urgent" })).toBe("ok");
  });
});

describe("asking first", () => {
  it("gives the local process the relay's own answer", () => {
    const room = new Room();
    const q = { agent_id: "a1", member_id: "m1", to: "all", text: "hi", urgent: false };
    const ask = (more = {}) =>
      sendRefusal(room.state, { ...q, thread: null, prompted: false, ...more }, room.now);
    expect(ask()).toBeNull();
    room.okAs("a1", "send", { to: "all", type: "heads_up", text: "hi" });
    expect(ask()?.code).toBe("conflict");
    expect(ask({ text: "more" })).toBeNull();
    expect(ask({ text: "more", urgent: true })?.code).toBe("forbidden");
  });

  it("finds the thread two agents are in, from either side", () => {
    const room = new Room();
    const name = (id: string) => `agent:${nameOf(room, id)}`;
    expect(threadWith(room.state, "a1", name("a2"), room.now)).toBeNull();
    say(room, "a1", "a2");
    const seq = room.state.messages[0]?.seq;
    expect(threadWith(room.state, "a1", name("a2"), room.now)).toBe(seq);
    expect(threadWith(room.state, "a2", name("a1"), room.now)).toBe(seq);
    expect(threadWith(room.state, "a4", name("a1"), room.now)).toBeNull();
    expect(threadWith(room.state, "a1", "all", room.now)).toBeNull();
    expect(threadWith(room.state, "a1", "agent:nobody", room.now)).toBeNull();
  });
});

describe("who a message reaches", () => {
  it("follows names, owners, claims and leases", () => {
    const room = new Room();
    room.tasks([task("t0", { touches: ["src/a/**"] })]);
    room.okAs("a1", "claim_task", { id: "t0" });
    const who = (to: string) =>
      ["a1", "a2", "a3", "a4"].filter((id) => reaches(room.state, to, id, room.now));
    expect(who("all")).toEqual(["a1", "a2", "a3", "a4"]);
    expect(who(`agent:${nameOf(room, "a4")}`)).toEqual(["a4"]);
    expect(who("member:m2")).toEqual(["a2", "a3"]);
    expect(who("task:t0")).toEqual(["a1"]);
    expect(who("path:src/a/x.ts")).toEqual(["a1"]);
    expect(who("path:src/b")).toEqual([]);
    expect(who("task:toString")).toEqual([]);
    expect(who("nonsense")).toEqual([]);
    expect(reaches(room.state, "all", "ghost", room.now)).toBe(false);
    room.advance(31 * MIN); // the lease ran out, though no tick has said so yet
    expect(who("path:src/a/x.ts")).toEqual([]);
  });

  it("isn't the one who used to have a task", () => {
    const room = new Room();
    room.tasks([task("t0")]);
    room.okAs("a1", "claim_task", { id: "t0" });
    const at = room.state.tasks.t0?.status;
    const was = (status: string) => ({
      ...room.state,
      tasks: { t0: { ...room.state.tasks.t0, status } },
    });
    const reached = (status: string) =>
      reaches(was(status) as unknown as typeof room.state, "task:t0", "a1", room.now);
    expect(at).toBe("claimed");
    expect(["claimed", "blocked", "queued", "merged", "cancelled"].map(reached)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
  });
});

describe("what the room itself announces", () => {
  it("tells an agent, urgently, that its task was cancelled", () => {
    const room = new Room();
    room.tasks([task("t0"), task("t1"), task("t2")]);
    room.okAs("a2", "claim_task", { id: "t0" });
    room.admin("task_cancel", { id: "t0" });
    expect(room.state.messages).toMatchObject([
      {
        from: null,
        to: `agent:${nameOf(room, "a2")}`,
        type: "system",
        priority: "urgent",
        refs: { tasks: ["t0"] },
      },
    ]);
    room.admin("task_cancel", { id: "t1" }); // nobody had claimed it
    room.okAs("a1", "claim_task", { id: "t2" });
    room.ok(agentActor("a1"), "task_cancel", { id: "t2" }); // its own doing
    expect(room.state.messages).toHaveLength(1);
  });

  it("tells everyone, without urgency, that the room is paused or goes on", () => {
    const room = new Room();
    room.admin("room_pause", {});
    room.admin("room_resume", {});
    expect(room.state.messages.map((m) => [m.from, m.to, m.type, m.priority])).toEqual([
      [null, "all", "system", "normal"],
      [null, "all", "system", "normal"],
    ]);
  });
});
