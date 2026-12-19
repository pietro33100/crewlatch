// SPDX-License-Identifier: Apache-2.0
// Agent presence. The relay sends connect and disconnect; agents send status
// and SessionEnd's offline.
import { type Caller, callerAgent } from "../authz.js";
import { fail } from "../errors.js";
import { LIMITS, MINUTE_MS } from "../limits.js";
import { agentName } from "../names.js";
import type { Payload } from "../schemas.js";
import { ACTIVE_STATUSES, own, type RoomState, sortedValues } from "../state.js";
import type { Tx } from "../tx.js";

/** Emits agent_offline with the abandonment deadline in force now (invariant 8). */
export const goOffline = (
  tx: Tx,
  agentId: string,
  reason: "disconnected" | "session_end" | "revoked",
): void => {
  const abandon_at = tx.now + tx.s.settings.abandon_grace_min * MINUTE_MS;
  tx.emit("agent_offline", { agent_id: agentId, reason, abandon_at });
};

const onlineCount = (s: RoomState): number =>
  Object.values(s.agents).filter((a) => a.status !== "offline").length;

/** The least recently seen offline agent that holds no task and no lease, if any. */
const forgettable = (s: RoomState): string | null => {
  const busy = new Set<string>();
  for (const l of Object.values(s.leases)) busy.add(l.holder);
  for (const t of Object.values(s.tasks)) {
    if (t.claimant !== null && ACTIVE_STATUSES.has(t.status)) busy.add(t.claimant);
  }
  const idle = sortedValues(s.agents).filter((a) => a.status === "offline" && !busy.has(a.id));
  idle.sort((a, b) => a.last_seen - b.last_seen);
  return idle[0]?.id ?? null;
};

export const agentConnect = (tx: Tx, p: Payload<"agent_connect">) => {
  const member = own(tx.s.members, p.member_id);
  if (member === undefined) fail("not_found", "no such member");
  if (member.revoked) fail("unauthorized", "unknown or revoked member");
  const existing = own(tx.s.agents, p.agent_id);
  const full = () => fail("too_large", "the room has too many connected agents");
  if (existing !== undefined) {
    if (existing.member_id !== member.id) fail("forbidden", "that agent belongs to another member");
    if (existing.status === "offline" && onlineCount(tx.s) >= LIMITS.agents) full();
    tx.emit("agent_connected", {
      agent_id: existing.id,
      machine_label: p.machine_label,
      cc_version: p.cc_version ?? existing.cc_version,
      branch: p.branch ?? existing.branch,
    });
    return { agent_id: existing.id, name: existing.name };
  }
  if (onlineCount(tx.s) >= LIMITS.agents) full();
  if (Object.keys(tx.s.agents).length >= LIMITS.agentRecords) {
    const old = forgettable(tx.s);
    if (old === null) fail("too_large", "the room has too many agents");
    tx.emit("agent_forgotten", { agent_id: old });
  }
  const name = agentName(p.agent_id, new Set(Object.values(tx.s.agents).map((a) => a.name)));
  tx.emit("agent_registered", {
    agent: {
      id: p.agent_id,
      name,
      member_id: member.id,
      machine_label: p.machine_label,
      cc_version: p.cc_version ?? null,
      branch: p.branch ?? null,
      status: "offline",
      last_seen: tx.now,
      offline_at: null,
      abandon_at: null,
    },
  });
  tx.emit("agent_connected", {
    agent_id: p.agent_id,
    machine_label: p.machine_label,
    cc_version: p.cc_version ?? null,
    branch: p.branch ?? null,
  });
  return { agent_id: p.agent_id, name };
};

export const agentDisconnect = (tx: Tx, p: Payload<"agent_disconnect">) => {
  const a = own(tx.s.agents, p.agent_id);
  if (a === undefined) fail("not_found", "no such agent");
  if (a.status === "offline") fail("conflict", "the agent is already offline");
  goOffline(tx, a.id, "disconnected");
  return { agent_id: a.id };
};

export const agentOffline = (tx: Tx, _p: Payload<"agent_offline">, c: Caller) => {
  const a = callerAgent(c);
  goOffline(tx, a.id, "session_end");
  return { agent_id: a.id };
};

export const agentStatus = (tx: Tx, p: Payload<"agent_status">, c: Caller) => {
  const a = callerAgent(c);
  tx.emit("agent_status", { agent_id: a.id, status: p.status, branch: p.branch ?? a.branch });
  return { agent_id: a.id, status: p.status };
};
