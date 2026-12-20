// SPDX-License-Identifier: Apache-2.0
import { DatabaseSync } from "node:sqlite";
import { emptyState } from "@crewlatch/core";
import { expect, it } from "vitest";

it("node:sqlite and core from source load in the Node project", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE t(x)");
  expect(emptyState().seq).toBe(0);
  db.close();
});
