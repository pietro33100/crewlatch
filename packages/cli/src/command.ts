// SPDX-License-Identifier: Apache-2.0
// How to type one of our own commands where this one is running.
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { commandPath } from "../../local/src/command-path.js";
import type { Io } from "./io.js";

export const typed = (io: Io, args: string): string => {
  const names = io.platform === "win32" ? ["crewlatch.cmd", "crewlatch"] : ["crewlatch"];
  const dirs = (io.env.PATH ?? io.env.Path ?? "").split(delimiter).filter((d) => d !== "");
  const known = dirs.some((d) => names.some((n) => existsSync(join(d, n))));
  return `${known ? "crewlatch" : commandPath(io.pluginRoot, io.platform)} ${args}`;
};
