// SPDX-License-Identifier: Apache-2.0
// Finding the repo and loading its config. Git itself is the reference: the
// file-reading code must agree with `git rev-parse` for clones and worktrees.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Credentials,
  credentialsPath,
  findRepo,
  loadRepo,
  repoKey,
  writeCredentials,
} from "../src/repo.js";

const creds: Credentials = {
  relay_url: "ws://127.0.0.1:8787",
  room: "r_demo",
  member_id: "m_ada",
  token: "not-a-real-token",
  machine_label: "machine-1a2b",
};

let dir: string;
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
const init = (name: string): string => {
  const root = join(dir, name);
  mkdirSync(root);
  git(root, "init", "-q");
  git(root, "commit", "-q", "--allow-empty", "-m", "first");
  return root;
};
const config = (root: string, extra: Record<string, unknown> = {}): void =>
  writeFileSync(
    join(root, ".crewlatch.json"),
    JSON.stringify({ relay: creds.relay_url, room: creds.room, ...extra }),
  );

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "crewlatch-repo-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("findRepo", () => {
  it("agrees with git from the root, a subdirectory and a linked worktree", () => {
    const root = init("a");
    const wt = join(dir, "wt");
    git(root, "worktree", "add", "-q", "-b", "side", wt);
    mkdirSync(join(root, "src/deep"), { recursive: true });
    for (const cwd of [root, join(root, "src/deep"), wt]) {
      const r = findRepo(cwd);
      expect(r?.root).toBe(realpathSync.native(git(cwd, "rev-parse", "--show-toplevel")));
      const common = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
      expect(r?.commonDir).toBe(realpathSync.native(common));
    }
    expect(repoKey(findRepo(wt)?.commonDir ?? "")).toBe(repoKey(findRepo(root)?.commonDir ?? "x"));
  });

  it("starts from the nearest existing ancestor, for a file that doesn't exist yet", () => {
    const root = init("a");
    expect(findRepo(join(root, "new/dir/file.ts"))?.root).toBe(root);
  });

  it("returns null outside any repo, and for a broken .git file", () => {
    expect(findRepo(dir)).toBeNull();
    const broken = join(dir, "broken");
    mkdirSync(broken);
    writeFileSync(join(broken, ".git"), "gitdir: ../nowhere\n");
    expect(findRepo(broken)).toBeNull();
    writeFileSync(join(broken, ".git"), "nonsense");
    expect(findRepo(broken)).toBeNull();
  });

  it("gives repo keys that don't contain the path", () => {
    const key = repoKey("/Users/someone/secret-project/.git");
    expect(key).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("loadRepo", () => {
  it("is unconfigured without a repo or without .crewlatch.json", () => {
    expect(loadRepo(dir).kind).toBe("unconfigured");
    expect(loadRepo(init("a")).kind).toBe("unconfigured");
  });

  it("is not joined until credentials exist, then ready", () => {
    const root = init("a");
    config(root);
    expect(loadRepo(root).kind).toBe("not_joined");
    writeCredentials(findRepo(root)?.commonDir ?? "", creds);
    const r = loadRepo(join(root));
    expect(r.kind).toBe("ready");
    if (r.kind === "ready") {
      expect(r.creds).toEqual(creds);
      expect(r.config.edit_policy).toBe("auto-lease");
    }
  });

  it("shares credentials with a linked worktree", () => {
    const root = init("a");
    config(root);
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "config");
    writeCredentials(findRepo(root)?.commonDir ?? "", creds);
    const wt = join(dir, "wt");
    git(root, "worktree", "add", "-q", "-b", "side", wt);
    expect(loadRepo(wt).kind).toBe("ready");
  });

  it("refuses when a commit points the repo at another relay or room", () => {
    const root = init("a");
    writeCredentials(findRepo(root)?.commonDir ?? "", creds);
    config(root, { relay: "wss://evil.example" });
    expect(loadRepo(root).kind).toBe("mismatch");
    config(root, { room: "r_other" });
    expect(loadRepo(root).kind).toBe("mismatch");
    // The same relay written with a trailing slash or a different host case isn't a redirect.
    config(root, { relay: "ws://127.0.0.1:8787/" });
    expect(loadRepo(root).kind).toBe("ready");
  });

  it("isn't switched off by a setting that only a teammate's newer version knows", () => {
    const root = init("a");
    writeCredentials(findRepo(root)?.commonDir ?? "", creds);
    config(root, { from_the_future: true, guard: { people: "block", bots: "warn" } });
    const r = loadRepo(root);
    expect(r).toMatchObject({ kind: "ready", config: { guard: { people: "block" } } });
    expect(JSON.stringify(r)).not.toContain("future");
  });

  it("reports invalid files without echoing their content", () => {
    const root = init("a");
    writeFileSync(join(root, ".crewlatch.json"), '{"relay":"http://leak-me.example"}');
    const bad = loadRepo(root);
    expect(bad.kind).toBe("invalid_config");
    expect(JSON.stringify(bad)).not.toContain("leak-me");
    config(root);
    const path = credentialsPath(findRepo(root)?.commonDir ?? "");
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, '{"token":"leak-me-too"}');
    const badCreds = loadRepo(root);
    expect(badCreds.kind).toBe("invalid_credentials");
    expect(JSON.stringify(badCreds)).not.toContain("leak-me");
  });

  it.skipIf(process.platform === "win32")("writes credentials as 0600 in a 0700 directory", () => {
    const root = init("a");
    const common = findRepo(root)?.commonDir ?? "";
    writeCredentials(common, creds);
    writeCredentials(common, { ...creds, token: "second" });
    expect(statSync(credentialsPath(common)).mode & 0o777).toBe(0o600);
    expect(statSync(join(credentialsPath(common), "..")).mode & 0o777).toBe(0o700);
  });
});
