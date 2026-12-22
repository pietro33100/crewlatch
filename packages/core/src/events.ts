// SPDX-License-Identifier: Apache-2.0
// Events and the reducer: the only code that produces room state. Events carry
// every decided value (ids, expiries, names), so folding them needs no logic
// beyond bookkeeping, and replaying the log reproduces the state (invariant 5).
import { LIMITS } from "./limits.js";
import type { RoomSettings, TaskSpec } from "./schemas.js";
import {
  type Agent,
  type Contract,
  type Lease,
  type Member,
  type Message,
  own,
  type RoomState,
  type Task,
} from "./state.js";

export type ReleaseReason = "released" | "abandoned";
/** `taken_over`: it passed to another agent of the same member (A16). */
export type LeaseEndReason = "released" | "merged" | "cancelled" | "abandoned" | "taken_over";
export type SlotEndReason = "merged" | "bounced" | "expired" | "cancelled" | "abandoned";
export type BounceReason = "conflict" | "tests" | "other" | "expired";

export interface EventPayloads {
  room_created: { room_id: string; settings: RoomSettings };
  settings_updated: { settings: RoomSettings };
  member_joined: { member: Member };
  member_revoked: { member_id: string };
  agent_registered: { agent: Agent };
  agent_connected: {
    agent_id: string;
    machine_label: string;
    cc_version: string | null;
    branch: string | null;
  };
  agent_offline: {
    agent_id: string;
    reason: "disconnected" | "session_end" | "revoked";
    abandon_at: number;
  };
  agent_status: { agent_id: string; status: "online" | "busy" | "idle"; branch: string | null };
  agent_abandoned: { agent_id: string; tasks: string[]; leases: string[] };
  /** An offline agent holding nothing, dropped to make room (ADR 0009). */
  agent_forgotten: { agent_id: string };
  room_paused: Record<string, never>;
  room_resumed: Record<string, never>;
  task_added: { task: Task };
  task_updated: { id: string; spec: TaskSpec; status: "proposed" | "todo" | "ready" };
  task_approved: { id: string };
  task_ready: { id: string };
  task_claimed: { id: string; agent_id: string; branch: string };
  task_progress: { id: string; note: string | null };
  task_blocked: { id: string; note: string | null };
  task_unblocked: { id: string; note: string | null };
  task_released: { id: string; reason: ReleaseReason; note: string | null };
  task_queued: { id: string };
  task_bounced: { id: string; reason: BounceReason; note: string | null };
  task_merged: { id: string; sha: string; files: string[] };
  task_cancelled: { id: string };
  lease_acquired: { lease: Lease };
  lease_renewed: { lease_id: string; expires_at: number };
  lease_released: { lease_id: string; reason: LeaseEndReason };
  lease_expired: { lease_id: string };
  slot_granted: { task_id: string; expires_at: number };
  slot_renewed: { task_id: string; expires_at: number };
  slot_released: { task_id: string; reason: SlotEndReason };
  slot_reordered: { queue: string[] };
  message_sent: { message: Message };
  contract_published: {
    name: string;
    version: number;
    summary: string;
    pointer: string;
    owner_agent: string;
    owner_task: string | null;
  };
  contract_subscribed: { name: string; agent_id: string };
}

export type EventType = keyof EventPayloads;

export type RoomEvent = {
  [K in EventType]: { seq: number; at: number; type: K; payload: EventPayloads[K] };
}[EventType];

/** A state whose records are private copies, so they can be written in place. */
export type Draft = RoomState;

/**
 * Shallow-copies the records of `s`. Entities inside stay shared with `s`, so
 * the reducer always replaces an entity instead of mutating it.
 */
export const beginDraft = (s: RoomState): Draft => ({
  ...s,
  members: { ...s.members },
  agents: { ...s.agents },
  tasks: { ...s.tasks },
  leases: { ...s.leases },
  contracts: { ...s.contracts },
  slot: { ...s.slot },
});

const patch = <T extends object>(rec: Record<string, T>, id: string, p: Partial<T>): void => {
  const cur = own(rec, id);
  if (cur === undefined) throw new Error(`event refers to a missing entity ${id}`);
  rec[id] = { ...cur, ...p };
};

const patchTask = (s: Draft, id: string, p: Partial<Task>, at: number): void =>
  patch(s.tasks, id, { ...p, updated_at: at });

const dequeue = (s: Draft, id: string): void => {
  if (s.slot.queue.includes(id))
    s.slot = { ...s.slot, queue: s.slot.queue.filter((x) => x !== id) };
};

const dropLease = (s: Draft, id: string, at: number): void => {
  const l = own(s.leases, id);
  if (l === undefined) throw new Error(`event refers to a missing lease ${id}`);
  delete s.leases[id]; // the draft's record is a private copy
  if (l.task !== null) {
    const t = own(s.tasks, l.task);
    if (t !== undefined)
      patchTask(s, l.task, { lease_ids: t.lease_ids.filter((x) => x !== id) }, at);
  }
};

const copySettings = (x: RoomSettings): RoomSettings => ({
  ...x,
  shared_paths: [...x.shared_paths],
});

const copySpec = (x: TaskSpec): TaskSpec => ({
  ...x,
  touches: [...x.touches],
  depends_on: [...x.depends_on],
  contracts_in: [...x.contracts_in],
  contracts_out: [...x.contracts_out],
});

const copyMessage = (m: Message): Message => ({
  ...m,
  prompted: m.prompted ?? false, // missing in events from before A18
  reached: [...(m.reached ?? [])], // likewise
  from: m.from === null ? null : { ...m.from },
  refs: { tasks: [...m.refs.tasks], paths: [...m.refs.paths], contracts: [...m.refs.contracts] },
});

const placeholderContract = (name: string, at: number): Contract => ({
  name,
  version: 0,
  summary: "",
  pointer: null,
  owner_agent: null,
  owner_task: null,
  subscribers: [],
  updated_at: at,
});

/** Folds one event into a draft, in place. Throws on an event that doesn't fit. */
export const foldEvent = (s: Draft, e: RoomEvent): void => {
  if (e.seq !== s.seq + 1) throw new Error(`event seq ${e.seq} doesn't follow ${s.seq}`);
  if (!(e.at >= s.clock)) throw new Error(`event time ${e.at} is before ${s.clock}`);
  s.seq = e.seq;
  s.clock = e.at;
  const at = e.at;
  switch (e.type) {
    case "room_created":
      s.room_id = e.payload.room_id;
      s.created_at = at;
      s.settings = copySettings(e.payload.settings);
      return;
    case "settings_updated":
      s.settings = copySettings(e.payload.settings);
      return;
    case "member_joined":
      s.members[e.payload.member.id] = { ...e.payload.member };
      return;
    case "member_revoked":
      patch(s.members, e.payload.member_id, { revoked: true });
      return;
    case "agent_registered":
      s.agents[e.payload.agent.id] = { ...e.payload.agent };
      return;
    case "agent_connected": {
      const { agent_id, machine_label, cc_version, branch } = e.payload;
      patch(s.agents, agent_id, {
        status: "online",
        offline_at: null,
        machine_label,
        cc_version,
        branch,
        last_seen: at,
        abandon_at: null,
      });
      return;
    }
    case "agent_offline":
      patch(s.agents, e.payload.agent_id, {
        status: "offline",
        offline_at: at,
        abandon_at: e.payload.abandon_at,
        last_seen: at,
      });
      return;
    case "agent_status":
      patch(s.agents, e.payload.agent_id, {
        status: e.payload.status,
        branch: e.payload.branch,
        last_seen: at,
      });
      return;
    case "agent_abandoned":
      // A record of the release; the lease and task events did the work.
      return;
    case "agent_forgotten": {
      const id = e.payload.agent_id;
      if (own(s.agents, id) === undefined) throw new Error(`event refers to a missing agent ${id}`);
      delete s.agents[id];
      for (const c of Object.values(s.contracts)) {
        if (c.subscribers.includes(id)) {
          s.contracts[c.name] = { ...c, subscribers: c.subscribers.filter((x) => x !== id) };
        }
      }
      return;
    }
    case "room_paused":
      s.paused = true;
      return;
    case "room_resumed":
      s.paused = false;
      return;
    case "task_added": {
      const t = e.payload.task;
      s.tasks[t.id] = { ...t, ...copySpec(t), lease_ids: [...t.lease_ids], updated_at: at };
      return;
    }
    case "task_updated":
      patchTask(s, e.payload.id, { ...copySpec(e.payload.spec), status: e.payload.status }, at);
      return;
    case "task_approved":
      patchTask(s, e.payload.id, { status: "todo" }, at);
      return;
    case "task_ready":
      patchTask(s, e.payload.id, { status: "ready" }, at);
      return;
    case "task_claimed":
      patchTask(
        s,
        e.payload.id,
        { status: "claimed", claimant: e.payload.agent_id, branch: e.payload.branch, note: null },
        at,
      );
      return;
    case "task_progress":
      patchTask(s, e.payload.id, { note: e.payload.note }, at);
      return;
    case "task_blocked":
      patchTask(s, e.payload.id, { status: "blocked", note: e.payload.note }, at);
      return;
    case "task_unblocked":
      patchTask(s, e.payload.id, { status: "claimed", note: e.payload.note }, at);
      return;
    case "task_released":
      patchTask(
        s,
        e.payload.id,
        { status: "ready", claimant: null, lease_ids: [], note: e.payload.note },
        at,
      );
      dequeue(s, e.payload.id);
      return;
    case "task_queued":
      patchTask(s, e.payload.id, { status: "queued" }, at);
      s.slot = { ...s.slot, queue: [...s.slot.queue, e.payload.id] };
      return;
    case "task_bounced":
      patchTask(s, e.payload.id, { status: "claimed", note: e.payload.note }, at);
      dequeue(s, e.payload.id);
      return;
    case "task_merged":
      patchTask(
        s,
        e.payload.id,
        { status: "merged", merged_sha: e.payload.sha, lease_ids: [] },
        at,
      );
      return;
    case "task_cancelled":
      patchTask(s, e.payload.id, { status: "cancelled", claimant: null, lease_ids: [] }, at);
      dequeue(s, e.payload.id);
      return;
    case "lease_acquired": {
      const l = { ...e.payload.lease, patterns: [...e.payload.lease.patterns] };
      s.leases[l.id] = l;
      if (l.task !== null) {
        const t = own(s.tasks, l.task);
        if (t === undefined) throw new Error(`lease ${l.id} refers to a missing task`);
        patchTask(s, l.task, { lease_ids: [...t.lease_ids, l.id] }, at);
      }
      return;
    }
    case "lease_renewed":
      patch(s.leases, e.payload.lease_id, { expires_at: e.payload.expires_at });
      return;
    case "lease_released":
    case "lease_expired":
      dropLease(s, e.payload.lease_id, at);
      return;
    case "slot_granted":
      s.slot = {
        holder: e.payload.task_id,
        expires_at: e.payload.expires_at,
        queue: s.slot.queue.filter((x) => x !== e.payload.task_id),
      };
      patchTask(s, e.payload.task_id, { status: "merging" }, at);
      return;
    case "slot_renewed":
      s.slot = { ...s.slot, expires_at: e.payload.expires_at };
      return;
    case "slot_released":
      s.slot = { ...s.slot, holder: null, expires_at: null };
      return;
    case "slot_reordered":
      s.slot = { ...s.slot, queue: [...e.payload.queue] };
      return;
    case "message_sent": {
      const next = [...s.messages, copyMessage(e.payload.message)];
      s.messages = next.length > LIMITS.messages ? next.slice(-LIMITS.messages) : next;
      return;
    }
    case "contract_published": {
      const p = e.payload;
      const cur = own(s.contracts, p.name) ?? placeholderContract(p.name, at);
      s.contracts[p.name] = {
        ...cur,
        version: p.version,
        summary: p.summary,
        pointer: p.pointer,
        owner_agent: p.owner_agent,
        owner_task: p.owner_task,
        updated_at: at,
      };
      return;
    }
    case "contract_subscribed": {
      const cur = own(s.contracts, e.payload.name) ?? placeholderContract(e.payload.name, at);
      s.contracts[e.payload.name] = {
        ...cur,
        subscribers: [...cur.subscribers, e.payload.agent_id],
      };
      return;
    }
    default: {
      // Exhaustive: an event type this reducer doesn't know is a bug, not a no-op.
      const unknown: never = e;
      throw new Error(`unknown event type ${(unknown as { type: string }).type}`);
    }
  }
};

/** Pure reducer: returns a new state and leaves `s` untouched. */
export const reduceEvent = (s: RoomState, e: RoomEvent): RoomState => {
  const d = beginDraft(s);
  foldEvent(d, e);
  return d;
};
