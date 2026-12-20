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
      },
    },
  },
});
