// SPDX-License-Identifier: Apache-2.0
// What `tasks check` and `tasks import` find in a plan before the relay sees it.
import { RoomSettingsSchema, type RoomState, TaskSpecSchema } from "@crewlatch/core";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Room, task } from "../../core/test/helpers.js";
import { check, type Report } from "../src/tasks/check.js";

const SETTINGS = RoomSettingsSchema.parse({ shared_paths: ["package.json"] });
/** Each task on a line of its own: 1, 2, … */
const plan = (...specs: Array<Record<string, unknown>>) =>
  specs.map((s, i) => ({ line: i + 1, spec: TaskSpecSchema.parse(s) }));
const run = (
  tasks: ReturnType<typeof plan>,
  room: RoomState | null = null,
  more: Partial<Parameters<typeof check>[0]> = {},
): Report =>
  check({
    tasks,
    room,
    settings: room?.settings ?? SETTINGS,
    committed: new Map(tasks.map((t) => [t.spec.id, t.spec.done_when])),
    leaks: () => false,
    approve: true,
    now: 0,
    ...more,
  });
const texts = (ps: Report["problems"]): string[] => ps.map((p) => `${p.line ?? "-"}: ${p.text}`);

describe("problems, which stop an import", () => {
  it("finds repeated ids, unknown and own dependencies, all at once", () => {
    const r = run(
      plan(task("a"), task("a"), task("b", { depends_on: ["b", "zzz"] })),
      new Room().state,
    );
    expect(texts(r.problems)).toEqual([
      "2: task a is already on line 1",
      "3: task b depends on itself",
      "3: task b depends on zzz, which isn't a task here or in the room",
    ]);
  });

  it("names the tasks in a circle, also when it closes in the room", () => {
    const circle = plan(
      task("a", { depends_on: ["c"] }),
      task("b", { depends_on: ["a"] }),
      task("c", { depends_on: ["b"] }),
      task("d", { depends_on: ["a"] }),
    );
    expect(texts(run(circle).problems)).toEqual([
      "1: these tasks wait for each other in a circle: a, c, b",
    ]);
    const room = new Room();
    room.tasks([task("x"), task("y", { depends_on: ["x"] })]);
    expect(texts(run(plan(task("x", { depends_on: ["y"] })), room.state).problems)).toEqual([
      "1: these tasks wait for each other in a circle: x, y",
    ]);
  });

  it("names the task that would be stopped from leaving this machine", () => {
    const r = run(plan(task("a"), task("b")), null, { leaks: (t) => t.id === "b" });
    expect(texts(r.problems)).toEqual([
      "2: task b mentions a path on this machine, or a secret. Use paths inside the repo",
    ]);
  });

  it("won't change a task that someone is on, or that is finished", () => {
    const room = new Room();
    room.tasks([task("a"), task("b"), task("c")]);
    room.okAs("a2", "claim_task", { id: "a" });
    room.admin("task_cancel", { id: "b" });
    const r = run(
      plan(task("a", { title: "New" }), task("b", { title: "New" }), task("c", { title: "New" })),
      room.state,
    );
    expect(texts(r.problems)).toEqual([
      "1: task a is claimed in the room, so it can't be changed now",
      "2: task b is cancelled in the room, so it can't be changed now. Give new work a new id",
    ]);
  });
});

describe("what an import would do", () => {
  it("is what the relay then does", () => {
    const room = new Room();
    room.tasks([task("a"), task("b")], false);
    const next = plan(task("a"), task("b", { size: "S" }), task("c", { depends_on: ["a"] }));
    expect(run(next, room.state).changes).toEqual({
      added: ["c"],
      updated: ["b"],
      approved: ["a", "b"],
      ready: ["a", "b"],
    });
    expect(run(next, room.state, { approve: false }).changes).toEqual({
      added: ["c"],
      updated: ["b"],
      approved: [],
      ready: [],
    });
    expect(run(next).changes).toBeNull(); // no room to compare with
    room.tasks(next.map((t) => t.spec));
    const none = { added: [], updated: [], approved: [], ready: [] };
    expect(run(next, room.state)).toMatchObject({ problems: [], changes: none });
  });

  it("agrees with the relay on any plan", async () => {
    const ids = ["a", "b", "c", "d"];
    const specArb = fc.record({
      id: fc.constantFrom(...ids),
      deps: fc.subarray([...ids, "gone"], { maxLength: 2 }),
      size: fc.constantFrom("S", "M"),
    });
    const planArb = fc.array(specArb, { minLength: 1, maxLength: 5 });
    await fc.assert(
      fc.property(planArb, planArb, fc.boolean(), fc.boolean(), (first, second, a, b) => {
        const specs = (p: typeof first) =>
          p.map((t) => task(t.id, { depends_on: t.deps, size: t.size }));
        const room = new Room();
        room.admin("task_import", { tasks: specs(first), approve: a });
        room.as("a2", "claim_task", {});
        const r = run(plan(...specs(second)), room.state, { approve: b, now: room.now });
        const real = room.admin("task_import", { tasks: specs(second), approve: b }).outcome;
        if (r.problems.length > 0) expect(real.ok).toBe(false);
        else if (real.ok) expect(r.changes).toEqual(real.result);
        else {
          expect(real.error.message).toContain("nothing to import");
          expect(r.changes?.added).toEqual([]);
        }
      }),
      { numRuns: Number(process.env.FC_NUM_RUNS) || 300 },
    );
  });
});

describe("warnings, which don't", () => {
  it("finds tasks that touch the same files, unless one waits for the other", () => {
    const r = run(
      plan(
        task("a", { touches: ["src/api/**", "package.json"] }),
        task("b", { touches: ["src/api/users.ts", "package.json"] }),
        task("c", { touches: ["SRC/api/x.ts"], depends_on: ["b"] }),
        task("d", { touches: ["src/api/**"], depends_on: ["a", "c"] }),
      ),
    );
    expect(texts(r.warnings)).toEqual([
      "1: tasks a and b touch the same files, and neither waits for the other: they can't be worked on at once",
      "1: tasks a and c touch the same files, and neither waits for the other: they can't be worked on at once",
    ]);
  });

  it("counts the room's other tasks too, but not finished ones", () => {
    const room = new Room();
    const touches = ["src/**"];
    room.tasks([task("open", { touches }), task("gone", { touches })]);
    room.admin("task_cancel", { id: "gone" });
    const r = run(plan(task("new", { touches: ["src/x.ts"] })), room.state);
    expect(texts(r.warnings)).toEqual([
      "1: tasks new and open touch the same files, and neither waits for the other: they can't be worked on at once",
    ]);
  });

  it("finds contracts that nobody makes, or that aren't waited for", () => {
    const uses = { contracts_in: ["User"], touches: ["x"] };
    const alone = run(plan(task("page", uses)));
    expect(texts(alone.warnings)).toEqual([
      "1: task page builds on contract User, which no task publishes (contracts_out)",
    ]);
    const api = task("api", { contracts_out: ["User"], touches: ["y"] });
    expect(texts(run(plan(api, task("page", uses))).warnings)).toEqual([
      "2: task page builds on contract User, but doesn't wait for the task that publishes it: api",
    ]);
    const through = plan(
      api,
      task("mid", { depends_on: ["api"], touches: ["z"] }),
      task("page", { ...uses, depends_on: ["mid"] }),
    );
    expect(run(through).warnings).toEqual([]);
    // Once it's published, there is nothing to wait for.
    const room = new Room();
    room.okAs("a1", "contract_publish", { name: "User", summary: "s", pointer: "src/u.ts#User" });
    expect(run(plan(task("page", uses)), room.state).warnings).toEqual([]);
  });

  it("finds tasks that say nothing about their files", () => {
    expect(texts(run(plan(task("a"), task("b", { touches: ["x"] }))).warnings)).toEqual([
      "1: task a has no touches, so claiming it reserves no files",
    ]);
  });

  it("lists the tasks whose finish condition isn't committed yet (A10)", () => {
    const tasks = plan(task("a"), task("b"), task("c"));
    const committed = new Map([
      ["a", "pnpm test"],
      ["b", "something older"],
    ]);
    expect(run(tasks, null, { committed }).unlanded).toEqual(["b", "c"]);
    expect(run(tasks).unlanded).toEqual([]);
    const room = new Room();
    room.tasks([task("a"), task("b"), task("c")]);
    room.admin("task_cancel", { id: "c" });
    expect(run(tasks, room.state, { committed: new Map() }).unlanded).toEqual(["a", "b"]);
  });

  it("stays quick and brief for the largest plan", () => {
    const many = Array.from({ length: 500 }, (_, i) =>
      task(`t${i}`, {
        touches: Array.from({ length: 50 }, (_, j) => `src/${j === 0 ? "same" : i}/${j}/**`),
        depends_on: i > 1 && i % 2 === 0 ? [`t${i - 2}`] : [],
      }),
    );
    const start = performance.now();
    expect(run(plan(...many)).warnings.length).toBeLessThanOrEqual(20);
    expect(performance.now() - start).toBeLessThan(3_000);
  });
});
