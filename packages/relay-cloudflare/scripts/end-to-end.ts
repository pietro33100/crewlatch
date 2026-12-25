// SPDX-License-Identifier: Apache-2.0
// An end-to-end check of a running relay, whichever it is. A room is created
// with the secret and joined by invite; two agents race for one task (one
// wins); the relay is killed and started again on the same state; both agents
// resume from last_seq with nothing lost or repeated, and the winner's retried
// claim returns the stored outcome.
import { Client, freshId } from "./client.ts";

export interface RunningRelay {
  url: string;
  secret: string;
  stop(): Promise<void>;
}

/** `start` is called twice, and the second relay has to find what the first one stored. */
export const endToEnd = async (start: () => Promise<RunningRelay>): Promise<number> => {
  let failed = 0;
  const check = (ok: boolean, what: string): void => {
    process.stdout.write(`${ok ? "ok  " : "FAIL"} ${what}\n`);
    if (!ok) failed += 1;
  };

  let relay = await start();
  try {
    const http = relay.url;
    const res = await fetch(`${http}/v1/rooms`, {
      method: "POST",
      headers: { Authorization: `Bearer ${relay.secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ admin_name: "Ada" }),
    });
    const room = (await res.json()) as { room_id: string; token: string; invite: { code: string } };
    check(res.status === 201, "create a room with the secret");
    const denied = await fetch(`${http}/v1/rooms`, { method: "POST", body: "{}" });
    check(denied.status === 403, "create without the secret is refused");
    const j = await fetch(`${http}/v1/rooms/${room.room_id}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ invite: room.invite.code.toLowerCase(), name: "Bo" }),
    });
    const bo = (await j.json()) as { token: string };
    check(j.status === 200, "join through the invite");

    const ws = `${http.replace("http", "ws")}/v1/rooms/${room.room_id}/ws`;
    const admin = new Client(ws, { token: room.token });
    await admin.welcome;
    const imported = await admin.cmd("task_import", {
      tasks: [{ id: "t1", title: "T1", goal: "Do it", done_when: "pnpm test" }],
      approve: true,
    });
    check(imported.kind === "ack", "the admin imports a task");
    const a = new Client(ws, { token: room.token, agent: { machine_label: "machine-a" } });
    const b = new Client(ws, { token: bo.token, agent: { machine_label: "machine-b" } });
    const ids = [(await a.welcome).agent, (await b.welcome).agent] as Array<{ id: string }>;
    const claimIds = [freshId("claim"), freshId("claim")];
    const [ra, rb] = await Promise.all([
      a.cmd("claim_task", { id: "t1" }, claimIds[0]),
      b.cmd("claim_task", { id: "t1" }, claimIds[1]),
    ]);
    const winner = ra?.kind === "ack" ? 0 : 1;
    check(
      [ra, rb].filter((r) => r?.kind === "ack").length === 1 &&
        [ra, rb].some((r) => r?.code === "conflict"),
      "two agents race for one task: one ack, one conflict",
    );
    const seqBefore = [a.lastSeq ?? 0, b.lastSeq ?? 0];

    // Kill the relay (sockets drop without a close), then start it on the same state.
    await relay.stop();
    await Promise.all([a.closed, b.closed, admin.closed]);
    relay = await start();
    check(true, "relay killed and started again on the same state");
    const ws2 = `${relay.url.replace("http", "ws")}/v1/rooms/${room.room_id}/ws`;

    const a2 = new Client(ws2, {
      token: room.token,
      agent: { machine_label: "machine-a" },
      agent_id: ids[0]?.id as string,
      last_seq: seqBefore[0] as number,
    });
    const b2 = new Client(ws2, {
      token: bo.token,
      agent: { machine_label: "machine-b" },
      agent_id: ids[1]?.id as string,
      last_seq: seqBefore[1] as number,
    });
    const [wa, wb] = await Promise.all([a2.welcome, b2.welcome]);
    check(wa.mode === "events" && wb.mode === "events", "both resume from last_seq (events mode)");
    check(
      a2.problems.length === 0 && b2.problems.length === 0,
      "no gaps or duplicates across the restart",
    );
    check(
      (wa.agent as { id: string }).id === ids[0]?.id &&
        (wb.agent as { id: string }).id === ids[1]?.id,
      "both keep their agent ids",
    );
    const again = await [a2, b2][winner]?.cmd("claim_task", { id: "t1" }, claimIds[winner]);
    check(
      JSON.stringify(again) === JSON.stringify([ra, rb][winner]),
      "the winner's retried claim returns the stored outcome",
    );

    // The winner's turn in the merge slot: one token, for one push of one commit (A20).
    const [mine, other] = winner === 0 ? [a2, b2] : [b2, a2];
    const sha = "a".repeat(40);
    const queued = await mine.cmd("task_update", { id: "t1", action: "submit" });
    check(queued.kind === "ack", "the finished task gets the merge slot");
    const refused = await other.cmd("slot_token", { task_id: "t1", sha });
    check(refused.kind !== "ack", "nobody else gets a push token");
    const issued = await mine.cmd("slot_token", { task_id: "t1", sha });
    const { token = "" } = (issued.result ?? {}) as { token?: string };
    check(issued.kind === "ack" && token !== "", "the slot's holder does");
    const use = { token, branch: "hack/main", sha };
    const spent = [await mine.cmd("push_check", use), await mine.cmd("push_check", use)];
    check(spent[0]?.kind === "ack" && spent[1]?.kind !== "ack", "the token works once");
    const said = JSON.stringify([mine.events, other.events]);
    check(token !== "" && !said.includes(token), "and the room never sees it");
    const landed = await mine.cmd("slot_report_merged", { task_id: "t1", sha, files: ["a.ts"] });
    check(landed.kind === "ack", "the merge is reported");
    for (const c of [a2, b2]) c.close();
  } finally {
    await relay.stop();
  }
  return failed;
};
