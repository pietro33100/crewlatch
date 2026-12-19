// SPDX-License-Identifier: Apache-2.0
// Follow-on steps that several commands share: readiness (invariant 7) and
// handing the merge slot to the head of the queue (invariant 4).
import { MINUTE_MS } from "../limits.js";
import { own, sortedValues } from "../state.js";
import type { Tx } from "../tx.js";

/** Moves every todo task whose dependencies are all merged to ready. */
export const promoteReady = (tx: Tx): string[] => {
  const ready: string[] = [];
  for (const t of sortedValues(tx.s.tasks)) {
    if (t.status !== "todo") continue;
    if (t.depends_on.every((d) => own(tx.s.tasks, d)?.status === "merged")) {
      tx.emit("task_ready", { id: t.id });
      ready.push(t.id);
    }
  }
  return ready;
};

/** If the slot is free, grants it to the head of the queue. */
export const grantNext = (tx: Tx): string | null => {
  const { holder, queue } = tx.s.slot;
  const head = queue[0];
  if (holder !== null || head === undefined) return null;
  tx.emit("slot_granted", {
    task_id: head,
    expires_at: tx.now + tx.s.settings.slot_ttl_min * MINUTE_MS,
  });
  return head;
};
