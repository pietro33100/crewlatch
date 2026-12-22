// SPDX-License-Identifier: Apache-2.0
// `pnpm test:contract`: the real Claude Code, with the built plugin, against a
// local stub of the Messages API. No tokens and no login. If `claude` isn't
// installed these tests fail; they never skip.
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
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
  },
});
