// SPDX-License-Identifier: Apache-2.0
// `node scripts/smoke.ts`: the end-to-end check against the built relay, with a
// kill -9 in the middle. `--url <url>` and `--again <command>` check one that
// somebody else started instead, such as a container (.github/workflows/ci.yml):
// the command has to kill it and start it again on the same data. Its create
// secret is then in ROOM_CREATE_SECRET.
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { endToEnd, type RunningRelay } from "../../relay-cloudflare/scripts/end-to-end.ts";
import { buildRelay } from "./build.ts";
import { startProcess } from "./process.ts";

const text = { type: "string" } as const;
const { url, again } = parseArgs({ options: { url: text, again: text } }).values;

const answers = async (at: string): Promise<void> => {
  for (let i = 0; i < 100; i++) {
    const up = await fetch(at).then(
      () => true,
      () => false,
    );
    if (up) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("the relay doesn't answer");
};

if (url !== undefined && again !== undefined) {
  let starts = 0;
  const failed = await endToEnd(async (): Promise<RunningRelay> => {
    starts += 1;
    await answers(url);
    const secret = process.env.ROOM_CREATE_SECRET ?? "";
    // The first stop is the kill and the new start; the last one is the caller's.
    const stop = async (): Promise<void> => {
      if (starts === 1) execSync(again, { stdio: "inherit" });
    };
    return { url, secret, stop };
  });
  if (failed > 0) process.exitCode = 1;
} else {
  const data = mkdtempSync(join(tmpdir(), "crewlatch-smoke-"));
  try {
    await buildRelay();
    if ((await endToEnd(() => startProcess(data))) > 0) process.exitCode = 1;
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
