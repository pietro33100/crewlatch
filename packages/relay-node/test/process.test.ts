// SPDX-License-Identifier: Apache-2.0
// The bundle as a process of its own, as Docker and `crewlatch relay dev` run
// it: killed in the middle of its work, started twice, asked to stop.
import { type ChildProcess, spawn } from "node:child_process";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { SimAgent } from "../../relay-cloudflare/test/harness/sim-agent.js";
import type { Created } from "../../relay-cloudflare/test/harness/target.js";
import { buildRelay } from "../scripts/build.ts";
import { ask, openSocket, removeDir, SECRET, tempDir } from "./target.js";

let root: string;
let bundle: string;
const children = new Set<ChildProcess>();

beforeAll(async () => {
  root = tempDir();
  await buildRelay(join(root, "built"));
  // Somewhere with no node_modules around it.
  mkdirSync(join(root, "alone"));
  bundle = join(root, "alone", "relay.js");
  cpSync(join(root, "built", "relay.js"), bundle);
});
afterAll(async () => {
  for (const c of children) c.kill("SIGKILL");
  await Promise.all([...children].map((c) => exit(c)));
  removeDir(root);
});

const exit = (c: ChildProcess): Promise<number | null> =>
  c.exitCode !== null || c.signalCode !== null
    ? Promise.resolve(c.exitCode)
    : new Promise((resolve) => c.once("exit", (code) => resolve(code)));

interface Started {
  child: ChildProcess;
  url: string;
  out(): string;
}
/** Runs the bundle. Its url is "" if it ended instead of listening. */
const run = async (data: string, env: Record<string, string> = {}): Promise<Started> => {
  const child = spawn(process.execPath, [bundle], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "",
      SystemRoot: process.env.SystemRoot ?? "",
      CREWLATCH_RELAY_DATA: join(root, data),
      CREWLATCH_RELAY_PORT: "0",
      ROOM_CREATE_SECRET: SECRET,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  let out = "";
  const url = await new Promise<string>((resolve) => {
    const hear = (d: Buffer): void => {
      out += String(d);
      const m = /listening on (http:\S+)/.exec(out);
      if (m !== null) resolve(m[1] as string);
    };
    child.stdout.on("data", hear);
    child.stderr.on("data", hear);
    child.once("close", () => resolve(""));
  });
  return { child, url, out: () => out };
};
const create = async (url: string): Promise<Created> => {
  const headers = { Authorization: `Bearer ${SECRET}` };
  const r = await ask(`${url}/v1/rooms`, "POST", headers, '{"admin_name":"Ada"}');
  if (r.status !== 201) throw new Error(`create failed: ${JSON.stringify(r)}`);
  return r.body as unknown as Created;
};

describe.concurrent("the relay as a process", () => {
  it("killed with -9 under load, it has every command it acknowledged, once", async ({
    expect,
  }) => {
    let { child, url } = await run("killed");
    const c = await create(url);
    // They look the address up at each connection: it changes with the restart.
    const target = { open: (id: string) => openSocket(url, id) } as never;
    const agents = Array.from(
      { length: 8 },
      (_, i) => new SimAgent(target, c.room_id, c.token, { machineLabel: `m-${i}` }),
    );
    for (const a of agents) await a.connect();

    const acked = new Map<string, { agent: SimAgent; payload: unknown; reply: unknown }>();
    let kills = 0;
    let n = 0;
    for (let round = 0; round < 3; round++) {
      let going = true;
      const work = agents.map(async (agent, i) => {
        while (going) {
          const id = `load-${round}-${i}-${n++}`;
          // One file each, so that every acknowledged one must still be there.
          const payload = { patterns: [`src/${id}.ts`], mode: "exclusive", minutes: 60 };
          try {
            const reply = await agent.cmd("lease_acquire", payload, id);
            if (reply.kind === "ack") acked.set(id, { agent, payload, reply });
          } catch {
            return; // the relay is gone
          }
          await new Promise((resolve) => setTimeout(resolve, 55)); // under 20 a second
        }
      });
      // By count, not by time: a busy disk confirms fewer in a second. The kill comes
      // right after a reply, with the other agents' commands still on their way.
      while (acked.size < (round + 1) * 40) await new Promise((resolve) => setTimeout(resolve, 3));
      child.kill("SIGKILL");
      kills += 1;
      await exit(child);
      going = false;
      await Promise.all(work);
      ({ child, url } = await run("killed"));
      for (const a of agents) expect((await a.connect()).mode).toBe("events");
    }
    expect(kills).toBe(3);
    expect(acked.size).toBeGreaterThanOrEqual(120);

    const look = new SimAgent(target, c.room_id, c.token, { machineLabel: null });
    const room = (await look.connect()).snapshot as {
      leases: Record<string, { patterns: string[] }>;
    };
    const held = Object.values(room.leases).flatMap((l) => l.patterns);
    expect(new Set(held).size).toBe(held.length);
    for (const id of acked.keys()) expect(held).toContain(`src/${id}.ts`);
    // Sent again, a command gets the answer it had, and nothing happens twice.
    for (const [id, { agent, payload, reply }] of [...acked].slice(-20)) {
      expect(await agent.cmd("lease_acquire", payload, id)).toEqual(reply);
    }
    for (const a of agents) a.assertClean();
  });

  it("refuses a folder that another relay is using, and says so", async ({ expect }) => {
    const first = await run("shared");
    const second = await run("shared");
    expect(second.url).toBe("");
    expect(await exit(second.child)).toBe(1);
    expect(second.out()).toBe("crewlatch-relay: another relay is using this data folder\n");
    expect((await create(first.url)).room_id).toMatch(/^r_/);
  });

  // Windows has no signals: there, a stop is a kill.
  it.skipIf(process.platform === "win32")(
    "stops when asked, and says goodbye",
    async ({ expect }) => {
      const r = await run("stopped");
      const c = await create(r.url);
      const target = { open: (id: string) => openSocket(r.url, id) } as never;
      const a = new SimAgent(target, c.room_id, c.token);
      await a.connect();
      r.child.kill("SIGTERM");
      expect(await exit(r.child)).toBe(0);
      await a.until(() => a.closed !== null);
      expect(a.closed).toEqual({ code: 1001, reason: "the relay is restarting" });
    },
  );

  it("reads its secret from a file, and won't start without it", async ({ expect }) => {
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
    const file = { ROOM_CREATE_SECRET: "", ROOM_CREATE_SECRET_FILE: join(root, "secret") };
    const r = await run("file", file);
    expect((await create(r.url)).room_id).toMatch(/^r_/);
    const missing = await run("missing", {
      ROOM_CREATE_SECRET_FILE: join(root, "not-there"),
    });
    expect(missing.url).toBe("");
    expect(missing.out()).toBe("crewlatch-relay: ROOM_CREATE_SECRET_FILE can't be read\n");
  });

  it("says what is wrong at the start, without a path or a stack trace", async ({ expect }) => {
    const first = await run("port-1");
    const port = new URL(first.url).port;
    const taken = await run("port-2", { CREWLATCH_RELAY_PORT: port });
    expect(taken.out()).toBe("crewlatch-relay: that port is taken\n");
    const odd = await run("port-3", { CREWLATCH_RELAY_PORT: "http" });
    expect(odd.out()).toBe("crewlatch-relay: CREWLATCH_RELAY_PORT must be a port number\n");
    const none = await run("port-4", { ROOM_CREATE_SECRET: "" });
    expect(none.out()).toContain("nobody can create rooms");
    expect(await exit(taken.child)).toBe(1);
  });
});
