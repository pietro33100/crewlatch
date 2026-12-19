// SPDX-License-Identifier: Apache-2.0
// The merge slot (spec §9): a FIFO queue, one holder, an expiry the holder
// renews. `task_update submit` is the slot request.
import { type Caller, callerAgent } from "../authz.js";
import { fail } from "../errors.js";
import { overlappingLeases } from "../leasing.js";
import { LIMITS, MINUTE_MS } from "../limits.js";
import type { Payload } from "../schemas.js";
import { own, sortedValues } from "../state.js";
import type { Tx } from "../tx.js";
import { grantNext, promoteReady } from "./flow.js";
import { releaseTaskLeases } from "./leases.js";
import { sendSystem } from "./messages.js";

const claimedBy = (tx: Tx, taskId: string, agentId: string) => {
  const t = own(tx.s.tasks, taskId);
  if (t === undefined) fail("not_found", `task ${taskId} doesn't exist`);
  if (t.claimant !== agentId) fail("forbidden", `task ${taskId} isn't yours`);
  return t;
};

/** rebase_needed to every other agent whose live leases cover a merged file. */
const rebaseNotices = (tx: Tx, taskId: string, sha: string, files: string[], author: string) => {
  // holder → the changed files their live leases cover, in file order.
  const hits = new Map<string, string[]>();
  for (const f of files) {
    for (const l of overlappingLeases(tx.s, [f], tx.now, (x) => x.holder !== author)) {
      const list = hits.get(l.holder) ?? [];
      if (list[list.length - 1] !== f) list.push(f);
      hits.set(l.holder, list);
    }
  }
  const notified: string[] = [];
  for (const a of sortedValues(tx.s.agents)) {
    const hit = hits.get(a.id);
    if (hit === undefined) continue;
    sendSystem(
      tx,
      `agent:${a.name}`,
      "rebase_needed",
      `task ${taskId} merged as ${sha.slice(0, 7)} and changed ${hit.length} file(s) you lease; rebase onto ${tx.s.settings.integration_branch}.`,
      { tasks: [taskId], paths: hit.slice(0, LIMITS.refs), contracts: [] },
    );
    notified.push(a.name);
  }
  return notified;
};

export const slotReportMerged = (tx: Tx, p: Payload<"slot_report_merged">, c: Caller) => {
  const agent = callerAgent(c);
  const t = claimedBy(tx, p.task_id, agent.id);
  if (t.status !== "merging") fail("conflict", `task ${t.id} doesn't hold the merge slot`);
  releaseTaskLeases(tx, t.id, "merged");
  tx.emit("slot_released", { task_id: t.id, reason: "merged" });
  tx.emit("task_merged", { id: t.id, sha: p.sha, files: p.files });
  const ready = promoteReady(tx);
  const notified = rebaseNotices(tx, t.id, p.sha, p.files, agent.id);
  const next = grantNext(tx);
  return { task_id: t.id, sha: p.sha, ready, notified, next };
};

export const slotBounce = (tx: Tx, p: Payload<"slot_bounce">, c: Caller) => {
  const agent = callerAgent(c);
  const t = claimedBy(tx, p.task_id, agent.id);
  if (t.status !== "queued" && t.status !== "merging") {
    fail("conflict", `task ${t.id} isn't queued or merging`);
  }
  if (t.status === "merging") tx.emit("slot_released", { task_id: t.id, reason: "bounced" });
  tx.emit("task_bounced", { id: t.id, reason: p.reason, note: p.note ?? null });
  const next = grantNext(tx);
  return { task_id: t.id, next };
};

export const slotRenew = (tx: Tx, p: Payload<"slot_renew">, c: Caller) => {
  const agent = callerAgent(c);
  const t = claimedBy(tx, p.task_id, agent.id);
  const { holder, expires_at } = tx.s.slot;
  if (holder !== t.id || expires_at === null || expires_at <= tx.now) {
    fail("conflict", `task ${t.id} doesn't hold a live merge slot`);
  }
  const next = tx.now + tx.s.settings.slot_ttl_min * MINUTE_MS;
  tx.emit("slot_renewed", { task_id: t.id, expires_at: next });
  return { task_id: t.id, expires_at: next };
};

export const slotReorder = (tx: Tx, p: Payload<"slot_reorder">) => {
  const cur = [...tx.s.slot.queue].sort();
  const want = [...p.queue].sort();
  if (cur.length !== want.length || cur.some((id, i) => id !== want[i])) {
    fail("bad_request", "the new order must be a permutation of the queue");
  }
  tx.emit("slot_reordered", { queue: [...p.queue] });
  return { queue: [...p.queue] };
};
