// SPDX-License-Identifier: Apache-2.0
// `crewlatch doctor`: is this machine really protecting edits? Exit code 0
// means every check passed, 1 that something is broken, 2 that something
// important couldn't be checked, which is never shown as a pass.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { unknownSettings } from "@crewlatch/core";
import type { Behaviour } from "../../../local/src/data.js";
import { BEHAVIOURS } from "../../../local/src/data.js";
import { clean, safeName } from "../../../local/src/render.js";
import { CONFIG_FILE, loadRepo } from "../../../local/src/repo.js";
import { MIN_NODE, nodeIsOldEnough, processAlive, setupLine } from "../../../local/src/shim.js";
import { isCheckout, newer } from "../../../local/src/version.js";
import { findClaude, MIN_CLAUDE } from "../claude.js";
import { forPerson, typed } from "../command.js";
import { credentialsArePrivate, readSettings } from "../files.js";
import { type GuardState, guardState } from "../guard/install.js";
import { Fail, type Io } from "../io.js";
import { type Installed, installedPlugin, PLUGIN_ID } from "../plugin.js";
import {
  type Outcome,
  type ProbeOptions,
  probeHooks,
  probeResume,
  probeWake,
} from "../probe/probe.js";
import { claudeVersion } from "../probe/sandbox.js";
import { asMember } from "../relay.js";
import { ABOUT, dataDirs, homeOf, type Known, known, readCompat, settle } from "./behaviours.js";

type Status = "ok" | "fail" | "not_checked" | "note";
interface Line {
  status: Status;
  text: string;
  fix?: string;
}

export interface DoctorOptions {
  /** true or false turns the U1 fallback on or off; undefined leaves it. */
  listHook: boolean | undefined;
  /** Probe even what is already known. */
  probe: boolean;
}
/** Replaced in tests, which don't have a Claude Code. */
export interface DoctorDeps {
  findClaude: typeof findClaude;
  claudeVersion: typeof claudeVersion;
  probeHooks: typeof probeHooks;
  probeResume: typeof probeResume;
  probeWake: typeof probeWake;
  managedDir: string;
  node: string;
}

const managedDir = (platform: NodeJS.Platform): string =>
  platform === "darwin"
    ? "/Library/Application Support/ClaudeCode"
    : platform === "win32"
      ? "C:\\Program Files\\ClaudeCode"
      : "/etc/claude-code";

export const doctor = async (
  io: Io,
  o: DoctorOptions,
  deps: DoctorDeps = {
    findClaude,
    claudeVersion,
    probeHooks,
    probeResume,
    probeWake,
    managedDir: managedDir(io.platform),
    node: process.version,
  },
): Promise<number> => {
  const secrets: string[] = [];
  const say = (text: string): void => io.out(redact(text, homeOf(io), secrets));
  const statuses: Status[] = [];
  const line = (l: Line): void => {
    statuses.push(l.status);
    const tag = { ok: "ok   ", fail: "FAIL ", not_checked: "?    ", note: "-    " }[l.status];
    say(`  ${tag}${l.text}`);
    if (l.fix !== undefined) say(`       Fix: ${l.fix}`);
  };

  const dirs = dataDirs(io);
  if (o.listHook !== undefined) {
    if (dirs.length === 0) {
      throw new Fail("start Claude Code with the Crewlatch plugin once first, then run this again");
    }
    for (const d of dirs) d.setListHook(o.listHook);
  }

  say("Crewlatch doctor");
  const claude = deps.findClaude(io.env, io.platform);
  const version = claude === null ? null : deps.claudeVersion(claude);
  // Everything slow comes first, so that bad news can open the report.
  const [results, repo, plugin] = await Promise.all([
    behaviours(io, o, deps, { claude, version, say }),
    repoLines(io, secrets),
    claude === null ? null : askForPlugin(io),
  ]);
  const failed = results.filter(([, r]) => r.result === "fail").map(([b]) => b);
  if (failed.length > 0) banner(failed, say);
  say("");
  line(
    nodeIsOldEnough(deps.node)
      ? { status: "ok", text: `Node ${deps.node.replace(/^v/, "")}` }
      : {
          status: "fail",
          text: `Node ${deps.node.replace(/^v/, "")} is too old`,
          fix: `install Node ${MIN_NODE} or newer`,
        },
  );
  if (version === null) {
    line({ status: "fail", text: "Claude Code wasn't found", fix: "put `claude` on your PATH" });
  } else if (!nodeIsOldEnough(version, MIN_CLAUDE)) {
    line({
      status: "fail",
      text: `Claude Code ${version} is too old for Crewlatch`,
      fix: `claude update (${MIN_CLAUDE} or newer)`,
    });
  } else line({ status: "ok", text: `Claude Code ${version}` });

  for (const l of hookSettings(io, deps.managedDir)) line(l);
  for (const l of repo) line(l);
  const sessions = running(dirs);
  for (const l of pluginLines(io, plugin, sessions > 0)) line(l);
  line(sessionLine(sessions));

  say("");
  say("Claude Code behaviour that Crewlatch relies on, and that isn't documented:");
  for (const [b, r] of results) {
    statuses.push(r.result === "pass" ? "ok" : r.result === "fail" ? "fail" : "not_checked");
    block(b, r, say);
  }

  say("");
  if (failed.length > 0) banner(failed, say);
  const code = statuses.includes("fail") ? 1 : statuses.includes("not_checked") ? 2 : 0;
  say(
    code === 0
      ? "All good."
      : code === 1
        ? "Something is broken: see FAIL above."
        : "Nothing is known to be broken, but NOT everything could be checked: see above.",
  );
  return code;
};

const RULE = "=".repeat(78);
const banner = (failed: Behaviour[], say: (s: string) => void): void => {
  say(RULE);
  say("  CREWLATCH IS NOT WORKING PROPERLY WITH THIS CLAUDE CODE");
  for (const b of failed) for (const l of ABOUT[b].broken) say(`  ${l}`);
  say(RULE);
};

const block = (b: Behaviour, r: Outcome, say: (s: string) => void): void => {
  const a = ABOUT[b];
  const id = b.toUpperCase();
  say("");
  if (r.result === "pass") {
    say(`  PASS  ${id}  ${a.title}`);
    say(`        ${r.detail}`);
    return;
  }
  if (r.result === "not_checked") {
    say(`  NOT CHECKED  ${id}  ${a.title}`);
    say(`        ${r.detail}`);
    say(`        By hand: ${a.byHand}`);
    return;
  }
  say(RULE);
  say(`  FAIL  ${id}  ${a.title}`);
  say(`        ${r.detail}`);
  say("");
  for (const l of a.broken) say(`  ${l}`);
  say("");
  say("  How to fix it:");
  for (const l of a.fix) say(`  ${l}`);
  say(RULE);
};

const behaviours = async (
  io: Io,
  o: DoctorOptions,
  deps: DoctorDeps,
  c: { claude: string | null; version: string | null; say: (s: string) => void },
): Promise<Array<[Behaviour, Outcome]>> => {
  const { claude, version } = c;
  if (claude === null || version === null) {
    const r: Outcome = { result: "not_checked", detail: "there's no Claude Code to check" };
    return BEHAVIOURS.map((b) => [b, r]);
  }
  const dirs = dataDirs(io);
  const listHook = dirs.some((d) => d.listHook);
  const compat = readCompat(io.pluginRoot);
  const know = (behaviour: Behaviour): Known => {
    const k = known({ behaviour, version, platform: io.platform, compat, dirs });
    // The fallback is a different path, which only a probe has evidence for.
    if (k.kind === "pass" && (o.probe || (behaviour === "u1" && listHook))) {
      return { kind: "probe", failedAt: null };
    }
    return k;
  };
  const k = { u1: know("u1"), u2: know("u2"), u3: know("u3"), u4: know("u4") };
  const options: ProbeOptions = {
    claude,
    plugin: io.pluginRoot,
    env: io.env,
    platform: io.platform,
    listHook,
  };
  if (Object.values(k).some((x) => x.kind === "probe")) {
    c.say("  Trying it out in a throwaway session (local only: no tokens, no login)...");
  }
  const [hooks, resume, wake] = await Promise.all([
    k.u1.kind === "probe" || k.u3.kind === "probe" ? deps.probeHooks(options) : null,
    k.u2.kind === "probe" ? deps.probeResume(options) : null,
    k.u4.kind === "probe" ? deps.probeWake(options) : null,
  ]);
  const probed: Record<Behaviour, Outcome | null> = {
    u1: hooks?.u1 ?? null,
    u2: resume,
    u3: hooks?.u3 ?? null,
    u4: wake,
  };
  return BEHAVIOURS.map((b): [Behaviour, Outcome] => {
    const kb = k[b];
    if (kb.kind === "pass") return [b, { result: "pass", detail: kb.detail }];
    const p = probed[b] ?? { result: "not_checked", detail: "the check didn't run" };
    if (p.result !== "not_checked" && !(b === "u1" && listHook)) {
      const verdict = p.result === "pass" ? "ok" : "broken";
      for (const d of dirs) d.noteVerdict(version, b, { verdict, by: "probe" }, Date.now());
    }
    const r = settle(kb.failedAt, p);
    if (r.result === "pass" && kb.failedAt !== null) {
      return [
        b,
        {
          result: "pass",
          detail: `${r.detail}. It had failed in one of your own sessions, so if Claude warns you again, look at /hooks and /mcp there`,
        },
      ];
    }
    const mode = b === "u1" && listHook ? " (with the tool listed openly: --list-hook is on)" : "";
    return [b, { ...r, detail: `${r.detail}${mode}` }];
  });
};

/** Settings that switch hooks off. Policies set by MDM or a server can't be seen from here. */
const hookSettings = (io: Io, managed: string): Line[] => {
  const dropIns = join(managed, "managed-settings.d");
  const managedFiles = [
    join(managed, "managed-settings.json"),
    ...(existsSync(dropIns)
      ? readdirSync(dropIns)
          .filter((n) => n.endsWith(".json") && !n.startsWith("."))
          .map((n) => join(dropIns, n))
      : []),
  ];
  const r = loadRepo(io.cwd);
  const root = r.kind === "unconfigured" ? null : r.repo.root;
  const user = join(io.env.CLAUDE_CONFIG_DIR || join(homeOf(io), ".claude"), "settings.json");
  const files = [
    ...managedFiles,
    user,
    ...(root === null
      ? []
      : [join(root, ".claude", "settings.json"), join(root, ".claude", "settings.local.json")]),
  ];
  const lines: Line[] = [];
  for (const f of files) {
    const st = readSettings(f);
    if (st === null) continue;
    const shown = root === null ? f : f.replace(root, ".");
    if (st === "bad") {
      lines.push({ status: "not_checked", text: `${shown} can't be read as JSON` });
      continue;
    }
    if (st.disableAllHooks === true) {
      lines.push({
        status: "fail",
        text: `disableAllHooks is on in ${shown}, so edits aren't checked`,
        fix: "remove that setting",
      });
    }
    if (managedFiles.includes(f) && st.allowManagedHooksOnly === true) {
      lines.push({
        status: "fail",
        text: "your organisation allows only its own hooks (allowManagedHooksOnly), so edits aren't checked",
        fix: "ask your administrator to enable the Crewlatch plugin in managed settings",
      });
    }
  }
  return lines.length > 0 ? lines : [{ status: "ok", text: "No settings file turns hooks off" }];
};

const GUARD: Readonly<Record<GuardState, Line>> = {
  none: {
    status: "note",
    text: "The git guard isn't installed, so nothing looks at commits and pushes in this clone",
  },
  "not run": {
    status: "fail",
    text: "The git guard is installed, but git doesn't run it",
  },
  unknown: {
    status: "not_checked",
    text: "Couldn't tell whether git runs the git guard: this git is too old to be asked",
  },
  old: {
    status: "note",
    text: "The git guard is a copy from another version of the plugin",
  },
  ok: { status: "ok", text: "Git runs the guard before commits and pushes" },
};

const repoLines = async (io: Io, secrets: string[]): Promise<Line[]> => {
  const r = loadRepo(io.cwd);
  if (r.kind === "unconfigured") {
    return [
      { status: "note", text: "This folder has no .crewlatch.json, so Crewlatch is off here" },
    ];
  }
  if (r.kind !== "ready") {
    const text = (setupLine(r) ?? "").replace(/^\[crewlatch\] /, "");
    return [{ status: "fail", text }];
  }
  const { creds, config, repo } = r;
  secrets.push(creds.token);
  const lines: Line[] = [{ status: "ok", text: `Joined room ${config.room} on ${config.relay}` }];
  const own = credentialsArePrivate(io, repo);
  if (own === false) {
    lines.push({
      status: "fail",
      text: "Other users of this machine can read your Crewlatch credentials",
      fix:
        io.platform === "win32"
          ? "join again with a new invite: crewlatch join <invite code> --replace"
          : `chmod 600 "$(git rev-parse --git-common-dir)/crewlatch/credentials.json"`,
    });
  } else if (own === null) {
    lines.push({ status: "not_checked", text: "Couldn't tell who can read your credentials" });
  } else lines.push({ status: "ok", text: "Only you can read your credentials" });

  const unknown = [...unknownSettings(readSettings(join(repo.root, CONFIG_FILE))).keys()];
  if (unknown.length > 0) {
    lines.push({
      status: "note",
      text: `This version doesn't know these settings in ${CONFIG_FILE}, so they do nothing here: ${clean(unknown.join(", "), 300)}`,
      fix: "correct the name if it's a typo, or else update the plugin",
    });
  }

  const guard = guardState(io, repo);
  const fix = typed(io, "guard install");
  const fine = guard === "ok" || guard === "unknown";
  lines.push(fine ? GUARD[guard] : { ...GUARD[guard], fix });

  const c = await asMember(io, creds, repo.root, async (m) => m.state);
  if (c.ok) {
    const me = c.value?.members[creds.member_id];
    const as = me === undefined ? "" : ` as ${safeName(me.name)} (${me.role})`;
    lines.push({ status: "ok", text: `The relay answers, and accepts this machine${as}` });
  } else if (c.why === "unreachable") {
    lines.push({
      status: "fail",
      text: "The relay doesn't answer, so new leases can't be taken or seen",
      fix: "check your network, and that the relay is running",
    });
  } else {
    lines.push({
      status: "fail",
      text: `The relay turned this machine away (${c.why})`,
      fix: "ask an admin for a new invite, then: crewlatch join <invite code> --replace",
    });
  }
  return lines;
};

type Asked = Installed | "none" | "didn't say";
/** Null where it doesn't matter: outside a room, and for builds from a checkout. */
const askForPlugin = async (io: Io): Promise<Asked | null> => {
  const r = loadRepo(io.cwd);
  if (r.kind !== "ready" || isCheckout(io.version)) return null;
  return (await installedPlugin(io, r.repo)) ?? "didn't say";
};

const VERSION = /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/;
const pluginLines = (io: Io, p: Asked | null, loaded: boolean): Line[] => {
  if (p === null) return [];
  if (p === "didn't say") {
    return [{ status: "not_checked", text: "Claude Code didn't say which plugins it has" }];
  }
  if (p === "none" || !p.enabled) {
    return [
      {
        status: loaded ? "note" : "fail", // on by --plugin-dir, or by an administrator
        text: `The Crewlatch plugin isn't on in this repo${loaded ? " by your own settings" : ", so nothing checks edits here"}`,
        fix: `${forPerson(io, "join")} (in a terminal; it asks before it changes anything)`,
      },
    ];
  }
  const version = VERSION.test(p.version) ? p.version : "of an unknown version";
  if (p.version === io.version || !VERSION.test(p.version)) {
    return [{ status: "ok", text: `The Crewlatch plugin ${version} is on in this repo` }];
  }
  const scope = /^(?:user|project|local|managed)$/.test(p.scope) ? p.scope : "user";
  return [
    {
      status: "note",
      text: `The plugin is ${version} and this command is ${io.version}`,
      fix: newer(p.version, io.version)
        ? "npx crewlatch@latest"
        : `claude plugin marketplace update crewlatch, then: claude plugin update ${PLUGIN_ID} --scope ${scope}`,
    },
  ];
};

const running = (dirs: ReturnType<typeof dataDirs>): number =>
  dirs.reduce((n, d) => n + d.runs().filter((r) => processAlive(r.pid)).length, 0);

const sessionLine = (n: number): Line => {
  return n > 0
    ? {
        status: "ok",
        text: `${n} running Claude Code ${n === 1 ? "session has" : "sessions have"} Crewlatch loaded`,
      }
    : {
        status: "note",
        text: "No running session has Crewlatch loaded. If you have one open in this repo, the plugin isn't enabled there",
      };
};

/** Output that is safe to paste in an issue: no token, no home directory. */
export const redact = (text: string, home: string, secrets: readonly string[]): string => {
  let s = text;
  for (const x of secrets) if (x !== "") s = s.replaceAll(x, "[token]");
  return home.length > 1 ? s.replaceAll(home, "~") : s;
};
