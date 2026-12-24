// SPDX-License-Identifier: Apache-2.0
// One room on the test relay, and teammates in it who aren't Claude Code.
import { inject } from "vitest";
import type { Room } from "../../../cli/src/probe/sandbox.js";
import { type Message, type RoomEvent, type RoomState, replay } from "../../../core/src/index.js";
import { Client } from "../../../relay-cloudflare/scripts/client.ts";

export interface Watch {
  client: Client;
  state(): RoomState;
  events(): RoomEvent[];
}
export interface TestRoom extends Room {
  /** Another member's agent, already holding an exclusive lease on `patterns`. */
  teammate(
    patterns?: string[],
    member?: string,
  ): Promise<{ name: string; id: string; client: Client; as: Room }>;
  import(tasks: unknown[]): Promise<void>;
  /** The admin's own connection, and the room as it hears of it. */
  watch(): Promise<Watch>;
  /** The agents in the room, and all that was said in it. */
  names(): Promise<string[]>;
  messages(): Promise<Message[]>;
  close(): void;
}

const post = async <T>(path: string, body: unknown, secret?: string): Promise<T> => {
  const res = await fetch(`${inject("relay").replace(/^ws/, "http")}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(secret === undefined ? {} : { Authorization: `Bearer ${secret}` }),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return (await res.json()) as T;
};

export const makeRoom = async (settings: Record<string, unknown> = {}): Promise<TestRoom> => {
  const relay = inject("relay");
  const r = await post<{
    room_id: string;
    member_id: string;
    token: string;
    invite: { code: string };
  }>("/v1/rooms", { admin_name: "Ada", settings }, inject("secret"));
  const ws = `${relay}/v1/rooms/${r.room_id}/ws`;
  const clients: Client[] = [];
  const look = async (): Promise<RoomState> => {
    const c = new Client(ws, { token: r.token });
    try {
      return (await c.welcome).snapshot as RoomState;
    } finally {
      c.close();
    }
  };
  return {
    relay,
    room: r.room_id,
    member_id: r.member_id,
    token: r.token,
    async teammate(patterns = [], member = "Bo") {
      const bo = await post<{ token: string; member_id: string }>(`/v1/rooms/${r.room_id}/join`, {
        invite: r.invite.code,
        name: member,
      });
      const client = new Client(ws, { token: bo.token, agent: { machine_label: "machine-b" } });
      clients.push(client);
      const w = await client.welcome;
      if (patterns.length > 0) {
        const got = await client.cmd("lease_acquire", { patterns, mode: "exclusive" });
        if (got.kind !== "ack") throw new Error("the teammate didn't get their lease");
      }
      const as = { relay, room: r.room_id, member_id: bo.member_id, token: bo.token };
      return { ...(w.agent as { name: string; id: string }), client, as };
    },
    async import(tasks) {
      const admin = new Client(ws, { token: r.token });
      clients.push(admin);
      await admin.welcome;
      const got = await admin.cmd("task_import", { tasks, approve: true });
      if (got.kind !== "ack") throw new Error("the tasks weren't imported");
    },
    async watch() {
      const client = new Client(ws, { token: r.token });
      clients.push(client);
      const from = (await client.welcome).snapshot as RoomState;
      const events = () => client.events as unknown as RoomEvent[];
      return { client, events, state: () => replay(events(), from) };
    },
    names: async () => Object.values((await look()).agents).map((a) => a.name),
    messages: async () => (await look()).messages,
    close: () => {
      for (const c of clients) c.close();
    },
  };
};
