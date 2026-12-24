// SPDX-License-Identifier: Apache-2.0
// One Claude Code process's place in the room: which agent it is (ADR 0006),
// its link to the relay, the cache, and keeping its leases alive. Hooks and
// tools are thin layers over this. Methods here don't throw: a failure means
// the edit gate knows less, never that a hook breaks.
import { homedir } from "node:os";
import {
  MINUTE_MS,
  normalizePath,
  type RoomEvent,
  type RoomState,
  rankTasks,
} from "@crewlatch/core";
import { RoomCache } from "./cache.js";
import type {
  AgentHello,
  ClientHandlers,
  ClientStatus,
  CmdOptions,
  Reply,
  StopReason,
  Welcome,
} from "./client/client.js";
import { type DataDir, isSessionId, type RepoData } from "./data.js";
import { currentBranch, isBranchName } from "./git.js";
import { Mailbox } from "./mailbox.js";
import { branchFiles } from "./overlap.js";
import { BUDGET, contextText, rebaseLine, safeName, tasksOf } from "./render.js";
import { findRepo, type LoadedRepo, loadRepo, repoKey } from "./repo.js";
import { HookLog } from "./wait.js";
import { writeWho } from "./who.js";

/** What a link needs to know. Plain data, so it can be handed to a worker thread. */
export interface LinkConfig {
  relayUrl: string;
  room: string;
  token: string;
  agent: AgentHello;
  agentId?: string | undefined;
  /** For the scrubber: never sent. */
  home: string;
  root: string;
}

/** The connection to the relay, wherever it runs. */
export interface RelayLink {
  cmd(type: string, payload: unknown, opts?: CmdOptions): Promise<Reply>;
  resync(): void;
  stop(): void;
}
export type OpenLink = (config: LinkConfig, handlers: ClientHandlers) => RelayLink;

export interface AgentOptions {
  cwd: string;
  data: DataDir;
  claudePid: number;
  openLink: OpenLink;
  /** How to call `crewlatch` in this session's shell. */
  cli?: string;
  /** Called when the repo becomes joined while running, so the tools can appear. */
  onReady?: () => void;
  /** Called when the session this process serves changes. */
  onSession?: () => void;
  now?: () => number;
  log?: (line: string) => void;
}

/** How a session id reached us. `hook` means no SessionStart announced it. */
export type Arrival = "launch" | "clear" | "compact" | "resume" | "fork" | "hook";

const SAVE_DELAY_MS = 1_000;
const LAUNCH_POLL_MS = 200;
const LAUNCH_POLLS = 50;
/** How long a successful request for a lease stands in for the event that should follow it. */
const ACQUIRED_MS = 2_000;

const STOPPED: Readonly<Record<StopReason, string | null>> = {
  unauthorized:
    "The relay no longer accepts this machine's Crewlatch token, so edits aren't lease-checked. Ask your user to join the room again.",
  revoked:
    "This user was removed from the Crewlatch room, so edits aren't lease-checked. Tell your user.",
  replaced:
    "This session is open in another Claude Code process, which now speaks for this agent. Edits here aren't fully lease-checked. Tell your user.",
  protocol:
    "The relay and this Crewlatch plugin speak different versions, so edits aren't lease-checked. Ask your user to update.",
  closed: null,
};

export class LocalAgent {
  repo: LoadedRepo;
  readonly cache: RoomCache;
  session: string | null = null;
  /** Null until the relay has named us, unless the session was already known. */
  agentId: string | null = null;
  status: ClientStatus = { kind: "connecting" };
  /** Which hooks have reached us, for the waiter (U1, A11). */
  readonly heard = new HookLog();
  /** Edits let through because the relay couldn't be asked in time. */
  unchecked = 0;
  /** The Claude Code version, once it has introduced itself. */
  ccVersion: string | null = null;
  /** The session whose context Claude already has. */
  shownFor: string | null = null;
  readonly mail: Mailbox;
  /** The turn Claude is in: whether a person started it, and what it has sent since. */
  turn = { prompted: false, sent: 0 };
  /** Whether urgent messages can't wake this session until its user writes. For room_status. */
  wakesSpent: () => boolean = () => false;
  /** Counts something for `doctor --stats`. */
  record: (event: string, more?: Readonly<Record<string, string>>) => void = () => {};
  /** Called when the room has changed, so something may be waiting for Claude. */
  onNews: () => void = () => {};
  /** Called whenever the relay is reachable again, with the room's state known. */
  onOnline: () => void = () => {};
  /** Called when this process starts to speak for an agent. */
  onSwitch: () => void = () => {};

  private link: RelayLink | null = null;
  private gen = 0;
  private repoData: RepoData | null = null;
  private activity: "busy" | "idle" | null = null;
  private sentStatus = "";
  /** When each of my leases last covered an edit, on our clock. */
  private readonly used = new Map<string, number>();
  private recent: string[] = [];
  private notices: string[] = [];
  /** The last of my tasks to be merged since the last Stop. */
  private merged: string | null = null;
  private readonly acquiring = new Map<string, Promise<Reply>>();
  private readonly lapsed = new Set<string>();
  /** How many requests for a lease in a row the relay hasn't answered in time. */
  slow = 0;
  private liveWaiters: Array<{ patient: boolean; done: () => void }> = [];
  /** Whether this link's first attempt to connect has ended, well or badly. */
  private tried = false;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private renewTimer: ReturnType<typeof setTimeout> | undefined;
  private launchTimer: ReturnType<typeof setTimeout> | undefined;
  private renewing = false;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(private readonly o: AgentOptions) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    this.cache = new RoomCache(this.now);
    this.mail = new Mailbox(
      this.cache,
      () => this.agentId,
      () => (this.replaced ? null : this.repoData),
    );
    this.repo = loadRepo(o.cwd);
    this.openData();
  }

  get ready(): boolean {
    return this.repo.kind === "ready";
  }
  get data(): DataDir {
    return this.o.data;
  }
  get claudePid(): number {
    return this.o.claudePid;
  }
  get cwd(): string {
    return this.o.cwd;
  }
  get cli(): string {
    return this.o.cli ?? "crewlatch";
  }
  /** Between turns, as far as our hooks know. */
  get idle(): boolean {
    return this.activity === "idle";
  }
  get online(): boolean {
    return this.status.kind === "online";
  }
  /** Why the connection is off for good, if it is. */
  get stopped(): string | null {
    if (this.status.kind !== "stopped") return null;
    return STOPPED[this.status.reason] ?? "The connection to the relay is closed.";
  }
  /** Another process speaks for this agent now, and keeps what is on file about it. */
  private get replaced(): boolean {
    return this.status.kind === "stopped" && this.status.reason === "replaced";
  }
  get recentPaths(): readonly string[] {
    return this.recent;
  }
  get integrationBranch(): string {
    const fromRoom = this.cache.state?.settings.integration_branch;
    if (fromRoom !== undefined) return fromRoom;
    return this.repo.kind === "ready" ? this.repo.config.integration_branch : "hack/main";
  }

  private openData(): void {
    if (this.repo.kind !== "ready") return;
    this.repoData = this.o.data.repo(repoKey(this.repo.repo.commonDir));
    this.repoData.prune(this.now());
    this.cache.restore(this.repoData.readState(), this.repo.config.room);
  }

  /** Looks again for a config and credentials, in case the user joined meanwhile. */
  reload(): boolean {
    if (this.ready) return true;
    this.repo = loadRepo(this.o.cwd);
    if (!this.ready) return false;
    this.openData();
    this.o.onReady?.();
    if (this.session !== null) this.connect(this.repoData?.agentOf(this.session) ?? null);
    return true;
  }

  /**
   * Starts looking for the session id the SessionStart shim leaves, so the
   * agent is online before the first prompt. Any hook brings the id too.
   */
  begin(): void {
    let polls = 0;
    const look = (): void => {
      if (this.session !== null) return;
      const l = this.o.data.readLaunch(this.o.claudePid);
      // `closed`: left by a process that ended, and whose pid may be someone else's now.
      if (l !== null && l.closed !== true) this.adopt(l.session, "launch");
      else if (++polls < LAUNCH_POLLS) this.launchTimer = setTimeout(look, LAUNCH_POLL_MS);
    };
    look();
  }

  // --------------------------------------------------------------- identity

  /**
   * Makes `session` the current one (ADR 0006). Returns true when the session
   * changed inside this process without a SessionStart telling us (U2).
   */
  adopt(session: string, how: Arrival): boolean {
    if (!isSessionId(session) || session === this.session) return false;
    const first = this.session === null;
    this.session = session;
    this.merged = null; // that was in another conversation
    this.o.onSession?.();
    if (!this.ready || this.repoData === null) return false;
    const known = this.repoData.agentOf(session);
    if (this.link === null) {
      this.connect(known);
      return false;
    }
    if (known === null ? how === "fork" : known !== this.agentId) {
      this.leave();
      this.connect(known);
    } else if (this.agentId !== null) {
      // /clear, or resuming a session this machine never saw: same agent, new id.
      this.remember(session, this.agentId);
    } // else the welcome on its way will be remembered under the new id
    return !first && how === "hook";
  }

  private remember(session: string, agent: string): void {
    this.repoData?.remember(session, agent, this.now());
    if (this.repo.kind === "ready") {
      writeWho(this.repo.repo.commonDir, session, agent, this.now());
    }
  }

  /** Tools must work even if no hook ever told us the session. */
  ensureLink(): void {
    if (this.ready && this.link === null) this.connect(null);
  }

  private connect(agentId: string | null): void {
    if (this.repo.kind !== "ready") return;
    const { creds, repo } = this.repo;
    const gen = ++this.gen;
    this.agentId = agentId;
    this.status = { kind: "connecting" };
    this.tried = false;
    this.sentStatus = "";
    this.used.clear();
    this.lapsed.clear();
    this.acquiring.clear();
    this.notices = [];
    this.merged = null;
    this.slow = 0;
    this.onSwitch();
    const current = (f: () => void): void => {
      if (gen !== this.gen) return; // an agent we've since left
      try {
        f();
      } catch {
        this.log("the room state didn't fit; asking the relay for a fresh one");
        this.link?.resync();
      }
    };
    const branch = this.branch();
    this.link = this.o.openLink(
      {
        relayUrl: creds.relay_url,
        room: creds.room,
        token: creds.token,
        agent: {
          machine_label: creds.machine_label,
          ...(this.ccVersion !== null && /^[0-9A-Za-z.+-]{1,32}$/.test(this.ccVersion)
            ? { cc_version: this.ccVersion }
            : {}),
          ...(branch === null ? {} : { branch }),
        },
        agentId: agentId ?? undefined,
        home: homedir(),
        root: repo.root,
      },
      {
        onWelcome: (w) => current(() => this.onWelcome(w)),
        onEvents: (es) => current(() => this.onEvents(es)),
        onStatus: (s) => current(() => this.onStatus(s)),
      },
    );
  }

  /** Goes offline as the current agent, keeping its claims for the grace period. */
  private leave(): void {
    this.gen += 1; // whatever the old link still says is about someone else
    this.link?.stop();
    this.link = null;
  }

  // ------------------------------------------------------------- the relay

  private onStatus(s: ClientStatus): void {
    this.status = s;
    if (s.kind === "online") {
      // Connecting reset our status to "online" there; and leases may be due or gone.
      this.sentStatus = "";
      this.sendStatus();
      this.renewDue();
      this.reacquire();
      this.onOnline();
    }
    if (s.kind === "offline") this.wake(false);
    if (s.kind !== "stopped") return;
    const text = STOPPED[s.reason];
    if (text !== null) this.notify(`[crewlatch] ${text}`);
    this.wake(true);
  }

  /** Ends the waits for the room: all of them, or only those for the first attempt. */
  private wake(all: boolean): void {
    this.tried = true;
    const done = this.liveWaiters.filter((x) => all || !x.patient);
    this.liveWaiters = this.liveWaiters.filter((x) => !done.includes(x));
    for (const x of done) x.done();
  }

  private onWelcome(w: Welcome): void {
    const before = this.cache.live ? this.cache.state : null;
    this.cache.welcome(w);
    this.agentId = w.agent?.id ?? null;
    this.noteMerged(before);
    if (before !== null && w.mode === "events") this.warnOfOverlap((w.events ?? []) as RoomEvent[]);
    if (this.agentId !== null && this.session !== null) {
      this.remember(this.session, this.agentId);
    }
    this.mail.sort();
    this.scheduleRenewal();
    this.saveSoon();
    this.wake(true);
    this.onNews();
  }

  private onEvents(events: RoomEvent[]): void {
    const before = this.cache.state;
    this.cache.apply(events);
    if (events.some((e) => e.type === "task_merged")) this.noteMerged(before);
    this.warnOfOverlap(events);
    for (const e of events) {
      // The cache knows about it now, and about its end when that comes.
      if (e.type !== "lease_acquired" || e.payload.lease.holder !== this.agentId) continue;
      for (const p of e.payload.lease.patterns) this.acquiring.delete(p);
    }
    this.mail.sort();
    this.saveSoon();
    this.onNews();
  }

  /** Looks for tasks of mine that were merged since `before`, if we knew the room then. */
  private noteMerged(before: RoomState | null): void {
    const s = this.cache.state;
    if (before === null || s === null || this.agentId === null) return;
    for (const t of Object.values(s.tasks)) {
      if (t.claimant !== this.agentId || t.status !== "merged") continue;
      const was = Object.hasOwn(before.tasks, t.id) ? before.tasks[t.id]?.status : undefined;
      if (was !== "merged") this.merged = t.id;
    }
  }

  /**
   * Says so when someone else's merge changed files that a branch of mine
   * changes too. Files I lease are left out: the relay has written about those.
   */
  private warnOfOverlap(events: readonly RoomEvent[]): void {
    const [s, me] = [this.cache.state, this.agentId];
    if (s === null || me === null || this.repo.kind !== "ready") return;
    const { root } = this.repo.repo;
    const into = this.integrationBranch;
    const branches = tasksOf(s, me).flatMap((t) => (t.branch === null ? [] : [t.branch]));
    const merges = new Map<string, Set<string>>();
    for (const e of events) {
      if (e.type !== "task_merged" || branches.length === 0) continue;
      const { id, files } = e.payload;
      if (Object.hasOwn(s.tasks, id) && s.tasks[id]?.claimant === me) continue;
      const theirs = files.filter((f) => this.cache.check(me, f)?.kind !== "mine");
      if (theirs.length > 0) merges.set(id, new Set(theirs));
    }
    if (merges.size === 0) return;
    const gen = this.gen;
    for (const b of branches) {
      // Asked once, however many merges there were while we were away.
      void branchFiles(root, into, b).then((mine) => {
        if (gen !== this.gen) return;
        for (const [id, theirs] of merges) {
          const both = mine.filter((f) => theirs.has(f));
          if (both.length > 0) this.notify(rebaseLine(id, b, into, both));
        }
      });
    }
  }

  /**
   * What to go on with, asked at the end of a turn: if a task of mine was merged
   * since the last one, I hold no other, and the scheduler has one for me. Only
   * a merge brings another nudge, so a turn that ends without one is the end.
   */
  takeNext(): { merged: string; ready: string } | null {
    const s = this.cache.state;
    const { merged, agentId: me } = this;
    this.merged = null;
    if (merged === null || s === null || me === null || !this.online || s.paused) return null;
    if (tasksOf(s, me).length > 0) return null;
    const ready = rankTasks(s, me, this.recent, this.cache.now())[0];
    return ready === undefined ? null : { merged, ready };
  }

  /** Whether the relay has told us the room's state, and which agent we are in it. */
  private get placed(): boolean {
    return this.cache.live && this.agentId !== null;
  }
  /**
   * Waits up to `ms` for the first connection, so that work begun right after a
   * launch is checked too. Once an attempt has failed there's nothing to wait for.
   */
  firstLook(ms: number): Promise<boolean> {
    return this.tried ? Promise.resolve(this.placed) : this.whenLive(ms, false);
  }
  /** Waits up to `ms` for that, through failed attempts too if `patient`. */
  whenLive(ms: number, patient = true): Promise<boolean> {
    if (this.placed || this.stopped !== null) return Promise.resolve(this.placed);
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(this.placed), ms);
      const done = (): void => {
        clearTimeout(t);
        resolve(this.placed);
      };
      this.liveWaiters.push({ patient, done });
    });
  }

  cmd(type: string, payload: unknown, opts?: CmdOptions): Promise<Reply> {
    this.ensureLink();
    return (
      this.link?.cmd(type, payload, opts) ??
      Promise.resolve({ ok: false, code: "offline", message: "not connected to the relay" })
    );
  }

  private branch(): string | null {
    if (this.repo.kind !== "ready") return null;
    const b = currentBranch(this.repo.repo);
    return b !== null && isBranchName(b) ? b : null;
  }

  setActivity(a: "busy" | "idle"): void {
    this.activity = a;
    this.sendStatus();
  }

  private sendStatus(): void {
    if (this.activity === null || !this.online || this.link === null) return;
    const branch = this.branch();
    const key = `${this.activity} ${branch ?? ""}`;
    if (key === this.sentStatus) return;
    this.sentStatus = key;
    const payload = { status: this.activity, ...(branch === null ? {} : { branch }) };
    void this.link.cmd("agent_status", payload, { queue: false });
  }

  // ---------------------------------------------------------------- leases

  /** Remembers that an edit happened under a lease, so it is worth renewing. */
  touch(path: string, leaseId: string | null): void {
    if (leaseId !== null) this.used.set(leaseId, this.now());
    const p = normalizePath(path);
    if (!p.ok) return; // the relay wouldn't take it, nor anything sent along with it
    this.recent = [p.value, ...this.recent.filter((r) => r !== p.value)].slice(0, 20);
  }

  /**
   * Asks for an exclusive lease on one file, for the auto-lease policy.
   * `unknown` when the relay can't be asked or doesn't answer in time, and
   * `refused` for a name that can't be leased (A14).
   */
  async autoLease(path: string, ms: number): Promise<"held" | "conflict" | "unknown" | "refused"> {
    if (!this.online) return "unknown";
    let ask = this.acquiring.get(path);
    if (ask === undefined) {
      ask = this.cmd(
        "lease_acquire",
        { patterns: [path], mode: "exclusive", auto: true },
        { queue: false, timeoutMs: 5_000 },
      );
      this.acquiring.set(path, ask);
      // Kept until the lease's own event arrives, so a repeated call doesn't take a second one.
      const mine = ask;
      const forget = (): void => {
        if (this.acquiring.get(path) === mine) this.acquiring.delete(path);
      };
      void mine.then((r) => {
        if (r.ok || (r.code !== "offline" && r.code !== "timeout")) this.slow = 0;
        if (r.ok) setTimeout(forget, ACQUIRED_MS).unref();
        else forget();
      });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), Math.max(0, ms));
    });
    const r = await Promise.race([ask, late]);
    clearTimeout(timer);
    if (r === null) {
      this.slow += 1;
      return "unknown";
    }
    if (r.ok) return "held";
    if (r.code === "conflict") return "conflict";
    return r.code === "bad_request" ? "refused" : "unknown";
  }

  private get ttlMs(): number {
    return (this.cache.state?.settings.lease_ttl_min ?? 30) * MINUTE_MS;
  }

  private scheduleRenewal(): void {
    clearTimeout(this.renewTimer);
    this.renewTimer = setTimeout(() => {
      this.renewDue();
      this.scheduleRenewal();
    }, this.ttlMs / 3);
    this.renewTimer.unref();
  }

  /**
   * Renews my leases that have used up a third of their time, if their task is
   * still mine or they covered an edit within the last TTL. A lease taken for
   * longer than the TTL is left alone, since renewing would shorten it; and so
   * is one that was asked for briefly.
   */
  renewDue(): void {
    const s = this.cache.state;
    const me = this.agentId;
    if (!this.online || this.renewing || s === null || me === null || this.link === null) return;
    const now = this.cache.now();
    const mine = new Set(tasksOf(s, me).map((t) => t.id));
    const due = this.cache
      .leases(me)
      .filter((l) => l.expires_at - now <= (this.ttlMs * 2) / 3)
      .filter((l) => l.auto || l.task !== null || l.expires_at - l.acquired_at >= this.ttlMs)
      .filter((l) =>
        l.task === null
          ? this.now() - (this.used.get(l.id) ?? this.cache.toLocal(l.acquired_at)) < this.ttlMs
          : mine.has(l.task),
      )
      .map((l) => l.id);
    if (due.length === 0) return;
    this.renewing = true;
    const batches: Array<Promise<Reply>> = [];
    for (let i = 0; i < due.length; i += 100) {
      batches.push(this.link.cmd("lease_renew", { lease_ids: due.slice(i, i + 100) }));
    }
    void Promise.all(batches).finally(() => {
      this.renewing = false;
    });
  }

  /** Takes back the leases of claimed tasks that ran out while we were offline. */
  private reacquire(): void {
    const s = this.cache.state;
    const me = this.agentId;
    if (!this.online || s === null || me === null || this.link === null) return;
    const live = new Set(this.cache.leases(me).map((l) => l.id));
    for (const t of tasksOf(s, me)) {
      if (t.touches.length === 0 || t.lease_ids.some((id) => live.has(id))) continue;
      if (this.lapsed.has(t.id)) continue;
      this.lapsed.add(t.id);
      const id = safeName(t.id, 64);
      void this.link
        .cmd("lease_acquire", { patterns: t.touches, mode: "exclusive", task: t.id })
        .then((r) => {
          if (r.ok) this.lapsed.delete(t.id);
          else if (r.code === "conflict") {
            this.notify(
              `[crewlatch] Your lease for task ${id} ran out while offline, and another agent now holds some of its files. Check room_status before editing.`,
            );
          }
        });
    }
  }

  // --------------------------------------------------------------- context

  /** What Claude should know about the room, or null if nothing is known yet. */
  context(unread = true): string | null {
    const s = this.cache.state;
    // A state restored from disk has no tasks in it, so it can't describe the room.
    if (s === null || !this.cache.live) {
      const saved = this.repoData?.readContext(this.agentId) ?? null;
      return saved?.text ?? null;
    }
    const waiting = unread ? this.mail.unread().length : 0;
    return contextText(s, this.agentId, this.cache.now(), waiting);
  }

  /** Something Claude should hear once, at the next hook that can say it. One line. */
  notify(line: string): void {
    this.notices.push(line.slice(0, BUDGET.event));
  }

  /** One-time notices, within `max` characters. The rest wait their turn. */
  takeNotices(max: number): string[] {
    const out: string[] = [];
    let left = max;
    for (let n = this.notices[0]; n !== undefined; n = this.notices[0]) {
      left -= n.length + 1;
      if (left < 0) break;
      out.push(n);
      this.notices.shift();
    }
    return out;
  }

  private saveSoon(): void {
    this.saveTimer ??= setTimeout(() => this.save(), SAVE_DELAY_MS);
  }

  private save(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    const s = this.cache.state;
    if (s === null || !this.cache.live || this.repoData === null || this.replaced) return;
    const at = this.now();
    this.repoData.writeState(s, this.cache.offset);
    this.repoData.writeContext(null, { text: contextText(s, null, this.cache.now()), at });
    if (this.agentId !== null) {
      const text = contextText(s, this.agentId, this.cache.now(), this.mail.unread().length);
      this.mail.save();
      this.repoData.writeContext(this.agentId, { text, at });
    }
  }

  /** Whether `cwd` (or a path under it) belongs to this room's repo. */
  sameRepo(dir: string): ReturnType<typeof findRepo> {
    if (this.repo.kind !== "ready") return null;
    const r = findRepo(dir);
    return r !== null && r.commonDir === this.repo.repo.commonDir ? r : null;
  }

  // -------------------------------------------------------------- shutdown

  /** SessionEnd: says goodbye in one frame. Claims stay until abandonment. */
  async goodbye(): Promise<void> {
    if (this.online) await this.cmd("agent_offline", {}, { queue: false, timeoutMs: 700 });
  }

  close(): void {
    clearTimeout(this.launchTimer);
    clearTimeout(this.renewTimer);
    this.onNews = () => {};
    this.save();
    this.gen += 1;
    this.link?.stop();
    this.link = null;
  }
}
