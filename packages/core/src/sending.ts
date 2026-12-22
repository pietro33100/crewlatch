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

/**
 * The thread `agentId` and the agent in `to` are already in, unless it has gone
 * quiet. New messages between two agents continue it, so a conversation can't
 * outrun its limit by starting over.
 */
export const threadWith = (
  s: RoomState,
  agentId: string,
  to: string,
  at: number,
): number | null => {
  const me = own(s.agents, agentId);
  const other = Object.values(s.agents).find((a) => to === `agent:${a.name}`);
  if (me === undefined || other === undefined) return null;
  const since = effectiveNow(s, at) - LIMITS.threadQuietMs;
  const last = s.messages.findLast(
    (m) =>
      m.at > since &&
      ((m.from?.agent_id === agentId && m.to === to) ||
        (m.from?.agent_id === other.id && m.to === `agent:${me.name}`)),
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
