// SPDX-License-Identifier: Apache-2.0
// Entry point of dist/local.js. One file, two roles: the front on the main
// thread, and the relay client in a worker thread made from the same file.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import type { LinkConfig } from "./agent.js";
import { startFront } from "./front.js";
import { directLink, serveLink, workerLink } from "./link.js";

declare const __CREWLATCH_VERSION__: string;

/** Longest time between the two signals of an ordinary end, on a busy machine. */
const GOODBYE_MS = 1_000;

/** stdout is the MCP channel, so anything said goes to stderr, without details. */
const log = (line: string): void => {
  process.stderr.write(`crewlatch: ${line}\n`);
};

if (!isMainThread && parentPort !== null) {
  serveLink(parentPort, workerData as LinkConfig, directLink());
} else {
  console.log = console.info = console.debug = console.error;
  // A hook that fails lets one edit through; a crash lets all of them through.
  process.on("uncaughtException", (e) => log(`unexpected ${e.name}`));
  process.on("unhandledRejection", () => log("unexpected rejection"));
  const front = await startFront({
    env: process.env,
    cwd: process.cwd(),
    claudePid: process.ppid,
    version: __CREWLATCH_VERSION__,
    pluginRoot: join(dirname(fileURLToPath(import.meta.url)), ".."),
    openLink: workerLink(
      (config) => new Worker(new URL(import.meta.url), { workerData: config, stdout: true }),
      log,
    ),
    log,
    // A moment for the worker to close its socket, so the room sees us leave.
    onClosed: () => setTimeout(() => process.exit(0), 50),
  });
  // Claude Code ends a server with SIGINT, and SIGTERM 100 ms later (F18). Any
  // other signal is someone else's: a SIGINT that nothing follows is ignored,
  // and a SIGTERM out of the blue is a kill, which the user must hear of (A11).
  let interrupted = Number.NEGATIVE_INFINITY;
  process.on("SIGINT", () => {
    interrupted = performance.now();
  });
  process.on("SIGTERM", () => front.close(performance.now() - interrupted < GOODBYE_MS));
}
