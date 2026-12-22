// SPDX-License-Identifier: Apache-2.0
// Copies of the built plugin that behave as if Claude Code had changed under
// us. A check that still passes with one of these isn't checking anything.
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export type Break =
  /** As if hooks could only call listed tools: calls to `_hook` fail. */
  | "u1"
  /** As if mcp_tool hooks no longer ran on an in-session /resume. */
  | "u2"
  /** As if something stood between Claude Code and the server it starts. */
  | "u3"
  /** As if a hook that ends with exit code 2 no longer woke a session. */
  | "u4"
  /** As if a woken turn's prompt no longer said what woke it. */
  | "u4-prompt"
  /** As if hooks were no longer given CLAUDE_PID. */
  | "no-pid"
  /** As if the server crashed on start. */
  | "dead"
  /** Nothing is broken, but wakes may follow each other at once. */
  | "impatient"
  /** Nothing is broken, but the machine is slow: our launch hook takes 4 s. */
  | "slow";

const made: string[] = [];

export const brokenPlugin = (how: Break): string => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "crewlatch-broken-")));
  made.push(root);
  for (const part of [
    ".claude-plugin",
    ".mcp.json",
    "hooks",
    "skills",
    "commands",
    "bin",
    "dist",
  ]) {
    cpSync(join(PLUGIN, part), join(root, part), { recursive: true });
  }
  cpSync(join(PLUGIN, "package.json"), join(root, "package.json"));
  const edit = (file: string, from: string | RegExp, to: string): void => {
    const path = join(root, file);
    const old = readFileSync(path, "utf8");
    const text = old.replace(from, to);
    if (text === old) throw new Error(`nothing to break in ${file}`);
    writeFileSync(path, text);
  };
  if (how === "u1") edit("hooks/hooks.json", /"_hook"/g, '"_hook_that_is_not_there"');
  if (how === "u2") edit("hooks/hooks.json", "clear|compact|resume", "clear|compact");
  if (how === "impatient") edit("dist/local.js", /APART_MS = 3e4/, "APART_MS = 0");
  if (how === "u4") edit("dist/waiter.js", "process.exitCode = 2", "process.exitCode = 0");
  if (how === "u4-prompt") edit("hooks/hooks.json", /\$\{prompt\}/, "");
  if (how === "u3") {
    writeFileSync(
      join(root, "dist", "between.js"),
      `import { spawn } from "node:child_process";
const c = spawn(process.execPath, [new URL("./local.js", import.meta.url).pathname.replace(/^\\/([A-Za-z]:)/, "$1")], { stdio: "inherit" });
c.on("exit", (code) => process.exit(code ?? 1));`,
    );
    edit(".mcp.json", "dist/local.js", "dist/between.js");
  }
  const first = (line: string): void => edit("dist/session-start.js", /^/, `${line}\n`);
  if (how === "no-pid") first("delete process.env.CLAUDE_PID;");
  if (how === "slow") first("await new Promise((r) => setTimeout(r, 4_000));");
  if (how === "dead") writeFileSync(join(root, "dist", "local.js"), "process.exit(1);\n");
  return root;
};

export const removeBrokenPlugins = (): void => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
};
