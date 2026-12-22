// SPDX-License-Identifier: Apache-2.0
// Entry point of dist/cli.js, which the plugin's bin/crewlatch runs.
import { run } from "./cli.js";
import { nodeIo } from "./io.js";

process.exitCode = await run(process.argv.slice(2), nodeIo());
