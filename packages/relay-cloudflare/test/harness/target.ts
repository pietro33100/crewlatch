// SPDX-License-Identifier: Apache-2.0
// What the shared suite (suite/) needs from a relay under test. The workerd
// target is test/workerd/target.ts, the Node one relay-node/test/target.ts.
import type { RoomState } from "@crewlatch/core";

/** Where the suite's manual clocks start. */
export const T0 = Date.UTC(2031, 0, 1);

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
  /** The secret this relay wants for creating a room. */
  readonly secret: string;
  /** The reason in the relay's answer to a client that closed with `sent`. The runtimes differ. */
  closeReason(sent: string): string;
  request(
    method: string,
    path: string,
    opts?: { headers?: Record<string, string>; body?: string | Uint8Array<ArrayBuffer> },
  ): Promise<HttpResult>;
  createRoom(settings?: Record<string, unknown>): Promise<Created>;
  join(roomId: string, code: string, name: string): Promise<HttpResult>;
  /** A socket to the room's WebSocket route, or the HTTP refusal. */
  open(roomId: string): Promise<ClientSocket | HttpResult>;
  /** Resets this room as a deploy or crash would: sockets dropped, memory lost, storage kept. */
  restart(roomId: string): Promise<void>;
  /** Runs the room's alarm now, if one is armed. */
  fireAlarm(roomId: string): Promise<boolean>;
  /** When the room's alarm is armed for, or null. */
  alarm(roomId: string): Promise<number | null>;
  /** The live state, and the state rebuilt from storage (snapshot + tail). */
  state(roomId: string): Promise<{ live: RoomState; stored: RoomState }>;
  /** The tables in the room's storage: none if nothing was ever written for it. */
  tables(roomId: string): Promise<string[]>;
  /** How often the room noticed a clock behind its last event. */
  clockStepBacks(roomId: string): Promise<number>;
}

/** POSTs JSON (or a string as it is). */
export const post = (
  R: RelayTarget,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<HttpResult> =>
  R.request("POST", path, {
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
