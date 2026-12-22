// SPDX-License-Identifier: Apache-2.0
// Guards against vacuous property tests: with a pinned seed, the random walks
// must reach every deep state the invariant checkers are meant to see. If this
// fails after a change to arb.ts, the walks got shallower; fix the generator,
// not this list.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { runWalk, walkArb } from "./arb.js";

const MUST_SEE_EVENTS = [
  "task_claimed",
  "task_blocked",
  "task_unblocked",
  "task_released",
  "task_queued",
  "slot_granted",
  "slot_renewed",
  "task_bounced",
  "task_merged",
  "task_ready",
  "task_cancelled",
  "slot_reordered",
  "lease_acquired",
  "lease_renewed",
  "lease_released",
  "lease_expired",
  "agent_offline",
  "agent_abandoned",
  "member_revoked",
  "message_sent",
  "contract_published",
  "room_paused",
  "room_resumed",
  "task_updated",
  "settings_updated",
  "agent_registered",
  "contract_subscribed",
];
const MUST_SEE_LEASE_ENDS = ["released", "merged", "cancelled", "abandoned", "taken_over"];
/** A contract's news reached someone who subscribed, and someone whose task builds on it. */
const MUST_SEE_NOTICES = ["contract:subscriber", "contract:claimant"];
const MUST_SEE_OUTCOMES = [
  "bad_request",
  "unauthorized",
  "forbidden",
  "conflict",
  "not_found",
  "paused",
  "idempotency_conflict",
  "rate_limited",
  "replayed",
];

describe("walk coverage", () => {
  it("random walks reach every deep state and every refusal", async () => {
    const seen = new Set<string>();
    await fc.assert(
      fc.property(walkArb(), ({ universe, syms }) => {
        runWalk(universe, syms, (room, w) => {
          const st = w.step === null ? undefined : room.steps[w.step];
          if (st === undefined) return;
          for (const e of st.result.events) {
            seen.add(e.type);
            if (e.type === "lease_released") seen.add(`lease:${e.payload.reason}`);
            if (e.type === "message_sent" && e.payload.message.type === "contract_changed") {
              const { to, refs } = e.payload.message;
              const c = room.state.contracts[refs.contracts[0] ?? ""];
              const asked = c?.subscribers.some(
                (id) => `agent:${room.state.agents[id]?.name}` === to,
              );
              seen.add(asked === true ? "contract:subscriber" : "contract:claimant");
            }
          }
          if (st.result.replayed) seen.add("replayed");
          else if (!st.result.outcome.ok) seen.add(st.result.outcome.error.code);
        });
      }),
      { numRuns: 300, seed: 20261219 },
    );
    expect(MUST_SEE_EVENTS.filter((t) => !seen.has(t))).toEqual([]);
    expect(MUST_SEE_LEASE_ENDS.filter((t) => !seen.has(`lease:${t}`))).toEqual([]);
    expect(MUST_SEE_NOTICES.filter((t) => !seen.has(t))).toEqual([]);
    expect(MUST_SEE_OUTCOMES.filter((t) => !seen.has(t))).toEqual([]);
  });
});
