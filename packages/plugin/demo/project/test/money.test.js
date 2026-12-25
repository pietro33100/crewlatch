// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { formatMoney } from "../src/index.js";

test("prints amounts", () => {
  assert.equal(formatMoney(1234), "12.34");
  assert.equal(formatMoney(5), "0.05");
  assert.equal(formatMoney(0), "0.00");
  assert.equal(formatMoney(-250), "-2.50");
  assert.equal(formatMoney(-5), "-0.05");
});
