// SPDX-License-Identifier: Apache-2.0
// Stop command hook (async, asyncRewake), bundled as dist/waiter.js. Exit code
// 2 wakes Claude with what is on stderr, which is only ever one of our own
// fixed lines (A4, A11). It stays until there is one to give, a new turn begins
// or Claude Code ends it. Any error means silence.
import { hookEnv, readStdin } from "../../local/src/command-hook.js";
import { checkFront } from "../../local/src/shim.js";

try {
  const line = await checkFront(await readStdin(), hookEnv(process.env), undefined, true);
  if (line !== null) {
    process.stderr.write(`${line}\n`);
    process.exitCode = 2;
  }
} catch {
  process.exitCode = 0;
}
