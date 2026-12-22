// SPDX-License-Identifier: Apache-2.0
// When to wake an idle session (ADR 0002). The Stop hook's waiter holds a line
// open to this process; saying "wake" on it starts a turn, and the prompt hook
// of that turn brings the details. Only an urgent message that concerns the
// agent is worth it, at most once in 30 s, and 8 times without a person.

/** The waiter's words to Claude. Fixed, because they look like Claude Code's own. */
export const WAKE_LINE = "[crewlatch] urgent coordination event; details follow.";

const APART_MS = 30_000;
/** Claude Code ignores the ninth wake in a row (F14); a typed prompt starts the count again. */
export const MAX_WAKES = 8;
/** A woken session runs its prompt hook within milliseconds (F55). */
const EXPECT_MS = 15_000;
/** A timer this late means the machine was asleep, which proves nothing. */
const LATE_MS = 5_000;

export type PromptedBy = "person" | "wake" | "machine";

/** The start of a prompt that Claude Code itself wrote: a wake, a subagent or a session reporting. */
const MACHINE =
  /^\s*<(?:(?:task-notification|agent-message|teammate-message|cross-session-message|system-reminder)[\s>]|(?!command-|local-command|bash-)[a-z]+(?:-[a-z]+)+(?:\s[^<>]*)?>\s*\n)/;

/**
 * Who a prompt comes from. Claude Code wraps its own in a hyphenated tag, on a
 * line of its own. A command that a person typed is wrapped too, under other names.
 */
export const promptedBy = (text: string): PromptedBy => {
  if (text.trim() === "") return "machine"; // nothing says that it was a person
  if (!MACHINE.test(text)) return "person";
  return text.includes(WAKE_LINE) ? "wake" : "machine";
};

/** A waiter on the line. */
export interface Held {
  wake(): void;
  /** Ends it without a word. */
  bye(): void;
}

export interface WakerOptions {
  /** Whether Claude is between turns. */
  idle: () => boolean;
  /** Whether something urgent is waiting for it. */
  urgent: () => boolean;
  /** Whether wakes do what they should on this Claude Code (U4). */
  onVerdict?: (v: "ok" | "broken") => void;
  onWake?: () => void;
  now?: () => number;
}

export class Waker {
  private held: Held | null = null;
  private inRow = 0;
  private last = Number.NEGATIVE_INFINITY;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private expected: ReturnType<typeof setTimeout> | undefined;
  private readonly now: () => number;

  constructor(private readonly o: WakerOptions) {
    this.now = o.now ?? Date.now;
  }

  /** Claude Code won't let us wake this session again before a person writes. */
  get spent(): boolean {
    return this.inRow >= MAX_WAKES;
  }

  /** A new waiter takes the place of the old one: two would start two turns (F57). */
  hold(h: Held): void {
    this.held?.bye();
    this.held = h;
    this.check();
  }
  /** The waiter is gone, for whatever reason. */
  drop(h: Held): void {
    if (this.held === h) this.held = null;
  }

  /** Wakes the session if there's reason to. Call it whenever that may have changed. */
  check(): void {
    if (this.held === null || this.spent || !this.o.idle() || !this.o.urgent()) return;
    clearTimeout(this.timer);
    const wait = this.last + APART_MS - this.now();
    if (wait > 0) {
      this.timer = setTimeout(() => this.check(), wait);
      this.timer.unref();
      return;
    }
    const h = this.held;
    this.held = null;
    this.last = this.now();
    this.inRow += 1;
    this.expect();
    h.wake();
    this.o.onWake?.();
  }

  /** The first wake after a person's prompt must start a turn; later ones may hit the cap. */
  private expect(): void {
    clearTimeout(this.expected);
    if (this.inRow !== 1) return;
    const due = this.now() + EXPECT_MS;
    this.expected = setTimeout(() => {
      if (this.now() - due < LATE_MS) this.o.onVerdict?.("broken");
    }, EXPECT_MS);
    this.expected.unref();
  }

  /** A turn has begun: urgent messages now arrive between tool calls instead. */
  prompt(by: PromptedBy): void {
    clearTimeout(this.timer);
    clearTimeout(this.expected);
    this.held?.bye();
    this.held = null;
    if (by === "person") this.inRow = 0;
    if (by === "wake") this.o.onVerdict?.("ok");
  }

  close(): void {
    clearTimeout(this.timer);
    clearTimeout(this.expected);
    this.held = null;
  }
}
