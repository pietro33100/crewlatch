// SPDX-License-Identifier: Apache-2.0
// Tasks: import, approval, cancellation, claims and the claimant's updates
// (the DESIGN §10 state machine).
import { type Caller, callerAgent } from "../authz.js";
import { canonicalJson } from "../canon.js";
import { fail } from "../errors.js";
import { exclusiveConflict, splitShared } from "../leasing.js";
import { LIMITS, MINUTE_MS } from "../limits.js";
import { pickTask } from "../scheduler.js";
import { type Payload, TASK_SPEC_KEYS, type TaskSpec } from "../schemas.js";
import { ACTIVE_STATUSES, FINAL_STATUSES, own, type RoomState, type Task } from "../state.js";
import type { Tx } from "../tx.js";
import { grantNext, promoteReady } from "./flow.js";
import { grantLeases, holderName, releaseTaskLeases, takeOver } from "./leases.js";
import { sendSystem } from "./messages.js";

const specOf = (t: TaskSpec): Record<string, unknown> =>
  Object.fromEntries(TASK_SPEC_KEYS.map((k) => [k, t[k]]));

const allMerged = (s: RoomState, deps: readonly string[]): boolean =>
  deps.every((d) => own(s.tasks, d)?.status === "merged");

/** Refuses a dependency cycle in the room's graph after the import. */
const checkAcyclic = (s: RoomState, incoming: ReadonlyMap<string, TaskSpec>): void => {
  const depsOf = (id: string): readonly string[] =>
    incoming.get(id)?.depends_on ?? own(s.tasks, id)?.depends_on ?? [];
  const done = new Set<string>();
  for (const root of incoming.keys()) {
    if (done.has(root)) continue;
    // Iterative DFS; `onPath` holds the current chain.
    const onPath = new Set<string>([root]);
    const stack: Array<{ id: string; i: number }> = [{ id: root, i: 0 }];
    while (stack.length > 0) {
      const top = stack[stack.length - 1] as { id: string; i: number };
      const deps = depsOf(top.id);
      if (top.i >= deps.length) {
        stack.pop();
        onPath.delete(top.id);
        done.add(top.id);
        continue;
      }
      const next = deps[top.i] as string;
      top.i += 1;
      if (onPath.has(next)) fail("bad_request", "the import would create a dependency cycle");
      if (done.has(next)) continue;
      onPath.add(next);
      stack.push({ id: next, i: 0 });
    }
  }
};

export const taskImport = (tx: Tx, p: Payload<"task_import">) => {
  const incoming = new Map<string, TaskSpec>();
  for (const spec of p.tasks) {
    if (incoming.has(spec.id)) fail("bad_request", `task ${spec.id} appears twice in the import`);
    incoming.set(spec.id, spec);
  }
  for (const spec of p.tasks) {
    for (const d of spec.depends_on) {
      if (d === spec.id) fail("bad_request", `task ${spec.id} depends on itself`);
      if (!incoming.has(d) && own(tx.s.tasks, d) === undefined) {
        fail("not_found", `task ${spec.id} depends on unknown task ${d}`);
      }
    }
  }
  checkAcyclic(tx.s, incoming);
  const fresh = p.tasks.filter((t) => own(tx.s.tasks, t.id) === undefined).length;
  if (Object.keys(tx.s.tasks).length + fresh > LIMITS.tasks) {
    fail("too_large", "the room's task limit would be exceeded");
  }

  const added: string[] = [];
  const updated: string[] = [];
  const approved: string[] = [];
  for (const spec of p.tasks) {
    const cur = own(tx.s.tasks, spec.id);
    if (cur === undefined) {
      const task: Task = {
        ...spec,
        status: p.approve ? "todo" : "proposed",
        claimant: null,
        branch: null,
        lease_ids: [],
        note: null,
        merged_sha: null,
        updated_at: tx.now,
      };
      tx.emit("task_added", { task });
      added.push(spec.id);
      continue;
    }
    if (canonicalJson(specOf(cur)) !== canonicalJson(specOf(spec))) {
      if (ACTIVE_STATUSES.has(cur.status) || FINAL_STATUSES.has(cur.status)) {
        fail("conflict", `task ${spec.id} is ${cur.status} and can't be changed`);
      }
      const status =
        cur.status === "proposed"
          ? "proposed"
          : cur.status === "ready" && allMerged(tx.s, spec.depends_on)
            ? "ready"
            : "todo";
      tx.emit("task_updated", { id: spec.id, spec, status });
      updated.push(spec.id);
    }
    if (p.approve && own(tx.s.tasks, spec.id)?.status === "proposed") {
      tx.emit("task_approved", { id: spec.id });
      approved.push(spec.id);
    }
  }
  if (tx.events.length === 0) fail("conflict", "nothing to import: every task already matches");
  const ready = promoteReady(tx);
  return { added, updated, approved, ready };
};

export const taskApprove = (tx: Tx, p: Payload<"task_approve">) => {
  for (const id of p.ids) {
    const t = own(tx.s.tasks, id);
    if (t === undefined) fail("not_found", `task ${id} doesn't exist`);
    if (t.status !== "proposed") fail("conflict", `task ${id} isn't proposed`);
  }
  for (const id of p.ids) tx.emit("task_approved", { id });
  const ready = promoteReady(tx);
  return { approved: p.ids, ready };
};

export const taskCancel = (tx: Tx, p: Payload<"task_cancel">, c: Caller) => {
  const t = own(tx.s.tasks, p.id);
  if (t === undefined) fail("not_found", `task ${p.id} doesn't exist`);
  if (FINAL_STATUSES.has(t.status)) fail("conflict", `task ${p.id} is already ${t.status}`);
  releaseTaskLeases(tx, t.id, "cancelled");
  if (t.status === "merging") tx.emit("slot_released", { task_id: t.id, reason: "cancelled" });
  const worker =
    t.claimant !== null && t.claimant !== c.agent?.id ? own(tx.s.agents, t.claimant) : undefined;
  tx.emit("task_cancelled", { id: t.id });
  if (worker !== undefined) {
    sendSystem(
      tx,
      `agent:${worker.name}`,
      "system",
      `task ${t.id} was cancelled, and its leases are gone; stop working on it.`,
      { tasks: [t.id], paths: [], contracts: [] },
      "urgent",
    );
  }
  const next = grantNext(tx);
  return { id: t.id, next };
};

export const claimTask = (tx: Tx, p: Payload<"claim_task">, c: Caller) => {
  const agent = callerAgent(c);
  if (tx.s.paused) fail("paused", "the room is paused; no new claims");
  const id = p.id ?? pickTask(tx.s, agent.id, p.recent_paths, tx.now);
  if (id === null) fail("not_found", "no ready task is available");
  const t = own(tx.s.tasks, id);
  if (t === undefined) fail("not_found", `task ${id} doesn't exist`);
  if (t.status !== "ready") fail("conflict", `task ${id} is ${t.status}`);
  const parts = splitShared(tx.s.settings, t.touches);
  const clash = exclusiveConflict(tx.s, agent.id, parts.exclusive, tx.now);
  if (clash !== null) {
    fail("conflict", `task ${id} touches paths leased by ${holderName(tx, clash.holder)}`);
  }
  const branch = t.branch ?? `task/${id}`;
  tx.emit("task_claimed", { id, agent_id: agent.id, branch });
  takeOver(tx, agent.id, parts.exclusive);
  const ttl = tx.s.settings.lease_ttl_min * MINUTE_MS;
  const lease_ids = grantLeases(tx, agent.id, id, parts, ttl, false);
  return { task_id: id, branch, lease_ids };
};

export const taskUpdate = (tx: Tx, p: Payload<"task_update">, c: Caller) => {
  const agent = callerAgent(c);
  const t = own(tx.s.tasks, p.id);
  if (t === undefined) fail("not_found", `task ${p.id} doesn't exist`);
  if (t.claimant !== agent.id) fail("forbidden", `task ${p.id} isn't yours`);
  const note = p.note ?? null;
  const refuse = (): never =>
    fail("conflict", `can't ${p.action} task ${t.id} while it is ${t.status}`);
  switch (p.action) {
    case "progress":
      if (t.status !== "claimed" && t.status !== "blocked") refuse();
      tx.emit("task_progress", { id: t.id, note: note ?? t.note });
      break;
    case "blocked":
      if (t.status !== "claimed") refuse();
      tx.emit("task_blocked", { id: t.id, note });
      break;
    case "unblocked":
      if (t.status !== "blocked") refuse();
      tx.emit("task_unblocked", { id: t.id, note });
      break;
    case "release":
      if (t.status !== "claimed" && t.status !== "blocked") refuse();
      releaseTaskLeases(tx, t.id, "released");
      tx.emit("task_released", { id: t.id, reason: "released", note });
      break;
    case "submit":
      if (t.status !== "claimed") refuse();
      tx.emit("task_queued", { id: t.id });
      grantNext(tx);
      break;
  }
  const now = own(tx.s.tasks, t.id);
  return {
    id: t.id,
    status: now?.status ?? t.status,
    position: tx.s.slot.queue.indexOf(t.id) + 1,
  };
};
