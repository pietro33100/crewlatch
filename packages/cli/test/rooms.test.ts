// SPDX-License-Identifier: Apache-2.0
import { execSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Credentials, findRepo } from "../../local/src/repo.js";
import { credentialsArePrivate, onlyFor, parseSid, TOOLS_RULE, windowsAcl } from "../src/files.js";
import { asMember, relayUrl } from "../src/relay.js";
import { Bench, git, RELAY } from "./support/bench.js";

let b: Bench;
beforeEach(() => {
  b = new Bench();
});
afterEach(() => b.remove());
const read = (p: string): unknown => JSON.parse(readFileSync(p, "utf8"));
const localSettings = (repo: string): string => join(repo, ".claude", "settings.local.json");

describe("room create", () => {
  it("makes the room, the config, private credentials and the integration branch", async () => {
    expect(await b.create("--label", "laptop", "--shared", "pnpm-lock.yaml")).toBe(0);
    expect(read(join(b.repo, ".crewlatch.json"))).toEqual({
      relay: RELAY,
      room: "r_cli",
      integration_branch: "hack/main",
      shared_paths: ["pnpm-lock.yaml"],
    });
    expect(b.credentials()).toMatchObject({
      relay_url: RELAY,
      room: "r_cli",
      machine_label: "laptop",
    });
    if (process.platform !== "win32") {
      expect(statSync(join(b.repo, ".git/crewlatch/credentials.json")).mode & 0o777).toBe(0o600);
    }
    expect(git(b.repo, "branch", "--list", "hack/main")).toContain("hack/main");
    expect(b.hub.relay.engine.state.settings.shared_paths).toEqual(["pnpm-lock.yaml"]);
    expect(b.invite).toMatch(/^[0-9A-Z]{26}$/);
    // Nothing is pushed or committed, and the token and the secret are never shown.
    expect(git(b.repo, "status", "--short")).toBe("?? .crewlatch.json");
    expect(b.out).not.toContain(b.credentials().token);
    expect(b.out).not.toContain("the-create-secret");
    expect(b.out).toContain(`claude --plugin-dir "${b.plugin}"`);
  });

  it("labels the machine without naming it", async () => {
    await b.create();
    expect(b.credentials().machine_label).toMatch(/^machine-[0-9a-f]{4}$/);
  });

  describe("the steps it prints", () => {
    /** Runs them, then looks at what a teammate gets: on arrival, and on a task's branch. */
    const follow = (): { arrival: boolean; task: boolean; branch: string } => {
      const steps = b.out.split("\n").filter((l) => l.startsWith("  git "));
      for (const s of steps) {
        execSync(s, {
          cwd: b.repo,
          stdio: "ignore",
          env: {
            ...process.env,
            ...{ GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid" },
            ...{ GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" },
          },
        });
      }
      const theirs = join(b.dir, "theirs");
      git(b.dir, "clone", "-q", join(b.dir, "origin"), "theirs");
      const told = /They (?:pull|check out (\S+)), then run: crewlatch join/.exec(b.out);
      if (told?.[1] !== undefined) git(theirs, "switch", "-q", told[1]);
      const has = () => existsSync(join(theirs, ".crewlatch.json"));
      const arrival = told !== null && has();
      git(theirs, "switch", "-q", "-c", "task/x", "origin/hack/main");
      return { arrival, task: has(), branch: git(b.repo, "branch", "--show-current") };
    };
    const commit = (name: string): void => {
      writeFileSync(join(b.repo, name), name);
      git(b.repo, "add", name);
      git(b.repo, "commit", "-q", "-m", name);
    };
    beforeEach(() => {
      git(b.dir, "init", "-q", "--bare", "-b", "main", "origin");
      git(b.repo, "remote", "add", "origin", join(b.dir, "origin"));
    });

    it("give everyone the config in a new repo", async () => {
      await b.create();
      expect(b.out).toContain("Made the integration branch hack/main from HEAD");
      expect(follow()).toEqual({ arrival: true, task: true, branch: "main" });
    });

    it("do so from the integration branch itself", async () => {
      git(b.repo, "push", "-q", "origin", "main");
      git(b.repo, "switch", "-q", "-c", "hack/main");
      await b.create();
      expect(b.out).toContain("already here");
      expect(follow()).toEqual({ arrival: true, task: true, branch: "hack/main" });
    });

    it("do so when the integration branch has gone its own way", async () => {
      git(b.repo, "switch", "-q", "-c", "hack/main");
      commit("theirs.txt");
      git(b.repo, "switch", "-q", "main");
      commit("ours.txt");
      git(b.repo, "push", "-q", "origin", "main");
      await b.create();
      expect(follow()).toEqual({ arrival: true, task: true, branch: "hack/main" });
    });

    it("do so when only the remote has the integration branch", async () => {
      git(b.repo, "switch", "-q", "-c", "hack/main");
      commit("theirs.txt");
      git(b.repo, "push", "-q", "origin", "main", "hack/main");
      git(b.repo, "switch", "-q", "main");
      git(b.repo, "branch", "-D", "hack/main");
      await b.create();
      expect(b.out).toContain("Made the integration branch hack/main from origin/hack/main");
      expect(follow()).toEqual({ arrival: true, task: true, branch: "hack/main" });
    });

    it("do so in a repo without a commit, and on a detached HEAD", async () => {
      git(b.repo, "update-ref", "-d", "HEAD");
      expect(await b.create()).toBe(0);
      expect(b.out).toContain("no commit yet");
      expect(follow()).toEqual({ arrival: true, task: true, branch: "main" });
    });

    it("never put a branch's odd name into a command", async () => {
      git(b.repo, "switch", "-q", "-c", "x;touch$IFS$PWD/pwned");
      git(b.repo, "push", "-q", "origin", "HEAD:main");
      await b.create();
      expect(b.out).not.toContain("pwned");
      expect(follow()).toEqual({ arrival: true, task: true, branch: "hack/main" });
    });
  });

  it("won't make a second room when the integration branch already has one", async () => {
    await b.create();
    git(b.repo, "add", ".crewlatch.json");
    git(b.repo, "commit", "-q", "-m", "room");
    git(b.repo, "update-ref", "refs/remotes/origin/hack/main", "HEAD");
    git(b.repo, "branch", "-f", "hack/main", "HEAD~1");
    git(b.repo, "reset", "-q", "--hard", "HEAD~1");
    const before = b.requests.length;
    expect(await b.create("--replace")).toBe(1);
    expect(b.out).toContain("origin/hack/main already has .crewlatch.json");
    expect(b.requests.length).toBe(before);
    git(b.repo, "reset", "-q", "--hard", "origin/hack/main");
    expect(await b.create()).toBe(1);
    expect(b.out).toContain("already here, so this repo has a room");
  });

  it("changes nothing when it can't go ahead", async () => {
    const tries: Array<[string[], RegExp]> = [
      [["room", "create", "--name", "Ada"], /--relay/],
      [["room", "create", "--relay", RELAY], /--name/],
      [["room", "create", "--relay", "ws://example.com", "--name", "A"], /must be wss/],
      [["room", "create", "--relay", RELAY, "--name", "a/b"], /that name won't do/],
      [["room", "create", "--relay", RELAY, "--name", "A", "--label", "/x"], /label won't do/],
      [["room", "create", "--relay", RELAY, "--name", "A", "--policy", "x"], /--policy isn't/],
      [["room", "create", "--relay", RELAY, "--name", "A", "--shared", "*.ts"], /--shared isn't/],
      [["room", "create", "--relay", RELAY, "--name", "A", "--branch", "a..b"], /--branch isn't/],
    ];
    for (const [args, why] of tries) {
      expect(await b.run(args), args.join(" ")).not.toBe(0);
      expect(b.out).toMatch(why);
    }
    b.env.CREWLATCH_CREATE_SECRET = "wrong";
    expect(await b.create()).toBe(1);
    expect(b.out).toContain("the relay refused: creating a room needs the relay's create secret");
    b.env.CREWLATCH_CREATE_SECRET = undefined;
    expect(await b.create()).toBe(1);
    expect(b.out).toContain("CREWLATCH_CREATE_SECRET");
    expect(await b.run(["room", "create"], b.home)).toBe(1);
    expect(b.out).toContain("inside a git repository");
    expect([existsSync(join(b.repo, ".crewlatch.json")), b.credentials()]).toEqual([false, {}]);
  });

  it("says so when the address isn't a relay, or nobody is there", async () => {
    b.respond = async () => new Response("<html>", { status: 200 });
    await b.create();
    expect(b.out).toContain("an answer that isn't Crewlatch's (HTTP 200)");
    b.respond = async () => {
      throw new TypeError("fetch failed");
    };
    await b.create();
    expect(b.out).toContain(`can't reach the relay at ${RELAY}`);
  });

  it("won't print an invite code that isn't one", async () => {
    b.respond = async () =>
      Response.json({
        ...{ room_id: "r_x", member_id: "m_x", token: "tok" },
        invite: { code: "\u001b]0;evil\u0007X", expires_at: 1, uses: 1 },
      });
    expect(await b.create()).toBe(1);
    expect(b.out).toContain("an answer that isn't Crewlatch's");
    expect(b.out).not.toContain("evil");
  });

  it("asks a person for what's missing, without echoing the secret", async () => {
    b.env.CREWLATCH_CREATE_SECRET = undefined;
    b.interactive = true;
    b.answers = ["Ada", "the-create-secret", "n"];
    expect(await b.run(["room", "create", "--relay", RELAY])).toBe(0);
    expect(b.asked.map((q) => q.split(" ")[0])).toEqual(["Your", "The", "Let"]);
  });
});

describe("who can read the credentials", () => {
  it("is only this user, by this machine's own account of it", async () => {
    expect(await b.create()).toBe(0);
    const repo = findRepo(b.repo);
    if (repo === null) throw new Error("no repo");
    b.env = {}; // whatever the environment says, or doesn't
    const file = join(b.repo, ".git", "crewlatch", "credentials.json");
    const why =
      process.platform === "win32"
        ? JSON.stringify([
            execSync("%SystemRoot%\\System32\\whoami /user", { encoding: "utf8" }),
            windowsAcl(dirname(file)),
            windowsAcl(file),
          ])
        : execSync(`ls -l "${file}"`, { encoding: "utf8" });
    expect(credentialsArePrivate(b.io(), repo), why).toBe(true);
  });

  it.runIf(process.platform === "win32")("notices when someone else can read them", async () => {
    expect(await b.create()).toBe(0);
    const repo = findRepo(b.repo);
    if (repo === null) throw new Error("no repo");
    const file = join(b.repo, ".git", "crewlatch", "credentials.json");
    // S-1-1-0 is Everyone, whatever this Windows calls it.
    execSync(`%SystemRoot%\\System32\\icacls "${file}" /grant *S-1-1-0:R`);
    expect(credentialsArePrivate(b.io(), repo), windowsAcl(file) ?? "").toBe(false);
  });

  it("reads what Windows writes down about access", () => {
    const me = "S-1-5-21-1-2-3-1001";
    expect(parseSid(`"pc-1\\ada","${me}"\r\n`)).toBe(me);
    expect(parseSid("ERROR: Access is denied.")).toBeNull();
    const acl = (...entries: string[]): boolean | null =>
      onlyFor(`credentials.json\r\nD:AI${entries.map((e) => `(${e})`).join("")}\r\n`, me);
    const mine = `A;ID;FA;;;${me}`;
    expect(acl(mine)).toBe(true);
    expect(acl("A;ID;FA;;;SY", "A;ID;FA;;;BA", mine)).toBe(true); // as in Windows' own user folders
    expect(acl(mine, "D;;FA;;;WD")).toBe(true); // keeps everyone out
    expect(acl(mine, "A;ID;0x1200a9;;;BU")).toBe(false); // Users
    expect(acl(mine, "A;;FR;;;WD")).toBe(false); // Everyone
    expect(acl(mine, "A;;FR;;;S-1-5-21-1-2-3-1002")).toBe(false);
    expect(acl(mine, "XA;;FR;;;WD;(Member_of {SID(BA)})")).toBe(false);
    expect(onlyFor("credentials.json\r\nD:NO_ACCESS_CONTROL\r\n", me)).toBe(false);
    expect(acl()).toBeNull();
    expect(onlyFor("", me)).toBeNull();
  });
});

describe("relay addresses", () => {
  it("accepts what people paste, and nothing unencrypted off this machine", () => {
    expect(relayUrl("https://relay.example.com/")).toBe("wss://relay.example.com");
    expect(relayUrl("relay.example.com")).toBe("wss://relay.example.com");
    expect(relayUrl("http://127.0.0.1:8787")).toBe(RELAY);
    expect(relayUrl("localhost:8787")).toBe("ws://localhost:8787");
    for (const bad of ["http://example.com", "ftp://x", "wss://user@x", ""]) {
      expect(() => relayUrl(bad), bad).toThrow("must be wss");
    }
  });
});

describe("invite and join", () => {
  it("lets a second person in, once per invite use, and shows where the code goes", async () => {
    await b.create();
    const theirs = b.clone("theirs");
    expect(await b.run(["invite", "--uses", "1", "--hours", "2"])).toBe(0);
    const code = b.invite;
    expect(b.out).toContain("It works once, for 2 hours, as a member.");
    expect(await b.run(["join", code.toLowerCase(), "--name", "Bo"], theirs)).toBe(0);
    expect(b.out).toContain(`Joining room r_cli on ${RELAY}`);
    expect(b.out).toContain("Joined as Bo.");
    expect(b.out).not.toContain(b.credentials(theirs).token);
    expect(b.credentials(theirs).member_id).not.toBe(b.credentials().member_id);
    // Joining twice doesn't spend another use or lose the first token.
    const before = b.credentials(theirs);
    expect(await b.run(["join", code, "--name", "Bo"], theirs)).toBe(0);
    expect(b.out).toContain("already in room r_cli");
    expect(b.credentials(theirs)).toEqual(before);
    expect(await b.run(["join", code, "--name", "Cy", "--replace"], theirs)).toBe(1);
    expect(b.out).toContain("the relay refused: invalid or expired invite");
    expect(b.credentials(theirs)).toEqual(before);
    // Members can't invite.
    expect(await b.run(["invite"], theirs)).toBe(1);
    expect(b.out).toContain("the relay refused:");
  });

  it("warns when an invite is for an admin", async () => {
    await b.create();
    expect(await b.run(["invite", "--admin"])).toBe(0);
    expect(b.out).toContain("ADMIN");
  });

  it("never sends a local path or the token", async () => {
    await b.create();
    const repo = findRepo(b.repo);
    if (repo === null) throw new Error("no repo");
    const creds = b.credentials() as unknown as Credentials;
    for (const text of [join(b.repo, "src/a.ts"), creds.token, homedir()]) {
      const r = await asMember(b.io(), creds, repo.root, (m) => m.cmd("invite_create", { text }));
      expect(r).toMatchObject({ ok: true, value: { ok: false, code: "bad_request" } });
    }
    const sent = b.hub.sockets.flatMap((s) => s.sentByClient.slice(1)).join("\n");
    expect(sent).not.toContain(b.repo);
    expect(sent).not.toContain(creds.token);
  });

  it("explains itself outside a room, without a code, and with the relay gone", async () => {
    expect(await b.run(["join", "X", "--name", "Bo"])).toBe(1);
    expect(b.out).toContain("no .crewlatch.json here");
    expect(await b.run(["invite"])).toBe(1);
    await b.create();
    const theirs = b.clone("theirs");
    expect(await b.run(["join"], theirs)).toBe(64);
    expect(await b.run(["invite"], theirs)).toBe(1);
    expect(b.out).toContain("hasn't joined the room");
  });

  it("won't silently replace the token of another room", async () => {
    await b.create();
    const { invite } = b;
    const config = join(b.repo, ".crewlatch.json");
    writeFileSync(config, JSON.stringify({ relay: "wss://other.example", room: "r_cli" }));
    expect(await b.run(["join", invite, "--name", "Ada"])).toBe(1);
    expect(b.out).toContain("--replace");
    expect(b.requests.length).toBe(1); // the code didn't go to the other relay
    expect(b.credentials().relay_url).toBe(RELAY);
  });
});

describe("the y/N about tool prompts (A12)", () => {
  it("is asked only of a person, and only yes changes anything", async () => {
    await b.create();
    expect([b.asked, existsSync(localSettings(b.repo))]).toEqual([[], false]);
    b.interactive = true;
    for (const no of ["", "n", "nope"]) {
      b.answers = [no];
      await b.run(["join"]);
      expect(existsSync(localSettings(b.repo))).toBe(false);
    }
    mkdirSync(join(b.repo, ".claude"));
    writeFileSync(localSettings(b.repo), '{"model":"x","permissions":{"allow":["Bash(ls)"]}}');
    b.answers = ["y"];
    await b.run(["join"]);
    expect(read(localSettings(b.repo))).toEqual({
      model: "x",
      permissions: { allow: ["Bash(ls)", TOOLS_RULE] },
    });
    expect(git(b.repo, "status", "--short")).not.toContain("settings.local.json");
    b.asked = [];
    await b.run(["join"]); // already allowed: nothing to ask
    expect(b.asked).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("keeps the file's mode, and a link a link", async () => {
    await b.create();
    b.interactive = true;
    const real = join(b.home, "settings.json");
    writeFileSync(real, "{}", { mode: 0o600 });
    mkdirSync(join(b.repo, ".claude"));
    symlinkSync(real, localSettings(b.repo));
    b.answers = ["y"];
    await b.run(["join"]);
    expect(lstatSync(localSettings(b.repo)).isSymbolicLink()).toBe(true);
    expect(read(real)).toEqual({ permissions: { allow: [TOOLS_RULE] } });
    expect(statSync(real).mode & 0o777).toBe(0o600);
  });

  it("leaves a committed or damaged settings file alone", async () => {
    b.interactive = true;
    b.answers = ["n"];
    await b.create();
    mkdirSync(join(b.repo, ".claude"));
    writeFileSync(localSettings(b.repo), "{ not json");
    b.answers = ["y"];
    await b.run(["join"]);
    expect(b.out).toContain("isn't valid JSON, so it wasn't changed");
    expect(readFileSync(localSettings(b.repo), "utf8")).toBe("{ not json");
    writeFileSync(localSettings(b.repo), "{}");
    git(b.repo, "add", "-f", ".claude/settings.local.json");
    b.answers = ["yes"];
    await b.run(["join"]);
    expect(b.out).toContain("is committed in this repo, so it wasn't changed");
    expect(readFileSync(localSettings(b.repo), "utf8")).toBe("{}");
  });
});

describe("say", () => {
  const last = () => b.hub.relay.engine.state.messages.at(-1);

  it("speaks as the person: to everyone, or to someone by name", async () => {
    await b.create();
    expect(await b.run(["say", "Demo", "at", "5"])).toBe(0);
    expect(b.out).toBe("Sent to everyone.\n");
    const { member_id } = b.credentials();
    expect(last()).toMatchObject({
      from: { member_id, agent_id: null },
      to: "all",
      text: "Demo at 5",
      priority: "normal",
    });
    expect(await b.run(["say", "--to", "ada", "--urgent", 'it\'s -- "broken"'])).toBe(0);
    expect(b.out).toBe("Sent to ada, as urgent.\n");
    expect(last()).toMatchObject({ to: `member:${member_id}`, priority: "urgent" });
    expect(last()?.text).toBe('it\'s -- "broken"');
    expect(await b.run(["say", "--urgent", "everyone stop"])).toBe(0); // a person may
  });

  it("says what's wrong, and sends nothing", async () => {
    await b.create();
    expect(await b.run(["say"])).toBe(64);
    expect(await b.run(["say", "x".repeat(501)])).toBe(1);
    expect(b.out).toContain("501 characters");
    expect(await b.run(["say", "--to", "nobody", "hi"])).toBe(1);
    expect(b.out).toContain("nobody in the room has that name");
    expect(last()).toBeUndefined();
    await b.run(["say", "hi"]);
    expect(await b.run(["say", "hi"])).toBe(1);
    expect(b.out).toContain("not sent: you sent them the same text");
    expect(await b.run(["say", "hi"], b.home)).toBe(1);
  });
});

describe("the command line", () => {
  it("helps, and says what's wrong with bad usage", async () => {
    expect(await b.run(["--help"])).toBe(0);
    expect(b.out).toContain("crewlatch room create");
    expect(await b.run([])).toBe(64);
    expect(await b.run(["--version"])).toBe(0);
    for (const args of [
      ["frobnicate"],
      ["room", "delete"],
      ["invite", "--uses", "0"],
      ["invite", "--hours", "1.5"],
      ["invite", "extra"],
      ["doctor", "--nope"],
    ]) {
      expect(await b.run(args), args.join(" ")).toBe(64);
      expect(b.out).toContain("See: crewlatch --help");
    }
  });

  it("needs the source checkout for relay dev, and says so", async () => {
    expect(await b.run(["relay", "dev"])).toBe(1);
    expect(b.out).toContain("needs a checkout");
  });
});
