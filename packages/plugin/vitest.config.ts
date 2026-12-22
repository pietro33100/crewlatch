// SPDX-License-Identifier: Apache-2.0
// The built bundles as real processes, against the relay under wrangler dev.
// Claude Code isn't involved here; see vitest.contract.config.ts for that.
import { fileURLToPath } from "node:url";
import { defineProject } from "vitest/config";

export default defineProject({
  resolve: {
    alias: { "@crewlatch/core": fileURLToPath(new URL("../core/src/index.ts", import.meta.url)) },
  },
  test: {
    name: "plugin",
    include: ["test/integration/**/*.test.ts"],
    globalSetup: ["test/support/relay.ts"],
    testTimeout: 30_000,
    hookTimeout: 90_000,
  },
});
