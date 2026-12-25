// SPDX-License-Identifier: Apache-2.0
// File leases (spec §5). Only the holder renews or releases; an expired lease
// must be acquired again, with conflict checks.
import { type Caller, callerAgent } from "../authz.js";
import { fail } from "../errors.js";
import type { LeaseEndReason } from "../events.js";
import { exclusiveConflict, isLive, splitShared, yieldingLeases } from "../leasing.js";
import { LIMITS, MINUTE_MS } from "../limits.js";
import type { Payload } from "../schemas.js";
import { ACTIVE_STATUSES, type Lease, type LeaseMode, own } from "../state.js";
import type { Tx } from "../tx.js";

/** Holder name for a conflict message: names are constrained (§12), never free text. */
export const holderName = (tx: Tx, agentId: string): string =>
  own(tx.s.agents, agentId)?.name ?? "another agent";

const patternCount = (leases: readonly Lease[]): number =>
  leases.reduce((n, l) => n + l.patterns.length, 0);

/** Emits one lease per non-empty mode; returns the new ids, exclusive first. */
export const grantLeases = (
  tx: Tx,
  holder: string,
  task: string | null,
  parts: { exclusive: string[]; shared: string[] },
  ttlMs: number,
  auto: boolean,
): string[] => {
  const modes: Array<[LeaseMode, string[]]> = [
    ["exclusive", parts.exclusive],
    ["shared", parts.shared],
  ];
  const wanted = modes.filter(([, patterns]) => patterns.length > 0).length;
  if (Object.keys(tx.s.leases).length + wanted > LIMITS.leases) {
    fail("too_large", "the room has too many leases");
  }
  const mine = Object.values(tx.s.leases).filter((l) => l.holder === holder);
  const more = parts.exclusive.length + parts.shared.length;
  if (
    mine.length + wanted > LIMITS.leasesPerAgent ||
    patternCount(mine) + more > LIMITS.patternsPerAgent
  ) {
    fail("too_large", "this agent holds too many leases; release some or lease a directory");
  }
  if (patternCount(Object.values(tx.s.leases)) + more > LIMITS.patterns) {
    fail("too_large", "the room has too many leased files; lease directories instead");
  }
  const ids: string[] = [];
  for (const [mode, patterns] of modes) {
    if (patterns.length === 0) continue;
    const id = `L${tx.nextSeq}`;
    tx.emit("lease_acquired", {
      lease: {
        id,
        holder,
        task,
        patterns: [...patterns],
        mode,
        expires_at: tx.now + ttlMs,
        acquired_at: tx.now,
        auto,
      },
    });
    ids.push(id);
  }
  return ids;
};

/**
 * Ends the leases that give way to `agentId` (A16), who is about to lease
 * `patterns`. Call it once nothing conflicts.
 */
export const takeOver = (tx: Tx, agentId: string, patterns: readonly string[]): void => {
  for (const l of yieldingLeases(tx.s, agentId, patterns, tx.now)) {
    tx.emit("lease_released", { lease_id: l.id, reason: "taken_over" });
  }
};

export const releaseTaskLeases = (tx: Tx, taskId: string, reason: LeaseEndReason): void => {
  for (const id of [...(own(tx.s.tasks, taskId)?.lease_ids ?? [])]) {
    tx.emit("lease_released", { lease_id: id, reason });
  }
};

export const leaseAcquire = (tx: Tx, p: Payload<"lease_acquire">, c: Caller) => {
  const agent = callerAgent(c);
  if (p.task !== undefined) {
    const t = own(tx.s.tasks, p.task);
    if (t === undefined) fail("not_found", `task ${p.task} doesn't exist`);
    if (t.claimant !== agent.id || !ACTIVE_STATUSES.has(t.status)) {
      fail("forbidden", "a lease can only be linked to your own active task");
    }
  }
  const parts =
    p.mode === "shared"
      ? { exclusive: [], shared: p.patterns }
      : splitShared(tx.s.settings, p.patterns);
  const clash = exclusiveConflict(tx.s, agent.id, parts.exclusive, tx.now);
  if (clash !== null) fail("conflict", `those paths are leased by ${holderName(tx, clash.holder)}`);
  takeOver(tx, agent.id, parts.exclusive);
  const ttl = (p.minutes ?? tx.s.settings.lease_ttl_min) * MINUTE_MS;
  const lease_ids = grantLeases(tx, agent.id, p.task ?? null, parts, ttl, p.auto);
  return { lease_ids, shared: [...parts.shared], expires_at: tx.now + ttl };
};

const ownLease = (tx: Tx, id: string, agentId: string) => {
  const l = own(tx.s.leases, id);
  if (l === undefined) fail("not_found", `lease ${id} doesn't exist`);
  if (l.holder !== agentId) fail("forbidden", "only the holder may change a lease");
  return l;
};

export const leaseRenew = (tx: Tx, p: Payload<"lease_renew">, c: Caller) => {
  const agent = callerAgent(c);
  const leases = p.lease_ids.map((id) => ownLease(tx, id, agent.id));
  for (const l of leases) {
    if (!isLive(l, tx.now)) fail("conflict", `lease ${l.id} has expired; acquire it again`);
  }
  const expires_at = tx.now + (p.minutes ?? tx.s.settings.lease_ttl_min) * MINUTE_MS;
  for (const l of leases) tx.emit("lease_renewed", { lease_id: l.id, expires_at });
  return { lease_ids: p.lease_ids, expires_at };
};

export const leaseRelease = (tx: Tx, p: Payload<"lease_release">, c: Caller) => {
  const agent = callerAgent(c);
  for (const id of p.lease_ids) ownLease(tx, id, agent.id);
  for (const id of p.lease_ids) tx.emit("lease_released", { lease_id: id, reason: "released" });
  return { lease_ids: p.lease_ids };
};
