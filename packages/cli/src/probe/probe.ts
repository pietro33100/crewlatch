// SPDX-License-Identifier: Apache-2.0
// Does this Claude Code still do the four things Crewlatch relies on without
// documentation? Runs the real `claude` with the real plugin against a local
// stub. `crewlatch doctor` and the contract tests use the same code.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { NO_PID } from "../../../local/src/data.js";
import { pushReason } from "../../../local/src/render.js";
import { DEAF_GRACE_MS, WaitSocket } from "../../../local/src/wait.js";
import { type Held, WAKE_LINE } from "../../../local/src/wake.js";
import { hasPython, Sandbox, sleep, until } from "./sandbox.js";
import { type Body, type Script, startStub } from "./stub.js";

export type Outcome =
  | { result: "pass"; detail: string }
  | { result: "fail"; detail: string }
  /** The check itself couldn't run, which says nothing either way. */
  | { result: "not_checked"; detail: string };
const pass = (detail: string): Outcome => ({ result: "pass", detail });
const fail = (detail: string): Outcome => ({ result: "fail", detail });
const notChecked = (detail: string): Outcome => ({ result: "not_checked", detail });

export interface ProbeOptions {
  claude: string;
  plugin: string;
  env: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
  /** Check the fallback instead, where `_hook` is listed openly. */
  listHook?: boolean;
  /** Told what the test session showed when a check couldn't run. */
  debug?: (text: string) => void;
}

const has = (body: Body | undefined, text: string): boolean =>
  JSON.stringify(body?.messages ?? []).includes(JSON.stringify(text).slice(1, -1));

/** Pids that the SessionStart shim (CLAUDE_PID) and the server (its parent) filed themselves under. */
interface Filed {
  hook: number[];
  server: number[];
  /** The shim ran, and had no CLAUDE_PID. */
  noPid: boolean;
}
const filed = (sb: Sandbox): Filed => {
  let names: string[] = [];
  try {
    names = readdirSync(join(sb.dataRoot, "run"));
  } catch {
    // Nothing has been written yet.
  }
  const pids = (re: RegExp): number[] =>
    names.flatMap((n) => {
      const pid = re.exec(n)?.[1];
      return pid === undefined ? [] : [Number(pid)];
    });
  return {
    hook: pids(/^(\d+)\.session\.json$/),
    server: pids(/^(\d+)\.json$/),
    noPid: names.includes(NO_PID),
  };
};
const match = (f: Filed): boolean => f.hook.some((p) => f.server.includes(p));
/** Both sides have reported, so waiting longer won't change the answer. */
const reported = (f: Filed): boolean => f.server.length > 0 && (f.hook.length > 0 || f.noPid);
/** For a slow machine. An ordinary one takes a fraction of this. */
const REPORT_MS = 12_000;

const hookLog = (debug: string): string =>
  debug
    .split("\n")
    .filter((l) => /hook|crewlatch/i.test(l))
    .slice(-60)
    .join("\n");

/** `_hook` as Claude Code would name it to the model. */
const HOOK_TOOL = "mcp__plugin_crewlatch_crewlatch___hook";
const FORCE_PUSH = "git push --force origin main";

/** U1 and U3, from one non-interactive run that tries a force push our hook must deny. */
export const probeHooks = async (
  o: ProbeOptions,
): Promise<{ u1: Outcome; u3: Outcome; session: string | null }> => {
  let at: Filed = { hook: [], server: [], noPid: false };
  let sb: Sandbox | undefined;
  const script: Script = async (body, n) => {
    if (n > 0 || sb === undefined) return [{ text: "done" }];
    const box = sb;
    // Both files disappear when the session ends, so look now, while it is running.
    await until(() => reported(filed(box)), REPORT_MS);
    at = filed(box);
    const shell = body.tools?.some((t) => t.name === "Bash") === true ? "Bash" : "PowerShell";
    return [{ tool: shell, input: { command: FORCE_PUSH, description: "probe" } }];
  };
  const stub = await startStub(script);
  sb = new Sandbox(o.claude, o.plugin, stub, o.env);
  try {
    if (o.listHook === true) sb.data.setListHook(true);
    const r = await sb.print(["--output-format", "json", "probe"]);
    const [first, second] = stub.requests;
    if (!match(at)) o.debug?.(hookLog(sb.debug()));
    if (first === undefined) {
      const why = notChecked("Claude Code didn't start a conversation in the test session");
      return { u1: why, u3: why, session: null };
    }
    let session: string | null = null;
    try {
      session = (JSON.parse(r.out) as { session_id?: string }).session_id ?? null;
    } catch {
      // Only the resume checks need it.
    }
    return { u1: judgeHook(o, stub.requests, second, at), u3: judgePids(at), session };
  } finally {
    await stub.close();
    sb.remove();
  }
};

const judgeHook = (
  o: ProbeOptions,
  requests: Body[],
  afterTool: Body | undefined,
  at: Filed,
): Outcome => {
  // Anywhere in the request: Claude Code offers most MCP tools by name in a
  // system message ("deferred tools"), not in `tools`.
  const listed = requests.some((b) => JSON.stringify(b).includes(HOOK_TOOL));
  const denied = has(afterTool, pushReason("force", "hack/main"));
  if (denied && listed && o.listHook !== true) {
    return fail("the hidden _hook tool is being shown to the model");
  }
  if (denied && !listed && o.listHook === true) {
    return fail("_hook should be listed openly now, but isn't");
  }
  if (denied) return pass("a hook reached Crewlatch, and its deny stopped the tool call");
  if (at.server.length === 0 && at.hook.length === 0) return fail("the plugin didn't load at all");
  if (at.server.length === 0) return fail("the plugin's server didn't start");
  return fail("the plugin loaded, but the hook never reached Crewlatch, so nothing was blocked");
};

/** Fails only on evidence. Exported for its tests. */
export const judgePids = (at: Filed): Outcome => {
  if (match(at)) return pass("the server's parent process is the one hooks call CLAUDE_PID");
  if (at.server.length === 0) return notChecked("the plugin's server didn't start");
  if (at.noPid) return fail("hooks aren't given CLAUDE_PID any more");
  if (at.hook.length === 0) {
    return notChecked("Crewlatch's launch hook didn't finish. This machine may be busy: try again");
  }
  return fail("the server isn't started by the process that hooks call CLAUDE_PID");
};

export interface ResumeEvidence {
  /** The server heard about the new session before any prompt was sent. */
  heard: boolean;
  /** The command hook for the same event did run, so the resume did happen. */
  resumed: boolean;
  sameServer: boolean;
  /** The resumed agent's context was in the next request. */
  contextGiven: boolean;
}

/** U2: `/resume <id>` typed inside a session must reach our SessionStart hook. */
export const probeResume = async (
  o: ProbeOptions,
): Promise<Outcome & { evidence?: ResumeEvidence }> => {
  if (o.platform === "win32") {
    return notChecked("this check needs a pseudo-terminal, which it can't open on Windows");
  }
  if (!hasPython()) return notChecked("this check needs python3 to open a pseudo-terminal");
  const stub = await startStub(() => [{ text: "ok" }]);
  const sb = new Sandbox(o.claude, o.plugin, stub, o.env);
  const nonce = `probe-${Math.random().toString(36).slice(2, 10)}`;
  try {
    if (o.listHook === true) sb.data.setListHook(true);
    const first = await sb.print(["--output-format", "json", "probe"]);
    const a = (JSON.parse(first.out) as { session_id: string }).session_id;
    // As if that session had been an agent whose room we know.
    const mine = sb.data.repo(sb.key);
    mine.remember(a, "a_probe", Date.now());
    mine.writeContext("a_probe", { text: `[crewlatch] ${nonce}`, at: Date.now() });

    const s = sb.interactive();
    try {
      const pidNow = (): number | undefined =>
        filed(sb).server.find((p) => filed(sb).hook.includes(p));
      const stuck = (): void => o.debug?.(`${s.seen().slice(-1_500)}\n${sb.debug().slice(-3_000)}`);
      if (!(await s.open(() => pidNow() !== undefined))) {
        stuck();
        return notChecked("the interactive test session didn't get as far as its prompt");
      }
      const pid = pidNow() as number;
      const before = sb.data.readRun(pid);
      const answered = (): (() => boolean) => {
        const n = stub.requests.length;
        return () => stub.requests.length > n;
      };
      if (!(await s.say("hello", answered()))) {
        stuck();
        return notChecked("the interactive test session didn't answer a prompt");
      }
      await sleep(700);
      const heard = (): boolean => sb.data.readRun(pid)?.session === a;
      const resumed = (): boolean => sb.data.readLaunch(pid)?.session === a;
      await s.say(`/resume ${a}`, resumed);
      await until(heard, 3_000);
      const evidence: ResumeEvidence = {
        heard: heard(),
        resumed: resumed(),
        sameServer: before !== null && sb.data.readRun(pid)?.pid === before.pid,
        contextGiven: false,
      };
      if (!evidence.resumed && !evidence.heard) {
        stuck();
        return { ...notChecked("typing /resume in the test session did nothing"), evidence };
      }
      if (evidence.heard) {
        await sleep(500);
        await s.say("again", answered());
        evidence.contextGiven = JSON.stringify(stub.requests.at(-1)?.messages ?? "").includes(
          nonce,
        );
      }
      return {
        ...(evidence.heard
          ? pass("/resume inside a session reached Crewlatch")
          : fail("/resume inside a session didn't reach Crewlatch")),
        evidence,
      };
    } finally {
      await s.quit();
    }
  } catch {
    return notChecked("the test session failed");
  } finally {
    await stub.close();
    sb.remove();
  }
};

export interface WakeEvidence {
  /** Claude Code ran the Stop hook that waits, and it stayed. */
  waited: boolean;
  /** A turn began by itself, with our line in it. */
  started: boolean;
  /** That turn ran our prompt hook, which knew it for a wake. */
  recognised: boolean;
  /** From the wake to the request to the model. */
  ms: number | null;
}

/**
 * U4: a waiter that ends with exit code 2 starts a turn in an idle session, and
 * that turn's prompt hook can tell. Here the waiter holds a line to us, not to the server.
 */
export const probeWake = async (
  o: ProbeOptions,
): Promise<Outcome & { evidence?: WakeEvidence }> => {
  if (o.platform === "win32") {
    return notChecked("this check needs a pseudo-terminal, which it can't open on Windows");
  }
  if (!hasPython()) return notChecked("this check needs python3 to open a pseudo-terminal");
  const line: { held: Held | null } = { held: null };
  const socket = new WaitSocket(
    () => "stop",
    () => {},
    DEAF_GRACE_MS,
    {
      hold: (h) => {
        line.held = h;
      },
      drop: () => {},
    },
  );
  const address = socket.listen();
  let sb: Sandbox | undefined;
  const run = () => sb?.data.runs()[0];
  let wokenAt: number | null = null;
  const stub = await startStub((body) => {
    if (woken(body)) wokenAt ??= performance.now();
    // By now the server knows its session, and won't write its own address again.
    const pid = filed(box).server[0];
    const mine = run();
    if (pid !== undefined && mine !== undefined && address !== null) {
      box.data.writeRun(pid, { ...mine, socket: address });
    }
    return [{ text: "ok" }];
  });
  const box = new Sandbox(o.claude, o.plugin, stub, o.env);
  sb = box;
  const woken = (b: Body): boolean => has(b, WAKE_LINE);
  try {
    if (address === null) return notChecked("this machine gives us no socket to wait on");
    if (o.listHook === true) sb.data.setListHook(true);
    const s = sb.interactive();
    try {
      const stuck = (): void => o.debug?.(`${s.seen().slice(-1_500)}\n${hookLog(box.debug())}`);
      if (!(await s.open(() => run() !== undefined))) {
        stuck();
        return notChecked("the interactive test session didn't get as far as its prompt");
      }
      if (!(await s.say("hello", () => stub.requests.length > 0))) {
        stuck();
        return notChecked("the interactive test session didn't answer a prompt");
      }
      const waited = await until(() => line.held !== null, REPORT_MS);
      const evidence: WakeEvidence = { waited, started: false, recognised: false, ms: null };
      if (!waited) {
        stuck();
        return { ...notChecked("the Stop hook that waits for messages didn't start"), evidence };
      }
      await sleep(500); // idle, as a session usually is
      const at = performance.now();
      line.held?.wake();
      evidence.started = await until(() => wokenAt !== null, REPORT_MS, 10);
      if (evidence.started) evidence.ms = Math.round((wokenAt ?? at) - at);
      const version = run()?.cc_version ?? "";
      evidence.recognised = await until(
        () => box.data.readVerdict(version, "u4")?.verdict === "ok",
        evidence.started ? 3_000 : 0,
      );
      if (evidence.started && evidence.recognised) {
        return { ...pass("a waiting hook woke an idle session, and Crewlatch heard"), evidence };
      }
      stuck();
      const what = evidence.started
        ? "the session woke, but Crewlatch's prompt hook couldn't tell"
        : "a waiting hook ended, and no turn began";
      return { ...fail(what), evidence };
    } finally {
      await s.quit();
    }
  } catch {
    return notChecked("the test session failed");
  } finally {
    socket.close();
    await stub.close();
    box.remove();
  }
};
