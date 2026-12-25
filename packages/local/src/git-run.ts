// SPDX-License-Identifier: Apache-2.0
// Runs git where nobody can answer it: for a claimed task's branch, beside the
// hooks, and for `crewlatch merge`. A fetch or a push may want a password. Nobody
// would see it ask, and it would take over the person's terminal, so git gets no
// terminal and no prompt. It gets a time limit, and it never outlives us.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { GIT } from "./program.js";

const QUIET = [...["-c", "gc.auto=0"], ...["-c", "maintenance.auto=false"]];
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

const NOBODY = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "", // set but empty: git then doesn't go on to other helpers
  GCM_INTERACTIVE: "never",
  SSH_ASKPASS_REQUIRE: "never",
};

/** Ours, without what would point git at another repo. */
const gitEnv = (o: RunOptions): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[k];
  return {
    ...env,
    LC_ALL: "C", // for the one message we look for
    ...(o.ask === true ? {} : NOBODY),
    ...o.env,
  };
};

const windows = process.platform === "win32";

/** Ends a process and whatever it started, such as ssh. */
export const endTree = (pid: number, signal: "SIGTERM" | "SIGKILL" = "SIGTERM"): void => {
  try {
    if (windows) {
      const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
      spawn(taskkill, ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
        .on("error", () => {})
        .unref();
    } else process.kill(-pid, signal);
  } catch {
    // It has ended by itself.
  }
};

const running = new Set<number>();
/** Nothing we started may outlive us: once we're gone, nobody is left to stop it. */
export const endGit = (): void => running.forEach((pid) => void endTree(pid));
process.once("exit", endGit);

export interface Ran {
  ok: boolean;
  out: string;
  /** What git said about it. It may hold paths and addresses, so it is only for the person. */
  err: string;
  /** Another git was moving the same ref. */
  locked: boolean;
}
export interface RunOptions {
  ms: number;
  /** Runs the repo's own hooks too. Only a push wants that. */
  hooks?: boolean;
  /** A person is at the terminal, and git or ssh may ask them for a password. */
  ask?: boolean;
  env?: Readonly<Record<string, string>>;
}
export const runGit = (cwd: string, args: readonly string[], o: RunOptions): Promise<Ran> =>
  new Promise((resolve) => {
    const out: Buffer[] = [];
    let err = "";
    const ask = o.ask === true;
    const child = spawn(GIT, [...(o.hooks === true ? [] : NO_HOOKS), ...QUIET, ...args], {
      cwd,
      env: gitEnv(o),
      stdio: [ask ? "inherit" : "ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: !windows && !ask, // a session of its own, which has no terminal
    });
    const { pid } = child;
    // With a person there it is in our group, and Ctrl-C reaches it as it does us.
    if (pid !== undefined && !ask) running.add(pid);
    const done = (ok: boolean): void => {
      clearTimeout(timer);
      if (pid !== undefined) running.delete(pid);
      const locked = !ok && /\.lock'|cannot lock ref/.test(err);
      resolve({ ok, out: Buffer.concat(out).toString("utf8"), err: err.trim(), locked });
    };
    const timer = setTimeout(() => {
      if (ask) child.kill();
      else if (pid !== undefined) endTree(pid);
      done(false);
    }, o.ms);
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => {
      if (err.length < 10_000) err += d.toString("utf8");
    });
    child.once("error", () => done(false));
    child.once("close", (code) => done(code === 0));
  });

/** Runs git, trying again while another git in this repo moves the same refs. */
export const runGitPatiently = async (
  cwd: string,
  args: readonly string[],
  o: RunOptions,
): Promise<Ran> => {
  const until = performance.now() + o.ms;
  for (;;) {
    const r = await runGit(cwd, args, { ...o, ms: Math.max(1, until - performance.now()) });
    if (r.ok || !r.locked) return r;
    const wait = 100 + Math.random() * 200;
    if (performance.now() + wait >= until) return r;
    await new Promise((done) => setTimeout(done, wait));
  }
};
