// SPDX-License-Identifier: Apache-2.0
// The two command hooks, as plain functions. `sessionStart` covers launches,
// where mcp_tool hooks don't run (A2): it prints the context the local process
// saved, and leaves a note of which session this is. `checkFront` runs at each
// Stop: it speaks up, once, if edits aren't being lease-checked (A11, U1, U3),
// and otherwise may stay on the line to wake Claude for an urgent message (A4).
import { type DataDir, isSessionId, type RunFile } from "./data.js";
import { BUDGET, FORKED } from "./render.js";
import { type LoadedRepo, loadRepo, repoKey } from "./repo.js";
import { askFront } from "./wait.js";
import { WAKE_LINE } from "./wake.js";

export const MIN_NODE = "24.15.0";

export const nodeIsOldEnough = (version: string, min = MIN_NODE): boolean => {
  const parse = (v: string): number[] => v.replace(/^v/, "").split(".").map(Number);
  const [a, b] = [parse(version), parse(min)];
  for (let i = 0; i < 3; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
};

export const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // alive, but not ours
  }
};

export interface HookEnv {
  data: DataDir;
  /** CLAUDE_PID, which Claude Code gives to command hooks. */
  claudePid: number | null;
  now: number;
  node: string;
  alive?: (pid: number) => boolean;
}

interface HookStdin {
  session: string;
  source: string;
  cwd: string;
}

export const parseStdin = (raw: string): HookStdin | null => {
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    const str = (k: string): string => (typeof v[k] === "string" ? (v[k] as string) : "");
    return { session: str("session_id"), source: str("source"), cwd: str("cwd") };
  } catch {
    return null;
  }
};

/** What to say when the repo uses Crewlatch but it can't run here. */
export const setupLine = (r: LoadedRepo): string | null => {
  const fields = (f: string[]): string => (f.length === 0 ? "" : ` (check: ${f.join(", ")})`);
  switch (r.kind) {
    case "unconfigured":
    case "ready":
      return null;
    case "not_joined":
      return "[crewlatch] This repo is shared through a Crewlatch room, but this machine hasn't joined it, so edits aren't lease-checked. Tell your user they can join with: /crewlatch:join <invite>";
    case "invalid_config":
      return `[crewlatch] .crewlatch.json isn't valid${fields(r.fields)}, so Crewlatch is off in this repo. Tell your user.`;
    case "invalid_credentials":
      return "[crewlatch] This machine's Crewlatch credentials are damaged, so edits aren't lease-checked. Tell your user to join the room again.";
    case "mismatch":
      return "[crewlatch] .crewlatch.json names a different relay or room than the one this machine joined, so Crewlatch won't connect. Tell your user: if the change is expected, they need to join again.";
  }
};

/** A saved context older than this is left to the first prompt, which has the live one. */
const FRESH_MS = 10 * 60_000;
/** The shim and the local process start together; a note this much older is another process's. */
const SAME_LAUNCH_MS = 60_000;

/** The text to give Claude at SessionStart, or null to stay silent. */
export const sessionStart = (raw: string, env: HookEnv): string | null => {
  const i = parseStdin(raw);
  if (i === null || i.cwd === "") return null;
  const repo = loadRepo(i.cwd);
  if (repo.kind === "unconfigured") return null;
  if (!nodeIsOldEnough(env.node)) {
    return `[crewlatch] Crewlatch needs Node ${MIN_NODE} or newer, and this machine runs ${env.node.slice(0, 20)}. Edits aren't lease-checked. Tell your user.`;
  }
  if (repo.kind !== "ready") return setupLine(repo);
  if (!isSessionId(i.session)) return null;

  const { data, claudePid: pid, now } = env;
  const alive = env.alive ?? processAlive;
  const run = pid === null ? null : data.readRun(pid);
  const before = pid === null ? null : data.readLaunch(pid);
  const running = run !== null && alive(run.pid);
  const inSession =
    (i.source === "resume" || i.source === "fork") && // /resume or /branch, unless at launch
    running &&
    before !== null &&
    before.at >= run.started - SAME_LAUNCH_MS;
  if (inSession && pid !== null) {
    // The mcp_tool hook speaks here (F8). Our note lets the process notice if it didn't (U2).
    data.writeLaunch(pid, { session: i.session, source: i.source, at: now, shown: false });
    return null;
  }

  data.sweepRuns(alive, now);
  if (pid !== null) data.clearWarning(String(pid));
  else data.noteNoPid();
  data.clearWarning(i.session);
  const mine = data.repo(repoKey(repo.repo.commonDir));
  const agent = mine.agentOf(i.session);
  const saved = mine.readContext(agent);
  const fresh = saved !== null && now - saved.at <= FRESH_MS && now >= saved.at;
  const fork = i.source === "fork" && agent === null ? FORKED : null;
  const text = [fork, fresh ? saved.text : null].filter((t) => t !== null).join("\n");
  if (pid !== null) {
    data.writeLaunch(pid, { session: i.session, source: i.source, at: now, shown: fresh });
  }
  return text === "" ? null : text.slice(0, BUDGET.context);
};

export const LINES = {
  dead: "[crewlatch] the Crewlatch server is not running, so edits aren't lease-checked. Ask your user to reconnect plugin:crewlatch:crewlatch in /mcp.",
  missing:
    "[crewlatch] the Crewlatch server can't be found, so edits may not be lease-checked. Ask your user to look at plugin:crewlatch:crewlatch in /mcp, then to run: crewlatch doctor",
  lost: "[crewlatch] Claude Code no longer calls the Crewlatch server, so edits aren't lease-checked. Ask your user to reconnect plugin:crewlatch:crewlatch in /mcp.",
  deaf: "[crewlatch] hooks aren't reaching the Crewlatch server, so edits aren't lease-checked. Ask your user to reconnect plugin:crewlatch:crewlatch in /mcp, and if that doesn't help, to run: crewlatch doctor",
} as const;

/** The server may still be starting when the first turn ends. */
const START_WAIT_MS = 3_000;

/**
 * The line to wake Claude with, or null when all is well (or it has been said).
 * With `stay`, all being well is not the end: it waits until the server has an
 * urgent message for this session, or a new turn begins.
 */
export const checkFront = async (
  raw: string,
  env: HookEnv,
  waitMs = START_WAIT_MS,
  stay = false,
): Promise<string | null> => {
  const i = parseStdin(raw);
  if (i === null || i.cwd === "" || loadRepo(i.cwd).kind !== "ready") return null;
  const { data, claudePid: pid } = env;
  const until = Date.now() + waitMs;
  let line: string = LINES.missing;
  for (;;) {
    const byPid = pid === null ? null : data.readRun(pid);
    const run = byPid ?? data.findRun(i.session, env.alive ?? processAlive);
    if (run !== null) {
      if (byPid === null || byPid.session === i.session) {
        // Finding the server only by its session means its parent pid isn't CLAUDE_PID (U3).
        const verdict = byPid === null ? "broken" : "ok";
        data.noteVerdict(run.cc_version, "u3", { verdict, by: "session" }, env.now);
      }
      const a = await askFront(run.socket, { stay });
      if (a === "ok" || a === "bye") return null;
      if (a === "wake") return WAKE_LINE;
      if (a === "cut") {
        if (!(await crashed(run, env, i.session, waitMs))) return null;
        line = LINES.dead;
        break;
      }
      line = a === "gone" ? LINES.dead : LINES[a];
      if (a !== "gone") break;
    }
    // Claude Code closed the server itself: the session is over, or the user
    // turned the server off. Waiting would hold up the end of every `claude -p`.
    else if (pid !== null && data.readLaunch(pid)?.closed === true) return null;
    if (Date.now() >= until) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  return data.claimWarning(pid === null ? i.session : String(pid)) ? line : null;
};

/**
 * The server hung up on a waiter. In an ordinary goodbye it takes its file away
 * (and `claude -p` holds its exit for us, so that must be quick); after a restart
 * the file names another process. A crash changes nothing.
 */
const crashed = async (
  run: RunFile,
  env: HookEnv,
  session: string,
  waitMs: number,
): Promise<boolean> => {
  const { data, claudePid: pid } = env;
  const until = Date.now() + waitMs;
  for (;;) {
    const now =
      pid !== null
        ? (data.readRun(pid) ?? data.runs().find((r) => r.pid === run.pid))
        : data.runs().find((r) => r.session === session || r.pid === run.pid);
    if (now === undefined || now === null || now.pid !== run.pid) return false;
    if (Date.now() >= until) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
};
