// SPDX-License-Identifier: Apache-2.0
// What the command writes in a repo, and who may read it.
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  type Credentials,
  credentialsPath,
  type RepoRoot,
  realTarget,
  writeCredentials,
} from "../../local/src/repo.js";
import type { Io } from "./io.js";

/** Runs git and returns what it printed, or null if it failed. */
export const git = (cwd: string, ...args: string[]): string | null => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : null;
};

const windowsUser = (io: Io): string =>
  io.env.USERDOMAIN === undefined
    ? (io.env.USERNAME ?? "")
    : `${io.env.USERDOMAIN}\\${io.env.USERNAME ?? ""}`;

/**
 * Mode 0600 means nothing on Windows, so there the folder gets an access list
 * with only this user, before the token is written into it.
 */
export const saveCredentials = (io: Io, repo: RepoRoot, creds: Credentials): void => {
  if (io.platform === "win32") {
    const dir = dirname(credentialsPath(repo.commonDir));
    mkdirSync(dir, { recursive: true });
    const grant = `${windowsUser(io)}:(OI)(CI)F`;
    execFileSync("icacls", [dir, "/inheritance:r", "/grant:r", grant], {
      stdio: "ignore",
      windowsHide: true,
    });
  }
  writeCredentials(repo.commonDir, creds);
};

/** Whether only this user can read the credentials. Null if it can't be told. */
export const credentialsArePrivate = (io: Io, repo: RepoRoot): boolean | null => {
  const path = credentialsPath(repo.commonDir);
  if (io.platform !== "win32") {
    const st = statSync(path, { throwIfNoEntry: false });
    return st === undefined ? null : (st.mode & 0o077) === 0;
  }
  const r = spawnSync("icacls", [path], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) return null;
  // One "<who>:(<rights>)" per entry, the first after the path itself.
  const who = r.stdout
    .replace(path, "")
    .split(/\r?\n/)
    .flatMap((l) => /^\s*(.+?):\(/.exec(l)?.[1] ?? []);
  if (who.length === 0) return null;
  return who.every((w) => w.toLowerCase() === windowsUser(io).toLowerCase());
};

export const TOOLS_RULE = "mcp__plugin_crewlatch_crewlatch__*";
const LOCAL_SETTINGS = ".claude/settings.local.json";

type Settings = Record<string, unknown> & { permissions?: { allow?: unknown } };
export const readSettings = (path: string): Settings | null | "bad" => {
  if (!existsSync(path)) return null;
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Settings) : "bad";
  } catch {
    return "bad";
  }
};

const allowed = (s: Settings | null | "bad"): boolean =>
  s !== null &&
  s !== "bad" &&
  Array.isArray(s.permissions?.allow) &&
  s.permissions.allow.includes(TOOLS_RULE);

export const toolsAllowed = (repo: RepoRoot): boolean =>
  allowed(readSettings(join(repo.root, LOCAL_SETTINGS)));

/**
 * Lets this user's agents call Crewlatch's tools without a prompt each time
 * (A12). Only in the per-user settings file, and never where git would commit it.
 */
export const allowTools = (repo: RepoRoot): "done" | "unreadable" | "tracked" => {
  const path = join(repo.root, LOCAL_SETTINGS);
  const s = readSettings(path) ?? {};
  if (s === "bad") return "unreadable";
  const { permissions: p = {} } = s;
  if (typeof p !== "object" || p === null || !Array.isArray(p.allow ?? [])) return "unreadable";
  if (git(repo.root, "ls-files", "--error-unmatch", "--", LOCAL_SETTINGS) !== null) {
    return "tracked";
  }
  if (git(repo.root, "check-ignore", "-q", "--", LOCAL_SETTINGS) === null) {
    const exclude = join(repo.commonDir, "info", "exclude");
    mkdirSync(dirname(exclude), { recursive: true });
    const old = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    appendFileSync(exclude, `${old === "" || old.endsWith("\n") ? "" : "\n"}${LOCAL_SETTINGS}\n`);
  }
  if (allowed(s)) return "done";
  const allow = [...((p.allow as unknown[] | undefined) ?? []), TOOLS_RULE];
  const real = realTarget(path) ?? path; // a link stays a link, and the mode stays what it was
  const mode = (statSync(real, { throwIfNoEntry: false })?.mode ?? 0o644) & 0o777;
  mkdirSync(dirname(real), { recursive: true });
  const tmp = `${real}.${process.pid}.tmp`;
  const text = `${JSON.stringify({ ...s, permissions: { ...p, allow } }, null, 2)}\n`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, mode);
  renameSync(tmp, real);
  return "done";
};
