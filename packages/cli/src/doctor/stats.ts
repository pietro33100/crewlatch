// SPDX-License-Identifier: Apache-2.0
// `crewlatch doctor --stats`: what Crewlatch did and cost on this machine, from
// the measurements the local process leaves (metrics.ts). They hold no paths,
// commands or text, so this can be pasted into an issue.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { clockTime } from "../../../local/src/render.js";
import { findRepo, repoKey } from "../../../local/src/repo.js";
import type { Io } from "../io.js";
import { dataDirs } from "./behaviours.js";

const LineSchema = z.object({
  at: z.number(),
  s: z.string().max(8).optional(),
  event: z.string().max(40),
  ms: z.number().optional(),
  chars: z.number().optional(),
  result: z.string().max(40).optional(),
  why: z.string().max(40).optional(),
});
type Line = z.output<typeof LineSchema>;

/** Our own words for our own codes, so that nothing in the file is printed as it is. */
const WHY: Readonly<Record<string, string>> = {
  no_state: "the room wasn't connected yet",
  offline: "the relay couldn't be reached",
  lease_timeout: "the relay was too slow",
  hook_timeout: "Claude Code stopped waiting",
  missed: "Crewlatch was still starting",
  lease_refused: "the file's name can't be leased",
};
const REFUSED: Readonly<Record<string, string>> = {
  rate_limited: "too many, or agents answering each other",
  turn_limit: "more than 3 in a turn",
  conflict: "said already",
  forbidden: "not allowed",
  not_found: "no such recipient",
  offline: "relay not reached",
  timeout: "relay too slow",
};
const HOOKS: ReadonlyArray<[string, string]> = [
  ["pre_edit", "before an edit"],
  ["post_edit", "after an edit"],
  ["pre_bash", "before a command"],
  ["post_batch", "after tool calls"],
  ["prompt", "at a prompt"],
  ["stop", "at the end of a turn"],
  ["session_start", "after /clear, /resume"],
];

/** One session's lines are in one repo's files: the current one, and the one before it. */
const read = (dir: string): Line[] =>
  ["metrics.jsonl.1", "metrics.jsonl"].flatMap((name) => {
    let text = "";
    try {
      text = readFileSync(join(dir, name), "utf8");
    } catch {
      return [];
    }
    return text.split("\n").flatMap((l) => {
      try {
        const r = LineSchema.safeParse(JSON.parse(l));
        return r.success ? [r.data] : [];
      } catch {
        return []; // the last line may still be being written
      }
    });
  });

/** The value that `p` percent of them don't exceed. */
export const percentile = (sorted: readonly number[], p: number): number =>
  sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;

const by = (lines: Line[], key: (l: Line) => string): Map<string, Line[]> => {
  const m = new Map<string, Line[]>();
  for (const l of lines) m.set(key(l), [...(m.get(key(l)) ?? []), l]);
  return m;
};
const reasons = (lines: Line[], key: "why" | "result", words: Readonly<Record<string, string>>) =>
  [...by(lines, (l) => l[key] ?? "")]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([k, ls]) => `${ls.length} ${Object.hasOwn(words, k) ? words[k] : "for another reason"}`)
    .join("; ");
const n = (x: number): string => x.toLocaleString("en-US");
const ms = (x: number): string => (x < 10 ? x.toFixed(1) : n(Math.round(x)));
const when = (at: number): string => `${new Date(at).toISOString().slice(0, 10)} ${clockTime(at)}`;

const count = (lines: Line[]) => {
  const edits = lines.filter((l) => l.event === "edit");
  const sends = lines.filter((l) => l.event === "send");
  const is = (r: string) => (l: Line) => l.result === r;
  return {
    checked: edits.filter(is("checked")).length,
    refused: edits.filter(is("refused")).length,
    unchecked: edits.filter(is("unchecked")),
    sent: sends.filter(is("ok")).length,
    unsent: sends.filter((l) => l.result !== "ok"),
    wakes: lines.filter((l) => l.event === "wake").length,
    chars: lines.reduce((sum, l) => sum + (l.chars ?? 0), 0),
  };
};

export const report = (lines: Line[]): string[] => {
  const all = [...lines].sort((a, b) => a.at - b.at);
  const [first, last] = [all[0], all.at(-1)];
  if (first === undefined || last === undefined) return ["  Nothing has been measured yet."];
  const c = count(all);
  const row = (what: string, value: string): string => `  ${what.padEnd(26)}${value}`;
  const out = [
    `  From ${when(first.at)} to ${when(last.at)}`,
    "",
    row("Edits checked first", n(c.checked)),
    row("Edits refused", n(c.refused)),
    row(
      "Edits NOT CHECKED",
      c.unchecked.length === 0
        ? "0"
        : `${n(c.unchecked.length)} (${reasons(c.unchecked, "why", WHY)})`,
    ),
    row("Messages sent", n(c.sent)),
    row(
      "Messages not sent",
      c.unsent.length === 0
        ? "0"
        : `${n(c.unsent.length)} (${reasons(c.unsent, "result", REFUSED)})`,
    ),
    row("Wakes", n(c.wakes)),
    row(
      "Added to the context",
      `${n(c.chars)} characters, about ${n(Math.ceil(c.chars / 4))} tokens`,
    ),
    "",
    `  ${"Hook times in ms".padEnd(26)}${["calls", "p50", "p99", "max"].map((h) => h.padStart(9)).join("")}`,
  ];
  for (const [event, title] of HOOKS) {
    const times = all.flatMap((l) => (l.event === event && l.ms !== undefined ? [l.ms] : []));
    if (times.length === 0) continue;
    times.sort((a, b) => a - b);
    const cells = [n(times.length), ...[50, 99, 100].map((p) => ms(percentile(times, p)))];
    out.push(`  ${`  ${title}`.padEnd(26)}${cells.map((x) => x.padStart(9)).join("")}`);
  }
  const sessions = [
    ...by(
      all.filter((l) => l.s !== undefined),
      (l) => l.s ?? "",
    ),
  ]
    .map(([id, ls]) => ({ id: id.replace(/[^\w-]/g, ""), at: ls.at(-1)?.at ?? 0, ...count(ls) }))
    .sort((a, b) => b.at - a.at);
  const shown = sessions.slice(0, 10);
  const head = ["checked", "refused", "unchecked", "sent", "wakes", "chars"];
  out.push(
    "",
    `  ${"Session   last seen".padEnd(28)}${head.map((h) => h.padStart(10)).join("")}`,
    ...shown.map((x) => {
      const cells = [x.checked, x.refused, x.unchecked.length, x.sent, x.wakes, x.chars];
      return `  ${`${x.id.padEnd(10)}${when(x.at)}`.padEnd(28)}${cells.map((v) => n(v).padStart(10)).join("")}`;
    }),
  );
  if (sessions.length > shown.length) out.push(`  +${sessions.length - shown.length} earlier`);
  return out;
};

export const stats = (io: Io): number => {
  const here = findRepo(io.cwd);
  const key = here === null ? null : repoKey(here.commonDir);
  const dirs = dataDirs(io).map((d) => join(d.root, "repos"));
  const keys = new Set(dirs.flatMap((d) => (existsSync(d) ? readdirSync(d) : [])));
  const of = (k: string): Line[] => dirs.flatMap((d) => read(join(d, k)));
  if (key !== null) {
    io.out("Crewlatch in this repo, on this machine");
    for (const l of report(of(key))) io.out(l);
    return 0;
  }
  // Outside a repo there is nothing to choose one by, and a repo's key says nothing of where it is.
  const known = [...keys].filter((k) => /^[0-9a-f]{16}$/.test(k)).sort();
  if (known.length === 0) io.out("Nothing has been measured on this machine yet.");
  for (const k of known) {
    io.out(`Crewlatch in repo ${k}`);
    for (const l of report(of(k))) io.out(l);
    io.out("");
  }
  return 0;
};
