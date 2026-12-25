// SPDX-License-Identifier: Apache-2.0
// `node bench/big-room.ts`: how long one very large room holds up the others.
// All rooms share a thread, and every 100 events a room writes its whole state.
// One room gets 500 tasks with every field full; then it takes commands at the
// highest rate a connection may send, while a small room's round trips are timed.
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "../../relay-cloudflare/scripts/client.ts";
import { buildRelay } from "../scripts/build.ts";
import { startProcess } from "../scripts/process.ts";

const TASKS = Number(process.env.BENCH_TASKS ?? 500);
const EVENTS = 450; // four or five snapshots
const sleep = (t: number) => new Promise((r) => setTimeout(r, t));
const pct = (xs: number[], p: number): number =>
  [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))] ?? 0;

const data = mkdtempSync(join(tmpdir(), "crewlatch-big-room-"));
await buildRelay();
const relay = await startProcess(data);
try {
  const room = async (): Promise<Client> => {
    const res = await fetch(`${relay.url}/v1/rooms`, {
      method: "POST",
      headers: { Authorization: `Bearer ${relay.secret}` },
      body: '{"admin_name":"Bench"}',
    });
    const r = (await res.json()) as { room_id: string; token: string };
    const ws = `${relay.url.replace("http", "ws")}/v1/rooms/${r.room_id}/ws`;
    const c = new Client(ws, { token: r.token, agent: { machine_label: "bench" } });
    await c.welcome;
    return c;
  };
  const [big, small] = [await room(), await room()];
  const full = (i: number) => ({
    id: `t${i}`,
    title: "t".repeat(200),
    goal: "g".repeat(1_000),
    done_when: "d".repeat(1_000),
    notes: "n".repeat(1_000),
    touches: Array.from({ length: 50 }, (_, k) => `src/${"p".repeat(200)}/${i}/${k}.ts`),
  });
  for (let i = 0; i < TASKS; i += 25) {
    const tasks = Array.from({ length: Math.min(25, TASKS - i) }, (_, k) => full(i + k));
    const r = await big.cmd("task_import", { tasks });
    if (r.kind !== "ack") throw new Error(`import refused: ${JSON.stringify(r)}`);
  }

  let busy = true;
  const load = (async () => {
    for (let i = 0; i < EVENTS; i++) {
      const r = await big.cmd("agent_status", { status: i % 2 === 0 ? "busy" : "idle" });
      if (r.kind !== "ack") throw new Error(`refused: ${JSON.stringify(r)}`);
      await sleep(52);
    }
    busy = false;
  })();
  const rtt: number[] = [];
  for (let i = 0; busy; i++) {
    const t = performance.now();
    await small.cmd("agent_status", { status: i % 2 === 0 ? "busy" : "idle" });
    rtt.push(performance.now() - t);
    await sleep(52);
  }
  await load;
  const files = readdirSync(join(data, "rooms")).map((f) => statSync(join(data, "rooms", f)).size);
  process.stdout.write(
    `a room with ${TASKS} full tasks (largest file ${(Math.max(...files) / 1e6).toFixed(0)} MB); ` +
      `another room's round trip, ${rtt.length} times: ` +
      `p50 ${pct(rtt, 50).toFixed(1)} ms, p99 ${pct(rtt, 99).toFixed(1)} ms, ` +
      `longest ${Math.max(...rtt).toFixed(0)} ms\n`,
  );
} finally {
  await relay.stop();
  rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
