// SPDX-License-Identifier: Apache-2.0
// apply(state, cmd, ctx): validate, authorize, run the handler, and return the
// events it emitted with the state they produce. A rejected command returns the
// input state object itself and no events.
import type { z } from "zod";
import { type Actor, resolveCaller } from "./authz.js";
import { COMMANDS } from "./commands/index.js";
import { CoreError, type CoreErrorInfo, fail } from "./errors.js";
import type { RoomEvent } from "./events.js";
import { isParseReason } from "./patterns.js";
import { CommandSchemas, type CommandType } from "./schemas.js";
import { effectiveNow, type RoomState } from "./state.js";
import { Tx } from "./tx.js";

export interface Command {
  id: string;
  type: string;
  payload: unknown;
}

export interface Context {
  actor: Actor;
  /** Milliseconds since the epoch, injected by the caller; clamped to state.clock. */
  now: number;
}

export type Outcome = { ok: true; result: unknown } | { ok: false; error: CoreErrorInfo };

export interface ApplyResult {
  state: RoomState;
  events: RoomEvent[];
  outcome: Outcome;
}

const SAFE_SEGMENT = /^(?:[a-z_]{1,40}|\d{1,6})$/;

/** A fixed-template description of the first schema issue: schema keys only, never input. */
const describe = (type: CommandType, error: z.ZodError): string => {
  const issue = error.issues[0];
  const path = (issue?.path ?? [])
    .map((seg) => (typeof seg === "number" || SAFE_SEGMENT.test(String(seg)) ? String(seg) : "?"))
    .join(".");
  const at = path === "" ? `invalid ${type} payload` : `invalid ${type} payload at ${path}`;
  // Only the path parser's fixed reasons are passed on; no other issue text is.
  return issue?.code === "custom" && isParseReason(issue.message) ? `${at}: ${issue.message}` : at;
};

const isCommandType = (t: unknown): t is CommandType =>
  typeof t === "string" && Object.hasOwn(COMMANDS, t);

const dispatch = (tx: Tx, cmd: Command, actor: Actor): unknown => {
  const type = cmd.type;
  if (!isCommandType(type)) fail("bad_request", "unknown command type");
  if (type !== "room_create" && tx.s.room_id === null) fail("not_found", "the room doesn't exist");
  const def = COMMANDS[type];
  const caller = resolveCaller(tx.s, actor, def.audience);
  const parsed = CommandSchemas[type].safeParse(cmd.payload);
  if (!parsed.success) fail("bad_request", describe(type, parsed.error));
  // The registry pairs each type with its own payload type; TS can't follow the key here.
  const run = def.run as (tx: Tx, p: unknown, c: typeof caller) => unknown;
  return run(tx, parsed.data, caller);
};

export const apply = (state: RoomState, cmd: Command, ctx: Context): ApplyResult => {
  // Time never goes back past the last event (ADR 0009): a clock step-back or a
  // relay restart on another host must not revive an expired lease.
  const tx = new Tx(state, effectiveNow(state, ctx.now));
  let result: unknown;
  try {
    result = dispatch(tx, cmd, ctx.actor);
  } catch (e) {
    // Only rejections become outcomes; anything else is a bug and propagates.
    if (!(e instanceof CoreError)) throw e;
    return {
      state,
      events: [],
      outcome: { ok: false, error: { code: e.code, message: e.message } },
    };
  }
  if (tx.events.length === 0) return { state, events: [], outcome: { ok: true, result } };
  return { state: tx.s, events: tx.events, outcome: { ok: true, result } };
};
