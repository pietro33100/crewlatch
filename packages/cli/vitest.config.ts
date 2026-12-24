// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from "node:url";
import { defineProject } from "vitest/config";

export default defineProject({
  resolve: {
    alias: { "@crewlatch/core": fileURLToPath(new URL("../core/src/index.ts", import.meta.url)) },
  },
  test: {
    name: "cli",
    include: ["test/**/*.test.ts"],
    testTimeout: 60_000, // hundreds of git processes, beside other suites
  },
});
