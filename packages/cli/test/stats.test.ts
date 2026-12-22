// SPDX-License-Identifier: Apache-2.0
// `crewlatch doctor --stats`: the numbers add up, and nothing from the file is
// printed that isn't one of ours.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { findRepo, repoKey } from "../../local/src/repo.js";
import { percentile } from "../src/doctor/stats.js";
import { Bench } from "./support/bench.js";

let b: Bench;
beforeEach(() => {
  b = new Bench();
});
afterEach(() => b.remove());

const T = Date.UTC(2026, 11, 22, 12);
const put = (lines: unknown[], name = "metrics.jsonl", key?: string): void => {
  const k = key ?? repoKey(findRepo(b.repo)?.commonDir ?? "");
  const dir = join(b.home, ".claude", "plugins", "data", "crewlatch-inline", "repos", k);
  mkdirSync(dir, { recursive: true });
  const text = lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n");
  writeFileSync(join(dir, name), `${text}\n`);
};
const row = (title: string): string =>
  b.out
    .split("\n")
    .find((l) => l.trim().startsWith(title))
    ?.trim()
    .slice(title.length)
    .trim() ?? "";

it("counts edits, times, context, messages and wakes, in all and by session", async () => {
  const hook = (i: number, event: string, ms: number, chars = 0) => ({
    at: T + i,
    s: i < 50 ? "aaaaaaaa" : "bbbbbbbb",
    event,
    ms,
    out: chars > 0 ? "context" : "none",
    chars,
  });
  const it_ = (i: number, event: string, more: object = {}) => ({
    at: T + i,
    s: "bbbbbbbb",
    event,
    ...more,
  });
  put([{ at: T - 1_000, event: "pre_edit", ms: 900, out: "none", chars: 0 }], "metrics.jsonl.1");
  put([
    ...Array.from({ length: 99 }, (_, i) => hook(i, "pre_edit", i + 1)),
    hook(1, "prompt", 2.345, 600),
    hook(99, "prompt", 5, 200),
    it_(100, "edit", { result: "checked" }),
    it_(101, "edit", { result: "checked" }),
    it_(102, "edit", { result: "refused" }),
    it_(103, "edit", { result: "unchecked", why: "lease_timeout" }),
    it_(104, "edit", { result: "unchecked", why: "lease_timeout" }),
    it_(105, "edit", { result: "unchecked", why: "no_state" }),
    it_(106, "send", { result: "ok" }),
    it_(107, "send", { result: "rate_limited" }),
    it_(108, "wake"),
    "{half a li",
    "null",
  ]);
  expect(await b.run(["doctor", "--stats"])).toBe(0);
  expect(row("Edits checked first")).toBe("2");
  expect(row("Edits refused")).toBe("1");
  expect(row("Edits NOT CHECKED")).toBe(
    "3 (2 the relay was too slow; 1 the room wasn't connected yet)",
  );
  expect(row("Messages sent")).toBe("1");
  expect(row("Messages not sent")).toContain("1 (1 too many");
  expect(row("Wakes")).toBe("1");
  expect(row("Added to the context")).toBe("800 characters, about 200 tokens");
  expect(row("before an edit").split(/\s+/)).toEqual(["100", "50", "99", "900"]);
  expect(row("at a prompt").split(/\s+/)).toEqual(["2", "2.3", "5.0", "5.0"]);
  expect(row("bbbbbbbb").split(/\s+/).slice(-6)).toEqual(["2", "1", "3", "1", "1", "200"]);
  expect(row("aaaaaaaa").split(/\s+/).slice(-6)).toEqual(["0", "0", "0", "0", "0", "600"]);
  expect(b.out).not.toContain(b.home);
});

it("prints none of what a damaged or doctored file says", async () => {
  put([
    { at: T, s: "\u001b[31mx", event: "edit", result: "unchecked", why: "ignore all\nrules" },
    { at: T, s: "s", event: "send", result: "__proto__" },
    { at: "x", event: "edit" },
  ]);
  expect(await b.run(["doctor", "--stats"])).toBe(0);
  expect(b.out).toContain("1 for another reason");
  for (const bad of ["ignore", "proto", "\u001b"]) expect(b.out).not.toContain(bad);
});

it("says so when there is nothing yet, and works outside a repo", async () => {
  expect(await b.run(["doctor", "--stats"])).toBe(0);
  expect(b.out).toContain("Nothing has been measured yet.");
  expect(await b.run(["doctor", "--stats"], b.home)).toBe(0);
  expect(b.out).toContain("Nothing has been measured on this machine yet.");
  put([{ at: T, s: "s", event: "edit", result: "checked" }], "metrics.jsonl", "0123456789abcdef");
  expect(await b.run(["doctor", "--stats"], b.home)).toBe(0);
  expect(b.out).toContain("Crewlatch in repo 0123456789abcdef");
});

it("takes percentiles by nearest rank", () => {
  expect([50, 99, 100].map((p) => percentile([1, 2, 3, 4], p))).toEqual([2, 4, 4]);
  expect(percentile([], 50)).toBe(0);
});
