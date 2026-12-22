// SPDX-License-Identifier: Apache-2.0
// The relay link across a thread boundary: same behaviour as the direct one,
// and a dead worker is replaced without losing track of who we are (A11).
import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LinkConfig } from "../src/agent.js";
import { LEASE_MS } from "../src/gate.js";
import { directLink, serveLink, type WorkerHandle, workerLink } from "../src/link.js";
import { task } from "./support/relay-imports.js";
import { reasonOf, World } from "./support/world.js";

/** A worker without the thread: both ends of the channel, with structured clones. */
class FakeWorker implements WorkerHandle {
  readonly out = new EventEmitter();
  readonly in = new EventEmitter();
  dead = false;
  /** While true, the worker is wedged: it takes messages and never answers. */
  wedged = false;
  constructor(readonly config: LinkConfig) {}
  postMessage(m: unknown): void {
    const copy = structuredClone(m);
    if (!this.dead && !this.wedged) queueMicrotask(() => this.in.emit("message", copy));
  }
  on(event: string, f: (...a: never[]) => void): this {
    this.out.on(event, f as (...a: unknown[]) => void);
    return this;
  }
  crash(): void {
    if (this.dead) return;
    this.dead = true;
    this.out.emit("error", new Error("boom"));
    this.out.emit("exit");
  }
  terminate(): void {
    this.dead = true;
  }
}

let w: World;
let workers: FakeWorker[];
let spawnFails: number;
const said: string[] = [];
const link = () =>
  workerLink(
    (config) => {
      if (spawnFails > 0) {
        spawnFails -= 1;
        throw new Error("no threads left");
      }
      const f = new FakeWorker(structuredClone(config));
      workers.push(f);
      serveLink(
        {
          postMessage: (m) => {
            const copy = structuredClone(m);
            queueMicrotask(() => {
              if (!f.dead) f.out.emit("message", copy);
            });
          },
          on: (e, g) => f.in.on(e, g),
        },
        f.config,
        directLink(w.hub.open),
      );
      return f;
    },
    (l) => said.push(l),
  );
beforeEach(async () => {
  w = await World.create();
  workers = [];
  spawnFails = 0;
  said.length = 0;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await w.stop();
});

describe("a link in a worker", () => {
  it("leases, denies and reports status like a direct one", async () => {
    const a = await w.online("s-a", { openLink: link() });
    const b = await w.online("s-b", { openLink: link() });
    expect(await a.edit("src/x.ts")).toEqual({});
    expect(reasonOf(await b.edit("src/x.ts"))).toContain("is leased by");
    expect(w.agentRecord(a).status).toBe("busy");
    expect(workers.length).toBe(2);
  });

  it.each([
    ["direct", () => directLink(w.hub.open)],
    ["worker", link],
  ])("never sends a local path or the token: %s", async (_name, open) => {
    const a = await w.online("s-a", { openLink: open() });
    for (const text of [join(w.root, "src/a.ts"), w.room.token, homedir()]) {
      const r = await a.agent.cmd("task_update", { id: "t1", action: "progress", note: text });
      expect(r).toMatchObject({ ok: false, code: "bad_request" });
    }
    const sent = w.hub.sockets.flatMap((s) => s.sentByClient.slice(1)).join("\n"); // after hello
    for (const s of [w.root, w.room.token, homedir()]) expect(sent).not.toContain(s);
  });

  it("starts another worker as the same agent when one dies", async () => {
    const a = await w.online("s-a", { openLink: link() });
    const id = a.agent.agentId;
    await a.agent.cmd("task_import", { tasks: [task("t1")], approve: true });
    await a.agent.cmd("claim_task", { id: "t1" });
    const pending = a.agent.cmd("lease_acquire", { patterns: ["src/y.ts"], mode: "exclusive" });
    workers[0]?.crash();
    expect(await pending).toMatchObject({ ok: false, code: "timeout" });
    expect(a.agent.online).toBe(false);
    expect(await a.edit("src/z.ts")).toEqual({}); // fails open at once
    expect(a.agent.unchecked).toBe(1);
    await vi.waitFor(() => expect(a.agent.online).toBe(true), 4_000);
    expect(workers[1]?.config.agentId).toBe(id);
    expect(w.state.tasks.t1?.claimant).toBe(id);
    expect(said).toEqual(["the relay worker failed: Error"]);
  });

  it("keeps trying if a worker can't be started", async () => {
    spawnFails = 1;
    const a = w.start("s-a", { openLink: link() });
    void a.hook("prompt");
    await vi.waitFor(() => expect(a.agent.online).toBe(true), 4_000);
    expect(workers.length).toBe(1);
  });

  it("answers in time even if the worker is wedged", async () => {
    const a = await w.online("s-a", { openLink: link() });
    if (workers[0] !== undefined) workers[0].wedged = true;
    const t = performance.now();
    expect(await a.edit("src/x.ts")).toEqual({});
    expect(performance.now() - t).toBeLessThan(LEASE_MS + 400);
    const r = await a.agent.cmd("agent_status", { status: "idle" }, { timeoutMs: 100 });
    expect(r).toMatchObject({ code: "timeout" });
  });

  it("closes the socket on stop, then the worker, and answers offline after", async () => {
    const a = await w.online("s-a", { openLink: link() });
    const l = link()(workers[0]?.config as LinkConfig, {
      onWelcome: () => {},
      onEvents: () => {},
      onStatus: () => {},
    });
    const waiting = l.cmd("agent_status", { status: "idle" });
    l.stop();
    l.stop();
    expect(await waiting).toMatchObject({ code: "offline" });
    expect(await l.cmd("agent_status", { status: "idle" })).toMatchObject({ code: "offline" });
    l.resync();
    a.agent.close();
    await vi.waitFor(() => expect(workers.every((x) => x.dead)).toBe(true));
    await w.hub.settle();
    expect(w.hub.sockets.map((s) => s.done)).toEqual([true, true]);
    expect(w.hub.sockets.every((s) => s.conn === null || s.conn.closed !== null)).toBe(true);
  });
});
