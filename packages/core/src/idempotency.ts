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
import { effectiveNow, own, type RoomState } from "./state.js";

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

/** The store key: one namespace per member (or the relay), so ids never collide across members. */
export const idemKey = (actor: Actor, cmdId: string): string =>
  `${actor.kind === "system" ? "system" : `m:${actor.member_id}`}|${cmdId}`;

/** What a retry is compared by: the canonical JSON of its type and payload. */
export const idemCanon = (cmd: Command): string =>
  canonicalJson({ type: cmd.type, payload: cmd.payload });

export const isFresh = (e: IdemEntry, now: number): boolean => now - e.at < LIMITS.idempotencyMs;

export type RetryCheck =
  { kind: "new" } | { kind: "replay"; outcome: Outcome } | { kind: "conflict"; outcome: Outcome };

// Built per call: a relay may edit what it's handed.
const conflictOutcome = (): Outcome => ({
  ok: false,
  error: {
    code: "idempotency_conflict",
    message: "this command id was already used with a different payload",
  },
});

const badIdOutcome = (): Outcome => ({
  ok: false,
  error: { code: "bad_request", message: "a command needs an id of 1 to 128 characters" },
});

export const validCommandId = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && id.length <= 128;

/**
 * The per-key decision, for stores that look one key up (the relays keep the
 * store in SQLite, ADR 0004): pass the stored entry for idemKey(), if any.
 */
export const checkRetry = (
  entry: IdemEntry | undefined,
  canon: string,
  now: number,
): RetryCheck => {
  if (entry === undefined || !isFresh(entry, now)) return { kind: "new" };
  return entry.canon === canon
    ? { kind: "replay", outcome: entry.outcome }
    : { kind: "conflict", outcome: conflictOutcome() };
};

const prune = (idem: IdemStore, now: number): IdemStore => {
  if (Object.values(idem.entries).every((e) => isFresh(e, now))) return idem;
  return {
    entries: Object.fromEntries(Object.entries(idem.entries).filter(([, e]) => isFresh(e, now))),
  };
};

/** apply() behind an in-memory store; the reference the property tests drive. */
export const execute = (
  state: RoomState,
  idem: IdemStore,
  cmd: Command,
  ctx: Context,
): ExecuteResult => {
  const none = { state, events: [], replayed: false };
  if (!validCommandId(cmd.id)) return { ...none, idem, outcome: badIdOutcome() };
  const now = effectiveNow(state, ctx.now);
  const store = prune(idem, now);
  const key = idemKey(ctx.actor, cmd.id);
  const canon = idemCanon(cmd);
  const retry = checkRetry(own(store.entries, key), canon, now);
  if (retry.kind === "replay")
    return { ...none, idem: store, outcome: retry.outcome, replayed: true };
  if (retry.kind === "conflict") return { ...none, idem: store, outcome: retry.outcome };
  const r = apply(state, cmd, ctx);
  return {
    ...r,
    idem: { entries: { ...store.entries, [key]: { canon, outcome: r.outcome, at: now } } },
    replayed: false,
  };
};
