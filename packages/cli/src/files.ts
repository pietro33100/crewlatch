// SPDX-License-Identifier: Apache-2.0
// What the command writes in a repo, and who may read it.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GIT } from "../../local/src/program.js";
import {
  type Credentials,
  credentialsPath,
  type RepoRoot,
  realTarget,
  writeCredentials,
} from "../../local/src/repo.js";
import { Fail, type Io } from "./io.js";

const runGit = (cwd: string, args: readonly string[]): string | null => {
  const r = spawnSync(GIT, args, { cwd, encoding: "utf8", windowsHide: true });
  return r.status === 0 ? r.stdout : null;
};
/** Runs git and returns what it printed, or null if it failed. */
export const git = (cwd: string, ...args: string[]): string | null =>
  runGit(cwd, args)?.trim() ?? null;
/** A file as committed at `ref`, to the last space. */
export const fileAt = (cwd: string, ref: string, path: string): string | null =>
  runGit(cwd, ["show", `${ref}:${path}`]);

/** One of Windows' own tools, by its full path: Git for Windows has a `whoami` of its own. */
const system32 = (exe: string): string =>
  join(process.env.SystemRoot ?? "C:\\Windows", "System32", exe);
const runTool = (exe: string, args: string[]): string | null => {
  const r = spawnSync(system32(exe), args, { encoding: "utf8", windowsHide: true });
  return r.status === 0 ? r.stdout : null;
};

/** Reads the account id from `whoami /user /fo csv /nh`: a name can be missing, or translated. */
export const parseSid = (csv: string): string | null =>
  /^"[^"]+","(S-1-[\d-]+)"/.exec(csv.trim())?.[1] ?? null;
const windowsSid = (): string | null =>
  parseSid(runTool("whoami.exe", ["/user", "/fo", "csv", "/nh"]) ?? "");

/** The system, the Administrators group and the built-in Administrator: root, in other words. */
const ROOT = ["SY", "BA", "LA", "S-1-5-18", "S-1-5-32-544"];
/**
 * Whether an access list, as Windows writes it down (SDDL), lets in nobody but
 * `sid` and those who can read any file anyway. Null if it can't be told.
 */
export const onlyFor = (sddl: string, sid: string): boolean | null => {
  const list = /D:([^\r\n]*)/.exec(sddl)?.[1];
  if (list === undefined) return null;
  // (type;flags;rights;object;inherited object;who). Types with an A allow, D denies.
  const entries = [...list.matchAll(/\(([A-Z]+);[^;]*;[^;]*;[^;]*;[^;]*;([^;)]+)/g)];
  const who = entries.flatMap(([, type, w]) => (type?.includes("A") === true && w ? [w] : []));
  if (list.includes("NO_ACCESS_CONTROL")) return false; // no list at all: open to everyone
  return who.length === 0 ? null : who.every((w) => w === sid || ROOT.includes(w));
};
/** The access list of a file. `icacls` can only save it to another file. */
export const windowsAcl = (path: string): string | null => {
  const out = join(tmpdir(), `crewlatch-acl-${randomBytes(6).toString("hex")}`);
  try {
    if (runTool("icacls.exe", [path, "/save", out]) === null) return null;
    return readFileSync(out, "utf16le");
  } catch {
    return null;
  } finally {
    rmSync(out, { force: true });
  }
};

/**
 * Mode 0600 means nothing on Windows, so there the folder gets an access list
 * without other people, before the token is written into it. If that can't be
 * done, no token is written.
 */
export const saveCredentials = (io: Io, repo: RepoRoot, creds: Credentials): void => {
  if (io.platform === "win32") {
    const dir = dirname(credentialsPath(repo.commonDir));
    mkdirSync(dir, { recursive: true });
    const sid = windowsSid();
    const grant = `*${sid}:(OI)(CI)F`;
    if (
      sid === null ||
      runTool("icacls.exe", [dir, "/inheritance:r", "/grant:r", grant]) === null
    ) {
      throw new Fail("couldn't make a folder only you can read, so your token wasn't saved");
    }
  }
  writeCredentials(repo.commonDir, creds);
};

/** Whether only this user, and root, can read the credentials. Null if it can't be told. */
export const credentialsArePrivate = (io: Io, repo: RepoRoot): boolean | null => {
  const path = credentialsPath(repo.commonDir);
  if (io.platform !== "win32") {
    const st = statSync(path, { throwIfNoEntry: false });
    return st === undefined ? null : (st.mode & 0o077) === 0;
  }
  const sid = windowsSid();
  const acl = windowsAcl(path);
  return sid === null || acl === null ? null : onlyFor(acl, sid);
};

export const TOOLS_RULE = "mcp__plugin_crewlatch_crewlatch__*";
export const LOCAL_SETTINGS = ".claude/settings.local.json";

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

export const localSettingsTracked = (repo: RepoRoot): boolean =>
  git(repo.root, "ls-files", "--error-unmatch", "--", LOCAL_SETTINGS) !== null;

export type Changed = "done" | "unreadable" | "tracked";

/**
 * Changes this user's own settings for this repo, and keeps the rest of the
 * file, its mode and any link as they are. Never where git would commit it.
 * `change` returns null if the file isn't as Claude Code writes it.
 */
const changeLocal = (repo: RepoRoot, change: (s: Settings) => Settings | null): Changed => {
  const path = join(repo.root, LOCAL_SETTINGS);
  const s = readSettings(path) ?? {};
  const next = s === "bad" ? null : change(s);
  if (next === null) return "unreadable";
  if (localSettingsTracked(repo)) return "tracked";
  if (git(repo.root, "check-ignore", "-q", "--", LOCAL_SETTINGS) === null) {
    const exclude = join(repo.commonDir, "info", "exclude");
    mkdirSync(dirname(exclude), { recursive: true });
    const old = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    appendFileSync(exclude, `${old === "" || old.endsWith("\n") ? "" : "\n"}${LOCAL_SETTINGS}\n`);
  }
  if (next === s) return "done";
  const real = realTarget(path) ?? path; // a link stays a link, and the mode stays what it was
  const mode = (statSync(real, { throwIfNoEntry: false })?.mode ?? 0o644) & 0o777;
  mkdirSync(dirname(real), { recursive: true });
  const tmp = `${real}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, mode);
  renameSync(tmp, real);
  return "done";
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Lets this user's agents call Crewlatch's tools without a prompt each time (A12). */
export const allowTools = (repo: RepoRoot): Changed =>
  changeLocal(repo, (s) => {
    const { permissions: p = {} } = s;
    if (!isRecord(p) || !Array.isArray(p.allow ?? [])) return null;
    if (allowed(s)) return s;
    const allow = [...((p.allow as unknown[] | undefined) ?? []), TOOLS_RULE];
    return { ...s, permissions: { ...p, allow } };
  });

/** Turns a plugin on for this user, in this repo (A21). */
export const enablePlugin = (repo: RepoRoot, id: string): Changed =>
  changeLocal(repo, (s) => {
    const { enabledPlugins: on = {} } = s;
    if (!isRecord(on)) return null;
    return on[id] === true ? s : { ...s, enabledPlugins: { ...on, [id]: true } };
  });
