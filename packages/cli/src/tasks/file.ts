// SPDX-License-Identifier: Apache-2.0
// tasks.yaml, read and written (spec §5, §10). A teammate may have written the
// file, and Claude reads what this command prints. So what is wrong with it is
// told by line, task and field, and never by quoting it (invariant 9).
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isParseReason, LIMITS, type TaskSpec, TaskSpecSchema } from "@crewlatch/core";
import {
  type Document,
  isMap,
  isNode,
  isScalar,
  isSeq,
  LineCounter,
  type Node,
  parseAllDocuments,
  visit,
  type YAMLError,
  YAMLMap,
  YAMLSeq,
  Document as YamlDocument,
} from "yaml";
import { Fail } from "../io.js";

export const TASKS_FILE = "tasks.yaml";
/** What one import can carry (A15). */
const MAX_BYTES = 1024 * 1024;
/** Past this many, the rest are most likely the same mistake. */
const MAX_PROBLEMS = 20;

export interface Problem {
  /** 1-based, or null when it's about the whole file. */
  line: number | null;
  text: string;
}
export interface FileTask {
  spec: TaskSpec;
  line: number;
}
export interface TasksFile {
  /** Empty if there is any problem: half a plan is no plan. */
  tasks: FileTask[];
  problems: Problem[];
  warnings: Problem[];
}

type Field = keyof TaskSpec;
const FIELDS = Object.keys(TaskSpecSchema.shape) as Field[];
const isField = (k: unknown): k is Field => FIELDS.includes(k as Field);

const RULES: Readonly<Record<Field, string>> = {
  id: "must be a slug: lowercase letters, digits and dashes, 64 at most",
  title: "must be text of 1 to 200 characters",
  goal: `must be text of 1 to ${LIMITS.summary} characters`,
  done_when: `must be a command of 1 to ${LIMITS.summary} characters`,
  touches: `must be a list of at most ${LIMITS.touches} paths, each exact or dir/**`,
  depends_on: `must be a list of at most ${LIMITS.dependsOn} task ids`,
  contracts_in: "must be a list of at most 20 contract names",
  contracts_out: "must be a list of at most 20 contract names",
  size: "must be S, M or L",
  priority: "must be a whole number from 0 (low) to 3 (urgent)",
  notes: `must be text of at most ${LIMITS.notes} characters`,
};
const TEXTS: ReadonlySet<Field> = new Set(["id", "title", "goal", "done_when", "notes"]);

/** The library's own messages can hold a piece of the file, so only its codes are used. */
const syntax = (code: YAMLError["code"]): string => {
  switch (code) {
    case "DUPLICATE_KEY":
      return "a field is given twice";
    case "BLOCK_AS_IMPLICIT_KEY":
    case "MULTILINE_IMPLICIT_KEY":
      return "isn't valid YAML. Put text that contains `: ` in quotes";
    case "BAD_SCALAR_START":
    case "BAD_DQ_ESCAPE":
      return "isn't valid YAML. Put this text in single quotes";
    default:
      return "isn't valid YAML. Check the indentation, and quote text with special characters";
  }
};

export const parseTasks = (text: string): TasksFile => {
  const lines = new LineCounter();
  const problems: Problem[] = [];
  const warnings: Problem[] = [];
  const say = (at: number | null, what: string): void => {
    const line = at === null ? null : lines.linePos(at).line;
    if (problems.length >= MAX_PROBLEMS) return;
    // One mistake often shows up as several errors in the same place.
    if (problems.some((p) => p.line === line && p.text === what)) return;
    problems.push({ line, text: what });
  };
  const failed = (): TasksFile => ({ tasks: [], problems, warnings });

  let docs: Document.Parsed[];
  try {
    const parsed = parseAllDocuments(text, {
      lineCounter: lines,
      prettyErrors: false,
      resolveKnownTags: false,
      stringKeys: true,
      logLevel: "silent",
    });
    docs = Array.isArray(parsed) ? (parsed as Document.Parsed[]) : [];
  } catch {
    say(null, "isn't valid YAML");
    return failed();
  }
  const [doc, second] = docs;
  for (const e of doc?.errors ?? []) say(e.pos[0], syntax(e.code));
  if (problems.length > 0) return failed();
  if (doc !== undefined && doc.directives?.yaml.explicit === true) {
    say(null, "starts with a %YAML line, which isn't supported");
  }
  if (second !== undefined) {
    say(second.range[0], "there can be only one YAML document in it, so no `---` between tasks");
  }
  for (const w of doc?.warnings ?? []) say(w.pos[0], "tags (!name) aren't supported");
  if (doc !== undefined) {
    visit(doc, {
      Alias: (_, n) => {
        say(
          n.range?.[0] ?? null,
          "aliases (*name) aren't supported. Quote a value that starts with *",
        );
      },
    });
  }
  if (problems.length > 0) return failed();

  const list = doc?.contents ?? null;
  if (list === null || (isScalar(list) && list.value === null)) {
    say(null, "there are no tasks in it");
    return failed();
  }
  if (!isSeq(list)) {
    say(list.range?.[0] ?? null, "must be a list of tasks, each starting with `- id: …`");
    return failed();
  }
  if (list.items.length === 0) say(null, "there are no tasks in it");
  if (list.items.length > LIMITS.tasks) {
    say(
      null,
      `there are ${list.items.length} tasks in it, and a room holds at most ${LIMITS.tasks}`,
    );
  }
  if (problems.length > 0) return failed();

  const tasks: FileTask[] = [];
  list.items.forEach((item, i) => {
    const start = (n: unknown): number | null => (isNode(n) ? (n.range?.[0] ?? null) : null);
    const at = start(item);
    if (!isMap(item)) {
      say(at, `task ${i + 1} must have fields, like \`id: …\``);
      return;
    }
    const raw = item.toJS(doc as Document) as Record<string, unknown>;
    const id = TaskSpecSchema.shape.id.safeParse(raw.id);
    const task = `task ${id.success ? id.data : i + 1}`;
    const nodeAt = (...path: unknown[]): number | null => start(item.getIn(path, true));

    for (const { key, value } of item.items) {
      const name = isScalar(key) ? key.value : null;
      if (name === "status") {
        say(start(key), `${task}: status isn't kept in this file, only in the room. Leave it out`);
      } else if (!isField(name)) {
        const has = FIELDS.join(", ");
        say(start(key), `${task} has a field that tasks don't have. They have: ${has}`);
      } else if (TEXTS.has(name) && isScalar(value) && cutShort(text, value)) {
        warnings.push({
          line: lines.linePos(value.range?.[0] ?? 0).line,
          text: `${task}: ${name} ends at a #, which starts a comment. Quote it if that's text`,
        });
      }
    }
    const spec = TaskSpecSchema.safeParse(raw);
    if (spec.success) {
      tasks.push({ spec: spec.data, line: at === null ? 1 : lines.linePos(at).line });
      return;
    }
    for (const issue of spec.error.issues) {
      const [field, ...rest] = issue.path;
      if (!isField(field)) continue; // told above, by line
      if (!Object.hasOwn(raw, field)) {
        say(at, `${task}: ${field} is missing`);
        continue;
      }
      const why = isParseReason(issue.message) ? ` (${issue.message})` : "";
      const plain = typeof raw[field] === "number" || typeof raw[field] === "boolean";
      const quote = plain && TEXTS.has(field) ? ". Put it in quotes" : "";
      say(
        nodeAt(field, ...rest) ?? nodeAt(field) ?? at,
        `${task}: ${field} ${RULES[field]}${why}${quote}`,
      );
    }
  });
  problems.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
  return problems.length > 0 ? failed() : { tasks, problems, warnings };
};

/** `Fix #12` reads as `Fix`. One space before the # looks like text; more look like a comment. */
const cutShort = (text: string, n: Node): boolean =>
  isScalar(n) && n.type === "PLAIN" && /^ #\S/.test(text.slice(n.range?.[1] ?? 0));

const notAFile = "isn't an ordinary file";
/** Null if there is no such file. A link could lead anywhere, so none is followed. */
export const readTasks = (root: string): TasksFile | null => {
  const no = (text: string): TasksFile => ({
    tasks: [],
    problems: [{ line: null, text }],
    warnings: [],
  });
  const path = join(root, TASKS_FILE);
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st === undefined) return null;
  if (!st.isFile()) return no(notAFile);
  if (st.size > MAX_BYTES) return no("is over 1 MiB");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
  } catch {
    return no("isn't a UTF-8 text file");
  }
  return parseTasks(text);
};

const HEADER = ` Tasks for this repo's Crewlatch room. The room keeps their status.
 Check with: crewlatch tasks check. An admin imports with: crewlatch tasks import`;

/** The tasks as a file, without the fields that only repeat a default. */
export const renderTasks = (tasks: readonly TaskSpec[]): string => {
  const doc = new YamlDocument([]);
  const list = doc.contents as unknown as YAMLSeq;
  tasks.forEach((t, i) => {
    const usual = TaskSpecSchema.parse({ id: "x", title: "x", goal: "x", done_when: "x" });
    const map = new YAMLMap();
    for (const f of FIELDS) {
      const v = t[f];
      const always = f === "id" || f === "title" || f === "goal" || f === "done_when";
      if (!always && JSON.stringify(v) === JSON.stringify(usual[f])) continue;
      const node = doc.createNode(v);
      if (node instanceof YAMLSeq) node.flow = true;
      // As a block, which is how the library writes it, a blank text loses its spaces.
      if (isScalar(node) && typeof v === "string" && v.trim() === "") node.type = "QUOTE_DOUBLE";
      map.set(f, node);
    }
    map.spaceBefore = i > 0;
    list.add(map);
  });
  doc.commentBefore = HEADER;
  return doc.toString({ lineWidth: 0 });
};

export const writeTasks = (root: string, text: string): void => {
  const path = join(root, TASKS_FILE);
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st !== undefined && !st.isFile()) throw new Fail(`${TASKS_FILE} ${notAFile}`);
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, { flag: "wx" });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
};
