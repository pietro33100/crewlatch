// SPDX-License-Identifier: Apache-2.0
// What the command writes in a repo, and who may read it.
import { spawnSync } from "node:child_process";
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
import { Fail, type Io } from "./io.js";

/** Runs git and returns what it printed, or null if it failed. */
export const git = (cwd: string, ...args: string[]): string | null => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : null;
};

/** One of Windows' own tools, by its full path: Git for Windows has a `whoami` of its own. */
const system32 = (exe: string): string =>
  join(process.env.SystemRoot ?? "C:\\Windows", "System32", exe);
const runTool = (exe: string, args: string[]): string | null => {
  // latin1 keeps every byte, whatever code page the tool prints in.
  const r = spawnSync(system32(exe), args, { encoding: "latin1", windowsHide: true });
  return r.status === 0 ? r.stdout : null;
};

export interface WindowsUser {
  /** `host\user`, as `icacls` names them too. */
  name: string;
  sid: string;
}
/** Reads `whoami /user /fo csv /nh`. */
export const parseWhoami = (csv: string): WindowsUser | null => {
  const m = /^"([^"]+)","(S-1-[\d-]+)"/.exec(csv.trim());
  return m === null ? null : { name: m[1] ?? "", sid: m[2] ?? "" };
};
/** Asked of Windows: USERNAME can be missing, or name someone else. */
const windowsUser = (): WindowsUser | null =>
  parseWhoami(runTool("whoami.exe", ["/user", "/fo", "csv", "/nh"]) ?? "");

/** Whether what `icacls <path>` printed gives access to `user` alone. Null if it can't be told. */
export const onlyFor = (acl: string, path: string, user: WindowsUser): boolean | null => {
  // One "<who>:(<rights>)" per entry, the first after the path itself.
  const who = acl
    .replace(path, "")
    .split(/\r?\n/)
    .flatMap((l) => /^\s*(.+?):\(/.exec(l)?.[1]?.toLowerCase() ?? []);
  if (who.length === 0) return null;
  const me = user.name.toLowerCase();
  if (who.every((w) => w === me)) return true;
  // The two tools may write an accent or its capital differently: that's no proof of a leak.
  const plain = /^[\x20-\x7e]+$/;
  return plain.test(me) || who.some((w) => w !== me && plain.test(w)) ? false : null;
};

/**
 * Mode 0600 means nothing on Windows, so there the folder gets an access list
 * with only this user, before the token is written into it. If that can't be
 * done, no token is written.
 */
export const saveCredentials = (io: Io, repo: RepoRoot, creds: Credentials): void => {
  if (io.platform === "win32") {
    const dir = dirname(credentialsPath(repo.commonDir));
    mkdirSync(dir, { recursive: true });
    const user = windowsUser();
    const grant = `*${user?.sid}:(OI)(CI)F`;
    if (
      user === null ||
      runTool("icacls.exe", [dir, "/inheritance:r", "/grant:r", grant]) === null
    ) {
      throw new Fail("couldn't make a folder only you can read, so your token wasn't saved");
    }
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
  const user = windowsUser();
  const acl = runTool("icacls.exe", [path]);
  return user === null || acl === null ? null : onlyFor(acl, path, user);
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
