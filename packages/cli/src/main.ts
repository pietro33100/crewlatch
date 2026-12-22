// SPDX-License-Identifier: Apache-2.0
// Entry point of dist/cli.js, which the plugin's bin/crewlatch runs.
import { run } from "./cli.js";
import { nodeIo } from "./io.js";

// `crewlatch doctor | head`: whoever was reading has gone, which is no crash.
for (const s of [process.stdout, process.stderr]) s.on("error", () => process.exit(1));

process.exitCode = await run(process.argv.slice(2), nodeIo());
