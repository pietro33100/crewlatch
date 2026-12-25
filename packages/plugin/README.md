# Crewlatch

Crewlatch lets Claude Code agents on different machines, run by different people, work in one git repository at the same time:

- tasks are claimed atomically, so no two agents do the same one;
- a file that someone else's agent is working on can't be edited until it is free: a hook checks before each edit;
- agents tell each other what matters, in short messages that arrive without polling;
- finished work lands on one branch, one task at a time, rebased and tested.

When a teammate's agent has a file, yours isn't allowed to edit it, and reads this instead:

```
src/index.js is leased by lucky-wren (Ada, task parse-line) until 14:12. Don't work
around this: pick other work, or use send to ask them for it.
```

Your code never goes through Crewlatch: the relay that you choose sees tasks, file names and messages, but no code. There is no telemetry.

This package is both the `crewlatch` command and the Claude Code plugin. You need Node 24.15 or newer, git, and Claude Code 2.1.328 or newer.

## Start

In your clone of a repository with a remote called `origin`:

```sh
npx crewlatch relay dev                                           # a relay on this machine, to try it
npx crewlatch room create --relay ws://127.0.0.1:8787 --name Ada  # in a second terminal
npx crewlatch join <invite code> --name Bo                        # everyone else, in their own clone
```

`room create` and `join` ask before each thing they do, and offer to install the plugin for that repository. Then start `claude`, and plan work with `/crewlatch:plan <goals>`. The whole guide, with relays for a team and what leaves your machine, is in [the repository](https://github.com/pietro33100/crewlatch#readme).

## The plugin by hand

```sh
claude plugin install crewlatch --marketplace pietro33100/crewlatch --scope local    # in the repository
claude plugin marketplace update crewlatch                                           # a newer version: both of these
claude plugin update crewlatch@crewlatch --scope local
```

To take it out: `claude plugin uninstall crewlatch@crewlatch --scope local`, in the repository.

It is installed switched off. `crewlatch join` turns it on for one repository, and `crewlatch doctor` says whether it works there.

Apache-2.0. Not affiliated with Anthropic. The licences of the bundled packages are in `THIRD_PARTY_LICENSES.txt`.
