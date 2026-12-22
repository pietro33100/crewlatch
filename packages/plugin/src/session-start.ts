// SPDX-License-Identifier: Apache-2.0
// SessionStart command hook, bundled as dist/session-start.js. The logic is in
// packages/local/src/shim.ts. It must never fail loudly, so any error means silence.
import { hookEnv, readStdin } from "../../local/src/command-hook.js";
import { sessionStart } from "../../local/src/shim.js";

try {
  const text = sessionStart(await readStdin(), hookEnv(process.env));
  if (text !== null) {
    const hookSpecificOutput = { hookEventName: "SessionStart", additionalContext: text };
    process.stdout.write(JSON.stringify({ hookSpecificOutput }));
  }
} catch {
  // Crewlatch being broken is not a reason to disturb the session.
}
