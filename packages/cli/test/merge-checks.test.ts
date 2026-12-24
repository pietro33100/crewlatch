// SPDX-License-Identifier: Apache-2.0
// `crewlatch merge` when a check or the push fails: the real engine, real git, a bare
// origin. After every test: no push was forced, and origin only moved forwards.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findRepo, type RepoRoot } from "../../local/src/repo.js";
import type { Io } from "../src/io.js";
import { MergeGit } from "../src/merge/git.js";
import { git } from "./support/bench.js";
import { INTEGRATION, Landing } from "./support/landing.js";

const posix = process.platform !== "win32";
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

  it.runIf(posix)("is told apart from one that crashed or was killed", async () => {
    l = await Landing.start([{ id: "api", done_when: "kill -KILL $$" }]);
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(1);
    expect(r.out).toContain("done_when was ended by SIGKILL, on top of hack/main");
    expect(r.out).not.toContain("couldn't be run");
    expect(l.task("api").note).toBe("done_when was ended by SIGKILL");
  });

  it("says what it left behind, which is then nobody's work to commit", async () => {
    const done_when = "mkdir -p out && echo x > out/report.txt && test -f good.ts";
    l = await Landing.start([{ id: "api", done_when }, { id: "page" }]);
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(1);
    const left = "The checks left files that git doesn't ignore: out/. They don't land.";
    expect(r.out).toContain(left);
    l.write(l.repo, { "good.ts": "good\n" });
    git(l.repo, "add", "good.ts");
    git(l.repo, "commit", "-q", "-m", "fix");
    // It still stops: a file that is tested and doesn't land may be one that was forgotten.
    const again = await l.merge(l.ada, "api");
    expect(again.code).toBe(1);
    expect(again.out).toContain("  out/\ncrewlatch: the files above aren't committed");
    expect(again.out).toContain("Commit what belongs to the task");
    expect(again.out).toContain("a check left behind doesn't: delete it, and add it to .gitignore");
    l.write(l.repo, { ".gitignore": "out/\n" });
    l.commit(l.repo, "ignore the report");
    const done = await l.merge(l.ada, "api");
    expect(done.code, done.out).toBe(0);
    expect(done.out).not.toContain("The checks left");
    expect(git(l.origin, "ls-tree", "-r", "--name-only", INTEGRATION)).not.toContain("report");
  }, 30_000);

  it("is run without the settings that only a newer version knows, and that is said", async () => {
    l = await Landing.start([{ id: "api" }], { test_cmd: "echo tested" });
    const config = JSON.parse(readFileSync(join(l.repo, ".crewlatch.json"), "utf8")) as object;
    l.write(l.repo, { ".crewlatch.json": JSON.stringify({ ...config, review_cmd: "x" }) });
    l.commit(l.repo, "from a newer version");
    l.git("push", "-q", "origin", INTEGRATION);
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    const r = await l.merge(l.ada, "api");
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("doesn't know these settings in .crewlatch.json: review_cmd");
    expect(r.out).toContain("Running test_cmd: echo tested\n");
  });

  it("is the one on the integration branch, and quotes nothing if it printed nothing", async () => {
    l = await Landing.start([{ id: "api", done_when: "false" }], { test_cmd: "true" });
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    // A branch that changes its own checks isn't merged at all: merge-trust.test.ts.
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(1);
    expect(r.out).toContain("Running test_cmd: true\n");
    expect(r.out).toContain("done_when failed");
    expect(r.out).not.toContain("  |");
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

  it("isn't tried when the relay is from before merges, and the slot is free again", async () => {
    l = await Landing.start([{ id: "api" }]);
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    const older: NonNullable<Io["open"]> = (url) => {
      const s = l.hub.open(url);
      const send = s.send.bind(s);
      s.send = (text) => send(text.replace('"slot_token"', '"no_such_command"'));
      return s;
    };
    const r = await l.merge(l.ada, "api", {}, { open: older });
    expect(r.code).toBe(1);
    expect(r.out).toContain("the relay is older than this version of Crewlatch");
    expect(r.out).not.toContain("lost the merge slot");
    expect([l.state.slot.holder, l.task("api").status, l.pushes]).toEqual([null, "claimed", 0]);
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
