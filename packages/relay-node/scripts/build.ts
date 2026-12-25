// SPDX-License-Identifier: Apache-2.0
// Bundles the relay into one file, dist/relay.js, with nothing to install next
// to it. The Docker image runs it; the plugin ships it for `crewlatch relay dev`.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type BuildOptions, build } from "esbuild";

export const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");

export const relayBuild = (outdir: string): BuildOptions => ({
  entryPoints: { relay: join(PKG, "src", "main.ts") },
  outdir,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
  alias: { "@crewlatch/core": join(PKG, "..", "core", "src", "index.ts") },
  // `ws` is CommonJS and calls require(), which an ES module doesn't have.
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
  // Its optional native helpers: never look for them outside this file.
  define: {
    "process.env.WS_NO_BUFFER_UTIL": '"1"',
    "process.env.WS_NO_UTF_8_VALIDATE": '"1"',
  },
  legalComments: "eof",
  logLevel: "warning",
});

export const buildRelay = async (outdir = join(PKG, "dist")): Promise<void> => {
  await build(relayBuild(outdir));
};

if (import.meta.main) await buildRelay();
