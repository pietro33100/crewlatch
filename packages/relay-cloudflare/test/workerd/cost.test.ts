// SPDX-License-Identifier: Apache-2.0
// Rows written per operation, as the Durable Object's SQL cursors report them
// (the billed unit), plus setAlarm calls (also billed as rows written). The
// numbers feed docs/cost-cloudflare.md; the expectations keep them from
// creeping up unnoticed.
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { SimAgent } from "../harness/sim-agent.js";
import { T0 } from "./clock.js";
import { workerd as R, stub } from "./target.js";
import type { TestRoom } from "./worker.js";

const MIN = 60_000;
const task = (id: string, touches: string[] = []) => ({
  id,
  title: `Task ${id}`,
  goal: `Do ${id}`,
  done_when: "pnpm test",
  touches,
});

describe("rows written per operation", () => {
  it("matches the cost note", async () => {
    R.clock.set(T0);
    const c = await R.createRoom();
    const stats = () => runInDurableObject(stub(c.room_id), (i: TestRoom) => i.stats());
    const table: Record<string, { rows: number; alarms: number }> = {};
    const measure = async (name: string, f: () => Promise<unknown>) => {
      const a = await stats();
      await f();
      const b = await stats();
      table[name] = { rows: b.rows_written - a.rows_written, alarms: b.alarms_set - a.alarms_set };
    };

    const admin = new SimAgent(R, c.room_id, c.token, { machineLabel: null });
    await measure("hello, member only (CLI)", () => admin.connect());
    let token = "";
    await measure("join (HTTP)", async () => {
      const j = await R.join(c.room_id, c.invite.code, "Bo");
      token = String(j.body.token);
    });
    const a = new SimAgent(R, c.room_id, token);
    await measure("hello, new agent", () => a.connect());
    await measure("task_import, 2 tasks", () =>
      admin.ok("task_import", { tasks: [task("t1", ["src/a/**"]), task("t2")], approve: true }),
    );
    await measure("claim_task (1 touch)", () => a.ok("claim_task", { id: "t1" }));
    await measure("agent_status", () => a.ok("agent_status", { status: "busy" }));
    await measure("lease_acquire", () =>
      a.ok("lease_acquire", { patterns: ["docs/x.md"], mode: "exclusive", minutes: 1 }),
    );
    await measure("send (message)", () =>
      a.ok("send", { to: "all", type: "heads_up", text: "working on t1" }),
    );
    await measure("task_update progress", () =>
      a.ok("task_update", { id: "t1", action: "progress", note: "half way" }),
    );
    await measure("a refused command", () => a.cmd("claim_task", { id: "nope" }));
    await measure("a retried command (replay)", async () => {
      await a.ok("agent_status", { status: "idle" }, "same-id");
      const before = await stats();
      await a.ok("agent_status", { status: "idle" }, "same-id");
      const after = await stats();
      table["  of which the replay"] = {
        rows: after.rows_written - before.rows_written,
        alarms: after.alarms_set - before.alarms_set,
      };
    });
    R.clock.advance(MIN);
    await measure("alarm: a lease expires", () => R.fireAlarm(c.room_id));
    R.clock.advance(MIN);
    await measure("alarm: liveness sweep, nothing due", () => R.fireAlarm(c.room_id));
    await measure("invite_create", () => admin.ok("invite_create", {}));
    await measure("disconnect", async () => {
      a.close();
      await admin.until(() => admin.types().includes("agent_offline"));
    });

    console.log(
      ["operation | rows written | setAlarm", "---|---|---"]
        .concat(Object.entries(table).map(([k, v]) => `${k} | ${v.rows} | ${v.alarms}`))
        .join("\n"),
    );
    // One event and one idem row: the floor for a command that changes state.
    expect(table.agent_status).toEqual({ rows: 2, alarms: 0 });
    expect(table["send (message)"]).toEqual({ rows: 2, alarms: 0 });
    expect(table["a refused command"]).toEqual({ rows: 1, alarms: 0 });
    expect(table["  of which the replay"]).toEqual({ rows: 0, alarms: 0 });
    expect(table["alarm: liveness sweep, nothing due"]?.rows).toBe(0);
    for (const v of Object.values(table)) expect(v.alarms).toBeLessThanOrEqual(1);
  });

  it("a snapshot costs one row plus what it prunes", async () => {
    R.clock.set(T0);
    const c = await R.createRoom();
    const admin = new SimAgent(R, c.room_id, c.token, { machineLabel: null });
    await admin.connect();
    const stats = () => runInDurableObject(stub(c.room_id), (i: TestRoom) => i.stats());
    const seen: number[] = [];
    // TestRoom: a snapshot every 20 events, keeping 30 below it.
    for (let i = 0; i < 80; i++) {
      R.clock.advance(100);
      const a = await stats();
      await admin.ok("settings_update", { settings: { lease_ttl_min: 10 + (i % 7) } });
      seen.push((await stats()).rows_written - a.rows_written);
    }
    const plain = seen.filter((n) => n === 2).length;
    const snapshots = seen.filter((n) => n > 2);
    console.log(`settings_update: ${plain} × 2 rows; with a snapshot: ${snapshots.join(", ")}`);
    expect(snapshots.length).toBeGreaterThanOrEqual(3);
    // A snapshot: 1 (snapshot row) + up to 20 pruned events, over the 2 of the command.
    for (const n of snapshots) expect(n).toBeLessThanOrEqual(2 + 1 + 20);
  });
});
