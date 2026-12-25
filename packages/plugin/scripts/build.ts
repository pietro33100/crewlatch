// SPDX-License-Identifier: Apache-2.0
// Bundles everything the plugin runs into dist/: no install step, no npx and
// no network when a session starts (ADR 0008).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { relayBuild } from "../../relay-node/scripts/build.ts";

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), "..");
const packages = join(PLUGIN, "..");

/**
 * Replaces a file in one step, and only if it changed: a session or a test run
 * may be starting from these files while they are being built.
 */
const replaceFile = (path: string, contents: Uint8Array): void => {
  try {
    if (readFileSync(path).equals(contents)) return;
  } catch {
    // Not there yet.
  }
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, contents);
  renameSync(tmp, path);
};

export const buildPlugin = async (outdir = join(PLUGIN, "dist")): Promise<void> => {
  const manifest = readFileSync(join(PLUGIN, ".claude-plugin", "plugin.json"), "utf8");
  const { version } = JSON.parse(manifest) as { version: string };
  const common = {
    bundle: true,
    format: "esm",
    platform: "node",
    outdir,
    alias: {
      "@crewlatch/core": join(packages, "core", "src", "index.ts"),
      // Its Node build is CommonJS and calls require(), which an ES module
      // doesn't have. This is the same code as ES modules.
      yaml: join(packages, "cli", "node_modules", "yaml", "browser", "index.js"),
    },
    define: { __CREWLATCH_VERSION__: JSON.stringify(version) },
    legalComments: "eof",
    logLevel: "warning",
    write: false,
  } as const;
  const built = await Promise.all([
    build({
      ...common,
      target: "node24",
      entryPoints: {
        local: join(packages, "local", "src", "main.ts"),
        cli: join(packages, "cli", "src", "main.ts"),
        waiter: join(PLUGIN, "src", "waiter.ts"),
      },
    }),
    // Old syntax on purpose: these have to run on an old Node to say it's too old.
    build({
      ...common,
      target: "node18",
      entryPoints: {
        "session-start": join(PLUGIN, "src", "session-start.ts"),
        guard: join(PLUGIN, "src", "guard.ts"),
      },
    }),
    // On its own, so that no other command has to load it.
    build({ ...relayBuild(outdir), write: false }),
  ]);
  mkdirSync(outdir, { recursive: true });
  for (const f of built.flatMap((b) => b.outputFiles)) replaceFile(f.path, f.contents);
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildPlugin();
}
