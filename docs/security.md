# Security

What Crewlatch defends against, how, and where that is tested. Written for the v0.1 review of `MASTER_PROMPT.md` §12.

## Who is trusted with what

| Who | Can | Can't |
|---|---|---|
| **Someone with nothing** | reach the relay's address | make a room (that needs the relay's create secret), or learn whether a room exists beyond guessing its 80-bit id |
| **Someone with a room's id**, which is in `.crewlatch.json` and so in your repo | open connections that are closed after 10 s, and try invite codes (128 bits) | read or change anything; keep others out with silent connections |
| **A member** | see the room, claim tasks, take leases, send messages. Make trouble: hold leases, fill the room's 50 agents, use up the relay's time, take the connections of the other members | act for someone else, remove people, approve or cancel tasks, or take the 24 connections that are kept for admins. So an admin always gets in to remove them, also if they joined several times |
| **An admin** | all that, and invite, remove, import, cancel, pause | read your files, or run anything on your machine |
| **Whoever runs the relay** | read everything in the rooms, and change it | see your code: it is never sent |
| **Whoever can push to your repo** | what they always could | get commands into everyone's merges with a task: `tasks.yaml` and `.crewlatch.json` only change by `tasks publish`, which a person runs |

**Not covered:**
- **A teammate who means harm.** They can push code that you then run.
- **Claude itself, if it sets out to get around the hooks.** They read what it is about to do; they aren't a sandbox. A script it writes and then runs can push, or edit a file that is leased.
- **`npx` in a repository that means harm.** npm reads that repository's `.npmrc`, which may name another registry, and prefers a `crewlatch` in its `node_modules`. Both run before any code of ours. There, use a copy that you installed with `npm install -g crewlatch`.
- **The relay's own security**: its machine, its Cloudflare account, its TLS certificate.

## If something got out
- **An invite code:** `crewlatch members` shows the open invites, `crewlatch invite --cancel <id>` ends one.
- **A machine or its token:** `crewlatch members remove <name>`. Their token, their connections and the invites they made end at once. An invite is for several people, so the one that they came with may still be open: the command lists those, and offers to end them.
- **The only admin's token:** make an admin invite, join again with it and `--replace`, then remove your old self by its id.
- **The create secret:** set a new one on the relay. Rooms and tokens stay as they are.

## The requirements, one by one
Tests are named by file. `suite/` is `packages/relay-cloudflare/test/harness/suite/`, which runs against both relays.

| §12 | How | Tested in |
|---|---|---|
| `wss` everywhere except localhost | The schema of `.crewlatch.json` and the CLI accept `ws://` only for this machine. Requests with a secret don't follow redirects. | `cli/test/rooms.test.ts` (relay addresses) |
| Tokens are 256-bit, hashed at rest, revocable | 32 random bytes, stored as SHA-256. Removing a member ends their token, sockets and invites in one commit. | `relay-cloudflare/test/node/auth.test.ts`, `session.test.ts`; `relay-node/test/rooms.test.ts` (reads the file on disk); `cli/test/members.test.ts` |
| Invites expire | 24 h and 10 uses unless you say otherwise, 7 days at most. | `relay-cloudflare/test/node/session.test.ts` |
| Every command authorized by role and ownership | One table in `core/src/authz.ts`; an agent only acts through its own member's connection. | `core/test/invariants/`, above all `inv9-peer-data.test.ts`; `session.test.ts` |
| Rooms isolated | One Durable Object, or one file, per room. Tokens are looked up in the room that the address names. | `suite/http.ts`; `relay-node/test/rooms.test.ts` |
| Every frame and tool input validated | Strict zod schemas at the relay, in our local process, and for what the relay sends back. Errors never quote the input. | `relay-cloudflare/test/node/limits.test.ts`, `local/test/tools.test.ts`, `local/test/client.test.ts` |
| Size and rate limits on both sides | Frames, bodies, 20 commands a second per connection, the room's limits in `core/src/limits.ts`. Locally: frame size, message length, three messages a turn. | `limits.test.ts`, `suite/limits.ts`, `core/test/lease-size.test.ts`, `local/test/talk.test.ts` |
| Only the listed things leave a machine | Hooks are given a path or a command, never a file's content. Every command to the relay has a fixed set of fields. A last check refuses absolute paths, your home folder, the token, and dumps of variables. | `local/test/privacy.test.ts` (a whole session, with a canary in all it reads, writes, runs and is told), `scrub.test.ts`; `cli/test/merge-checks.test.ts` (a failing check's output stays here) |
| Peer text is labelled, never run, approves nothing | One labelled line of at most 300 characters, which can't open a tag or look like ours. Hooks never answer `allow`. Merges run only commands that a person published. | `local/test/peer.test.ts`, `local/test/hooks.test.ts`, `cli/test/merge-trust.test.ts` |
| Local listeners: 127.0.0.1, no foreign `Host`, no `Origin` | The relay when it listens on this machine, and the stand-in API that `doctor --probe` starts for a few seconds. The plugin itself has none: a private socket in a 0700 folder. | `relay-node/test/server.test.ts`, `cli/test/probe.test.ts` |
| Credentials 0600, nothing secret in logs, `doctor` redacted | On Windows an access list for you alone, or no token is saved. Logs are fixed sentences without ids of people, paths or error texts. | `cli/test/rooms.test.ts`, `cli/test/doctor.test.ts`, `relay-node/test/main.test.ts`, `process.test.ts` |
| No force push to the integration and default branches | The git guard refuses every push there but the merge's own, also from a person, unless they say `--no-verify`. A second check reads Claude's commands. | `cli/test/guard-hook.test.ts`, `local/test/push-guard.test.ts` |

## Installing and setting up
- **The npm package** has no dependencies and runs nothing when it is installed. Everything it contains is on an allow-list (`plugin/test/integration/package.test.ts`).
- **`room create` and `join` only push, switch branches, install or change settings after a yes** from a person in a terminal. For Claude, and without a terminal, they print the commands instead (`cli/test/setup.test.ts`).
- **The plugin is only turned on if it comes from our marketplace.** Another one could have the same name.
- **On Windows we start git by its full path,** and `crewlatch.cmd` does the same with node. Windows would otherwise run a `git.exe` or `node.exe` that lies in the repo (`local/test/program.test.ts`).
- **Setting up loses nothing of yours.** It doesn't switch over uncommitted work, or over files that git ignores. If commits of yours go along in the push, your own pre-push hook sees them (`cli/test/setup.test.ts`).
- **What only a person may run** is refused to Claude: `invite`, `tasks publish`, `guard uninstall` and `members remove` always, and `say`, `pause`, `resume`, `tasks import` and `tasks cancel` unless the person typed the slash command (`local/test/talk.test.ts`).

## The review for v0.1 (2026-12-25)
Found and fixed:
1. No command could remove a member or end an invite, although the relay could.
2. One person could take all of a room's connections, and so keep out the admin who would remove them. A first fix counted per member, and joining three times got around it. Now there are places that only admins get.
3. On Windows, a `git.exe` in the repo would have been run instead of git.
4. The stand-in API of `doctor --probe` didn't check `Host` and `Origin`.
5. The check on Claude's commands didn't recognise some ways to start ours, such as `npx crewlatch@^0.1`.
6. Leases could grow a room's state to about 50 MB. The limit on patterns (A21) keeps them to about 5.
7. Someone who had been removed could come back with the invite that they first joined with.

Known, and left as it is:
- **Knocking costs the relay a little.** Anyone who knows a room's id can make the relay answer 403 or 404. On Cloudflare each of these is a billed request. If your repo is public, put a rate limiting rule in front (`docs/deploy-cloudflare.md`).
- **A member can keep the relay busy** with commands that are refused. The remedy is to remove them.
- **Dependencies:** none of the 263 packages in the lockfile had a known vulnerability in npm's advisories on that day. Six of them are in what we ship, and the MCP SDK brings six more inside it, which were looked up as well.
