// SPDX-License-Identifier: Apache-2.0
// How the probe judges what it saw. The probe itself runs in the contract tests.
import { expect, it } from "vitest";
import { judgePids } from "../src/probe/probe.js";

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
