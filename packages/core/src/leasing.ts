// SPDX-License-Identifier: Apache-2.0
// Lease queries shared by claims, the scheduler and the edit check. Expiry is
// checked against `now` on every read (invariant 3); tick only tidies up.
import { covers, type MatchOptions, overlaps, within } from "./patterns.js";
import type { RoomSettings } from "./schemas.js";
import { type Lease, type RoomState, sortedValues } from "./state.js";

export const matchOpts = (s: RoomState): MatchOptions => ({
  caseInsensitive: s.settings.case_insensitive,
});

export const isLive = (l: Lease, now: number): boolean => l.expires_at > now;

/** Splits patterns into those that need an exclusive lease and those under shared_paths. */
export const splitShared = (
  settings: RoomSettings,
  patterns: readonly string[],
): { exclusive: string[]; shared: string[] } => {
  const o = { caseInsensitive: settings.case_insensitive };
  const exclusive: string[] = [];
  const shared: string[] = [];
  for (const p of patterns) {
    (settings.shared_paths.some((s) => within(p, s, o)) ? shared : exclusive).push(p);
  }
  return { exclusive, shared };
};

/** The first live exclusive lease of another agent that overlaps any of `patterns`. */
export const exclusiveConflict = (
  s: RoomState,
  agentId: string,
  patterns: readonly string[],
  now: number,
): Lease | null => {
  if (patterns.length === 0) return null;
  const o = matchOpts(s);
  for (const l of sortedValues(s.leases)) {
    if (l.mode !== "exclusive" || l.holder === agentId || !isLive(l, now)) continue;
    if (l.patterns.some((q) => patterns.some((p) => overlaps(p, q, o)))) return l;
  }
  return null;
};

/** Whether a live lease covers the exact file `path`. */
export const leaseCovers = (s: RoomState, l: Lease, path: string, now: number): boolean =>
  isLive(l, now) && l.patterns.some((p) => covers(p, path, matchOpts(s)));
