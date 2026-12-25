// SPDX-License-Identifier: Apache-2.0
// `crewlatch relay dev`: a relay on this machine, in this process. Its code is
// a bundle of its own (relay-node), which no other command loads.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as RelayBundle from "../../relay-node/src/main.js";
import { homeOf } from "./doctor/behaviours.js";
import { Fail, type Io } from "./io.js";

export const DEV_PORT = 8787;

type Bundle = Pick<typeof RelayBundle, "startRelay" | "startProblem">;

const shipped = async (io: Io): Promise<Bundle> => {
  const file = join(io.pluginRoot, "dist", "relay.js");
  if (!existsSync(file)) throw new Fail("this copy of Crewlatch came without its relay");
  return (await import(pathToFileURL(file).href)) as Bundle;
};

/** Where the relay of `relay dev` keeps its rooms, unless told otherwise. */
const devFolder = (io: Io): string => join(homeOf(io), ".crewlatch", "relay");
const secretFile = (dir: string): string => join(dir, "create-secret");

const readSecret = (dir: string): string | null => {
  try {
    const s = readFileSync(secretFile(dir), "utf8").trim();
    return /^[A-Za-z0-9_-]{43}$/.test(s) ? s : null;
  } catch {
    return null;
  }
};

/** The create secret of this machine's own relay, if it has one. */
export const localSecret = (io: Io): string | null => readSecret(devFolder(io));

const makeSecret = (dir: string): string => {
  const secret = randomBytes(32).toString("base64url");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(secretFile(dir), `${secret}\n`, { mode: 0o600 });
  return secret;
};

/** Runs until Ctrl-C. */
export const relayDev = async (
  io: Io,
  o: { port?: number | undefined; data?: string | undefined },
  load: (io: Io) => Promise<Bundle> = shipped,
): Promise<number> => {
  const dir = o.data === undefined ? devFolder(io) : resolve(io.cwd, o.data);
  const { startRelay, startProblem } = await load(io);
  let relay: RelayBundle.Relay;
  try {
    relay = await startRelay({
      dataDir: dir,
      secret: readSecret(dir) ?? makeSecret(dir),
      port: o.port ?? DEV_PORT,
      log: (line) => io.err(`crewlatch relay: ${line}`),
    });
  } catch (e) {
    throw new Fail(`the relay can't start: ${startProblem(e)}`);
  }
  io.out(`crewlatch relay: ws://127.0.0.1:${relay.port}`);
  io.out(`Its rooms, and the secret for making one, are in ${dir}. Stop it with Ctrl-C.`);
  await new Promise<void>((stop) => {
    io.onInterrupt?.(stop);
  });
  await relay.stop();
  return 0;
};
