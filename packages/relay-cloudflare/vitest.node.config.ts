// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from "node:url";
import { defineProject } from "vitest/config";

export default defineProject({
  resolve: {
    alias: { "@crewlatch/core": fileURLToPath(new URL("../core/src/index.ts", import.meta.url)) },
  },
  test: {
    name: "relay-engine",
    include: ["test/node/**/*.test.ts"],
    testTimeout: 60_000,
  },
});
