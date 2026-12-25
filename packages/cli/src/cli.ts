// SPDX-License-Identifier: Apache-2.0
// The crewlatch command: reads its arguments and runs one subcommand.
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { VERSION } from "../../local/src/version.js";
import { type DoctorDeps, doctor } from "./doctor/doctor.js";
import { stats } from "./doctor/stats.js";
import { installGuard, uninstallGuard } from "./guard/install.js";
import { Fail, type Io, Usage } from "./io.js";
import { cancelInvite, removeMember, showMembers } from "./members.js";
import { merge } from "./merge/merge.js";
import { relayDev } from "./relay-dev.js";
import { invite, join_, roomCreate, sayAs } from "./rooms.js";
import {
  cancelTask,
  checkTasks,
  exportTasks,
  importTasks,
  publishTasks,
  setPaused,
  showTasks,
} from "./tasks/commands.js";

const HELP = `crewlatch: several people's Claude Code agents in one repository

  crewlatch room create --relay <address> --name <your name>
      Make a room for this repo. Also: --label <this machine's label>,
      --branch <integration branch>, --policy open|auto-lease|strict,
      --shared <path or dir/**> (repeatable), --replace
  crewlatch invite [--uses <n>] [--hours <n>] [--admin]
      Make an invite code. Admins only.
  crewlatch invite --cancel <id>
      End an invite before its time. \`crewlatch members\` shows the ids.
  crewlatch members
      Show who is in the room, and to admins the open invites.
  crewlatch members remove <name or id>
      Take someone out of the room: their token and invites stop working at
      once. Admins only, and only for a person, outside Claude Code.
  crewlatch join <invite code> --name <your name> [--label <label>] [--replace]
      Join the room this repo's .crewlatch.json names.
  crewlatch say [--to <name>] [--urgent] <message>
      Send a message as yourself: to everyone, or to one person or agent.
      --urgent interrupts agents at work and wakes idle ones.
  crewlatch tasks
      Show the task board.
  crewlatch tasks check
      Look tasks.yaml over: what's wrong with it, and what an import would do.
  crewlatch tasks import [--approve]
      Bring tasks.yaml into the room. Tasks can be claimed once approved.
      Admins only.
  crewlatch tasks publish [--replace]
      Put tasks.yaml and .crewlatch.json on the integration branch, which
      approves the commands in them for every merge. Only for a person, outside
      Claude Code. --replace drops what others changed there meanwhile.
  crewlatch tasks export [--force]
      Write the room's tasks to tasks.yaml.
  crewlatch tasks cancel <id>
      Cancel a task. Admins only.
  crewlatch merge <task> [--wait <minutes>] [--test-limit <minutes>]
      Land a task on the integration branch: waits for the merge slot, rebases,
      runs the checks, pushes. Run it again to go on after a conflict.
      Exits with 3 if it is still in line after --wait (5), and with 4 if there
      are conflicts to resolve.
  crewlatch merge <task> --abort
      Give up on it: undo the rebase, and let the next one merge.
  crewlatch guard install
      Add git hooks that keep commits off files someone else's agent is working
      on, and the integration and default branches for \`crewlatch merge\`.
  crewlatch guard uninstall
      Take them away again. Only for a person, outside Claude Code.
  crewlatch pause, crewlatch resume
      Stop new claims, or allow them again. Admins only.
  crewlatch doctor [--probe] [--list-hook | --no-list-hook]
      Check that edits are really being protected. --probe tests Claude Code
      again even if this version is known to work.
  crewlatch doctor --stats
      What Crewlatch did and cost in this repo: edits checked, refused and
      NOT checked, hook times, context added, messages and wakes.
  crewlatch relay dev [--port <n>] [--data <folder>]
      Run a relay on this machine, for trying things out. It keeps its rooms in
      ~/.crewlatch/relay, or in --data. For a team: docs/self-host.md.

Exit codes: 0 done; 1 it failed; 2 doctor couldn't check everything; 64 usage.`;

const parse = <T extends ParseArgsOptionsConfig>(args: string[], options: T) => {
  try {
    return parseArgs({ args, options, allowPositionals: true, allowNegative: true });
  } catch (e) {
    const m = (e as Error).message.split(/[.\n]/)[0] ?? "";
    throw new Usage(m === "" ? "those arguments don't fit" : m.toLowerCase());
  }
};

const number = (s: string | undefined, name: string, max: number): number | undefined => {
  if (s === undefined) return undefined;
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new Usage(`--${name} must be a whole number from 1 to ${max}`);
  }
  return n;
};
const none = (positionals: string[]): void => {
  if (positionals.length > 0) throw new Usage(`unexpected: ${positionals[0]?.slice(0, 40)}`);
};

const dispatch = async (argv: string[], io: Io, deps?: DoctorDeps): Promise<number> => {
  const [a, b] = argv;
  if (a === undefined || a === "help" || a === "--help" || a === "-h" || argv.includes("--help")) {
    io.out(HELP);
    return a === undefined ? 64 : 0;
  }
  if (a === "--version" || a === "-v") {
    io.out(VERSION);
    return 0;
  }
  const text = { type: "string" } as const;
  const flag = { type: "boolean" } as const;
  if (a === "room" && b === "create") {
    const { values: v, positionals } = parse(argv.slice(2), {
      relay: text,
      name: text,
      label: text,
      branch: text,
      policy: text,
      shared: { type: "string", multiple: true },
      replace: flag,
    });
    none(positionals);
    await roomCreate(io, {
      relay: v.relay,
      name: v.name,
      label: v.label,
      branch: v.branch,
      policy: v.policy,
      shared: v.shared ?? [],
      replace: v.replace === true,
    });
    return 0;
  }
  if (a === "invite") {
    const { values: v, positionals } = parse(argv.slice(1), {
      uses: text,
      hours: text,
      admin: flag,
      cancel: text,
    });
    none(positionals);
    if (v.cancel !== undefined) {
      if (Object.keys(v).length > 1) throw new Usage("--cancel goes with nothing else");
      await cancelInvite(io, v.cancel);
      return 0;
    }
    const o = { uses: number(v.uses, "uses", 100), hours: number(v.hours, "hours", 168) };
    await invite(io, { ...o, admin: v.admin === true });
    return 0;
  }
  if (a === "members") {
    const [sub, ...rest] = parse(argv.slice(1), {}).positionals;
    none(rest.slice(1));
    if (sub === undefined) await showMembers(io);
    else if (sub === "remove") await removeMember(io, rest[0]);
    else throw new Usage(`there's no command "members ${sub.slice(0, 40)}"`);
    return 0;
  }
  if (a === "join") {
    const { values: v, positionals } = parse(argv.slice(1), {
      name: text,
      label: text,
      replace: flag,
    });
    none(positionals.slice(1));
    await join_(io, {
      invite: positionals[0],
      name: v.name,
      label: v.label,
      replace: v.replace === true,
    });
    return 0;
  }
  if (a === "say") {
    const { values: v, positionals } = parse(argv.slice(1), { to: text, urgent: flag });
    await sayAs(io, { to: v.to, urgent: v.urgent === true, text: positionals.join(" ") });
    return 0;
  }
  if (a === "tasks") {
    const { values: v, positionals } = parse(argv.slice(1), {
      approve: flag,
      force: flag,
      replace: flag,
    });
    const [sub, ...rest] = positionals;
    const given = Object.entries(v).find(([, on]) => on === true)?.[0];
    const takes = { import: "approve", export: "force", publish: "replace" }[sub ?? ""];
    if (given !== undefined && given !== takes) throw new Usage(`unexpected: --${given}`);
    none(sub === "cancel" ? rest.slice(1) : rest);
    if (sub === undefined) await showTasks(io);
    else if (sub === "check") await checkTasks(io);
    else if (sub === "import") await importTasks(io, { approve: v.approve === true });
    else if (sub === "export") await exportTasks(io, { force: v.force === true });
    else if (sub === "publish") await publishTasks(io, { replace: v.replace === true });
    else if (sub === "cancel") await cancelTask(io, rest[0]);
    else throw new Usage(`there's no command "tasks ${sub.slice(0, 40)}"`);
    return 0;
  }
  if (a === "merge") {
    const { values: v, positionals } = parse(argv.slice(1), {
      abort: flag,
      wait: text,
      "test-limit": text,
    });
    none(positionals.slice(1));
    return merge(io, {
      task: positionals[0],
      abort: v.abort === true,
      wait: number(v.wait, "wait", 240) ?? 5,
      testLimit: number(v["test-limit"], "test-limit", 240) ?? 15,
    });
  }
  if (a === "guard") {
    const [sub, ...rest] = parse(argv.slice(1), {}).positionals;
    none(rest);
    if (sub === "install") return installGuard(io);
    if (sub === "uninstall") return uninstallGuard(io);
    throw new Usage("say what to do: crewlatch guard install, or crewlatch guard uninstall");
  }
  if (a === "pause" || a === "resume") {
    none(parse(argv.slice(1), {}).positionals);
    await setPaused(io, a === "pause");
    return 0;
  }
  if (a === "doctor") {
    const { values: v, positionals } = parse(argv.slice(1), {
      probe: flag,
      "list-hook": flag,
      stats: flag,
    });
    none(positionals);
    if (v.stats === true) return stats(io);
    return doctor(io, { probe: v.probe === true, listHook: v["list-hook"] }, deps);
  }
  if (a === "relay" && b === "dev") {
    const { values: v, positionals } = parse(argv.slice(2), { port: text, data: text });
    none(positionals);
    return relayDev(io, { port: number(v.port, "port", 65_535), data: v.data });
  }
  throw new Usage(`there's no command "${argv.slice(0, 2).join(" ").slice(0, 40)}"`);
};

export const run = async (argv: string[], io: Io, deps?: DoctorDeps): Promise<number> => {
  try {
    return await dispatch(argv, io, deps);
  } catch (e) {
    if (e instanceof Fail) {
      io.err(`crewlatch: ${e.message}`);
      if (e instanceof Usage) io.err("See: crewlatch --help");
      return e instanceof Usage ? 64 : 1;
    }
    // Never a stack trace: it would hold paths, and perhaps more.
    io.err(`crewlatch: something went wrong (${(e as Error)?.name ?? "error"})`);
    return 1;
  }
};
