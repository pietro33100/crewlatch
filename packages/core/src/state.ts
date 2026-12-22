// SPDX-License-Identifier: Apache-2.0
// Room state (spec §5). JSON-plain: records, arrays, strings, numbers, booleans
// and null, so a snapshot is JSON.stringify and replay compares with deep
// equality. Only reduceEvent (events.ts) produces new states.
import type { PRIORITIES, RoomSettings, TaskSpec } from "./schemas.js";
import { RoomSettingsSchema } from "./schemas.js";

export type Role = "admin" | "member";

/** A human. Token hashes live in relay storage (ADR 0004), never here. */
export interface Member {
  id: string;
  name: string;
  role: Role;
  revoked: boolean;
  joined_at: number;
}

export type AgentStatus = "online" | "busy" | "idle" | "offline";

/** One Claude Code session (its subagents act as the same agent). */
export interface Agent {
  id: string;
  name: string;
  member_id: string;
  machine_label: string;
  cc_version: string | null;
  branch: string | null;
  status: AgentStatus;
  last_seen: number;
  offline_at: number | null;
  /** offline_at plus the grace in force at disconnect (invariant 8, ADR 0009). */
  abandon_at: number | null;
}

export type TaskStatus =
  | "proposed"
  | "todo"
  | "ready"
  | "claimed"
  | "blocked"
  | "queued"
  | "merging"
  | "merged"
  | "cancelled";

export interface Task extends TaskSpec {
  status: TaskStatus;
  /** The agent holding the task; kept on `merged` as its author. */
  claimant: string | null;
  /** `task/<id>` from the first claim on; it stays linked after a release. */
  branch: string | null;
  lease_ids: string[];
  /** The latest note from the claimant or the slot (peer text: data only). */
  note: string | null;
  merged_sha: string | null;
  updated_at: number;
}

export type LeaseMode = "exclusive" | "shared";

export interface Lease {
  id: string;
  holder: string;
  task: string | null;
  patterns: string[];
  mode: LeaseMode;
  expires_at: number;
  acquired_at: number;
  /** Taken by the edit gate's auto-lease policy rather than asked for. */
  auto: boolean;
}

export type MessageType =
  | "question"
  | "answer"
  | "heads_up"
  | "blocked"
  | "unblocked"
  | "done"
  | "contract_changed"
  | "rebase_needed"
  | "system";

export type Priority = (typeof PRIORITIES)[number];

export interface Refs {
  tasks: string[];
  paths: string[];
  contracts: string[];
}

export interface Message {
  /** The seq of the message_sent event. */
  seq: number;
  at: number;
  /** null for messages the room itself sends. */
  from: { member_id: string; agent_id: string | null } | null;
  to: string;
  /** Whom a `task:` or `path:` address meant when this was sent; later they may not hold it. */
  reached: string[];
  type: MessageType;
  /** Peer text: stored and shown as data, never interpreted. */
  text: string;
  refs: Refs;
  priority: Priority;
  thread: number;
  reply_to: number | null;
  /** Sent by an agent in a turn that a person started (A18). */
  prompted: boolean;
}

export interface Contract {
  name: string;
  /** 0 until first published (a subscription can come first). */
  version: number;
  summary: string;
  pointer: string | null;
  owner_agent: string | null;
  owner_task: string | null;
  subscribers: string[];
  updated_at: number;
}

export interface Slot {
  holder: string | null;
  expires_at: number | null;
  queue: string[];
}

export interface RoomState {
  room_id: string | null;
  created_at: number | null;
  seq: number;
  /** The time of the last event. Core's clock never goes back past it (ADR 0009). */
  clock: number;
  settings: RoomSettings;
  members: Record<string, Member>;
  agents: Record<string, Agent>;
  tasks: Record<string, Task>;
  leases: Record<string, Lease>;
  /** A ring of the most recent messages; older ones remain in the event log. */
  messages: Message[];
  contracts: Record<string, Contract>;
  slot: Slot;
  paused: boolean;
}

export const DEFAULT_SETTINGS: RoomSettings = RoomSettingsSchema.parse({});

export const emptyState = (): RoomState => ({
  room_id: null,
  created_at: null,
  seq: 0,
  clock: 0,
  settings: { ...DEFAULT_SETTINGS, shared_paths: [] },
  members: {},
  agents: {},
  tasks: {},
  leases: {},
  messages: [],
  contracts: {},
  slot: { holder: null, expires_at: null, queue: [] },
  paused: false,
});

export const ACTIVE_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "claimed",
  "blocked",
  "queued",
  "merging",
]);
export const FINAL_STATUSES: ReadonlySet<TaskStatus> = new Set(["merged", "cancelled"]);

/** Record lookup that ignores Object.prototype (ids are peer-chosen strings). */
export const own = <T>(rec: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(rec, key) ? rec[key] : undefined;

/** The time core acts at: the caller's clock, but never before the last event. */
export const effectiveNow = (s: RoomState, now: number): number => Math.max(now, s.clock);

/**
 * When an offline agent's work is released: after the grace in force when it
 * went offline and after the current grace, so changing the setting never
 * shortens anyone's grace period.
 */
export const abandonDeadline = (a: Agent, graceMs: number): number | null =>
  a.status !== "offline" || a.offline_at === null
    ? null
    : Math.max(a.abandon_at ?? a.offline_at, a.offline_at + graceMs);

/** Values ordered by key, so iteration never depends on insertion history. */
export const sortedValues = <T>(rec: Record<string, T>): T[] =>
  Object.keys(rec)
    .sort()
    .map((k) => rec[k] as T);
