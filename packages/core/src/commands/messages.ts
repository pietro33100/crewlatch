// SPDX-License-Identifier: Apache-2.0
// Messages (spec §5). Text is peer data: stored as sent and never interpreted.
import { type Caller, callerMember } from "../authz.js";
import { fail } from "../errors.js";
import type { Payload, Recipient } from "../schemas.js";
import { holdersOf, sendRefusal, threadWith } from "../sending.js";
import { type MessageType, own, type Priority, type Refs } from "../state.js";
import type { Tx } from "../tx.js";

const recipient = (tx: Tx, r: Recipient): string => {
  switch (r.kind) {
    case "all":
      return "all";
    case "agent":
      if (!Object.values(tx.s.agents).some((a) => a.name === r.name)) {
        fail("not_found", "no agent has that name");
      }
      return `agent:${r.name}`;
    case "member":
      if (own(tx.s.members, r.id) === undefined) fail("not_found", "no such member");
      return `member:${r.id}`;
    case "task":
      if (own(tx.s.tasks, r.id) === undefined) fail("not_found", "no such task");
      return `task:${r.id}`;
    case "path":
      return `path:${r.pattern}`;
  }
};

export const send = (tx: Tx, p: Payload<"send">, c: Caller) => {
  const member = callerMember(c);
  const to = recipient(tx, p.to);
  const agent_id = c.agent?.id ?? null;
  // Without a reply_to, agents stay in the thread they are in with each other.
  let thread = agent_id === null ? null : threadWith(tx.s, agent_id, to, tx.now);
  let reply_to: number | null = null;
  if (p.reply_to !== undefined) {
    const parent = tx.s.messages.find((m) => m.seq === p.reply_to);
    if (parent === undefined) fail("not_found", "that message is no longer in the room");
    thread = parent.thread;
    reply_to = parent.seq;
  }
  const prompted = agent_id !== null && p.prompted;
  const no = sendRefusal(
    tx.s,
    {
      member_id: member.id,
      agent_id,
      to,
      text: p.text,
      urgent: p.priority === "urgent",
      thread,
      prompted,
    },
    tx.now,
  );
  if (no !== null) fail(no.code, no.message);
  const seq = tx.nextSeq;
  tx.emit("message_sent", {
    message: {
      seq,
      at: tx.now,
      from: { member_id: member.id, agent_id },
      to,
      reached: holdersOf(tx.s, to, agent_id, tx.now),
      type: p.type,
      text: p.text,
      refs: p.refs ?? { tasks: [], paths: [], contracts: [] },
      priority: p.priority,
      thread: thread ?? seq,
      reply_to,
      prompted,
    },
  });
  return { seq, to, thread: thread ?? seq };
};

/** A message from the room itself. Its text is a fixed template, never peer text. */
export const sendSystem = (
  tx: Tx,
  to: string,
  type: MessageType,
  text: string,
  refs: Refs,
  priority: Priority = "normal",
): number => {
  const seq = tx.nextSeq;
  tx.emit("message_sent", {
    message: {
      seq,
      at: tx.now,
      from: null,
      to,
      reached: [],
      type,
      text,
      refs,
      priority,
      thread: seq,
      reply_to: null,
      prompted: false,
    },
  });
  return seq;
};
