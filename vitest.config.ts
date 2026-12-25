// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      "packages/core",
      "packages/local",
      "packages/cli",
      "packages/plugin",
      "packages/relay-node",
      "packages/relay-cloudflare/vitest.node.config.ts",
      "packages/relay-cloudflare/vitest.workerd.config.ts",
    ],
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.ts"],
      reporter: ["text-summary", "text"],
      thresholds: {
        "packages/core/src/**/*.ts": { lines: 90 },
        "packages/local/src/**/*.ts": { lines: 90 },
        "packages/relay-node/src/**/*.ts": { lines: 90 },
        // The engine is measured on Node (relay-engine) and on workerd; the
        // Durable Object adapter and the Worker, which import cloudflare:workers,
        // only on workerd (plugin 1.13 reports v8 coverage from there).
        "packages/relay-cloudflare/src/engine/**/*.ts": { lines: 90 },
        "packages/relay-cloudflare/src/*.ts": { lines: 90 },
      },
    },
  },
});
