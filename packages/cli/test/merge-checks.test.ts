// SPDX-License-Identifier: Apache-2.0
// `crewlatch merge` when a check or the push fails: the real engine, real git, a bare
// origin. After every test: no push was forced, and origin only moved forwards.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findRepo, type RepoRoot } from "../../local/src/repo.js";
import { MergeGit } from "../src/merge/git.js";
import { git } from "./support/bench.js";
import { INTEGRATION, Landing } from "./support/landing.js";

let l: Landing;
afterEach(() => {
  const bad = l.problems();
  l.remove();
  expect(bad).toEqual([]);
});

describe("a check that fails", () => {
  it("bounces the task and pushes nothing; the fix then lands", async () => {
    l = await Landing.start([{ id: "api", done_when: "echo the-output; test -f good.ts" }]);
    await l.work(l.ada, "api", { "bad.ts": "bad\n" });
    const tip = l.tip;
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(1);
    expect(r.out).toContain("  | the-output\n");
    expect(r.out).toContain("done_when failed with exit code 1, on top of hack/main");
    expect([l.tip, l.pushes]).toEqual([tip, 0]);
    expect(l.state.slot.holder).toBeNull();
    // The room hears which check it was, and nothing of what it printed.
    expect(l.task("api")).toMatchObject({
      status: "claimed",
      note: "done_when failed with exit code 1",
    });
    expect(JSON.stringify(l.hub.relay.store.dump())).not.toContain("the-output\\n");
    expect(readFileSync(join(l.repo, ".git", "crewlatch-merge.log"), "utf8")).toContain(
      "the-output",
    );
    l.write(l.repo, { "good.ts": "good\n" });
    l.commit(l.repo, "fix");
    expect(await l.merge(l.ada, "api")).toMatchObject({ code: 0 });
  });

  it("is stopped when it hangs, with all it started", async () => {
    l = await Landing.start([{ id: "api", done_when: "sleep 300 & sleep 300" }]);
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    const r = await l.merge(l.ada, "api", { testLimit: 0.01 });
    expect(r.code).toBe(1);
    expect(r.out).toContain("done_when took more than");
    expect(l.state.slot.holder).toBeNull();
    expect(l.pushes).toBe(0);
  });

  it("is the one on the integration branch, whatever the task's branch says", async () => {
    l = await Landing.start([{ id: "api", done_when: "false" }], { test_cmd: "true" });
    await l.ada.ok("claim_task", { id: "api" });
    git(l.repo, "switch", "-q", "-c", "task/api");
    const plan = readFileSync(join(l.repo, "tasks.yaml"), "utf8").replace('"false"', '"true"');
    const config = JSON.parse(readFileSync(join(l.repo, ".crewlatch.json"), "utf8")) as object;
    l.write(l.repo, {
      "tasks.yaml": plan,
      ".crewlatch.json": JSON.stringify({ ...config, test_cmd: "touch ran-mine" }),
    });
    l.commit(l.repo, "easier checks");
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(1);
    expect(r.out).toContain("Running test_cmd: true\n");
    expect(r.out).toContain("done_when failed");
    expect(r.out).not.toContain("  |"); // it printed nothing, so there is nothing to quote
    expect(existsSync(join(l.repo, "ran-mine"))).toBe(false);
    expect(l.pushes).toBe(0);
  });

  it("never comes from the relay alone", async () => {
    l = await Landing.start([{ id: "api" }]);
    // An admin's import changes the room, but no person has put it on the branch.
    const text = readFileSync(join(l.repo, "tasks.yaml"), "utf8");
    writeFileSync(join(l.repo, "tasks.yaml"), text.replace('"true"', '"touch ran-theirs"'));
    expect(await l.run(["tasks", "import"])).toBe(0);
    git(l.repo, "checkout", "-q", "--", "tasks.yaml");
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "its done_when in the room isn't the one in the tasks.yaml on hack/main",
    );
    expect(r.out).toContain("tasks publish");
    expect(existsSync(join(l.repo, "ran-theirs"))).toBe(false);
    expect(l.task("api").status).toBe("claimed");
  });

  it("doesn't see the token, and can't change what lands", async () => {
    l = await Landing.start([
      { id: "api", done_when: "env > ../env; git commit -q --allow-empty -m sneaky" },
    ]);
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    l.env.CREWLATCH_SOMETHING = "secret";
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(1);
    expect(r.out).toContain("This checkout changed while the checks ran");
    expect(readFileSync(join(l.dir, "env"), "utf8")).not.toContain("CREWLATCH");
    expect(l.pushes).toBe(0);
  });
});

describe("a push that is rejected", () => {
  it("rebases and tests again when someone pushed in between, and lands", async () => {
    l = await Landing.start([{ id: "api", done_when: 'sh "$RACE"' }]);
    const bo = await l.join("Bo");
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    l.write(l.dir, {
      "race.sh": [
        "echo run >> ../runs",
        "test -f ../raced && exit 0",
        "touch ../raced",
        "cd ../Bo && git commit -q --allow-empty -m meanwhile && git push -q origin HEAD:hack/main",
      ].join("\n"),
    });
    l.env.RACE = join(l.dir, "race.sh").replaceAll("\\", "/");
    git(bo.repo, "switch", "-q", INTEGRATION);
    const r = await l.merge(l.ada, "api");
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("Someone pushed to hack/main meanwhile");
    expect(l.landed).toEqual(["the plan", "meanwhile", "work on api"]);
    expect(readFileSync(join(l.dir, "runs"), "utf8")).toBe("run\nrun\n");
    expect(l.pushes).toBe(2);
    expect(l.task("api").merged_sha).toBe(l.tip);
  });

  it("isn't tried with a commit that would take something back", async () => {
    l = await Landing.start([{ id: "api" }]);
    const old = l.tip;
    git(l.repo, "commit", "-q", "--allow-empty", "-m", "newer");
    git(l.repo, "push", "-q", "origin", INTEGRATION);
    const g = new MergeGit(findRepo(l.repo) as RepoRoot, INTEGRATION, "task/api");
    const before = l.pushes;
    expect(await g.push(l.tip, old, "token")).toBe(false);
    expect(await g.push(l.tip, `--force`, "token")).toBe(false);
    expect(l.pushes).toBe(before);
  });

  it("bounces when the server refuses, with what it said", async () => {
    l = await Landing.start([{ id: "api" }]);
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    const hook = join(l.origin, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho no-entry >&2\nexit 1\n", { mode: 0o755 });
    const tip = l.tip;
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(1);
    expect(r.out).toContain("The push to hack/main was refused");
    expect(r.out).toContain("no-entry");
    expect(l.tip).toBe(tip);
    expect(l.state.slot.holder).toBeNull();
    expect(l.task("api")).toMatchObject({ status: "claimed", note: "the push was refused" });
  });

  it("isn't done twice when the room couldn't be told", async () => {
    l = await Landing.start([{ id: "api" }, { id: "next", depends_on: ["api"] }]);
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    const r = await l.merge(l.ada, "api", {}, { open: l.cutting("slot_report_merged") });
    expect(r.code).toBe(1);
    expect(r.out).toContain("api is on hack/main, but the room doesn't know yet");
    expect(l.task("api").status).toBe("merging");
    l.hub.down = false;
    // The slot runs out, and the author goes on working.
    await l.pass(11);
    l.write(l.repo, { "later.ts": "later\n" });
    l.commit(l.repo, "an afterthought");
    const tip = l.tip;
    const again = await l.merge(l.ada, "api");
    expect(again.code, again.out).toBe(0);
    expect(again.out).toContain("1 commit made on task/api since then didn't land.");
    expect([l.tip, l.pushes]).toEqual([tip, 1]);
    expect(l.task("api")).toMatchObject({ status: "merged", merged_sha: tip });
    expect(l.task("next").status).toBe("ready");
  }, 30_000);
});
