// SPDX-License-Identifier: Apache-2.0
// Starts the relay locally under this package's pinned wrangler: no account,
// no remote bindings (--local), no usage metrics or update check, listening
// on 127.0.0.1 only.
// Used by the dev, smoke and bench scripts and by the plugin's tests. For using
// Crewlatch on one machine there is `crewlatch relay dev`, the Node relay.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEV_VARS = join(PKG, ".dev.vars");

/**
 * The local create secret, from .dev.vars; the file is made (mode 0600,
 * git-ignored) with a random secret if it doesn't exist.
 */
export const devSecret = (): string => {
  if (!existsSync(DEV_VARS)) {
    const secret = randomBytes(32).toString("base64url");
    writeFileSync(DEV_VARS, `ROOM_CREATE_SECRET=${secret}\n`, { mode: 0o600, flag: "wx" });
  }
  const m = /^ROOM_CREATE_SECRET=(\S+)$/m.exec(readFileSync(DEV_VARS, "utf8"));
  if (m === null) throw new Error(".dev.vars has no ROOM_CREATE_SECRET line");
  return m[1] as string;
};

/** A loopback port that is free right now. */
export const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => resolve(a !== null && typeof a === "object" ? a.port : 0));
    });
  });

export interface DevRelay {
  url: string;
  child: ChildProcess;
  stop(): Promise<void>;
}

export const startDev = async (opts: {
  port: number;
  persistTo: string;
  quiet?: boolean;
}): Promise<DevRelay> => {
  devSecret();
  const bin = join(
    dirname(createRequire(import.meta.url).resolve("wrangler/package.json")),
    "bin",
    "wrangler.js",
  );
  const args = [
    bin,
    "dev",
    "--local",
    "--ip",
    "127.0.0.1",
    "--port",
    String(opts.port),
    // Left alone, every wrangler dev goes for the same inspector port, and two
    // that start together can both pick it: "Address already in use".
    "--inspector-port",
    String(await freePort()),
    "--persist-to",
    opts.persistTo,
    "--show-interactive-dev-session=false",
  ];
  const child = spawn(process.execPath, args, {
    cwd: PKG,
    stdio: opts.quiet === true ? "ignore" : "inherit",
    // No usage metrics, and no banner: the banner's npm update check is the
    // only other request wrangler dev makes on its own.
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" },
  });
  const url = `http://127.0.0.1:${opts.port}`;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      if (process.platform === "win32") {
        // There are no signals there: a kill would leave workerd running.
        spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      } else child.kill("SIGTERM");
    }
    await exited;
  };
  // Ready when the Worker answers (any route; unknown ones are 404).
  for (let i = 0; i < 300; i++) {
    if (child.exitCode !== null) throw new Error(`wrangler dev exited with ${child.exitCode}`);
    try {
      const res = await fetch(`${url}/`);
      await res.body?.cancel();
      return { url, child, stop };
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  await stop();
  throw new Error("wrangler dev didn't start within 60 s");
};
