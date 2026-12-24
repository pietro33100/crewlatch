// SPDX-License-Identifier: Apache-2.0
// Our own command by its full path, ready to paste. The plugin's folder isn't
// always on the Bash tool's PATH (F62), and is never on a person's.
import { join } from "node:path";

export const commandPath = (pluginRoot: string, platform: NodeJS.Platform): string => {
  const windows = platform === "win32";
  const path = join(pluginRoot, "bin", windows ? "crewlatch.cmd" : "crewlatch");
  // Git Bash needs the slashes. PowerShell takes them too, but wants a `&` before a quoted path.
  const p = windows ? path.replaceAll("\\", "/") : path;
  return /^[\w@%+=:,./~-]+$/.test(p) ? p : `'${p.replaceAll("'", "'\\''")}'`;
};
