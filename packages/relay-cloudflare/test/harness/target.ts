// SPDX-License-Identifier: Apache-2.0
// What the acceptance suite needs from a relay under test. The workerd target
// is test/workerd/target.ts; Phase 7 adds a Node one behind the same interface.
import type { RoomState } from "@crewlatch/core";

export interface ClientSocket {
  send(text: string): void;
  close(code?: number, reason?: string): void;
  onMessage(cb: (text: string) => void): void;
  onClose(cb: (code: number, reason: string) => void): void;
}

export interface Created {
  room_id: string;
  member_id: string;
  token: string;
  invite: { id: string; code: string; expires_at: number; uses: number };
}

export interface HttpResult {
  status: number;
  body: Record<string, unknown>;
}

export interface TestClock {
  now(): number;
  set(ms: number): void;
  advance(ms: number): void;
}

export interface RelayTarget {
  readonly clock: TestClock;
  createRoom(settings?: Record<string, unknown>): Promise<Created>;
  join(roomId: string, code: string, name: string): Promise<HttpResult>;
  /** A socket to the room's WebSocket route, or the HTTP refusal. */
  open(roomId: string): Promise<ClientSocket | HttpResult>;
  /** Resets this room as a deploy or crash would: sockets dropped, memory lost, storage kept. */
  restart(roomId: string): Promise<void>;
  /** Evicts the room; its sockets hibernate and stay connected. */
  hibernate(roomId: string): Promise<void>;
  /** Runs the room's alarm now, if one is armed. */
  fireAlarm(roomId: string): Promise<boolean>;
  /** When the room's alarm is armed for, or null. */
  alarm(roomId: string): Promise<number | null>;
  /** The live state, and the state rebuilt from storage (snapshot + tail). */
  state(roomId: string): Promise<{ live: RoomState; stored: RoomState }>;
}
