// SPDX-License-Identifier: Apache-2.0
// Which messages concern an agent (spec §8): those addressed to it, and those
// about its claimed tasks, the files it leases or the contracts it follows.
import { type Message, type RoomState, reaches } from "@crewlatch/core";

export const concerns = (s: RoomState, m: Message, agentId: string, now: number): boolean => {
  const to = (t: string): boolean => reaches(s, t, agentId, now);
  // The room writes to each agent it means, so its references are only details.
  if (m.from === null) return to(m.to);
  if (m.from.agent_id === agentId) return false;
  return (
    to(m.to) ||
    m.refs.tasks.some((t) => to(`task:${t}`)) ||
    m.refs.paths.some((p) => to(`path:${p}`)) ||
    m.refs.contracts.some(
      (c) => Object.hasOwn(s.contracts, c) && s.contracts[c]?.subscribers.includes(agentId),
    )
  );
};
