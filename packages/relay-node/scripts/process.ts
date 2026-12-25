// SPDX-License-Identifier: Apache-2.0
// The built relay as a process of its own, for the smoke test and the bench.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { RunningRelay } from "../../relay-cloudflare/scripts/end-to-end.ts";
import { PKG } from "./build.ts";

const SECRET = randomBytes(32).toString("base64url");

/** Resolves with what `find` makes of the child's output, or rejects if it ends first. */
const output = (child: ChildProcess, find: RegExp): Promise<string> =>
  new Promise((resolve, reject) => {
    let out = "";
    const hear = (d: Buffer): void => {
      out += String(d);
      const m = find.exec(out);
      if (m !== null) resolve(m[1] ?? "");
    };
    child.stdout?.on("data", hear);
    child.stderr?.on("data", hear);
    child.once("close", () => reject(new Error(`the relay ended: ${out}`)));
  });

/** Starts dist/relay.js on `data`. Stopping it is a kill -9. */
export const startProcess = async (data: string): Promise<RunningRelay> => {
  const child = spawn(process.execPath, [join(PKG, "dist", "relay.js")], {
    env: {
      ...process.env,
      CREWLATCH_RELAY_DATA: data,
      CREWLATCH_RELAY_PORT: "0",
      ROOM_CREATE_SECRET: SECRET,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const ended = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const url = await output(child, /listening on (http:\S+)/);
  return {
    url,
    secret: SECRET,
    stop: async () => {
      child.kill("SIGKILL");
      await ended;
    },
  };
};
