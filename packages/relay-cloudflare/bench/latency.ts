// SPDX-License-Identifier: Apache-2.0
// `pnpm --filter @crewlatch/relay-cloudflare bench`: latencies against the
// relay under `wrangler dev --local` on this machine (spec §3: command round
// trip p50 < 150 ms same region; fan-out to every agent p50 < 200 ms).
//
// It starts its own wrangler dev on port 8788 with a throwaway state folder,
// connects BENCH_AGENTS agents (default 50) with Node's built-in WebSocket
// (the client Phase 3 uses), and measures:
// - round trip: one agent's command to its ack, with every agent connected;
// - fan-out: an admin command to each agent's receipt of the event.
// Commands are paced under the relay's 20 per second per connection.
// Local numbers show the relay's own overhead; production adds the network.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { devSecret, startDev } from "../scripts/wrangler.ts";

const AGENTS = Number(process.env.BENCH_AGENTS ?? 50);
const ROUNDS = Number(process.env.BENCH_ROUNDS ?? 200);
const PACE_MS = 60;

type Frame = { kind: string; id?: string; type?: string; seq?: number; [k: string]: unknown };

let nextId = 0;

class Client {
  private ws: WebSocket;
  private replies = new Map<string, (f: Frame) => void>();
  onEvt: (f: Frame, at: number) => void = () => {};
  welcome: Promise<Frame>;

  constructor(url: string, token: string, agent: boolean) {
    this.ws = new WebSocket(url);
    this.welcome = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => {
        this.ws.send(
          JSON.stringify({
            v: 1,
            kind: "hello",
            token,
            ...(agent ? { agent: { machine_label: "bench" } } : {}),
          }),
        );
      });
      this.ws.addEventListener("message", (e) => {
        const at = performance.now();
        const f = JSON.parse(String(e.data)) as Frame;
        if (f.kind === "welcome") resolve(f);
        else if (f.kind === "evt") this.onEvt(f, at);
        else if (f.id !== undefined) this.replies.get(f.id)?.(f);
        else reject(new Error(`refused: ${String(e.data)}`));
      });
      this.ws.addEventListener("error", () => reject(new Error("socket error")));
    });
  }

  cmd(type: string, payload: unknown): Promise<Frame> {
    // Ids must be unique per member, not per connection: idempotency is keyed
    // by (member, id), and every client here shares the admin's token.
    nextId += 1;
    const id = `b${nextId}`;
    const reply = new Promise<Frame>((resolve) => this.replies.set(id, resolve));
    this.ws.send(JSON.stringify({ v: 1, kind: "cmd", id, type, payload }));
    return reply;
  }

  close(): void {
    this.ws.close(1000, "bench done");
  }
}

const pct = (xs: number[], p: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? Number.NaN;
};
const ms = (x: number) => `${x.toFixed(1)} ms`;
const sleep = (t: number) => new Promise((r) => setTimeout(r, t));
const progress = (line: string) => process.stderr.write(`bench: ${line}\n`);

const main = async () => {
  const secret = devSecret();
  const state = mkdtempSync(join(tmpdir(), "crewlatch-bench-"));
  const relay = await startDev({ port: 8788, persistTo: state, quiet: true });
  try {
    const res = await fetch(`${relay.url}/v1/rooms`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ admin_name: "Bench" }),
    });
    const room = (await res.json()) as { room_id: string; token: string };
    progress(`relay up at ${relay.url}; room created (${res.status})`);
    const ws = `${relay.url.replace("http", "ws")}/v1/rooms/${room.room_id}/ws`;
    const admin = new Client(ws, room.token, false);
    await admin.welcome;
    const agents: Client[] = [];
    for (let i = 0; i < AGENTS; i++) {
      const a = new Client(ws, room.token, true);
      await a.welcome;
      agents.push(a);
    }

    progress(`${agents.length} agents connected`);
    // Round trip: one agent, with the room full.
    const rtt: number[] = [];
    const first = agents[0] as Client;
    for (let i = 0; i < ROUNDS; i++) {
      const t = performance.now();
      const r = await first.cmd("agent_status", { status: i % 2 === 0 ? "busy" : "idle" });
      rtt.push(performance.now() - t);
      if (r.kind !== "ack") throw new Error(`round trip refused: ${JSON.stringify(r)}`);
      await sleep(PACE_MS);
    }

    progress("round trip done");
    // Fan-out: an admin command to every agent's receipt of its event.
    const deliveries: number[] = [];
    const lastPerRound: number[] = [];
    for (let i = 0; i < ROUNDS; i++) {
      const t = performance.now();
      const got: number[] = [];
      const all = new Promise<void>((resolve) => {
        for (const a of agents) {
          a.onEvt = (f, at) => {
            if (f.type !== "settings_updated") return;
            got.push(at - t);
            if (got.length === agents.length) resolve();
          };
        }
      });
      const r = await admin.cmd("settings_update", { settings: { lease_ttl_min: 20 + (i % 10) } });
      if (r.kind !== "ack") throw new Error(`fan-out command refused: ${JSON.stringify(r)}`);
      await all;
      deliveries.push(...got);
      lastPerRound.push(Math.max(...got));
      await sleep(PACE_MS);
    }

    for (const c of [admin, ...agents]) c.close();
    const out = {
      relay: "wrangler dev --local (workerd), 127.0.0.1",
      agents: AGENTS,
      rounds: ROUNDS,
      round_trip: { p50: pct(rtt, 50), p99: pct(rtt, 99) },
      fan_out_each: { p50: pct(deliveries, 50), p99: pct(deliveries, 99) },
      fan_out_last: { p50: pct(lastPerRound, 50), p99: pct(lastPerRound, 99) },
    };
    process.stdout.write(
      [
        `relay: ${out.relay}; ${AGENTS} agents, ${ROUNDS} rounds`,
        `round trip (command → ack)        p50 ${ms(out.round_trip.p50)}   p99 ${ms(out.round_trip.p99)}`,
        `fan-out, each agent (cmd → evt)   p50 ${ms(out.fan_out_each.p50)}   p99 ${ms(out.fan_out_each.p99)}`,
        `fan-out, last agent of each round p50 ${ms(out.fan_out_last.p50)}   p99 ${ms(out.fan_out_last.p99)}`,
        "",
        JSON.stringify(out),
        "",
      ].join("\n"),
    );
  } finally {
    await relay.stop();
    rmSync(state, { recursive: true, force: true });
  }
};

await main();
