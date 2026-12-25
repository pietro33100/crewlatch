// SPDX-License-Identifier: Apache-2.0
// Finding and running the `claude` command.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

/** The oldest Claude Code with hooks that call plugin tools the way we need (plugin.json engines). */
export const MIN_CLAUDE = "2.1.328";

export type Env = Readonly<Record<string, string | undefined>>;

/** Where `claude` is, or null. CREWLATCH_CLAUDE names another one, for testing versions. */
export const findClaude = (env: Env, platform: NodeJS.Platform): string | null => {
  if (env.CREWLATCH_CLAUDE) return existsSync(env.CREWLATCH_CLAUDE) ? env.CREWLATCH_CLAUDE : null;
  const names = platform === "win32" ? ["claude.exe", "claude.cmd"] : ["claude"];
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    for (const n of names) if (dir !== "" && existsSync(join(dir, n))) return join(dir, n);
  }
  return null;
};

/**
 * Program, arguments and `shell` for child_process. An npm install on Windows
 * is a .cmd file, which only a shell can start.
 */
export const command = (claude: string, args: string[]): [string, string[], boolean] =>
  claude.endsWith(".cmd")
    ? [`"${claude}"`, args.map((a) => `"${a.replaceAll('"', '\\"')}"`), true]
    : [claude, args, false];

export interface ClaudeSaid {
  ok: boolean;
  /** What it printed, errors included. */
  out: string;
}

/** An install clones a repo and downloads a package. */
const LIMIT_MS = 3 * 60_000;

/** Runs `claude` with nothing to type into. Null if it isn't there. */
export const runClaude = (
  env: Env,
  platform: NodeJS.Platform,
  args: readonly string[],
  cwd: string,
): Promise<ClaudeSaid | null> => {
  const claude = findClaude(env, platform);
  if (claude === null) return Promise.resolve(null);
  const [cmd, argv, shell] = command(claude, [...args]);
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    const child = spawn(cmd, argv, {
      cwd,
      env: env as NodeJS.ProcessEnv,
      shell,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: LIMIT_MS,
      windowsHide: true,
    });
    child.stdout?.setEncoding("utf8").on("data", (d) => {
      out += String(d);
    });
    child.stderr?.setEncoding("utf8").on("data", (d) => {
      err += String(d);
    });
    child.once("error", () => resolve(null));
    child.once("close", (code) => resolve({ ok: code === 0, out: code === 0 ? out : out + err }));
  });
};
