// SPDX-License-Identifier: Apache-2.0
// room create, invite, join and relay dev. None of them pushes, and none
// prints a token.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LIMITS, NameSchema, RoomSettingsSchema, type RoomState } from "@crewlatch/core";
import { clean, safeName } from "../../local/src/render.js";
import {
  CONFIG_FILE,
  credentialsPath,
  findRepo,
  type LoadedRepo,
  loadRepo,
  type RepoRoot,
} from "../../local/src/repo.js";
import { address } from "../../local/src/talk.js";
import { typed } from "./command.js";
import { allowTools, git, saveCredentials, TOOLS_RULE, toolsAllowed } from "./files.js";
import { Fail, type Io, Usage } from "./io.js";
import {
  asMember,
  createRoom,
  InviteSchema,
  isLoopback,
  joinRoom,
  type Member,
  relayUrl,
} from "./relay.js";

const NAME_RULE = "use 1 to 32 letters, digits, spaces, dots, dashes or underscores";

/** Teammates see it, so it is only ever what the person typed, never a system user name. */
const memberName = async (io: Io, given: string | undefined): Promise<string> => {
  const typed =
    given ?? (io.interactive ? await io.ask("Your name, as teammates will see it: ") : "");
  if (typed === "") throw new Usage("give your name with --name; teammates will see it");
  if (!NameSchema.safeParse(typed).success) throw new Fail(`that name won't do: ${NAME_RULE}`);
  return typed;
};

const machineLabel = (given: string | undefined): string => {
  const label = given ?? `machine-${randomBytes(2).toString("hex")}`;
  if (!NameSchema.safeParse(label).success) throw new Fail(`that label won't do: ${NAME_RULE}`);
  return label;
};

const times = (n: number): string => (n === 1 ? "once" : `${n} times`);
const hours = (n: number): string => (n === 1 ? "1 hour" : `${n} hours`);

const relayPackage = (io: Io): string => join(io.pluginRoot, "..", "relay-cloudflare");

/** The relay's create secret: from the environment, the local dev relay's own file, or the person. */
const createSecret = async (io: Io, relay: string): Promise<string> => {
  const env = io.env.CREWLATCH_CREATE_SECRET;
  if (env !== undefined && env !== "") return env;
  const devVars = join(relayPackage(io), ".dev.vars");
  if (isLoopback(relay) && existsSync(devVars)) {
    const m = /^ROOM_CREATE_SECRET=(\S+)$/m.exec(readFileSync(devVars, "utf8"));
    if (m?.[1] !== undefined) return m[1];
  }
  const typed = io.interactive ? await io.askSecret("The relay's create secret: ") : "";
  if (typed === "") throw new Fail("set CREWLATCH_CREATE_SECRET to the relay's create secret");
  return typed;
};

/** How to start Claude Code with the plugin until there is a marketplace (Phase 8). */
const launchHint = (io: Io): string[] => [
  "Start Claude Code in this repo with:",
  `  claude --plugin-dir "${io.pluginRoot}" --settings '{"enabledPlugins":{"crewlatch@inline":true}}'`,
];

const guardHint = (io: Io): string[] => [
  "To have git check commits and pushes in this clone as well:",
  `  ${typed(io, "guard install")}`,
];

const offerTools = async (io: Io, repo: RepoRoot): Promise<void> => {
  if (toolsAllowed(repo)) return;
  if (!io.interactive) {
    io.out(
      "Claude Code will ask before each use of Crewlatch's tools. To allow them all, a person",
    );
    io.out("can run `crewlatch join` in a terminal.");
    return;
  }
  io.out("");
  io.out("Claude Code asks before each use of a plugin's tools. Crewlatch's tools only read and");
  io.out("change the room: tasks, leases and status.");
  const yes = /^y(es)?$/i.test(
    await io.ask("Let Claude use them in this repo without asking? [y/N] "),
  );
  if (!yes) return;
  const by = `add "${TOOLS_RULE}" to permissions.allow yourself`;
  const r = allowTools(repo);
  if (r === "done") io.out("Added to .claude/settings.local.json, which git ignores.");
  else if (r === "tracked") {
    io.out(`.claude/settings.local.json is committed in this repo, so it wasn't changed; ${by}.`);
  } else io.out(`.claude/settings.local.json isn't valid JSON, so it wasn't changed; ${by}.`);
};

/** A token for another room would be lost by overwriting it. */
const refuseToReplace = (commonDir: string, replace: boolean): void => {
  if (replace || !existsSync(credentialsPath(commonDir))) return;
  throw new Fail(
    "this repo already has credentials for another room on this machine. To replace them, add --replace",
  );
};

export interface CreateOptions {
  relay: string | undefined;
  name: string | undefined;
  label: string | undefined;
  branch: string | undefined;
  policy: string | undefined;
  shared: string[];
  replace: boolean;
}

export const roomCreate = async (io: Io, o: CreateOptions): Promise<void> => {
  const repo = findRepo(io.cwd);
  if (repo === null) throw new Fail("run this inside a git repository");
  const config = join(repo.root, CONFIG_FILE);
  if (existsSync(config)) {
    throw new Fail(
      `${CONFIG_FILE} is already here, so this repo has a room. To add someone, run: crewlatch invite`,
    );
  }
  refuseToReplace(repo.commonDir, o.replace);
  if (o.relay === undefined) throw new Usage("say which relay with --relay");
  const relay = relayUrl(o.relay);
  const chosen = {
    ...(o.branch === undefined ? {} : { integration_branch: o.branch }),
    ...(o.policy === undefined ? {} : { edit_policy: o.policy }),
    ...(o.shared.length === 0 ? {} : { shared_paths: o.shared }),
  };
  const settings = RoomSettingsSchema.safeParse(chosen);
  if (!settings.success) {
    const field = String(settings.error.issues[0]?.path[0] ?? "");
    const flag = {
      integration_branch: "--branch",
      edit_policy: "--policy",
      shared_paths: "--shared",
    };
    throw new Fail(`${flag[field as keyof typeof flag] ?? "a setting"} isn't valid`);
  }
  const branch = settings.data.integration_branch;
  for (const at of [branch, `origin/${branch}`]) {
    const ref = `refs/${at === branch ? "heads" : "remotes"}/${at}`;
    if (git(repo.root, "cat-file", "-e", `${ref}:${CONFIG_FILE}`) !== null) {
      throw new Fail(
        `${at} already has ${CONFIG_FILE}, so this repo has a room. Switch to ${branch}, then run: crewlatch join <invite code>`,
      );
    }
  }
  const name = await memberName(io, o.name);
  const label = machineLabel(o.label);
  const secret = await createSecret(io, relay);

  const room = await createRoom(io, relay, secret, name, chosen);
  saveCredentials(io, repo, {
    relay_url: relay,
    room: room.room_id,
    member_id: room.member_id,
    token: room.token,
    machine_label: label,
  });
  const committed = { relay, room: room.room_id, integration_branch: branch, ...chosen };
  writeFileSync(config, `${JSON.stringify(committed, null, 2)}\n`, { flag: "wx" });

  io.out(`Room ${room.room_id} is ready on ${relay}. You're its admin.`);
  io.out(`  Invite code: ${room.invite.code}`);
  io.out(`  It works ${times(room.invite.uses)}, for 24 hours. Send it privately.`);
  io.out("");
  const next = integrationBranch(repo, branch);
  io.out(next.line);
  io.out("Next, so teammates can join:");
  for (const s of next.steps) io.out(`  ${s}`);
  io.out(`They ${next.arrive}, then run: crewlatch join <invite code>`);
  for (const l of guardHint(io)) io.out(l);
  io.out("");
  for (const l of launchHint(io)) io.out(l);
  await offerTools(io, repo);
};

interface Next {
  line: string;
  steps: string[];
  /** How a teammate gets a checkout that has the config. */
  arrive: string;
}

/**
 * Makes the integration branch if it's missing, and says what is left to do.
 * The config has to be on that branch, because tasks' branches start there and
 * Crewlatch is off in a checkout without it; and best on the current one too.
 * Nothing is committed or pushed here.
 */
const integrationBranch = (repo: RepoRoot, branch: string): Next => {
  const ok = (...args: string[]): boolean => git(repo.root, ...args) !== null;
  const commit = `git add ${CONFIG_FILE} && git commit -m "Add the Crewlatch room"`;
  const push = (...refs: string[]): string => `git push -u origin ${refs.join(" ")}`;
  const switched = { arrive: `check out ${branch}` };

  const here = git(repo.root, "symbolic-ref", "--short", "--quiet", "HEAD");
  if (here === branch) {
    const line = `The integration branch ${branch} is already here.`;
    return { line, steps: [commit, push(branch)], ...switched };
  }
  // It goes into a command that people paste, and git allows `;` and `$` in it.
  const plain = here !== null && /^\w[\w./-]*$/.test(here);
  if (!ok("rev-parse", "--verify", "--quiet", "HEAD")) {
    const line = `There's no commit yet, so the steps below make the integration branch ${branch}.`;
    return plain
      ? { line, steps: [commit, `git branch ${branch}`, push(here, branch)], arrive: "pull" }
      : { line, steps: [`git switch -c ${branch}`, commit, push(branch)], ...switched };
  }

  const local = `refs/heads/${branch}`;
  let line = `The integration branch ${branch} is already here.`;
  if (!ok("show-ref", "--verify", "--quiet", local)) {
    const remote = ok("show-ref", "--verify", "--quiet", `refs/remotes/origin/${branch}`);
    const from = remote ? `origin/${branch}` : "HEAD";
    if (!ok("branch", "--no-track", branch, from)) {
      return {
        line: `Couldn't make the integration branch ${branch}: another branch's name may clash with it.`,
        steps: [`git switch -c ${branch}`, commit, push(branch)],
        ...switched,
      };
    }
    line = `Made the integration branch ${branch} from ${from}. It isn't pushed.`;
  }
  // `git fetch .` moves a branch that isn't checked out, and only ever forwards.
  return plain && ok("merge-base", "--is-ancestor", local, "HEAD")
    ? { line, steps: [commit, `git fetch . HEAD:${branch}`, push(here, branch)], arrive: "pull" }
    : { line, steps: [`git switch ${branch}`, commit, push(branch)], ...switched };
};

export const NOT_READY: Readonly<Record<Exclude<LoadedRepo["kind"], "ready">, string>> = {
  unconfigured: `there's no ${CONFIG_FILE} here. Pull the branch that has it, or make a room with: crewlatch room create`,
  invalid_config: `${CONFIG_FILE} isn't valid`,
  not_joined: "this machine hasn't joined the room. Run: crewlatch join <invite code>",
  invalid_credentials: "this machine's credentials are damaged. Run: crewlatch join <invite code>",
  mismatch: `${CONFIG_FILE} names a different relay or room than the one this machine joined`,
};

export const joinedRepo = (io: Io): Extract<LoadedRepo, { kind: "ready" }> => {
  const r = loadRepo(io.cwd);
  if (r.kind !== "ready") throw new Fail(NOT_READY[r.kind]);
  return r;
};

export const DISCONNECTED: Readonly<Record<string, string>> = {
  unreachable: "can't reach the relay",
  unauthorized: "the relay doesn't accept this machine's token. Join again with a new invite",
  revoked: "you were removed from this room",
};

const NOT_OURS = "the relay gave an answer that isn't Crewlatch's";

/** Runs `use` as this machine's member, connected to the room this repo is in. */
export const inRoom = async <T>(
  io: Io,
  use: (m: Member, state: RoomState, at: ReturnType<typeof joinedRepo>) => Promise<T>,
): Promise<T> => {
  const at = joinedRepo(io);
  const r = await asMember(io, at.creds, at.repo.root, async (m) => {
    if (m.state === null) throw new Fail(NOT_OURS);
    return use(m, m.state, at);
  });
  if (!r.ok) throw new Fail(DISCONNECTED[r.why] ?? "the relay closed the connection");
  return r.value;
};

export const invite = async (
  io: Io,
  o: { uses: number | undefined; hours: number | undefined; admin: boolean },
): Promise<void> => {
  const payload = {
    uses: o.uses ?? 10,
    ttl_min: Math.round((o.hours ?? 24) * 60),
    role: o.admin ? "admin" : "member",
  };
  const r = await inRoom(io, (m) => m.cmd("invite_create", payload));
  if (!r.ok) throw new Fail(`the relay refused: ${clean(r.message, 200)}`);
  const i = InviteSchema.safeParse(r.result);
  if (!i.success) throw new Fail(NOT_OURS);
  io.out(`Invite code: ${i.data.code}`);
  const as = o.admin ? "as an ADMIN, who can remove others" : "as a member";
  io.out(`It works ${times(i.data.uses)}, for ${hours(o.hours ?? 24)}, ${as}. Send it privately.`);
  io.out(`In their clone, teammates run: crewlatch join <invite code>`);
};

/** A message from the person themself, not from one of their agents. */
export const sayAs = async (
  io: Io,
  o: { to: string | undefined; urgent: boolean; text: string },
): Promise<void> => {
  const text = o.text.trim();
  if (text === "") throw new Usage("give the message: crewlatch say <message>");
  if (text.length > LIMITS.text) {
    throw new Fail(`that's ${text.length} characters, and a message has at most ${LIMITS.text}`);
  }
  const r = await inRoom(io, async (m, state) => {
    const to = address(state, o.to ?? "all");
    if (to === null) throw new Fail("nobody in the room has that name");
    if (to === "ambiguous") throw new Fail("more than one person has that name");
    const priority = o.urgent ? "urgent" : "normal";
    return m.cmd("send", { to, type: "heads_up", text, priority });
  });
  if (!r.ok) throw new Fail(`not sent: ${clean(r.message, 200)}`);
  const who = o.to === undefined || o.to === "all" ? "everyone" : clean(o.to, 80);
  io.out(`Sent to ${who}${o.urgent ? ", as urgent" : ""}.`);
};

export const join_ = async (
  io: Io,
  o: {
    invite: string | undefined;
    name: string | undefined;
    label: string | undefined;
    replace: boolean;
  },
): Promise<void> => {
  const r = loadRepo(io.cwd);
  if (r.kind === "unconfigured" || r.kind === "invalid_config") throw new Fail(NOT_READY[r.kind]);
  if (r.kind === "ready" && !o.replace) {
    io.out(`This machine is already in room ${r.config.room} on ${r.config.relay}.`);
    await offerTools(io, r.repo);
    return;
  }
  if (r.kind === "mismatch") refuseToReplace(r.repo.commonDir, o.replace);
  if (o.invite === undefined) throw new Usage("give the invite code: crewlatch join <invite code>");
  // Named by a file a teammate committed, so the person should see where the code goes.
  io.out(`Joining room ${r.config.room} on ${r.config.relay}`);
  const name = await memberName(io, o.name);
  const label = machineLabel(o.label);
  const joined = await joinRoom(io, r.config.relay, r.config.room, o.invite, name);
  if (joined.room_id !== r.config.room) throw new Fail("the relay answered for a different room");
  saveCredentials(io, r.repo, {
    relay_url: r.config.relay,
    room: joined.room_id,
    member_id: joined.member_id,
    token: joined.token,
    machine_label: label,
  });
  io.out(`Joined as ${safeName(name)}${joined.role === "admin" ? ", an admin" : ""}.`);
  for (const l of guardHint(io)) io.out(l);
  for (const l of launchHint(io)) io.out(l);
  await offerTools(io, r.repo);
};

/** Runs the workspace's dev relay until Ctrl-C. From Phase 7 it runs in this process. */
export const relayDev = async (io: Io, port: number | undefined): Promise<number> => {
  const script = join(relayPackage(io), "scripts", "dev.ts");
  if (!existsSync(script)) {
    throw new Fail("relay dev needs a checkout of the Crewlatch repo for now (until Phase 7)");
  }
  const child = spawn(process.execPath, [script], {
    stdio: "inherit",
    env: { ...io.env, ...(port === undefined ? {} : { CREWLATCH_RELAY_PORT: String(port) }) },
  });
  const pass = (sig: NodeJS.Signals) => (): void => void child.kill(sig);
  const [int, term] = [pass("SIGINT"), pass("SIGTERM")];
  process.on("SIGINT", int);
  process.on("SIGTERM", term);
  try {
    return await new Promise((resolve) => {
      child.once("error", () => resolve(1));
      child.once("exit", (code) => resolve(code ?? 0));
    });
  } finally {
    process.off("SIGINT", int);
    process.off("SIGTERM", term);
  }
};
