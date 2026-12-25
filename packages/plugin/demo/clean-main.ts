// SPDX-License-Identifier: Apache-2.0
// Entry point of `pnpm demo --clean`.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { findClaude } from "../../cli/src/claude.js";
import { claudeVersion } from "../../cli/src/probe/sandbox.js";
import { clean, runClaude } from "./clean.js";

const own = process.env.CLAUDE_CONFIG_DIR;
const config = own ?? join(homedir(), ".claude");
const inside = join(config, ".claude.json");
const claude = findClaude(process.env, process.platform);
const ask = async (question: string): Promise<string> => {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
};
process.exitCode = await clean({
  config,
  projectsFile: own !== undefined || existsSync(inside) ? inside : join(homedir(), ".claude.json"),
  claude: claude === null ? () => false : runClaude(claude),
  claudeVersion: claude === null ? null : claudeVersion(claude),
  out: (l) => void process.stdout.write(`${l}\n`),
  ask: process.stdin.isTTY === true ? ask : null,
  yes: process.argv.includes("--yes"),
  dryRun: process.argv.includes("--dry-run"),
});
