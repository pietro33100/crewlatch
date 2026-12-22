// SPDX-License-Identifier: Apache-2.0
// Files under CLAUDE_PLUGIN_DATA, shared by the local process, the SessionStart
// shim, the waiter and doctor. Each fact has its own file, replaced in one
// step, so processes can't overwrite each other's entries. A missing or
// damaged file reads as "nothing known". Nothing here leaves the machine.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { IdSchema, type RoomState } from "@crewlatch/core";
import { z } from "zod";
import { writePrivate } from "./repo.js";

/** Where state lives. Claude Code has always named the directory so far (F17). */
export const dataRoot = (env: Readonly<Record<string, string | undefined>>): string =>
  env.CLAUDE_PLUGIN_DATA || join(homedir(), ".crewlatch", "data");

const SessionIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const isSessionId = (s: string): boolean => SessionIdSchema.safeParse(s).success;

/** Written by the local process: how the waiter reaches it. */
const RunSchema = z.object({
  pid: z.number().int().positive(),
  socket: z.string().min(1).max(200),
  /** The Claude Code version, as it introduced itself. */
  cc_version: z.string().max(64).nullable(),
  /** The session it serves, once known: a second way to find it if pids don't match (U3). */
  session: SessionIdSchema.nullable(),
  started: z.number(),
});
export type RunFile = z.output<typeof RunSchema>;

/** Written by the SessionStart shim: which session this Claude Code process is on. */
const LaunchSchema = z.object({
  session: SessionIdSchema,
  source: z.string().max(32),
  at: z.number(),
  /** Whether the shim gave Claude the room context. */
  shown: z.boolean(),
  /** Set by the local process when Claude Code closed it in the ordinary way. */
  closed: z.boolean().optional(),
});
export type LaunchFile = z.output<typeof LaunchSchema>;

const SessionSchema = z.object({ agent: IdSchema, seen: z.number() });
const ContextSchema = z.object({ text: z.string().max(2_000), at: z.number() });
export type SavedContext = z.output<typeof ContextSchema>;
const Seqs = z.array(z.number().int().nonnegative()).max(2_000);
/** Which messages an agent has heard and read (mailbox.ts). Numbers only, no text. */
const MailSchema = z.object({
  floor: z.number().int().nonnegative(),
  waiting: Seqs,
  unread: Seqs,
});
export type MailMarks = z.output<typeof MailSchema>;
const StateSchema = z.object({
  state: z.record(z.string(), z.unknown()),
  /** The relay's clock minus ours, when it was saved. */
  offset: z.number(),
});
export type SavedState = z.output<typeof StateSchema>;

/** The Claude Code behaviours Crewlatch relies on without documentation. */
export const BEHAVIOURS = ["u1", "u2", "u3", "u4"] as const;
export type Behaviour = (typeof BEHAVIOURS)[number];
const VerdictSchema = z.object({
  verdict: z.enum(["ok", "broken"]),
  by: z.enum(["session", "probe"]),
  at: z.number(),
});
export type Verdict = z.output<typeof VerdictSchema>;

const VERSION = /^[0-9A-Za-z.+-]{1,64}$/;
const SESSION_DAYS = 30;

/** Left in `run/` by a launch hook that wasn't given CLAUDE_PID (U3). */
export const NO_PID = "no-pid.json";

export class DataDir {
  constructor(
    readonly root: string,
    private readonly log: (line: string) => void = () => {},
  ) {}

  read<S extends z.ZodType>(path: string, schema: S): z.output<S> | null {
    try {
      const r = schema.safeParse(JSON.parse(readFileSync(path, "utf8")));
      return r.success ? r.data : null;
    } catch {
      return null;
    }
  }

  write(path: string, value: unknown): boolean {
    try {
      writePrivate(path, JSON.stringify(value));
      return true;
    } catch (e) {
      this.log(`can't write to the data directory: ${(e as NodeJS.ErrnoException).code ?? "?"}`);
      return false;
    }
  }

  remove(path: string): void {
    try {
      rmSync(path, { force: true });
    } catch {
      // Someone else's problem; a leftover file is harmless.
    }
  }

  // ------------------------------------------------- one Claude Code process

  private runPath(key: number | string, kind: "json" | "session.json" | "warned"): string {
    return join(this.root, "run", `${key}.${kind}`);
  }
  readRun = (pid: number): RunFile | null => this.read(this.runPath(pid, "json"), RunSchema);
  writeRun = (pid: number, r: RunFile): boolean => this.write(this.runPath(pid, "json"), r);
  /**
   * An ordinary goodbye: the file goes, unless another process has taken the
   * pid over, and the launch note says so. A crash leaves the file behind,
   * which is how the waiter tells the two apart. Without `goodbye`, the process
   * lives on but can't be asked anything, and the waiter should say so.
   */
  removeRun(pid: number, own: number, goodbye = true): void {
    if (this.readRun(pid)?.pid !== own) return;
    this.remove(this.runPath(pid, "json"));
    if (!goodbye) return;
    const l = this.readLaunch(pid);
    if (l !== null) this.writeLaunch(pid, { ...l, closed: true });
  }
  /** Every local process on file, running or not. */
  runs(): RunFile[] {
    return this.runNames()
      .filter((n) => /^\d+\.json$/.test(n))
      .flatMap((n) => this.read(join(this.root, "run", n), RunSchema) ?? []);
  }
  /** The running local process that serves a session, whatever pid it filed itself under. */
  findRun(session: string, alive: (pid: number) => boolean): RunFile | null {
    if (session === "") return null;
    return this.runs().find((r) => r.session === session && alive(r.pid)) ?? null;
  }
  readLaunch = (pid: number): LaunchFile | null =>
    this.read(this.runPath(pid, "session.json"), LaunchSchema);
  writeLaunch = (pid: number, l: LaunchFile): boolean =>
    this.write(this.runPath(pid, "session.json"), l);

  /**
   * The launch hook ran, but Claude Code gave it no pid to file its note under.
   * Without this, that would look the same as a hook that was merely too slow.
   */
  noteNoPid(): void {
    this.write(join(this.root, "run", NO_PID), {});
  }

  /** True for the first caller only: the user is warned once per process. */
  claimWarning(key: string): boolean {
    if (!isSessionId(key)) return false;
    const path = this.runPath(key, "warned");
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, "", { flag: "wx", mode: 0o600 });
      return true;
    } catch {
      // Already said; or it can't be noted, and repeating it at every Stop
      // would keep waking Claude.
      return false;
    }
  }
  clearWarning(key: string): void {
    if (isSessionId(key)) this.remove(this.runPath(key, "warned"));
  }

  private runNames(): string[] {
    try {
      return readdirSync(join(this.root, "run"));
    } catch {
      return [];
    }
  }

  /** Forgets Claude Code processes that are gone, and old notes filed by session. */
  sweepRuns(alive: (pid: number) => boolean, now: number): void {
    for (const n of this.runNames()) {
      const path = join(this.root, "run", n);
      const pid = /^(\d+)\./.exec(n)?.[1];
      try {
        const old = pid === undefined && now - statSync(path).mtimeMs > 7 * 86_400_000;
        if (old || (pid !== undefined && !alive(Number(pid)))) this.remove(path);
      } catch {
        // Gone already.
      }
    }
  }

  // ------------------------------------------- what each version of it does

  private verdictPath(version: string, b: Behaviour): string | null {
    return VERSION.test(version) && !version.startsWith(".")
      ? join(this.root, "compat", version, `${b}.json`)
      : null;
  }
  readVerdict(version: string, b: Behaviour): Verdict | null {
    const p = this.verdictPath(version, b);
    return p === null ? null : this.read(p, VerdictSchema);
  }
  /** Records what was seen. A session that looks fine never clears a failure; a probe does. */
  noteVerdict(version: string | null, b: Behaviour, v: Omit<Verdict, "at">, at: number): void {
    const p = version === null ? null : this.verdictPath(version, b);
    if (p === null) return;
    const old = this.read(p, VerdictSchema);
    if (old !== null && v.by === "session") {
      if (old.verdict === v.verdict || (old.verdict === "broken" && v.verdict === "ok")) return;
    }
    this.write(p, { ...v, at });
  }

  /** The U1 fallback: list `_hook` openly (`crewlatch doctor --list-hook`). */
  get listHook(): boolean {
    return existsSync(join(this.root, "list-hook"));
  }
  setListHook(on: boolean): void {
    if (on) this.write(join(this.root, "list-hook"), true);
    else this.remove(join(this.root, "list-hook"));
  }

  repo(key: string): RepoData {
    return new RepoData(this, join(this.root, "repos", key));
  }
}

/** One repo's part of the data directory. */
export class RepoData {
  constructor(
    private readonly data: DataDir,
    readonly dir: string,
  ) {}

  private sessionPath = (id: string): string => join(this.dir, "sessions", `${id}.json`);

  /** The agent a session belongs to, if we've seen it before (ADR 0006). */
  agentOf(session: string): string | null {
    if (!isSessionId(session)) return null;
    return this.data.read(this.sessionPath(session), SessionSchema)?.agent ?? null;
  }
  remember(session: string, agent: string, now: number): void {
    if (isSessionId(session)) this.data.write(this.sessionPath(session), { agent, seen: now });
  }
  /** Drops sessions not used for a month. */
  prune(now: number): void {
    let names: string[];
    try {
      names = readdirSync(join(this.dir, "sessions"));
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(this.dir, "sessions", n);
      const s = this.data.read(p, SessionSchema);
      if (s === null || now - s.seen > SESSION_DAYS * 86_400_000) this.data.remove(p);
    }
  }

  private contextPath = (agent: string | null): string =>
    agent === null ? join(this.dir, "room.json") : join(this.dir, "context", `${agent}.json`);
  /** The SessionStart text for an agent, or for a session we don't know (null). */
  readContext(agent: string | null): SavedContext | null {
    if (agent !== null && !IdSchema.safeParse(agent).success) return null;
    return this.data.read(this.contextPath(agent), ContextSchema);
  }
  writeContext(agent: string | null, c: SavedContext): void {
    this.data.write(this.contextPath(agent), c);
  }

  private mailPath = (agent: string): string => join(this.dir, "mail", `${agent}.json`);
  readMail(agent: string): MailMarks | null {
    return IdSchema.safeParse(agent).success
      ? this.data.read(this.mailPath(agent), MailSchema)
      : null;
  }
  writeMail(agent: string, m: MailMarks): void {
    if (IdSchema.safeParse(agent).success) this.data.write(this.mailPath(agent), m);
  }

  /** The last known leases, so a new process can answer hooks before it has connected. */
  readState(): SavedState | null {
    return this.data.read(join(this.dir, "state.json"), StateSchema);
  }
  writeState(s: RoomState, offset: number): void {
    // Only what the edit check reads; the rest is large and comes with the welcome.
    const state: RoomState = { ...s, tasks: {}, messages: [], contracts: {} };
    this.data.write(join(this.dir, "state.json"), { state, offset });
  }
}
