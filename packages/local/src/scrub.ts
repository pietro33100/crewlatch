// SPDX-License-Identifier: Apache-2.0
// The last check before a command leaves this machine (DESIGN §12): refuses
// anything that looks like a local path, the home directory, the token, or a
// dump of environment variables. It errs towards refusing, and the caller asks
// the model to rephrase with repo-relative paths.

export interface ScrubContext {
  home: string;
  /** The repo's location on disk, if known. */
  root: string | null;
  token: string;
}

// The lookbehinds keep URLs and routes (`example.com/home/x`, `/api/users`) out of it.
const PATTERNS: readonly RegExp[] = [
  /(?<![\w.:/@-])\/(?:Users|home|private|tmp|var|etc|opt|usr|mnt|root|Volumes)\//,
  /(?<![A-Za-z0-9])[A-Za-z]:[\\/](?!\/)/, // C:\ or C:/, but not https://
  /(?<![\\\w])\\\\[\w.$-]+\\[\w$]/, // \\server\share
  /file:\/\//i,
  /\$HOME\b|\$\{HOME\}|%(?:USERPROFILE|HOMEPATH|APPDATA|LOCALAPPDATA)%|\$env:/i,
  /(?<![\w/.~])~\/[\w.]/,
  /(?:^[ \t]*(?:export[ \t]+)?[A-Z][A-Z0-9_]*=.*(?:\r?\n|$)){3}/m,
];

/** Returns a check that is true when a value (at any depth, keys included) must not be sent. */
export const makeScrubber = (ctx: ScrubContext): ((value: unknown) => boolean) => {
  const slashes = (s: string): string => s.replaceAll("\\", "/").toLowerCase();
  // Too short to mean anything (a home of `/`): matching it would refuse everything.
  const places = [ctx.home, ctx.root ?? ""].map(slashes).filter((p) => p.length >= 4);
  const token = ctx.token.length >= 8 ? ctx.token : null;

  const leaks = (s: string): boolean => {
    if (token !== null && s.includes(token)) return true;
    const flat = slashes(s);
    return places.some((p) => flat.includes(p)) || PATTERNS.some((re) => re.test(s));
  };

  return (value) => {
    const todo: unknown[] = [value];
    while (todo.length > 0) {
      const v = todo.pop();
      if (typeof v === "string") {
        if (leaks(v)) return true;
      } else if (Array.isArray(v)) {
        for (const x of v) todo.push(x);
      } else if (v !== null && typeof v === "object") {
        for (const [k, x] of Object.entries(v)) todo.push(k, x);
      }
    }
    return false;
  };
};
