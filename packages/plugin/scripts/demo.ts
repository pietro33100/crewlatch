// SPDX-License-Identifier: Apache-2.0
// `pnpm demo`, `pnpm demo --auto` and `pnpm demo --clean`: see docs/demo.md.
// Builds the plugin and the demo, then runs it.
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { buildPlugin } from "./build.ts";

const PLUGIN = fileURLToPath(new URL("..", import.meta.url));
const clean = process.argv.includes("--clean");
const outfile = join(PLUGIN, "dist", clean ? "demo-clean.js" : "demo.js");
if (!clean) await buildPlugin();
await build({
  entryPoints: [join(PLUGIN, "demo", clean ? "clean-main.ts" : "main.ts")],
  outfile,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
  alias: { "@crewlatch/core": join(PLUGIN, "..", "core", "src", "index.ts") },
  logLevel: "warning",
});
await import(pathToFileURL(outfile).href);
