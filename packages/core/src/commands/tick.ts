// SPDX-License-Identifier: Apache-2.0
// Housekeeping at deadlines (the relay's timer or alarm). Expiry is already
// enforced on read; tick turns it into events: expired leases, an expired slot
// (a bounce), and abandonment after the grace period (invariant 8): the later
// of the grace in force at disconnect and the current one.
import { MINUTE_MS } from "../limits.js";
import { ACTIVE_STATUSES, abandonDeadline, own, sortedValues } from "../state.js";
import type { Tx } from "../tx.js";
import { grantNext } from "./flow.js";

export const tick = (tx: Tx) => {
  const now = tx.now;
  for (const l of sortedValues(tx.s.leases)) {
    if (l.expires_at <= now) tx.emit("lease_expired", { lease_id: l.id });
  }

  const { holder, expires_at } = tx.s.slot;
  if (holder !== null && expires_at !== null && expires_at <= now) {
    tx.emit("slot_released", { task_id: holder, reason: "expired" });
    tx.emit("task_bounced", { id: holder, reason: "expired", note: "slot expired" });
  }

  const grace = tx.s.settings.abandon_grace_min * MINUTE_MS;
  for (const a of sortedValues(tx.s.agents)) {
    const due = abandonDeadline(a, grace);
    if (due === null || now < due) continue;
    const leases = sortedValues(tx.s.leases)
      .filter((l) => l.holder === a.id)
      .map((l) => l.id);
    const tasks = sortedValues(tx.s.tasks)
      .filter((t) => t.claimant === a.id && ACTIVE_STATUSES.has(t.status))
      .map((t) => t.id);
    if (leases.length === 0 && tasks.length === 0) continue;
    for (const id of leases) tx.emit("lease_released", { lease_id: id, reason: "abandoned" });
    for (const id of tasks) {
      if (own(tx.s.tasks, id)?.status === "merging") {
        tx.emit("slot_released", { task_id: id, reason: "abandoned" });
      }
      tx.emit("task_released", { id, reason: "abandoned", note: null });
    }
    tx.emit("agent_abandoned", { agent_id: a.id, tasks, leases });
  }

  grantNext(tx);
  return { events: tx.events.length };
};
