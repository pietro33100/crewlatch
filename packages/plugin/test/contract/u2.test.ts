// SPDX-License-Identifier: Apache-2.0
// U2: `/resume <id>` typed inside a session runs our mcp_tool SessionStart
// hook. The control: at launch with --resume it does not, so nobody hears
// everything twice.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { probeResume } from "../../../cli/src/probe/probe.js";
import { Sandbox } from "../../../cli/src/probe/sandbox.js";
import { startStub } from "../../../cli/src/probe/stub.js";
import { CLAUDE, INTERACTIVE, options, VERSION } from "../support/claude.js";
import { brokenPlugin, PLUGIN, removeBrokenPlugins } from "../support/plugins.js";
import "../support/record.js";

afterAll(removeBrokenPlugins);

// The one platform limit, stated and not hidden: doctor says NOT CHECKED there.
describe.runIf(INTERACTIVE).concurrent("U2", () => {
  it("holds: the resumed session reaches the same server, and its context the next request", async ({
    task,
  }) => {
    task.meta.proves = { version: VERSION, what: ["u2"] };
    const r = await probeResume(options());
    expect(r).toMatchObject({
      result: "pass",
      evidence: { heard: true, resumed: true, sameServer: true, contextGiven: true },
    });
  });

  it("can fail: without that hook, the check says so", async () => {
    const r = await probeResume(options({ plugin: brokenPlugin("u2") }));
    expect(r).toMatchObject({ result: "fail", evidence: { heard: false, resumed: true } });
  });
});

it.runIf(!INTERACTIVE)("U2 is reported as not checked where it can't be", async () => {
  expect(await probeResume(options())).toMatchObject({ result: "not_checked" });
});

it("the control: at launch with --resume only the shim speaks, and only once", async () => {
  const stub = await startStub(() => [{ text: "ok" }]);
  const sb = new Sandbox(CLAUDE, PLUGIN, stub, process.env);
  try {
    const first = await sb.print(["--output-format", "json", "one"]);
    const { session_id } = JSON.parse(first.out) as { session_id: string };
    const mine = sb.data.repo(sb.key);
    mine.remember(session_id, "a_probe", Date.now());
    mine.writeContext("a_probe", { text: "[crewlatch] NONCE-LAUNCH", at: Date.now() });
    await sb.print(["--resume", session_id, "two"]);
    const last = JSON.stringify(stub.requests.at(-1)?.messages);
    expect(last.split("NONCE-LAUNCH").length - 1).toBe(1);
    const repos = join(sb.dataRoot, "repos");
    const metrics = readdirSync(repos)
      .map((k) => join(repos, k, "metrics.jsonl"))
      .filter((p) => existsSync(p))
      .map((p) => readFileSync(p, "utf8"))
      .join("");
    expect(metrics).toContain('"event":"prompt"');
    expect(metrics).not.toContain('"event":"session_start"');
  } finally {
    await stub.close();
    sb.remove();
  }
});
