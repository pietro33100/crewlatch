// SPDX-License-Identifier: Apache-2.0
// Agent presence. The relay sends connect and disconnect; agents send status
// and SessionEnd's offline.
import { type Caller, callerAgent } from "../authz.js";
import { fail } from "../errors.js";
import { LIMITS } from "../limits.js";
import { agentName } from "../names.js";
import type { Payload } from "../schemas.js";
import { own } from "../state.js";
import type { Tx } from "../tx.js";

export const agentConnect = (tx: Tx, p: Payload<"agent_connect">) => {
  const member = own(tx.s.members, p.member_id);
  if (member === undefined) fail("not_found", "no such member");
  if (member.revoked) fail("unauthorized", "unknown or revoked member");
  const existing = own(tx.s.agents, p.agent_id);
  if (existing !== undefined) {
    if (existing.member_id !== member.id) fail("forbidden", "that agent belongs to another member");
    tx.emit("agent_connected", {
      agent_id: existing.id,
      machine_label: p.machine_label,
      cc_version: p.cc_version ?? existing.cc_version,
      branch: p.branch ?? existing.branch,
    });
    return { agent_id: existing.id, name: existing.name };
  }
  const agents = Object.values(tx.s.agents);
  if (agents.filter((a) => a.status !== "offline").length >= LIMITS.agents) {
    fail("too_large", "the room has too many connected agents");
  }
  const name = agentName(p.agent_id, new Set(agents.map((a) => a.name)));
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
  tx.emit("agent_offline", { agent_id: a.id, reason: "disconnected" });
  return { agent_id: a.id };
};

export const agentOffline = (tx: Tx, _p: Payload<"agent_offline">, c: Caller) => {
  const a = callerAgent(c);
  tx.emit("agent_offline", { agent_id: a.id, reason: "session_end" });
  return { agent_id: a.id };
};

export const agentStatus = (tx: Tx, p: Payload<"agent_status">, c: Caller) => {
  const a = callerAgent(c);
  tx.emit("agent_status", { agent_id: a.id, status: p.status, branch: p.branch ?? a.branch });
  return { agent_id: a.id, status: p.status };
};
