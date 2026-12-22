// SPDX-License-Identifier: Apache-2.0
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TOOLS_RULE } from "../src/files.js";
import { relayUrl } from "../src/relay.js";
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
    expect(b.out).toContain("git push -u origin hack/main");
    expect(b.out).not.toContain(b.credentials().token);
    expect(b.out).not.toContain("the-create-secret");
    expect(b.out).toContain(`claude --plugin-dir "${b.plugin}"`);
  });

  it("labels the machine without naming it", async () => {
    await b.create();
    expect(b.credentials().machine_label).toMatch(/^machine-[0-9a-f]{4}$/);
  });

  it("starts the integration branch from the remote's, if there is one", async () => {
    git(b.repo, "update-ref", "refs/remotes/origin/hack/main", "HEAD");
    await b.create();
    expect(b.out).toContain("Made the integration branch hack/main from origin/hack/main");
    await b.run(["room", "create", "--relay", RELAY, "--name", "Ada"]);
    expect(b.out).toContain("already here, so this repo has a room");
  });

  it("explains an empty repo, and works anyway", async () => {
    git(b.repo, "update-ref", "-d", "HEAD");
    expect(await b.create()).toBe(0);
    expect(b.out).toContain("Couldn't make the integration branch hack/main");
    expect(b.out).not.toContain("git push -u origin");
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

  it("asks a person for what's missing, without echoing the secret", async () => {
    b.env.CREWLATCH_CREATE_SECRET = undefined;
    b.interactive = true;
    b.answers = ["Ada", "the-create-secret", "n"];
    expect(await b.run(["room", "create", "--relay", RELAY])).toBe(0);
    expect(b.asked.map((q) => q.split(" ")[0])).toEqual(["Your", "The", "Let"]);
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
