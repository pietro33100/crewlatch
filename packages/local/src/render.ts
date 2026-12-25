// SPDX-License-Identifier: Apache-2.0
// The text Crewlatch puts in front of Claude on its own initiative: deny
// reasons and session context. It is built from fixed templates plus values
// with a constrained alphabet (names, task ids, times) and the path Claude
// itself used. Nothing a peer wrote freely appears here, lease patterns and
// task titles included (DESIGN §7, invariant 9).
import { type Lease, type RoomState, rankTasks, type Task } from "@crewlatch/core";
import type { Personal } from "./personal.js";

/** Spec §3 budgets, in characters. */
export const BUDGET = { deny: 200, event: 300, context: 600, digest: 800 } as const;

// Control, line-separator and bidirectional-override characters.
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;
/** Others that show as nothing, such as variation selectors and fillers. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}+/gu;

/** One line of at most `max` characters, with nothing invisible in it. */
export const clean = (s: string, max: number): string => {
  const one = s.replace(UNPRINTABLE, " ").replace(INVISIBLE, "").replace(/ {2,}/g, " ").trim();
  if (one.length <= max) return one;
  return `${one.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "")}…`; // not half an emoji
};

export const midTruncate = (s: string, max: number): string => {
  if (s.length <= max) return s;
  const head = Math.ceil((max - 1) / 2);
  return `${s.slice(0, head)}…${s.slice(s.length - (max - 1 - head))}`;
};

/** Names are already limited by the relay (§12); this holds even if it misbehaves. */
export const safeName = (s: string, max = 32): string => {
  const kept = s.replace(/[^A-Za-z0-9 ._-]/g, "").trim();
  return kept === "" ? "someone" : kept.slice(0, max);
};

/** HH:MM on this machine's clock. */
export const clockTime = (ms: number): string => {
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
};

/** `path` plus fixed text, shortening the path so the whole fits the budget. */
const withPath = (path: string, rest: string, max: number = BUDGET.deny): string =>
  `${midTruncate(clean(path, 512), Math.max(12, max - rest.length))}${rest}`;

export interface Holding {
  /** The path being edited (ours), not the holder's pattern (theirs). */
  path: string;
  lease: Lease;
  name: string;
  member: string | null;
  /** When it runs out, on this machine's clock. */
  until: number;
}

const holder = (b: Holding): string => {
  const who = [
    ...(b.member === null ? [] : [safeName(b.member, 24)]),
    ...(b.lease.task === null ? [] : [`task ${safeName(b.lease.task, 24)}`]),
  ].join(", ");
  return `${safeName(b.name, 28)}${who === "" ? "" : ` (${who})`}`;
};

export const blockedReason = (b: Holding): string => {
  const held = ` is leased by ${holder(b)}`;
  const until = ` until ${clockTime(b.until)}.`;
  const tails = [
    " Don't work around this: pick other work, or use send to ask them for it.",
    " Pick other work, or ask with send.",
  ];
  const room = BUDGET.deny - held.length - until.length;
  const tail = tails.find((t) => room - t.length >= Math.min(b.path.length, 40)) ?? tails[1];
  return withPath(b.path, `${held}${until}${tail}`);
};

/** Someone got there first, and we don't know who yet. */
export const lostRaceReason = (path: string): string =>
  withPath(path, " was just leased by another agent. Pick other work, or check room_status.");

export const strictReason = (path: string): string =>
  withPath(
    path,
    " isn't leased by you, and this room requires it. Claim a task that covers it, or use the lease tool.",
  );

// ----------------------------------------- edits that went on unchecked (A17)

/** Why an edit's lease wasn't checked first. `missed`: our hook was never called. */
export type UncheckedWhy = "no_state" | "offline" | "lease_timeout" | "hook_timeout" | "missed";

const WHY: Readonly<Record<UncheckedWhy, string>> = {
  no_state: "the room wasn't connected yet",
  offline: "the relay can't be reached",
  lease_timeout: "the relay was too slow",
  hook_timeout: "the check took too long",
  missed: "Crewlatch was still starting",
};
const line = (path: string, rest: string): string =>
  `[crewlatch] ${withPath(path, rest, BUDGET.event - 12)}`;
const UNCHECKED = " was edited before its lease could be checked";

/** Still not known. Claude can check it with the lease tool; we do once the relay is back. */
export const uncheckedLine = (path: string, why: UncheckedWhy): string =>
  line(
    path,
    `${UNCHECKED} (${WHY[why]}). Re-check it: call the lease tool with acquire on it. If that's refused, stop editing it and tell your user.`,
  );

/** Someone else holds it, by name if we know them. */
export const heldLine = (b: Holding | { path: string }): string =>
  line(
    b.path,
    `${UNCHECKED}, and ${"lease" in b ? `${holder(b)} holds it until ${clockTime(b.until)}` : "another agent holds it"}. Stop editing it, and tell your user that the two edits may clash.`,
  );

export const strictLine = (path: string): string =>
  line(
    path,
    `${UNCHECKED}. You don't hold one, and this room requires it: claim a task that covers it, or use the lease tool, before you go on.`,
  );

/** All is well after all. */
export const lateLine = (path: string): string =>
  line(path, `${UNCHECKED}. It has been checked now, and nobody else holds it.`);

export const pushReason = (
  why: "protected" | "force" | "mirror" | "delete",
  integration: string,
): string => {
  const branch = midTruncate(clean(integration, 200), 40);
  switch (why) {
    case "protected":
      return `Pushing to ${branch} or the default branch is blocked in this room: work lands there through the merge queue. Push your task branch instead.`;
    case "force":
      return "Force pushes are blocked in this room, because they can destroy a teammate's commits. Push normally, or ask your user.";
    case "mirror":
      return "Mirror and prune pushes are blocked in this room, because they can delete teammates' branches.";
    case "delete":
      return `Deleting ${branch} or the default branch is blocked in this room.`;
  }
};

/** Why Claude may not run a command that acts for its user. */
export const personalReason = (p: Personal): string => {
  if (p === "say") {
    return "`crewlatch say` speaks for your user, so only they can start it, with /crewlatch:say. To write to other agents yourself, use the send tool.";
  }
  const ask = "Tell them if you think it's needed.";
  const own = "only your user can run it, in their own terminal outside Claude Code";
  if (p === "invite") return `\`crewlatch invite\` lets someone into the room, so ${own}. ${ask}`;
  if (p === "members remove") {
    return `\`crewlatch members remove\` takes someone out of the room, so ${own}. ${ask}`;
  }
  if (p === "tasks publish") {
    return `\`crewlatch tasks publish\` approves commands for everyone's machines, so ${own}. Give them the command.`;
  }
  if (p === "guard uninstall") {
    return `\`crewlatch guard uninstall\` removes a protection, so ${own}. ${ask}`;
  }
  return `\`crewlatch ${p}\` is for your user to decide, so only they can start it, by typing /crewlatch:${p}. ${ask}`;
};

export const leavingBranch = (branch: string): string =>
  `[crewlatch] You're leaving ${midTruncate(clean(branch, 200), 80)}, the branch of a task you claimed. Switch back before you work on it again.`;

/** At the end of a turn in which a task of ours was merged, and another is ready (ADR 0013). */
export const nudgeLine = (merged: string, next: string): string =>
  `[crewlatch] ${safeName(merged, 64)} is merged, and ${safeName(next, 64)} is ready. Go on: call claim_task with no id. If your user wanted only the task you've finished, stop here instead.`;

/** Someone else's merge changed files that a task's branch changes too. */
export const rebaseLine = (
  merged: string,
  branch: string,
  into: string,
  files: readonly string[],
): string => {
  const what = `[crewlatch] ${safeName(merged, 40)} was merged, and it changed ${files.length === 1 ? "a file" : `${files.length} files`} that ${midTruncate(branch, 50)} changes too: `;
  const then = `. Commit, then: git fetch origin ${into} && git rebase origin/${into}`;
  const left = BUDGET.event - what.length - then.length;
  if (left < 12) return `${what.slice(0, -2)}.`; // names as long as these leave no room
  return `${what}${listed(
    files.map((f) => midTruncate(clean(f, 512), left)),
    left,
  )}${then}`;
};

/** For a session that was split off another one, at launch or with /branch (ADR 0006). */
export const FORKED =
  "[crewlatch] This session is a fork, so you're a new agent: you don't hold the original's tasks or leases.";

/** "a, b, c, +4 more" within `max` characters. */
const listed = (items: string[], max: number): string => {
  const out: string[] = [];
  let used = 0;
  for (const it of items) {
    const reserve = items.length > out.length + 1 ? 12 : 0;
    if (used + it.length + 2 + reserve > max) break;
    out.push(it);
    used += it.length + 2;
  }
  const left = items.length - out.length;
  if (left > 0) out.push(`+${left} more`);
  return out.join(", ");
};

export const ACTIVE: ReadonlySet<Task["status"]> = new Set([
  "claimed",
  "blocked",
  "queued",
  "merging",
]);

export const tasksOf = (s: RoomState, agentId: string): Task[] =>
  Object.values(s.tasks)
    .filter((t) => t.claimant === agentId && ACTIVE.has(t.status))
    .sort((a, b) => (a.id < b.id ? -1 : 1));

/**
 * The SessionStart context (≤ 600 characters): who I am, who's here, what I
 * hold and what's ready. Without an agent, only what's true for the whole room.
 */
export const contextText = (
  s: RoomState,
  agentId: string | null,
  now: number,
  unread = 0,
): string => {
  const me = agentId !== null && Object.hasOwn(s.agents, agentId) ? s.agents[agentId] : undefined;
  const lines: string[] = [
    me === undefined
      ? "[crewlatch] This repo is shared with other agents through a Crewlatch room."
      : `[crewlatch] You are ${safeName(me.name)} in this repo's Crewlatch room, shared with other agents.`,
  ];
  const online = Object.values(s.agents)
    .filter((a) => a.status !== "offline" && a.id !== agentId)
    .map((a) => {
      const m = Object.hasOwn(s.members, a.member_id) ? s.members[a.member_id] : undefined;
      return `${safeName(a.name, 28)}${m === undefined ? "" : ` (${safeName(m.name, 24)})`}`;
    })
    .sort();
  lines.push(online.length === 0 ? "Nobody else is online." : `Online: ${listed(online, 110)}.`);
  if (me !== undefined) {
    const mine = tasksOf(s, me.id).map((t) => {
      const id = safeName(t.id, 40);
      return `${id} (${t.status}, branch task/${id})`;
    });
    lines.push(mine.length === 0 ? "You hold no task." : `Your tasks: ${listed(mine, 130)}.`);
  }
  const ready = rankTasks(s, agentId ?? "", [], now).map((id) => safeName(id, 64));
  if (s.paused) lines.push("The room is paused: no new claims.");
  else lines.push(ready.length === 0 ? "No task is ready." : `Ready: ${listed(ready, 110)}.`);
  if (unread > 0) lines.push(`Unread messages: ${unread}. Call inbox to read them.`);
  lines.push(
    "Claim a task before working on it. Edits to files others have leased are blocked; don't work around that.",
  );
  const text = lines.join("\n");
  return text.length <= BUDGET.context ? text : `${text.slice(0, BUDGET.context - 1)}…`;
};
