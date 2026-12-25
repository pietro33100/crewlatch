# ADR 0015: The Node relay

- Status: Accepted with the Phase 7 plan on 2026-12-25.
- Date: 2026-12-25. Tested on Node 24.18.0 (SQLite 3.53.1), `ws` 8.23.4, macOS.

## Context
Goal 6 of the spec is a relay that a team can also host itself, from the same core. §15 Q5 put Cloudflare first, so this is Phase 7. The room engine (ADR 0010) was written for both, but a Durable Object gets things from its runtime that a Node process has to do for itself: one event at a time, an alarm that outlives a restart, one object per room in the whole world, and a fresh start after a failed write.

## Decision

**The engine and the HTTP rules are the same code.** `packages/relay-node` imports `relay-cloudflare/src/engine/` as it is. The routes, body limits, create secret and error texts moved out of the Worker into `engine/http.ts`, and both relays call it. What is written for Node is about 900 lines: the store, a room, the folder of rooms, the server and its settings.

**One suite, two relays.** Phase 2's acceptance, limits, time and HTTP tests moved to `relay-cloudflare/test/harness/suite/` and take a `RelayTarget`. On Node the target is a real server with real files and Node's own WebSocket client. The engine's own tests, with the differential test against core's walks, run on the production store.

**One process per data folder.** Two processes on one room would each keep a state of their own, and two agents could hold one lease. SQLite holds an exclusive lock on `relay.lock` for as long as the process lives. The system lets go of it however the process ends, so there is no stale lock to clean up. It isn't a lock on the room files, so `sqlite3 … .backup` works on a running relay.

**A room's id is its file's name**, so only ids of the exact form that the relay makes are opened (`r_` and 16 lowercase characters). On macOS and Windows `R_ABC` and `r_abc` are one file, and would otherwise be two engines on it.
- A file with no tables is a room whose creation was cut short. It is removed, because nobody ever got a token for it, and the log says so. An empty file with a log (`-wal`) beside it is something else: a restore that was cut short, say. SQLite would delete that log on opening the file, so the relay looks first. That file, and any other that has no room in it, stays as it is and is reported.

**A confirmed command is on the disk.** WAL with `synchronous=FULL`: each commit waits for the disk before the reply goes out. On macOS that needs `fullfsync` as well, since a plain fsync there stops at the drive's cache; it costs 3 ms a commit.

**A failed write ends the room, not the relay.** After an I/O error nobody knows what is on the disk. The engine sends nothing more, the room's sockets are cut, and it opens again from its file, as the Durable Object does through `abort()`: after a second, and then once a minute if that didn't help. A damaged file is tried again every minute too, and the other rooms go on.
- **A full disk is milder:** SQLite rolls back, the command gets `internal`, and the room goes on. An agent that leaves just then is the hard case, because its going offline can't be stored, and nobody repeats it. So the engine, on either relay, reconciles again at the next event, and sets an alarm for a minute later. The phase review found this: before, such an agent kept its task for good.

**Stopping is the same as crashing.** Sockets are closed with 1001, and the engine isn't told. The next start opens every room once: agents that were online go offline and get their grace period from then on, and what fell due meanwhile is done. There is one path, and the `kill -9` test covers it.

**Rooms are opened when somebody asks, and closed when idle** (no sockets, nothing due, nothing under way) and not used for a minute. Opening a 12 MB room takes about 6 ms of the only thread, and the room's id is in the repository, so without that minute anybody could make the relay do it over and over. The timer looks at the clock at least once a minute, because `setTimeout` fires at once for anything beyond 24.8 days and stands still while a laptop sleeps.

**Clients that go bad:**
- Pings every 20 s; gone after two without an answer. A client that is still working through what it was sent counts as alive.
- One that has stopped reading is dropped when 64 MiB wait for it. It resumes from the last event it read. The most that a healthy client is sent at once is its welcome: about 21 MiB, for 1,000 missed events about the largest possible tasks. On Windows all of that counts as waiting, because no write leaves there before the relay is done with the command.
- `ws` cuts off frames over 1 MiB + 64 KiB with 1009. Up to there the engine decides, as on Cloudflare (A15).

**No HTTPS, and nothing but this machine by default.** It listens on 127.0.0.1 unless told otherwise. The guide puts Caddy or another proxy in front, which gets certificates better than we would. The CLI already refuses `ws://` to other machines.
- On loopback (by the address that the system reports, so `127.1` counts) a request with an `Origin`, or for a foreign `Host`, gets 403 (spec §12), so that a web page can't use the relay, also not through DNS rebinding. Node's WebSocket client sends no `Origin` (tested on 24.18). The names that a proxy passes on go into `CREWLATCH_RELAY_NAMES`.

**`crewlatch relay dev` is this relay, in-process.** It needs neither wrangler nor a checkout. Its rooms and a generated create secret are in `~/.crewlatch/relay`, or in `--data`. `room create` reads that secret for a relay on this machine, and for no other.
- The relay is a bundle of its own, `dist/relay.js` (1 MB), which only this command loads. The Docker image runs the same file. `ws` is CommonJS, so the bundle defines `require`, and it never looks for `ws`'s optional native helpers outside itself.

**Docker.** Two stages on `node:26-slim`; the second has only `relay.js`, and runs it as `node` (uid 1000) with its data in `/data`. `Dockerfile.dockerignore` is an allow-list, so `.git`, `.env` and `.dev.vars` never get into a build. The `docker` job in CI builds it, runs the end-to-end check, and replaces the container in the middle. There is no Docker on the machine this was written on.

**New dependency: `ws` 8.23.4**, exactly (MIT, no dependencies of its own). Node has a WebSocket client and no server. Releases 8.23.2 and 8.23.4, both from this month, fix remote denial of service, so it should be kept up to date. Compression stays off.

## Where the two relays differ

| | Node | Cloudflare |
|---|---|---|
| The reply to a client's close | The client's own code and reason (`ws` does this) | Reason "closed" |
| A frame over 1 MiB + 64 KiB | The socket closes with 1009 | `err too_large`, up to the platform's 32 MiB |
| `join` for a room that doesn't exist, with a body that isn't valid either | 404 | 400 |
| Dead connections | As on Cloudflare, and the relay pings too, so it knows within a minute | The client pings, and a sweep looks every 2 minutes |
| When it is updated or restarted | Close code 1001 | The platform's own |

## Measured
On a MacBook Air (M3), Node 24.18, client and relay on the same machine, 50 agents in the room, 200 rounds each. The network comes on top.

| | Node, p50 | Node, p99 | `wrangler dev`, p50 | `wrangler dev`, p99 | Limit (p50) |
|---|---|---|---|---|---|
| A command until its reply | 6.4 ms | 9.2 ms | 5.5 ms | 14.0 ms | 150 ms |
| A command until each agent has the event | 5.8 ms | 10.6 ms | 4.8 ms | 11.3 ms | 200 ms |

- About 3 ms of the Node figures are the wait for the disk; without `fullfsync` a reply took 4.4 ms. `wrangler dev` promises nothing about the disk.
- **One very large room beside a small one** (`bench/big-room.ts`): with 500 tasks whose every field is full (a 15 MB file) under the highest rate that one connection may send, the small room's replies took 6.8 ms (p50), 12.7 ms (p99), and once 62 ms, while the large one wrote its snapshot.

## Consequences
- **All rooms share one thread.** Each command waits for the disk, so a slow disk slows every room. If that ever matters, a second relay with a folder of its own is the way out.
- `node:sqlite` is a release candidate on Node 24 and 26. The store is about 100 lines, so `better-sqlite3` could take its place (ADR 0004). Node 26.11 renames `DatabaseSync` to `Database` and keeps the old name; Node 24 has only the old one, so we use that.
- Old `relay dev` rooms, in wrangler's state folder, aren't moved over. `pnpm --filter @crewlatch/relay-cloudflare dev` still opens them.
- There is no command to list or delete rooms yet, and no metrics.
