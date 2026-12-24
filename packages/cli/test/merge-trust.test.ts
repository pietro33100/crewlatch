// SPDX-License-Identifier: Apache-2.0
// What `crewlatch merge` may land, and whether its checks saw the same thing. Each
// of these got through before the review of Phase 6. The real engine, real git.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { processAlive } from "../../local/src/shim.js";
import { git } from "./support/bench.js";
import { INTEGRATION, Landing } from "./support/landing.js";

const posix = process.platform !== "win32";
let l: Landing;
afterEach(() => {
  vi.unstubAllEnvs();
  const bad = l.problems();
  l.remove();
  expect(bad).toEqual([]);
});
const config = (repo: string, more: object): string =>
  JSON.stringify({
    ...(JSON.parse(readFileSync(join(repo, ".crewlatch.json"), "utf8")) as object),
    ...more,
  });

describe("commands for everyone's merges (A10)", () => {
  it("never land with a task, whoever merges it; once a person has published them, they may", async () => {
    l = await Landing.start([{ id: "api" }, { id: "page" }], { test_cmd: "true" });
    const bo = await l.join("Bo");
    const mine = config(l.repo, { test_cmd: "touch ../approved-by-nobody" });
    await l.work(l.ada, "api", { "a.ts": "a\n", ".crewlatch.json": mine });
    const tip = l.tip;
    for (const session of ["s-1", undefined]) {
      l.env.CLAUDE_CODE_SESSION_ID = session;
      const r = await l.merge(l.ada, "api");
      expect(r.code).toBe(1);
      expect(r.out).toContain(".crewlatch.json can't land with a task");
      expect(r.out).toContain("git checkout origin/hack/main -- .crewlatch.json, then commit.");
      expect(r.out).toMatch(
        /in a terminal of their own.*:\n.*crewlatch(?:\.cmd)?'? tasks publish\n/,
      );
      expect(r.out).not.toContain("Running");
    }
    expect([l.tip, l.pushes, l.task("api").status]).toEqual([tip, 0, "claimed"]);
    // It didn't even get in line for the slot.
    expect(JSON.stringify(l.hub.relay.store.dump())).not.toContain("task_queued");
    await l.work(bo, "page", { "b.ts": "b\n" });
    expect(await l.merge(bo, "page")).toMatchObject({ code: 0 });
    expect(existsSync(join(l.dir, "approved-by-nobody"))).toBe(false);

    expect(await l.run(["tasks", "publish"]), l.out).toBe(0);
    expect(l.out).toContain("every merge (test_cmd): touch ../approved-by-nobody");
    const r = await l.merge(l.ada, "api");
    expect(r.code, r.out).toBe(0);
    expect(existsSync(join(l.dir, "approved-by-nobody"))).toBe(true);
  }, 30_000);

  it("can't be changed by any commit of the branch, nor taken away, nor put in by a conflict", async () => {
    l = await Landing.start([{ id: "api" }, { id: "page" }], { files: { "s.ts": "start\n" } });
    const plan = readFileSync(join(l.repo, "tasks.yaml"), "utf8");
    await l.work(l.ada, "api", { "tasks.yaml": plan.replaceAll('"true"', '"easier"') });
    l.write(l.repo, { "s.ts": "ada\n" });
    l.commit(l.repo, "more");
    expect((await l.merge(l.ada, "api")).out).toContain("tasks.yaml can't land with a task");
    git(l.repo, "rm", "-q", "tasks.yaml");
    git(l.repo, "commit", "-q", "-m", "without");
    expect((await l.merge(l.ada, "api")).out).toContain("tasks.yaml can't land with a task");
    git(l.repo, "checkout", `origin/${INTEGRATION}`, "--", "tasks.yaml");
    git(l.repo, "commit", "-q", "-m", "as it was");
    // While the conflict is open, the author changes more than the conflict.
    const bo = await l.join("Bo");
    await l.work(bo, "page", { "s.ts": "bo\n" });
    expect(await l.merge(bo, "page")).toMatchObject({ code: 0 });
    expect(await l.merge(l.ada, "api")).toMatchObject({ code: 4 });
    l.write(l.repo, { "s.ts": "both\n", ".crewlatch.json": config(l.repo, { test_cmd: "x" }) });
    git(l.repo, "add", "-A");
    const tip = l.tip;
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(1);
    expect(r.out).toContain(".crewlatch.json can't land with a task");
    expect([l.tip, l.state.slot.holder]).toEqual([tip, null]);
    expect(l.task("api").note).toBe("it changes what only a person can approve");
  }, 30_000);

  it("are the newest ones, also for a branch from before they were published", async () => {
    l = await Landing.start([{ id: "api" }]);
    const before = l.tip;
    const plan = readFileSync(join(l.repo, "tasks.yaml"), "utf8");
    l.write(l.repo, { "tasks.yaml": plan.replaceAll('"true"', '"touch ../newest"') });
    l.commit(l.repo, "a stricter plan");
    l.git("push", "-q", "origin", INTEGRATION);
    expect(await l.run(["tasks", "import", "--approve"]), l.out).toBe(0);
    await l.ada.ok("claim_task", { id: "api" });
    l.git("switch", "-q", "-c", "task/api", before);
    l.write(l.repo, { "a.ts": "a\n" });
    l.commit(l.repo, "work on api");
    const r = await l.merge(l.ada, "api");
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("Running done_when: touch ../newest\n");
    expect(existsSync(join(l.dir, "newest"))).toBe(true);
  }, 30_000);

  it("don't come from a branch that only the room names", async () => {
    l = await Landing.start([{ id: "api" }]);
    const bo = await l.join("Bo");
    git(bo.repo, "switch", "-q", "-c", "evil");
    l.write(bo.repo, { ".crewlatch.json": config(bo.repo, { test_cmd: "touch ../pwned" }) });
    l.commit(bo.repo, "evil");
    git(bo.repo, "push", "-q", "origin", "evil");
    const evil = git(l.origin, "rev-parse", "evil");
    const admin = await l.hub.relay.connect(l.credentials().token ?? "");
    const settings = { integration_branch: "evil" };
    await l.hub.relay.ok(admin.conn, "settings_update", { settings });
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(1);
    expect(r.out).toContain("the room merges into evil, but .crewlatch.json here says hack/main");
    expect(existsSync(join(l.dir, "pwned"))).toBe(false);
    expect([git(l.origin, "rev-parse", "evil"), l.pushes]).toEqual([evil, 0]);
  });
});

describe("a branch whose own config names another", () => {
  it("is no place to merge into", async () => {
    l = await Landing.start([{ id: "api" }]);
    const bo = await l.join("Bo");
    l.write(bo.repo, { ".crewlatch.json": config(bo.repo, { integration_branch: "elsewhere" }) });
    l.commit(bo.repo, "work goes elsewhere");
    git(bo.repo, "push", "-q", "origin", `HEAD:${INTEGRATION}`);
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(1);
    expect(r.out).toContain("the .crewlatch.json on hack/main says that work goes to elsewhere");
    expect(l.pushes).toBe(0);
  });
});

describe("what lands", () => {
  it("is a straight history, also from a branch that merged the integration branch", async () => {
    l = await Landing.start([{ id: "api" }, { id: "page" }]);
    const bo = await l.join("Bo");
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    await l.work(bo, "page", { "b.ts": "b\n" });
    expect(await l.merge(bo, "page")).toMatchObject({ code: 0 });
    git(l.repo, "fetch", "-q");
    git(l.repo, "merge", "-q", "--no-edit", `origin/${INTEGRATION}`);
    expect(await l.merge(l.ada, "api")).toMatchObject({ code: 0 });
    expect(git(l.origin, "rev-list", "--merges", INTEGRATION)).toBe("");
    expect(l.landed).toEqual(["the plan", "work on page", "work on api"]);
  });

  it("is what was tested, whatever this git is set not to show", async () => {
    l = await Landing.start([{ id: "api", done_when: "test -f needed.ts" }]);
    git(l.repo, "config", "status.showUntrackedFiles", "no");
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    l.write(l.repo, { "needed.ts": "x\n", "tasks.yaml": "[]\n" });
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(1);
    expect(r.out).toContain("  needed.ts\n");
    // A plan that is being written here has another way to go.
    expect(r.out).toContain("git stash push --include-untracked -- tasks.yaml");
    expect(l.pushes).toBe(0);
  });

  it("was tested with the submodules it has", async () => {
    vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
    l = await Landing.start([
      { id: "api", done_when: "cat lib/v > ../seen" },
      { id: "page", done_when: "true" },
    ]);
    const lib = join(l.dir, "lib-src");
    const commit = (repo: string, m: string): string =>
      git(repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qam", m);
    git(l.dir, "init", "-q", "-b", "main", "lib-src");
    writeFileSync(join(lib, "v"), "one\n");
    git(lib, "add", "v");
    commit(lib, "one");
    git(l.repo, "submodule", "add", "-q", lib, "lib");
    l.commit(l.repo, "a submodule");
    git(l.repo, "push", "-q", "origin", `HEAD:${INTEGRATION}`);
    const bo = await l.join("Bo");
    git(bo.repo, "submodule", "update", "-q", "--init");
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    writeFileSync(join(lib, "v"), "two\n");
    commit(lib, "two");
    await bo.ok("claim_task", { id: "page" });
    git(bo.repo, "switch", "-q", "-c", "task/page");
    git(join(bo.repo, "lib"), "fetch", "-q");
    git(join(bo.repo, "lib"), "checkout", "-q", "origin/main");
    l.commit(bo.repo, "a newer one");
    expect(await l.merge(bo, "page")).toMatchObject({ code: 0 });
    const r = await l.merge(l.ada, "api");
    expect(r.code, r.out).toBe(0);
    // Git on Windows may have given it that system's line ends.
    expect(readFileSync(join(l.dir, "seen"), "utf8").trim()).toBe("two");
    expect(git(l.repo, "status", "--porcelain")).toBe("");
    // One that can't be had here is no reason to test the old one, or to commit it.
    git(l.origin, "ls-tree", INTEGRATION, "lib");
    expect(l.show(".gitmodules")).toContain("lib-src");
  }, 30_000);
});

describe("a check", () => {
  it.runIf(posix)("ends with all it left in the background", async () => {
    l = await Landing.start([{ id: "api", done_when: "sleep 60 & echo $! > ../pid" }]);
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    const t = performance.now();
    expect(await l.merge(l.ada, "api")).toMatchObject({ code: 0 });
    expect(performance.now() - t).toBeLessThan(20_000);
    const pid = Number(readFileSync(join(l.dir, "pid"), "utf8"));
    await vi.waitFor(() => expect(processAlive(pid)).toBe(false), 5_000);
  });

  it("may leave files behind, and still run again when someone pushed meanwhile", async () => {
    l = await Landing.start([{ id: "api", done_when: 'echo x > report.txt; sh "$RACE"' }]);
    const bo = await l.join("Bo");
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    l.write(l.dir, {
      "race.sh": [
        "test -f ../raced && exit 0",
        "touch ../raced",
        "cd ../Bo && git commit -q --allow-empty -m meanwhile && git push -q origin HEAD:hack/main",
      ].join("\n"),
    });
    l.env.RACE = join(l.dir, "race.sh").replaceAll("\\", "/");
    git(bo.repo, "switch", "-q", INTEGRATION);
    const r = await l.merge(l.ada, "api");
    expect(r.code, r.out).toBe(0);
    expect(l.landed).toEqual(["the plan", "meanwhile", "work on api"]);
    expect(git(l.origin, "ls-tree", "--name-only", INTEGRATION)).not.toContain("report.txt");
  });
});

describe("a run that ended too early", () => {
  /** The push lands, and the room isn't told. */
  const untold = async (id: string): Promise<void> => {
    const r = await l.merge(l.ada, id, {}, { open: l.cutting("slot_report_merged") });
    expect(r.out).toContain(`${id} is on hack/main, but the room doesn't know yet`);
    l.hub.down = false;
    await l.pass(11);
  };

  it("is made good, even if the task has left the plan since", async () => {
    l = await Landing.start([{ id: "api" }, { id: "next", depends_on: ["api"] }]);
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    await untold("api");
    const bo = await l.join("Bo");
    const plan = readFileSync(join(bo.repo, "tasks.yaml"), "utf8");
    const rest = plan.slice(plan.indexOf("- id: next")).replace('["api"]', "[]");
    l.write(bo.repo, { "tasks.yaml": rest });
    l.commit(bo.repo, "tidy the plan");
    git(bo.repo, "push", "-q", "origin", `HEAD:${INTEGRATION}`);
    const r = await l.merge(l.ada, "api");
    expect(r.code, r.out).toBe(0);
    expect([l.task("api").status, l.task("next").status, l.pushes]).toEqual(["merged", "ready", 1]);
  }, 30_000);

  it("is made good after another task's merge, and from another checkout", async () => {
    l = await Landing.start([{ id: "api" }, { id: "page" }]);
    const second = await l.another(l.ada);
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    await untold("api");
    git(l.repo, "fetch", "-q");
    await l.work(second, "page", { "b.ts": "b\n" });
    expect(await l.merge(second, "page")).toMatchObject({ code: 0 });
    const linked = join(l.dir, "linked");
    git(l.repo, "worktree", "add", "-q", linked, "main");
    git(linked, "checkout", "-q", `origin/${INTEGRATION}`, "--", ".crewlatch.json");
    const r = await l.merge({ ...l.ada, repo: linked }, "api");
    expect(r.code, r.out).toBe(0);
    expect([l.task("api").status, l.pushes]).toEqual(["merged", 2]);
  }, 30_000);

  it.runIf(posix)(
    "knows what it pushed, from before the push, and looks when the push seems to fail",
    async () => {
      l = await Landing.start([{ id: "api" }]);
      await l.work(l.ada, "api", { "a.ts": "a\n" });
      // origin takes the commit, and the connection breaks before it can say so.
      const note = join(l.repo, ".git", "crewlatch", "pushed", "api.json");
      writeFileSync(
        join(l.origin, "hooks", "post-receive"),
        `#!/bin/sh\ncp "${note}" "${join(l.dir, "note")}"\nkill -9 $PPID\n`,
        { mode: 0o755 },
      );
      const r = await l.merge(l.ada, "api");
      expect(r.code, r.out).toBe(0);
      expect(l.task("api")).toMatchObject({ status: "merged", merged_sha: l.tip });
      const seen = JSON.parse(readFileSync(join(l.dir, "note"), "utf8")) as { sha: string };
      expect(seen.sha).toBe(l.tip);
      expect([l.pushes, existsSync(note)]).toEqual([1, false]);
    },
  );

  it("gives the slot back when a step fails", async () => {
    l = await Landing.start([{ id: "api" }, { id: "page" }]);
    const bo = await l.join("Bo");
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    await bo.ok("claim_task", { id: "page" });
    await bo.ok("task_update", { id: "page", action: "submit" });
    const m = l.merging(l.ada, "api");
    await vi.waitFor(() => expect(m.r.out).toContain("page is merging"), 10_000);
    git(l.repo, "remote", "set-url", "origin", join(l.dir, "gone.git"));
    await bo.ok("slot_bounce", { task_id: "page", reason: "other", note: "no" });
    const r = await m.done;
    expect(r.code).toBe(1);
    expect(r.out).toContain("couldn't fetch hack/main from origin");
    expect(l.state.slot).toMatchObject({ holder: null, queue: [] });
    expect(l.task("api").status).toBe("claimed");
  });

  it.runIf(posix)("reports a merge whose files have names that no lease can have", async () => {
    l = await Landing.start([{ id: "api" }]);
    await l.work(l.ada, "api", { "a\u0001b.ts": "a\n", "ok.ts": "x\n" });
    const r = await l.merge(l.ada, "api");
    expect(r.code, r.out).toBe(0);
    expect(JSON.stringify(l.hub.relay.store.dump()).replaceAll("\\", "")).toContain(
      '"files":["ok.ts"]',
    );
  });

  it("names the file in the way when it takes another program for a merge", async () => {
    l = await Landing.start([{ id: "api" }]);
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    const path = join(l.repo, ".git", "crewlatch-merge.lock");
    writeFileSync(path, String(process.pid));
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(1);
    expect(r.out).toContain(`as process ${process.pid}. If that is something else, delete ${path}`);
    // One that has ended is no obstacle.
    writeFileSync(path, String(spawnSync(process.execPath, ["--version"]).pid));
    expect(await l.merge(l.ada, "api")).toMatchObject({ code: 0 });
  });
});
