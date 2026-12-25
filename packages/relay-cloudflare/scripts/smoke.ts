// SPDX-License-Identifier: Apache-2.0
// `node scripts/smoke.ts`: the end-to-end check against wrangler dev on this machine.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { endToEnd } from "./end-to-end.ts";
import { devSecret, freePort, startDev } from "./wrangler.ts";

const state = mkdtempSync(join(tmpdir(), "crewlatch-smoke-"));
const port = await freePort();
try {
  const failed = await endToEnd(async () => {
    const relay = await startDev({ port, persistTo: state, quiet: true });
    return { url: relay.url, secret: devSecret(), stop: relay.stop };
  });
  if (failed > 0) process.exitCode = 1;
} finally {
  rmSync(state, { recursive: true, force: true });
}
