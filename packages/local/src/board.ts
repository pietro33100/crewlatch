// SPDX-License-Identifier: Apache-2.0
// The task board, for Claude (room_status) and for a person (crewlatch tasks):
// grouped by what can be done about each task. Only the lines that begin with
// "- " hold words that teammates wrote.
import { own, type RoomState, rankTasks, type Task } from "@crewlatch/core";
import { peerText } from "./peer.js";
import { safeName } from "./render.js";

/** Spec §5: 0 is low, 3 is urgent. A bare number reads backwards to anyone used to P0. */
const PRIORITY = ["low", "normal", "high", "urgent"] as const;

export const taskId = (id: string): string => safeName(id, 64);
export const weight = (t: Task): string =>
  `${PRIORITY[t.priority] ?? "low"} priority, size ${t.size}`;
export const taskLine = (t: Task, facts: string): string =>
  `- ${taskId(t.id)} [${facts}] ${peerText(t.title, 100)}`;

export interface BoardView {
  /** The agent that is looking, or null for a person. */
  me: string | null;
  now: number;
  recent: readonly string[];
}

export const board = (s: RoomState, v: BoardView): string[] => {
  const all = Object.values(s.tasks).sort((a, b) => (a.id < b.id ? -1 : 1));
  if (all.length === 0) return ["No tasks."];
  const who = (t: Task): string => {
    if (t.claimant === null) return "nobody";
    if (t.claimant === v.me) return "you";
    const a = own(s.agents, t.claimant);
    const member = a === undefined ? undefined : own(s.members, a.member_id);
    const name = a === undefined ? "an agent" : safeName(a.name);
    return member === undefined ? name : `${name} (${safeName(member.name)})`;
  };
  const lines: string[] = [];
  const group = (title: string, tasks: readonly Task[], facts: (t: Task) => string): void => {
    if (tasks.length > 0) lines.push(title, ...tasks.map((t) => taskLine(t, facts(t))));
  };
  const byId = (ids: readonly string[]): Task[] => ids.flatMap((id) => own(s.tasks, id) ?? []);
  const having = (...status: Task["status"][]): Task[] =>
    all.filter((t) => status.includes(t.status));

  const holder = s.slot.holder === null ? [] : [s.slot.holder];
  const line = [...holder, ...s.slot.queue];
  group("Merging, one at a time:", byId(line), (t) => {
    const n = line.indexOf(t.id) + 1;
    return `${t.status === "merging" ? "merging now" : `number ${n} in line`}, ${who(t)}`;
  });
  group("In progress:", having("claimed", "blocked"), (t) => {
    if (t.status === "claimed") return who(t);
    return `${who(t)}, blocked${t.note === null ? "" : `: ${peerText(t.note, 100)}`}`;
  });
  const free = rankTasks(s, v.me ?? "", v.recent, v.now);
  group("Ready, best first:", byId(free), weight);
  group(
    "Ready, but another agent has some of their files:",
    having("ready").filter((t) => !free.includes(t.id)),
    weight,
  );
  const cancelled = (id: string): boolean => own(s.tasks, id)?.status === "cancelled";
  const waiting = having("todo");
  group("Waiting for other tasks:", waiting, (t) => {
    const left = t.depends_on.filter((d) => own(s.tasks, d)?.status !== "merged");
    return `after ${left.map((d) => `${taskId(d)}${cancelled(d) ? " (cancelled)" : ""}`).join(", ")}`;
  });
  group("Proposed, until an admin approves them:", having("proposed"), weight);

  const ids = (tasks: readonly Task[]): string => tasks.map((t) => taskId(t.id)).join(", ");
  const [merged, dropped] = [having("merged"), having("cancelled")];
  if (merged.length > 0) lines.push(`Merged: ${ids(merged)}.`);
  if (dropped.length > 0) lines.push(`Cancelled: ${ids(dropped)}.`);
  const stuck = waiting.filter((t) => t.depends_on.some(cancelled));
  if (stuck.length > 0) {
    const one = stuck.length === 1;
    lines.push(
      `${ids(stuck)} can't start, because ${one ? "it waits" : "they wait"} for a cancelled task. An admin can change ${one ? "its" : "their"} depends_on in tasks.yaml and import that.`,
    );
  }
  return lines;
};
