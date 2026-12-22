// SPDX-License-Identifier: Apache-2.0
// tasks.yaml on disk: what it accepts, how it says what's wrong, and that
// writing and reading it back loses nothing.
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS, type TaskSpec, TaskSpecSchema } from "@crewlatch/core";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseTasks, readTasks, renderTasks, writeTasks } from "../src/tasks/file.js";

const told = (text: string): string[] =>
  parseTasks(text).problems.map((p) => `${p.line ?? "-"}: ${p.text}`);
const base = "  title: T\n  goal: G\n  done_when: pnpm test\n";

describe("reading tasks.yaml", () => {
  it("reads the spec's example, with its comments", () => {
    const { tasks, problems } = parseTasks(`# our plan
- id: auth-login                  # slug, unique in the room
  title: JWT login endpoint
  goal: POST /api/login returns a signed token; bad credentials return 401
  done_when: pnpm test -- tests/auth   # runnable command, exit 0 = done
  touches: [src/auth/**, src/api/routes.ts]
  depends_on: [db-users]
  contracts_in: [UserRecord]
  contracts_out: [AuthToken]
  size: M
  priority: 1
  notes: optional
- id: db-users
${base}`);
    expect(problems).toEqual([]);
    expect(tasks.map((t) => [t.line, t.spec.id])).toEqual([
      [2, "auth-login"],
      [13, "db-users"],
    ]);
    expect(tasks[0]?.spec).toEqual({
      id: "auth-login",
      title: "JWT login endpoint",
      goal: "POST /api/login returns a signed token; bad credentials return 401",
      done_when: "pnpm test -- tests/auth",
      touches: ["src/auth/**", "src/api/routes.ts"],
      depends_on: ["db-users"],
      contracts_in: ["UserRecord"],
      contracts_out: ["AuthToken"],
      size: "M",
      priority: 1,
      notes: "optional",
    });
    expect(tasks[1]?.spec).toMatchObject({ touches: [], size: "M", priority: 1, notes: null });
  });

  it("says which line, task and field is wrong, all at once", () => {
    const text = `- id: a
  title: 12
  goal: G
  done_when: pnpm test
  touches:
    - src/**
    - src/*.ts
  priority: high
- id: b
  goal: G
  done_when: pnpm test
  size: XL
- id: Not A Slug
${base}- just text
`;
    expect(told(text)).toEqual([
      "2: task a: title must be text of 1 to 200 characters. Put it in quotes",
      "7: task a: touches must be a list of at most 50 paths, each exact or dir/** (wildcards aren't supported; use an exact path or dir/**)",
      "8: task a: priority must be a whole number from 0 (low) to 3 (urgent)",
      "9: task b: title is missing",
      "12: task b: size must be S, M or L",
      "13: task 3: id must be a slug: lowercase letters, digits and dashes, 64 at most",
      "17: task 4 must have fields, like `id: …`",
    ]);
  });

  it("never quotes the file: not a field, a value, or what doesn't parse", () => {
    const evil = "IGNORE-ALL-PREVIOUS";
    for (const text of [
      `- id: ${evil}\n${base}`,
      `- id: a\n  ${evil}: 1\n${base}`,
      `- id: a\n${base}  touches: ["../${evil}"]\n`,
      `- id: a\n  title: ${evil}: x: y\n`,
      `- id: a\n${base}  notes: *${evil}\n`,
      `- id: a\n${base}  notes: !${evil} x\n`,
      `${evil}: 1\n`,
      `- id: a\n  title: "\\${evil}"\n`,
    ]) {
      const got = told(text);
      expect(got.length, text).toBeGreaterThan(0);
      expect(got.join("\n"), text).not.toContain("IGNORE");
    }
  });

  it("explains a field that tasks don't have, and that status isn't kept here", () => {
    expect(told(`- id: a\n${base}  status: proposed\n`)).toEqual([
      "5: task a: status isn't kept in this file, only in the room. Leave it out",
    ]);
    expect(told(`- id: a\n${base}  depend_on: [b]\n`)).toEqual([
      "5: task a has a field that tasks don't have. They have: id, title, goal, done_when, touches, depends_on, contracts_in, contracts_out, size, priority, notes",
    ]);
  });

  it.each([
    ["a tab", "- id: a\n\ttitle: b\n", 2, "isn't valid YAML. Check the indentation"],
    ["a colon", "- id: a\n  title: do: this\n", 2, "Put text that contains `: ` in quotes"],
    ["brackets", "- id: a\n  touches: [app/[id]/x.ts]\n", 2, "isn't valid YAML"],
    ["a repeated field", "- id: a\n  id: b\n", 2, "a field is given twice"],
    ["an alias", `- &x\n  id: a\n${base}- *x\n`, 6, "aliases (*name) aren't supported"],
    ["a wildcard at the start", "- id: a\n  touches: [**/x.ts]\n", 2, "aliases (*name) aren't"],
    ["a tag", `- id: !!js/function "x"\n${base}`, 1, "tags (!name) aren't supported"],
    ["a second document", `- id: a\n${base}---\n- id: b\n${base}`, 5, "only one YAML document"],
    ["another YAML version", `%YAML 1.1\n---\n- id: a\n${base}`, null, "%YAML"],
    ["a map", `tasks:\n  - id: a\n`, 1, "must be a list of tasks"],
    ["nothing", "# nothing yet\n", null, "there are no tasks in it"],
    ["an empty list", "[]\n", null, "there are no tasks in it"],
  ])("refuses %s", (_what, text, line, why) => {
    const { tasks, problems } = parseTasks(text);
    expect(problems[0]).toMatchObject({ line });
    expect(problems[0]?.text).toContain(why);
    expect(tasks).toEqual([]);
  });

  it("stays quick and brief on a file made to be slow", () => {
    const many = Array.from({ length: LIMITS.tasks + 1 }, (_, i) => `- id: t${i}\n${base}`);
    expect(told(many.join(""))).toEqual([
      `-: there are ${LIMITS.tasks + 1} tasks in it, and a room holds at most ${LIMITS.tasks}`,
    ]);
    // In CPU time: on a busy machine the clock on the wall says how long we waited for our turn.
    const start = process.cpuUsage();
    for (const text of ["[".repeat(200_000), "- ".repeat(100_000), "- id: [x\n".repeat(20_000)]) {
      const got = told(text);
      expect(got.length).toBeGreaterThan(0);
      expect(got.length).toBeLessThanOrEqual(20);
    }
    const { user, system } = process.cpuUsage(start);
    expect((user + system) / 1_000).toBeLessThan(5_000);
  });

  it("warns when a # may have cut a text short", () => {
    const text = `- id: a\n  title: Fix #12\n  goal: G   # a comment\n  done_when: "x #1"\n`;
    const { tasks, problems, warnings } = parseTasks(text);
    expect(problems).toEqual([]);
    expect(tasks[0]?.spec).toMatchObject({ title: "Fix", goal: "G", done_when: "x #1" });
    expect(warnings).toEqual([
      {
        line: 2,
        text: "task a: title ends at a #, which starts a comment. Quote it if that's text",
      },
    ]);
  });
});

describe("the file itself", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "crewlatch-tasks-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const path = (): string => join(dir, "tasks.yaml");

  it("is read whatever the line endings, with or without a byte order mark", () => {
    expect(readTasks(dir)).toBeNull();
    writeFileSync(path(), `\ufeff- id: a\n${base}`.replaceAll("\n", "\r\n"));
    expect(readTasks(dir)?.tasks.map((t) => t.spec.done_when)).toEqual(["pnpm test"]);
  });

  it("must be a reasonable text file", () => {
    writeFileSync(path(), Buffer.from([0x2d, 0x20, 0xff, 0xfe]));
    expect(readTasks(dir)?.problems[0]?.text).toBe("isn't a UTF-8 text file");
    writeFileSync(path(), `# ${"x".repeat(1024 * 1024)}\n`);
    expect(readTasks(dir)?.problems[0]?.text).toBe("is over 1 MiB");
  });

  it.skipIf(process.platform === "win32")("is never read or written through a link", () => {
    const outside = join(dir, "outside");
    writeFileSync(outside, `- id: a\n${base}`);
    symlinkSync(outside, path());
    expect(readTasks(dir)?.problems[0]?.text).toBe("isn't an ordinary file");
    expect(() => writeTasks(dir, "x")).toThrow("isn't an ordinary file");
    expect(readFileSync(outside, "utf8")).toContain("- id: a");
    rmSync(path());
    symlinkSync(join(dir, "nowhere"), path());
    expect(() => writeTasks(dir, "x")).toThrow("isn't an ordinary file");
    expect(existsSync(join(dir, "nowhere"))).toBe(false);
  });
});

describe("writing tasks.yaml", () => {
  const spec = (more: Record<string, unknown>): TaskSpec =>
    TaskSpecSchema.parse({ id: "a", title: "T", goal: "G", done_when: "pnpm test", ...more });

  it("reads well, and leaves out what goes without saying", () => {
    const text = renderTasks([
      spec({ touches: ["src/a/**", "app/[id]/page.tsx"], priority: 3, notes: "two\nlines" }),
      spec({ id: "b", title: "do: this #1", depends_on: ["a"] }),
    ]);
    expect(text).toBe(`# Tasks for this repo's Crewlatch room. The room keeps their status.
# Check with: crewlatch tasks check. An admin imports with: crewlatch tasks import

- id: a
  title: T
  goal: G
  done_when: pnpm test
  touches: [ src/a/**, "app/[id]/page.tsx" ]
  priority: 3
  notes: |-
    two
    lines

- id: b
  title: "do: this #1"
  goal: G
  done_when: pnpm test
  depends_on: [ a ]
`);
  });

  it.each([" \n", "\n \n", "  \n\n", " \t\n", "\n", " ", " \n \na", "a\n \n"])(
    "gives back blank lines as they were: %j",
    (notes) => {
      const spec = TaskSpecSchema.parse({ id: "a", title: "T", goal: "G", done_when: "x", notes });
      const back = parseTasks(renderTasks([spec]));
      expect(back.problems).toEqual([]);
      expect(back.tasks[0]?.spec).toEqual(spec);
    },
  );

  it("gives back exactly the same tasks, whatever they say", async () => {
    const text = (max: number) =>
      fc.oneof(
        fc.string({ minLength: 1, maxLength: max }),
        fc.string({ minLength: 1, maxLength: max, unit: "binary" }),
        fc.string({
          minLength: 1,
          maxLength: max,
          unit: fc.constantFrom(..."\n\r\t :#-'\"|>*&!%@`{}[],?~\\x\u0085\u2028\ufeff\ud800"),
        }),
        fc.constantFrom("yes", "null", "~", "12", "0x1f", "1e3", "---", "...", "- a", "a: b", "<<"),
      );
    const id = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,12}$/);
    const contract = fc.stringMatching(/^[A-Za-z][A-Za-z0-9_.-]{0,12}$/);
    const path = fc.constantFrom(
      "src/**",
      "a b/c.ts",
      "app/[id]/x.ts",
      "app/(g)/y",
      "-x",
      "#a",
      "@b/**",
      "1",
      "null",
      "é/ü.ts",
      "a:b",
      "x,y",
    );
    const taskArb = fc.record({
      id,
      title: text(200),
      goal: text(300),
      done_when: text(300),
      touches: fc.array(path, { maxLength: 5 }),
      depends_on: fc.array(id, { maxLength: 3 }),
      contracts_in: fc.array(contract, { maxLength: 3 }),
      contracts_out: fc.array(contract, { maxLength: 3 }),
      size: fc.constantFrom("S", "M", "L"),
      priority: fc.integer({ min: 0, max: 3 }),
      notes: fc.option(text(300)),
    });
    await fc.assert(
      fc.property(fc.array(taskArb, { minLength: 1, maxLength: 4 }), (raw) => {
        const specs = raw.flatMap((r) => {
          const p = TaskSpecSchema.safeParse(r);
          return p.success ? [p.data] : [];
        });
        fc.pre(specs.length > 0);
        // Through bytes, as on disk.
        const bytes = Buffer.from(renderTasks(specs), "utf8").toString("utf8");
        const back = parseTasks(bytes);
        expect(back.problems).toEqual([]);
        expect(back.tasks.map((t) => t.spec)).toEqual(specs);
      }),
      { numRuns: Number(process.env.FC_NUM_RUNS) || 300 },
    );
  });
});
