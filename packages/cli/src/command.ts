// SPDX-License-Identifier: Apache-2.0
// How to type one of our own commands where this one is running.
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { commandPath } from "../../local/src/command-path.js";
import { isCheckout } from "../../local/src/version.js";
import type { Io } from "./io.js";

/** For `npx crewlatch` and the like: afterwards, `crewlatch` isn't on the PATH any more. */
const runner = (io: Io): string | null => {
  const at = io.pluginRoot.replaceAll("\\", "/");
  if (!at.endsWith("/node_modules/crewlatch")) return null;
  if (at.includes("/_npx/") || io.env.npm_command === "exec") return "npx";
  return /\/dlx(?:-[^/]*)?\//.test(at) ? "pnpm dlx" : null;
};

export const typed = (io: Io, args: string): string => {
  const by = runner(io);
  if (by !== null) return `${by} crewlatch ${args}`;
  const names = io.platform === "win32" ? ["crewlatch.cmd", "crewlatch"] : ["crewlatch"];
  const dirs = (io.env.PATH ?? io.env.Path ?? "").split(delimiter).filter((d) => d !== "");
  const known = dirs.some((d) => names.some((n) => existsSync(join(d, n))));
  return `${known ? "crewlatch" : commandPath(io.pluginRoot, io.platform)} ${args}`;
};

/** The same for a person's own terminal, where the plugin's folder is never on the PATH. */
export const forPerson = (io: Io, args: string): string =>
  isCheckout(io.version) ? typed(io, args) : `npx crewlatch ${args}`;

/** For someone on another machine, whatever this one has. */
export const forTeammate = (io: Io, args: string): string =>
  `${isCheckout(io.version) ? "" : "npx "}crewlatch ${args}`;
