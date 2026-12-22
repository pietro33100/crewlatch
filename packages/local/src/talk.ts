// SPDX-License-Identifier: Apache-2.0
// The tools for talking to the rest of the room: send, inbox and contract. The
// limits on sending are core's (A18). They're checked here first, so that a
// refusal is quick and costs the relay nothing.
import {
  type Contract,
  followersOf,
  holdersOf,
  type Message,
  own,
  type RoomState,
  sendRefusal,
  threadWith,
} from "@crewlatch/core";
import type { LocalAgent } from "./agent.js";
import { PEER_LABEL, peerText, senderOf } from "./peer.js";
import { concerns } from "./relevance.js";
import { clean, clockTime, safeName, tasksOf } from "./render.js";
import { type Ask, cap, problem, refused, say, type ToolResult } from "./results.js";
import type { Input } from "./tools.js";

/** More than this in one turn is a conversation, and those are for people. */
const PER_TURN = 3;

const UNKNOWN = "The relay can't be reached yet, so the room's state isn't known.";
const known = (agent: LocalAgent): RoomState | null =>
  agent.cache.live ? agent.cache.state : null;

// --------------------------------------------------------------------- send

/** What Claude calls someone → the room's address for them. Null: nobody has that name. */
export const address = (s: RoomState, to: string): string | "ambiguous" | null => {
  if (to === "all" || /^(agent|task|path):/.test(to)) return to;
  const name = to.replace(/^member:/, "");
  if (name === to && Object.values(s.agents).some((a) => a.name === to)) return `agent:${to}`;
  if (own(s.members, name) !== undefined) return `member:${name}`;
  const people = Object.values(s.members).filter(
    (m) => m.name.toLowerCase() === name.toLowerCase(),
  );
  if (people.length > 1) return "ambiguous";
  return people[0] === undefined ? null : `member:${people[0].id}`;
};

/** When the ones it reaches will see it. */
const whenSeen = (s: RoomState, m: Message, me: string, now: number): string => {
  const them = Object.values(s.agents).filter((a) => a.id !== me && concerns(s, m, a.id, now));
  const online = them.filter((a) => a.status !== "offline");
  if (m.priority === "low") return "It waits in their inbox.";
  if (online.length === 0) {
    return them.length === 0
      ? "It reaches no agent at the moment; it stays in the room's messages."
      : "They're offline, and will see it when they're back.";
  }
  const who = online.length === 1 ? safeName(online[0]?.name ?? "") : `${online.length} agents`;
  if (m.priority === "urgent") return `${who} will see it at the next tool call, or be woken.`;
  return `${who} will see it with the next prompt.`;
};

export const send = async (agent: LocalAgent, ask: Ask, i: Input<"send">): Promise<ToolResult> => {
  const s = known(agent);
  const me = agent.agentId;
  if (s === null || me === null) return problem(UNKNOWN);
  const no = (code: string, text: string): ToolResult => {
    agent.record("send", { result: code });
    return problem(text);
  };
  const to = address(s, i.to);
  if (to === null) return no("not_found", "Nobody in the room has that name. See room_status.");
  if (to === "ambiguous") {
    return no("not_found", "More than one person has that name. Send it to one of their agents.");
  }
  const { turn } = agent;
  if (turn.sent >= PER_TURN) {
    return no(
      "turn_limit",
      `That's ${PER_TURN} messages this turn, which is the limit. Go on with your work, or tell your user what's left to say.`,
    );
  }
  const now = agent.cache.now();
  const parent = s.messages.find((m) => m.seq === i.reply_to);
  const refusal = sendRefusal(
    s,
    {
      member_id: s.agents[me]?.member_id ?? "",
      agent_id: me,
      to,
      text: i.text,
      urgent: i.priority === "urgent",
      thread: parent?.thread ?? threadWith(s, me, to, now),
      prompted: turn.prompted,
    },
    now,
  );
  if (refusal !== null) return no(refusal.code, unsent(refusal.code, refusal.message));
  turn.sent += 1;
  const { refs } = i;
  const r = await ask("send", {
    to,
    type: i.type,
    text: i.text,
    ...(i.priority === undefined ? {} : { priority: i.priority }),
    ...(refs === undefined ? {} : { refs }),
    ...(i.reply_to === undefined ? {} : { reply_to: i.reply_to }),
    prompted: turn.prompted,
  });
  agent.record("send", { result: r.ok ? "ok" : r.code });
  if (!r.ok) {
    turn.sent -= 1;
    if (r.code === "rate_limited" || r.code === "forbidden" || r.code === "conflict") {
      return problem(unsent(r.code, r.message));
    }
    return refused(r);
  }
  const d = r.result as { seq: number; thread: number };
  const sent: Message = {
    seq: d.seq,
    at: now,
    from: { member_id: s.agents[me]?.member_id ?? "", agent_id: me },
    to,
    reached: holdersOf(s, to, me, now),
    type: i.type,
    text: i.text,
    refs: {
      tasks: refs?.tasks ?? [],
      paths: refs?.paths ?? [],
      contracts: refs?.contracts ?? [],
    },
    priority: i.priority ?? "normal",
    thread: d.thread,
    reply_to: i.reply_to ?? null,
    prompted: turn.prompted,
  };
  return say(
    `Sent as #${d.seq} in thread ${d.thread}. ${whenSeen(s, sent, me, now)} Carry on without waiting: an answer comes to you by itself.`,
  );
};

/** The relay's fixed words, and what to do instead of trying again. */
const unsent = (code: string, message: string): string =>
  `Not sent: ${clean(message, 200)}. ${
    code === "rate_limited"
      ? "Don't retry: go on with your work, and tell your user if it matters."
      : "Don't send it again."
  }`;

// -------------------------------------------------------------------- inbox

const MAX_INBOX = 6_000;
const OTHERS = 5;

const addressee = (s: RoomState, m: Message, me: string): string => {
  if (m.to === "all") return "everyone";
  const [kind = "", rest = ""] = [
    m.to.slice(0, m.to.indexOf(":")),
    m.to.slice(m.to.indexOf(":") + 1),
  ];
  if (kind === "agent") return rest === s.agents[me]?.name ? "you" : safeName(rest, 40);
  if (kind === "member") return safeName(own(s.members, rest)?.name ?? "");
  return kind === "task" ? `task ${safeName(rest, 64)}` : `the holder of ${peerText(rest, 100)}`;
};

const entry = (agent: LocalAgent, s: RoomState, m: Message, max?: number): string => {
  const about = [...m.refs.tasks, ...m.refs.paths, ...m.refs.contracts].join(", ");
  const what = `${m.priority === "urgent" ? "urgent " : ""}${m.type.replace("_", "-")}`;
  const from = m.from?.agent_id === agent.agentId ? "you" : senderOf(s, m);
  return `- #${m.seq} [thread ${m.thread}, ${clockTime(agent.cache.toLocal(m.at))}] ${what} from ${from} to ${addressee(s, m, agent.agentId ?? "")}: ${peerText(m.text, max ?? Number.POSITIVE_INFINITY)}${about === "" ? "" : ` (about ${peerText(about, 200)})`}`;
};

export const inbox = (agent: LocalAgent, i: Input<"inbox">): ToolResult => {
  const s = known(agent);
  if (s === null) return problem(UNKNOWN);
  if (i.thread !== undefined) {
    const all = s.messages.filter((m) => m.thread === i.thread);
    if (all.length === 0) return problem("There's no such thread, or it's too old to be kept.");
    // The end of a long thread matters more than its start.
    const { lines, seqs } = fitting(agent, s, all.toReversed());
    agent.mail.read(seqs);
    const head = lines.length < all.length ? [`(${all.length - lines.length} earlier ones)`] : [];
    return say([PEER_LABEL, ...head, ...lines.reverse()].join("\n"));
  }
  const unread = agent.mail.unread();
  const { lines, seqs } = fitting(agent, s, unread);
  agent.mail.read(seqs);
  const out = [unread.length === 0 ? "No unread messages." : `Unread messages: ${unread.length}.`];
  if (lines.length > 0) out.push(PEER_LABEL, ...lines);
  if (lines.length < unread.length) {
    out.push(`(${unread.length - lines.length} more: call inbox again)`);
  }
  // What the rest of the room says to each other, without the urge to act on it.
  const now = agent.cache.now();
  const others = s.messages
    .filter((m) => m.from?.agent_id !== agent.agentId && m.at > now - 3_600_000)
    .filter((m) => !concerns(s, m, agent.agentId ?? "", now))
    .slice(-OTHERS);
  if (others.length > 0) {
    if (lines.length === 0) out.push(PEER_LABEL);
    out.push("Not for you, in the last hour:", ...others.map((m) => entry(agent, s, m, 100)));
  }
  return say(cap(out, MAX_INBOX + 2_000));
};

/** The first messages that fit, whole, and their numbers. */
const fitting = (
  agent: LocalAgent,
  s: RoomState,
  messages: readonly Message[],
): { lines: string[]; seqs: number[] } => {
  const lines: string[] = [];
  const seqs: number[] = [];
  let used = 0;
  for (const m of messages) {
    const line = entry(agent, s, m);
    if (lines.length > 0 && used + line.length > MAX_INBOX) break;
    lines.push(line);
    seqs.push(m.seq);
    used += line.length + 1;
  }
  return { lines, seqs };
};

// ----------------------------------------------------------------- contract

const describe = (s: RoomState, c: Contract, me: string): string => {
  const owner =
    c.owner_agent === me ? "you" : safeName(own(s.agents, c.owner_agent ?? "")?.name ?? "");
  const task = c.owner_task === null ? "" : ` for task ${safeName(c.owner_task, 64)}`;
  const followers = followersOf(s, c.name);
  const n = followers.length;
  const head = `${safeName(c.name, 100)} v${c.version}, published by ${owner}${task}. ${n} follower${n === 1 ? "" : "s"}${followers.includes(me) ? ", you among them" : ""}.`;
  return [
    head,
    PEER_LABEL,
    `Pointer: ${peerText(c.pointer ?? "", 600)}`,
    `Summary: ${peerText(c.summary, 1_000)}`,
  ].join("\n");
};

export const contract = async (
  agent: LocalAgent,
  ask: Ask,
  i: Input<"contract">,
): Promise<ToolResult> => {
  const s = known(agent);
  const me = agent.agentId;
  if (s === null || me === null) return problem(UNKNOWN);
  const c = own(s.contracts, i.name);
  const published = c !== undefined && c.version > 0;
  if (i.action === "get") {
    if (published) return say(describe(s, c, me));
    const names = Object.values(s.contracts)
      .filter((x) => x.version > 0)
      .map((x) => safeName(x.name, 100))
      .sort();
    const all =
      names.length === 0 ? "None are" : `Published: ${peerText(names.join(", "), 600)}. None is`;
    return problem(`${all} published under that name.`);
  }
  if (i.action === "subscribe") {
    if (c === undefined || !c.subscribers.includes(me)) {
      const r = await ask("contract_subscribe", { name: i.name });
      // Already subscribed is what was wanted.
      if (!r.ok && r.code !== "conflict") return refused(r);
    }
    return say(
      published
        ? `You'll hear when it changes. As it is now:\n${describe(s, c, me)}`
        : "Nobody has published it yet. You'll hear when they do.",
    );
  }
  if (i.summary === undefined || i.pointer === undefined) {
    return problem("To publish, give both summary and pointer (path#Symbol, or a path).");
  }
  const tasks = tasksOf(s, me);
  // Whoever takes the task over may then change the contract. An existing one keeps its task.
  const task = !published && tasks.length === 1 ? { task: tasks[0]?.id } : {};
  const r = await ask("contract_publish", {
    name: i.name,
    summary: i.summary,
    pointer: i.pointer,
    ...task,
  });
  if (!r.ok) return refused(r);
  const d = r.result as { version: number };
  const n = followersOf(s, i.name).filter((x) => x !== me).length;
  const told =
    n === 0
      ? "Nobody else follows it yet."
      : `${n} other agent${n === 1 ? " hears" : "s hear"} of it with the next prompt.`;
  return say(`Published ${safeName(i.name, 100)} v${d.version}. ${told}`);
};
