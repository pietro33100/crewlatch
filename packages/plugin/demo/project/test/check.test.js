// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const check = (...args) =>
  spawnSync(process.execPath, ["scripts/check.js", ...args], { cwd: root, encoding: "utf8" });

test("package.json has it, and still has the tests", () => {
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.deepEqual(scripts, { test: "node --test", check: "node scripts/check.js" });
});

test("passes src, and names a file that is broken", () => {
  assert.equal(check().status, 0);
  const dir = mkdtempSync(join(tmpdir(), "receipts-"));
  try {
    writeFileSync(join(dir, "package.json"), '{ "type": "module" }\n');
    writeFileSync(join(dir, "good.js"), "export const a = 1;\n");
    writeFileSync(join(dir, "broken.js"), "export const = 1;\n");
    const r = check(dir);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /broken\.js/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
