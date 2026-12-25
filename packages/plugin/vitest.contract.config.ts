// SPDX-License-Identifier: Apache-2.0
// `pnpm test:contract`: the real Claude Code, with the built plugin, against a
// local stub of the Messages API. No tokens and no login. If `claude` isn't
// installed these tests fail; they never skip.
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { Recorder } from "./test/support/record.ts";

const PLUGIN = fileURLToPath(new URL(".", import.meta.url));

// Each test runs whole Claude Codes. With a dozen at once on a 4-core CI runner, one was
// starved past the 1 s that its edit hook has, and the edit went through (Windows).
const half = Math.ceil(availableParallelism() / 2);

export default defineConfig({
  root: PLUGIN,
  resolve: {
    alias: { "@crewlatch/core": fileURLToPath(new URL("../core/src/index.ts", import.meta.url)) },
  },
  test: {
    name: "contract",
    include: ["test/contract/**/*.test.ts"],
    globalSetup: ["test/support/relay-dev.ts"],
    testTimeout: 90_000,
    hookTimeout: 90_000,
    maxWorkers: Math.min(4, half),
    maxConcurrency: Math.min(5, half),
    reporters: ["default", new Recorder(PLUGIN)],
  },
});
