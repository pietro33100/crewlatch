// SPDX-License-Identifier: Apache-2.0
// Invariant 6 (ADR 0009). execute() wraps apply() with a store of
// (member, command id) → outcome kept outside room state for 24 h:
// - same id, same type and payload: the original outcome, nothing applied again;
// - same id, different type or payload: idempotency_conflict, nothing applied,
//   and the stored original stays for a later exact retry.
// Payloads are compared as canonical JSON (sorted keys); a hash would need
// crypto, which core doesn't import.
import { type ApplyResult, apply, type Command, type Context, type Outcome } from "./apply.js";
import type { Actor } from "./authz.js";
import { canonicalJson } from "./canon.js";
import { LIMITS } from "./limits.js";
import { own, type RoomState } from "./state.js";

export interface IdemEntry {
  canon: string;
  outcome: Outcome;
  /** When the command first ran; the entry lives for LIMITS.idempotencyMs after. */
  at: number;
}

export interface IdemStore {
  entries: Record<string, IdemEntry>;
}

export interface ExecuteResult extends ApplyResult {
  idem: IdemStore;
  /** True when the outcome came from the store and nothing was applied. */
  replayed: boolean;
}

export const emptyIdem = (): IdemStore => ({ entries: {} });

const actorKey = (a: Actor): string => (a.kind === "system" ? "system" : `m:${a.member_id}`);

const prune = (idem: IdemStore, now: number): IdemStore => {
  const fresh = (e: IdemEntry) => now - e.at < LIMITS.idempotencyMs;
  if (Object.values(idem.entries).every(fresh)) return idem;
  return { entries: Object.fromEntries(Object.entries(idem.entries).filter(([, e]) => fresh(e))) };
};

const reject = (
  state: RoomState,
  idem: IdemStore,
  code: "bad_request" | "idempotency_conflict",
  message: string,
): ExecuteResult => ({
  state,
  idem,
  events: [],
  outcome: { ok: false, error: { code, message } },
  replayed: false,
});

export const execute = (
  state: RoomState,
  idem: IdemStore,
  cmd: Command,
  ctx: Context,
): ExecuteResult => {
  if (typeof cmd.id !== "string" || cmd.id.length === 0 || cmd.id.length > 128) {
    return reject(state, idem, "bad_request", "a command needs an id of 1 to 128 characters");
  }
  const store = prune(idem, ctx.now);
  const key = `${actorKey(ctx.actor)}|${cmd.id}`;
  const canon = canonicalJson({ type: cmd.type, payload: cmd.payload });
  const hit = own(store.entries, key);
  if (hit !== undefined) {
    if (hit.canon !== canon) {
      return reject(
        state,
        store,
        "idempotency_conflict",
        "this command id was already used with a different payload",
      );
    }
    return { state, idem: store, events: [], outcome: hit.outcome, replayed: true };
  }
  const r = apply(state, cmd, ctx);
  return {
    ...r,
    idem: { entries: { ...store.entries, [key]: { canon, outcome: r.outcome, at: ctx.now } } },
    replayed: false,
  };
};
