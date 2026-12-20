// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      "packages/core",
      "packages/relay-cloudflare/vitest.node.config.ts",
      "packages/relay-cloudflare/vitest.workerd.config.ts",
    ],
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.ts"],
      reporter: ["text-summary", "text"],
      thresholds: {
        "packages/core/src/**/*.ts": { lines: 90 },
        // The engine runs on Node in the relay-node project. v8 can't see into
        // workerd, so the Durable Object adapter and the Worker aren't measured.
        "packages/relay-cloudflare/src/engine/**/*.ts": { lines: 90 },
      },
    },
  },
});
