// SPDX-License-Identifier: Apache-2.0
// `pnpm --filter @crewlatch/relay-cloudflare bench`: latencies of the relay under
// `wrangler dev --local` on this machine, with a throwaway state folder.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { devSecret, freePort, startDev } from "../scripts/wrangler.ts";
import { measure } from "./measure.ts";

const state = mkdtempSync(join(tmpdir(), "crewlatch-bench-"));
try {
  const relay = await startDev({ port: await freePort(), persistTo: state, quiet: true });
  await measure("wrangler dev --local (workerd), 127.0.0.1", {
    url: relay.url,
    secret: devSecret(),
    stop: relay.stop,
  });
} finally {
  rmSync(state, { recursive: true, force: true });
}
