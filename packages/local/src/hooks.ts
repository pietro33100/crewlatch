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
import { branchExists, currentBranch, defaultBranches } from "./git.js";
import type { Metrics } from "./metrics.js";
import { resolveEdit, standIn } from "./paths.js";
import { type GuardContext, guardCommand } from "./push-guard.js";
import {
  BUDGET,
  blockedReason,
  FORKED,
  leavingBranch,
  lostRaceReason,
  pushReason,
  strictReason,
  tasksOf,
} from "./render.js";
import { findRepo } from "./repo.js";

export type HookOutput =
  | Record<string, never>
  | {
      hookSpecificOutput:
        | {
            hookEventName: "PreToolUse";
            permissionDecision: "deny";
            permissionDecisionReason: string;
          }
        | {
            hookEventName: "PreToolUse" | "SessionStart" | "UserPromptSubmit";
            additionalContext: string;
          };
    };

const nothing = (): HookOutput => ({});
const deny = (reason: string): HookOutput => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: reason,
  },
});
const tell = (
  hookEventName: "PreToolUse" | "SessionStart" | "UserPromptSubmit",
  additionalContext: string,
): HookOutput => ({ hookSpecificOutput: { hookEventName, additionalContext } });

/** Every value arrives as a string, and a missing one as "" (F3). */
const s = z.string().default("");
const HookInputSchema = z.discriminatedUnion("event", [
  z.object({ event: z.literal("session_start"), source: s, session: s, cwd: s }),
  z.object({ event: z.literal("pre_edit"), path: s, nb: s, session: s, cwd: s }),
  z.object({ event: z.literal("pre_bash"), cmd: s, session: s, cwd: s }),
  z.object({ event: z.literal("prompt"), session: s, cwd: s }),
  z.object({ event: z.literal("stop"), session: s }),
  z.object({ event: z.literal("session_end"), reason: s, session: s }),
]);
type HookInput = z.output<typeof HookInputSchema>;
type Input<E extends HookInput["event"]> = Extract<HookInput, { event: E }>;

/** A repeat of the same call within this long gets the first answer again. */
const REPEAT_MS = 1_500;
/** How long the first prompt may wait for the relay's view of the room. */
const FIRST_CONTEXT_WAIT_MS = 1_500;
/** The same for an edit, whose hook has 1 s in all and may need a lease too. */
const FIRST_EDIT_WAIT_MS = 600;
/** Everything a prompt may add, notices included. */
const PROMPT_BUDGET = 800;

export class Hooks {
  /** The session that has had its wait for the room context. */
  private waitedFor: string | null = null;
  private last: { key: string; at: number; out: Promise<HookOutput> } | null = null;

  constructor(
    private readonly agent: LocalAgent,
    private readonly metrics: Metrics,
    private readonly now: () => number = Date.now,
  ) {}

  async handle(raw: unknown): Promise<HookOutput> {
    const t = performance.now();
    let event = "invalid";
    let out = nothing();
    try {
      const r = HookInputSchema.safeParse(raw);
      if (r.success) {
        event = r.data.event;
        this.agent.heard.note(event);
        out = await this.dispatch(r.data);
      }
    } catch {
      out = nothing();
      this.metrics.flag("hook_error");
    }
    if (this.agent.ready) this.metrics.hook(event, performance.now() - t, out);
    return out;
  }

  private dispatch(i: HookInput): Promise<HookOutput> | HookOutput {
    // The user may have joined since; a prompt is a cheap moment to look again.
    if (!this.agent.ready && !(i.event === "prompt" && this.agent.reload())) {
      if (i.event === "prompt") this.agent.adopt(i.session, "hook");
      return nothing();
    }
    switch (i.event) {
      case "pre_edit":
        return this.preEdit(i);
      case "pre_bash":
        return this.preBash(i);
      case "stop":
        this.arrive(i.session);
        this.agent.setActivity("idle");
        this.agent.renewDue();
        return nothing();
      case "session_start":
      case "prompt": {
        // These speak once, so a repeated call must hear the same words.
        const key = JSON.stringify(i);
        const at = this.now();
        if (this.last !== null && this.last.key === key && at - this.last.at < REPEAT_MS) {
          return this.last.out;
        }
        const out = Promise.resolve(i.event === "prompt" ? this.prompt(i) : this.sessionStart(i));
        this.last = { key, at, out };
        return out;
      }
      case "session_end":
        return this.sessionEnd(i);
    }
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

  private async prompt(i: Input<"prompt">): Promise<HookOutput> {
    this.arrive(i.session);
    this.agent.setActivity("busy");
    const parts: string[] = [];
    if (this.agent.shownFor !== i.session) {
      const l = this.agent.data.readLaunch(this.agent.claudePid);
      if (l?.shown !== true || l.session !== i.session) {
        if (this.waitedFor !== i.session) await this.agent.firstLook(FIRST_CONTEXT_WAIT_MS);
        this.waitedFor = i.session;
        const text = this.agent.context();
        if (text !== null) parts.push(text);
      } else this.agent.shownFor = i.session;
      if (parts.length > 0) this.agent.shownFor = i.session; // or else the next prompt tries again
    }
    parts.push(...this.agent.takeNotices(PROMPT_BUDGET - parts.join("").length));
    return parts.length === 0 ? nothing() : tell("UserPromptSubmit", parts.join("\n"));
  }

  private async preEdit(i: Input<"pre_edit">): Promise<HookOutput> {
    this.arrive(i.session);
    const { agent } = this;
    if (agent.repo.kind !== "ready") return nothing();
    const raw = i.path === "" ? i.nb : i.path;
    const target = resolveEdit(raw, i.cwd === "" ? agent.cwd : i.cwd, agent.repo.repo);
    if (target.kind === "outside") return nothing();
    const { path } = target;
    await agent.firstLook(FIRST_EDIT_WAIT_MS);
    const check = (p: string) => agent.cache.check(agent.agentId ?? "", p);
    const odd = check(path)?.kind === "invalid";
    const known = odd ? standIn(path) : path;
    const blocked = (): HookOutput | null => {
      const c = check(known);
      if (c?.kind !== "blocked") return null;
      return deny(
        blockedReason({
          path,
          lease: c.lease,
          name: c.holder.name,
          member: c.holder.member_name,
          until: agent.cache.toLocal(c.lease.expires_at),
        }),
      );
    };
    const c = check(known);
    if (c === null) return this.unchecked("no_state");
    if (c.kind === "blocked") return blocked() ?? nothing();
    if (c.kind === "mine") agent.touch(path, c.lease.id);
    if (c.kind === "invalid") return this.unchecked("lease_refused");
    if (c.kind !== "free" || c.policy === "open") return nothing();
    if (c.policy === "strict") return deny(strictReason(path));
    if (odd) return this.unchecked("lease_refused");
    const got = await agent.autoLease(path);
    if (got === "held") {
      agent.touch(path, null);
      return nothing();
    }
    if (got === "conflict") return blocked() ?? deny(lostRaceReason(path));
    if (got === "refused") return this.unchecked("lease_refused");
    return this.unchecked(agent.online ? "lease_timeout" : "offline");
  }

  /** Fails open, and counts it so room_status and doctor can say so. */
  private unchecked(why: string): HookOutput {
    this.agent.unchecked += 1;
    this.metrics.flag(why);
    return nothing();
  }

  private preBash(i: Input<"pre_bash">): HookOutput {
    this.arrive(i.session);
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

  private async sessionEnd(i: Input<"session_end">): Promise<HookOutput> {
    // After /clear or /resume the next SessionStart decides who we are (A6).
    if (i.reason === "clear" || i.reason === "resume") return nothing();
    if (i.session === this.agent.session) await this.agent.goodbye();
    return nothing();
  }
}
