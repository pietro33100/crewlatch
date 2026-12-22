// SPDX-License-Identifier: Apache-2.0
// U1: a hook can call `_hook`, a tool the server leaves out of its list.
// U3: the server's parent process is the one hooks know as CLAUDE_PID.
import { afterAll, describe, expect, it } from "vitest";
import { probeHooks } from "../../../cli/src/probe/probe.js";
import { options, VERSION } from "../support/claude.js";
import { brokenPlugin, removeBrokenPlugins } from "../support/plugins.js";
import "../support/record.js";

afterAll(removeBrokenPlugins);

describe.concurrent("U1 and U3", () => {
  it("hold on this Claude Code", async ({ task }) => {
    task.meta.proves = { version: VERSION, what: ["u1", "u3"] };
    const r = await probeHooks(options());
    expect(r.u1).toMatchObject({ result: "pass" });
    expect(r.u3).toMatchObject({ result: "pass" });
  });

  it("have a fallback for U1: with _hook listed, hooks still work", async () => {
    const r = await probeHooks(options({ listHook: true }));
    expect(r.u1).toMatchObject({ result: "pass" });
  });
});

describe.concurrent("the checks can fail", () => {
  it("U1 fails when hooks can't reach the hidden tool, and U3 doesn't", async () => {
    const r = await probeHooks(options({ plugin: brokenPlugin("u1") }));
    expect(r.u1).toEqual({
      result: "fail",
      detail: "the plugin loaded, but the hook never reached Crewlatch, so nothing was blocked",
    });
    expect(r.u3).toMatchObject({ result: "pass" });
  });

  it("U3 fails when Claude Code doesn't start the server itself, and U1 doesn't", async () => {
    const r = await probeHooks(options({ plugin: brokenPlugin("u3") }));
    expect(r.u3).toMatchObject({ result: "fail" });
    expect(r.u1).toMatchObject({ result: "pass" });
  });

  it("U3 fails when hooks aren't given CLAUDE_PID", async () => {
    const r = await probeHooks(options({ plugin: brokenPlugin("no-pid") }));
    expect(r.u3).toEqual({ result: "fail", detail: "hooks aren't given CLAUDE_PID any more" });
  });

  it("a slow machine isn't a broken Claude Code", async () => {
    // Found in CI on Windows: a late launch hook was reported as a missing CLAUDE_PID.
    const r = await probeHooks(options({ plugin: brokenPlugin("slow") }));
    expect(r.u3).toMatchObject({ result: "pass" });
    expect(r.u1).toMatchObject({ result: "pass" });
  });

  it("says when the server didn't start at all", async () => {
    const r = await probeHooks(options({ plugin: brokenPlugin("dead") }));
    expect(r.u1).toEqual({ result: "fail", detail: "the plugin's server didn't start" });
    expect(r.u3.result).toBe("not_checked");
  });
});
