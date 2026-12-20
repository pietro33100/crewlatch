// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineProject } from "vitest/config";

export default defineProject({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.test.jsonc" },
      // The create secret for tests (test/workerd/target.ts). Production sets
      // it with `wrangler secret put`; nothing here is a real credential.
      miniflare: { bindings: { ROOM_CREATE_SECRET: "test-create-secret-0123456789" } },
    }),
  ],
  resolve: {
    alias: { "@crewlatch/core": fileURLToPath(new URL("../core/src/index.ts", import.meta.url)) },
  },
  test: {
    name: "relay-workerd",
    include: ["test/workerd/**/*.test.ts"],
    testTimeout: 60_000,
    // One file at a time: restarts use abortAllDurableObjects, which resets
    // every Durable Object in the runtime, so a restart in one file could
    // reset another file's room mid-test (a flake seen about 1 run in 8).
    fileParallelism: false,
  },
});
