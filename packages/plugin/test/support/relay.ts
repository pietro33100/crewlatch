// SPDX-License-Identifier: Apache-2.0
// The dev relay (wrangler dev on workerd) for a whole test run, and rooms on it.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import { devSecret, startDev } from "../../../relay-cloudflare/scripts/wrangler.ts";
import { buildPlugin } from "../../scripts/build.ts";

declare module "vitest" {
  export interface ProvidedContext {
    relay: string;
    secret: string;
  }
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => resolve(a !== null && typeof a === "object" ? a.port : 0));
    });
  });

/** vitest globalSetup: builds the plugin and starts one relay. */
export default async (project: TestProject): Promise<() => Promise<void>> => {
  const state = mkdtempSync(join(tmpdir(), "crewlatch-relay-"));
  const [, relay] = await Promise.all([
    buildPlugin(),
    freePort().then((port) => startDev({ port, persistTo: state, quiet: true })),
  ]);
  project.provide("relay", relay.url.replace(/^http/, "ws"));
  project.provide("secret", devSecret());
  return async () => {
    await relay.stop();
    rmSync(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
};
