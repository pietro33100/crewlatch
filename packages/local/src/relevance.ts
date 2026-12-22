// SPDX-License-Identifier: Apache-2.0
// Which messages concern an agent (spec §8): those addressed to it, and those
// about its claimed tasks, the files it leases or the contracts it follows.
import { addressed, type Message, type RoomState, reaches } from "@crewlatch/core";

/** `now` counts for what a message refers to. Whom it is addressed to is settled when it is sent. */
export const concerns = (s: RoomState, m: Message, agentId: string, now: number): boolean => {
  if (m.from?.agent_id === agentId) return false;
  if (addressed(s, m, agentId)) return true;
  // The room writes to each agent it means, so its references are only details.
  if (m.from === null) return false;
  return (
    m.refs.tasks.some((t) => reaches(s, `task:${t}`, agentId, now)) ||
    m.refs.paths.some((p) => reaches(s, `path:${p}`, agentId, now)) ||
    m.refs.contracts.some(
      (c) => Object.hasOwn(s.contracts, c) && s.contracts[c]?.subscribers.includes(agentId),
    )
  );
};
