// SPDX-License-Identifier: Apache-2.0
// The command registry: who may send each command, and its handler.
import type { Audience, Caller } from "../authz.js";
import type { CommandType, Payload } from "../schemas.js";
import type { Tx } from "../tx.js";
import { agentConnect, agentDisconnect, agentOffline, agentStatus } from "./agents.js";
import { contractPublish, contractSubscribe } from "./contracts.js";
import { leaseAcquire, leaseRelease, leaseRenew } from "./leases.js";
import { send } from "./messages.js";
import {
  memberJoin,
  memberRevoke,
  roomCreate,
  roomPause,
  roomResume,
  settingsUpdate,
} from "./room.js";
import { slotBounce, slotRenew, slotReorder, slotReportMerged } from "./slot.js";
import { claimTask, taskApprove, taskCancel, taskImport, taskUpdate } from "./tasks.js";
import { tick } from "./tick.js";

export interface CommandDef<K extends CommandType> {
  audience: Audience;
  run: (tx: Tx, p: Payload<K>, c: Caller) => unknown;
}

export const COMMANDS: { [K in CommandType]: CommandDef<K> } = {
  room_create: { audience: "system", run: roomCreate },
  member_join: { audience: "system", run: memberJoin },
  agent_connect: { audience: "system", run: agentConnect },
  agent_disconnect: { audience: "system", run: agentDisconnect },
  tick: { audience: "system", run: tick },

  member_revoke: { audience: "admin", run: memberRevoke },
  settings_update: { audience: "admin", run: settingsUpdate },
  room_pause: { audience: "admin", run: roomPause },
  room_resume: { audience: "admin", run: roomResume },
  task_import: { audience: "admin", run: taskImport },
  task_approve: { audience: "admin", run: taskApprove },
  task_cancel: { audience: "admin", run: taskCancel },
  slot_reorder: { audience: "admin", run: slotReorder },

  agent_status: { audience: "agent", run: agentStatus },
  agent_offline: { audience: "agent", run: agentOffline },
  claim_task: { audience: "agent", run: claimTask },
  task_update: { audience: "agent", run: taskUpdate },
  lease_acquire: { audience: "agent", run: leaseAcquire },
  lease_renew: { audience: "agent", run: leaseRenew },
  lease_release: { audience: "agent", run: leaseRelease },
  slot_report_merged: { audience: "agent", run: slotReportMerged },
  slot_bounce: { audience: "agent", run: slotBounce },
  slot_renew: { audience: "agent", run: slotRenew },
  contract_publish: { audience: "agent", run: contractPublish },
  contract_subscribe: { audience: "agent", run: contractSubscribe },

  send: { audience: "member", run: send },
};
