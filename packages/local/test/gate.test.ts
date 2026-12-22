// SPDX-License-Identifier: Apache-2.0
// Edits that get past the gate unchecked (A17): Claude hears which file it was,
// the file is checked again, and it is counted. Once each.
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GATE_MS, LEASE_MS, SLOW_LEASE_MS } from "../src/gate.js";
import { editIn, gone, toolId } from "./support/gate.js";
import { contextOf, type Proc, World } from "./support/world.js";

let w: World;
afterEach(() => w.stop());

const edit = (p: Proc, path: string, o?: Parameters<typeof editIn>[3]) => editIn(w, p, path, o);
const slowly = (ms: number) => w.hub.enqueue(() => new Promise((r) => setTimeout(r, ms)));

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
      const i = { path: join(w.root, path), id: toolId(), session: "s-a", cwd: w.root };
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
