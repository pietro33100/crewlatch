// SPDX-License-Identifier: Apache-2.0
// The last check before a command leaves this machine (DESIGN §12): refuses
// anything that looks like a local path, the home directory, the token, or a
// dump of environment variables. It errs towards refusing, and the caller asks
// the model to rephrase with repo-relative paths. Lease patterns and the like
// are held to a stricter rule instead, so any repo-relative path passes there.
import { normalizePath } from "@crewlatch/core";

export interface ScrubContext {
  home: string;
  /** The repo's location on disk, if known. */
  root: string | null;
  token: string;
}

// The lookbehinds keep URLs and folders (`example.com/home/x`, `app/(group)/home/`) out of it.
const PATTERNS: readonly RegExp[] = [
  /(?<![\w.:/@)\]-])\/(?:Users|home|private|tmp|var|etc|opt|usr|mnt|root|Volumes)\//,
  /(?<![A-Za-z0-9])[A-Za-z]:[\\/](?!\/)/, // C:\ or C:/, but not https://
  /(?<![\\\w])\\\\[\w.$-]+\\[\w$]/, // \\server\share
  /file:\/\//i,
  /\$HOME\b|\$\{HOME\}|%(?:USERPROFILE|HOMEPATH|APPDATA|LOCALAPPDATA)%|\$env:/i,
  /(?<![\w/.~])~\/[\w.]/,
  /(?:^[ \t]*(?:export[ \t]+)?[A-Z][A-Z0-9_]*=.*(?:\r?\n|$)){3}/m,
];

/** Payload fields that hold lists of repo-relative paths, and nothing else. */
const PATH_LISTS: ReadonlySet<string> = new Set([
  "patterns",
  "touches",
  "recent_paths",
  "files",
  "shared_paths",
]);

/** Finds `place` as a path of its own: not `/root` in `app/root.tsx`, nor `/home/ada` in `/home/adam`. */
const mentions = (text: string, place: string): boolean => {
  for (let i = text.indexOf(place); i >= 0; i = text.indexOf(place, i + 1)) {
    const before = i > 0 && /[\w)\]-]/.test(text[i - 1] as string);
    if (!before && !/^(?:[\w-]|\.\w)/.test(text.slice(i + place.length))) return true;
  }
  return false;
};

/** Returns a check that is true when a value (at any depth, keys included) must not be sent. */
export const makeScrubber = (ctx: ScrubContext): ((value: unknown) => boolean) => {
  const slashes = (s: string): string => s.replaceAll("\\", "/").toLowerCase();
  // Too short to mean anything (a home of `/`): matching it would refuse everything.
  const places = [ctx.home, ctx.root ?? ""].map(slashes).filter((p) => p.length >= 4);
  const token = ctx.token.length >= 8 ? ctx.token : null;

  const hasToken = (s: string): boolean => token !== null && s.includes(token);
  const leaks = (s: string): boolean => {
    if (hasToken(s)) return true;
    const flat = slashes(s);
    return places.some((p) => mentions(flat, p)) || PATTERNS.some((re) => re.test(s));
  };
  /** Absolute paths, drive letters and `..` don't normalize, so what does can't point elsewhere. */
  const inRepo = (v: unknown): boolean =>
    typeof v === "string" && !hasToken(v) && normalizePath(v).ok;

  return (value) => {
    const todo: unknown[] = [value];
    while (todo.length > 0) {
      const v = todo.pop();
      if (typeof v === "string") {
        if (leaks(v)) return true;
      } else if (Array.isArray(v)) {
        for (const x of v) todo.push(x);
      } else if (v !== null && typeof v === "object") {
        for (const [k, x] of Object.entries(v)) {
          const paths = PATH_LISTS.has(k) && Array.isArray(x);
          todo.push(k, paths ? x.filter((p) => !inRepo(p)) : x);
        }
      }
    }
    return false;
  };
};
