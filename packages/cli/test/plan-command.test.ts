// SPDX-License-Identifier: Apache-2.0
// The example that /crewlatch:plan shows Claude has to be right in every way,
// because drafts are modelled on it.
import { readFileSync } from "node:fs";
import { RoomSettingsSchema } from "@crewlatch/core";
import { expect, it } from "vitest";
import { check } from "../src/tasks/check.js";
import { parseTasks } from "../src/tasks/file.js";

it("the plan command's example is a plan without problems", () => {
  const md = new URL("../../plugin/commands/plan.md", import.meta.url);
  const example = /```yaml\n([\s\S]*?)```/.exec(readFileSync(md, "utf8"))?.[1] ?? "";
  const file = parseTasks(example);
  expect([file.problems, file.warnings]).toEqual([[], []]);
  expect(file.tasks.length).toBe(2);
  const r = check({
    tasks: file.tasks,
    room: null,
    settings: RoomSettingsSchema.parse({}),
    committed: new Map(file.tasks.map((t) => [t.spec.id, t.spec.done_when])),
    leaks: () => false,
    approve: true,
    now: 0,
  });
  expect([r.problems, r.warnings]).toEqual([[], []]);
});
