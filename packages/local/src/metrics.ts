// SPDX-License-Identifier: Apache-2.0
// What the hooks cost, one JSON line per call, for `crewlatch doctor --stats`
// (Phase 4). It holds event names, times and sizes: no paths, commands or text.
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { HookOutput } from "./output.js";

const MAX_BYTES = 1_000_000;
const FLUSH_MS = 1_000;

export class Metrics {
  private lines: string[] = [];
  private flags: string[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** With no file, it only keeps quiet. */
  constructor(private readonly file: () => string | null) {}

  /** Marks the hook call in progress, for example when an edit wasn't checked. */
  flag(name: string): void {
    this.flags.push(name);
  }

  hook(event: string, ms: number, out: HookOutput): void {
    const o = out.hookSpecificOutput;
    const text =
      o === undefined
        ? ""
        : "permissionDecision" in o
          ? o.permissionDecisionReason
          : o.additionalContext;
    this.lines.push(
      JSON.stringify({
        at: Date.now(),
        event,
        ms: Math.round(ms * 100) / 100,
        out: o === undefined ? "none" : "permissionDecision" in o ? "deny" : "context",
        chars: text.length,
        ...(this.flags.length === 0 ? {} : { flags: this.flags }),
      }),
    );
    this.flags = [];
    this.timer ??= setTimeout(() => this.flush(), FLUSH_MS);
    this.timer.unref();
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const file = this.file();
    const lines = this.lines.splice(0);
    if (file === null || lines.length === 0) return;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > MAX_BYTES) {
        renameSync(file, `${file}.1`);
      }
      appendFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
    } catch {
      // Losing a measurement is fine; breaking a hook isn't.
    }
  }
}
