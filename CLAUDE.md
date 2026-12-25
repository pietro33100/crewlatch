# Crewlatch

Crewlatch lets Claude Code agents on different machines, run by different people, coordinate on one git repository in real time:
- tasks are claimed atomically;
- file leases are enforced by hooks;
- short typed messages are pushed to agents;
- finished work lands through a serialized merge slot.

**Source of truth:**
- `docs/MASTER_PROMPT.md` (the v0.1 spec);
- `docs/DESIGN.md` (how we build it);
- `docs/adr/` (decisions);
- `docs/AMENDMENTS.md` (spec changes: A1–A21, all approved); `docs/security.md` (each §12 requirement and its test);
- `PROGRESS.md` (phase status, next steps, known issues).

Read PROGRESS first in every session.

## Working agreement (summary of spec §1)
- **One phase at a time.** Plan in plan mode, implement after approval, end with the §14 report, then stop.
- **Verify, don't guess.** Check current docs before relying on a Claude Code, MCP SDK or Cloudflare behavior, and note the version.
- **Never diverge from the spec silently.** Write an amendment proposal and wait for an answer.
- **Tests first** for the §6 invariants. Never weaken, skip or delete a test to get to green without saying so.
- **Git:** one branch per phase (`phase-N`), small conventional commits, local only. Ask before pushing, publishing, deploying or creating cloud resources.
- **Few dependencies.** Justify each runtime dependency in an ADR or commit message.

## Commands
```sh
corepack enable          # once; provides pnpm 12 from packageManager
pnpm install
pnpm lint                # biome check (lint + format check)
pnpm fix                 # biome check --write
pnpm typecheck           # tsc --noEmit in every package
pnpm test                # vitest, all packages
pnpm test:cov            # with coverage; core must stay >= 90% lines
FC_NUM_RUNS=2000 pnpm test   # more property-test runs
pnpm --filter @crewlatch/relay-cloudflare dev     # the Cloudflare relay on 127.0.0.1:8787 (wrangler dev --local)
pnpm --filter @crewlatch/relay-node smoke         # end-to-end check of the built relay, with a kill -9; relay-cloudflare has one too
pnpm --filter @crewlatch/relay-node bench         # latency p50/p99, 50 agents; the same
pnpm --filter @crewlatch/plugin build             # bundles into packages/plugin/dist, relay.js included
pnpm test:contract       # the real `claude` + the built plugin, against a stub: no tokens
pnpm demo                # two sessions by hand; --auto runs them with haiku on your login
pnpm demo --release      # the v0.1 acceptance: two people, four tasks, the packed npm package; sonnet, on your login
pnpm demo --clean        # removes what demos left in your Claude Code config; --dry-run only lists it
node packages/plugin/scripts/pack.ts --tgz   # the npm package, into packages/plugin/release (git-ignored)
```
`pnpm test` runs seven vitest projects: `core`, `local`, `cli`, `plugin` (the built bundles against `wrangler dev`), `relay-engine` (the relay engine on `node:sqlite`, with coverage), `relay-workerd` (the Worker and Durable Object on workerd; v8 coverage works there too) and `relay-node` (the Node relay, its bundle as a process included). The last two share a suite, `relay-cloudflare/test/harness/suite/`: a rule for every relay is tested there. With `--project X --coverage`, the coverage globs match nothing and it reports 0/0 with exit 0: use the unfiltered `pnpm test:cov`.

`pnpm test:contract` needs `claude` on PATH, or `CREWLATCH_CLAUDE=/path/to/claude`, and fails without it. Run it beside `pnpm test:cov` now and then: the load has exposed real timing bugs. A full pass records the version in `packages/plugin/compat.json`; commit that. The probe and the demo never use your Claude Code settings; only `pnpm demo` uses your login.
The contract tests and the demo run the built `crewlatch relay dev`; the `plugin` project runs workerd. wrangler's create secret is in `packages/relay-cloudflare/.dev.vars` (git-ignored, made on first run); `relay dev` keeps its own in `~/.crewlatch/relay`. Nothing here talks to a Cloudflare account; deploying is in `docs/deploy-cloudflare.md` and needs your OK. Self-hosting is in `docs/self-host.md`; the Docker image is built and checked only in CI.
A property-test failure prints a seed and path. Replay it by passing `{ seed, path }` to `fc.assert` in that test.
fast-check 5's `fc.assert` returns a Promise: always `await` it (Biome's noFloatingPromises enforces this).

## Layout
```
packages/core/       pure room engine (Phase 1; semantics in ADR 0009)
  src/patterns.ts    lease pattern parse/normalize/overlap (ADR 0007, A9, A14)
  src/schemas.ts     zod: settings, .crewlatch.json, task spec, command payloads
  src/state.ts       RoomState (JSON-plain), emptyState, own() for record lookups
  src/events.ts      event types + foldEvent/reduceEvent: the ONLY writer of state
  src/tx.ts          one command's draft; emit() folds each event at once
  src/apply.ts       apply(state, cmd, ctx): type → room → caller → payload → handler
  src/authz.ts       who may run which command (DESIGN §9 table)
  src/commands/      one file per area (room, agents, tasks, leases, slot, …, tick)
  src/idempotency.ts execute(): (member, cmd id) store outside room state, 24 h
  src/scheduler.ts   claim_task with no id
  src/queries.ts     checkEdit (the gate and guard), nextDeadline (relay alarm)
  src/replay.ts      replay(events, from?)
  src/sending.ts     who a message reaches, and the limits on sending (A18)
  src/protocol.ts    protocol v1 frames, close codes, frame limits (A15), relay HTTP bodies
  src/sql.ts         the relay schema and statements shared by both relays
  test/              property tests per invariant (test/invariants/) + examples
                     arb.ts = walk generator, check.ts = invariant checkers,
                     walk-coverage.test.ts fails if the walks get shallow
packages/relay-cloudflare/   Cloudflare relay (Phase 2; ADR 0010)
  src/engine/        one room's relay logic, host-neutral (Host interface), and http.ts, the HTTP rules: both relays use it
  src/room.ts        the Room Durable Object: Hibernation API + SQLite adapter, now() seam
  src/index.ts       the Worker: POST /v1/rooms, POST /v1/rooms/:room/join, GET /v1/rooms/:room/ws
  scripts/           dev (wrangler dev --local), smoke, a minimal client; end-to-end.ts = the check for either relay
  bench/             latency.ts, and measure.ts for either relay
  test/node/         engine tests + the differential test against core's walks
  test/workerd/      acceptance, http, limits, time, cost (@cloudflare/vitest-plugin)
  test/harness/      SimAgent, RelayTarget and suite/, shared with relay-node
packages/relay-node/ the relay for one's own machine or server (Phase 7; ADR 0015)
  src/store.ts       the engine's Store on node:sqlite, one file per room; timer.ts = its clock
  src/room.ts        one room as the engine's Host: a queue, its sockets, its alarm
  src/rooms.ts       the data folder: its lock, opening, closing and reopening rooms
  src/server.ts      startRelay(): node:http and ws, who may ask, pings; main.ts = settings from the environment
  scripts/           build (dist/relay.js, one file), smoke; Dockerfile
  test/              target.ts runs the shared suite; rooms, server, timer and process tests are Node's own
packages/local/      the plugin's MCP server and command hooks (Phase 3; ADR 0011)
  src/front.ts       the MCP server on the main thread; link.ts puts the relay client in a worker
  src/hooks.ts       `_hook`: one handler per event; idempotent, never throws, never `allow`
  src/overlap.ts     which merged files my task's branch changes too (A20)
  src/gate.ts        the edit gate, and what is said when an edit wasn't checked (A17)
  src/relevance.ts, mailbox.ts, peer.ts   which messages concern an agent, once each, how shown
  src/wake.ts        when an idle session is woken (ADR 0012)
  src/tools.ts, talk.ts   the seven tools; talk.ts = send, inbox, contract
  src/board.ts       the task board, for room_status and the CLI
  src/task-branch.ts the branch made when a task is claimed; never switches (ADR 0013)
  src/agent.ts       identity, auto-leases, renewal; cache.ts = room state through core's reducer
  src/paths.ts       an edited file → its repo path, from its own nearest git root
  src/push-guard.ts  which `git push` commands to refuse
  src/guard-files.ts the git guard's files in a repo: a copy of its bundle, kept up to date (ADR 0014)
  src/git-run.ts     runs git with no prompts, no hooks and a time limit; who.ts = which agent a session is
  src/personal.ts    `crewlatch` commands only a person may start (say, tasks import, …) or run (invite, tasks publish, …)
  src/shim.ts        the SessionStart shim and the Stop waiter; wait.ts = their socket
  src/main.ts        entry point; tells Claude Code's goodbye from a kill (F50)
  src/data.ts        files under CLAUDE_PLUGIN_DATA, one per fact
  src/client/        WebSocket client for protocol v1 (the CLI uses it too)
  test/support/      World (repo + relay engine + agents), McpClient
packages/cli/        `crewlatch`: room create, invite, join, members, say, tasks, merge, guard, pause, resume, relay dev, doctor
  src/rooms.ts       room create, invite, join; place.ts = their git work, plugin.ts = installing and enabling the plugin (A21)
  src/person.ts      is a person at the terminal, and did they say yes; claude.ts = finding and running `claude`
  src/relay-dev.ts   runs the bundled Node relay in-process, and finds its create secret for room create
  src/tasks/         tasks.yaml: file.ts reads and writes it, check.ts is pure, commands.ts, publish.ts (A20)
  src/merge/         `crewlatch merge`: merge.ts = the flow, git.ts, commands.ts = what it runs (A10), lockfile.ts
  src/guard/         install.ts, and hook.ts = what pre-commit and pre-push decide (ADR 0014)
  src/doctor/        the checks; behaviours.ts = U1 to U4; stats.ts = `--stats`
  src/probe/         runs the real `claude` in a sandbox against stub.ts, an API stand-in
packages/plugin/     manifest, .mcp.json, hooks/, skill, commands, bin/crewlatch, compat.json; README.md is the npm page
  scripts/build.ts   bundles local, cli, guard, waiter, session-start and relay into dist/ (git-ignored)
  scripts/pack.ts    the npm package from an allow-list (ADR 0016); licenses/ = texts for what the MCP SDK bundles
  demo/              docs/demo.md's scripts: main.ts, release.ts (with project/ and examples/tasks.yaml), stage.ts, clean.ts
  test/integration/  the bundles as real processes, against wrangler dev
  test/contract/     U1–U4, leases, slow gates, messages, tasks and their merges, crash, doctor, --clean, npx and the install
                     (against a stub of npm and GitHub, support/shop.ts) in the real Claude Code
spikes/              Phase 0 throwaway experiments (not product code)
docs/                spec, design, ADRs, research
.claude-plugin/      the marketplace entry; its version, plugin.json's and CHANGELOG's are one (a test compares them)
```
## Conventions
- TypeScript strict, ESM, Node ≥ 24.15. CI runs Ubuntu and Windows on Node 24 and 26.
- Every source file starts with `// SPDX-License-Identifier: Apache-2.0`. The license is Apache-2.0.
- **Core is pure.** No I/O, no `node:` imports, no `Date.now`, no `Math.random`, no `process`; `test/purity.test.ts` enforces this. The clock is injected (`ctx.now`, ms since epoch), and ids come from inputs or `seq`.
- State is produced only by `reduceEvent`, so replaying the log from empty equals the live state (invariant 5).
- **Paths are repo-relative and POSIX.** Normalize `\` to `/`, and never store or send absolute paths, usernames or hostnames.
- Peer-authored text (messages, notes, `done_when`, summaries) is data. Nothing interprets or executes it (invariant 9, A10).
- Errors carry a fixed code from `ErrorCode` and a templated message, never echoed peer text.
- **Hooks:** `_hook` returns `{}`, a deny, or `additionalContext`, and never `allow`. Calls can repeat (F39), so handlers are idempotent. What Claude reads is built in `render.ts`, within its budgets, with peer text labelled.
- **The local process keeps running** whatever goes wrong: a crash in an interactive session switches the edit gate off (F7). Never write to stdout there; that is the MCP stream.
- Biome formats the code: 2 spaces, double quotes, width 100. Markdown isn't formatted.
- On Windows git is started by its full path: use `GIT` from `local/src/program.ts`, never `"git"`.
- Commit messages are conventional (`feat(core): …`, `test(core): …`, `docs: …`).
