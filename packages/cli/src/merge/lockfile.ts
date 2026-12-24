// SPDX-License-Identifier: Apache-2.0
// Lockfiles are never merged by hand (spec §9). When one conflicts, the package
// manager writes it again from the merged manifest, starting from the version on
// the integration branch. The commands are fixed here, and install nothing.
import { spawn } from "node:child_process";
import { posix } from "node:path";
import { endTree } from "../../../local/src/git-run.js";

interface Lock {
  /** What to type to write it again. */
  command: string;
  /** Whether the merge may do that by itself (measured in spikes/i-git-hooks). */
  auto: boolean;
}
const LOCKS: Readonly<Record<string, Lock>> = {
  "pnpm-lock.yaml": {
    command: "pnpm install --lockfile-only --ignore-scripts --no-frozen-lockfile",
    auto: true,
  },
  "package-lock.json": {
    command: "npm install --package-lock-only --ignore-scripts --no-audit --no-fund",
    auto: true,
  },
  "yarn.lock": { command: "yarn install", auto: false },
  "bun.lock": { command: "bun install --lockfile-only", auto: false },
  "Cargo.lock": { command: "cargo update --workspace", auto: false },
  "uv.lock": { command: "uv lock", auto: false },
  "poetry.lock": { command: "poetry lock", auto: false },
  "Gemfile.lock": { command: "bundle lock", auto: false },
  "composer.lock": { command: "composer update --minimal-changes --no-install", auto: false },
  "go.sum": { command: "go mod tidy", auto: false },
};

export const lockOf = (file: string): Lock | null => {
  const name = posix.basename(file);
  return Object.hasOwn(LOCKS, name) ? (LOCKS[name] ?? null) : null;
};

const REGENERATE_MS = 3 * 60_000;
const GRACE_MS = 5_000;

/**
 * Writes the lockfile again, in its own folder. False if that didn't work, or not
 * in time, or if it was stopped: it never takes longer than `ms` and `graceMs`,
 * because the merge slot is held meanwhile.
 */
export const regenerate = (
  root: string,
  file: string,
  platform: NodeJS.Platform,
  o: { signal?: AbortSignal; ms?: number; graceMs?: number } = {},
): Promise<boolean> => {
  const lock = lockOf(file);
  if (lock === null || !lock.auto) return Promise.resolve(false);
  const [program = "", ...args] = lock.command.split(" ");
  const windows = platform === "win32";
  return new Promise((resolve) => {
    const child = spawn(program, args, {
      cwd: posix.join(root.replaceAll("\\", "/"), posix.dirname(file)),
      stdio: "ignore",
      windowsHide: true,
      detached: !windows,
      shell: windows, // npm and pnpm are .cmd files there; every word is ours
    });
    let grace: ReturnType<typeof setTimeout> | undefined;
    const done = (ok: boolean): void => {
      clearTimeout(timer);
      clearTimeout(grace);
      o.signal?.removeEventListener("abort", end);
      resolve(ok);
    };
    const kill = (): void => {
      if (child.pid !== undefined) endTree(child.pid, "SIGKILL");
      child.unref(); // if even that doesn't end it, it's no longer our business
      done(false);
    };
    const end = (): void => {
      if (grace !== undefined) return;
      grace = setTimeout(kill, o.graceMs ?? GRACE_MS);
      if (child.pid !== undefined) endTree(child.pid);
    };
    const timer = setTimeout(end, o.ms ?? REGENERATE_MS);
    child.once("error", () => done(false));
    // Told to stop, it may have left others of its own behind.
    child.once("exit", (code) => (grace === undefined ? done(code === 0) : kill()));
    if (o.signal?.aborted === true) end();
    else o.signal?.addEventListener("abort", end);
  });
};
