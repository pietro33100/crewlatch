// SPDX-License-Identifier: Apache-2.0
// This build's version, and which of two is newer: the plugin and the command
// that `npx` fetches can be of different ones.

// Put in by the build (packages/plugin/scripts/build.ts); missing in tests.
declare const __CREWLATCH_VERSION__: string | undefined;

export const VERSION: string =
  typeof __CREWLATCH_VERSION__ === "string" ? __CREWLATCH_VERSION__ : "0.0.0+dev";

/** Built from a checkout of our repo, rather than published. */
export const isCheckout = (version: string): boolean => version.includes("+");

const parse = (v: string): { release: bigint[]; pre: string[] | null } | null => {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([\dA-Za-z.-]+))?(?:\+[\dA-Za-z.-]+)?$/.exec(v);
  if (m === null) return null;
  return {
    release: [m[1], m[2], m[3]].map((n) => BigInt(n as string)),
    pre: m[4]?.split(".") ?? null,
  };
};

const compare = <T>(a: T, b: T): number => (a === b ? 0 : a > b ? 1 : -1);

/** One dot-separated part of a pre-release: numbers by size, and before words. */
const comparePart = (a: string, b: string): number => {
  const [x, y] = [a, b].map((p) => (/^\d+$/.test(p) ? BigInt(p) : null)) as [
    bigint | null,
    bigint | null,
  ];
  if (x !== null && y !== null) return compare(x, y);
  return x === null && y === null ? compare(a, b) : x === null ? 1 : -1;
};

/** By semver's order (§11): a release is newer than its candidates. What isn't a version is oldest. */
export const newer = (a: string, b: string): boolean => {
  const [x, y] = [parse(a), parse(b)];
  if (x === null || y === null) return x !== null;
  for (let i = 0; i < 3; i++) {
    const d = compare(x.release[i], y.release[i]);
    if (d !== 0) return d > 0;
  }
  if (x.pre === null || y.pre === null) return x.pre === null && y.pre !== null;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const [p, q] = [x.pre[i], y.pre[i]];
    if (p === undefined || q === undefined) return q === undefined;
    const d = comparePart(p, q);
    if (d !== 0) return d > 0;
  }
  return false;
};
