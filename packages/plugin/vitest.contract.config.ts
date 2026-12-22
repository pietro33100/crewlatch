// SPDX-License-Identifier: Apache-2.0
// `pnpm test:contract`: the real Claude Code, with the built plugin, against a
// local stub of the Messages API. No tokens and no login. If `claude` isn't
// installed these tests fail; they never skip.
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { Recorder } from "./test/support/record.ts";

const PLUGIN = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root: PLUGIN,
  resolve: {
    alias: { "@crewlatch/core": fileURLToPath(new URL("../core/src/index.ts", import.meta.url)) },
  },
  test: {
    name: "contract",
    include: ["test/contract/**/*.test.ts"],
    globalSetup: ["test/support/relay.ts"],
    testTimeout: 90_000,
    hookTimeout: 90_000,
    maxWorkers: 4,
    reporters: ["default", new Recorder(PLUGIN)],
  },
});
