# Crewlatch

[![CI](https://github.com/pietro33100/crewlatch/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/pietro33100/crewlatch/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

**Your team's Claude Code agents, working in one git repository without getting in each other's way.**

When several people each run Claude Code on the same repository, two agents build the same thing, edit the same file and push branches that conflict, and you carry messages between them. Crewlatch gives the agents a shared room:

- **Tasks are claimed atomically.** No two agents do the same one, and what depends on it waits.
- **Files are leased, and a hook checks before each edit.** If a teammate's agent is working on a file, yours is refused and told who has it.
- **Agents tell each other what matters** in short messages that arrive by themselves. Nobody polls, and a quiet room costs no tokens.
- **Finished work lands on one branch, one task at a time:** rebased, tested, then pushed. No merge commits and no force pushes.

It works across accounts and machines. Your code never goes through it: the room only sees tasks, file names and messages.

> **Status: 0.1, not on npm yet.** The commands below work as soon as the first version is published. Until then, `pnpm demo` in a checkout shows everything on your own machine ([docs/demo.md](docs/demo.md)).

[What it looks like](#what-it-looks-like) · [Quickstart](#quickstart) · [Commands](#commands) · [Demo](#see-it-work) · [What leaves your machine](#what-leaves-your-machine) · [Limits](#what-it-doesnt-do) · [Alternatives](#how-it-differs)

## What it looks like

Ada and Bo each started Claude Code and told it to work through the tasks in [examples/tasks.yaml](examples/tasks.yaml). `npx crewlatch tasks` shows who is on what:

```
In progress:
- format-money [merry-llama (Bo)] Print amounts of money
- parse-line [lucky-wren (Ada)] Read one line of a receipt
Ready, best first:
- check-script [normal priority, size S] Add a script that checks the syntax
Waiting for other tasks:
- receipt-total [after parse-line, format-money] Add up a receipt
```

Then Bo's Claude tries to edit a file that Ada's is working on. The edit doesn't happen, and it reads this instead:

```
src/index.js is leased by lucky-wren (Ada, task parse-line) until 14:12. Don't work
around this: pick other work, or use send to ask them for it.
```

So it asks Ada's agent for the file, or does something else until it is free. Neither Ada nor Bo has to do anything.

## How it works

```mermaid
flowchart LR
    subgraph ada["Ada's machine"]
        A["Claude Code<br/>+ Crewlatch plugin"]
    end
    subgraph bo["Bo's machine"]
        B["Claude Code<br/>+ Crewlatch plugin"]
    end
    R(["Relay<br/>tasks, leases, messages"])
    G[("Your git host<br/>code")]
    A <--> R
    B <--> R
    A <--> G
    B <--> G
```

- **The plugin** runs next to each Claude Code. Its hooks check edits and pushes, and its tools let Claude claim tasks and send messages.
- **The relay** is a small server that you choose: on your own machine, on a server, or on Cloudflare. It keeps the room.
- **Git** works as it always did. When a task is done, the agent runs `crewlatch merge`, which waits for its turn, rebases, runs the checks and pushes to `hack/main`.

## Quickstart

You need Node 24.15 or newer, git, and Claude Code 2.1.328 or newer, and a repository with a remote called `origin`.

**1. A relay.** To try it on one machine, leave this running in a terminal of its own:

```sh
npx crewlatch relay dev
```

A team needs a relay that everyone reaches: [on Cloudflare](docs/deploy-cloudflare.md), free for a weekend with four agents, or [on a server of your own](docs/self-host.md).

**2. A room,** once per repository, made in your clone:

```sh
npx crewlatch room create --relay ws://127.0.0.1:8787 --name Ada
```

It prints an invite code, and then asks before each thing it does: pushing `.crewlatch.json` to a new branch, `hack/main`, where finished work will land; installing the Claude Code plugin for this repository; and letting Claude use Crewlatch's tools without asking. If you stop halfway, `npx crewlatch join` asks what is left.

**3. Everyone else,** in their own clone (to try it alone, clone the repository a second time):

```sh
npx crewlatch join <invite code> --name Bo
```

**4. Work.** Start `claude` in each clone. Edits are protected from here on. To hand out work:

```
/crewlatch:plan <your goals>          Claude drafts tasks.yaml and shows you the plan
npx crewlatch tasks publish           in a terminal: puts the plan on hack/main, which approves its commands
/crewlatch:tasks import --approve     the tasks can be claimed now
```

Then tell each Claude: *"Work through the Crewlatch tasks until all are merged."* `/crewlatch:tasks` shows the board. When you're happy with `hack/main`, bring it into `main` with a pull request, as you would any branch.

To have your own commits and pushes checked too, run `npx crewlatch guard install`. If something seems off, `npx crewlatch doctor` says whether edits are really protected on this machine.

## Commands

| In Claude Code | In a terminal, with `npx` in front | |
|---|---|---|
| `/crewlatch:status` | | Who is online, what you hold, and what is ready |
| `/crewlatch:plan <goals>` | | Claude drafts `tasks.yaml` for you to review |
| `/crewlatch:tasks` | `crewlatch tasks` | The board. Also `check`, `publish`, `import`, `export` and `cancel` |
| `/crewlatch:say <message>` | `crewlatch say <message>` | A message from you to everyone, or to one person or agent |
| `/crewlatch:pause`, `/crewlatch:resume` | `crewlatch pause`, `crewlatch resume` | Stop new claims, and allow them again |
| `/crewlatch:join <invite>` | `crewlatch join <invite> --name <name>` | Join the room |
| | `crewlatch room create`, `invite`, `members` | Make a room, invite people, see who is in, and take someone out |
| | `crewlatch merge <task>` | Land a finished task. Agents run this themselves |
| | `crewlatch guard install` | Git hooks, so that commits and pushes are checked too, your own included |
| | `crewlatch doctor` | Are edits really protected on this machine? `--stats` shows what was checked and refused |
| | `crewlatch relay dev` | A relay on your own machine |

`npx crewlatch --help` has every option.

### Taking it out

In your clone:

```sh
npx crewlatch guard uninstall                                 # if you installed the git hooks
claude plugin uninstall crewlatch@crewlatch --scope local
```

Two things stay until you delete them: the folder `.git/crewlatch`, with your token for the room, and the line `mcp__plugin_crewlatch_crewlatch__*` in `.claude/settings.local.json`, which let Claude use the tools without asking. An admin can end your access with `npx crewlatch members remove <name>`.

## See it work

`pnpm demo --release`, in a checkout, runs the real thing on your machine: two clones, two people, two Claude Code sessions on your login, and the four tasks from above. Each session gets one prompt and nothing after that. The demo then checks, from git and from the relay's log, that:

- both agents claimed work, and all four tasks landed, one at a time;
- an edit was refused because the other agent had the file, and the two settled it between themselves;
- one agent published a contract, and the code of the other uses what it describes;
- the tests pass, and no person ran a git command.

How often it passes depends on the model:

| | Runs in which all four tasks landed | Runs in which an edit was refused | Cost of a run |
|---|---|---|---|
| Sonnet, the default here | 5 of 5 | 5 of 5 | about $0.37 |
| Haiku, with `--model=haiku` | 10 of 10 | 6 of 10: in the others, the agent asked for the file first | about $0.04 |

A run takes one to four minutes. [docs/demo.md](docs/demo.md) has a second demo that you can drive by hand.

## What leaves your machine

To the relay that you chose, over TLS, and to nobody else:

- tasks: their titles, goals, files, finish conditions and notes;
- file names, relative to the repository: what is leased, what your sessions edited lately, what a merge changed;
- messages of up to 500 characters, and contracts: a name, a summary, and where in the repository to look;
- branch names and commit ids;
- the name you gave, a made-up label for your machine, your Claude Code version, and whether your sessions are busy.

**Never:** file contents, diffs, the output of commands, environment variables, absolute paths, your system user name, or secrets. Whoever runs the relay can read what is in the room. There is no telemetry. [docs/security.md](docs/security.md) says how each of these is enforced, and which test checks it.

## What it doesn't do

- **It isn't a sandbox.** The hooks see what Claude is about to do and refuse edits and pushes, and with `crewlatch guard install` git refuses commits as well. A script that Claude writes and runs could still change a leased file.
- **`npx` trusts the folder it is started in.** A repository can bring its own `.npmrc` and its own `crewlatch`, and `npx` runs those. In one that you don't trust, install it once with `npm install -g crewlatch`, and leave out the `npx`.
- **It doesn't protect you from a teammate who means harm.** They can push code that you then run, as before.
- **If the relay can't be reached, you go on working.** Edits are let through, and Claude tells you that they aren't checked.
- **It is for hours and days, not months:** at most 50 connected agents, 500 tasks and 100 people in a room.
- **On Windows** it is tested in CI, but not yet by people in real sessions. The relay has never run on a real Cloudflare account or a public server either. Please report what you find.

## How it differs

As of December 2026:

| | Reaches | Has | Doesn't have |
|---|---|---|---|
| **Crewlatch** | Different people, accounts and machines | Tasks, leases that hooks enforce, messages that arrive by themselves, a merge queue | Agents other than Claude Code |
| **Claude Code's messages between sessions** | Your own sessions, on all your machines | Plain messages that wake idle sessions | Other people, tasks, leases, git |
| **Claude Code's agent teams** | One lead and its teammates, on one machine | A shared task list and mailbox | Other people and machines |
| **MCP Agent Mail** | Any agents that reach its server | Inboxes, advisory leases, git guards | Delivery without polling, a merge queue |
| **agentroom** (dotcommander) | Any agents that share its Redis | Task claims, leases, inboxes | Delivery without polling, identities per person, a merge queue |

If it is only you, with several sessions on one machine, you probably want agent teams or worktrees.

## More

| | |
|---|---|
| [docs/demo.md](docs/demo.md) | The demos, and setting up a repository step by step |
| [docs/self-host.md](docs/self-host.md) | A relay on your own server, with or without Docker |
| [docs/deploy-cloudflare.md](docs/deploy-cloudflare.md), [docs/cost-cloudflare.md](docs/cost-cloudflare.md) | A relay on Cloudflare, and what it costs |
| [docs/security.md](docs/security.md) | What is protected, how, and which test checks it |
| [docs/DESIGN.md](docs/DESIGN.md), [docs/adr](docs/adr) | How it is built, and why |
| [CHANGELOG.md](CHANGELOG.md) | What changed |

Found a bug, or want to change something? [CONTRIBUTING.md](CONTRIBUTING.md). A security problem? [SECURITY.md](SECURITY.md), please, and not a public issue.

[Apache-2.0](LICENSE). Not affiliated with Anthropic.
