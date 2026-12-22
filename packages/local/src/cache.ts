// SPDX-License-Identifier: Apache-2.0
// The room as this process last heard it, folded with core's own reducer.
// Leases expire on the relay's clock, so the cache keeps the difference
// between that clock and ours and does every check in relay time.
import {
  checkEdit,
  type EditCheck,
  type Lease,
  leasesOf,
  type RoomEvent,
  type RoomState,
  replay,
} from "@crewlatch/core";
import type { Welcome } from "./client/client.js";
import type { SavedState } from "./data.js";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** Enough of a check that reading the state can't go wrong in ordinary ways. */
export const asRoomState = (v: unknown): RoomState | null => {
  if (!isRecord(v)) return null;
  const records = ["settings", "members", "agents", "tasks", "leases", "contracts", "slot"];
  if (!records.every((k) => isRecord(v[k])) || !Array.isArray(v.messages)) return null;
  if (typeof v.seq !== "number" || typeof v.clock !== "number") return null;
  if (!Array.isArray((v.settings as Record<string, unknown>).shared_paths)) return null;
  return v as unknown as RoomState;
};

export class RoomCache {
  state: RoomState | null = null;
  /** True once the relay itself has told this process the state. */
  live = false;
  /** The relay's clock minus ours. */
  offset = 0;

  constructor(private readonly clock: () => number = Date.now) {}

  /** Starts from a saved state, until the relay says better. */
  restore(saved: SavedState | null, room: string): void {
    const s = asRoomState(saved?.state);
    if (this.live || saved === null || s === null || s.room_id !== room) return;
    this.state = s;
    this.offset = saved.offset;
  }

  /** Throws if the welcome doesn't fit what we have; the caller then asks for a snapshot. */
  welcome(w: Welcome): void {
    if (w.mode === "snapshot") {
      const s = asRoomState(w.snapshot);
      if (s === null) throw new Error("unusable snapshot");
      this.state = s;
    } else {
      if (this.state === null || !this.live) throw new Error("events without a snapshot");
      this.state = replay((w.events ?? []) as RoomEvent[], this.state);
    }
    // Connecting is itself an event, so the last event's time is the relay's time now.
    this.offset = this.state.clock - this.clock();
    this.live = true;
  }

  apply(events: readonly RoomEvent[]): void {
    if (this.state === null) throw new Error("events without a snapshot");
    this.state = replay(events, this.state);
  }

  /** The relay's time. */
  now(): number {
    return this.clock() + this.offset;
  }
  /** A relay time on this machine's clock, for showing to people. */
  toLocal(relayMs: number): number {
    return relayMs - this.offset;
  }

  check(agentId: string, path: string): EditCheck | null {
    return this.state === null ? null : checkEdit(this.state, agentId, path, this.now());
  }

  leases(agentId: string): Lease[] {
    return this.state === null ? [] : leasesOf(this.state, agentId, this.now());
  }
}
