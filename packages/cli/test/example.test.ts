// SPDX-License-Identifier: Apache-2.0
// examples/tasks.yaml, and the small project that `pnpm demo --release` runs it
// on: a plan that Crewlatch itself has nothing against, for work that isn't done.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { parseTasks } from "../src/tasks/file.js";
import { Bench } from "./support/bench.js";

const at = (p: string): string => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const plan = readFileSync(at("examples/tasks.yaml"), "utf8");

let b: Bench;
beforeEach(async () => {
  b = new Bench();
  cpSync(at("packages/plugin/demo/project"), b.repo, { recursive: true });
  await b.create("--shared", "package.json");
  writeFileSync(join(b.repo, "tasks.yaml"), plan);
});
afterEach(() => b.remove());

it("is a plan that can be published and imported as it is", async () => {
  expect(await b.run(["tasks", "check"]), b.out).toBe(0);
  // The only advice left is what a person does next.
  expect(b.out).toMatch(/4 tasks/);
  expect(b.out).not.toMatch(/warning|problem/i);
  expect(await b.run(["tasks", "import", "--approve"]), b.out).toBe(0);
  const { tasks } = b.hub.relay.engine.state;
  const ready = Object.values(tasks).filter((t) => t.status === "ready");
  expect(ready.map((t) => t.id).sort()).toEqual(["check-script", "format-money", "parse-line"]);
});

it("has a check for each task that fails now, and passes once the task is done", () => {
  const passes = (command: string): boolean =>
    spawnSync(command, { cwd: b.repo, shell: true, stdio: "ignore" }).status === 0;
  const checks = parseTasks(plan).tasks.map((t) => t.spec.done_when);
  expect(checks.filter(passes)).toEqual([]);
  const write = (path: string, text: string): void => writeFileSync(join(b.repo, path), text);
  write(
    "src/parse.js",
    `export const parseLine = (line) => {
  const m = /^(\\d+)x (.+) (\\d+)\\.(\\d\\d)$/.exec(line);
  if (m === null) throw new Error(\`not a line of a receipt: "\${line}"\`);
  return { qty: Number(m[1]), name: m[2], cents: Number(m[3]) * 100 + Number(m[4]) };
};
`,
  );
  write(
    "src/money.js",
    `export const formatMoney = (cents) => {
  const n = Math.abs(cents);
  return \`\${cents < 0 ? "-" : ""}\${Math.floor(n / 100)}.\${String(n % 100).padStart(2, "0")}\`;
};
`,
  );
  write(
    "src/index.js",
    'export { parseLine } from "./parse.js";\nexport { formatMoney } from "./money.js";\n',
  );
  write(
    "src/receipt.js",
    `import { formatMoney } from "./money.js";
import { parseLine } from "./parse.js";
export const readReceipt = (text) => {
  const items = text.split("\\n").filter((l) => l.trim() !== "").map(parseLine);
  const cents = items.reduce((n, i) => n + i.qty * i.cents, 0);
  return { items, cents, total: formatMoney(cents) };
};
`,
  );
  mkdirSync(join(b.repo, "scripts"));
  write(
    "scripts/check.js",
    `import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
const dir = process.argv[2] ?? "src";
const bad = readdirSync(dir).filter((f) => f.endsWith(".js"))
  .filter((f) => spawnSync(process.execPath, ["--check", \`\${dir}/\${f}\`]).status !== 0);
for (const f of bad) console.log(f);
process.exit(bad.length > 0 ? 1 : 0);
`,
  );
  const pkg = JSON.parse(readFileSync(join(b.repo, "package.json"), "utf8"));
  pkg.scripts.check = "node scripts/check.js";
  write("package.json", JSON.stringify(pkg));
  expect(checks.filter((c) => !passes(c))).toEqual([]);
});
