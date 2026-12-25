// SPDX-License-Identifier: Apache-2.0
// Regressions for the Phase 1 review: each block reproduces a reported problem.
import { describe, expect, it } from "vitest";
import {
  checkEdit,
  emptyState,
  LIMITS,
  nextDeadline,
  type RoomEvent,
  reduceEvent,
  replay,
} from "../src/index.js";
import { HOUR, MIN, memberActor, Room, SEC, type Step, SYSTEM, T0, task } from "./helpers.js";

// Extra agents all belong to m2.
const join = (room: Room, agent: string) =>
  room.run(SYSTEM, "agent_connect", { agent_id: agent, member_id: "m2", machine_label: "box" });
const by = (room: Room, agent: string, type: string, payload: unknown) =>
  room.ok({ kind: "member", member_id: "m2", agent_id: agent }, type, payload);

const code = (r: {
  outcome: { ok: boolean } & ({ ok: true } | { ok: false; error: { code: string } });
}) => (r.outcome.ok ? "ok" : r.outcome.error.code);

describe("the clock never goes back past the last event", () => {
  it("a step-back can't revive an expired lease into an overlapping one (invariant 2)", () => {
    const room = new Room();
    const a1 = room.okAs("a1", "lease_acquire", {
      patterns: ["src/x.ts"],
      mode: "exclusive",
      minutes: 10,
    });
    const id = (a1.outcome as { ok: true; result: { lease_ids: string[] } }).result.lease_ids[0];
    room.advance(10 * MIN); // a1's lease expires exactly now
    room.okAs("a2", "lease_acquire", { patterns: ["src/x.ts"], mode: "exclusive", minutes: 10 });
    room.now -= SEC; // the relay's clock steps back
    expect(code(room.as("a1", "lease_renew", { lease_ids: [id] }))).toBe("conflict");
    expect(checkEdit(room.state, "a2", "src/x.ts", room.now).kind).toBe("mine");
    expect(checkEdit(room.state, "a1", "src/x.ts", room.now).kind).toBe("blocked");
  });

  it("events carry non-decreasing times, and the reducer refuses one from the past", () => {
    const room = new Room();
    room.advance(5 * MIN);
    room.okAs("a1", "agent_status", { status: "busy" });
    room.now = T0; // earlier than the last event
    room.okAs("a1", "agent_status", { status: "idle" });
    const last = room.log.at(-1) as RoomEvent;
    expect(last.at).toBe(T0 + 5 * MIN);
    expect(room.state.clock).toBe(T0 + 5 * MIN);
    const back = { ...last, seq: last.seq + 1, at: T0 } as RoomEvent;
    expect(() => reduceEvent(room.state, back)).toThrow(/before/);
  });

  it("an entry stored under a slow clock still lasts 24 h of room time", () => {
    const room = new Room();
    room.advance(48 * HOUR);
    room.okAs("a1", "agent_status", { status: "busy" }); // room time is now T0 + 48 h
    room.now = T0; // this caller's clock is 48 h slow
    room.okAs("a1", "agent_status", { status: "idle" });
    const slow = room.steps.at(-1) as Step;
    room.now = T0 + 48 * HOUR + MIN; // the retry arrives with a correct clock
    const again = room.run(slow.actor, slow.cmd.type, slow.cmd.payload, slow.cmd.id);
    expect(again.replayed).toBe(true);
    expect(again.events).toEqual([]);
  });
});

describe("the connected-agent cap holds on reconnect", () => {
  it("refuses a known offline agent's reconnect when the room is full", () => {
    const room = new Room({}, { connect: false });
    for (let i = 0; i < LIMITS.agents; i++) expect(code(join(room, `x${i}`))).toBe("ok");
    for (let i = 0; i < 10; i++) room.ok(SYSTEM, "agent_disconnect", { agent_id: `x${i}` });
    for (let i = 0; i < 10; i++) expect(code(join(room, `y${i}`))).toBe("ok");
    expect(code(join(room, "x0"))).toBe("too_large");
    const online = Object.values(room.state.agents).filter((a) => a.status !== "offline");
    expect(online.length).toBe(LIMITS.agents);
  });
});

describe("room state stays bounded", () => {
  it("forgets the oldest idle offline agent past the record cap", () => {
    const room = new Room({}, { connect: false });
    join(room, "keep");
    room.tasks([task("t0")]);
    by(room, "keep", "claim_task", { id: "t0" });
    room.ok(SYSTEM, "agent_disconnect", { agent_id: "keep" }); // offline but holding t0
    for (let i = 0; i < LIMITS.agentRecords + 20; i++) {
      room.advance(SEC);
      expect(code(join(room, `z${i}`))).toBe("ok");
      room.ok(SYSTEM, "agent_disconnect", { agent_id: `z${i}` });
    }
    expect(Object.keys(room.state.agents).length).toBe(LIMITS.agentRecords);
    expect(room.state.agents.keep).toBeDefined(); // busy agents are never forgotten
    expect(room.state.agents.z0).toBeUndefined();
    expect(room.log.some((e) => e.type === "agent_forgotten")).toBe(true);
    expect(replay(room.log)).toStrictEqual(room.state);
  });

  it("drops a forgotten agent from contract subscribers", () => {
    const room = new Room({}, { connect: false });
    join(room, "sub");
    by(room, "sub", "contract_subscribe", { name: "api" });
    room.ok(SYSTEM, "agent_disconnect", { agent_id: "sub" });
    for (let i = 0; i < LIMITS.agentRecords; i++) {
      room.advance(SEC);
      join(room, `z${i}`);
      room.ok(SYSTEM, "agent_disconnect", { agent_id: `z${i}` });
    }
    expect(room.state.agents.sub).toBeUndefined();
    expect(room.state.contracts.api?.subscribers).toEqual([]);
  });

  it("refuses a new agent when every record is busy", () => {
    const room = new Room({}, { connect: false });
    room.tasks(Array.from({ length: LIMITS.agentRecords }, (_, i) => task(`t${i}`)));
    for (let i = 0; i < LIMITS.agentRecords; i++) {
      join(room, `b${i}`);
      by(room, `b${i}`, "claim_task", { id: `t${i}` });
      room.ok(SYSTEM, "agent_disconnect", { agent_id: `b${i}` });
    }
    expect(code(join(room, "late"))).toBe("too_large");
  });

  it("caps contracts, placeholders included", () => {
    const room = new Room();
    for (let i = 0; i < LIMITS.contracts; i++) {
      expect(code(room.as("a1", "contract_subscribe", { name: `c${i}` }))).toBe("ok");
    }
    expect(code(room.as("a1", "contract_subscribe", { name: "one-more" }))).toBe("too_large");
    const publish = { name: "one-more", summary: "s", pointer: "src/a.ts#A" };
    expect(code(room.as("a1", "contract_publish", publish))).toBe("too_large");
    // An existing contract still accepts subscribers and publishes.
    expect(code(room.as("a2", "contract_subscribe", { name: "c0" }))).toBe("ok");
    expect(code(room.as("a2", "contract_publish", { ...publish, name: "c0" }))).toBe("ok");
  });
});

describe("one agent can't take the whole lease budget", () => {
  it("caps leases per agent and leaves room for the others", () => {
    const room = new Room();
    for (let i = 0; i < LIMITS.leasesPerAgent; i++) {
      room.okAs("a1", "lease_acquire", { patterns: [`f/${i}.ts`], mode: "exclusive" });
    }
    expect(code(room.as("a1", "lease_acquire", { patterns: ["g.ts"], mode: "exclusive" }))).toBe(
      "too_large",
    );
    expect(code(room.as("a2", "lease_acquire", { patterns: ["g.ts"], mode: "exclusive" }))).toBe(
      "ok",
    );
  });

  // As many leases as fit, and as many patterns (A21).
  it("answers conflicts quickly with the room full of leases", () => {
    const room = new Room();
    const agents = ["a1", "a2", "a3", "a4"];
    for (const [n, a] of agents.entries()) {
      for (let i = 0; i < LIMITS.leasesPerAgent - 1; i++) {
        const patterns = Array.from({ length: 5 }, (_, j) => `p${n}/d${i}/f${j}.ts`);
        room.okAs(a, "lease_acquire", { patterns, mode: "exclusive", minutes: 600 });
      }
    }
    room.tasks(
      Array.from({ length: 60 }, (_, i) =>
        task(`t${i}`, { touches: [`p${i % 4}/d${i}/f${i % 5}.ts`, `free/${i}.ts`] }),
      ),
    );
    const start = performance.now();
    const r = room.as("a1", "claim_task", {});
    const ms = performance.now() - start;
    expect(code(r)).toBe("ok"); // a1's own leases don't block it
    expect(ms).toBeLessThan(500); // was ~5 s before the lease index
  });
});

describe("the grace period in force at disconnect governs (invariant 8)", () => {
  it("lowering the grace after a disconnect doesn't shorten it", () => {
    const room = new Room({ abandon_grace_min: 30 });
    room.tasks([task("t0")]);
    room.okAs("a2", "claim_task", { id: "t0" });
    room.disconnect("a2");
    room.advance(2 * MIN);
    room.ok(memberActor("m1"), "settings_update", { settings: { abandon_grace_min: 1 } });
    room.tick();
    expect(room.state.tasks.t0?.claimant).toBe("a2");
    expect(nextDeadline(room.state)).toBe(T0 + 30 * MIN);
    room.advance(28 * MIN);
    room.tick();
    expect(room.state.tasks.t0?.status).toBe("ready");
  });

  it("raising it extends the grace of agents already offline", () => {
    const room = new Room({ abandon_grace_min: 5 });
    room.tasks([task("t0")]);
    room.okAs("a2", "claim_task", { id: "t0" });
    room.disconnect("a2");
    room.ok(memberActor("m1"), "settings_update", { settings: { abandon_grace_min: 20 } });
    room.advance(10 * MIN);
    room.tick();
    expect(room.state.tasks.t0?.claimant).toBe("a2");
    room.advance(10 * MIN);
    room.tick();
    expect(room.state.tasks.t0?.status).toBe("ready");
  });
});

describe("checkEdit refuses a path that reads as a prefix", () => {
  it.each(["src/**", "**"])("%s is invalid, not free", (p) => {
    const room = new Room({ edit_policy: "strict" });
    room.okAs("a1", "lease_acquire", { patterns: ["src/**"], mode: "exclusive" });
    expect(checkEdit(room.state, "a2", p, room.now).kind).toBe("invalid");
  });
});

describe("results and events never share objects", () => {
  it("editing one message's refs doesn't touch the next", () => {
    const room = new Room();
    const send = { to: "all", type: "heads_up", text: "hi" };
    const r1 = room.okAs("a1", "send", send);
    const e1 = r1.events[0] as Extract<RoomEvent, { type: "message_sent" }>;
    e1.payload.message.refs.tasks.push("t9");
    const r2 = room.okAs("a1", "send", { ...send, text: "hi again" });
    const e2 = r2.events[0] as Extract<RoomEvent, { type: "message_sent" }>;
    expect(e2.payload.message.refs.tasks).toEqual([]);
  });
});

describe("the reducer refuses an unknown event", () => {
  it("throws rather than silently advancing seq", () => {
    const bogus = { type: "task_clamied", seq: 1, at: T0, payload: {} } as unknown as RoomEvent;
    expect(() => reduceEvent(emptyState(), bogus)).toThrow(/unknown event type/);
  });
});

describe("pattern errors explain themselves (A14)", () => {
  const hint = "braces aren't supported; list each path as its own pattern";
  it("lease_acquire names the pattern and the reason", () => {
    const room = new Room();
    const r = room.as("a1", "lease_acquire", {
      patterns: ["src/a.ts", "src/{a,b}.ts"],
      mode: "exclusive",
    });
    expect(r.outcome).toEqual({
      ok: false,
      error: {
        code: "bad_request",
        message: `invalid lease_acquire payload at patterns.1: ${hint}`,
      },
    });
  });

  it("task_import names the touch and the reason", () => {
    const room = new Room();
    const r = room.run(memberActor("m1"), "task_import", {
      tasks: [task("t0", { touches: ["src/{a,b}.ts"] })],
    });
    expect(r.outcome.ok ? "" : r.outcome.error.message).toBe(
      `invalid task_import payload at tasks.0.touches.0: ${hint}`,
    );
  });

  it("route files can be leased and checked literally", () => {
    const room = new Room();
    room.okAs("a1", "lease_acquire", { patterns: ["app/[id]/**"], mode: "exclusive" });
    expect(checkEdit(room.state, "a2", "app/[id]/page.tsx", room.now).kind).toBe("blocked");
    expect(checkEdit(room.state, "a2", "app/x/page.tsx", room.now).kind).toBe("free");
    expect(
      code(room.as("a2", "lease_acquire", { patterns: ["app/(g)/page.tsx"], mode: "exclusive" })),
    ).toBe("ok");
  });

  it("other issue messages are never passed through", () => {
    const room = new Room();
    const r = room.as("a1", "send", {
      to: "all",
      type: "heads_up",
      text: "x".repeat(LIMITS.text + 1),
    });
    expect(r.outcome.ok ? "" : r.outcome.error.message).toBe("invalid send payload at text");
  });
});
