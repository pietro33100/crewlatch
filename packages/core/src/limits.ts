// SPDX-License-Identifier: Apache-2.0
// Room limits (DESIGN §9). The relay enforces connection rate limits; these are
// the state-size limits the engine itself enforces.

export const MINUTE_MS = 60_000;

export const LIMITS = {
  members: 100,
  /** Connected (not offline) agents. */
  agents: 50,
  /** Agent records kept, offline ones included; the oldest idle offline one is forgotten. */
  agentRecords: 200,
  tasks: 500,
  leases: 2000,
  /** One agent's share of the room's leases, so no agent can starve the rest. */
  leasesPerAgent: 500,
  /**
   * Leased patterns in the room, and one agent's share (A21). At 512 characters
   * each this is what bounds the size of a room's leases: about 5 MB.
   */
  patterns: 10_000,
  patternsPerAgent: 2_500,
  contracts: 200,
  /** Messages kept in room state (a ring); older ones stay in the event log. */
  messages: 1000,
  text: 500,
  summary: 1000,
  notes: 1000,
  patternsPerLease: 50,
  touches: 50,
  recentPaths: 20,
  mergedFiles: 1000,
  idsPerCommand: 100,
  dependsOn: 20,
  refs: 10,
  /** Messages one sender may send in `sendBurstMs`, and in a minute (A18). */
  sendBurst: 3,
  sendBurstMs: 10_000,
  sendPerMinute: 6,
  /** The same text to the same recipient within this long is a repeat. */
  sameTextMs: MINUTE_MS,
  /** Messages between agents, with no person involved, before a thread must wait for one. */
  exchanges: 6,
  /** A thread that has been quiet for this long starts afresh. */
  threadQuietMs: 30 * MINUTE_MS,
  /** How long a command id is remembered for idempotent retries (invariant 6). */
  idempotencyMs: 24 * 60 * MINUTE_MS,
} as const;
