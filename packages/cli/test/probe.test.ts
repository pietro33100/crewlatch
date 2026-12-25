// SPDX-License-Identifier: Apache-2.0
// How the probe judges what it saw. The probe itself runs in the contract tests.
import { request } from "node:http";
import { expect, it } from "vitest";
import { judgePids } from "../src/probe/probe.js";
import { startStub } from "../src/probe/stub.js";

it("says U3 is broken only on evidence", () => {
  const judge = (hook: number[], server: number[], noPid = false): string =>
    judgePids({ hook, server, noPid }).result;
  expect(judge([7], [7])).toBe("pass");
  expect(judge([7], [8])).toBe("fail"); // another process started the server
  expect(judge([], [7], true)).toBe("fail"); // the hook ran, and had no pid
  // Something hasn't reported. That may only be a slow machine.
  expect(judge([], [7])).toBe("not_checked");
  expect(judge([7], [])).toBe("not_checked");
  expect(judge([], [], true)).toBe("not_checked");
  expect(judge([], [])).toBe("not_checked");
});

it("answers Claude Code on this machine, and no web page", async () => {
  const stub = await startStub(() => [{ text: "hello" }]);
  const ask = (headers: Record<string, string>, body = '{"tools":[{"name":"x"}]}') =>
    new Promise<number | undefined>((resolve, reject) => {
      const r = request(`${stub.url}/v1/messages`, { method: "POST", headers }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      r.once("error", reject);
      r.end(body);
    });
  try {
    expect(await ask({})).toBe(200);
    expect(await ask({ Origin: "https://example.com" })).toBe(403);
    expect(await ask({ Origin: stub.url })).toBe(403);
    expect(await ask({ Host: "rebound.example.com" })).toBe(403);
    expect(await ask({}, "not json")).toBe(400);
    expect(stub.requests).toHaveLength(1);
  } finally {
    await stub.close();
  }
});
