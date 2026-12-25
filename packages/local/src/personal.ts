// SPDX-License-Identifier: Apache-2.0
// The `crewlatch` commands that act for the person: they speak in the person's
// name, let someone in, or decide what everyone's agents may work on. Claude
// may run one only in a turn that the person began by typing it (ADR 0013).
// Like the push guard, this reads the command line. It isn't a sandbox: scripts
// and aliases go unseen.
import { splitCommands, unwrap } from "./push-guard.js";

export type Personal =
  | "say"
  | "invite"
  | "pause"
  | "resume"
  | "tasks import"
  | "tasks import --approve"
  | "tasks cancel"
  | "tasks publish"
  | "guard uninstall"
  | "members remove";

/**
 * What Claude may not start even if the person asks for it by typing: a way into
 * the room or out of it, an approval of commands that run on everyone's machines
 * (A20), and an end to the guard. These are for the person's own terminal.
 */
const NEVER: ReadonlySet<Personal> = new Set([
  "invite",
  "tasks publish",
  "guard uninstall",
  "members remove",
]);

/** What `crewlatch` would do with these arguments, if that's a person's to start. */
const personal = (given: readonly string[]): Personal | null => {
  const args = given[0] === "--" ? given.slice(1) : given; // `npm exec crewlatch -- say hi`
  const [a] = args;
  if (args.includes("--help")) return null; // which is then all it does
  if (a === "say" || a === "invite" || a === "pause" || a === "resume") return a;
  const sub = args.slice(1).find((w) => !w.startsWith("-"));
  if (a === "guard") return sub === "uninstall" ? "guard uninstall" : null;
  if (a === "members") return sub === "remove" ? "members remove" : null;
  if (a !== "tasks") return null;
  if (sub === "publish") return "tasks publish";
  if (sub === "import")
    return args.includes("--approve") ? "tasks import --approve" : "tasks import";
  return sub === "cancel" ? "tasks cancel" : null;
};

/** Also as npm takes it: with a version or a branch, from a repo, by another name, in a file. */
const CLI =
  /(?:^|[/\\:])crewlatch(?:\.(?:cmd|js|mjs|ps1))?(?:[@#].*)?$|crewlatch[^/\\]*\.tgz$|crewlatch.*[/\\]cli\.js$/i;
/** Commands that only mention it. Anything else with the CLI among its words may run it. */
const TALK_ABOUT = /^(?:echo|printf|git|gh|grep|egrep|rg|man|which|type)$/;

/** Commands that run a line they are given: in another terminal, on another machine, or by `-c`. */
const LAUNCHER =
  /^(?:npx|npm|pnpm|yarn|bunx|tmux|screen|script|osascript|expect|watch|ssh|xterm|konsole|kitty|alacritty|wezterm|gnome-terminal|wt)$/;

const CLAUDE = /(?:^|\/)claude(?:\.(?:cmd|exe|ps1))?$/i;

/** The personal commands that a shell command line runs. `within`: it was an argument of another. */
export const personalCommands = (line: string, within = false): Personal[] => {
  if (!/crewlatch/i.test(line)) return [];
  const found = new Set<Personal>();
  // PowerShell's paths: to it, a backslash before a name is part of the path.
  for (const step of splitCommands(line.replace(/\\(?=[\w.])/g, "/"))) {
    if (typeof step === "string") continue;
    const words = unwrap(step);
    const program = /[^/\\]*$/.exec(words[0] ?? "")?.[0].replace(/\.exe$/i, "") ?? "";
    if (TALK_ABOUT.test(program)) continue;
    if (within || LAUNCHER.test(program)) {
      for (const w of words) {
        if (/\s/.test(w) && w !== line) for (const p of personalCommands(w, true)) found.add(p);
      }
    }
    // Another Claude would take what we give it for something a person typed.
    if (CLAUDE.test(words[0] ?? "")) for (const p of words.flatMap(typedCommands)) found.add(p);
    words.forEach((w, i) => {
      // A name only the shell knows, or our script by its bare name, in a line that mentions us.
      const ours = CLI.test(w) || (i === 0 && w.includes("$")) || /^(?:\.[/\\])?cli\.js$/.test(w);
      const p = ours ? personal(words.slice(i + 1)) : null;
      if (p !== null) found.add(p);
    });
  }
  return [...found];
};

/** Our slash commands. Without the plugin's name, /tasks and /resume are Claude Code's own. */
const TYPED = /^\s*\/(?:(?:crewlatch:)?(say|pause)|crewlatch:(resume|tasks))(?=\s|$)([^\n]*)/;

/** What the person allowed by typing `text`. An import they didn't approve isn't approved. */
export const typedCommands = (text: string): Personal[] => {
  const m = TYPED.exec(text);
  if (m === null) return [];
  const args = (m[3] ?? "").split(/\s+/).filter((w) => w !== "");
  const p = personal([m[1] ?? m[2] ?? "", ...args]);
  if (p === null || NEVER.has(p)) return [];
  return p === "tasks import --approve" ? ["tasks import", p] : [p];
};
