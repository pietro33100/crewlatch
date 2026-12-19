// SPDX-License-Identifier: Apache-2.0
// Messages (spec §5). Text is peer data: stored as sent and never interpreted.
import { type Caller, callerMember } from "../authz.js";
import { fail } from "../errors.js";
import type { Payload, Recipient } from "../schemas.js";
import { type MessageType, own, type Priority, type Refs } from "../state.js";
import type { Tx } from "../tx.js";

const NO_REFS: Refs = { tasks: [], paths: [], contracts: [] };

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
  let thread: number | null = null;
  let reply_to: number | null = null;
  if (p.reply_to !== undefined) {
    const parent = tx.s.messages.find((m) => m.seq === p.reply_to);
    if (parent === undefined) fail("not_found", "that message is no longer in the room");
    thread = parent.thread;
    reply_to = parent.seq;
  }
  const seq = tx.nextSeq;
  tx.emit("message_sent", {
    message: {
      seq,
      at: tx.now,
      from: { member_id: member.id, agent_id: c.agent?.id ?? null },
      to,
      type: p.type,
      text: p.text,
      refs: p.refs ?? NO_REFS,
      priority: p.priority,
      thread: thread ?? seq,
      reply_to,
    },
  });
  return { seq, to };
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
      type,
      text,
      refs,
      priority,
      thread: seq,
      reply_to: null,
    },
  });
  return seq;
};
