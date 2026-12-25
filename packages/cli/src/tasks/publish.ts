// SPDX-License-Identifier: Apache-2.0
// `crewlatch tasks publish` (A20): puts tasks.yaml and .crewlatch.json on the
// integration branch, as one commit on top of what is there. Merges run the
// commands that they find there, on everyone's machines, so this is how a person
// approves them (A10). Claude can't: the command refuses inside a session, and
// the Bash hook refuses to start it.
//
// The commit is made beside the checkout, which stays as it is.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CrewlatchJson, CrewlatchJsonSchema, unknownSettings } from "@crewlatch/core";
import { z } from "zod";
import { currentBranch } from "../../../local/src/git.js";
import { type Ran, runGit } from "../../../local/src/git-run.js";
import { clean, safeName } from "../../../local/src/render.js";
import { CONFIG_FILE, type RepoRoot, writePrivate } from "../../../local/src/repo.js";
import { Fail, type Io } from "../io.js";
import { ASK_MS, FORWARD, PUSH_MS as HOOKS_MS, MergeGit } from "../merge/git.js";
import { personHere, personOnly, saysYes } from "../person.js";
import { parseTasks, TASKS_FILE } from "./file.js";

const FILES = [CONFIG_FILE, TASKS_FILE] as const;
type Name = (typeof FILES)[number];
const LOCAL_MS = 30_000;
const PUSH_MS = 60_000;
/** How often to start again because someone else pushed meanwhile. */
const ATTEMPTS = 3;

/**
 * What this clone published last. Its copies may stay uncommitted, so git can't
 * tell: `here` is the copy in the checkout, and `there` is what became of it on
 * the branch, with other people's changes in it.
 */
const LastSchema = z.object({
  branch: z.string(),
  files: z.record(z.string(), z.object({ here: z.string(), there: z.string() })),
});
type Last = z.output<typeof LastSchema>["files"];

export interface PublishOptions {
  /** Take this clone's version where it and origin's have both changed. */
  replace: boolean;
  /** Not the others, for a caller that also settles what is left in the checkout. */
  only?: readonly Name[];
}

export const publish = async (
  io: Io,
  at: { repo: RepoRoot; config: CrewlatchJson },
  o: PublishOptions,
): Promise<void> => {
  personOnly(io, "tasks publish");
  const dir = mkdtempSync(join(tmpdir(), "crewlatch-publish-"));
  try {
    await new Publisher(io, at.repo, at.config.integration_branch, dir, o).run();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

interface Version {
  blob: string;
  text: string;
}

class Publisher {
  private readonly git: MergeGit;
  private readonly lastPath: string;
  /** This checkout's copies, as git would commit them. */
  private readonly here = new Map<Name, string>();
  /** A person runs this, so git and ssh may ask them for a password. */
  private readonly net: { ms: number; ask: boolean };

  constructor(
    private readonly io: Io,
    private readonly repo: RepoRoot,
    private readonly branch: string,
    private readonly dir: string,
    private readonly o: PublishOptions,
  ) {
    this.git = new MergeGit(repo, branch, branch);
    this.lastPath = join(repo.commonDir, "crewlatch", "published.json");
    this.net = personHere(io) ? { ms: ASK_MS, ask: true } : { ms: PUSH_MS, ask: false };
  }

  private exec(args: readonly string[], env: Record<string, string> = {}): Promise<Ran> {
    return runGit(this.repo.root, args, { ms: LOCAL_MS, env });
  }
  /** What git printed; it has to work. */
  private async must(args: readonly string[], env: Record<string, string> = {}): Promise<string> {
    const r = await this.exec(args, env);
    if (!r.ok) throw new Fail(`nothing was published. git said: ${clean(r.err, 300)}`);
    return r.out.trim();
  }
  private async blob(what: string): Promise<string | null> {
    const r = await this.exec(["rev-parse", "--verify", "--quiet", what]);
    return r.ok ? r.out.trim() : null;
  }
  private text = async (blob: string): Promise<string> =>
    (await this.exec(["cat-file", "blob", blob])).out;

  async run(): Promise<void> {
    const { git, io, branch } = this;
    if (!(await git.hasOrigin())) {
      throw new Fail("this repo has no remote called origin, where merges would go");
    }
    for (let n = 1; ; n++) {
      const { base, fresh } = await this.base();
      const files = await this.changes(base);
      if (files.size === 0) {
        io.out(`${branch} already has what is here, so there's nothing to publish.`);
        if (this.o.only === undefined) await this.settle(base);
        return;
      }
      const names = [...files.keys()];
      io.out(`Publishing ${names.join(" and ")} to ${branch}.`);
      await this.approve(base, files);
      const commit = await this.commit(base, files);
      // Without hooks, because the guard keeps this branch for merges. But a branch that is
      // new there may take commits of this person's along, and their own hook looks at those.
      const own = ["rev-list", "--count", base, "--not", "--remotes=origin"];
      const theirs = fresh && (await this.must(own)) !== "0";
      const r = await runGit(
        this.repo.root,
        ["push", "--porcelain", "--no-follow-tags", "origin", `${commit}:refs/heads/${branch}`],
        theirs ? { ...this.net, ms: HOOKS_MS, hooks: true } : this.net,
      );
      if (r.ok) {
        // Git does this itself, but not in a clone that was told to follow only another branch.
        await this.exec(["update-ref", git.remote, commit]);
        await this.remember(commit);
        io.out(
          `${fresh ? `Made ${branch} on origin. ` : ""}It's there now, as ${commit.slice(0, 7)}.`,
        );
        if (this.o.only === undefined) await this.settle(commit);
        return;
      }
      const moved = (await git.fetch(this.net.ask)) && (await git.commit(git.remote)) !== base;
      if (!moved || n === ATTEMPTS) {
        const how = theirs
          ? `. Commits of yours that aren't on origin go along, so your own pre-push hook ran. Once they are there, this pushes only its own`
          : "";
        throw new Fail(`the push to ${branch} failed. git said: ${clean(r.err, 300)}${how}`);
      }
      io.out(`Someone pushed to ${branch} meanwhile, so this starts again from there.`);
    }
  }

  /** What the commit goes on top of. */
  private async base(): Promise<{ base: string; fresh: boolean }> {
    const { git, branch } = this;
    const ask = ["ls-remote", "--heads", "origin", git.ref];
    const there = await runGit(this.repo.root, ask, this.net);
    if (!there.ok) throw new Fail(`can't reach origin. git said: ${clean(there.err, 300)}`);
    if (there.out.trim() === "") {
      const own = await git.commit(git.ref);
      if (own !== null) return { base: own, fresh: true };
      throw new Fail(`origin has no ${branch} yet. Whoever made the room has to push it first`);
    }
    if (!(await git.fetch(this.net.ask))) throw new Fail(`can't fetch ${branch} from origin`);
    return { base: (await git.commit(git.remote)) as string, fresh: false };
  }

  /** The new versions of the files that change. */
  private async changes(base: string): Promise<Map<Name, Version>> {
    const found = new Map<Name, Version>();
    for (const f of this.o.only ?? FILES) {
      const mine = await this.exec(["hash-object", "-w", `--path=${f}`, "--", f]);
      if (!mine.ok) continue; // not in this checkout: what is there stays
      const ours = mine.out.trim();
      this.here.set(f, ours);
      const theirs = await this.blob(`${base}:${f}`);
      if (ours === theirs) continue;
      const from = await this.origin(f, base);
      let blob: string | null = ours;
      if (theirs !== null && theirs !== from && !this.o.replace) {
        if (ours === from) {
          this.io.out(`${f} hasn't changed here, and ${this.branch} has a newer one, which stays.`);
          continue;
        }
        blob = await this.merged(f, ours, from, theirs);
        if (blob === null) {
          throw new Fail(
            `${this.branch} has a newer ${f}, and it can't be combined with yours, so nothing was published. To see the difference: git diff origin/${this.branch} -- ${f}. To put yours in its place: crewlatch tasks publish --replace`,
          );
        }
        this.io.out(`Someone else changed ${f} on ${this.branch}. Their changes are kept.`);
        if (blob === theirs) continue;
      }
      found.set(f, { blob, text: await this.text(blob) });
    }
    return found;
  }

  /**
   * The version that the copy here was made from, as far as can be told: of what
   * git has staged here, what was published last, and what this branch started
   * from, the one that was on the integration branch most recently.
   */
  private async origin(f: Name, base: string): Promise<string | null> {
    const how = ["--format=", "--raw", "--no-abbrev", "--no-renames", "--no-show-signature"];
    const log = await this.exec(["log", ...how, base, "--", f]);
    // :100644 100644 <old> <new> M\t<file>, newest first
    const versions = log.out.split("\n").map((l) => l.split(" ")[3] ?? "");
    const last = this.last()[f];
    const fork = await this.git.base("HEAD", base);
    const staged = await this.blob(`:0:${f}`);
    const started = fork === null ? null : await this.blob(`${fork}:${f}`);
    let best: { blob: string; at: number } | null = null;
    for (const [blob, there] of [
      [staged, staged],
      [last?.here, last?.there],
      [started, started],
    ]) {
      const at = there == null ? -1 : versions.indexOf(there);
      if (blob != null && at >= 0 && (best === null || at < best.at)) best = { blob, at };
    }
    return best?.blob ?? null;
  }

  /** Both sides' changes since `from`, if they fit together and make a valid file. */
  private async merged(
    f: Name,
    ours: string,
    from: string | null,
    theirs: string,
  ): Promise<string | null> {
    if (from === null) return null; // both sides made one, and nothing says what they share
    const paths = ["ours", "from", "theirs"].map((n) => join(this.dir, n));
    for (const [i, b] of [ours, from, theirs].entries()) {
      writeFileSync(paths[i] as string, await this.text(b));
    }
    const r = await this.exec(["merge-file", "-p", ...paths]);
    if (!r.ok) return null;
    if (f === TASKS_FILE ? parseTasks(r.out).problems.length > 0 : config(r.out) === null) {
      return null;
    }
    const result = join(this.dir, "merged");
    writeFileSync(result, r.out);
    return this.must(["hash-object", "-w", "--no-filters", "--", result]);
  }

  /** Shows every command that this makes others run: to publish is to approve them. */
  private async approve(base: string, files: ReadonlyMap<Name, Version>): Promise<void> {
    const lines: string[] = [];
    const more: string[] = [];
    const show = (what: string, command: string): void => {
      lines.push(`  ${what}: ${clean(command, 2_000)}`);
    };
    const old = async (f: Name): Promise<string> => (await this.git.fileAt(base, f)) ?? "";
    const c = files.get(CONFIG_FILE);
    if (c !== undefined) {
      const [is, was] = [
        unknownSettings(json(c.text)),
        unknownSettings(json(await old(CONFIG_FILE))),
      ];
      const news = [...new Set([...is.keys(), ...was.keys()])].filter(
        (k) => JSON.stringify(is.get(k)) !== JSON.stringify(was.get(k)),
      );
      if (news.length > 0) {
        throw new Fail(
          `this version of Crewlatch doesn't know these settings: ${clean(news.join(", "), 300)}. If that isn't a typo in ${CONFIG_FILE}, publish it with the version that has them. Nothing was published`,
        );
      }
      const [now, before] = [config(c.text), config(await old(CONFIG_FILE))];
      if (now?.test_cmd !== undefined && now.test_cmd !== before?.test_cmd) {
        show("every merge (test_cmd)", now.test_cmd);
      }
      if (now !== null && before !== null) {
        const text = (v: unknown): string =>
          v === undefined ? "nothing" : clean(JSON.stringify(v), 300);
        const [n, b] = [now, before] as Array<Record<string, unknown>>;
        for (const k of new Set([...Object.keys(before), ...Object.keys(now)])) {
          const [is, was] = [text(n?.[k]), text(b?.[k])];
          if (is !== was && (k !== "test_cmd" || now.test_cmd === undefined)) {
            more.push(`  ${k} is ${is} now, and was ${was}`);
          }
        }
      }
    }
    const t = files.get(TASKS_FILE);
    if (t !== undefined) {
      const before = new Map(
        parseTasks(await old(TASKS_FILE)).tasks.map((x) => [x.spec.id, x.spec.done_when]),
      );
      for (const { spec } of parseTasks(t.text).tasks) {
        if (before.get(spec.id) !== spec.done_when) show(safeName(spec.id, 64), spec.done_when);
        before.delete(spec.id);
      }
      if (before.size > 0) {
        more.push(
          `  tasks.yaml no longer has ${[...before.keys()].map((k) => clean(k, 64)).join(", ")}`,
        );
      }
    }
    if (lines.length > 0) {
      lines.unshift("New or changed commands, which merges will run on your team's machines:");
    }
    if (more.length > 0) more.unshift("Also changed, for everyone:");
    for (const l of [...lines, ...more]) this.io.out(l);
  }

  private async commit(base: string, files: ReadonlyMap<Name, Version>): Promise<string> {
    const env = { GIT_INDEX_FILE: join(this.dir, "index") };
    await this.must(["read-tree", base], env);
    for (const [f, { blob }] of files) {
      await this.must(["update-index", "--add", "--cacheinfo", `100644,${blob},${f}`], env);
    }
    const tree = await this.must(["write-tree"], env);
    const message = `Publish ${[...files.keys()].join(" and ")}`;
    return this.must(["commit-tree", tree, "-p", base, "-m", message]);
  }

  private last(): Last {
    try {
      const r = LastSchema.safeParse(JSON.parse(readFileSync(this.lastPath, "utf8")));
      return r.success && r.data.branch === this.branch ? r.data.files : {};
    } catch {
      return {};
    }
  }
  private async remember(commit: string): Promise<void> {
    const files = this.last();
    for (const [f, here] of this.here) {
      const there = await this.blob(`${commit}:${f}`);
      if (there !== null) files[f] = { here, there };
    }
    writePrivate(this.lastPath, `${JSON.stringify({ branch: this.branch, files })}\n`);
  }

  /** Uncommitted copies here would keep git from switching to a task's branch. */
  private async settle(published: string): Promise<void> {
    const files = [...this.here.keys()]; // by now, each is there, or a newer one that has it
    const r = await this.exec(["status", "--porcelain", "--", ...files]);
    if (!r.ok || r.out.trim() === "") return;
    this.io.out("Your own copies aren't committed, and git won't switch branches over them.");
    this.io.out("To settle that:");
    this.io.out(`  git checkout origin/${this.branch} -- ${files.join(" ")}`);
    if (!personHere(this.io) || !(await saysYes(this.io, "Do that now?"))) return;
    // What is there now was made from the copies that we read. A newer one would be lost.
    for (const f of files) {
      const now = await this.exec(["hash-object", `--path=${f}`, "--", f]);
      if (!now.ok || now.out.trim() !== this.here.get(f)) {
        this.io.out("They changed while this waited, so they stay as they are.");
        return;
      }
    }
    let done = await this.exec(["checkout", published, "--", ...files]);
    if (done.ok && currentBranch(this.repo) === this.branch) {
      done = await this.exec(["merge", ...FORWARD, published]);
    }
    this.io.out(
      done.ok
        ? "This clone's copies are the published ones now."
        : `That didn't work. git said: ${clean(done.err, 300)}`,
    );
  }
}

const json = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
const config = (text: string): CrewlatchJson | null => {
  const r = CrewlatchJsonSchema.safeParse(json(text));
  return r.success ? r.data : null;
};
