// SPDX-License-Identifier: Apache-2.0
// Rows written and read per operation, as the Durable Object's SQL cursors
// report them (the billed units), plus setAlarm calls (billed as rows
// written). Every row of docs/cost-cloudflare.md's tables is pinned here, so
// a change that costs more fails until the note is updated with it.
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { SimAgent } from "../harness/sim-agent.js";
import { T0 } from "../harness/target.js";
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

type Cost = { written: number; read: number; alarms: number };
const stats = (roomId: string) => runInDurableObject(stub(roomId), (i: TestRoom) => i.stats());
const print = (title: string, table: Record<string, Cost>) =>
  console.log(
    [`${title}\noperation | rows written | rows read | setAlarm`, "---|---|---|---"]
      .concat(
        Object.entries(table).map(([k, v]) => `${k} | ${v.written} | ${v.read} | ${v.alarms}`),
      )
      .join("\n"),
  );

describe("rows per operation", () => {
  it("matches the cost note", async () => {
    R.clock.set(T0);
    const c = await R.createRoom();
    const table: Record<string, Cost> = {};
    const measure = async (name: string, f: () => Promise<unknown>) => {
      const a = await stats(c.room_id);
      await f();
      const b = await stats(c.room_id);
      table[name] = {
        written: b.rows_written - a.rows_written,
        read: b.rows_read - a.rows_read,
        alarms: b.alarms_set - a.alarms_set,
      };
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
    R.clock.advance(11_000);
    await measure("alarm: hello deadline, nothing to close", () => R.fireAlarm(c.room_id));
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
    await a.ok("agent_status", { status: "idle" }, "same-id");
    await measure("a retried command (replay)", () =>
      a.ok("agent_status", { status: "idle" }, "same-id"),
    );
    R.clock.advance(MIN);
    await measure("alarm: a lease expires", () => R.fireAlarm(c.room_id));
    // Both sockets have been heard from within the last 2 minutes, so the sweep closes nothing.
    await admin.ok("invite_list", {});
    await a.ok("agent_status", { status: "idle" });
    R.clock.advance(2 * MIN);
    await measure("alarm: liveness sweep, nothing due", () => R.fireAlarm(c.room_id));
    await measure("invite_create", () => admin.ok("invite_create", {}));
    await measure("disconnect", async () => {
      a.close();
      await admin.until(() => admin.types().includes("agent_offline"));
    });
    await measure("hello, resume from last_seq", () => a.connect());
    const sha = "a".repeat(40);
    await a.ok("task_update", { id: "t1", action: "submit" });
    let push = "";
    await measure("slot_token", async () => {
      push = ((await a.ok("slot_token", { task_id: "t1", sha })) as { token: string }).token;
    });
    await measure("push_check", () =>
      a.ok("push_check", { token: push, branch: "hack/main", sha }),
    );

    print("per operation (TestRoom)", table);
    expect(table).toEqual({
      "hello, member only (CLI)": { written: 0, read: 1, alarms: 1 },
      "join (HTTP)": { written: 3, read: 3, alarms: 0 },
      "hello, new agent": { written: 2, read: 3, alarms: 0 },
      "alarm: hello deadline, nothing to close": { written: 0, read: 0, alarms: 1 },
      "task_import, 2 tasks": { written: 5, read: 4, alarms: 0 },
      "claim_task (1 touch)": { written: 3, read: 2, alarms: 0 },
      agent_status: { written: 2, read: 1, alarms: 0 },
      lease_acquire: { written: 2, read: 1, alarms: 1 },
      "send (message)": { written: 2, read: 1, alarms: 0 },
      "task_update progress": { written: 2, read: 1, alarms: 0 },
      "a refused command": { written: 1, read: 0, alarms: 0 },
      "a retried command (replay)": { written: 0, read: 1, alarms: 0 },
      "alarm: a lease expires": { written: 1, read: 1, alarms: 1 },
      "alarm: liveness sweep, nothing due": { written: 0, read: 0, alarms: 1 },
      invite_create: { written: 2, read: 1, alarms: 0 },
      slot_token: { written: 2, read: 0, alarms: 0 },
      push_check: { written: 2, read: 3, alarms: 0 },
      disconnect: { written: 1, read: 1, alarms: 0 },
      "hello, resume from last_seq": { written: 3, read: 11, alarms: 1 },
    });
  });

  it("a snapshot costs its row, its part and what it prunes, and reads little more", async () => {
    R.clock.set(T0);
    const c = await R.createRoom();
    const admin = new SimAgent(R, c.room_id, c.token, { machineLabel: null });
    await admin.connect();
    const seen: Cost[] = [];
    // TestRoom: a snapshot every 20 events, keeping 30 below it.
    for (let i = 0; i < 80; i++) {
      R.clock.advance(100);
      const a = await stats(c.room_id);
      await admin.ok("settings_update", { settings: { lease_ttl_min: 10 + (i % 7) } });
      const b = await stats(c.room_id);
      seen.push({
        written: b.rows_written - a.rows_written,
        read: b.rows_read - a.rows_read,
        alarms: 0,
      });
    }
    const snapshots = seen.filter((n) => n.written > 2);
    console.log(
      `settings_update: ${seen.length - snapshots.length} × 2 rows; with a snapshot: ${snapshots
        .map((s) => `${s.written} written, ${s.read} read`)
        .join("; ")}`,
    );
    expect(snapshots.length).toBe(4);
    for (const s of snapshots) {
      // 2 for the command, 2 for the snapshot and its one part, up to 20 pruned events.
      expect(s.written).toBeLessThanOrEqual(2 + 2 + 20);
      // The prune reads by key range: what it deletes plus a handful (the idem
      // lookup, the upserts, the age cut's first row, the small invites table).
      expect(s.read).toBeLessThanOrEqual(20 + 7);
    }
  });

  it("waking from hibernation reads the snapshot and the events since it", async () => {
    R.clock.set(T0);
    const c = await R.createRoom();
    const admin = new SimAgent(R, c.room_id, c.token, { machineLabel: null });
    await admin.connect();
    const tail = () =>
      runInDurableObject(stub(c.room_id), (i: TestRoom, s) => {
        const [snap] = s.storage.sql.exec("SELECT seq FROM snapshot").toArray();
        return i.roomState.seq - Number(snap?.seq ?? 0);
      });
    const reads: Record<string, number> = {};
    for (const want of [1, 10, 19]) {
      let i = 0;
      while ((await tail()) !== want) {
        R.clock.advance(100);
        await admin.ok("settings_update", { settings: { lease_ttl_min: 10 + (i++ % 5) } });
      }
      await R.hibernate(c.room_id);
      reads[`${want} events since the snapshot`] = (await stats(c.room_id)).rows_read;
    }
    console.log(`rows read per wake: ${JSON.stringify(reads)}`);
    // 12 to boot (sqlite_master, two meta rows, the snapshot and its part),
    // then one per event since the snapshot.
    expect(reads).toEqual({
      "1 events since the snapshot": 13,
      "10 events since the snapshot": 22,
      "19 events since the snapshot": 31,
    });
  });
});
