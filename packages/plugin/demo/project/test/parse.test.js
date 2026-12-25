// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseLine } from "../src/index.js";

test("reads a line", () => {
  assert.deepEqual(parseLine("2x tea 3.50"), { qty: 2, name: "tea", cents: 350 });
  assert.deepEqual(parseLine("10x dark chocolate 0.05"), {
    qty: 10,
    name: "dark chocolate",
    cents: 5,
  });
  // 1.15 * 100 isn't 115 in floating point.
  assert.equal(parseLine("1x cake 1.15").cents, 115);
});

test("refuses what isn't one, and says which", () => {
  for (const line of ["", "tea 3.50", "2x tea", "two tea 3.50"]) {
    assert.throws(() => parseLine(line), Error);
  }
  assert.throws(() => parseLine("tea for two"), /tea for two/);
});
