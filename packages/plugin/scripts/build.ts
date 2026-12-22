// SPDX-License-Identifier: Apache-2.0
// Bundles everything the plugin runs into dist/: no install step, no npx and
// no network when a session starts (ADR 0008).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), "..");
const packages = join(PLUGIN, "..");

export const buildPlugin = async (outdir = join(PLUGIN, "dist")): Promise<void> => {
  const manifest = readFileSync(join(PLUGIN, ".claude-plugin", "plugin.json"), "utf8");
  const { version } = JSON.parse(manifest) as { version: string };
  const common = {
    bundle: true,
    format: "esm",
    platform: "node",
    outdir,
    alias: { "@crewlatch/core": join(packages, "core", "src", "index.ts") },
    define: { __CREWLATCH_VERSION__: JSON.stringify(version) },
    legalComments: "eof",
    logLevel: "warning",
  } as const;
  await Promise.all([
    build({
      ...common,
      target: "node24",
      entryPoints: {
        local: join(packages, "local", "src", "main.ts"),
        cli: join(packages, "cli", "src", "main.ts"),
        waiter: join(PLUGIN, "src", "waiter.ts"),
      },
    }),
    // Old syntax on purpose: this one has to run on an old Node to say it's too old.
    build({
      ...common,
      target: "node18",
      entryPoints: { "session-start": join(PLUGIN, "src", "session-start.ts") },
    }),
  ]);
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildPlugin();
}
