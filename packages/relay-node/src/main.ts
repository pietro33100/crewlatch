// SPDX-License-Identifier: Apache-2.0
// dist/relay.js. Run by itself, it is the self-hosted relay, set up through its
// environment (docs/self-host.md). `crewlatch relay dev` imports startRelay from it.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SECRET } from "../../relay-cloudflare/src/engine/auth.js";
import { FolderInUse } from "./rooms.js";
import { type Relay, type RelayOptions, startRelay } from "./server.js";

export { type Relay, startRelay };

/** A setting that won't do. The message is for whoever runs the relay. */
export class BadSetting extends Error {}

type Env = Readonly<Record<string, string | undefined>>;
const given = (env: Env, name: string): string | undefined =>
  env[name] === "" ? undefined : env[name];

/** Going on with one that is no good would look like a relay that refuses everybody, for no reason. */
const createSecret = (env: Env): string | undefined => {
  const file = given(env, "ROOM_CREATE_SECRET_FILE");
  let secret = given(env, "ROOM_CREATE_SECRET");
  if (file !== undefined) {
    try {
      secret = readFileSync(file, "utf8").trim();
    } catch {
      throw new BadSetting("ROOM_CREATE_SECRET_FILE can't be read");
    }
  }
  if (secret !== undefined && secret !== "" && !SECRET.test(secret)) {
    throw new BadSetting(
      "the create secret must be up to 512 letters, digits and signs, without spaces",
    );
  }
  return secret;
};

export const settings = (env: Env): RelayOptions => {
  const port = Number(given(env, "CREWLATCH_RELAY_PORT") ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new BadSetting("CREWLATCH_RELAY_PORT must be a port number");
  }
  return {
    dataDir: resolve(given(env, "CREWLATCH_RELAY_DATA") ?? "crewlatch-relay-data"),
    host: given(env, "CREWLATCH_RELAY_HOST") ?? "127.0.0.1",
    port,
    names: (given(env, "CREWLATCH_RELAY_NAMES") ?? "").split(/[\s,]+/).filter((n) => n !== ""),
    secret: createSecret(env),
  };
};

/** What went wrong at the start, in words, without paths or stack traces. */
export const startProblem = (e: unknown): string => {
  if (e instanceof FolderInUse || e instanceof BadSetting) return e.message;
  const code = String((e as { code?: unknown } | null)?.code ?? "error");
  if (code === "EADDRINUSE") return "that port is taken";
  if (code === "EACCES" || code === "EPERM") return "no permission for the data folder or the port";
  if (code === "EADDRNOTAVAIL" || code === "ENOTFOUND") {
    return "this machine doesn't have that address";
  }
  return `it couldn't start (${code})`;
};

const main = async (): Promise<void> => {
  const say = (line: string): void => void process.stdout.write(`crewlatch-relay: ${line}\n`);
  try {
    const o = settings(process.env);
    const relay = await startRelay(o);
    if (o.secret === undefined || o.secret === "") {
      say("ROOM_CREATE_SECRET isn't set, so nobody can create rooms");
    }
    say(`listening on ${relay.url}`);
    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      process.once(sig, () => {
        void relay.stop().then(() => process.exit(0));
      });
    }
  } catch (e) {
    process.stderr.write(`crewlatch-relay: ${startProblem(e)}\n`);
    process.exit(1);
  }
};

if (import.meta.main) await main();
