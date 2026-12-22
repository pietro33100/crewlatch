// SPDX-License-Identifier: Apache-2.0
// The dev relay (wrangler dev on workerd) for a whole test run, and rooms on it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import { devSecret, freePort, startDev } from "../../../relay-cloudflare/scripts/wrangler.ts";
import { buildPlugin } from "../../scripts/build.ts";

declare module "vitest" {
  export interface ProvidedContext {
    relay: string;
    secret: string;
  }
}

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
