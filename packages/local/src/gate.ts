// SPDX-License-Identifier: Apache-2.0
// The edit gate, and what happens when an edit gets past it unchecked (A17).
// It fails open: an edit whose lease can't be checked in time goes on. Then
// Claude is told which file that was, the file is checked again as soon as that
// is possible, and it is counted for room_status and doctor.
import type { EditCheck } from "@crewlatch/core";
import type { LocalAgent } from "./agent.js";
import type { Metrics } from "./metrics.js";
import { deny, type HookOutput, nothing, tell } from "./output.js";
import { resolveEdit, standIn } from "./paths.js";
import {
  blockedReason,
  heldLine,
  lateLine,
  lostRaceReason,
  strictLine,
  strictReason,
  type UncheckedWhy,
  uncheckedLine,
} from "./render.js";

/** The whole answer: Claude Code waits 5 s, and a busy machine gets one of them. */
export const GATE_MS = 4_000;
/** How long the first edit after a launch may wait for the room. */
const FIRST_LOOK_MS = 3_000;
/** How long an edit waits for its lease, and how long once the relay is known to be slow. */
export const LEASE_MS = 1_500;
export const SLOW_LEASE_MS = 300;
/** The whole answer after an edit, whose hook has 2 s: first for the check it had, then a new one. */
const AFTER_MS = 1_500;
const LATE_MS = 700;
/** For the check after a reconnection, which holds nobody up. */
const PATIENT_MS = 5_000;
const REMEMBER = 200;

export interface EditInput {
  path: string;
  nb: string;
  /** Claude Code's id for the tool call: the same before and after the edit (F52). */
  id: string;
  cwd: string;
  /** The subagent that makes the edit, or "" for the main conversation. */
  agent: string;
}

type Blocked = Extract<EditCheck, { kind: "blocked" }>;
type Verdict =
  | { kind: "ok" }
  | { kind: "held"; by: Blocked }
  /** Someone got there first, and we don't know who yet. */
  | { kind: "lost" }
  | { kind: "strict" }
  /** Nobody else holds it as far as we know, but its name can't be leased (A14). */
  | { kind: "unleasable" }
  | { kind: "unknown"; why: UncheckedWhy };

interface Check {
  done: Promise<Verdict>;
  /** False if Claude Code stopped waiting before it had our answer. */
  answered: boolean;
  /** Whether it is in the metrics, where each edit counts once. */
  counted: boolean;
  after: Promise<HookOutput> | null;
}

export class EditGate {
  private readonly checks = new Map<string, Check>();
  /** Files edited unchecked and not checked since, and who has been told: subagents and Claude. */
  private readonly unsure = new Map<string, Set<string>>();
  /** The session whose first edit has had its wait for the room, and until when. */
  private look: { session: string | null; until: number } | null = null;
  private rechecking = false;

  constructor(
    private readonly agent: LocalAgent,
    private readonly metrics: Metrics,
  ) {
    agent.onOnline = () => void this.recheck();
    agent.onSwitch = () => this.unsure.clear();
  }

  // ------------------------------------------------------------ before an edit

  async before(i: EditInput, signal?: AbortSignal): Promise<HookOutput> {
    const path = this.pathOf(i);
    if (path === null) return nothing();
    // Claude Code may call a hook twice (F39); one edit is one check.
    let c = i.id === "" ? undefined : this.checks.get(i.id);
    if (c === undefined) {
      c = this.start(path);
      if (i.id !== "") this.remember(i.id, c);
    }
    const v = await c.done;
    if (signal?.aborted !== true) {
      c.answered = true;
      if (v.kind === "ok") this.record(c, "checked");
      else if (v.kind === "held" || v.kind === "lost" || v.kind === "strict") {
        this.record(c, "refused");
      }
    }
    switch (v.kind) {
      case "held":
        return deny(blockedReason(this.details(path, v.by)));
      case "lost":
        return deny(lostRaceReason(path));
      case "strict":
        return deny(strictReason(path));
      default:
        return nothing();
    }
  }

  private start(path: string): Check {
    const c: Check = {
      done: this.firstLook().then((until) => {
        // While the relay stays slow, only the first edit pays the full price.
        const ms = this.agent.slow > 0 ? SLOW_LEASE_MS : LEASE_MS;
        return this.check(path, Math.min(ms, until - performance.now()));
      }),
      answered: false,
      counted: false,
      after: null,
    };
    c.done = c.done.then((v) => {
      if (v.kind === "unknown") this.count(c, v.why);
      else if (v.kind === "unleasable") this.count(c, "lease_refused");
      if (v.kind !== "unknown") this.unsure.delete(path);
      return v;
    });
    return c;
  }

  /** Waits for the room, once per launch, and returns when the answer is due. */
  private async firstLook(): Promise<number> {
    const now = performance.now();
    if (this.look?.session !== this.agent.session) {
      this.look = { session: this.agent.session, until: now + FIRST_LOOK_MS };
    }
    await this.agent.firstLook(Math.max(0, this.look.until - now));
    return now + GATE_MS;
  }

  // ------------------------------------------------------------- after an edit

  /** Speaks up if the edit that has just been made wasn't checked first. */
  async after(i: EditInput, signal?: AbortSignal): Promise<HookOutput> {
    const path = this.pathOf(i);
    if (path === null || i.id === "") return nothing();
    let c = this.checks.get(i.id);
    if (c === undefined) {
      // Claude Code skipped our hook: it had no connection to this process yet.
      const done = Promise.resolve<Verdict>({ kind: "unknown", why: "missed" });
      c = { done, answered: true, counted: false, after: null };
      this.remember(i.id, c);
    }
    c.after ??= this.speak(path, c, i.agent);
    const out = await c.after;
    if (signal?.aborted === true && "hookSpecificOutput" in out) {
      const said = out.hookSpecificOutput;
      if (said !== undefined && "additionalContext" in said) {
        this.agent.notify(said.additionalContext); // it was dropped; say it at the next chance
      }
    }
    return out;
  }

  private async speak(path: string, c: Check, who: string): Promise<HookOutput> {
    const until = performance.now() + AFTER_MS;
    let v = await Promise.race([c.done, pause(LATE_MS)]);
    if (v !== null && v.kind !== "unknown" && c.answered) return nothing();
    const why = v?.kind === "unknown" ? v.why : "hook_timeout";
    this.count(c, why);
    if (v === null || v.kind === "unknown") {
      const left = until - performance.now();
      v = await this.check(path, this.agent.slow > 1 ? Math.min(left, SLOW_LEASE_MS) : left);
    }
    const line = this.line(path, v, why, who);
    return line === null ? nothing() : tell("PostToolUse", line);
  }

  private line(path: string, v: Verdict, why: UncheckedWhy, who: string): string | null {
    if (v.kind === "unknown") {
      const told = this.unsure.get(path) ?? new Set();
      if (told.has(who)) return null; // and it is still true
      this.unsure.set(path, told.add(who));
      return uncheckedLine(path, why);
    }
    this.unsure.delete(path);
    return v.kind === "ok" ? lateLine(path) : this.conflictLine(path, v);
  }

  private conflictLine(path: string, v: Verdict): string | null {
    if (v.kind === "held") return heldLine(this.details(path, v.by));
    if (v.kind === "lost") return heldLine({ path });
    return v.kind === "strict" ? strictLine(path) : null;
  }

  /** Checks the files we couldn't, now that the relay is back; only conflicts are news. */
  private async recheck(): Promise<void> {
    if (this.rechecking) return;
    this.rechecking = true;
    const me = this.agent.agentId;
    try {
      for (const path of [...this.unsure.keys()]) {
        const v = await this.check(path, PATIENT_MS);
        if (this.agent.agentId !== me || !this.unsure.has(path)) continue;
        if (v.kind === "unknown") continue;
        this.unsure.delete(path);
        const line = this.conflictLine(path, v);
        if (line !== null) this.agent.notify(line);
      }
    } finally {
      this.rechecking = false;
    }
  }

  // ------------------------------------------------------------------ the check

  private pathOf(i: EditInput): string | null {
    const { agent } = this;
    if (agent.repo.kind !== "ready") return null;
    const raw = i.path === "" ? i.nb : i.path;
    const t = resolveEdit(raw, i.cwd === "" ? agent.cwd : i.cwd, agent.repo.repo);
    return t.kind === "outside" ? null : t.path;
  }

  /** Whether we may edit `path`, leasing it if the room works that way. */
  private async check(path: string, ms: number): Promise<Verdict> {
    const { agent } = this;
    const look = (p: string) => agent.cache.check(agent.agentId ?? "", p);
    const odd = look(path)?.kind === "invalid";
    const known = odd ? standIn(path) : path;
    const c = look(known);
    if (c === null) return { kind: "unknown", why: this.noRelay() };
    if (c.kind === "blocked") return { kind: "held", by: c };
    if (c.kind === "mine") agent.touch(path, c.lease.id);
    if (c.kind === "invalid") return { kind: "unleasable" };
    if (c.kind !== "free") return { kind: "ok" };
    if (c.policy === "strict") return { kind: "strict" };
    // Free as far as we know, which is worth something only while the relay tells us.
    if (c.policy === "open") {
      return agent.online ? { kind: "ok" } : { kind: "unknown", why: this.noRelay() };
    }
    if (odd) return { kind: "unleasable" };
    const got = await agent.autoLease(path, ms);
    if (got === "held") {
      agent.touch(path, null);
      return { kind: "ok" };
    }
    if (got === "refused") return { kind: "unleasable" };
    if (got === "conflict") {
      const now = look(known);
      return now?.kind === "blocked" ? { kind: "held", by: now } : { kind: "lost" };
    }
    return { kind: "unknown", why: agent.online ? "lease_timeout" : this.noRelay() };
  }

  /** At launch the relay may not have answered yet; otherwise it can't be reached. */
  private noRelay(): UncheckedWhy {
    const { cache, status } = this.agent;
    return !cache.live && status.kind === "connecting" ? "no_state" : "offline";
  }

  private details(path: string, c: Blocked) {
    return {
      path,
      lease: c.lease,
      name: c.holder.name,
      member: c.holder.member_name,
      until: this.agent.cache.toLocal(c.lease.expires_at),
    };
  }

  private count(c: Check, why: string): void {
    if (this.record(c, "unchecked", why)) this.agent.unchecked += 1;
  }

  private record(c: Check, result: "checked" | "refused" | "unchecked", why?: string): boolean {
    if (c.counted) return false;
    c.counted = true;
    this.metrics.event("edit", { result, ...(why === undefined ? {} : { why }) });
    return true;
  }

  private remember(id: string, c: Check): void {
    this.checks.set(id, c);
    const oldest = this.checks.keys().next();
    if (this.checks.size > REMEMBER && oldest.done !== true) this.checks.delete(oldest.value);
  }
}

const pause = (ms: number): Promise<null> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(null), ms).unref();
  });
