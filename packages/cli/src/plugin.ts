// SPDX-License-Identifier: Apache-2.0
// The Crewlatch plugin in this repo's Claude Code: whether it is on, and turning
// it on for a person who says yes (A21). Per person and repo, in
// `.claude/settings.local.json`: nothing is committed, and nobody else gets it.
import { join } from "node:path";
import { z } from "zod";
import { clean } from "../../local/src/render.js";
import type { RepoRoot } from "../../local/src/repo.js";
import { nodeIsOldEnough } from "../../local/src/shim.js";
import { isCheckout } from "../../local/src/version.js";
import { MIN_CLAUDE } from "./claude.js";
import { typed } from "./command.js";
import { enablePlugin, LOCAL_SETTINGS, localSettingsTracked, readSettings } from "./files.js";
import type { Io } from "./io.js";
import { personHere, saysYes } from "./person.js";

/** The GitHub repo with `.claude-plugin/marketplace.json`. */
export const MARKETPLACE = "pietro33100/crewlatch";
export const PLUGIN_ID = "crewlatch@crewlatch";
/**
 * For this repo only. Installed for the user and turned on here, a plugin has
 * two records, and an update changes the one that isn't loaded (F77).
 */
const INSTALL = [
  "plugin",
  "install",
  "crewlatch",
  "--marketplace",
  MARKETPLACE,
  "--scope",
  "local",
];

const ListSchema = z.array(
  z.looseObject({
    id: z.string(),
    version: z.string().default("unknown"),
    scope: z.string().default("user"),
    enabled: z.boolean().default(false),
  }),
);
const MarketsSchema = z.array(
  z.looseObject({ name: z.string(), source: z.string().optional(), repo: z.string().optional() }),
);
export interface Installed {
  version: string;
  scope: string;
  /** In this repo, whichever settings file says so. */
  enabled: boolean;
}

const ask = async <S extends z.ZodType>(
  io: Io,
  repo: RepoRoot,
  args: string[],
  schema: S,
): Promise<z.output<S> | null> => {
  const r = await io.claude(args, repo.root);
  if (r === null || !r.ok) return null;
  try {
    const v = schema.safeParse(JSON.parse(r.out));
    return v.success ? v.data : null;
  } catch {
    return null;
  }
};

/** Our plugin as Claude Code has it, "none" if it doesn't, null if it didn't say. */
export const installedPlugin = async (
  io: Io,
  repo: RepoRoot,
): Promise<Installed | "none" | null> => {
  const list = await ask(io, repo, ["plugin", "list", "--json"], ListSchema);
  return list === null ? null : (list.find((p) => p.id === PLUGIN_ID) ?? "none");
};

/** Anyone can call a marketplace `crewlatch`. Only ours may be turned on by us. */
const isOurs = async (io: Io, repo: RepoRoot): Promise<boolean> => {
  const all = await ask(io, repo, ["plugin", "marketplace", "list", "--json"], MarketsSchema);
  const m = all?.find((x) => x.name === "crewlatch");
  return m?.source === "github" && m.repo === MARKETPLACE;
};

/** What this person's settings files say, without asking Claude Code. */
const enabledInSettings = (repo: RepoRoot): boolean => {
  for (const f of ["settings.local.json", "settings.json"]) {
    const s = readSettings(join(repo.root, ".claude", f));
    const on = s === null || s === "bad" ? undefined : s.enabledPlugins;
    const v = (on as Record<string, unknown> | null | undefined)?.[PLUGIN_ID];
    if (typeof v === "boolean") return v;
  }
  return false;
};

const START = "Start Claude Code in this repo with: claude";

const turnOn = async (io: Io, repo: RepoRoot): Promise<void> => {
  if (!(await isOurs(io, repo))) {
    io.out(
      `The marketplace that Claude Code knows as "crewlatch" isn't ${MARKETPLACE}, so the plugin wasn't turned on.`,
    );
    return;
  }
  if (enablePlugin(repo, PLUGIN_ID) === "done") {
    io.out(`The Crewlatch plugin is on in this repo, by ${LOCAL_SETTINGS}, which git ignores.`);
    io.out(START);
  } else io.out(`${LOCAL_SETTINGS} isn't valid JSON, so the plugin wasn't turned on.`);
};

/** Says how to start Claude Code with the plugin, after setting it up if the person wants that. */
export const offerPlugin = async (io: Io, repo: RepoRoot): Promise<void> => {
  if (isCheckout(io.version)) {
    io.out("Start Claude Code in this repo with:");
    io.out(
      `  claude --plugin-dir "${io.pluginRoot}" --settings '{"enabledPlugins":{"crewlatch@inline":true}}'`,
    );
    return;
  }
  const again = `Then run this again: ${typed(io, "join")}`;
  if (!personHere(io)) {
    if (enabledInSettings(repo)) return;
    io.out(
      "The Crewlatch plugin isn't on in this repo yet. A person can turn it on, in a terminal:",
    );
    io.out("  npx crewlatch join");
    return;
  }
  const v = await io.claude(["--version"], repo.root);
  const version = /^\d+\.\d+\.\d+/.exec(v?.out.trim() ?? "")?.[0];
  if (v === null || version === undefined) {
    io.out(
      `\`claude\` wasn't found on your PATH, so the plugin isn't set up. Install Claude Code.`,
    );
    io.out(again);
    return;
  }
  if (!nodeIsOldEnough(version, MIN_CLAUDE)) {
    io.out(`Claude Code ${version} is too old for Crewlatch: it takes ${MIN_CLAUDE} or newer.`);
    io.out(`Update it with: claude update. ${again}`);
    return;
  }
  if (readSettings(join(repo.root, LOCAL_SETTINGS)) === "bad") {
    io.out(`${LOCAL_SETTINGS} isn't valid JSON, so the plugin wasn't set up. ${again}`);
    return;
  }
  const now = await installedPlugin(io, repo);
  if (now !== null && now !== "none" && now.enabled) {
    io.out(START);
    return;
  }
  if (localSettingsTracked(repo)) {
    io.out(`${LOCAL_SETTINGS} is committed in this repo, so the plugin wasn't set up. By hand:`);
    io.out(`  claude plugin install crewlatch --marketplace ${MARKETPLACE}`);
    io.out(
      `and set "${PLUGIN_ID}" to true under enabledPlugins, in a settings file of your choice.`,
    );
    return;
  }
  io.out("");
  if (now !== null && now !== "none") {
    if (
      await saysYes(io, "Turn it on in this repo? The Crewlatch plugin is installed, but off here.")
    )
      await turnOn(io, repo);
    return;
  }
  io.out(
    "Crewlatch works through a Claude Code plugin. This installs it for you, in this repo only:",
  );
  io.out(`  claude ${INSTALL.join(" ")}`);
  if (!(await saysYes(io, "Install it and turn it on?"))) return;
  io.out("Installing...");
  const r = await io.claude(INSTALL, repo.root);
  if (r?.ok !== true) {
    io.out(`That didn't work. Claude Code said: ${clean((r?.out ?? "nothing").trim(), 500)}`);
    return;
  }
  await turnOn(io, repo);
};
