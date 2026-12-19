// SPDX-License-Identifier: Apache-2.0
// Room limits (DESIGN §9). The relay enforces connection rate limits; these are
// the state-size limits the engine itself enforces.

export const MINUTE_MS = 60_000;

export const LIMITS = {
  members: 100,
  agents: 50,
  tasks: 500,
  leases: 2000,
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
  /** How long a command id is remembered for idempotent retries (invariant 6). */
  idempotencyMs: 24 * 60 * MINUTE_MS,
} as const;
