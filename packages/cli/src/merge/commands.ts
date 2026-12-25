// SPDX-License-Identifier: Apache-2.0
// The commands a merge runs. They come only from what is committed on the
// integration branch (A10): never from the task's own branch, which could change
// its own check, and never from the relay, whose text any member can write.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { join } from "node:path";
import { CrewlatchJsonSchema, type Task, unknownSettings } from "@crewlatch/core";
import { endTree } from "../../../local/src/git-run.js";
import { GIT } from "../../../local/src/program.js";
import { CONFIG_FILE } from "../../../local/src/repo.js";
import { parseTasks, TASKS_FILE } from "../tasks/file.js";
import type { MergeGit } from "./git.js";

/**
 * The files that those commands are in. They never land with a task: everyone's
 * merges run what they say, so only a person changes them (`tasks publish`).
 */
export const APPROVED: readonly string[] = [CONFIG_FILE, TASKS_FILE];

export interface Check {
  /** What it is called, in messages and in the note that the room gets. */
  name: "test_cmd" | "done_when";
  command: string;
}
export type Checks =
  /** `unknown`: settings on that branch that this version doesn't know. */
  | { kind: "ok"; checks: Check[]; unknown: string[] }
  /** `text` follows "can't merge t1: ". */
  | { kind: "refused"; why: "not committed" | "invalid"; text: string };

/** What to run before `task` may land on top of `commit`. */
export const committedChecks = async (
  git: MergeGit,
  commit: string,
  task: Pick<Task, "id" | "done_when">,
): Promise<Checks> => {
  const branch = git.integration;
  const invalid = (file: string): Checks => ({
    kind: "refused",
    why: "invalid",
    text: `the ${file} on ${branch} isn't valid`,
  });
  const plan = await git.fileAt(commit, TASKS_FILE);
  const file = plan === null ? null : parseTasks(plan);
  if (file !== null && file.problems.length > 0) return invalid(TASKS_FILE);
  const entry = file?.tasks.find((t) => t.spec.id === task.id);
  if (entry === undefined || entry.spec.done_when !== task.done_when) {
    return {
      kind: "refused",
      why: "not committed",
      text:
        entry === undefined
          ? `it isn't in the ${TASKS_FILE} on ${branch}`
          : `its done_when in the room isn't the one in the ${TASKS_FILE} on ${branch}`,
    };
  }
  const checks: Check[] = [{ name: "done_when", command: entry.spec.done_when }];
  let unknown: string[] = [];
  const config = await git.fileAt(commit, CONFIG_FILE);
  if (config !== null) {
    let raw: unknown = null;
    try {
      raw = JSON.parse(config);
    } catch {
      // Refused below, like any other file that doesn't fit.
    }
    const r = CrewlatchJsonSchema.safeParse(raw);
    if (!r.success) return invalid(CONFIG_FILE);
    unknown = [...unknownSettings(raw).keys()];
    const { test_cmd, integration_branch } = r.data;
    if (integration_branch !== branch) {
      const text = `the ${CONFIG_FILE} on ${branch} says that work goes to ${integration_branch}`;
      return { kind: "refused", why: "invalid", text };
    }
    // The same command twice would tell nothing new.
    if (test_cmd !== undefined && test_cmd !== entry.spec.done_when) {
      checks.unshift({ name: "test_cmd", command: test_cmd });
    }
  }
  return { kind: "ok", checks, unknown };
};

/**
 * The shell for these commands: the one that runs git's hooks. On Windows that
 * is the one that comes with git, so that a team shares its commands.
 */
export const shell = (platform: NodeJS.Platform): string => {
  if (platform !== "win32") return "/bin/sh";
  const at = spawnSync(GIT, ["--exec-path"], { encoding: "utf8", windowsHide: true });
  // …/Git/mingw64/libexec/git-core
  const root = join((at.stdout ?? "").trim(), "..", "..", "..");
  const found = [join(root, "bin", "sh.exe"), join(root, "usr", "bin", "sh.exe")].find(existsSync);
  return found ?? "sh";
};

export type Outcome =
  | { kind: "passed" }
  /** Neither a code nor a signal: it couldn't be started. */
  | { kind: "failed"; code: number | null; signal: NodeJS.Signals | null; tail: string }
  | { kind: "timeout"; tail: string }
  | { kind: "stopped" };

/** False if nothing of it is left. */
const signalGroup = (pid: number | undefined, signal: "SIGTERM" | "SIGKILL"): boolean => {
  try {
    return pid !== undefined && process.kill(-pid, signal);
  } catch {
    return false;
  }
};

const TAIL = 16_000;
const KILL_MS = 5_000;

export interface Running {
  done: Promise<Outcome>;
  stop(): void;
}
/** Runs one command in the checkout, with nobody to answer it. Its output goes to `log`. */
export const runCheck = (
  command: string,
  o: {
    cwd: string;
    platform: NodeJS.Platform;
    env: Readonly<Record<string, string | undefined>>;
    ms: number;
    log: string;
  },
): Running => {
  let child: ChildProcess | null = null;
  let ended: "timeout" | "stopped" | null = null;
  const end = (why: "timeout" | "stopped"): void => {
    if (ended !== null) return;
    ended = why;
    const pid = child?.pid;
    if (pid === undefined) return;
    endTree(pid);
    setTimeout(() => endTree(pid, "SIGKILL"), KILL_MS).unref();
  };
  const done = new Promise<Outcome>((resolve) => {
    let tail = "";
    const log = createWriteStream(o.log, { flags: "a", mode: 0o600 });
    log.on("error", () => {}); // a full disk is no reason to fail the check
    log.write(`$ ${command}\n`);
    const env = Object.fromEntries(
      Object.entries(o.env).filter(([k]) => !k.startsWith("CREWLATCH_")),
    );
    const c = spawn(shell(o.platform), ["-c", command], {
      cwd: o.cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: o.platform !== "win32", // so that all it started can be ended
    });
    child = c;
    const timer = setTimeout(() => end("timeout"), o.ms);
    const hear = (d: Buffer): void => {
      log.write(d);
      tail = (tail + d.toString("utf8")).slice(-TAIL);
    };
    c.stdout?.on("data", hear);
    c.stderr?.on("data", hear);
    let settled = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Whatever it left in the background would keep this process from ending.
      c.stdout?.destroy();
      c.stderr?.destroy();
      if (o.platform !== "win32" && signalGroup(c.pid, "SIGTERM")) {
        setTimeout(() => signalGroup(c.pid, "SIGKILL"), 1_000).unref();
      }
      log.end();
      if (ended === "stopped") resolve({ kind: "stopped" });
      else if (ended === "timeout") resolve({ kind: "timeout", tail });
      else resolve(code === 0 ? { kind: "passed" } : { kind: "failed", code, signal, tail });
    };
    c.once("error", () => finish(null, null));
    c.once("close", finish);
    // Something it left running in the background may hold its output open for good.
    c.once("exit", (...how) => setTimeout(() => finish(...how), 1_000).unref());
  });
  return { done, stop: () => end("stopped") };
};
