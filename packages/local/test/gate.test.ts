// SPDX-License-Identifier: Apache-2.0
// Edits that get past the gate unchecked (A17): Claude hears which file it was,
// the file is checked again, and it is counted. Once each.
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GATE_MS, LEASE_MS, SLOW_LEASE_MS } from "../src/gate.js";
import { BUDGET } from "../src/render.js";
import { contextOf, type Proc, reasonOf, World } from "./support/world.js";

let w: World;
afterEach(() => w.stop());

const gone = AbortSignal.abort();
let ids = 0;
/** One edit as Claude Code makes it: our hook before, and our hook after if it ran. */
const edit = async (
  p: Proc,
  path: string,
  o: { before?: AbortSignal; after?: AbortSignal } = {},
) => {
  const i = { path: join(w.root, path), id: `toolu_${++ids}`, session: p.session, cwd: w.root };
  const t = performance.now();
  const before = await p.hooks.handle({ event: "pre_edit", ...i }, o.before);
  const ms = performance.now() - t;
  const ran = reasonOf(before) === null || o.before === gone;
  const after = ran ? await p.hooks.handle({ event: "post_edit", ...i }, o.after) : {};
  return { reason: reasonOf(before), told: contextOf(after), ms };
};
const slowly = (ms: number) => w.hub.enqueue(() => new Promise((r) => setTimeout(r, ms)));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("an edit that was checked", () => {
  it("is followed by silence, whether it was allowed or refused", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    const b = await w.online("s-b");
    expect(await edit(a, "src/a.ts")).toMatchObject({ reason: null, told: null });
    expect(await edit(a, "src/a.ts")).toMatchObject({ reason: null, told: null });
    await w.hub.settle();
    expect((await edit(b, "src/a.ts")).reason).toContain("is leased by");
    const outside = { event: "post_edit", path: join(w.dir, "x.txt"), id: "toolu_x" };
    expect(await b.hook("post_edit", outside)).toEqual({});
    expect([a.agent.unchecked, b.agent.unchecked]).toEqual([0, 0]);
  });
});

describe("when the relay is slow", () => {
  it("waits longer than before, then less while it stays slow, and names the file once", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    w.hub.last().stalled = true;
    const first = await edit(a, "src/a.ts");
    expect(first.ms).toBeGreaterThan(LEASE_MS - 50);
    expect(first.ms).toBeLessThan(GATE_MS);
    expect(first.told).toMatch(
      /^\[crewlatch\] src\/a\.ts was edited before its lease could be checked \(the relay was too slow\)\. Re-check it: .*acquire/,
    );
    const again = await edit(a, "src/a.ts");
    expect(again.told).toBeNull();
    expect(again.ms).toBeLessThan(LEASE_MS - 200);
    expect(again.ms).toBeGreaterThan(SLOW_LEASE_MS - 50);
    expect((await edit(a, "src/b.ts")).told).toContain("src/b.ts was edited before");
    expect(a.agent.unchecked).toBe(3);
  });

  it("says so if the check passed after all, just too late", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    slowly(LEASE_MS + 400);
    expect((await edit(a, "src/a.ts")).told).toBe(
      "[crewlatch] src/a.ts was edited before its lease could be checked. It has been checked now, and nobody else holds it.",
    );
    expect(await edit(a, "src/a.ts")).toMatchObject({ told: null });
    expect(a.agent.unchecked).toBe(1);
  });

  it("names who holds the file if the late check finds someone", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    const b = await w.online("s-b");
    slowly(LEASE_MS + 400);
    void a.agent.cmd("lease_acquire", { patterns: ["src/a.ts"], mode: "exclusive" });
    const { reason, told } = await edit(b, "src/a.ts");
    expect(reason).toBeNull();
    expect(told).toContain("src/a.ts was edited before its lease could be checked, and ");
    expect(told).toContain(`${w.agentRecord(a).name} (Ada) holds it until `);
    expect(told).toContain("Stop editing it");
    expect(b.agent.unchecked).toBe(1);
    expect((await edit(b, "src/a.ts")).reason).toContain("is leased by");
  });
});

describe("the hook after an edit", () => {
  it("answers within its own 2 s, even if the check before it is still going on", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    w.hub.last().stalled = true;
    const both = async (path: string) => {
      const i = { path: join(w.root, path), id: `toolu_${++ids}`, session: "s-a", cwd: w.root };
      const before = a.hooks.handle({ event: "pre_edit", ...i }, gone);
      const t = performance.now();
      const told = contextOf(await a.hooks.handle({ event: "post_edit", ...i }));
      const ms = performance.now() - t;
      await before;
      return { told, ms };
    };
    const { told, ms } = await both("src/a.ts"); // as after a hang: both arrive at once
    expect(told).toContain("src/a.ts was edited before its lease could be checked");
    expect(ms).toBeLessThan(1_800);
    expect(a.agent.unchecked).toBe(1);
  });

  it("doesn't wait for the room to connect", async () => {
    w = await World.create();
    w.stick();
    const a = w.start("s-a");
    const i = { path: join(w.root, "src/a.ts"), id: "toolu_c", session: "s-a", cwd: w.root };
    const before = a.hooks.handle({ event: "pre_edit", ...i }, gone);
    const t = performance.now();
    const told = contextOf(await a.hooks.handle({ event: "post_edit", ...i }));
    expect(performance.now() - t).toBeLessThan(1_800);
    expect(told).toContain("src/a.ts was edited before its lease could be checked");
    a.agent.close();
    await before;
  });
});

describe("at launch", () => {
  it("waits for the room once, then goes on and says which file it was", async () => {
    w = await World.create();
    w.stick();
    const a = w.start("s-a");
    const first = await edit(a, "src/a.ts");
    expect(first.ms).toBeGreaterThan(2_900);
    expect(first.ms).toBeLessThan(GATE_MS);
    expect(first.told).toContain("src/a.ts was edited before its lease could be checked");
    expect(first.told).toContain("(the room wasn't connected yet). Re-check it");
    const second = await edit(a, "src/b.ts");
    expect(second.ms).toBeLessThan(200);
    expect(second.told).toContain("src/b.ts");
    expect(a.agent.unchecked).toBe(2);
    a.agent.close();
  }, 20_000);

  it("notices an edit that our hook was never asked about", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    const b = await w.online("s-b");
    await edit(a, "src/held.ts");
    await w.hub.settle();
    const post = (path: string, id: string) =>
      b.hook("post_edit", { path: join(w.root, path), id }).then(contextOf);
    expect(await post("src/mine.ts", "toolu_m1")).toContain("nobody else holds it");
    expect(await post("src/held.ts", "toolu_m2")).toContain(`${w.agentRecord(a).name} (Ada) holds`);
    expect(await post("src/other.ts", "")).toBeNull(); // no id: nothing to compare
    expect(b.agent.unchecked).toBe(2);
    w.hub.down = true;
    w.hub.last().cut();
    expect(await post("src/new.ts", "toolu_m3")).toContain("(Crewlatch was still starting)");
  });
});

describe("when Claude Code stopped waiting for us", () => {
  it("speaks up about a refusal that never arrived", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    const b = await w.online("s-b");
    await edit(a, "src/a.ts");
    await w.hub.settle();
    const { told } = await edit(b, "src/a.ts", { before: gone });
    expect(told).toContain(`${w.agentRecord(a).name} (Ada) holds it until `);
    expect(b.agent.unchecked).toBe(1);
    expect((await edit(b, "src/b.ts", { before: gone })).told).toContain("nobody else holds it");
    expect(b.agent.unchecked).toBe(2);
  });

  it("repeats itself at the next prompt if the line was dropped too", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    await edit(a, "src/a.ts", { before: gone, after: gone });
    expect(contextOf(await a.hook("prompt", { text: "go on" }))).toContain(
      "src/a.ts was edited before its lease",
    );
  });

  it("answers a repeated call the same way, and counts the edit once", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    w.hub.last().stalled = true;
    const i = { path: join(w.root, "src/a.ts"), id: "toolu_r", session: "s-a", cwd: w.root };
    const twice = (event: string) =>
      Promise.all([a.hooks.handle({ event, ...i }), a.hooks.handle({ event, ...i })]);
    expect(await twice("pre_edit")).toEqual([{}, {}]);
    const [one, two] = await twice("post_edit");
    expect(contextOf(one)).toContain("src/a.ts");
    expect(two).toEqual(one);
    expect(a.agent.unchecked).toBe(1);
  });
});

describe("once the relay is back", () => {
  const outage = async (p: Proc, lines = [...w.hub.sockets]): Promise<void> => {
    w.hub.down = true;
    for (const s of lines) if (!s.done) s.cut();
    expect((await edit(p, "src/a.ts")).told).toContain("(the relay can't be reached)");
    expect((await edit(p, "src/b.ts")).told).toContain("src/b.ts");
  };
  const back = async (p: Proc): Promise<void> => {
    w.hub.down = false;
    for (let i = 0; i < 400 && !p.agent.online; i++) await pause(50);
    for (let i = 0; i < 4; i++) {
      await w.hub.settle();
      await pause(20);
    }
  };

  it("leases the files that were edited meanwhile, quietly", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    await outage(a);
    await back(a);
    const held = Object.values(w.state.leases).flatMap((l) => l.patterns);
    expect(held.sort()).toEqual(["src/a.ts", "src/b.ts"]);
    expect(await a.hook("prompt", { text: "go on" })).toEqual({});
  }, 20_000);

  it("tells Claude about the ones somebody else took", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    const lines = [...w.hub.sockets];
    const bo = await w.online("s-bo", { cwd: await w.clone("Bo") });
    await outage(a, lines); // Bo is still connected
    expect(reasonOf(await bo.edit("src/b.ts"))).toBeNull();
    await back(a);
    const told = contextOf(await a.hook("prompt", { text: "go on" }));
    expect(told).toContain("src/b.ts was edited before its lease could be checked, and ");
    expect(told).toContain("(Bo) holds it until ");
    expect(told).not.toContain("src/a.ts");
    expect(told?.length).toBeLessThanOrEqual(BUDGET.event);
  }, 20_000);
});

describe("open rooms", () => {
  it("don't call an edit checked while the relay is away", async () => {
    w = await World.create({ edit_policy: "open" });
    const a = await w.online("s-a");
    const lines = [...w.hub.sockets];
    const bo = await w.online("s-bo", { cwd: await w.clone("Bo") });
    expect(await edit(a, "src/x.ts")).toMatchObject({ reason: null, told: null });
    expect(a.agent.unchecked).toBe(0);
    w.hub.down = true;
    for (const s of lines) if (!s.done) s.cut();
    await bo.agent.cmd("lease_acquire", { patterns: ["src/x.ts"], mode: "exclusive" });
    expect((await edit(a, "src/x.ts")).told).toContain(
      "src/x.ts was edited before its lease could be checked (the relay can't be reached)",
    );
    expect(a.agent.unchecked).toBe(1);
    w.hub.down = false;
    for (let i = 0; i < 400 && !a.agent.online; i++) await pause(50);
    await w.hub.settle();
    expect(contextOf(await a.hook("prompt", { text: "go on" }))).toContain("(Bo) holds it until ");
  }, 20_000);
});

describe("who hears about an unchecked file", () => {
  it("is each one that edits it, and nobody twice", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    w.hub.last().stalled = true;
    const by = async (agent: string) => {
      const i = { path: join(w.root, "src/a.ts"), id: `toolu_${++ids}`, cwd: w.root, agent };
      await a.hooks.handle({ event: "pre_edit", session: "s-a", ...i });
      return contextOf(await a.hooks.handle({ event: "post_edit", session: "s-a", ...i }));
    };
    expect(await by("sub-1")).toContain("src/a.ts was edited before");
    expect(await by("sub-1")).toBeNull();
    expect(await by("")).toContain("src/a.ts was edited before");
    expect(await by("")).toBeNull();
  });

  it("starts over with another agent", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    w.hub.last().stalled = true;
    expect((await edit(a, "src/a.ts")).told).toContain("src/a.ts was edited before");
    a.session = "s-fork";
    await a.hook("session_start", { source: "fork" });
    w.hub.last().stalled = true;
    expect((await edit(a, "src/a.ts")).told).toContain("src/a.ts was edited before");
  });
});

describe("strict rooms", () => {
  it("says a lease is needed if the refusal never arrived", async () => {
    w = await World.create({ edit_policy: "strict" });
    const a = await w.online("s-a");
    expect((await edit(a, "src/a.ts", { before: gone })).told).toContain("this room requires it");
  });
});
