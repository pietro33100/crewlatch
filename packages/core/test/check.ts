// SPDX-License-Identifier: Apache-2.0
// Invariant checkers (spec §6), shared by the walk-based property tests.
import { expect } from "vitest";
import {
  checkEdit,
  effectiveNow,
  type Lease,
  overlaps,
  type RoomEvent,
  type RoomState,
  replay,
  within,
} from "../src/index.js";
import type { Room } from "./helpers.js";

const ACTIVE = new Set(["claimed", "blocked", "queued", "merging"]);

/** Inv 1: every active task has exactly one claimant; inactive ones have none (merged keeps its author). */
export const checkClaimants = (s: RoomState): void => {
  for (const t of Object.values(s.tasks)) {
    if (ACTIVE.has(t.status)) {
      expect(t.claimant, `task ${t.id} is ${t.status}`).not.toBeNull();
      expect(s.agents[t.claimant as string], `claimant of ${t.id}`).toBeDefined();
    } else if (t.status !== "merged") {
      expect(t.claimant, `task ${t.id} is ${t.status}`).toBeNull();
    }
  }
};

/** Inv 2: no two unexpired exclusive leases held by different agents overlap. */
export const checkExclusiveLeases = (s: RoomState, now: number): void => {
  const live = Object.values(s.leases).filter((l) => l.mode === "exclusive" && l.expires_at > now);
  const ci = s.settings.case_insensitive;
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const a = live[i];
      const b = live[j];
      if (a === undefined || b === undefined || a.holder === b.holder) continue;
      for (const p of a.patterns) {
        for (const q of b.patterns) {
          expect(
            overlaps(p, q, { caseInsensitive: ci }),
            `${a.id}(${a.holder}) ${p} vs ${b.id}(${b.holder}) ${q}`,
          ).toBe(false);
        }
      }
    }
  }
};

/** Inv 3 (read side): whatever checkEdit reports as blocking is an unexpired exclusive lease. */
export const checkExpiredNeverBlocks = (s: RoomState, now: number, agents: string[]): void => {
  for (const l of Object.values(s.leases)) {
    for (const p of l.patterns) {
      const path = p.endsWith("/**") ? `${p.slice(0, -3)}/f.ts` : p;
      for (const a of agents) {
        const r = checkEdit(s, a, path, now);
        if (r.kind === "blocked") {
          expect(r.lease.expires_at, `blocking lease ${r.lease.id} must be live`).toBeGreaterThan(
            now,
          );
          expect(r.lease.mode).toBe("exclusive");
          expect(r.lease.holder).not.toBe(a);
          expect(givesWay(s, r.lease, a, [path]), `${r.lease.id} gives way to ${a}`).toBe(false);
        }
      }
    }
  }
};

/** Inv 4: at most one holder, consistent with task statuses; queue holds only queued tasks. */
export const checkSlot = (s: RoomState): void => {
  const merging = Object.values(s.tasks).filter((t) => t.status === "merging");
  expect(merging.length).toBeLessThanOrEqual(1);
  if (s.slot.holder === null) {
    expect(merging.length).toBe(0);
  } else {
    expect(merging.map((t) => t.id)).toEqual([s.slot.holder]);
    expect(s.slot.queue).not.toContain(s.slot.holder);
  }
  expect(new Set(s.slot.queue).size).toBe(s.slot.queue.length);
  for (const id of s.slot.queue) expect(s.tasks[id]?.status).toBe("queued");
  const queued = Object.values(s.tasks).filter((t) => t.status === "queued").length;
  expect(queued).toBe(s.slot.queue.length);
};

/** Inv 4 (FIFO): a model queue built from events must match the state's queue. */
export class FifoModel {
  q: string[] = [];
  apply(events: RoomEvent[], byAdmin: boolean): void {
    for (const e of events) {
      switch (e.type) {
        case "task_queued":
          this.q.push(e.payload.id);
          break;
        case "slot_granted":
          expect(this.q[0], "slot must go to the head of the queue").toBe(e.payload.task_id);
          this.q.shift();
          break;
        case "slot_reordered":
          expect(byAdmin, "only an admin reorders").toBe(true);
          this.q = [...e.payload.queue];
          break;
        case "task_bounced":
        case "task_cancelled":
        case "task_released":
          this.q = this.q.filter((id) => id !== e.payload.id);
          break;
        default:
          break;
      }
    }
  }
}

/** Inv 5: contiguous seq, replay from empty and from a JSON snapshot reproduce state. */
export const checkSeq = (prevSeq: number, events: RoomEvent[]): number => {
  let seq = prevSeq;
  for (const e of events) {
    expect(e.seq).toBe(seq + 1);
    seq = e.seq;
  }
  return seq;
};

/** The time core acts at (ADR 0009): the caller's clock, never before the last event. */
export const nowOf = (room: Room): number => effectiveNow(room.state, room.now);

/** A16, spelled out: an automatic, task-less lease of the same member's offline agent. */
export const isLeftBehind = (s: RoomState, l: Lease, asker: string): boolean => {
  const holder = s.agents[l.holder];
  const sameMember = holder?.member_id === s.agents[asker]?.member_id;
  return l.auto && l.task === null && holder?.status === "offline" && sameMember;
};

/** And it gives way only to someone who asks for all of it. */
const givesWay = (s: RoomState, l: Lease, asker: string, asked: readonly string[]): boolean =>
  isLeftBehind(s, l, asker) &&
  l.patterns.every((p) =>
    asked.some((q) => within(p, q, { caseInsensitive: s.settings.case_insensitive })),
  );

/** Naive reference for conflicts: any live exclusive lease of another agent overlapping (but A16). */
export const naiveConflict = (
  s: RoomState,
  agent: string,
  patterns: readonly string[],
  now: number,
): boolean =>
  Object.values(s.leases).some(
    (l) =>
      l.mode === "exclusive" &&
      l.holder !== agent &&
      l.expires_at > now &&
      !givesWay(s, l, agent, patterns) &&
      l.patterns.some((q) =>
        patterns.some((p) => overlaps(p, q, { caseInsensitive: s.settings.case_insensitive })),
      ),
  );

export const checkReplay = (room: Room, cut: number): void => {
  // Strict: JSON-plain state has no undefined-valued keys for toEqual to hide.
  expect(JSON.parse(JSON.stringify(room.state))).toStrictEqual(room.state);
  expect(replay(room.log)).toStrictEqual(room.state);
  // Snapshot at an arbitrary cut, through JSON, then replay the tail.
  const k = Math.min(cut, room.log.length);
  const snapshot = JSON.parse(JSON.stringify(replay(room.log.slice(0, k)))) as RoomState;
  expect(replay(room.log.slice(k), snapshot)).toStrictEqual(room.state);
};

/** Inv 7: a ready task has every dependency merged. */
export const checkReady = (s: RoomState): void => {
  for (const t of Object.values(s.tasks)) {
    if (t.status !== "ready") continue;
    for (const d of t.depends_on) {
      expect(s.tasks[d]?.status, `${t.id} is ready but dep ${d} isn't merged`).toBe("merged");
    }
  }
};

export const checkAll = (room: Room, agents: string[]): void => {
  const s = room.state;
  checkClaimants(s);
  checkExclusiveLeases(s, nowOf(room));
  checkExpiredNeverBlocks(s, nowOf(room), agents);
  checkSlot(s);
  checkReady(s);
};
