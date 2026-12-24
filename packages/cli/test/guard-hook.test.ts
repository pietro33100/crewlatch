// SPDX-License-Identifier: Apache-2.0
// What the git guard decides, against the real relay engine. How it gets called
// by git is in guard-install.test.ts.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { VERDICT, writeGuard } from "../../local/src/guard-files.js";
import { findRepo, type RepoRoot } from "../../local/src/repo.js";
import { writeWho } from "../../local/src/who.js";
import { preCommit, prePush } from "../src/guard/hook.js";
import type { Io } from "../src/io.js";
import { git } from "./support/bench.js";
import { INTEGRATION, Landing, type Person } from "./support/landing.js";

let l: Landing;
afterEach(() => l.remove());
const { pass, stop } = VERDICT;

/** As git would call it in `repo`, for a person or from an agent's session. */
const hook = async (
  p: Person,
  as: "person" | "agent",
  f: (io: Io) => Promise<number>,
): Promise<{ code: number; out: string }> => {
  let out = "";
  const line = (s: string): void => {
    out += `${s}\n`;
  };
  const env = { ...l.env, CLAUDE_CODE_SESSION_ID: as === "agent" ? "s-1" : undefined };
  writeWho(join(p.repo, ".git"), "s-1", p.agent.id, Date.now());
  const code = await f({ ...l.io(p.repo), env, out: line, err: line });
  if (as === "agent") expect(out).not.toContain("no-verify");
  return { code, out };
};
const commit = (p: Person, as: "person" | "agent") => hook(p, as, preCommit);
const setGuard = (repo: string, guard: object): void => {
  const f = join(repo, ".crewlatch.json");
  writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), guard }));
};

describe("a commit", () => {
  it("is stopped for an agent, and only commented on for a person", async () => {
    l = await Landing.start([{ id: "page", touches: ["src/page/**"] }]);
    const bo = await l.join("Bo");
    await bo.ok("claim_task", { id: "page" });
    l.write(l.repo, { "src/page/a.ts": "x\n", "src/mine.ts": "x\n" });
    git(l.repo, "add", "-A");
    const a = await commit(l.ada, "agent");
    expect(a.code).toBe(stop);
    expect(a.out).toMatch(
      new RegExp(
        `this commit was stopped.*\\n {2}src/page/a\\.ts: held by ${bo.agent.name} \\(Bo\\) until \\d\\d:\\d\\d, for task page\\nLeave them out with: git restore --staged <file>`,
      ),
    );
    expect(a.out).not.toContain("mine.ts");
    const p = await commit(l.ada, "person");
    expect(p.code).toBe(pass);
    expect(p.out).toContain("others are working on files in this commit");
    expect(p.out).toContain(`crewlatch say --to ${bo.agent.name}`);
    // The other way round, if a team wants that.
    setGuard(l.repo, { agents: "warn", people: "block" });
    expect(await commit(l.ada, "agent")).toMatchObject({ code: pass });
    const strict = await commit(l.ada, "person");
    expect(strict.code).toBe(stop);
    expect(strict.out).toContain("git commit --no-verify");
    // Bo's own work is Bo's to commit.
    l.write(bo.repo, { "src/page/a.ts": "x\n" });
    git(bo.repo, "add", "-A");
    for (const as of ["agent", "person"] as const) {
      expect(await commit(bo, as)).toEqual({ code: pass, out: "" });
    }
  });

  it("may hold what a person's own agents are working on, but not another agent's", async () => {
    l = await Landing.start([]);
    const second = await l.another(l.ada);
    await second.ok("lease_acquire", { patterns: ["a.ts"], mode: "exclusive" });
    l.write(l.repo, { "a.ts": "x\n" });
    git(l.repo, "add", "-A");
    expect(await commit(l.ada, "person")).toEqual({ code: pass, out: "" });
    expect(await commit(l.ada, "agent")).toMatchObject({ code: stop });
  });

  it("counts a deletion and both names of a renamed file", async () => {
    l = await Landing.start([], { files: { "old.ts": "a\nb\nc\n", "gone.ts": "x\n" } });
    const bo = await l.join("Bo");
    await bo.ok("lease_acquire", { patterns: ["old.ts", "gone.ts"], mode: "exclusive" });
    git(l.repo, "mv", "old.ts", "new.ts");
    git(l.repo, "rm", "-q", "gone.ts");
    const r = await commit(l.ada, "agent");
    expect(r.code).toBe(stop);
    expect(r.out).toContain("  old.ts: ");
    expect(r.out).toContain("  gone.ts: ");
  });

  it("that ends a merge is judged by what was changed in it", async () => {
    l = await Landing.start([], { files: { "both.ts": "x\n", "theirs.ts": "x\n" } });
    const bo = await l.join("Bo");
    git(l.repo, "switch", "-q", "-c", "side");
    l.write(l.repo, { "both.ts": "side\n", "theirs.ts": "side\n" });
    l.commit(l.repo, "side");
    git(l.repo, "switch", "-q", INTEGRATION);
    l.write(l.repo, { "both.ts": "here\n" });
    l.commit(l.repo, "here");
    expect(() => git(l.repo, "merge", "side")).toThrow();
    l.write(l.repo, { "both.ts": "resolved\n" });
    git(l.repo, "add", "both.ts");
    // It only came along with the other side.
    await bo.ok("lease_acquire", { patterns: ["theirs.ts"], mode: "exclusive" });
    expect(await commit(l.ada, "agent")).toEqual({ code: pass, out: "" });
    await bo.ok("lease_acquire", { patterns: ["both.ts"], mode: "exclusive" });
    const r = await commit(l.ada, "agent");
    expect(r.code).toBe(stop);
    expect(r.out).not.toContain("theirs.ts");
  });

  it("goes through, and says so, when it can't be checked", async () => {
    l = await Landing.start([]);
    const sockets = l.hub.sockets.length;
    expect(await commit(l.ada, "agent")).toEqual({ code: pass, out: "" });
    expect(l.hub.sockets).toHaveLength(sockets); // nothing staged, nobody asked
    l.write(l.repo, { "a.ts": "x\n" });
    git(l.repo, "add", "-A");
    l.hub.down = true;
    l.connectMs = 100;
    const r = await commit(l.ada, "agent");
    expect(r.code).toBe(pass);
    expect(r.out).toContain("the relay can't be asked, so this commit wasn't checked");
    rmSync(join(l.repo, ".git", "crewlatch", "credentials.json"));
    expect((await commit(l.ada, "agent")).out).toContain("isn't connected to its room");
    rmSync(join(l.repo, ".crewlatch.json"));
    expect(await commit(l.ada, "agent")).toEqual({ code: pass, out: "" });
  });
});

describe("a push", () => {
  const zero = "0".repeat(40);
  const push = (as: "person" | "agent", refs: string, token?: string, to?: string) => {
    l.env.CREWLATCH_SLOT_TOKEN = token;
    return hook(l.ada, as, (io) => prePush(io, refs, to));
  };

  it("to a protected branch is refused, whoever asks; any other goes ahead", async () => {
    l = await Landing.start([]);
    const old = git(l.repo, "rev-parse", "HEAD");
    l.write(l.repo, { "a.ts": "x\n" });
    const sha = l.commit(l.repo, "more");
    git(l.repo, "commit", "-q", "--amend", "-m", "other");
    const other = git(l.repo, "rev-parse", "HEAD");
    const line = (ref: string, to = sha, was = old) => `refs/heads/x ${to} ${ref} ${was}\n`;
    for (const as of ["person", "agent"] as const) {
      for (const fine of [
        "",
        line("refs/heads/task/api"),
        line("refs/heads/task/api", other, sha),
        line(`refs/heads/x/${INTEGRATION}`),
        line(`refs/tags/${INTEGRATION}`),
        `(delete) ${zero} refs/heads/task/api ${old}\n`,
      ]) {
        expect(await push(as, fine)).toEqual({ code: pass, out: "" });
      }
      for (const [refs, says] of [
        [line(`refs/heads/${INTEGRATION}`), "only through: crewlatch merge <task>"],
        [line("refs/heads/main"), "main is the default branch"],
        [line("refs/heads/main", sha, zero), "main is the default branch"],
        [line(`refs/heads/${INTEGRATION}`, other, sha), "would overwrite commits on hack/main"],
        [line("refs/heads/main", sha, "1".repeat(40)), "would overwrite commits on main"],
        [`(delete) ${zero} refs/heads/main ${old}\n`, "main can't be deleted"],
        [line("refs/heads/ok") + line("refs/heads/main"), "main is the default branch"],
        // git gives what was typed as the source, whatever is in it.
        [
          `HEAD^{/an old one} ${other} refs/heads/${INTEGRATION} ${sha}\n`,
          "would overwrite commits on hack/main",
        ],
        [`main@{1 day ago} ${sha} refs/heads/main ${old}\n`, "main is the default branch"],
        [`HEAD^{/a\nb c} ${sha} refs/heads/main ${old}\n`, "main is the default branch"],
      ] as const) {
        const r = await push(as, refs);
        expect(r.code, refs).toBe(stop);
        expect(r.out).toContain(says);
      }
    }
    const p = await push("person", line("refs/heads/main"));
    expect(p.out).toContain("To push there yourself: git push --no-verify");
    // Not even a merge's token opens these.
    expect(await push("agent", line("refs/heads/main"), "a".repeat(32))).toMatchObject({
      code: stop,
    });
    expect(
      await push("agent", line(`refs/heads/${INTEGRATION}`, other, sha), "a".repeat(32)),
    ).toMatchObject({ code: stop });
  });

  it("that only moves a branch of this repo is let through, and nothing that looks like it", async () => {
    l = await Landing.start([]);
    const old = l.tip;
    l.write(l.repo, { "a.ts": "x\n" });
    const sha = l.commit(l.repo, "more");
    const refs = `HEAD ${sha} refs/heads/${INTEGRATION} ${old}\n`;
    for (const to of [".", l.repo, join(l.repo, ".git")]) {
      expect(await push("agent", refs, undefined, to)).toEqual({ code: pass, out: "" });
    }
    const nested = "https://example.invalid/x.git"; // read as a path, it would be in this repo
    for (const to of ["", nested, "elsewhere", l.origin, join(l.repo, "sub"), ".."]) {
      expect(await push("agent", refs, undefined, to), to).toMatchObject({ code: stop });
    }
  });

  it("is judged by what was installed on a branch that has no .crewlatch.json", async () => {
    l = await Landing.start([]);
    writeFileSync(join(l.plugin, "guard.js"), "");
    const from = { bundle: join(l.plugin, "guard.js"), version: "1.0.0", node: process.execPath };
    writeGuard(findRepo(l.repo) as RepoRoot, from, INTEGRATION);
    const old = l.tip;
    l.write(l.repo, { "a.ts": "x\n" });
    const sha = l.commit(l.repo, "more");
    git(l.repo, "switch", "-q", "--orphan", "bare");
    rmSync(join(l.repo, ".crewlatch.json"), { force: true });
    const r = await push("person", `HEAD ${sha} refs/heads/${INTEGRATION} ${old}\n`);
    expect(r.code).toBe(stop);
    expect(r.out).toContain("only through: crewlatch merge <task>");
  });

  it("goes through once with the token of the merge slot, for its commit only", async () => {
    l = await Landing.start([{ id: "api" }]);
    const was = l.tip;
    const sha = await l.work(l.ada, "api", { "a.ts": "x\n" });
    await l.ada.ok("task_update", { id: "api", action: "submit" });
    const give = async (): Promise<string> =>
      ((await l.ada.ok("slot_token", { task_id: "api", sha })) as { token: string }).token;
    const ref = (s: string) => `${s} ${s} refs/heads/${INTEGRATION} ${was}\n`;
    const token = await give();
    expect(await push("agent", ref(sha), token)).toEqual({ code: pass, out: "" });
    const twice = await push("agent", ref(sha), token);
    expect(twice.code).toBe(stop);
    expect(twice.out).toContain("no longer has the merge slot");
    git(l.repo, "commit", "-q", "--allow-empty", "-m", "sneaky");
    const other = git(l.repo, "rev-parse", "HEAD");
    expect(await push("agent", ref(other), await give())).toMatchObject({ code: stop });
    l.hub.down = true;
    l.connectMs = 100;
    const away = await push("agent", ref(sha), await give());
    expect(away.code).toBe(stop);
    expect(away.out).toContain("the relay can't be asked, so nothing was pushed");
  });
});
