// SPDX-License-Identifier: Apache-2.0
// Finds the git repo a path belongs to and loads Crewlatch's config for it.
// It reads files instead of running git, because the edit gate calls it on
// every edit. Problems are reported by kind and field name only: neither
// file's content is ever echoed, since one holds a token.
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type CrewlatchJson, CrewlatchJsonSchema, IdSchema, NameSchema } from "@crewlatch/core";
import { z } from "zod";

export const CONFIG_FILE = ".crewlatch.json";
const MAX_FILE = 256 * 1024;
const MAX_LINKS = 40;

export interface RepoRoot {
  /** The working tree's top directory, as a real path. */
  root: string;
  /** This worktree's own git directory (its HEAD), as a real path. */
  gitDir: string;
  /** Shared by the main checkout and its linked worktrees, as a real path. */
  commonDir: string;
}

const lstat = (p: string): Stats | undefined => {
  try {
    return lstatSync(p, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
};

const isDir = (p: string): boolean => {
  try {
    return statSync(p, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
};

/**
 * The real path that writing to `path` would change: symlinks followed, and
 * for something that doesn't exist yet, its nearest existing directory's real
 * path plus the rest. Null for a symlink loop or an unreadable directory.
 */
export const realTarget = (path: string): string | null => {
  let cur = resolve(path);
  for (let hop = 0; hop < MAX_LINKS; hop++) {
    try {
      return realpathSync.native(cur);
    } catch {
      // Something on the way is missing or a dangling link: find the first such part.
    }
    let at = cur;
    const tail: string[] = [];
    while (lstat(at) === undefined) {
      const up = dirname(at);
      if (up === at) return null;
      tail.unshift(basename(at));
      at = up;
    }
    try {
      if (lstat(at)?.isSymbolicLink() === true) {
        cur = join(resolve(realpathSync.native(dirname(at)), readlinkSync(at)), ...tail);
      } else {
        return join(realpathSync.native(at), ...tail);
      }
    } catch {
      return null;
    }
  }
  return null;
};

/** Reads a one-line pointer file (`.git` in a worktree, or `commondir`), resolved against `base`. */
const pointer = (file: string, base: string, prefix: string): string | null => {
  try {
    const text = readFileSync(file, "utf8").trim();
    if (!text.startsWith(prefix)) return null;
    return realpathSync.native(resolve(base, text.slice(prefix.length).trim()));
  } catch {
    return null;
  }
};

/** The repo containing `start` (which needn't exist yet), as `git rev-parse` would find it. */
export const findRepo = (start: string): RepoRoot | null => {
  let dir = realTarget(start);
  while (dir !== null) {
    const dotGit = join(dir, ".git");
    const st = lstat(dotGit);
    if (st !== undefined) {
      const isFile = st.isFile();
      const gitDir = isFile ? pointer(dotGit, dir, "gitdir:") : realTarget(dotGit);
      // Like git: a broken .git file is an error, but a .git directory that
      // isn't a repo is skipped.
      if (isFile && gitDir === null) return null;
      if (gitDir !== null && lstat(join(gitDir, "HEAD")) !== undefined) {
        const linked = lstat(join(gitDir, "commondir")) !== undefined;
        const commonDir = linked ? pointer(join(gitDir, "commondir"), gitDir, "") : gitDir;
        return commonDir === null || !isDir(commonDir) ? null : { root: dir, gitDir, commonDir };
      }
      if (isFile) return null;
    }
    const up = dirname(dir);
    dir = up === dir ? null : up;
  }
  return null;
};

/** Names this repo's folder in the plugin's data directory. Local only; never sent. */
export const repoKey = (commonDir: string): string =>
  createHash("sha256").update(commonDir).digest("hex").slice(0, 16);

// ----------------------------------------------------------- credentials

export const CredentialsSchema = z.strictObject({
  relay_url: z.string().min(1).max(300),
  room: IdSchema,
  member_id: IdSchema,
  token: z.string().min(1).max(200),
  /** Chosen by the human at join; never the hostname (DESIGN §6). */
  machine_label: NameSchema,
});
export type Credentials = z.output<typeof CredentialsSchema>;

/** Inside the git directory, so it can't be committed and every worktree shares it. */
export const credentialsPath = (commonDir: string): string =>
  join(commonDir, "crewlatch", "credentials.json");

/** Writes a file that only this user can read, replacing any old one in one step. */
export const writePrivate = (path: string, text: string | Uint8Array, mode = 0o600): void => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700); // it may have existed with a wider mode
  const tmp = `${path}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, { mode, flag: "wx" });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
};

/** Mode 0600. On Windows, where that means nothing, the CLI also sets an ACL. */
export const writeCredentials = (commonDir: string, creds: Credentials): void =>
  writePrivate(
    credentialsPath(commonDir),
    `${JSON.stringify(CredentialsSchema.parse(creds), null, 2)}\n`,
  );

// ---------------------------------------------------------------- loading

export type LoadedRepo =
  /** Not a git repo, or no .crewlatch.json: Crewlatch stays silent. */
  | { kind: "unconfigured" }
  | { kind: "invalid_config"; repo: RepoRoot; fields: string[] }
  | { kind: "not_joined"; repo: RepoRoot; config: CrewlatchJson }
  | { kind: "invalid_credentials"; repo: RepoRoot; config: CrewlatchJson; fields: string[] }
  /** The committed relay or room isn't the one this token is for: never connect. */
  | { kind: "mismatch"; repo: RepoRoot; config: CrewlatchJson }
  | { kind: "ready"; repo: RepoRoot; config: CrewlatchJson; creds: Credentials };

type FileRead<T> = { kind: "none" } | { kind: "bad"; fields: string[] } | { kind: "ok"; value: T };

const readJson = <S extends z.ZodObject>(path: string, schema: S): FileRead<z.output<S>> => {
  let raw: unknown;
  try {
    const st = statSync(path, { throwIfNoEntry: false });
    if (st === undefined) return { kind: "none" };
    if (!st.isFile() || st.size > MAX_FILE) return { kind: "bad", fields: [] };
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { kind: "bad", fields: [] };
  }
  const r = schema.safeParse(raw);
  if (r.success) return { kind: "ok", value: r.data };
  // Only names this schema defines: an unknown key is the file's own text.
  const known = new Set(Object.keys(schema.shape));
  const fields = new Set(r.error.issues.map((i) => String(i.path[0])).filter((f) => known.has(f)));
  return { kind: "bad", fields: [...fields].sort() };
};

/** Whether two relay addresses are the same place (host case and a trailing `/` don't count). */
export const sameRelay = (a: string, b: string): boolean => {
  const norm = (s: string): string | null => {
    try {
      const u = new URL(s);
      return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
    } catch {
      return null;
    }
  };
  const x = norm(a);
  return x !== null && x === norm(b);
};

/** Everything the local process needs to know about the repo at `cwd`. */
export const loadRepo = (cwd: string): LoadedRepo => {
  const repo = findRepo(cwd);
  if (repo === null) return { kind: "unconfigured" };
  const c = readJson(join(repo.root, CONFIG_FILE), CrewlatchJsonSchema);
  if (c.kind === "none") return { kind: "unconfigured" };
  if (c.kind === "bad") return { kind: "invalid_config", repo, fields: c.fields };
  const config = c.value;
  const k = readJson(credentialsPath(repo.commonDir), CredentialsSchema);
  if (k.kind === "none") return { kind: "not_joined", repo, config };
  if (k.kind === "bad") return { kind: "invalid_credentials", repo, config, fields: k.fields };
  if (!sameRelay(config.relay, k.value.relay_url) || config.room !== k.value.room) {
    return { kind: "mismatch", repo, config };
  }
  return { kind: "ready", repo, config, creds: k.value };
};
