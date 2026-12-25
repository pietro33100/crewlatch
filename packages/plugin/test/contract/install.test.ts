// SPDX-License-Identifier: Apache-2.0
// The way people get Crewlatch (A21), with the real npx and the real Claude
// Code: from two clones of a repo without a room, to an edit that is refused
// because a teammate has the file. Then a new version comes out.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, inject, it } from "vitest";
import { PLUGIN_ID } from "../../../cli/src/plugin.js";
import { type Said, until } from "../../../cli/src/probe/sandbox.js";
import { type Body, type Script, type Stub, startStub } from "../../../cli/src/probe/stub.js";
import { DataDir } from "../../../local/src/data.js";
import { findRepo, repoKey } from "../../../local/src/repo.js";
import { newer } from "../../../local/src/version.js";
import { pluginVersion } from "../../scripts/build.ts";
import { INTERACTIVE } from "../support/claude.js";
import { PLUGIN } from "../support/plugins.js";
import { makeRoom } from "../support/room.js";
import { git, quoted, Shop } from "../support/shop.js";

const VERSION = pluginVersion();
/** Claude Code names it after the plugin and its marketplace. */
const DATA = "crewlatch-crewlatch";

/** The one command in the README that begins like this. */
const readme = (start: string): string => {
  const lines = readFileSync(join(PLUGIN, "..", "..", "README.md"), "utf8").split(/\r?\n/);
  const found = lines.filter((l) => l.startsWith(start));
  expect(found, start).toHaveLength(1);
  return (found[0] as string).replace(/ +#.*/, "");
};
const quickstart = (start: string): string => readme(`npx crewlatch ${start}`);
/** What npx itself asks, the first time. */
const DOWNLOAD = ["Ok to proceed? (y)", "y"] as const;

const text = (b: Body | undefined): string => JSON.stringify(b?.messages ?? []);
interface Person {
  shop: Shop;
  sessions: number;
  repo: string;
  env: NodeJS.ProcessEnv;
  stub: Stub;
  script: { now: Script };
  plugin(): Promise<Array<{ id: string; version: string; scope: string; enabled: boolean }>>;
}
const person = async (shop: Shop, name: string, origin: string): Promise<Person> => {
  const script: { now: Script } = { now: () => [{ text: "ok" }] };
  const stub = await startStub((b, n) => script.now(b, n));
  const env = shop.env(name, {
    ANTHROPIC_BASE_URL: stub.url,
    CREWLATCH_CREATE_SECRET: inject("secret"),
    ENABLE_TOOL_SEARCH: "false", // so that every tool is named in the request
  });
  const repo = join(shop.dir, name, "app");
  git(join(shop.dir, name), "clone", "-q", origin, repo);
  const plugin = async () => {
    const r = await shop.run("claude plugin list --json", repo, env);
    return JSON.parse(r.out).filter((p: { id: string }) => p.id === PLUGIN_ID);
  };
  return { shop, sessions: 0, repo, env, stub, script, plugin };
};
const newOrigin = (shop: Shop, name: string): string => {
  const work = join(shop.dir, `${name}-work`);
  git(shop.dir, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "a.txt"), "a\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "first");
  git(shop.dir, "clone", "-q", "--bare", work, `${name}.git`);
  return join(shop.dir, `${name}.git`);
};
/** One `claude -p` turn in which Claude writes `file` once its agent is in the room. */
const edits = async (p: Person, file: string): Promise<Said> => {
  const from = p.stub.requests.length;
  p.sessions += 1;
  p.script.now = async (_, n) => {
    if (n > from) return [{ text: "done" }];
    const data = new DataDir(join(String(p.env.CLAUDE_CONFIG_DIR), "plugins", "data", DATA));
    const dir = join(data.repo(repoKey(findRepo(p.repo)?.commonDir ?? "")).dir, "sessions");
    const there = (): boolean => existsSync(dir) && readdirSync(dir).length >= p.sessions;
    if (!(await until(there, 20_000))) throw new Error("our agent never reached the room");
    return [{ tool: "Write", input: { file_path: join(p.repo, file), content: `${p.repo}\n` } }];
  };
  return p.shop.run("claude -p --permission-mode acceptEdits go", p.repo, p.env);
};

describe.concurrent("a published Crewlatch", () => {
  it.runIf(INTERACTIVE)(
    "takes two people from npx to a protected file, without git commands",
    async () => {
      const shop = await Shop.open();
      const origin = newOrigin(shop, "team");
      const [ada, bo] = [await person(shop, "ada", origin), await person(shop, "bo", origin)];
      try {
        const create = quickstart("room create").replace("ws://127.0.0.1:8787", inject("relay"));
        const made = await shop.typed(create, ada.repo, ada.env, [
          DOWNLOAD,
          ["switch this clone to hack/main? [y/N]", "y"],
          ["Install it and turn it on? [y/N]", "y"],
          ["without asking? [y/N]", "y"],
        ]);
        expect(made.code, made.out).toBe(0);
        expect(made.out).toContain("npx crewlatch join <invite code>");
        const invite = /Invite code: (\w+)/.exec(made.out)?.[1];

        const join_ = quickstart("join").replace("<invite code>", String(invite));
        const joined = await shop.typed(join_, bo.repo, bo.env, [
          DOWNLOAD,
          ["Switch this clone to hack/main? [y/N]", "y"],
          ["Install it and turn it on? [y/N]", "y"],
          ["without asking? [y/N]", "y"],
        ]);
        expect(joined.code, joined.out).toBe(0);
        for (const p of [ada, bo]) {
          expect(git(p.repo, "branch", "--show-current")).toBe("hack/main");
          expect(git(p.repo, "status", "--porcelain")).toBe("");
          expect(await p.plugin()).toMatchObject([
            { version: VERSION, scope: "local", enabled: true },
          ]);
        }

        const first = await edits(ada, "shared.txt");
        expect(readFileSync(join(ada.repo, "shared.txt"), "utf8"), first.out).toBe(`${ada.repo}\n`);
        await edits(bo, "shared.txt");
        expect(text(bo.stub.requests.at(-1))).toMatch(
          /shared\.txt is leased by [^"]*\(Ada\) until/,
        );
        expect(existsSync(join(bo.repo, "shared.txt"))).toBe(false);

        // Without --yes: npx has asked once, and doesn't again.
        const doctor = await shop.typed("npx crewlatch doctor", bo.repo, bo.env, []);
        expect(doctor.out).not.toContain(DOWNLOAD[0]);
        expect(doctor.out).toContain(`The Crewlatch plugin ${VERSION} is on in this repo`);

        const out = await shop.run(readme("claude plugin uninstall"), bo.repo, bo.env);
        expect(out.code, out.out).toBe(0);
        expect(await bo.plugin()).toEqual([]);
        // What the README says stays: the token's folder, and the rule for the tools.
        expect(readdirSync(join(bo.repo, ".git", "crewlatch"))).toContain("credentials.json");
        const settings = readFileSync(join(bo.repo, ".claude", "settings.local.json"), "utf8");
        expect(JSON.parse(settings)).toEqual({
          permissions: { allow: ["mcp__plugin_crewlatch_crewlatch__*"] },
          enabledPlugins: {},
        });

        // Nothing but our own package was fetched: what npm asks on top is its audit.
        const other = shop.asked.filter((a) => !/^GET \/crewlatch(\/-\/|$)|\/security\//.test(a));
        expect(other).toEqual([]);
      } finally {
        await Promise.all([ada.stub.close(), bo.stub.close()]);
        await shop.close();
      }
    },
  );

  it("is installed and updated by the commands that it prints", async () => {
    const room = await makeRoom();
    const shop = await Shop.open();
    const p = await person(shop, "cy", newOrigin(shop, "solo"));
    try {
      const config = { relay: room.relay, room: room.room };
      writeFileSync(join(p.repo, ".crewlatch.json"), JSON.stringify(config));
      const { client } = await room.teammate(["held/**"]);
      const invited = await room.watch();
      const made = await invited.client.cmd("invite_create", {
        uses: 1,
        ttl_min: 60,
        role: "member",
      });
      const code = (made as unknown as { result: { code: string } }).result.code;
      // Nobody at the terminal: it joins, asks nothing, and says who can do the rest.
      const joined = await shop.run(`npx --yes crewlatch join ${code} --name Cy`, p.repo, p.env);
      expect(joined.code, joined.out).toBe(0);
      expect(joined.out).toContain("The Crewlatch plugin isn't on in this repo yet");
      expect(await p.plugin()).toEqual([]);

      const claude = async (args: string): Promise<void> => {
        const r = await shop.run(`claude ${args}`, p.repo, p.env);
        expect(r.code, r.out).toBe(0);
      };
      await claude("plugin install crewlatch --marketplace pietro33100/crewlatch --scope local");
      expect(await p.plugin()).toMatchObject([{ version: VERSION, enabled: false }]);
      await claude(`plugin enable ${PLUGIN_ID} --scope local`);
      await edits(p, "held/x.txt");
      expect(text(p.stub.requests.at(-1))).toMatch(/held\/x\.txt is leased by [^"]*\(Bo\) until/);
      expect(existsSync(join(p.repo, "held", "x.txt"))).toBe(false);
      client.close();

      const next = `${VERSION.split("-")[0]?.replace(/\d+$/, (n) => String(Number(n) + 1))}`;
      expect(newer(next, VERSION)).toBe(true);
      shop.publishAs(next);
      // Its name alone is enough for the newest one, whatever npx has kept (F83).
      const asked = shop.asked.length;
      await shop.run("npx --yes crewlatch tasks check", p.repo, p.env);
      expect(shop.asked.slice(asked)).toContain(`GET /crewlatch/-/crewlatch-${next}.tgz`);
      await claude("plugin marketplace update crewlatch");
      await claude(`plugin update ${PLUGIN_ID} --scope local`);
      expect(await p.plugin()).toMatchObject([{ version: next, scope: "local", enabled: true }]);
      const from = p.stub.requests.length;
      p.script.now = (_, n) =>
        n === from
          ? [{ tool: "Bash", input: { command: "command -v crewlatch", description: "where" } }]
          : [{ text: "ok" }];
      await shop.run(`claude -p --dangerously-skip-permissions ${quoted("go")}`, p.repo, p.env);
      expect(text(p.stub.requests.at(-1)).replaceAll("\\\\", "/")).toContain(
        `/crewlatch/${next}/bin/crewlatch`,
      );
    } finally {
      await p.stub.close();
      await shop.close();
      room.close();
    }
  });
});
