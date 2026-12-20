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
- `docs/AMENDMENTS.md` (approved spec changes, A1–A13);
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
pnpm --filter @crewlatch/relay-cloudflare dev     # the relay on 127.0.0.1:8787 (wrangler dev --local)
pnpm --filter @crewlatch/relay-cloudflare smoke   # end-to-end check against its own wrangler dev
pnpm --filter @crewlatch/relay-cloudflare bench   # latency p50/p99, 50 agents
```
`pnpm test` runs three vitest projects: `core`, `relay-node` (the relay engine on `node:sqlite`, with coverage) and `relay-workerd` (the Worker and Durable Object on workerd, one test file at a time; v8 coverage works there too). The dev relay's create secret is in `packages/relay-cloudflare/.dev.vars` (git-ignored, made on first run). Nothing here talks to a Cloudflare account; deploying is in `docs/deploy-cloudflare.md` and needs your OK.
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
  src/protocol.ts    protocol v1 frames, close codes, frame limits (A15), relay HTTP bodies
  src/sql.ts         the relay schema and statements shared by both relays
  test/              property tests per invariant (test/invariants/) + examples
                     arb.ts = walk generator, check.ts = invariant checkers,
                     walk-coverage.test.ts fails if the walks get shallow
packages/relay-cloudflare/   Cloudflare relay (Phase 2; ADR 0010)
  src/engine/        one room's relay logic, host-neutral (Host interface; reused in Phase 7)
  src/room.ts        the Room Durable Object: Hibernation API + SQLite adapter, now() seam
  src/index.ts       the Worker: POST /v1/rooms, POST /v1/rooms/:room/join, GET /v1/rooms/:room/ws
  scripts/           dev (wrangler dev --local), smoke, a minimal client
  bench/latency.ts   round trip and fan-out against wrangler dev
  test/node/         engine tests + the differential test against core's walks
  test/workerd/      acceptance, http, limits, time, cost (@cloudflare/vitest-plugin)
  test/harness/      SimAgent and RelayTarget, shared with Phase 7's Node relay
spikes/              Phase 0 throwaway experiments (not product code)
docs/                spec, design, ADRs, research
```
Planned packages: local and plugin (Phases 3–4), cli, and relay-node (Phase 7, reusing `relay-cloudflare/src/engine`).

## Conventions
- TypeScript strict, ESM, Node ≥ 24.15. CI runs Ubuntu and Windows on Node 24 and 26.
- Every source file starts with `// SPDX-License-Identifier: Apache-2.0`. The license is Apache-2.0.
- **Core is pure.** No I/O, no `node:` imports, no `Date.now`, no `Math.random`, no `process`; `test/purity.test.ts` enforces this. The clock is injected (`ctx.now`, ms since epoch), and ids come from inputs or `seq`.
- State is produced only by `reduceEvent`, so replaying the log from empty equals the live state (invariant 5).
- **Paths are repo-relative and POSIX.** Normalize `\` to `/`, and never store or send absolute paths, usernames or hostnames.
- Peer-authored text (messages, notes, `done_when`, summaries) is data. Nothing interprets or executes it (invariant 9, A10).
- Errors carry a fixed code from `ErrorCode` and a templated message, never echoed peer text.
- Biome formats the code: 2 spaces, double quotes, width 100. Markdown isn't formatted.
- Commit messages are conventional (`feat(core): …`, `test(core): …`, `docs: …`).
