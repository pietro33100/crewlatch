// SPDX-License-Identifier: Apache-2.0
// Lease queries shared by claims, the scheduler, the edit check and merge
// notices. Expiry is checked against `now` on every read (invariant 3); tick
// only tidies up.
//
// Overlap is answered from an index rather than by comparing every pattern
// with every lease pattern: with 2,000 leases of up to 50 patterns, the naive
// scan made one scheduler claim take seconds. One index is kept and brought up
// to date by diffing lease objects, which the reducer replaces rather than
// mutates. That is memoization only: answers never depend on the cache.
import { type MatchOptions, within } from "./patterns.js";
import type { RoomSettings } from "./schemas.js";
import { type Lease, own, type RoomState } from "./state.js";

export const matchOpts = (s: RoomState): MatchOptions => ({
  caseInsensitive: s.settings.case_insensitive,
});

export const isLive = (l: Lease, now: number): boolean => l.expires_at > now;

/** Splits patterns into those that need an exclusive lease and those under shared_paths. */
export const splitShared = (
  settings: RoomSettings,
  patterns: readonly string[],
): { exclusive: string[]; shared: string[] } => {
  const o = { caseInsensitive: settings.case_insensitive };
  const exclusive: string[] = [];
  const shared: string[] = [];
  for (const p of patterns) {
    (settings.shared_paths.some((s) => within(p, s, o)) ? shared : exclusive).push(p);
  }
  return { exclusive, shared };
};

interface Split {
  prefix: boolean;
  base: string;
}

const split = (p: string, ci: boolean): Split => {
  const s = ci ? p.toLowerCase() : p;
  return s.endsWith("/**") ? { prefix: true, base: s.slice(0, -3) } : { prefix: false, base: s };
};

/** Proper ancestor directories: "a/b/c" → "a", "a/b". */
const ancestors = (base: string): string[] => {
  const out: string[] = [];
  for (let i = base.indexOf("/"); i >= 0; i = base.indexOf("/", i + 1)) out.push(base.slice(0, i));
  return out;
};

type Buckets = Map<string, Set<Lease>>;

const addTo = (m: Buckets, k: string, l: Lease): void => {
  const set = m.get(k);
  if (set === undefined) m.set(k, new Set([l]));
  else set.add(l);
};

const removeFrom = (m: Buckets, k: string, l: Lease): void => {
  const set = m.get(k);
  if (set === undefined) return;
  set.delete(l);
  if (set.size === 0) m.delete(k);
};

class LeaseIndex {
  /** Exact patterns by path. */
  private readonly exact: Buckets = new Map();
  /** `dir/**` patterns by dir. */
  private readonly prefix: Buckets = new Map();
  /** Every pattern, filed under each proper ancestor directory of its base. */
  private readonly under: Buckets = new Map();
  /** The leases indexed, by id. */
  readonly members = new Map<string, Lease>();

  constructor(readonly ci: boolean) {}

  private file(l: Lease, put: (m: Buckets, k: string, l: Lease) => void): void {
    for (const p of l.patterns) {
      const { prefix, base } = split(p, this.ci);
      put(prefix ? this.prefix : this.exact, base, l);
      for (const a of ancestors(base)) put(this.under, a, l);
    }
  }

  add(l: Lease): void {
    this.members.set(l.id, l);
    this.file(l, addTo);
  }

  remove(l: Lease): void {
    this.members.delete(l.id);
    this.file(l, removeFrom);
  }

  /** Every lease with a pattern that overlaps `pattern` (spec §5 rules). */
  overlapping(pattern: string): Set<Lease> {
    const { prefix, base } = split(pattern, this.ci);
    const out = new Set<Lease>();
    const take = (set: Set<Lease> | undefined) => {
      if (set !== undefined) for (const l of set) out.add(l);
    };
    // A lease prefix on any proper ancestor covers both an exact path and a prefix.
    for (const a of ancestors(base)) take(this.prefix.get(a));
    if (prefix) {
      take(this.prefix.get(base)); // the same prefix
      take(this.under.get(base)); // anything below it
    } else {
      take(this.exact.get(base)); // the same file
    }
    return out;
  }
}

interface Cached {
  index: LeaseIndex;
  record: object;
  seq: number;
}

// One index per room: a relay process may host several rooms (Durable Objects
// can share an isolate). A few rooms are kept; the rest are rebuilt on demand.
const MAX_CACHED_ROOMS = 16;
const cached = new Map<string, Cached>();

/** The index for a state's leases, brought up to date with the last one built for its room. */
export const leaseIndex = (s: RoomState): LeaseIndex => {
  const ci = s.settings.case_insensitive;
  const key = s.room_id ?? "";
  const hit = cached.get(key);
  // Same record and seq: unchanged, since only foldEvent writes and it bumps seq.
  if (hit !== undefined && hit.record === s.leases && hit.seq === s.seq && hit.index.ci === ci) {
    return hit.index;
  }
  const index = hit !== undefined && hit.index.ci === ci ? hit.index : new LeaseIndex(ci);
  for (const [id, l] of index.members) if (own(s.leases, id) !== l) index.remove(l);
  for (const l of Object.values(s.leases)) if (index.members.get(l.id) !== l) index.add(l);
  cached.delete(key); // re-insert, so the map's order is least recently used first
  cached.set(key, { index, record: s.leases, seq: s.seq });
  if (cached.size > MAX_CACHED_ROOMS) {
    const oldest = cached.keys().next().value;
    if (oldest !== undefined) cached.delete(oldest);
  }
  return index;
};

const byId = (a: Lease, b: Lease): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Live leases overlapping any of `patterns` that satisfy `keep`, in id order. */
export const overlappingLeases = (
  s: RoomState,
  patterns: readonly string[],
  now: number,
  keep: (l: Lease) => boolean = () => true,
): Lease[] => {
  if (patterns.length === 0) return [];
  const idx = leaseIndex(s);
  const out = new Set<Lease>();
  for (const p of patterns) {
    for (const l of idx.overlapping(p)) if (isLive(l, now) && keep(l)) out.add(l);
  }
  return [...out].sort(byId);
};

/**
 * Whether another agent's lease gives way to `agentId`, who asks for `patterns`
 * (A16): it was taken automatically, for no task, by a session of the same
 * member that is now offline. A new session is a new agent, so without this
 * people would be locked out of the files they were just editing.
 *
 * Only a request for all of the lease will do. Taking part of it would leave
 * the rest open to teammates, or in the hands of both agents.
 */
export const givesWay = (
  s: RoomState,
  l: Lease,
  agentId: string,
  patterns: readonly string[],
): boolean => {
  if (!l.auto || l.task !== null || l.holder === agentId) return false;
  const asker = own(s.agents, agentId);
  const holder = own(s.agents, l.holder);
  if (holder?.status !== "offline" || holder.member_id !== asker?.member_id) return false;
  const o = matchOpts(s);
  return l.patterns.every((p) => patterns.some((q) => within(p, q, o)));
};

/** The first (by id) live exclusive lease of another agent that keeps `agentId` off any of `patterns`. */
export const exclusiveConflict = (
  s: RoomState,
  agentId: string,
  patterns: readonly string[],
  now: number,
): Lease | null =>
  overlappingLeases(
    s,
    patterns,
    now,
    (l) => l.mode === "exclusive" && l.holder !== agentId && !givesWay(s, l, agentId, patterns),
  )[0] ?? null;

/** The live exclusive leases that give way to `agentId` asking for `patterns`. */
export const yieldingLeases = (
  s: RoomState,
  agentId: string,
  patterns: readonly string[],
  now: number,
): Lease[] =>
  overlappingLeases(
    s,
    patterns,
    now,
    (l) => l.mode === "exclusive" && givesWay(s, l, agentId, patterns),
  );
