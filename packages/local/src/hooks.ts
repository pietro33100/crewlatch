// SPDX-License-Identifier: Apache-2.0
// The `_hook` dispatcher (DESIGN §3). Rules that hold for every path:
// - It never returns "allow": nothing in Crewlatch approves a tool call.
// - It never throws, and anything unexpected returns {}, so edits go on.
// - It may be called twice for one event (Claude Code retries mcp_tool hooks
//   since 2.1.354), so handling an event again changes nothing.
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { LocalAgent } from "./agent.js";
import { EditGate } from "./gate.js";
import { branchExists, currentBranch, defaultBranches } from "./git.js";
import type { Metrics } from "./metrics.js";
import { deny, type HookOutput, nothing, tell } from "./output.js";
import { type Personal, personalCommands, typedCommands } from "./personal.js";
import { type GuardContext, guardCommand } from "./push-guard.js";
import {
  BUDGET,
  FORKED,
  leavingBranch,
  nudgeLine,
  personalReason,
  pushReason,
  tasksOf,
} from "./render.js";
import { findRepo } from "./repo.js";
import { promptedBy, Waker } from "./wake.js";

/** Every value arrives as a string, and a missing one as "" (F3). */
const s = z.string().default("");
/** What a person typed: only its start is looked at, and it never leaves this process. */
const start = s.transform((t) => t.slice(0, 1_000));
const HookInputSchema = z.discriminatedUnion("event", [
  z.object({ event: z.literal("session_start"), source: s, session: s, cwd: s }),
  z.object({ event: z.literal("pre_edit"), path: s, nb: s, id: s, session: s, cwd: s, agent: s }),
  z.object({ event: z.literal("post_edit"), path: s, nb: s, id: s, session: s, cwd: s, agent: s }),
  z.object({ event: z.literal("pre_bash"), cmd: s, session: s, cwd: s, agent: s }),
  // `first` is the batch's first tool call, which tells a repeated call from a new one.
  z.object({ event: z.literal("post_batch"), first: s, session: s, agent: s }),
  z.object({ event: z.literal("prompt"), text: start, session: s, cwd: s }),
  // `again` is false at a turn's first Stop, and true at the others (F66).
  z.object({ event: z.literal("stop"), again: s, session: s }),
  z.object({ event: z.literal("session_end"), reason: s, session: s }),
]);
type HookInput = z.output<typeof HookInputSchema>;
type Input<E extends HookInput["event"]> = Extract<HookInput, { event: E }>;

/** A repeat of the same call within this long gets the first answer again. */
const REPEAT_MS = 1_500;
/** How long the first prompt may wait for the relay's view of the room. */
const FIRST_CONTEXT_WAIT_MS = 1_500;

export class Hooks {
  /** The session that has had its wait for the room context. */
  private waitedFor: string | null = null;
  /** The nudge at a turn's first Stop, until anything else happens. */
  private nudged: { at: number; out: HookOutput } | null = null;
  /** What the person allowed by beginning this turn with a command of ours. */
  private allowed: readonly Personal[] = [];
  private readonly last = new Map<string, { key: string; at: number; out: Promise<HookOutput> }>();
  private readonly gate: EditGate;
  readonly waker: Waker;

  constructor(
    private readonly agent: LocalAgent,
    private readonly metrics: Metrics,
    private readonly now: () => number = Date.now,
  ) {
    this.gate = new EditGate(agent, metrics);
    this.waker = new Waker({
      idle: () => agent.idle,
      urgent: () => agent.mail.hasUrgent,
      onWake: () => metrics.event("wake"),
      onVerdict: (verdict) =>
        agent.data.noteVerdict(agent.ccVersion, "u4", { verdict, by: "session" }, this.now()),
    });
    agent.onNews = () => this.waker.check();
    agent.wakesSpent = () => this.waker.spent;
    agent.record = (event, more) => metrics.event(event, more);
  }

  /** `signal` says whether Claude Code has stopped waiting for the answer (F54). */
  async handle(raw: unknown, signal?: AbortSignal): Promise<HookOutput> {
    const t = performance.now();
    let event = "invalid";
    let out = nothing();
    try {
      const r = HookInputSchema.safeParse(raw);
      if (r.success) {
        event = r.data.event;
        this.agent.heard.note(event);
        out = await this.dispatch(r.data, signal);
      }
    } catch {
      out = nothing();
      this.metrics.flag("hook_error");
    }
    if (this.agent.ready) this.metrics.hook(event, performance.now() - t, out);
    return out;
  }

  private dispatch(i: HookInput, signal?: AbortSignal): Promise<HookOutput> | HookOutput {
    // The user may have joined since; a prompt is a cheap moment to look again.
    if (!this.agent.ready && !(i.event === "prompt" && this.agent.reload())) {
      if (i.event === "prompt") this.agent.adopt(i.session, "hook");
      return nothing();
    }
    // A tool call of the main conversation means a turn is going on, even if no
    // prompt began it (another plugin's Stop hook can do that). A subagent's doesn't.
    if ("agent" in i && i.agent === "" && this.agent.idle) this.agent.setActivity("busy");
    if (i.event !== "stop") this.nudged = null;
    switch (i.event) {
      case "pre_edit":
        this.arrive(i.session);
        return this.gate.before(i, signal);
      case "post_edit":
        this.arrive(i.session);
        return this.gate.after(i, signal);
      case "pre_bash":
        return this.preBash(i);
      case "stop":
        this.arrive(i.session);
        return this.stop(i);
      case "session_start":
      case "post_batch":
      case "prompt": {
        // These speak once, so a repeated call must hear the same words.
        const key = JSON.stringify(i);
        const at = this.now();
        const last = this.last.get(i.event);
        if (last?.key === key && at - last.at < REPEAT_MS) return last.out;
        const out = Promise.resolve(this.speak(i, signal));
        this.last.set(i.event, { key, at, out });
        return out;
      }
      case "session_end":
        return this.sessionEnd(i);
    }
  }

  private speak(
    i: Input<"session_start"> | Input<"post_batch"> | Input<"prompt">,
    signal?: AbortSignal,
  ): Promise<HookOutput> | HookOutput {
    if (i.event === "prompt") return this.prompt(i, signal);
    return i.event === "post_batch" ? this.postBatch(i, signal) : this.sessionStart(i);
  }

  /** Notes the session a hook came from, and whether its SessionStart went missing (U2). */
  private arrive(session: string): void {
    if (session === this.agent.session) return;
    const l = this.agent.data.readLaunch(this.agent.claudePid);
    const source = l?.session === session ? l.source : null;
    const missed = this.agent.adopt(session, source === "fork" ? "fork" : "hook");
    if (!missed || source !== "resume") return;
    // The shim ran for this in-session resume, but our own hook never did.
    this.agent.data.noteVerdict(
      this.agent.ccVersion,
      "u2",
      { verdict: "broken", by: "session" },
      this.now(),
    );
    this.metrics.flag("u2_broken");
  }

  private async sessionStart(i: Input<"session_start">): Promise<HookOutput> {
    const { source } = i;
    if (source !== "clear" && source !== "compact" && source !== "resume" && source !== "fork") {
      return nothing();
    }
    const l = this.agent.data.readLaunch(this.agent.claudePid);
    if (l?.shown === true && l.session === i.session && this.agent.shownFor === null) {
      // A launch, which the shim has covered. Claude Code doesn't run this hook
      // then today; if that changes, don't say everything twice.
      this.agent.adopt(i.session, "launch");
      this.agent.shownFor = i.session;
      return nothing();
    }
    this.agent.adopt(i.session, source);
    if (source === "resume") {
      this.agent.data.noteVerdict(
        this.agent.ccVersion,
        "u2",
        { verdict: "ok", by: "session" },
        this.now(),
      );
    }
    // A fork is an agent the relay has yet to name.
    if (source === "fork") await this.agent.firstLook(FIRST_CONTEXT_WAIT_MS);
    const text = this.agent.context();
    if (text === null) return nothing();
    this.agent.shownFor = i.session;
    const all = source === "fork" ? `${FORKED}\n${text}` : text;
    return tell("SessionStart", all.slice(0, BUDGET.context));
  }

  private async prompt(i: Input<"prompt">, signal?: AbortSignal): Promise<HookOutput> {
    this.arrive(i.session);
    this.agent.setActivity("busy");
    const by = promptedBy(i.text);
    this.waker.prompt(by);
    this.agent.turn = { prompted: by === "person", sent: 0 };
    this.allow(typedCommands(i.text));
    const parts: string[] = [];
    if (this.agent.shownFor !== i.session) {
      const l = this.agent.data.readLaunch(this.agent.claudePid);
      if (l?.shown !== true || l.session !== i.session) {
        if (this.waitedFor !== i.session) await this.agent.firstLook(FIRST_CONTEXT_WAIT_MS);
        this.waitedFor = i.session;
        // An answer nobody waits for any more would lose what it says, here and below.
        if (signal?.aborted === true) return nothing();
        const text = this.agent.context(false); // the messages themselves follow
        if (text !== null) parts.push(text);
      } else this.agent.shownFor = i.session;
      if (parts.length > 0) this.agent.shownFor = i.session; // or else the next prompt tries again
    }
    if (signal?.aborted === true) return nothing();
    const left = (): number => BUDGET.digest - parts.join("\n").length - 1;
    parts.push(...this.agent.takeNotices(left()));
    const digest = this.agent.mail.takeDigest(left());
    if (digest !== null) parts.push(digest);
    return parts.length === 0 ? nothing() : tell("UserPromptSubmit", parts.join("\n"));
  }

  /** Urgent messages in the middle of a turn, for the main conversation only (F53). */
  private postBatch(i: Input<"post_batch">, signal?: AbortSignal): HookOutput {
    this.arrive(i.session);
    if (i.agent !== "" || signal?.aborted === true) return nothing();
    const lines = [...this.agent.takeNotices(BUDGET.event + 1), ...this.agent.mail.takeUrgent()];
    return lines.length === 0 ? nothing() : tell("PostToolBatch", lines.join("\n"));
  }

  private preBash(i: Input<"pre_bash">): HookOutput {
    this.arrive(i.session);
    const personal = personalCommands(i.cmd).find((p) => !this.allowed.includes(p));
    if (personal !== undefined) return deny(personalReason(personal));
    if (!/git/i.test(i.cmd) || this.agent.repo.kind !== "ready") return nothing();
    const { agent } = this;
    const { repo } = this.agent.repo;
    const base = i.cwd === "" ? agent.cwd : i.cwd;
    const at = (dirs: readonly string[]): string =>
      dirs.reduce((from, d) => {
        const home = /^~(?=$|[\\/])/.test(d);
        return home ? join(homedir(), d.slice(1)) : resolve(from, d);
      }, base);
    const integration = agent.integrationBranch;
    const st = agent.cache.state;
    const mine = st === null || agent.agentId === null ? [] : tasksOf(st, agent.agentId);
    const ctx: GuardContext = {
      protected: new Set([integration, ...defaultBranches(repo)]),
      inRepo: (dirs) => agent.sameRepo(at(dirs)) !== null,
      branch: (dirs) => {
        const r = findRepo(at(dirs));
        return r === null ? null : currentBranch(r);
      },
      isBranch: (name) => branchExists(repo, name),
      taskBranches: new Set(mine.flatMap((t) => (t.branch === null ? [] : [t.branch]))),
    };
    const r = guardCommand(i.cmd, ctx);
    if (r === null) return nothing();
    return r.kind === "deny"
      ? deny(pushReason(r.why, integration))
      : tell("PreToolUse", leavingBranch(r.leaving));
  }

  private allow(what: readonly Personal[]): void {
    this.allowed = what;
    this.agent.mail.speaking = what.includes("say");
  }

  /**
   * The end of a turn, or the start of the next: after a merge, Claude hears of
   * the task it could go on with. After a nudge the turn goes on, so another
   * "first" Stop is the same one repeated (F39). A later one can't be told from
   * its repeat, and repeating a nudge there could go round in circles.
   */
  private stop(i: Input<"stop">): HookOutput {
    const { nudged } = this;
    const first = i.again === "false";
    if (first && nudged !== null && this.now() - nudged.at < REPEAT_MS) return nudged.out;
    this.nudged = null;
    this.allow([]);
    const next = this.agent.takeNext();
    this.agent.setActivity(next === null ? "idle" : "busy");
    this.agent.renewDue();
    if (next === null) return nothing();
    // No prompt will announce this turn, and no person began it (F65).
    this.agent.turn = { prompted: false, sent: 0 };
    this.metrics.event("nudge");
    const out = tell("Stop", nudgeLine(next.merged, next.ready));
    if (first) this.nudged = { at: this.now(), out };
    return out;
  }

  private async sessionEnd(i: Input<"session_end">): Promise<HookOutput> {
    // After /clear or /resume the next SessionStart decides who we are (A6).
    if (i.reason === "clear" || i.reason === "resume") return nothing();
    if (i.session === this.agent.session) await this.agent.goodbye();
    return nothing();
  }
}
