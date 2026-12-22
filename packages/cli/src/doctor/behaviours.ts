// SPDX-License-Identifier: Apache-2.0
// The undocumented Claude Code behaviours Crewlatch stands on: what each one
// protects, and how doctor decides whether this version still has it.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { type Behaviour, DataDir, type Verdict } from "../../../local/src/data.js";
import type { Io } from "../io.js";
import type { Outcome } from "../probe/probe.js";

export const ABOUT: Readonly<
  Record<Behaviour, { title: string; broken: string[]; fix: string[]; byHand: string }>
> = {
  u1: {
    title: "Hooks can reach Crewlatch's hidden tool",
    broken: [
      "EDITS ARE NOT BEING CHECKED. Your agent can overwrite files that another",
      "agent has leased, and pushes to protected branches aren't stopped.",
    ],
    fix: [
      "1. Run: crewlatch doctor --list-hook",
      "   It shows the tool openly, which is the documented way to call it.",
      "2. Restart Claude Code, then run crewlatch doctor again.",
      "If it still fails, go back to a Claude Code version that passed.",
    ],
    byHand:
      "Ask Claude to run `git push --force` in this repo. Crewlatch must block it, by name. If it runs or only asks for permission, this is broken.",
  },
  u2: {
    title: "Hooks run when you /resume inside a session",
    broken: [
      "AFTER /resume, CREWLATCH THINKS IT IS STILL THE PREVIOUS AGENT until your",
      "next prompt, and Claude doesn't get the resumed agent's room context.",
    ],
    fix: [
      "Don't switch sessions with /resume. Exit, then run: claude --resume <id>",
      "Crewlatch corrects itself at the next prompt, so leases stay right after that.",
    ],
    byHand:
      "Type /resume in a session, pick another one, and ask Claude which Crewlatch agent it is before anything else. It must name the resumed session's agent.",
  },
  u3: {
    title: "Claude Code itself starts Crewlatch's server",
    broken: [
      "CREWLATCH CAN'T MATCH ITS SERVER TO YOUR SESSION AT LAUNCH. Edits are still",
      "checked once you send a prompt, but the agent is offline until then, and a",
      "crashed server or a broken /resume may go unnoticed.",
    ],
    fix: [
      "Update Crewlatch. Until then, look at /mcp now and then: plugin:crewlatch:crewlatch",
      "must say connected.",
    ],
    byHand:
      "Start Claude Code in this repo and, before typing anything, run `crewlatch doctor` in another terminal. It must list that session as running.",
  },
  u4: {
    title: "An urgent message can wake an idle session",
    broken: [
      "URGENT MESSAGES DON'T WAKE AN IDLE AGENT. They wait until you write to it.",
      "Edits are still checked, and a busy agent still hears urgent messages.",
    ],
    fix: [
      "Look in on idle sessions yourself when a teammate needs an answer. If that",
      "matters to you, go back to a Claude Code version that passed.",
    ],
    byHand:
      "Leave a session idle after a turn, then have a teammate run: crewlatch say --urgent hello. The session must start a turn by itself and mention the message.",
  },
};

const CompatSchema = z.object({
  /** Claude Code version, then platform, then the day the contract tests passed there. */
  passed: z.record(z.string(), z.record(z.string(), z.string())),
});
export type Compat = z.output<typeof CompatSchema>;

export const readCompat = (pluginRoot: string): Compat => {
  try {
    return CompatSchema.parse(JSON.parse(readFileSync(join(pluginRoot, "compat.json"), "utf8")));
  } catch {
    return { passed: {} };
  }
};
export const passedOn = (c: Compat, version: string, platform: string): string | null => {
  const v = Object.hasOwn(c.passed, version) ? c.passed[version] : undefined;
  return v !== undefined && Object.hasOwn(v, platform) ? (v[platform] ?? null) : null;
};

/** Every place this user's sessions keep Crewlatch state: one per marketplace, plus --plugin-dir. */
export const dataDirs = (io: Io): DataDir[] => {
  const parent = join(io.env.CLAUDE_CONFIG_DIR || join(homeOf(io), ".claude"), "plugins", "data");
  const own = join(homeOf(io), ".crewlatch", "data");
  const names = existsSync(parent) ? readdirSync(parent) : [];
  return [
    ...names.filter((n) => /^crewlatch(-|$)/.test(n)).map((n) => join(parent, n)),
    ...(existsSync(own) ? [own] : []),
  ].map((d) => new DataDir(d));
};
export const homeOf = (io: Io): string => io.env.HOME || io.env.USERPROFILE || homedir();

/** The newest failure if there is any, otherwise the newest success. */
export const recorded = (dirs: DataDir[], version: string, b: Behaviour): Verdict | null => {
  const all = dirs.flatMap((d) => d.readVerdict(version, b) ?? []).sort((x, y) => y.at - x.at);
  return all.find((v) => v.verdict === "broken") ?? all[0] ?? null;
};

export type Known =
  | { kind: "pass"; detail: string }
  /** Nothing to go on, or a failure on record: only a fresh probe can settle it. */
  | { kind: "probe"; failedAt: Verdict | null };

/** What is known without running anything. A failure on record beats every reason to trust. */
export const known = (o: {
  behaviour: Behaviour;
  version: string;
  platform: string;
  compat: Compat;
  dirs: DataDir[];
}): Known => {
  const v = recorded(o.dirs, o.version, o.behaviour);
  if (v?.verdict === "broken") return { kind: "probe", failedAt: v };
  const day = passedOn(o.compat, o.version, o.platform);
  if (day !== null)
    return { kind: "pass", detail: `contract tests passed on this version (${day})` };
  if (v !== null) {
    const how = v.by === "probe" ? "an earlier check passed" : "seen working in your own sessions";
    return { kind: "pass", detail: `${how} on this version` };
  }
  return { kind: "probe", failedAt: null };
};

/** The verdict after a probe. A probe that couldn't run never clears a failure on record. */
export const settle = (failedAt: Verdict | null, probed: Outcome): Outcome => {
  if (probed.result !== "not_checked" || failedAt === null) return probed;
  const day = new Date(failedAt.at).toISOString().slice(0, 10);
  const where = failedAt.by === "probe" ? "an earlier check" : "one of your own sessions";
  return {
    result: "fail",
    detail: `it failed in ${where} on ${day}, and couldn't be checked again`,
  };
};
