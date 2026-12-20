// SPDX-License-Identifier: Apache-2.0
// `pnpm --filter @crewlatch/relay-cloudflare dev`: the relay on this machine
// at http://127.0.0.1:8787, state kept in .wrangler/state, the create secret
// in .dev.vars (made on first run). Stop it with Ctrl-C.
import { join } from "node:path";
import { devSecret, PKG, startDev } from "./wrangler.ts";

const port = Number(process.env.CREWLATCH_RELAY_PORT ?? 8787);
devSecret();
const relay = await startDev({ port, persistTo: join(PKG, ".wrangler", "state") });
process.stdout.write(
  `\ncrewlatch relay: ${relay.url}  (create secret: packages/relay-cloudflare/.dev.vars)\n\n`,
);
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, () => {
    void relay.stop().then(() => process.exit(0));
  });
}
await new Promise<void>((resolve) => relay.child.once("exit", () => resolve()));
process.exit(relay.child.exitCode ?? 0);
