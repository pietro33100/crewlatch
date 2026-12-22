// SPDX-License-Identifier: Apache-2.0
// Who a message reaches, and when one more may be sent (A18). Pure questions
// about room state, so the relay enforces what the local process checks first.
import type { ErrorCode } from "./errors.js";
import { overlappingLeases } from "./leasing.js";
import { LIMITS, MINUTE_MS } from "./limits.js";
import { ACTIVE_STATUSES, effectiveNow, type Message, own, type RoomState } from "./state.js";

/** Whether a message to `to` is addressed to this agent. */
export const reaches = (s: RoomState, to: string, agentId: string, at: number): boolean => {
  const me = own(s.agents, agentId);
  if (me === undefined) return false;
  if (to === "all") return true;
  const colon = to.indexOf(":");
  const rest = to.slice(colon + 1);
  switch (to.slice(0, Math.max(colon, 0))) {
    case "agent":
      return rest === me.name;
    case "member":
      return rest === me.member_id;
    case "task": {
      const t = own(s.tasks, rest);
      return t !== undefined && t.claimant === agentId && ACTIVE_STATUSES.has(t.status);
    }
    case "path": {
      const now = effectiveNow(s, at);
      return overlappingLeases(s, [rest], now, (l) => l.holder === agentId).length > 0;
    }
    default:
      return false;
  }
};

const byHolding = (to: string): boolean => to.startsWith("task:") || to.startsWith("path:");

/** The agents a `task:` or `path:` address means right now, but for the sender. */
export const holdersOf = (s: RoomState, to: string, sender: string | null, at: number): string[] =>
  byHolding(to)
    ? Object.keys(s.agents).filter((id) => id !== sender && reaches(s, to, id, at))
    : [];

/**
 * Whether `m` was addressed to this agent. For a task or a path, what counts is
 * who held it when the message was sent: they were promised to see it, and
 * whoever holds it now had no part in it.
 */
export const addressed = (s: RoomState, m: Message, agentId: string): boolean =>
  byHolding(m.to) ? m.reached.includes(agentId) : reaches(s, m.to, agentId, m.at);

/**
 * Who hears that a contract changed: its subscribers, and whoever has a task in
 * hand that builds on it (A19). The second part is read off the claims and never
 * stored, so it ends with the task.
 */
export const followersOf = (s: RoomState, contract: string): string[] => {
  const ids = new Set(own(s.contracts, contract)?.subscribers);
  for (const t of Object.values(s.tasks)) {
    if (t.claimant !== null && ACTIVE_STATUSES.has(t.status) && t.contracts_in.includes(contract)) {
      ids.add(t.claimant);
    }
  }
  return [...ids].sort();
};

export const follows = (s: RoomState, contract: string, agentId: string): boolean =>
  followersOf(s, contract).includes(agentId);

/**
 * The thread `agentId` is in with those it writes to, unless it has gone quiet.
 * New messages continue it, whichever way the two sides address each other, so
 * a conversation can't outrun its limit by starting over.
 */
export const threadWith = (
  s: RoomState,
  agentId: string,
  to: string,
  at: number,
): number | null => {
  if (to === "all") return null;
  const now = effectiveNow(s, at);
  const them = Object.values(s.agents).filter((a) => a.id !== agentId && reaches(s, to, a.id, now));
  const agents = new Set(them.map((a) => a.id));
  const people = new Set(them.map((a) => a.member_id));
  const theirs = (m: Message): boolean =>
    m.from !== null &&
    (m.from.agent_id === null ? people.has(m.from.member_id) : agents.has(m.from.agent_id));
  const last = s.messages.findLast(
    (m) =>
      m.at > now - LIMITS.threadQuietMs &&
      m.to !== "all" &&
      ((m.from?.agent_id === agentId && them.some((a) => addressed(s, m, a.id))) ||
        (theirs(m) && addressed(s, m, agentId))),
  );
  return last?.thread ?? null;
};

/** Whether a person had a hand in this message, or the room sent it. */
const attended = (m: Message): boolean => m.from === null || m.from.agent_id === null || m.prompted;

/** How many messages agents have exchanged in a thread since a person last had a part in it. */
const exchanges = (s: RoomState, thread: number, now: number): number => {
  let n = 0;
  let later = now;
  for (const m of s.messages.toReversed()) {
    if (m.thread !== thread) continue;
    if (attended(m) || later - m.at >= LIMITS.threadQuietMs) break;
    n += 1;
    later = m.at;
  }
  return n;
};

const sameText = (a: string, b: string): boolean => {
  const plain = (t: string): string => t.trim().replace(/\s+/g, " ").toLowerCase();
  return plain(a) === plain(b);
};

export interface SendQuery {
  member_id: string;
  /** Null when a person sends, rather than one of their agents. */
  agent_id: string | null;
  to: string;
  text: string;
  urgent: boolean;
  /** The thread it would go in, or null for a new one. */
  thread: number | null;
  /** Whether a person started the turn the agent is in. */
  prompted: boolean;
}

/** Why this message may not be sent now, or null if it may. */
export const sendRefusal = (
  s: RoomState,
  q: SendQuery,
  at: number,
): { code: ErrorCode; message: string } | null => {
  const now = effectiveNow(s, at);
  if (q.agent_id !== null && q.to === "all" && q.urgent) {
    return { code: "forbidden", message: "only a person can send an urgent message to everyone" };
  }
  const mine = s.messages.filter(
    (m) =>
      m.at > now - MINUTE_MS &&
      m.from !== null &&
      m.from.agent_id === q.agent_id &&
      m.from.member_id === q.member_id,
  );
  if (
    mine.some((m) => m.to === q.to && m.at > now - LIMITS.sameTextMs && sameText(m.text, q.text))
  ) {
    return { code: "conflict", message: "you sent them the same text less than a minute ago" };
  }
  const burst = mine.filter((m) => m.at > now - LIMITS.sendBurstMs).length;
  if (burst >= LIMITS.sendBurst || mine.length >= LIMITS.sendPerMinute) {
    return { code: "rate_limited", message: "too many messages in a short time" };
  }
  if (
    q.agent_id !== null &&
    !q.prompted &&
    q.thread !== null &&
    exchanges(s, q.thread, now) >= LIMITS.exchanges
  ) {
    return {
      code: "rate_limited",
      message: "agents have gone back and forth enough in this thread; it needs a person now",
    };
  }
  return null;
};
