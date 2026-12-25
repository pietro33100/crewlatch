// SPDX-License-Identifier: Apache-2.0
// room create, invite and join. None of them pushes unless a person says yes to
// it, and none prints a token.
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CrewlatchJson,
  CrewlatchJsonSchema,
  LIMITS,
  NameSchema,
  RoomSettingsSchema,
  type RoomState,
} from "@crewlatch/core";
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
import { forPerson, forTeammate, typed } from "./command.js";
import { allowTools, git, saveCredentials, TOOLS_RULE, toolsAllowed } from "./files.js";
import { Cancelled, Fail, type Io, Usage } from "./io.js";
import { personHere, saysYes } from "./person.js";
import { goToRoom, hasOrigin, hasRoom, lookAtOrigin, offerPush } from "./place.js";
import { offerPlugin } from "./plugin.js";
import {
  asMember,
  createRoom,
  InviteSchema,
  isLoopback,
  joinRoom,
  type Member,
  Refused,
  relayUrl,
} from "./relay.js";
import { localSecret } from "./relay-dev.js";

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

/**
 * Runs `make` with the relay's create secret: from the environment, from
 * `relay dev`'s own file, or from the person.
 */
const withSecret = async <T>(
  io: Io,
  relay: string,
  make: (secret: string) => Promise<T>,
): Promise<T> => {
  const env = io.env.CREWLATCH_CREATE_SECRET;
  if (env !== undefined && env !== "") return make(env);
  const local = isLoopback(relay) ? localSecret(io) : null;
  if (local !== null) {
    try {
      return await make(local);
    } catch (e) {
      if (!(e instanceof Refused) || e.status !== 403) throw e;
      // Not `relay dev`'s relay, then: one in Docker, say, or with another --data.
      if (!io.interactive) {
        throw new Fail(`${e.message}. Please set CREWLATCH_CREATE_SECRET to that relay's own`);
      }
    }
  }
  const typed = io.interactive ? await io.askSecret("The relay's create secret: ") : "";
  if (typed === "") throw new Fail("set CREWLATCH_CREATE_SECRET to the relay's create secret");
  return make(typed);
};

const guardHint = (io: Io): string[] => [
  "To have git check commits and pushes in this clone as well:",
  `  ${typed(io, "guard install")}`,
];

const offerTools = async (io: Io, repo: RepoRoot): Promise<void> => {
  if (toolsAllowed(repo)) return;
  if (!personHere(io)) {
    io.out(
      "Claude Code will ask before each use of Crewlatch's tools. To allow them all, a person",
    );
    io.out(`can run \`${forPerson(io, "join")}\` in a terminal.`);
    return;
  }
  io.out("");
  io.out("Claude Code asks before each use of a plugin's tools. Crewlatch's tools only read and");
  io.out("change the room: tasks, leases and status.");
  if (!(await saysYes(io, "Let Claude use them in this repo without asking?"))) return;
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
      `${CONFIG_FILE} is already here, so this repo has a room. To add someone, run: ${forPerson(io, "invite")}`,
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
  await lookAtOrigin(io, repo, branch);
  for (const where of ["here", "origin"] as const) {
    if (hasRoom(repo, branch, where)) {
      throw new Fail(
        `${where === "here" ? "" : "origin/"}${branch} already has ${CONFIG_FILE}, so this repo has a room. To get in, run: ${forPerson(io, "join <invite code>")}`,
      );
    }
  }
  const name = await memberName(io, o.name);
  const label = machineLabel(o.label);

  const room = await withSecret(io, relay, (secret) => createRoom(io, relay, secret, name, chosen));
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
  await resumable(io, "The room is there.", async () => {
    await sharePlace(io, repo, CrewlatchJsonSchema.parse(committed));
    for (const l of guardHint(io)) io.out(l);
    io.out("");
    await offerPlugin(io, repo);
    await offerTools(io, repo);
  });
};

/** What is left can be stopped at any question. `join` asks what is still open. */
const resumable = async (io: Io, done: string, rest: () => Promise<void>): Promise<void> => {
  try {
    await rest();
  } catch (e) {
    if (e instanceof Cancelled) {
      io.out("");
      io.out(`${done} To go on from here: ${forPerson(io, "join")}`);
    }
    throw e;
  }
};

/** Gets the room's file to the teammates, or says how to. */
const sharePlace = async (io: Io, repo: RepoRoot, config: CrewlatchJson): Promise<void> => {
  const next = integrationBranch(repo, config.integration_branch);
  if (await offerPush(io, repo, config)) {
    io.out(`In their clone, teammates run: ${forTeammate(io, "join <invite code>")}`);
    return;
  }
  io.out(next.line);
  io.out("Next, so teammates can join:");
  for (const s of next.steps) io.out(`  ${s}`);
  io.out(`They ${next.arrive}, then run: ${forTeammate(io, "join <invite code>")}`);
};

/** `room create` was stopped before that, or the answer was no. */
const shareIfMissing = async (io: Io, repo: RepoRoot, config: CrewlatchJson): Promise<void> => {
  const branch = config.integration_branch;
  if (!personHere(io) || !hasOrigin(repo) || hasRoom(repo, branch, "origin")) return;
  await lookAtOrigin(io, repo, branch);
  if (!hasRoom(repo, branch, "origin")) await sharePlace(io, repo, config);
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
 * Nothing is committed or pushed here (`offerPush` does that, if it may).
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

export const notReady = (io: Io, kind: Exclude<LoadedRepo["kind"], "ready">): string => {
  const join = `Run: ${forPerson(io, "join <invite code>")}`;
  return {
    unconfigured: `there's no ${CONFIG_FILE} here. Pull the branch that has it, or make a room with: ${forPerson(io, "room create")}`,
    invalid_config: `${CONFIG_FILE} isn't valid`,
    not_joined: `this machine hasn't joined the room. ${join}`,
    invalid_credentials: `this machine's credentials are damaged. ${join}`,
    mismatch: `${CONFIG_FILE} names a different relay or room than the one this machine joined`,
  }[kind];
};

export const joinedRepo = (io: Io): Extract<LoadedRepo, { kind: "ready" }> => {
  const r = loadRepo(io.cwd);
  if (r.kind !== "ready") throw new Fail(notReady(io, r.kind));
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
  io.out(`In their clone, teammates run: ${forTeammate(io, "join <invite code>")}`);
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
  let r = loadRepo(io.cwd);
  if (r.kind === "unconfigured") {
    await goToRoom(io, notReady(io, "unconfigured"));
    r = loadRepo(io.cwd);
  }
  if (r.kind === "unconfigured" || r.kind === "invalid_config")
    throw new Fail(notReady(io, r.kind));
  if (r.kind === "ready" && !o.replace) {
    io.out(`This machine is already in room ${r.config.room} on ${r.config.relay}.`);
    await shareIfMissing(io, r.repo, r.config);
    await offerPlugin(io, r.repo);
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
  const { repo } = r;
  await resumable(io, "You're in the room.", async () => {
    for (const l of guardHint(io)) io.out(l);
    await offerPlugin(io, repo);
    await offerTools(io, repo);
  });
};
