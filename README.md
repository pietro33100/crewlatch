# Crewlatch

Several people, each with Claude Code on their own machine, working in one git repository at the same time. Without coordination, two agents build the same thing, edit the same file and push branches that conflict, and you carry messages between them. Crewlatch gives the agents a shared room:

- **Tasks are claimed atomically.** No two agents do the same one, and what depends on it waits.
- **Files are leased, and a hook checks before each edit.** If a teammate's agent is working on a file, yours is refused, told who has it, and does something else.
- **Agents tell each other what matters** in short messages that arrive by themselves. Nobody polls, and a quiet room costs no tokens.
- **Finished work lands on one branch, one task at a time:** rebased, tested, then pushed. No merge commits and no force pushes.

It works across accounts and machines. Your code never goes through it: the room only sees tasks, file names and messages.

> **Status: 0.1, not on npm yet.** The commands below work as soon as the first version is published. Until then, `pnpm demo` in a checkout shows everything on your own machine ([docs/demo.md](docs/demo.md)).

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

`npx crewlatch guard install` adds git hooks, so that commits and pushes are checked too, your own included. `npx crewlatch doctor` says whether edits are really protected on this machine.

## See it work

`pnpm demo --release` runs the real thing on your machine: two clones, two people, two Claude Code sessions on your login, and the four tasks in [examples/tasks.yaml](examples/tasks.yaml). Each session gets one prompt and nothing after that. The demo then checks, from git and from the relay's log, that:

- both agents claimed work, and all four tasks landed, one at a time;
- an edit was refused because the other agent had the file, and the two settled it between themselves;
- one agent published a contract, and the code of the other uses what it describes;
- the tests pass, and no person ran a git command.

How often it passes depends on the model. With Sonnet, the default here, five of five runs passed every check, in one to four minutes and for about $0.37 each. With `--model=haiku` a run costs about $0.04, and the four tasks landed in all ten of our runs. But only in six was an edit refused: in the other four, the agent asked for the file first.

[docs/demo.md](docs/demo.md) has a second demo that you can drive by hand.

## What leaves your machine

To the relay that you chose, over TLS, and to nobody else:

- tasks: their titles, goals, files, finish conditions and notes;
- file names, relative to the repository: what is leased, what your sessions edited lately, what a merge changed;
- messages of up to 500 characters, and contracts: a name, a summary, and where in the repository to look;
- branch names and commit ids;
- the name you gave, a made-up label for your machine, your Claude Code version, and whether your sessions are busy.

**Never:** file contents, diffs, the output of commands, environment variables, absolute paths, your system user name, or secrets. Whoever runs the relay can read what is in the room. There is no telemetry. [docs/security.md](docs/security.md) says how each of these is enforced, and which test checks it.

## What it doesn't do

- **It isn't a sandbox.** The hooks see what Claude is about to do and refuse edits, commits and pushes. A script that Claude writes and runs could still change a leased file.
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

- [docs/demo.md](docs/demo.md): the demos, and all commands
- [docs/self-host.md](docs/self-host.md), [docs/deploy-cloudflare.md](docs/deploy-cloudflare.md), [docs/cost-cloudflare.md](docs/cost-cloudflare.md): the relay
- [docs/DESIGN.md](docs/DESIGN.md) and [docs/adr](docs/adr): how it is built, and why
- [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md)

Apache-2.0. Not affiliated with Anthropic.
