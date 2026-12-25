// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { readReceipt } from "../src/receipt.js";

test("adds up a receipt", () => {
  const r = readReceipt("2x tea 3.50\n\n1x cake 4.00\n");
  assert.equal(r.cents, 1100);
  assert.equal(r.total, "11.00");
  assert.deepEqual(
    r.items.map((i) => i.name),
    ["tea", "cake"],
  );
});

test("an empty one costs nothing", () => {
  assert.deepEqual(readReceipt(""), { items: [], cents: 0, total: "0.00" });
});
