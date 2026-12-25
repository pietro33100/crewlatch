// SPDX-License-Identifier: Apache-2.0
// `pnpm --filter @crewlatch/relay-node bench`: latencies of the built relay as a
// process on this machine, with every commit going to the disk.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measure } from "../../relay-cloudflare/bench/measure.ts";
import { buildRelay } from "../scripts/build.ts";
import { startProcess } from "../scripts/process.ts";

const data = mkdtempSync(join(tmpdir(), "crewlatch-bench-"));
try {
  await buildRelay();
  await measure(`relay-node (Node ${process.version}), 127.0.0.1`, await startProcess(data));
} finally {
  rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
