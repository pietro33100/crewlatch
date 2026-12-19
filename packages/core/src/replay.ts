// SPDX-License-Identifier: Apache-2.0
// Invariant 5: replaying the log from empty, or from a snapshot plus the tail,
// reproduces the live state.
import { beginDraft, foldEvent, type RoomEvent } from "./events.js";
import { emptyState, type RoomState } from "./state.js";

export const replay = (events: readonly RoomEvent[], from: RoomState = emptyState()): RoomState => {
  const d = beginDraft(from);
  for (const e of events) foldEvent(d, e);
  return d;
};
