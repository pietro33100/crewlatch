// SPDX-License-Identifier: Apache-2.0
// Makes the npm package `crewlatch` (ADR 0016): the plugin and the command, in
// one folder with nothing to install next to it. Only what is named here goes
// in. It publishes nothing: `npm publish` is a step of its own (CONTRIBUTING.md).
//
//   node scripts/pack.ts [folder]    the package, by default in release/package
//   node scripts/pack.ts --tgz       and packed by npm, next to it
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Metafile } from "esbuild";
import { buildPlugin, pluginVersion } from "./build.ts";

const PLUGIN = join(import.meta.dirname, "..");
const ROOT = join(PLUGIN, "..", "..");
/** As in packages/local/src/shim.ts, which plain Node can't import. A test compares them. */
const MIN_NODE = "24.15.0";

const PARTS = [
  ".claude-plugin/plugin.json",
  ".mcp.json",
  "bin/crewlatch",
  "bin/crewlatch.cmd",
  "bin/crewlatch.mjs",
  "commands",
  "compat.json",
  "hooks/hooks.json",
  "README.md",
  "skills",
];

interface Bundled {
  name: string;
  version: string;
  text: string;
}

/**
 * The licence of every package with code in the bundles. A package can have
 * others inside its own files, as the MCP SDK does, whose bundler names them in
 * `#region` comments. Those licences aren't installed here: `licenses/` has them.
 */
const thirdParty = (metafiles: readonly Metafile[], licenses: string): Bundled[] => {
  const found = new Map<string, Bundled>();
  const missing: string[] = [];
  const add = (name: string, version: string, read: () => string | null): void => {
    const key = `${name} ${version}`;
    if (found.has(key)) return;
    const text = read();
    if (text === null) missing.push(key);
    else found.set(key, { name, version, text: text.replaceAll("\r\n", "\n").trim() });
  };
  const used = metafiles
    .flatMap((m) => Object.values(m.outputs))
    .flatMap((o) => Object.entries(o.inputs))
    .filter(([, i]) => i.bytesInOutput > 0)
    .map(([path]) => resolve(path).replaceAll("\\", "/"));
  for (const file of new Set(used)) {
    const m = /^(.*\/node_modules\/((?:@[^/]+\/)?[^/]+))\//.exec(file);
    if (m === null) continue; // ours
    const [, home = "", name = ""] = m;
    const { version } = JSON.parse(readFileSync(join(home, "package.json"), "utf8"));
    add(name, version, () => {
      const own = ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENCE"].find((f) =>
        existsSync(join(home, f)),
      );
      return own === undefined ? null : readFileSync(join(home, own), "utf8");
    });
    const inside = readFileSync(file, "utf8").matchAll(
      /#region .*?node_modules\/\.pnpm\/(@?[^/@]+)@([\d.]+)[^/]*\//g,
    );
    for (const [, folder = "", v = ""] of inside) {
      const text = join(licenses, `${folder}@${v}.txt`);
      add(folder.replace("+", "/"), v, () =>
        existsSync(text) ? readFileSync(text, "utf8") : null,
      );
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `can't pack without the licence of ${missing.join(", ")}: add it to packages/plugin/licenses`,
    );
  }
  return [...found.values()].sort((a, b) =>
    `${a.name} ${a.version}` < `${b.name} ${b.version}` ? -1 : 1,
  );
};

const LINE = "-".repeat(78);
const licencesText = (all: readonly Bundled[]): string => {
  const byText = new Map<string, string[]>();
  for (const { name, version, text } of all) {
    byText.set(text, [...(byText.get(text) ?? []), `  ${name} ${version}`]);
  }
  const parts = [...byText].map(
    ([text, names]) => `${LINE}\n${names.join("\n")}\n${LINE}\n\n${text}\n`,
  );
  return `Crewlatch's bundles in dist/ contain code of the packages below, under these licences.\n\n${parts.join("\n")}`;
};

const packageJson = () => {
  const m = JSON.parse(readFileSync(join(PLUGIN, ".claude-plugin", "plugin.json"), "utf8"));
  return {
    name: "crewlatch",
    version: pluginVersion(),
    description: m.description,
    keywords: ["claude-code", "claude-code-plugin", ...m.keywords],
    homepage: m.homepage,
    bugs: `${m.repository}/issues`,
    // Trusted publishing compares this with the repo that the workflow runs in.
    repository: { type: "git", url: `git+${m.repository}.git` },
    license: "Apache-2.0",
    author: m.author.name,
    type: "module",
    bin: { crewlatch: "bin/crewlatch.mjs" },
    engines: { node: `>=${MIN_NODE}` },
  };
};

/** Makes the package in `out`, which it replaces. If anything is missing, `out` stays as it was. */
export const packPlugin = async (out: string, o: { licenses?: string } = {}): Promise<void> => {
  mkdirSync(dirname(out), { recursive: true });
  const tmp = mkdtempSync(join(dirname(out), `.${basename(out)}-`));
  try {
    const metafiles = await buildPlugin(join(tmp, "dist"), { release: true });
    for (const p of PARTS) cpSync(join(PLUGIN, p), join(tmp, p), { recursive: true });
    for (const p of ["bin/crewlatch", "bin/crewlatch.mjs"]) chmodSync(join(tmp, p), 0o755);
    cpSync(join(ROOT, "LICENSE"), join(tmp, "LICENSE"));
    const bundled = thirdParty(metafiles, o.licenses ?? join(PLUGIN, "licenses"));
    writeFileSync(join(tmp, "THIRD_PARTY_LICENSES.txt"), licencesText(bundled));
    writeFileSync(join(tmp, "package.json"), `${JSON.stringify(packageJson(), null, 2)}\n`);
    chmodSync(tmp, 0o755); // mkdtemp's is private
    rmSync(out, { recursive: true, force: true });
    renameSync(tmp, out);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
};

/** Packs a package folder with npm, into the folder next to it, and returns the file. */
export const npmPack = (dir: string): string => {
  const to = dirname(dir);
  const args = ["pack", "--json", "--ignore-scripts", "--pack-destination", to];
  // npm is a .cmd on Windows, which only a shell can start. `dir` is the cwd, not an argument.
  const windows = process.platform === "win32";
  const r = spawnSync("npm", windows ? args.map((a) => `"${a}"`) : args, {
    cwd: dir,
    encoding: "utf8",
    shell: windows,
  });
  if (r.status !== 0) throw new Error(`npm pack failed: ${r.stderr}`);
  // An array up to npm 11, an object by package name in later ones.
  const [one] = Object.values(JSON.parse(r.stdout)) as Array<{ filename: string }>;
  if (one === undefined) throw new Error("npm pack made nothing");
  return join(to, one.filename);
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  const given = args.find((a) => !a.startsWith("--"));
  const out = resolve(given ?? join(PLUGIN, "release", "package"));
  await packPlugin(out);
  console.log(out);
  if (args.includes("--tgz")) console.log(npmPack(out));
}
