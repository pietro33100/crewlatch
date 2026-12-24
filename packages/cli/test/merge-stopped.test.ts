// SPDX-License-Identifier: Apache-2.0
// `crewlatch merge` around a rebase that stopped: what may not slip through, and
// the ways out of it. Each of these went wrong before the review of Phase 6.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { git } from "./support/bench.js";
import { INTEGRATION, Landing, type Person } from "./support/landing.js";

const posix = process.platform !== "win32";
let l: Landing;
afterEach(() => {
  vi.unstubAllEnvs();
  const bad = l.problems();
  l.remove();
  expect(bad).toEqual([]);
});
const text = (files: readonly string[], what: string): Record<string, string> =>
  Object.fromEntries(files.map((f) => [f, `${what}\n`]));
/** Ada and Bo change the same files. Bo lands first, and Ada's merge comes next. */
const clash = async (files: readonly string[] = ["s.ts"]): Promise<Person> => {
  l = await Landing.start([{ id: "api" }, { id: "page" }], { files: text(files, "start") });
  const bo = await l.join("Bo");
  await l.work(l.ada, "api", text(files, "ada"));
  await l.work(bo, "page", text(files, "bo"));
  expect(await l.merge(bo, "page")).toMatchObject({ code: 0 });
  return bo;
};
const open = (): boolean => existsSync(join(l.repo, ".git", "rebase-merge"));
const head = (): string => git(l.repo, "rev-parse", "HEAD");

describe("conflict markers", () => {
  it("don't land when the author went on by hand, past what the merge knew", async () => {
    l = await Landing.start([{ id: "api" }, { id: "page" }], {
      files: text(["one.ts", "two.ts"], "start"),
    });
    const bo = await l.join("Bo");
    await l.work(l.ada, "api", { "one.ts": "ada\n" });
    l.write(l.repo, { "two.ts": "ada\n" });
    l.commit(l.repo, "second");
    await l.work(bo, "page", text(["one.ts", "two.ts"], "bo"));
    await l.merge(bo, "page");
    expect(await l.merge(l.ada, "api")).toMatchObject({ code: 4 });
    l.write(l.repo, { "one.ts": "both\n" });
    git(l.repo, "add", "one.ts");
    vi.stubEnv("GIT_EDITOR", "true");
    expect(() => git(l.repo, "rebase", "--continue")).toThrow(); // stops at the second
    git(l.repo, "add", "-A"); // two.ts, markers and all
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(4);
    expect(r.out).toContain("still have conflict markers in them:\n  two.ts\n");
    // And if the whole rebase was ended by hand like that:
    git(l.repo, "rebase", "--continue");
    const tip = l.tip;
    const after = await l.merge(l.ada, "api");
    expect(after.code).toBe(1);
    expect(after.out).toContain("so nothing was pushed:\n  two.ts\n");
    expect([l.tip, l.state.slot.holder]).toEqual([tip, null]);
    l.write(l.repo, { "two.ts": "both\n" });
    l.commit(l.repo, "resolved");
    expect(await l.merge(l.ada, "api")).toMatchObject({ code: 0 });
  }, 30_000);

  it("don't land after a kill in the middle of the rebase", async () => {
    await clash();
    // As it is left: the note from before the rebase, and git stopped at the conflict.
    git(l.repo, "fetch", "-q");
    const note = { task: "api", onto: l.tip, files: [] };
    writeFileSync(join(l.repo, ".git", "crewlatch-merge.json"), JSON.stringify(note));
    expect(() => git(l.repo, "rebase", `origin/${INTEGRATION}`)).toThrow();
    git(l.repo, "add", "-A");
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(4);
    expect(r.out).toContain("still have conflict markers in them:\n  s.ts\n");
  });

  it.runIf(posix)("are found in a file whose name means something to git", async () => {
    const bo = await clash([":colon.ts", "star*.ts"]);
    const first = await l.merge(l.ada, "api");
    expect(first.code).toBe(4);
    expect(first.out).toContain(`  :colon.ts (also changed by page, ${bo.agent.name})\n`);
    git(l.repo, "add", "-A");
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(4);
    expect(r.out).toContain("  :colon.ts\n  star*.ts\n");
  });

  it("that were there before are nobody's business now", async () => {
    const example = "<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n";
    l = await Landing.start([{ id: "api" }], {
      files: { "example.md": `${example}\nAnd another:\n${example}`, "gone.md": example },
    });
    // One example goes, the other moves down.
    await l.work(l.ada, "api", { "example.md": `# Conflicts\n\n${example}` });
    git(l.repo, "rm", "-q", "gone.md");
    git(l.repo, "commit", "-q", "-m", "one less");
    const r = await l.merge(l.ada, "api");
    expect(r.code, r.out).toBe(0);
  });
});

describe("a way out of a rebase that is waiting", () => {
  it.each([
    ["the task was cancelled", () => l.run(["tasks", "cancel", "api"])],
    ["its session has gone", () => l.ada.leave()],
  ])("is there when %s", async (_, lose) => {
    await clash();
    const before = head();
    expect(await l.merge(l.ada, "api")).toMatchObject({ code: 4 });
    await lose();
    const on = await l.merge(l.ada, "api");
    expect(on.code).toBe(1);
    expect(on.out).toMatch(/still open here. To undo it:\n.*merge api --abort\n/);
    expect(open()).toBe(true);
    const r = await l.merge(l.ada, "api", { abort: true });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("The rebase is undone: task/api is as it was.");
    expect(r.out).toContain("The room wasn't told, because");
    expect([open(), head()]).toEqual([false, before]);
  });

  it("is there without a relay", async () => {
    await clash();
    const before = head();
    expect(await l.merge(l.ada, "api")).toMatchObject({ code: 4 });
    l.hub.down = true;
    const r = await l.merge(l.ada, "api", { abort: true }, { connectMs: 300 });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("The room wasn't told, because can't reach the relay");
    expect([open(), head()]).toEqual([false, before]);
  });
});

describe("a rebase that stops without a conflict", () => {
  const signing = (works: boolean): void => {
    git(l.repo, "config", "commit.gpgSign", String(!works));
    git(l.repo, "config", "gpg.program", join(l.dir, "no-such-gpg"));
  };

  it("is undone, with what git said about it", async () => {
    l = await Landing.start([{ id: "api" }, { id: "page" }]);
    const bo = await l.join("Bo");
    const before = await l.work(l.ada, "api", { "a.ts": "a\n" });
    await l.work(bo, "page", { "b.ts": "b\n" });
    await l.merge(bo, "page");
    signing(false);
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/The rebase failed. git said:\n(?:.*\n)*.*gpg/);
    expect([l.state.slot.holder, open(), head()]).toEqual([null, false, before]);
    signing(true);
    expect(await l.merge(l.ada, "api")).toMatchObject({ code: 0 });
  }, 30_000);

  it.runIf(posix)(
    "keeps what the author has resolved",
    async () => {
      await clash();
      // A signer that has no password yet, as after a long pause.
      const gpg = join(l.dir, "gpg");
      const sign = "\n[GNUPG:] SIG_CREATED ";
      const script = `#!/bin/sh\ncat > /dev/null\n[ -f "${join(l.dir, "password")}" ] || { echo "gpg: no password" >&2; exit 1; }\nprintf '${sign.replace("\n", "\\n")}\\n' >&2\necho signature\n`;
      writeFileSync(gpg, script, { mode: 0o755 });
      git(l.repo, "config", "commit.gpgSign", "true");
      git(l.repo, "config", "gpg.program", gpg);
      expect(await l.merge(l.ada, "api")).toMatchObject({ code: 4 });
      l.write(l.repo, { "s.ts": "both\n" });
      git(l.repo, "add", "s.ts");
      const r = await l.merge(l.ada, "api");
      expect(r.code).toBe(1);
      expect(r.out).toMatch(
        /git can't go on with the rebase. It said:\n(?:.*\n)*.*gpg: no password/,
      );
      expect([l.state.slot.holder, open()]).toEqual([null, true]);
      writeFileSync(join(l.dir, "password"), "");
      const done = await l.merge(l.ada, "api");
      expect(done.code, done.out).toBe(0);
      expect(l.show("s.ts")).toBe("both");
    },
    30_000,
  );

  it("goes on when git remembers how the same conflict was resolved", async () => {
    await clash();
    git(l.repo, "config", "rerere.enabled", "true");
    git(l.repo, "config", "rerere.autoUpdate", "true");
    expect(await l.merge(l.ada, "api")).toMatchObject({ code: 4 });
    l.write(l.repo, { "s.ts": "both\n" });
    git(l.repo, "add", "s.ts");
    git(l.repo, "rerere");
    expect(await l.merge(l.ada, "api", { abort: true })).toMatchObject({ code: 0 });
    const r = await l.merge(l.ada, "api");
    expect(r.code, r.out).toBe(0);
    expect(l.show("s.ts")).toBe("both");
  }, 30_000);
});

describe("whose change it was", () => {
  it("is known however this person's git rebases, and told whatever the files are called", async () => {
    const odd = posix ? ["s.ts", "a\u0001b.ts", "star*.ts"] : ["s.ts", "t.ts"];
    const bo = await clash(odd);
    git(l.repo, "config", "rebase.backend", "apply");
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(4);
    expect(r.out).toContain(`s.ts (also changed by page, ${bo.agent.name})`);
    const undone = await l.merge(l.ada, "api", { abort: true });
    expect(undone.out).toContain(`Told ${bo.agent.name}, whose page it conflicts with.`);
    expect(l.state.messages.at(-1)?.refs.paths).toEqual(posix ? ["s.ts"] : odd);
  });

  it("takes a few git commands, however much has been merged", async () => {
    const files = Array.from({ length: 8 }, (_, i) => `f${i}.ts`);
    await clash(files);
    const page = l.task("page");
    for (let i = 0; i < 60; i++) {
      (l.state.tasks as Record<string, unknown>)[`m${i}`] = { ...page, id: `m${i}` };
    }
    const commands = (): number => readFileSync(l.trace, "utf8").split("built-in: git").length;
    const before = commands();
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(4);
    expect(r.out).toContain("f0.ts (also changed by ");
    expect(commands() - before).toBeLessThan(60);
  }, 60_000);
});
