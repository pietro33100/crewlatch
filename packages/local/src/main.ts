// SPDX-License-Identifier: Apache-2.0
// Entry point of dist/local.js. One file, two roles: the front on the main
// thread, and the relay client in a worker thread made from the same file.
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import type { LinkConfig } from "./agent.js";
import { startFront } from "./front.js";
import { directLink, serveLink, workerLink } from "./link.js";

declare const __CREWLATCH_VERSION__: string;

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
    openLink: workerLink(
      (config) => new Worker(new URL(import.meta.url), { workerData: config, stdout: true }),
      log,
    ),
    log,
    // A moment for the worker to close its socket, so the room sees us leave.
    onClosed: () => setTimeout(() => process.exit(0), 50),
  });
  process.on("SIGINT", front.close);
  process.on("SIGTERM", front.close);
}
