// SPDX-License-Identifier: Apache-2.0
// Contracts (spec §5): a versioned pointer to shared types or API shapes.
import { type Caller, callerAgent } from "../authz.js";
import { fail } from "../errors.js";
import { LIMITS } from "../limits.js";
import type { Payload } from "../schemas.js";
import { ACTIVE_STATUSES, own } from "../state.js";
import type { Tx } from "../tx.js";
import { sendSystem } from "./messages.js";

const roomForContract = (tx: Tx): void => {
  if (Object.keys(tx.s.contracts).length >= LIMITS.contracts) {
    fail("too_large", "the room has too many contracts");
  }
};

const activeClaimant = (tx: Tx, taskId: string | null, agentId: string): boolean => {
  const t = taskId === null ? undefined : own(tx.s.tasks, taskId);
  return t !== undefined && t.claimant === agentId && ACTIVE_STATUSES.has(t.status);
};

export const contractPublish = (tx: Tx, p: Payload<"contract_publish">, c: Caller) => {
  const agent = callerAgent(c);
  if (p.task !== undefined) {
    if (own(tx.s.tasks, p.task) === undefined) fail("not_found", `task ${p.task} doesn't exist`);
    if (!activeClaimant(tx, p.task, agent.id)) {
      fail("forbidden", "only the task's claimant may publish for it");
    }
  }
  const cur = own(tx.s.contracts, p.name);
  if (cur === undefined) roomForContract(tx);
  const isNew = cur === undefined || cur.version === 0;
  if (!isNew && cur.owner_agent !== agent.id && !activeClaimant(tx, cur.owner_task, agent.id)) {
    fail("forbidden", "only the contract's owner may change it");
  }
  const version = (cur?.version ?? 0) + 1;
  const owner_task = p.task ?? cur?.owner_task ?? null;
  tx.emit("contract_published", {
    name: p.name,
    version,
    summary: p.summary,
    pointer: p.pointer,
    owner_agent: agent.id,
    owner_task,
  });
  const notified: string[] = [];
  for (const sub of [...(cur?.subscribers ?? [])].sort()) {
    const a = own(tx.s.agents, sub);
    if (a === undefined || a.id === agent.id) continue;
    sendSystem(
      tx,
      `agent:${a.name}`,
      "contract_changed",
      `contract ${p.name} changed to v${version}.`,
      {
        tasks: owner_task === null ? [] : [owner_task],
        paths: [],
        contracts: [p.name],
      },
    );
    notified.push(a.name);
  }
  return { name: p.name, version };
};

export const contractSubscribe = (tx: Tx, p: Payload<"contract_subscribe">, c: Caller) => {
  const agent = callerAgent(c);
  const cur = own(tx.s.contracts, p.name);
  if (cur?.subscribers.includes(agent.id)) fail("conflict", "already subscribed");
  if (cur === undefined) roomForContract(tx);
  tx.emit("contract_subscribed", { name: p.name, agent_id: agent.id });
  return { name: p.name, version: cur?.version ?? 0 };
};
