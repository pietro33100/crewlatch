// SPDX-License-Identifier: Apache-2.0
// Lease patterns (spec §5, ADR 0007, A9). A pattern is an exact repo-relative
// path or a directory prefix written `dir/**`. Paths are always POSIX,
// repo-relative and NFC. Comparison folds case when the room says so.

export type ParseResult = { ok: true; value: string } | { ok: false; reason: string };

const MAX_LEN = 512;
/** Cheap guard against huge inputs before any work; the real limit applies after NFC. */
const MAX_INPUT = MAX_LEN * 4;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]/;
// Glob characters are refused anywhere but a trailing `/**` (ADR 0007).
// Proposed amendment A14 would make `[ ] { }` literal, for route files such as
// `app/[id]/page.tsx`; until it's approved, the ADR's rule applies.
const GLOB = /[*?[\]{}!]/;
const DRIVE = /^[A-Za-z]:/;

const bad = (reason: string): ParseResult => ({ ok: false, reason });

/** Normalizes a repo-relative path: `\` → `/`, no leading `./`, no `//`, NFC. */
export const normalizePath = (input: string): ParseResult => {
  if (typeof input !== "string" || input.length === 0) return bad("empty path");
  if (input.length > MAX_INPUT) return bad("path too long");
  if (CONTROL.test(input)) return bad("control characters in path");
  let s = input.replace(/\\/g, "/");
  if (s.startsWith("/")) return bad("absolute path");
  if (DRIVE.test(s)) return bad("drive letter in path");
  s = s.replace(/\/{2,}/g, "/");
  while (s.startsWith("./")) s = s.slice(2);
  s = s.normalize("NFC");
  if (s === "" || s === ".") return bad("empty path");
  if (s.endsWith("/")) return bad("trailing slash");
  if (s.length > MAX_LEN) return bad("path too long");
  for (const seg of s.split("/")) {
    if (seg === "..") return bad("parent segment in path");
    if (seg === ".") return bad("dot segment in path");
  }
  return { ok: true, value: s };
};

/** Parses a lease pattern: an exact path, or `dir/**`. Any other glob syntax is refused. */
export const parsePattern = (input: string): ParseResult => {
  const r = normalizePath(input);
  if (!r.ok) return r;
  const s = r.value;
  if (s === "**") return bad("a pattern can't cover the whole repo");
  const base = s.endsWith("/**") ? s.slice(0, -3) : s;
  if (GLOB.test(base)) return bad("only exact paths and dir/** are allowed");
  return { ok: true, value: s };
};

export interface MatchOptions {
  caseInsensitive: boolean;
}

interface Split {
  prefix: boolean;
  base: string;
}

const split = (p: string, ci: boolean): Split => {
  const s = ci ? p.toLowerCase() : p;
  return s.endsWith("/**") ? { prefix: true, base: s.slice(0, -3) } : { prefix: false, base: s };
};

const under = (path: string, dir: string): boolean => path.startsWith(`${dir}/`);

/** Spec §5 overlap: exact=exact, prefix covers descendants, prefixes nest. */
export const overlaps = (a: string, b: string, opts: MatchOptions): boolean => {
  const A = split(a, opts.caseInsensitive);
  const B = split(b, opts.caseInsensitive);
  if (!A.prefix && !B.prefix) return A.base === B.base;
  if (A.prefix && !B.prefix) return under(B.base, A.base);
  if (!A.prefix && B.prefix) return under(A.base, B.base);
  return A.base === B.base || under(A.base, B.base) || under(B.base, A.base);
};

/** Whether `pattern` covers the exact `path`. */
export const covers = (pattern: string, path: string, opts: MatchOptions): boolean =>
  overlaps(pattern, path, opts) && !split(path, opts.caseInsensitive).prefix;

/** Whether everything `inner` names lies inside `outer` (used for shared_paths). */
export const within = (inner: string, outer: string, opts: MatchOptions): boolean => {
  const I = split(inner, opts.caseInsensitive);
  const O = split(outer, opts.caseInsensitive);
  if (!O.prefix) return !I.prefix && I.base === O.base;
  return under(I.base, O.base) || (I.prefix && I.base === O.base);
};
