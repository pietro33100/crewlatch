// SPDX-License-Identifier: Apache-2.0
// claim_task with no id (spec §7): ready tasks whose touches don't conflict with
// another agent's live exclusive lease, ranked by priority, then tasks
// unblocked, then warm paths, then smaller size, then id.
import { exclusiveConflict, matchOpts, splitShared } from "./leasing.js";
import { covers } from "./patterns.js";
import { effectiveNow, FINAL_STATUSES, type RoomState, sortedValues, type Task } from "./state.js";

const SIZE_RANK: Record<Task["size"], number> = { S: 0, M: 1, L: 2 };

export const rankTasks = (
  s: RoomState,
  agentId: string,
  recentPaths: readonly string[],
  at: number,
): string[] => {
  const now = effectiveNow(s, at);
  const tasks = sortedValues(s.tasks);
  const unblocks = new Map<string, number>();
  for (const t of tasks) {
    if (FINAL_STATUSES.has(t.status)) continue;
    for (const d of t.depends_on) unblocks.set(d, (unblocks.get(d) ?? 0) + 1);
  }
  const o = matchOpts(s);
  const warm = (t: Task): number =>
    recentPaths.filter((p) => t.touches.some((q) => covers(q, p, o))).length;
  return tasks
    .filter((t) => t.status === "ready")
    .filter(
      (t) =>
        exclusiveConflict(s, agentId, splitShared(s.settings, t.touches).exclusive, now) === null,
    )
    .map((t) => ({ t, u: unblocks.get(t.id) ?? 0, w: warm(t) }))
    .sort(
      (a, b) =>
        b.t.priority - a.t.priority ||
        b.u - a.u ||
        b.w - a.w ||
        SIZE_RANK[a.t.size] - SIZE_RANK[b.t.size] ||
        (a.t.id < b.t.id ? -1 : a.t.id > b.t.id ? 1 : 0),
    )
    .map((x) => x.t.id);
};

export const pickTask = (
  s: RoomState,
  agentId: string,
  recentPaths: readonly string[],
  now: number,
): string | null => rankTasks(s, agentId, recentPaths, now)[0] ?? null;
