// SPDX-License-Identifier: Apache-2.0
// What goes into the npm package, and what doesn't (ADR 0016).
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIN_NODE } from "../../../local/src/shim.js";
import { packPlugin } from "../../scripts/pack.ts";
import { PLUGIN } from "../support/plugins.js";

const ROOT = join(PLUGIN, "..", "..");
const json = (...p: string[]) => JSON.parse(readFileSync(join(...p), "utf8"));

let dir: string;
let pkg: string;
beforeAll(async () => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "crewlatch-pack-")));
  pkg = join(dir, "package");
  await packPlugin(pkg);
});
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

const files = (from: string): string[] =>
  readdirSync(from, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(from, join(e.parentPath, e.name)).replaceAll("\\", "/"))
    .sort();

describe("the npm package", () => {
  it("holds exactly these files", () => {
    const commands = readdirSync(join(PLUGIN, "commands")).map((f) => `commands/${f}`);
    expect(files(pkg)).toEqual(
      [
        ".claude-plugin/plugin.json",
        ".mcp.json",
        "LICENSE",
        "README.md",
        "THIRD_PARTY_LICENSES.txt",
        "bin/crewlatch",
        "bin/crewlatch.cmd",
        "bin/crewlatch.mjs",
        ...commands,
        "compat.json",
        "dist/cli.js",
        "dist/guard.js",
        "dist/local.js",
        "dist/relay.js",
        "dist/session-start.js",
        "dist/waiter.js",
        "hooks/hooks.json",
        "package.json",
        ...files(join(PLUGIN, "skills")).map((f) => `skills/${f}`),
      ].sort(),
    );
  });

  it("installs nothing else and runs nothing when it is installed", () => {
    const p = json(pkg, "package.json");
    for (const k of [
      "scripts",
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
      "bundleDependencies",
      "private",
    ]) {
      expect(p).not.toHaveProperty(k);
    }
    expect(p).toMatchObject({
      name: "crewlatch",
      type: "module",
      license: "Apache-2.0",
      bin: { crewlatch: "bin/crewlatch.mjs" },
      engines: { node: `>=${MIN_NODE}` },
    });
  });

  it("says nothing about the machine that built it", () => {
    const user = /[^/\\]+$/.exec(process.env.HOME ?? process.env.USERPROFILE ?? "")?.[0] ?? "";
    for (const f of files(pkg)) {
      const text = readFileSync(join(pkg, f), "utf8");
      expect(text.includes(ROOT) || text.includes(ROOT.replaceAll("\\", "/")), f).toBe(false);
      expect(text, f).not.toMatch(/\/Users\/|\/home\/\w|[A-Z]:\\+Users/);
      // GitHub's machines call their user `runner`, which is also a word in our code.
      if (user.length > 5 && user !== "runner") expect(text.includes(user), f).toBe(false);
    }
  });

  it("carries the licence of everything bundled, also of what the SDK has inside it", () => {
    const text = readFileSync(join(pkg, "THIRD_PARTY_LICENSES.txt"), "utf8");
    for (const name of [
      "zod",
      "yaml",
      "ws",
      "@modelcontextprotocol/server",
      "@modelcontextprotocol/core",
      "@opentelemetry/api",
      "ajv",
      "ajv-formats",
      "content-type",
      "fast-deep-equal",
      "fast-uri",
      "json-schema-traverse",
    ]) {
      expect(text).toMatch(new RegExp(`^  ${name} \\d+\\.\\d+\\.\\d+$`, "m"));
    }
    for (const line of [
      "Copyright (c) 2025 Colin McDonnell",
      "Copyright Eemeli Aro <eemeli@gmail.com>",
      "Copyright (c) 2015-2021 Evgeny Poberezkin",
      "Copyright (c) 2021-present The Fastify team",
      "Apache License",
    ]) {
      expect(text).toContain(line);
    }
  });

  it("has one version, everywhere", () => {
    const { version } = json(PLUGIN, ".claude-plugin", "plugin.json");
    expect(json(pkg, "package.json").version).toBe(version);
    expect(json(pkg, ".claude-plugin", "plugin.json").version).toBe(version);
    const market = json(ROOT, ".claude-plugin", "marketplace.json");
    expect(market.name).toBe("crewlatch");
    expect(market.plugins).toHaveLength(1);
    expect(market.plugins[0]).toMatchObject({
      name: "crewlatch",
      source: { source: "npm", package: "crewlatch", version },
    });
    // The newest entry of the changelog, which release.yml looks for as well.
    const log = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
    expect(/^## (\S+) \(/m.exec(log)?.[1]).toBe(version);
    // plugin.json has it. Given twice, `claude plugin validate` warns.
    expect(market.plugins[0]).not.toHaveProperty("version");
    const cli = (root: string) =>
      execFileSync(process.execPath, [join(root, "dist", "cli.js"), "--version"], {
        encoding: "utf8",
      }).trim();
    expect(cli(pkg)).toBe(version);
    expect(cli(PLUGIN)).toBe(`${version}+dev`);
  });

  it("refuses to pack code whose licence it doesn't have", async () => {
    const licenses = join(dir, "licenses");
    cpSync(join(PLUGIN, "licenses"), licenses, { recursive: true });
    const uri = readdirSync(licenses).find((f) => f.startsWith("fast-uri@")) as string;
    rmSync(join(licenses, uri));
    const out = join(dir, "refused");
    await expect(packPlugin(out, { licenses })).rejects.toThrow(/licence of fast-uri 3/);
    expect(existsSync(out)).toBe(false);
  });
});

describe("the start file that npm runs", () => {
  it("starts the command, also through a link, as npm makes them", () => {
    const bins = join(dir, "node_modules", ".bin");
    mkdirSync(bins, { recursive: true });
    let start = join(pkg, "bin", "crewlatch.mjs");
    if (process.platform !== "win32") {
      expect(statSync(start).mode & 0o111).toBe(0o111);
      expect(readFileSync(start, "utf8")).toMatch(/^#!\/usr\/bin\/env node\n/);
      symlinkSync(start, join(bins, "crewlatch"));
      start = join(bins, "crewlatch");
    }
    const r = spawnSync(process.execPath, [start, "help"], { encoding: "utf8" });
    expect(r).toMatchObject({ status: 0, stderr: "" });
    expect(r.stdout).toContain("crewlatch room create");
    const wrong = spawnSync(process.execPath, [start, "no-such"], { encoding: "utf8" });
    expect(wrong.status).toBe(64);
  });

  it("says so if Node is too old, instead of failing on the code", () => {
    const old = (version: string) => {
      const js = `Object.defineProperty(process.versions, "node", { value: "${version}" });
        await import(${JSON.stringify(new URL(`file://${join(pkg, "bin", "crewlatch.mjs")}`).href)});`;
      return spawnSync(process.execPath, ["--input-type=module", "-e", js], { encoding: "utf8" });
    };
    const [major, minor] = MIN_NODE.split(".").map(Number) as [number, number];
    for (const v of ["18.20.0", `${major}.${minor - 1}.9`]) {
      const r = old(v);
      expect(r.stderr).toBe(`crewlatch needs Node ${MIN_NODE} or newer, and this is ${v}.\n`);
      expect(r).toMatchObject({ status: 1, stdout: "" });
    }
    expect(old(MIN_NODE).stderr).not.toContain("needs Node");
    expect(old(`${major + 1}.0.0`).stderr).not.toContain("needs Node");
  });
});
