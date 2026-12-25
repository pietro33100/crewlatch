// SPDX-License-Identifier: Apache-2.0
// `crewlatch relay dev` from the built plugin, for a whole contract test run.
// (The integration tests use relay.ts, the relay as Cloudflare runs it.)
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import { freePort } from "../../../relay-cloudflare/scripts/wrangler.ts";
import { buildPlugin } from "../../scripts/build.ts";

/** vitest globalSetup: builds the plugin and starts its relay. */
export default async (project: TestProject): Promise<() => Promise<void>> => {
  const data = mkdtempSync(join(tmpdir(), "crewlatch-relay-"));
  const [port] = await Promise.all([freePort(), buildPlugin()]);
  const cli = join(import.meta.dirname, "..", "..", "dist", "cli.js");
  const child = spawn(
    process.execPath,
    [cli, "relay", "dev", "--port", String(port), "--data", data],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const ended = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const relay = await new Promise<string>((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (d) => {
      out += String(d);
      const m = /relay: (ws:\S+)/.exec(out);
      if (m !== null) resolve(m[1] as string);
    });
    child.once("close", () => reject(new Error("crewlatch relay dev ended")));
  });
  project.provide("relay", relay);
  project.provide("secret", readFileSync(join(data, "create-secret"), "utf8").trim());
  return async () => {
    child.kill("SIGTERM");
    await ended;
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
};
