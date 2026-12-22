// SPDX-License-Identifier: Apache-2.0
// Edits that get past the gate unchecked (A17), when the room or Claude Code
// wasn't there at the time.
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GATE_MS } from "../src/gate.js";
import { BUDGET } from "../src/render.js";
import { editIn, gone } from "./support/gate.js";
import { contextOf, type Proc, reasonOf, World } from "./support/world.js";

let w: World;
afterEach(() => w.stop());

const edit = (p: Proc, path: string, o?: Parameters<typeof editIn>[3]) => editIn(w, p, path, o);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

describe("strict rooms", () => {
  it("says a lease is needed if the refusal never arrived", async () => {
    w = await World.create({ edit_policy: "strict" });
    const a = await w.online("s-a");
    expect((await edit(a, "src/a.ts", { before: gone })).told).toContain("this room requires it");
  });
});
