// SPDX-License-Identifier: Apache-2.0
// What both command hooks need from their process: stdin, and where they are.
import { DataDir, dataRoot } from "./data.js";
import type { HookEnv } from "./shim.js";

const STDIN_MS = 1_500;
const MAX_STDIN = 1_000_000;

/** Claude Code writes one JSON object and closes the pipe. Gives up rather than hang. */
export const readStdin = (from: NodeJS.ReadableStream = process.stdin): Promise<string> =>
  new Promise((resolve) => {
    let got = "";
    const done = (): void => {
      clearTimeout(timer);
      from.removeAllListeners();
      from.on("error", () => {});
      from.pause();
      resolve(got);
    };
    const timer = setTimeout(done, STDIN_MS);
    from.setEncoding("utf8");
    from.on("data", (d) => {
      got += String(d);
      if (got.length > MAX_STDIN) done();
    });
    from.on("end", done);
    from.on("error", done);
  });

export const hookEnv = (env: Readonly<Record<string, string | undefined>>): HookEnv => {
  const pid = Number(env.CLAUDE_PID);
  return {
    data: new DataDir(dataRoot(env)),
    claudePid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
    now: Date.now(),
    node: process.version,
  };
};
