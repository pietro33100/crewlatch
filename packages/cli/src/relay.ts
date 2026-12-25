// SPDX-License-Identifier: Apache-2.0
// Talking to a relay from the command line: the two HTTP routes, and a short
// WebSocket connection as a member (no agent), for admin commands and doctor.
import { homedir } from "node:os";
import { CrewlatchJsonSchema, IdSchema, type RoomState } from "@crewlatch/core";
import { z } from "zod";
import { asRoomState, RoomCache } from "../../local/src/cache.js";
import { RelayClient, type Reply, type StopReason } from "../../local/src/client/client.js";
import { clean } from "../../local/src/render.js";
import type { Credentials } from "../../local/src/repo.js";
import { makeScrubber } from "../../local/src/scrub.js";
import { Fail, type Io } from "./io.js";

const HTTP_MS = 15_000;

/** Accepts what people paste (https://…, a bare host) and returns the wss:// form, checked. */
export const relayUrl = (typed: string): string => {
  let s = typed.trim().replace(/\/+$/, "");
  if (!/^[a-z]+:\/\//i.test(s)) {
    s = `${/^(localhost|127\.0\.0\.1)(:|$)/.test(s) ? "ws" : "wss"}://${s}`;
  }
  s = s.replace(/^http/i, "ws");
  const r = CrewlatchJsonSchema.shape.relay.safeParse(s);
  if (!r.success) {
    throw new Fail(
      "that relay address won't do: it must be wss://<host>, or ws://127.0.0.1:<port> for a relay on this machine",
    );
  }
  return r.data;
};

export const isLoopback = (relay: string): boolean =>
  /^ws:\/\/(localhost|127\.0\.0\.1|\[::1\])/.test(relay);

const ErrorBody = z.object({ code: z.string(), message: z.string() });
export const InviteSchema = z.object({
  code: z.string().regex(/^[0-9A-Za-z-]{1,64}$/), // printed as it is
  expires_at: z.number(),
  uses: z.number(),
});
const Created = z.object({
  room_id: IdSchema,
  member_id: IdSchema,
  token: z.string().min(1).max(200),
  invite: InviteSchema,
});
const Joined = z.object({
  room_id: IdSchema,
  member_id: IdSchema,
  role: z.enum(["admin", "member"]),
  token: z.string().min(1).max(200),
});

/** The relay understood, and said no. */
export class Refused extends Fail {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const post = async <S extends z.ZodType>(
  io: Io,
  relay: string,
  path: string,
  body: unknown,
  schema: S,
  secret?: string,
): Promise<z.output<S>> => {
  let status: number;
  let answer: unknown;
  try {
    const res = await io.fetch(`${relay.replace(/^ws/, "http")}${path}`, {
      method: "POST",
      redirect: "error", // a secret goes to the address the person named, or nowhere
      signal: AbortSignal.timeout(HTTP_MS),
      headers: {
        "Content-Type": "application/json",
        ...(secret === undefined ? {} : { Authorization: `Bearer ${secret}` }),
      },
      body: JSON.stringify(body),
    });
    status = res.status;
    answer = await res.json().catch(() => null);
  } catch {
    throw new Fail(`can't reach the relay at ${relay}`);
  }
  const ok = schema.safeParse(answer);
  if (status < 300 && ok.success) return ok.data;
  const e = ErrorBody.safeParse(answer);
  if (e.success) throw new Refused(`the relay refused: ${clean(e.data.message, 200)}`, status);
  throw new Fail(`the relay at ${relay} gave an answer that isn't Crewlatch's (HTTP ${status})`);
};

export const createRoom = (
  io: Io,
  relay: string,
  secret: string,
  adminName: string,
  settings: Record<string, unknown>,
): Promise<z.output<typeof Created>> =>
  post(io, relay, "/v1/rooms", { admin_name: adminName, settings }, Created, secret);

export const joinRoom = (
  io: Io,
  relay: string,
  room: string,
  invite: string,
  name: string,
): Promise<z.output<typeof Joined>> =>
  post(io, relay, `/v1/rooms/${room}/join`, { invite, name }, Joined);

export interface Member {
  /** `as`: one of this person's own agents, to act for. */
  cmd(type: string, payload: unknown, opts?: { as?: string; timeoutMs?: number }): Promise<Reply>;
  /** The room as last heard. It keeps up for as long as the connection is used. */
  readonly state: RoomState | null;
  /** The relay's time. */
  now(): number;
  /** Waits until the room changes or the connection does, for at most `ms`. */
  news(ms: number): Promise<void>;
  /** Why the relay won't have us any more, or null. */
  readonly stopped: StopReason | null;
}
export type Connected<T> = { ok: true; value: T } | { ok: false; why: "unreachable" | StopReason };

/** Connects as this machine's member, runs `use`, and hangs up. */
export const asMember = async <T>(
  io: Io,
  creds: Credentials,
  root: string,
  use: (m: Member) => Promise<T>,
  waitMs = io.connectMs ?? 8_000,
): Promise<Connected<T>> => {
  const cache = new RoomCache();
  let stopped: StopReason | null = null;
  let waiting: Array<() => void> = [];
  const tell = (): void => {
    for (const f of waiting.splice(0)) f();
  };
  /** What doesn't fit is asked for again, whole. */
  const fold = (f: () => void): void => {
    try {
      f();
    } catch {
      cache.live = false;
      client.resync();
    }
    tell();
  };
  let settle: (why: "online" | StopReason) => void = () => {};
  const first = new Promise<"online" | StopReason>((resolve) => {
    settle = resolve;
  });
  const client = new RelayClient({
    relayUrl: creds.relay_url,
    room: creds.room,
    token: creds.token,
    handlers: {
      onWelcome: (w) => {
        // A first welcome that makes no sense isn't Crewlatch's; asking again won't help.
        if (cache.live || asRoomState(w.snapshot) !== null) fold(() => cache.welcome(w));
      },
      onEvents: (es) => fold(() => cache.apply(es)),
      onStatus: (s) => {
        if (s.kind === "online") settle("online");
        else if (s.kind === "stopped") {
          stopped = s.reason;
          settle(s.reason);
        }
        tell();
      },
    },
    scrub: makeScrubber({ home: homedir(), root, token: creds.token }),
    ...(io.open === undefined ? {} : { open: io.open }),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"unreachable">((resolve) => {
    timer = setTimeout(() => resolve("unreachable"), waitMs);
  });
  client.start();
  try {
    const got = await Promise.race([first, late]);
    if (got !== "online") return { ok: false, why: got };
    const member: Member = {
      cmd: (t, p, o) => client.cmd(t, p, o),
      get state() {
        return cache.state;
      },
      now: () => cache.now(),
      news: (ms) =>
        new Promise((resolve) => {
          const done = (): void => {
            clearTimeout(t);
            waiting = waiting.filter((f) => f !== done);
            resolve();
          };
          const t = setTimeout(done, ms);
          waiting.push(done);
        }),
      get stopped() {
        return stopped;
      },
    };
    return { ok: true, value: await use(member) };
  } finally {
    clearTimeout(timer);
    client.stop();
  }
};
