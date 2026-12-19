// SPDX-License-Identifier: Apache-2.0
// Who may run which command (DESIGN §9). The relay authenticates the token and
// passes the actor; core checks membership, ownership and role.
import { fail } from "./errors.js";
import { type Agent, type Member, own, type RoomState } from "./state.js";

/** The authenticated caller. `agent_id` is set when an agent (not the CLI) sends. */
export type Actor = { kind: "system" } | { kind: "member"; member_id: string; agent_id?: string };

/** system: the relay only. admin: an admin member. agent: one of the member's agents. member: any member. */
export type Audience = "system" | "admin" | "agent" | "member";

export interface Caller {
  member: Member | null;
  agent: Agent | null;
}

export const resolveCaller = (s: RoomState, actor: Actor, audience: Audience): Caller => {
  if (audience === "system") {
    if (actor.kind !== "system") fail("forbidden", "only the relay may run this command");
    return { member: null, agent: null };
  }
  if (actor.kind === "system") fail("forbidden", "this command must come from a member");
  const member = own(s.members, actor.member_id);
  if (member === undefined || member.revoked) fail("unauthorized", "unknown or revoked member");
  let agent: Agent | null = null;
  if (actor.agent_id !== undefined) {
    const a = own(s.agents, actor.agent_id);
    if (a === undefined || a.member_id !== member.id) {
      fail("unauthorized", "that agent does not belong to this member");
    }
    agent = a;
  }
  if (audience === "admin" && member.role !== "admin") {
    fail("forbidden", "only an admin may run this command");
  }
  if (audience === "agent") {
    if (agent === null) fail("bad_request", "this command must come from an agent");
    if (agent.status === "offline") fail("conflict", "the agent is offline; reconnect first");
  }
  return { member, agent };
};

/** For handlers whose audience is "agent": resolveCaller guarantees the agent. */
export const callerAgent = (c: Caller): Agent => {
  if (c.agent === null) throw new Error("agent command without an agent");
  return c.agent;
};

export const callerMember = (c: Caller): Member => {
  if (c.member === null) throw new Error("member command without a member");
  return c.member;
};
