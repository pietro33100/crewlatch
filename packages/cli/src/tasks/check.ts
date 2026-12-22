// SPDX-License-Identifier: Apache-2.0
// Looks a plan over before the relay sees it. Pure: the file, the room and
// what's committed come in, findings go out. What an import would do is asked
// of core itself, so it can't differ from what the relay then does.
import {
  apply,
  canonicalJson,
  overlaps,
  own,
  type RoomSettings,
  type RoomState,
  splitShared,
  type TaskSpec,
  TaskSpecSchema,
} from "@crewlatch/core";
import type { FileTask, Problem } from "./file.js";

export interface Changes {
  added: string[];
  updated: string[];
  approved: string[];
  ready: string[];
}
export interface Report {
  /** An import would be refused. */
  problems: Problem[];
  /** It would go through, but the plan may not be what was meant. */
  warnings: Problem[];
  /** Null without a room to compare with, or with problems. */
  changes: Changes | null;
  /** Tasks whose done_when isn't on the integration branch, so they can't merge yet (A10). */
  unlanded: string[];
}
export interface CheckInput {
  tasks: readonly FileTask[];
  /** Null if it couldn't be asked, so what depends on it can't be judged. */
  room: RoomState | null;
  settings: RoomSettings;
  /** done_when by task id, as committed on the integration branch. */
  committed: ReadonlyMap<string, string>;
  /** Whether the scrubber would stop this task from being sent. */
  leaks: (t: TaskSpec) => boolean;
  approve: boolean;
  now: number;
}

const MAX_WARNINGS = 20;
const KEYS = Object.keys(TaskSpecSchema.shape) as Array<keyof TaskSpec>;
const spec = (t: TaskSpec): string => canonicalJson(KEYS.map((k) => t[k]));
const FINAL = new Set(["merged", "cancelled"]);
const OPEN = new Set(["proposed", "todo", "ready"]);
const NOTHING: Changes = { added: [], updated: [], approved: [], ready: [] };

export const check = (i: CheckInput): Report => {
  const inRoom = (id: string) => (i.room === null ? undefined : own(i.room.tasks, id));
  const problems: Problem[] = [];
  const mine = new Map<string, FileTask>();
  for (const t of i.tasks) {
    const { id } = t.spec;
    const first = mine.get(id);
    if (first === undefined) mine.set(id, t);
    else problems.push({ line: t.line, text: `task ${id} is already on line ${first.line}` });
  }
  for (const t of i.tasks) {
    const { id, depends_on } = t.spec;
    const say = (text: string): void => void problems.push({ line: t.line, text });
    for (const d of depends_on) {
      if (d === id) say(`task ${id} depends on itself`);
      else if (i.room !== null && !mine.has(d) && inRoom(d) === undefined) {
        say(`task ${id} depends on ${d}, which isn't a task here or in the room`);
      }
    }
    const cur = inRoom(id);
    if (cur !== undefined && !OPEN.has(cur.status) && spec(cur) !== spec(t.spec)) {
      const hint = FINAL.has(cur.status) ? ". Give new work a new id" : "";
      say(`task ${id} is ${cur.status} in the room, so it can't be changed now${hint}`);
    }
    if (i.leaks(t.spec)) {
      say(`task ${id} mentions a path on this machine, or a secret. Use paths inside the repo`);
    }
  }
  const depsOf = (id: string): readonly string[] =>
    mine.get(id)?.spec.depends_on ?? inRoom(id)?.depends_on ?? [];
  const circle = problems.length > 0 ? null : findCircle([...mine.keys()], depsOf);
  if (circle !== null) {
    const line = mine.get(circle[0] ?? "")?.line ?? null;
    const text = `these tasks wait for each other in a circle: ${circle.join(", ")}`;
    problems.push({ line, text });
  }

  let changes: Changes | null = null;
  if (problems.length === 0 && i.room !== null) {
    const r = tryImport(i, i.room);
    if (typeof r === "string") problems.push({ line: null, text: r });
    else changes = r;
  }
  problems.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
  const live = [...mine.values()].filter((t) => !FINAL.has(inRoom(t.spec.id)?.status ?? ""));
  return {
    problems,
    warnings: problems.length > 0 ? [] : warnings(i, live, depsOf),
    changes,
    unlanded: live
      .map((t) => t.spec)
      .flatMap((t) => (i.committed.get(t.id) === t.done_when ? [] : [t.id])),
  };
};

/** Runs the import on a copy of the room, as an admin. */
const tryImport = (i: CheckInput, room: RoomState): Changes | string => {
  const admin = Object.values(room.members).find((m) => m.role === "admin" && !m.revoked);
  if (admin === undefined) return "the room has no admin who could import";
  const payload = { tasks: i.tasks.map((t) => t.spec), approve: i.approve };
  const actor = { kind: "member", member_id: admin.id } as const;
  const { outcome } = apply(
    room,
    { id: "check", type: "task_import", payload },
    { actor, now: i.now },
  );
  if (outcome.ok) return outcome.result as Changes;
  // Everything else core refuses was looked for above.
  return outcome.error.code === "conflict" ? NOTHING : outcome.error.message;
};

/** The tasks of one dependency circle that `roots` lead into, or null. */
const findCircle = (
  roots: readonly string[],
  depsOf: (id: string) => readonly string[],
): string[] | null => {
  const done = new Set<string>();
  for (const root of roots) {
    const path: Array<{ id: string; next: number }> = [{ id: root, next: 0 }];
    while (path.length > 0) {
      const top = path[path.length - 1] as { id: string; next: number };
      const dep = done.has(top.id) ? undefined : depsOf(top.id)[top.next];
      if (dep === undefined) {
        done.add(top.id);
        path.pop();
        continue;
      }
      top.next += 1;
      const at = path.findIndex((p) => p.id === dep);
      if (at >= 0) return path.slice(at).map((p) => p.id);
      if (!done.has(dep)) path.push({ id: dep, next: 0 });
    }
  }
  return null;
};

const warnings = (
  i: CheckInput,
  live: readonly FileTask[],
  depsOf: (id: string) => readonly string[],
): Problem[] => {
  const found: Problem[] = [];
  const say = (t: FileTask, text: string): void => void found.push({ line: t.line, text });
  const waits = new Map<string, Set<string>>();
  /** Everything a task waits for, directly or not. */
  const before = (id: string): Set<string> => {
    const known = waits.get(id);
    if (known !== undefined) return known;
    const all = new Set<string>();
    const todo = [...depsOf(id)];
    for (let d = todo.pop(); d !== undefined; d = todo.pop()) {
      if (all.has(d)) continue;
      all.add(d);
      todo.push(...depsOf(d));
    }
    waits.set(id, all);
    return all;
  };

  const here = new Set(live.map((t) => t.spec.id));
  const rest = Object.values(i.room?.tasks ?? {}).filter(
    (t) => !here.has(t.id) && !FINAL.has(t.status),
  );
  const everyone: TaskSpec[] = [...live.map((t) => t.spec), ...rest];

  for (const t of live) {
    for (const d of i.room === null ? t.spec.depends_on : []) {
      if (here.has(d)) continue;
      say(t, `task ${t.spec.id} depends on ${d}, which isn't in this file. Is it in the room?`);
    }
    if (t.spec.touches.length === 0) {
      say(t, `task ${t.spec.id} has no touches, so claiming it reserves no files`);
    }
    for (const c of t.spec.contracts_in) {
      if ((i.room === null ? 0 : (own(i.room.contracts, c)?.version ?? 0)) > 0) continue;
      const makers = everyone.filter((o) => o.contracts_out.includes(c)).map((o) => o.id);
      if (makers.length === 0) {
        say(
          t,
          `task ${t.spec.id} builds on contract ${c}, which no task publishes (contracts_out)`,
        );
      } else if (!makers.some((m) => m === t.spec.id || before(t.spec.id).has(m))) {
        say(
          t,
          `task ${t.spec.id} builds on contract ${c}, but doesn't wait for the task that publishes it: ${makers.join(", ")}`,
        );
      }
    }
  }

  const o = { caseInsensitive: i.settings.case_insensitive };
  // Files under shared_paths are for everyone at once, so they can't clash.
  const files = new Map(
    everyone.map((t) => [t.id, splitShared(i.settings, t.touches).exclusive] as const),
  );
  live.forEach((t, n) => {
    for (const other of everyone.slice(n + 1)) {
      if (found.length >= MAX_WARNINGS) return;
      const [a, b] = [t.spec.id, other.id];
      const [ours, theirs] = [files.get(a) ?? [], files.get(b) ?? []];
      if (!ours.some((p) => theirs.some((q) => overlaps(p, q, o)))) continue;
      if (before(a).has(b) || before(b).has(a)) continue;
      say(
        t,
        `tasks ${a} and ${b} touch the same files, and neither waits for the other: they can't be worked on at once`,
      );
    }
  });
  return found.slice(0, MAX_WARNINGS).sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
};
