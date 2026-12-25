// SPDX-License-Identifier: Apache-2.0

import { findClaude } from "../../../cli/src/claude.js";
import type { ProbeOptions } from "../../../cli/src/probe/probe.js";
import { claudeVersion } from "../../../cli/src/probe/sandbox.js";
import { PLUGIN } from "./plugins.js";

const found = findClaude(process.env, process.platform);
if (found === null) {
  throw new Error(
    "The contract tests need the real `claude` on PATH (or CREWLATCH_CLAUDE). They don't skip.",
  );
}
export const CLAUDE = found;
export const VERSION = claudeVersion(found) ?? "unknown";

export const options = (over: Partial<ProbeOptions> = {}): ProbeOptions => ({
  claude: CLAUDE,
  plugin: PLUGIN,
  env: process.env,
  platform: process.platform,
  debug: (text) => console.error(text),
  ...over,
});
/** Windows has no pseudo-terminal that python3 can open. */
export const INTERACTIVE = process.platform !== "win32";
