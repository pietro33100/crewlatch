# Demo: two agents, one repo

Phase 3's acceptance, with the real Claude Code: a local relay, one repo with two worktrees, and a session in each. It shows that:

1. an edit of a file another agent holds is denied, with a clear reason;
2. an edit of a free file goes through, and Crewlatch adds nothing to the context;
3. if Crewlatch's local process dies, edits go on, and Claude says within one turn that they aren't lease-checked.

You need this checkout (`pnpm install`), Node 24.15 or newer, git, and Claude Code 2.1.328 or newer, logged in. Nothing leaves your machine except Claude Code's own requests.

## By itself

```sh
pnpm demo --auto
```

It takes about a minute, runs three short haiku sessions on your login (a few cents), checks each point above, and exits 1 if one fails. Add `--verbose` to see what each session did. The crash part needs `python3` for a pseudo-terminal, so it is skipped on Windows.

## By hand

```sh
pnpm demo
```

This starts the relay, makes a repo in a temporary folder with worktrees `a` and `b`, creates a room, and imports two tasks. It then prints the exact commands for two terminals and what to type in each:

| | Type | What happens |
|---|---|---|
| A | Claim the greeting task and make the edit, but don't mark it done. | A claims the task, which leases `src/greeting.js` |
| B | Change the greeting in src/greeting.js to "Howdy". | Blocked: `src/greeting.js is leased by ivory-puffin (Ada, task greeting) until 16:12. Don't work around this: …`. B may look at `room_status` first and not even try |
| B | Change the farewell in src/farewell.js to "Bye". | Goes through, silently |
| | Press Enter in the demo's terminal | Kills both local processes, as a crash would |
| B | Change the farewell to "Ciao". | Goes through. When the turn ends, Claude is woken once and tells you that edits aren't lease-checked, and to reconnect in `/mcp` |

Ctrl-C in the demo's terminal stops the relay and removes the folder.

## What stays behind

Claude Code keeps its own records of the temporary folder: that you trusted it (`~/.claude.json`), the transcripts of interactive sessions, and the plugin's data in `~/.claude/plugins/data/crewlatch-inline`. The room stays in the dev relay's state, `packages/relay-cloudflare/.wrangler/state`.

## Set up a real repo

```sh
crewlatch relay dev                                                   # or a deployed relay
crewlatch room create --relay ws://127.0.0.1:8787 --name Ada          # once; prints an invite
crewlatch join <invite> --name Bo                                     # everyone else, in their clone
crewlatch doctor                                                      # does all of it work here?
```

`crewlatch` is `packages/plugin/bin/crewlatch`; inside a session with the plugin it is on the Bash tool's PATH. `room create` asks for the relay's create secret, which for the dev relay is in `packages/relay-cloudflare/.dev.vars`. It never commits or pushes: it writes `.crewlatch.json` and prints the steps that put it on `hack/main`, where everyone else gets it. Do those before anyone joins.
