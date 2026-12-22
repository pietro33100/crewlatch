// SPDX-License-Identifier: Apache-2.0
// Edits that get past the gate unchecked (A17): who hears about them. In a file
// of its own because these wait out real time limits, and files run side by side.
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { editIn, toolId } from "./support/gate.js";
import { contextOf, type Proc, World } from "./support/world.js";

let w: World;
afterEach(() => w.stop());

const edit = (p: Proc, path: string, o?: Parameters<typeof editIn>[3]) => editIn(w, p, path, o);

describe("who hears about an unchecked file", () => {
  it("is each one that edits it, and nobody twice", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    w.hub.last().stalled = true;
    const by = async (agent: string) => {
      const i = { path: join(w.root, "src/a.ts"), id: toolId(), cwd: w.root, agent };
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
