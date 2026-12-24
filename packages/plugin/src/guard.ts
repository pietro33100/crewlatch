// SPDX-License-Identifier: Apache-2.0
// The git hooks' program, bundled as dist/guard.js. `crewlatch guard install`
// copies it into the repo's git directory, where a small script per hook runs
// it. If it ends in any way but the two below, the script decides (guard-files.ts).
import { preCommit, prePush } from "../../cli/src/guard/hook.js";
import { nodeIo } from "../../cli/src/io.js";
import { PING, PONG, VERDICT } from "../../local/src/guard-files.js";
import { nodeIsOldEnough } from "../../local/src/shim.js";

const BROKE = 4;
/** To the very end: half of what git says could leave out the ref that matters. */
const refs = async (): Promise<string> => {
  let text = "";
  for await (const d of process.stdin.setEncoding("utf8")) text += String(d);
  return text;
};
const main = async (hook: string | undefined): Promise<number> => {
  if (!nodeIsOldEnough(process.version)) return BROKE;
  if (process.env[PING] !== undefined) {
    process.stdout.write(`${PONG}\n`);
    return VERDICT.stop;
  }
  if (hook === "pre-commit") return preCommit(nodeIo());
  if (hook === "pre-push") return prePush(nodeIo(), await refs(), process.argv[4]);
  return BROKE;
};
try {
  process.exitCode = await main(process.argv[2]);
} catch {
  process.exitCode = BROKE;
}
