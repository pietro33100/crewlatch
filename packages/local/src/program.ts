// SPDX-License-Identifier: Apache-2.0
// Which git we start. Asked for a program by its name, Windows looks in the
// current folder before the PATH, and so does Node there. Ours is a repo that
// others push to, so a git.exe in it would run as this user. There we look it up
// ourselves and start it by its full path.
import { existsSync } from "node:fs";
import { win32 } from "node:path";

/** The first `exe` on the PATH, or where there is none: a bare name would be looked for again. */
export const onWindowsPath = (
  exe: string,
  env: Readonly<Record<string, string | undefined>>,
  exists: (path: string) => boolean = existsSync,
): string => {
  for (const entry of (env.PATH ?? env.Path ?? "").split(";")) {
    const dir = entry.replaceAll('"', "");
    // Not `.` or `\tools`, whose meaning depends on where we are.
    if (!/^(?:[A-Za-z]:[\\/]|\\\\)/.test(dir)) continue;
    const path = win32.join(dir, exe);
    if (exists(path)) return path;
  }
  return win32.join(env.SystemRoot ?? "C:\\Windows", "System32", exe);
};

export const GIT = process.platform === "win32" ? onWindowsPath("git.exe", process.env) : "git";
