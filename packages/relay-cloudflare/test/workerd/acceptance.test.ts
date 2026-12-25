// SPDX-License-Identifier: Apache-2.0
// The shared acceptance suite on workerd, and hibernation, which only exists there.
import { beforeEach, describe, expect, it } from "vitest";
import { SimAgent } from "../harness/sim-agent.js";
import { acceptance, setup } from "../harness/suite/acceptance.js";
import { T0 } from "../harness/target.js";
import { workerd as R } from "./target.js";

acceptance(R);

describe("hibernation", () => {
  beforeEach(() => R.clock.set(T0));

  it("hibernation keeps sockets connected and identities intact", async () => {
    const { c, admin, tokens } = await setup(R, 1);
    const a = new SimAgent(R, c.room_id, tokens[0] as string);
    await a.connect();
    await R.hibernate(c.room_id);
    expect(a.closed).toBeNull();
    await a.ok("agent_status", { status: "busy" });
    await admin.until(() => admin.types().includes("agent_status"));
    const { live, stored } = await R.state(c.room_id);
    expect(live.agents[a.agentId as string]?.status).toBe("busy");
    expect(stored).toEqual(live);
    a.assertClean();
    admin.assertClean();
  });
});
