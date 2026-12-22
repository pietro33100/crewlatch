// SPDX-License-Identifier: Apache-2.0
// Room lifecycle, members and settings.
import { fail } from "../errors.js";
import { LIMITS } from "../limits.js";
import type { Payload } from "../schemas.js";
import { own, sortedValues } from "../state.js";
import type { Tx } from "../tx.js";
import { goOffline } from "./agents.js";
import { sendSystem } from "./messages.js";

export const roomCreate = (tx: Tx, p: Payload<"room_create">) => {
  if (tx.s.room_id !== null) fail("conflict", "the room already exists");
  tx.emit("room_created", { room_id: p.room_id, settings: p.settings });
  tx.emit("member_joined", {
    member: {
      id: p.admin.member_id,
      name: p.admin.name,
      role: "admin",
      revoked: false,
      joined_at: tx.now,
    },
  });
  return { room_id: p.room_id, member_id: p.admin.member_id };
};

export const memberJoin = (tx: Tx, p: Payload<"member_join">) => {
  if (own(tx.s.members, p.member_id) !== undefined) fail("conflict", "that member already exists");
  if (Object.keys(tx.s.members).length >= LIMITS.members) fail("too_large", "the room is full");
  tx.emit("member_joined", {
    member: { id: p.member_id, name: p.name, role: p.role, revoked: false, joined_at: tx.now },
  });
  return { member_id: p.member_id };
};

export const memberRevoke = (tx: Tx, p: Payload<"member_revoke">) => {
  const m = own(tx.s.members, p.member_id);
  if (m === undefined) fail("not_found", "no such member");
  if (m.revoked) fail("conflict", "that member is already revoked");
  const admins = Object.values(tx.s.members).filter((x) => x.role === "admin" && !x.revoked);
  if (m.role === "admin" && admins.length <= 1) fail("conflict", "the last admin can't be revoked");
  tx.emit("member_revoked", { member_id: m.id });
  // Their agents go offline now; abandonment releases their work after the grace period.
  for (const a of sortedValues(tx.s.agents)) {
    if (a.member_id === m.id && a.status !== "offline") {
      goOffline(tx, a.id, "revoked");
    }
  }
  return { member_id: m.id };
};

export const settingsUpdate = (tx: Tx, p: Payload<"settings_update">) => {
  const cur = tx.s.settings;
  const patch = p.settings;
  if (patch.case_insensitive !== undefined && patch.case_insensitive !== cur.case_insensitive) {
    fail("bad_request", "case_insensitive is fixed when the room is created");
  }
  const next = { ...cur };
  if (patch.integration_branch !== undefined) next.integration_branch = patch.integration_branch;
  if (patch.shared_paths !== undefined) next.shared_paths = patch.shared_paths;
  if (patch.edit_policy !== undefined) next.edit_policy = patch.edit_policy;
  if (patch.lease_ttl_min !== undefined) next.lease_ttl_min = patch.lease_ttl_min;
  if (patch.abandon_grace_min !== undefined) next.abandon_grace_min = patch.abandon_grace_min;
  if (patch.slot_ttl_min !== undefined) next.slot_ttl_min = patch.slot_ttl_min;
  tx.emit("settings_updated", { settings: next });
  return { settings: { ...next, shared_paths: [...next.shared_paths] } };
};

const announce = (tx: Tx, text: string): void => {
  sendSystem(tx, "all", "system", text, { tasks: [], paths: [], contracts: [] });
};

export const roomPause = (tx: Tx) => {
  if (tx.s.paused) fail("conflict", "the room is already paused");
  tx.emit("room_paused", {});
  announce(tx, "the room is paused: no new claims until an admin resumes it.");
  return { paused: true };
};

export const roomResume = (tx: Tx) => {
  if (!tx.s.paused) fail("conflict", "the room isn't paused");
  tx.emit("room_resumed", {});
  announce(tx, "the room goes on: tasks can be claimed again.");
  return { paused: false };
};
