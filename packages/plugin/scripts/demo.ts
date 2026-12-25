// SPDX-License-Identifier: Apache-2.0
// `pnpm demo`, and with --auto, --release or --clean: see docs/demo.md.
// Builds the plugin and the demo, then runs it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { buildPlugin } from "./build.ts";
import { packPlugin } from "./pack.ts";

const PLUGIN = fileURLToPath(new URL("..", import.meta.url));
const has = (flag: string): boolean => process.argv.includes(flag);
const which = has("--clean") ? "clean-main" : has("--release") ? "release" : "main";
const outfile = join(PLUGIN, "dist", `demo-${which}.js`);
if (which === "main") await buildPlugin();
if (which === "release") {
  // The package as it goes to npm, in a folder that ends with this process.
  const dir = mkdtempSync(join(tmpdir(), "crewlatch-package-"));
  process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  process.env.CREWLATCH_DEMO_PACKAGE = join(dir, "package");
  await packPlugin(process.env.CREWLATCH_DEMO_PACKAGE);
}
await build({
  entryPoints: [join(PLUGIN, "demo", `${which}.ts`)],
  outfile,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
  alias: { "@crewlatch/core": join(PLUGIN, "..", "core", "src", "index.ts") },
  // `yaml` is CommonJS, and asks for node:process by require().
  banner: {
    js: 'import { createRequire } from "node:module";const require = createRequire(import.meta.url);',
  },
  logLevel: "warning",
});
await import(pathToFileURL(outfile).href);
