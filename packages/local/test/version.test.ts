// SPDX-License-Identifier: Apache-2.0
// Which of two versions is newer decides whose copy of the git guard stays.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isCheckout, newer } from "../src/version.js";

// Oldest first, as in the examples of semver.org §11, and ours.
const ORDER = [
  "0.0.9",
  "0.1.0-dev",
  "0.1.0-rc.1",
  "0.1.0-rc.1.1",
  "0.1.0-rc.2",
  "0.1.0-rc.10",
  "0.1.0-rc.x",
  "0.1.0",
  "0.1.1",
  "0.2.0",
  "0.10.0",
  "1.0.0-alpha",
  "1.0.0-alpha.1",
  "1.0.0-alpha.beta",
  "1.0.0-beta",
  "1.0.0-beta.2",
  "1.0.0-beta.11",
  "1.0.0-rc.1",
  "1.0.0",
];

describe("newer", () => {
  it("puts versions in semver's order: a release comes after its candidates", async () => {
    const at = fc.integer({ min: 0, max: ORDER.length - 1 });
    await fc.assert(
      fc.property(at, at, (i, j) => {
        expect(newer(ORDER[i] as string, ORDER[j] as string)).toBe(i > j);
      }),
      { numRuns: 1_000 },
    );
  });

  it("takes a build from a checkout for the version it is built from", () => {
    expect(newer("0.1.0+dev", "0.1.0")).toBe(false);
    expect(newer("0.1.0", "0.1.0+dev")).toBe(false);
    expect(newer("0.1.0+dev", "0.1.0-rc.1")).toBe(true);
  });

  it("takes what isn't a version for the oldest", () => {
    for (const odd of ["", "dev", "1.2", "1.2.3.4", "latest", "9".repeat(400)]) {
      expect(newer(odd, "0.0.1")).toBe(false);
      expect(newer("0.0.1", odd)).toBe(true);
      expect(newer(odd, odd)).toBe(false);
    }
  });
});

describe("isCheckout", () => {
  it("tells builds from a checkout from what we publish", () => {
    expect(isCheckout("0.1.0+dev")).toBe(true);
    expect(isCheckout("0.1.0")).toBe(false);
    expect(isCheckout("0.1.0-rc.1")).toBe(false);
  });
});
