// SPDX-License-Identifier: Apache-2.0
// Time on both relays (ADR 0010): the engine uses the clock it's given, arms
// one alarm for the next deadline, and never acts earlier than its last event.
import { beforeEach, describe, expect, it } from "vitest";
import { SimAgent } from "../sim-agent.js";
import { type RelayTarget, T0 } from "../target.js";

const MIN = 60_000;

export const time = (R: RelayTarget): void => {
  beforeEach(() => R.clock.set(T0));

  describe("the relay's clock", () => {
    it("events carry the test clock's time, and the alarm is armed for the next deadline", async () => {
      R.clock.set(T0 + 123);
      const c = await R.createRoom();
      const a = new SimAgent(R, c.room_id, c.token);
      await a.connect();
      R.clock.set(T0 + 5_000);
      await a.ok("lease_acquire", { patterns: ["src/x.ts"], mode: "exclusive", minutes: 1 });
      // Events go out before their ack, so this one has arrived.
      expect(a.events.find((e) => e.type === "lease_acquired")?.at).toBe(T0 + 5_000);
      // The socket's hello deadline (opened at T0 + 123) comes first, then the lease's.
      const hello = T0 + 123 + 10_001;
      expect(await R.alarm(c.room_id)).toBe(hello);
      R.clock.set(hello);
      expect(await R.fireAlarm(c.room_id)).toBe(true);
      expect(await R.alarm(c.room_id)).toBe(T0 + 5_000 + MIN);
    });

    it("a host whose clock is 10 minutes behind can't revive an expired lease", async () => {
      const c = await R.createRoom();
      const j = await R.join(c.room_id, c.invite.code, "Bo");
      const a = new SimAgent(R, c.room_id, c.token);
      const b = new SimAgent(R, c.room_id, String(j.body.token));
      await a.connect();
      await b.connect();
      const got = (await a.ok("lease_acquire", {
        patterns: ["src/x.ts"],
        mode: "exclusive",
        minutes: 5,
      })) as { lease_ids: string[] };
      R.clock.advance(6 * MIN);
      await b.ok("lease_acquire", { patterns: ["src/x.ts"], mode: "exclusive", minutes: 30 });
      const { live: before } = await R.state(c.room_id);
      await R.restart(c.room_id);
      await a.until(() => a.closed !== null);
      R.clock.advance(-10 * MIN);
      await a.connect();
      expect(await a.cmd("lease_renew", { lease_ids: got.lease_ids })).toMatchObject({
        kind: "err",
      });
      await a.ok("agent_status", { status: "busy" });
      for (const e of a.events.filter((x) => x.seq > before.seq)) {
        expect(e.at).toBeGreaterThanOrEqual(before.clock);
      }
      expect(await R.clockStepBacks(c.room_id)).toBeGreaterThan(0);
    });
  });
};
