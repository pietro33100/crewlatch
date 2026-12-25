// SPDX-License-Identifier: Apache-2.0
// `relay dev` and `room create` with the bundle that the plugin ships.
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildRelay } from "../../relay-node/scripts/build.js";
import { run } from "../src/cli.js";
import type { Io } from "../src/io.js";
import { Bench } from "./support/bench.js";

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const at = s.address();
      s.close(() => resolve(at !== null && typeof at === "object" ? at.port : 0));
    });
  });

let b: Bench;
let stops: Array<() => Promise<number>>;
beforeEach(async () => {
  b = new Bench();
  b.env.CREWLATCH_CREATE_SECRET = undefined;
  stops = [];
  await buildRelay(join(b.plugin, "dist"));
});
afterEach(async () => {
  for (const stop of stops) await stop();
  b.remove();
});

/** The real network, which the bench otherwise stands in for. */
const real = (): Io => {
  const { open: _, ...io } = b.io();
  return { ...io, fetch: globalThis.fetch };
};

/** Runs `relay dev` until it says where it is, or until it gives up. */
const dev = async (...args: string[]): Promise<{ said: string; stop: () => Promise<number> }> => {
  let said = "";
  let interrupt = (): void => {};
  let up = (): void => {};
  const ready = new Promise<void>((resolve) => {
    up = resolve;
  });
  const line = (l: string): void => {
    said += `${l}\n`;
  };
  const io: Io = {
    ...real(),
    out: line,
    err: line,
    onInterrupt: (f) => {
      interrupt = f;
      up();
      return () => {};
    },
  };
  const code = run(["relay", "dev", ...args], io);
  await Promise.race([ready, code]);
  const stop = (): Promise<number> => {
    interrupt();
    return code;
  };
  stops.push(stop);
  return { said, stop };
};

describe("relay dev", () => {
  it("runs from the plugin alone, keeps its rooms, and room create finds its secret", async () => {
    const port = await freePort();
    const relay = `ws://127.0.0.1:${port}`;
    const first = await dev("--port", String(port));
    const home = join(b.home, ".crewlatch", "relay");
    expect(first.said).toContain(`crewlatch relay: ${relay}\n`);
    expect(first.said).toContain(home);
    const secret = readFileSync(join(home, "create-secret"), "utf8").trim();
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.said).not.toContain(secret);
    if (process.platform !== "win32") {
      expect(statSync(join(home, "create-secret")).mode & 0o777).toBe(0o600);
      expect(statSync(home).mode & 0o777).toBe(0o700);
    }

    const create = ["room", "create", "--relay", relay, "--name", "Ada"];
    expect(await run(create, real()), b.out).toBe(0);
    expect(b.out).not.toContain(secret);
    expect(b.credentials().room).toMatch(/^r_/);
    expect(await first.stop()).toBe(0);

    const second = await dev("--port", String(port));
    expect(readFileSync(join(home, "create-secret"), "utf8").trim()).toBe(secret);
    b.out = "";
    expect(await run(["invite"], real()), b.out).toBe(0);
    expect(b.invite).not.toBe("");
    expect(await second.stop()).toBe(0);
  });

  it("gives its secret to a relay on this machine only", async () => {
    await (await dev("--port", String(await freePort()))).stop();
    const secret = readFileSync(
      join(b.home, ".crewlatch", "relay", "create-secret"),
      "utf8",
    ).trim();
    const away = ["room", "create", "--relay", "wss://relay.example.com", "--name", "Ada"];
    expect(await b.run(away)).toBe(1);
    expect(b.out).toContain("set CREWLATCH_CREATE_SECRET");
    expect(b.requests).toEqual([]);
    await b.create(); // the bench's own, on 127.0.0.1
    expect(b.requests.map((r) => r.auth)).toEqual([`Bearer ${secret}`]);
  });

  it("another relay on this machine, which doesn't take that secret: asks for its own", async () => {
    await (await dev("--port", String(await freePort()))).stop();
    const file = join(b.home, ".crewlatch", "relay", "create-secret");
    writeFileSync(file, `${"x".repeat(43)}\n`); // not the one of the bench's relay
    expect(await b.create()).toBe(1);
    expect(b.out).toContain("the relay refused: creating a room needs the relay's create secret");
    expect(b.out).toContain("set CREWLATCH_CREATE_SECRET to that relay's own");
    b.interactive = true;
    b.respond = async () =>
      Response.json({ code: "bad_request", message: "invalid create request" }, { status: 400 });
    expect(await b.create()).toBe(1); // that isn't about the secret, so it doesn't ask for one
    expect(b.asked).toEqual([]);
    b.respond = null;
    b.requests.length = 0;
    b.answers = ["the-create-secret", "n"];
    expect(await b.create(), b.out).toBe(0);
    expect(b.requests.map((r) => r.auth)).toEqual([
      `Bearer ${"x".repeat(43)}`,
      "Bearer the-create-secret",
    ]);
  });

  it("keeps them in --data instead, and leaves the home folder alone", async () => {
    const r = await dev("--port", String(await freePort()), "--data", "elsewhere");
    const dir = join(b.repo, "elsewhere");
    expect(r.said).toContain(dir);
    expect(readdirSync(dir)).toEqual(expect.arrayContaining(["create-secret", "rooms"]));
    expect(existsSync(join(b.home, ".crewlatch"))).toBe(false);
  });

  it("says what is wrong when it can't start", async () => {
    const port = String(await freePort());
    await dev("--port", port);
    const same = await dev("--port", String(await freePort()));
    expect(await same.stop()).toBe(1);
    expect(same.said).toContain("another relay is using this data folder");
    const taken = await dev("--port", port, "--data", "other");
    expect(await taken.stop()).toBe(1);
    expect(taken.said).toContain("that port is taken");
    rmSync(join(b.plugin, "dist"), { recursive: true });
    const none = await dev();
    expect(await none.stop()).toBe(1);
    expect(none.said).toContain("came without its relay");
  });
});
