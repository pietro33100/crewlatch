// SPDX-License-Identifier: Apache-2.0
// U4: a Stop hook that waits and then ends with exit code 2 starts a turn in an
// idle session, and that turn's prompt hook can tell what woke it.
import { afterAll, describe, expect, it } from "vitest";
import { probeWake } from "../../../cli/src/probe/probe.js";
import { INTERACTIVE, options, VERSION } from "../support/claude.js";
import { brokenPlugin, removeBrokenPlugins } from "../support/plugins.js";
import "../support/record.js";

afterAll(removeBrokenPlugins);

describe.runIf(INTERACTIVE).concurrent("U4", () => {
  it("holds: an idle session wakes, and Crewlatch knows why", async ({ task }) => {
    task.meta.proves = { version: VERSION, what: ["u4"] };
    const r = await probeWake(options());
    console.log(`woken: ${r.evidence?.ms} ms to the request`);
    expect(r).toMatchObject({
      result: "pass",
      evidence: { waited: true, started: true, recognised: true },
    });
    expect(r.evidence?.ms).toBeLessThan(2_000);
  });

  it("can fail: when the hook's end starts no turn", async () => {
    const r = await probeWake(options({ plugin: brokenPlugin("u4"), debug: () => {} }));
    expect(r).toMatchObject({ result: "fail", evidence: { waited: true, started: false } });
  });

  it("can fail: when the woken turn doesn't say what woke it", async () => {
    const r = await probeWake(options({ plugin: brokenPlugin("u4-prompt"), debug: () => {} }));
    expect(r).toMatchObject({ result: "fail", evidence: { started: true, recognised: false } });
  });
});

it.runIf(!INTERACTIVE)("U4 is reported as not checked where it can't be", async () => {
  expect(await probeWake(options())).toMatchObject({ result: "not_checked" });
});
