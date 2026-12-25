// SPDX-License-Identifier: Apache-2.0
// Doctor's judgement and its loudness. The probe itself is tested against the
// real Claude Code by the contract tests; here it is scripted.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Behaviour, DataDir } from "../../local/src/data.js";
import { PONG } from "../../local/src/guard-files.js";
import type { DoctorDeps } from "../src/doctor/doctor.js";
import { redact } from "../src/doctor/doctor.js";
import type { Outcome, ProbeOptions } from "../src/probe/probe.js";
import { Bench } from "./support/bench.js";

const V = "2.1.355";
const ok: Outcome = { result: "pass", detail: "probed fine" };
const bad: Outcome = { result: "fail", detail: "probed broken" };
const unknown: Outcome = { result: "not_checked", detail: "couldn't probe" };

let b: Bench;
let probes: ProbeOptions[];
let results: Record<Behaviour, Outcome>;
beforeEach(async () => {
  b = new Bench();
  probes = [];
  results = { u1: ok, u2: ok, u3: ok, u4: ok };
  await b.create();
});
afterEach(() => b.remove());

const deps = (over: Partial<DoctorDeps> = {}): DoctorDeps => ({
  findClaude: () => "/bin/claude",
  claudeVersion: () => V,
  probeHooks: async (o) => {
    probes.push(o);
    return { u1: results.u1, u3: results.u3, session: "s" };
  },
  probeResume: async (o) => {
    probes.push(o);
    return results.u2;
  },
  probeWake: async (o) => {
    probes.push(o);
    return results.u4;
  },
  managedDir: join(b.dir, "managed"),
  node: "v24.15.0",
  ...over,
});
const doctor = (args: string[] = [], over: Partial<DoctorDeps> = {}): Promise<number> =>
  b.run(["doctor", ...args], b.repo, deps(over));
const data = (): DataDir => {
  const d = join(b.home, ".claude", "plugins", "data", "crewlatch-inline");
  mkdirSync(d, { recursive: true });
  return new DataDir(d);
};
const compat = (platform: string = process.platform): void =>
  writeFileSync(
    join(b.plugin, "compat.json"),
    JSON.stringify({ passed: { [V]: { [platform]: "2026-12-22" } } }),
  );
const lineOf = (text: string): string => b.out.split("\n").find((l) => l.includes(text)) ?? "";

describe("U1 to U4", () => {
  it("passes a version the contract tests cover, without probing", async () => {
    compat();
    expect(await doctor()).toBe(0);
    expect(b.out.match(/ PASS {2}U[1234]/g)?.length).toBe(4);
    expect(b.out).toContain("contract tests passed on this version (2026-12-22)");
    expect(b.out).toContain("All good.");
    expect(probes).toEqual([]);
  });

  it("probes a version it doesn't know by itself, and remembers the answer", async () => {
    compat("some-other-platform");
    const d = data();
    expect(await doctor()).toBe(0);
    expect(b.out).toContain("throwaway session");
    expect(probes.map((p) => [p.claude, p.listHook])).toEqual([
      ["/bin/claude", false],
      ["/bin/claude", false],
      ["/bin/claude", false],
    ]);
    expect(d.readVerdict(V, "u2")).toMatchObject({ verdict: "ok", by: "probe" });
    probes = [];
    expect(await doctor()).toBe(0);
    expect(probes).toEqual([]);
    expect(await doctor(["--probe"])).toBe(0);
    expect(probes.length).toBe(3);
  });

  for (const u of ["u1", "u2", "u3", "u4"] as const) {
    it(`is loud when ${u.toUpperCase()} is broken: top, bottom, and exit code 1`, async () => {
      results[u] = bad;
      expect(await doctor()).toBe(1);
      const ID = u.toUpperCase();
      expect(b.out).toContain(`FAIL  ${ID}`);
      expect(b.out).toContain("How to fix it:");
      const banner = "CREWLATCH IS NOT WORKING PROPERLY";
      const [top = "", middle = "", tail = ""] = b.out.split(banner);
      const what = {
        u1: "NOT BEING CHECKED",
        u2: "PREVIOUS AGENT",
        u3: "AT LAUNCH",
        u4: "DON'T WAKE",
      }[u];
      expect(top).not.toContain("ok   ");
      expect(top.split("\n").length).toBeLessThan(6);
      for (const part of [middle, tail]) expect(part).toContain(what);
      expect(middle).toContain(`FAIL  ${ID}`);
      expect(b.out).not.toContain("All good");
      expect(b.out).not.toContain(`PASS  ${ID}`);
    });
  }

  it("never shows an unchecked behaviour as a pass: exit code 2, and how to check by hand", async () => {
    results.u2 = unknown;
    expect(await doctor()).toBe(2);
    expect(b.out).toContain("NOT CHECKED  U2");
    expect(b.out).toContain("By hand:");
    expect(b.out).not.toContain("PASS  U2");
    expect(b.out).toContain("NOT everything could be checked");
    results.u1 = bad;
    expect(await doctor()).toBe(1); // broken outranks unchecked
  });

  it("lets a recorded failure beat compat.json", async () => {
    compat();
    data().noteVerdict(V, "u1", { verdict: "broken", by: "session" }, Date.UTC(2026, 11, 20));
    results.u1 = unknown;
    expect(await doctor()).toBe(1);
    expect(b.out).toContain(
      "failed in one of your own sessions on 2026-12-20, and couldn't be checked",
    );
    results.u1 = ok; // only a fresh probe clears it, and it says what had happened
    expect(await doctor()).toBe(0);
    expect(b.out).toContain("It had failed in one of your own sessions");
    expect(data().readVerdict(V, "u1")).toMatchObject({ verdict: "ok", by: "probe" });
  });

  it("trusts what your own sessions have shown", async () => {
    const d = data();
    for (const u of ["u1", "u2", "u3", "u4"] as const) {
      d.noteVerdict(V, u, { verdict: "ok", by: "session" }, 1);
    }
    expect(await doctor()).toBe(0);
    expect(b.out).toContain("seen working in your own sessions");
    expect(probes).toEqual([]);
  });

  it("turns the fallback on, and then checks that path instead", async () => {
    compat();
    expect(await doctor(["--list-hook"])).toBe(1);
    expect(b.out).toContain("start Claude Code with the Crewlatch plugin once first");
    const d = data();
    expect(await doctor(["--list-hook"])).toBe(0);
    expect(d.listHook).toBe(true);
    expect(probes.map((p) => p.listHook)).toEqual([true]);
    expect(b.out).toContain("--list-hook is on");
    expect(d.readVerdict(V, "u1")).toBeNull(); // says nothing about the hidden tool
    expect(await doctor(["--no-list-hook"])).toBe(0);
    expect(d.listHook).toBe(false);
  });
});

describe("the other checks", () => {
  it("lists what's fine, and hides the token and the home directory", async () => {
    compat();
    data();
    expect(await doctor()).toBe(0);
    expect(b.out).toContain("ok   Node 24.15.0");
    expect(b.out).toContain(`ok   Claude Code ${V}`);
    expect(b.out).toContain("Joined room r_cli");
    expect(b.out).toContain("Only you can read your credentials");
    expect(b.out).toContain("accepts this machine as Ada (admin)");
    expect(b.out).toContain("No running session has Crewlatch loaded");
    expect(b.out).not.toContain(b.credentials().token);
    expect(b.out).not.toContain(b.home);
    writeFileSync(join(b.home, ".claude", "settings.json"), "{");
    await doctor();
    expect(b.out).toContain(join("~", ".claude", "settings.json"));
    expect(b.out).not.toContain(b.home);
    expect(redact("x tok y /h/a/z", "/h/a", ["tok", ""])).toBe("x [token] y ~/z");
  });

  it("counts running sessions", async () => {
    compat();
    const f = { socket: "/x", cc_version: V, session: "s", started: 1 };
    data().writeRun(1, { ...f, pid: process.pid });
    data().writeRun(2, { ...f, pid: 2 ** 30 });
    await doctor();
    expect(b.out).toContain("1 running Claude Code session has Crewlatch loaded");
  });

  it("fails on an old Node, an old or missing Claude Code", async () => {
    compat();
    expect(await doctor([], { node: "v22.1.0" })).toBe(1);
    expect(lineOf("Node 22")).toContain("FAIL");
    expect(await doctor([], { claudeVersion: () => "2.1.300" })).toBe(1);
    expect(lineOf("2.1.300")).toContain("too old");
    expect(await doctor([], { findClaude: () => null })).toBe(1);
    expect(b.out).toContain("Claude Code wasn't found");
    expect(b.out.match(/NOT CHECKED {2}U/g)?.length).toBe(4);
  });

  it("finds the settings that switch hooks off", async () => {
    compat();
    const dir = join(b.repo, ".claude");
    mkdirSync(dir);
    writeFileSync(join(dir, "settings.json"), '{"disableAllHooks":true}');
    expect(await doctor()).toBe(1);
    expect(b.out).toContain(
      "disableAllHooks is on in ./.claude/settings.json".replaceAll("/", join("/")),
    );
    writeFileSync(join(dir, "settings.json"), "{");
    expect(await doctor()).toBe(2);
    writeFileSync(join(dir, "settings.json"), '{"allowManagedHooksOnly":true}'); // no effect here
    expect(await doctor()).toBe(0);
    const managed = join(b.dir, "managed", "managed-settings.d");
    mkdirSync(managed, { recursive: true });
    writeFileSync(join(managed, "10-hooks.json"), '{"allowManagedHooksOnly":true}');
    expect(await doctor()).toBe(1);
    expect(b.out).toContain("allows only its own hooks");
  });

  it.skipIf(process.platform === "win32")(
    "fails when others can read the credentials",
    async () => {
      compat();
      chmodSync(join(b.repo, ".git/crewlatch/credentials.json"), 0o644);
      expect(await doctor()).toBe(1);
      expect(b.out).toContain("Other users of this machine can read");
    },
  );

  it("names settings that this version doesn't know", async () => {
    compat();
    expect(await doctor()).toBe(0);
    expect(b.out).not.toContain("doesn't know");
    const f = join(b.repo, ".crewlatch.json");
    const c = JSON.parse(readFileSync(f, "utf8")) as object;
    writeFileSync(f, JSON.stringify({ ...c, tset_cmd: "x" }));
    expect(await doctor()).toBe(0);
    expect(lineOf("tset_cmd")).toMatch(/^ {2}- .*doesn't know these settings.*: tset_cmd/);
  });

  it("tells whether git runs the guard", async () => {
    compat();
    expect(await doctor()).toBe(0);
    expect(lineOf("git guard")).toMatch(/^ {2}- .*isn't installed/);
    mkdirSync(join(b.plugin, "dist"));
    const bundle = join(b.plugin, "dist", "guard.js");
    writeFileSync(bundle, `console.log("${PONG}"); process.exit(3);`);
    await b.run(["guard", "install"]);
    expect(await doctor()).toBe(0);
    expect(lineOf("runs the guard")).toMatch(/^ {2}ok /);
    writeFileSync(bundle, `console.log("${PONG}"); process.exit(3); // newer`);
    expect(await doctor()).toBe(0);
    expect(lineOf("another version")).toMatch(/^ {2}- /);
    // Another tool has put its own hook there since.
    writeFileSync(join(b.repo, ".git", "hooks", "pre-push"), "#!/bin/sh\n", { mode: 0o755 });
    expect(await doctor()).toBe(1);
    expect(lineOf("git doesn't run it")).toMatch(/^ {2}FAIL/);
  });

  // A stand-in for a git from before `git hook run`. A script can't be `git` on Windows.
  it.skipIf(process.platform === "win32")("can't tell with an older git", async () => {
    compat();
    mkdirSync(join(b.plugin, "dist"));
    const code = `console.log("${PONG}"); process.exit(3);`;
    writeFileSync(join(b.plugin, "dist", "guard.js"), code);
    await b.run(["guard", "install"]);
    const old = join(b.dir, "old");
    mkdirSync(old);
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(
      join(old, "git"),
      `#!/bin/sh\nif [ "$1" = hook ]; then echo "git: 'hook' is not a git command. See 'git --help'." >&2; exit 1; fi\nexec "${real}" "$@"\n`,
      { mode: 0o755 },
    );
    b.env.PATH = `${old}:${b.env.PATH ?? process.env.PATH}`;
    expect(await doctor()).toBe(2);
    expect(lineOf("runs the git guard")).toMatch(/^ {2}\? /);
  });

  it("fails when the relay is gone or has turned this machine away", async () => {
    compat();
    const { invite } = b;
    void invite;
    await b.run(["invite", "--admin"]);
    const theirs = b.clone("theirs");
    await b.run(["join", b.invite, "--name", "Bo"], theirs);
    // Bo removes Ada.
    const relay = b.hub.relay;
    const { conn } = await relay.connect(b.credentials(theirs).token ?? "", {});
    await relay.ok(conn, "member_revoke", { member_id: b.credentials().member_id });
    expect(await doctor()).toBe(1);
    expect(b.out).toMatch(/turned this machine away \((revoked|unauthorized)\)/);
  });

  it("explains a repo that isn't joined, and one without Crewlatch", async () => {
    compat();
    const theirs = b.clone("theirs");
    expect(await b.run(["doctor"], theirs, deps())).toBe(1);
    expect(b.out).toContain("hasn't joined it");
    expect(await b.run(["doctor"], b.home, deps())).toBe(0);
    expect(b.out).toContain("no .crewlatch.json");
  });
});

describe("the plugin that people install (A21)", () => {
  const ID = "crewlatch@crewlatch";
  /** What `claude plugin list --json` says, or null if it can't be asked. */
  const has = (p: { version: string; scope: string; enabled: boolean } | "none" | null): void => {
    b.claude = (args) => {
      expect(args.join(" ")).toBe("plugin list --json");
      const list = p === "none" || p === null ? [] : [{ id: ID, ...p }];
      return { ok: p !== null, out: p === null ? "error" : JSON.stringify(list) };
    };
  };
  beforeEach(() => {
    compat();
    b.version = "0.2.0";
  });

  it("is fine when it is on here, and as new as this command", async () => {
    has({ version: "0.2.0", scope: "local", enabled: true });
    expect(await doctor()).toBe(0);
    expect(lineOf("plugin 0.2.0")).toMatch(/ok .*The Crewlatch plugin 0\.2\.0 is on in this repo/);
  });

  it("is a failure when it isn't on: then nothing checks edits here", async () => {
    for (const p of ["none", { version: "0.2.0", scope: "user", enabled: false }] as const) {
      has(p);
      expect(await doctor()).toBe(1);
      expect(lineOf("FAIL")).toContain("The Crewlatch plugin isn't on in this repo");
      expect(lineOf("Fix: npx crewlatch join")).not.toBe("");
    }
  });

  it("doesn't cry wolf over a plugin that a session has loaded some other way", async () => {
    has("none");
    const run = { socket: "/x", cc_version: V, session: "s", started: 1 };
    data().writeRun(process.pid, { ...run, pid: process.pid });
    expect(await doctor()).toBe(0);
    expect(lineOf("isn't on in this repo")).toMatch(/^ {2}- /);
  });

  it("says how to update whichever of the two is older", async () => {
    has({ version: "0.1.0", scope: "local", enabled: true });
    expect(await doctor()).toBe(0);
    expect(lineOf("this command is 0.2.0")).toContain("The plugin is 0.1.0");
    expect(b.out).toContain(
      "claude plugin marketplace update crewlatch, then: claude plugin update crewlatch@crewlatch --scope local",
    );
    has({ version: "0.3.0", scope: "local", enabled: true });
    expect(await doctor()).toBe(0);
    expect(lineOf("Fix: npx crewlatch@latest")).not.toBe("");
    // A version from elsewhere isn't believed to be a version, nor shown as it is.
    has({ version: "9.9.9\u001b[31m; rm -rf /", scope: "$(id)", enabled: true });
    expect(await doctor()).toBe(0);
    expect(b.out).not.toContain("\u001b");
    expect(b.out).not.toContain("$(id)");
  });

  it("isn't passed over in silence when Claude Code doesn't say", async () => {
    has(null);
    expect(await doctor()).toBe(2);
    expect(lineOf("which plugins")).toMatch(/^ {2}\? /);
  });

  it("isn't asked about in a build from a checkout, which has no version to install", async () => {
    b.version = "0.2.0+dev";
    b.claude = () => {
      throw new Error("not to be asked");
    };
    expect(await doctor()).toBe(0);
    expect(b.out).not.toContain("plugin 0");
  });
});
