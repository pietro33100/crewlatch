// SPDX-License-Identifier: Apache-2.0
// Read-only queries over room state: the edit check that the local gate and the
// pre-commit guard share, and the next deadline the relay sets its alarm for.
import { givesWay, isLive, matchOpts, overlappingLeases } from "./leasing.js";
import { MINUTE_MS } from "./limits.js";
import { covers, normalizePath } from "./patterns.js";
import type { RoomSettings } from "./schemas.js";
import {
  ACTIVE_STATUSES,
  abandonDeadline,
  effectiveNow,
  type Lease,
  own,
  type RoomState,
  sortedValues,
} from "./state.js";

export type EditCheck =
  | { kind: "invalid" }
  | { kind: "shared_path"; path: string }
  | {
      kind: "blocked";
      path: string;
      lease: Lease;
      holder: { agent_id: string; name: string; member_name: string | null };
    }
  | { kind: "mine"; path: string; lease: Lease }
  | { kind: "free"; path: string; policy: RoomSettings["edit_policy"] };

/**
 * May `agentId` edit `path` now? Order (ADR 0009): shared_paths, then another
 * agent's live exclusive lease (blocked, even if I hold a shared lease too; but
 * free if it gives way to me, A16), then a live lease of mine, then free under
 * the room's edit policy.
 */
export const checkEdit = (
  s: RoomState,
  agentId: string,
  rawPath: string,
  at: number,
): EditCheck => {
  const r = normalizePath(rawPath);
  // A file literally named `**` would read as a directory prefix; refuse it.
  if (!r.ok || r.value === "**" || r.value.endsWith("/**")) return { kind: "invalid" };
  const path = r.value;
  const now = effectiveNow(s, at);
  const o = matchOpts(s);
  if (s.settings.shared_paths.some((p) => covers(p, path, o))) return { kind: "shared_path", path };
  const leases = overlappingLeases(s, [path], now);
  const others = leases.filter((l) => l.holder !== agentId && l.mode === "exclusive");
  const other = others.find((l) => !givesWay(s, l, agentId, [path]));
  if (other !== undefined) {
    const agent = own(s.agents, other.holder);
    const member = agent === undefined ? undefined : own(s.members, agent.member_id);
    return {
      kind: "blocked",
      path,
      lease: other,
      holder: {
        agent_id: other.holder,
        name: agent?.name ?? other.holder,
        member_name: member?.name ?? null,
      },
    };
  }
  // Left by a session of the same member (A16): free, so that whoever edits it leases it.
  if (others.length > 0) return { kind: "free", path, policy: s.settings.edit_policy };
  const mine = leases.find((l) => l.holder === agentId);
  if (mine !== undefined) return { kind: "mine", path, lease: mine };
  return { kind: "free", path, policy: s.settings.edit_policy };
};

/** The earliest time a tick would change something, or null if none is pending. */
export const nextDeadline = (s: RoomState): number | null => {
  let next = Number.POSITIVE_INFINITY;
  for (const l of Object.values(s.leases)) next = Math.min(next, l.expires_at);
  if (s.slot.expires_at !== null) next = Math.min(next, s.slot.expires_at);
  const grace = s.settings.abandon_grace_min * MINUTE_MS;
  const holders = new Set<string>();
  for (const l of Object.values(s.leases)) holders.add(l.holder);
  for (const t of Object.values(s.tasks)) {
    if (t.claimant !== null && ACTIVE_STATUSES.has(t.status)) holders.add(t.claimant);
  }
  for (const id of holders) {
    const a = own(s.agents, id);
    const due = a === undefined ? null : abandonDeadline(a, grace);
    if (due !== null) next = Math.min(next, due);
  }
  return Number.isFinite(next) ? next : null;
};

/** Live leases held by an agent. */
export const leasesOf = (s: RoomState, agentId: string, at: number): Lease[] => {
  const now = effectiveNow(s, at);
  return sortedValues(s.leases).filter((l) => l.holder === agentId && isLive(l, now));
};
