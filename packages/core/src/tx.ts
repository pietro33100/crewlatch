// SPDX-License-Identifier: Apache-2.0
// One command's transaction: handlers read `s` and emit events; each event is
// folded into a private draft at once, so later reads see it.
import {
  beginDraft,
  type Draft,
  type EventPayloads,
  type EventType,
  foldEvent,
  type RoomEvent,
} from "./events.js";
import type { RoomState } from "./state.js";

export class Tx {
  readonly events: RoomEvent[] = [];
  private draft: Draft | null = null;

  constructor(
    readonly base: RoomState,
    readonly now: number,
  ) {}

  /** The current state: the base, plus every event emitted so far. */
  get s(): RoomState {
    return this.draft ?? this.base;
  }

  /** The seq the next emitted event will get (lease ids and message seqs use it). */
  get nextSeq(): number {
    return this.s.seq + 1;
  }

  emit<K extends EventType>(type: K, payload: EventPayloads[K]): void {
    if (this.draft === null) this.draft = beginDraft(this.base);
    const e = { seq: this.draft.seq + 1, at: this.now, type, payload } as RoomEvent;
    foldEvent(this.draft, e);
    this.events.push(e);
  }
}
