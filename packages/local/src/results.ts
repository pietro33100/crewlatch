// SPDX-License-Identifier: Apache-2.0
// What a tool call gives back, whichever tool it is.
import type { Reply } from "./client/client.js";
import { clean } from "./render.js";

export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}
export type Ask = (type: string, payload: unknown) => Promise<Reply>;

export const say = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
export const problem = (text: string): ToolResult => ({ ...say(text), isError: true });

export const refused = (r: Extract<Reply, { ok: false }>): ToolResult => {
  if (r.code === "offline") {
    return problem("The relay can't be reached right now, so nothing changed. Try again soon.");
  }
  if (r.code === "timeout") {
    return problem(
      "The relay didn't answer, so this may or may not have happened. Check room_status first.",
    );
  }
  // The relay's messages are fixed templates (ADR 0009); cleaned all the same.
  return problem(`${r.code}: ${clean(r.message, 300)}`);
};

/** Whole lines only, and says when some are missing. */
export const cap = (lines: string[], max: number): string => {
  const out: string[] = [];
  let used = 0;
  for (const l of lines) {
    if (used + l.length + 40 > max) {
      out.push(`(${lines.length - out.length} more lines not shown)`);
      break;
    }
    out.push(l);
    used += l.length + 1;
  }
  return out.join("\n");
};
