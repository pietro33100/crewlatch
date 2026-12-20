# Progress

## Current phase
**Phase 2: the Cloudflare Durable Object relay. Built and tested locally, on branch `phase-2` (local only, not pushed).** Phase 1 is complete and its CI is green; `main` is at `phase-1`. Nothing has been deployed and no Cloudflare resources exist.

## Phase 2 (2026-12-20)
Per §15 Q5 this is the spec's Phase 7 relay, built first. It meets the spec's Phase 2 acceptance criteria on workerd, locally, with no Cloudflare account. ADR 0010 records the design.

**Built:**
- **`packages/core` additions** (pure; tests first):
  - `protocol.ts`: zod schemas for the v1 frames (`hello`, `welcome`, `cmd`, `ack`, `err`, `evt`, `part`), the exact ping/pong texts, close codes, frame limits (A15), `chunkFrame`, `settingsHash`, the relay's HTTP bodies and its invite commands;
  - `sql.ts`: the relay schema shared with Phase 7 (`events`, `snapshot`, `idem`, `tokens`, `invites`, `meta`), text-keyed tables `WITHOUT ROWID`.
- **`packages/relay-cloudflare`** (about 1,600 lines in `src/`; the only runtime dependency is `@crewlatch/core`):
  - `src/engine/`: one room's relay logic, host-neutral, for reuse by the Phase 7 Node relay: storage and boot, sessions, auth and invites, limits, the outbox, alarms, reconcile.
  - `src/room.ts`: the `Room` Durable Object (Hibernation API, SQLite, `ctx.storage.sync()` before any frame that reports a commit).
  - `src/index.ts`: the Worker: `POST /v1/rooms` (needs `ROOM_CREATE_SECRET`, fails closed), `POST /v1/rooms/:room/join`, `GET /v1/rooms/:room/ws`.
  - `scripts/dev.ts` (`pnpm --filter @crewlatch/relay-cloudflare dev`), `scripts/smoke.ts` (`… smoke`), `bench/latency.ts` (`… bench`).
- **Dev dependencies:** wrangler 4.176.0, @cloudflare/vitest-plugin 1.13.0 (workerd 1.20261216.1), fast-check 5.0.1. Justified in ADR 0010.
- **Docs:** ADR 0010; A15; ADR 0005, DESIGN §9 and §11 updated; `docs/research/R6-relay.md` (verified facts, with versions); `docs/cost-cloudflare.md`; `docs/deploy-cloudflare.md` (a guide, not run).

**How the relay gets the time:** `Room.now()` returns `Date.now()`, read once per inbound event before any `await`, so production's frozen clock and local workerd's running one behave alike. Core clamps it to the room's last event time, which is persisted, so a host with a clock behind can't revive an expired lease; step-backs are counted. Tests inject a manual clock: on Node through `Host.now`, on workerd through `TestRoom`, which shares the test's isolate, and fire alarms with `runDurableObjectAlarm`. The production `Room` is also tested on the real clock.

**Tests:** 327 in 35 files (core 237 in 22, relay on Node 67 in 8, relay on workerd 23 in 5); about 2,400 lines of relay tests.
- **Acceptance, on workerd:**
  - 50 agents claim one task at once: one ack, 49 `conflict`, everyone sees one `task_claimed`;
  - overlapping exclusive leases race: one winner;
  - resume from `last_seq` with no loss or duplicate, in events mode and in snapshot mode (below the log floor);
  - abandonment at the grace period and not 1 ms before;
  - a restart mid-stream: acked work and idem rows survive, retries get the stored outcomes, snapshot plus tail equals live state;
  - an agent whose socket a restart dropped goes offline at the next event; hibernation keeps sockets and identities.
- **A15 limits**, on Node and workerd: 16,384 bytes before hello reach the parser and 16,385 close 1009; after hello 1,048,576 are accepted and 1,048,577 are refused with the socket kept; a failed hello keeps the 16 KiB cap; a 1.5 MB snapshot arrives as parts and equals live state.
- **Differential test:** core's random walks run through both `execute()` and the engine's command path, with restarts, snapshots, pruning and clock step-backs; outcomes and states must match after every step. At `FC_NUM_RUNS=2000`: 4,974 restarts, 732 replays, 762 conflicts and 309 step-backs, with snapshots and pruning in every run. This carries core's §6 invariant proofs over to the relay.
- **Cost test:** rows written and `setAlarm` calls per operation, which fail if they grow.
- Coverage: core 99.9% lines, the engine 96.35% lines (both have a 90% threshold). Clean at `FC_NUM_RUNS=2000` (28 s for the whole suite).
- **Teeth check:** ten planted bugs, each caught by the named test and reverted: idem rows not persisted, no reconcile at boot, the clock read twice per event, state booted without `state.clock`, no pre-hello cap, frames sent before `durable()`, no re-arm after a tick, no `evt` to the sender, an agent id reused across members, fan-out in the wrong order.
- **Smoke test against `wrangler dev`:** create (refused without the secret), join by invite, two agents race for one task (one ack, one conflict), wrangler killed and started again on the same state, both resume from `last_seq` with nothing lost and their agent ids kept, and the winner's retried claim returns the stored outcome. All passed.

**Measured** (macOS, Node 24.18, `wrangler dev --local`, 50 agents + 1 CLI, 200 rounds):

| | p50 | p99 | §3 budget (p50) |
|---|---|---|---|
| command → ack | 8.9 ms | 14.7 ms | < 150 ms |
| command → each agent's `evt` | 7.4 ms | 13.8 ms | < 200 ms |
| command → the last agent's `evt` | 9.5 ms | 15.3 ms | |

These are local: production adds the network round trip. Rows written: 2 per state-changing command, 0 per retry, 1 per refusal, 0 rows (plus one `setAlarm`) per idle liveness sweep. A 48-hour, four-agent hackathon at one command per agent per 30 s fits the Workers Free plan; heavy use (one per 10 s) needs Paid, which is $5 with no overage (`docs/cost-cloudflare.md`).

**Found and fixed along the way:**
- A TEXT primary key in a rowid table costs 2 rows written per insert (measured): the text-keyed tables are now `WITHOUT ROWID`, which brought a command from 3 rows to 2.
- Command ids collided in the bench because every client shared the admin's token; idempotency is per member, so ids must be unique per member (see Next).
- wrangler's banner runs an npm update check; the scripts set `WRANGLER_HIDE_BANNER=true` and `WRANGLER_SEND_METRICS=false`.
- A flaky core property test (the generated input could be a substring of a fixed message) now asserts the message is one of the fixed set, which is stronger.

## Phase 1 (2026-12-19)
**Built:**
- **Workspace:**
  - pnpm 12.30.1 via corepack;
  - TypeScript 7.1.2, strict, with `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`;
  - Biome 2.6.11 for lint and format;
  - vitest 5.1.2 with v8 coverage, and core's threshold at 90% lines;
  - Apache-2.0 `LICENSE`, SPDX headers and `CLAUDE.md`.
- **CI:** `.github/workflows/ci.yml` runs Ubuntu and `windows-latest` on Node 24 and 26, with actions pinned to SHAs. Its first run (2026-12-20) passed on all four jobs: lint, typecheck, and 214 tests at `FC_NUM_RUNS=500` with 99.89% line coverage.
- **`packages/core`:** a pure engine of about 2,700 lines in `src/`. The only runtime dependency is zod 4.6.7, justified in commit `702c0bb`. It includes:
  - lease patterns (ADR 0007, A9) and the zod schemas;
  - JSON-plain state, events and `foldEvent`/`reduceEvent` as the only writer, plus `replay`;
  - `apply`, with authorization per the DESIGN §9 table;
  - handlers for rooms, members, settings, agents, tasks, leases, the slot, messages, contracts and tick;
  - the scheduler, `checkEdit` (for the gate and the guard), and `nextDeadline` (for the relay alarm);
  - `execute()` idempotency with `idempotency_conflict`, plus per-key helpers for SQLite-backed stores;
  - a lease index for overlap queries, and a clock that never goes back past the last event.
- **Docs:**
  - ADR 0009 records every semantic choice core makes.
  - ADR 0005 and DESIGN §9 now include `idempotency_conflict`.
  - DESIGN §5's gate order is corrected.
  - Amendment A14 is approved and implemented (see Decisions).

**Tests:** 214 tests in 20 files; about 3,600 lines in `test/`.
- One property file per §6 invariant, each with random walks over a small universe in which collisions are common:
  - 3 members and 4 agents;
  - a DAG of 3–8 tasks;
  - overlapping and case-variant paths;
  - short TTLs;
  - every command type, including settings changes, re-imports, a second admin, task-linked leases and replies;
  - garbage commands, impostor and never-seen agents, a clock that steps back, and retries (same and changed payloads).
- Checkers run after every step. Replay is compared strictly, conflict refusals must trace to a live lease, and no result or event may share an object with another.
- `reference.test.ts` checks `overlaps`, `covers` and `within` against brute force over every path of a generated alphabet (as ADR 0007 promised), and the lease index against a naive scan.
- `hardening.test.ts` reproduces each problem the review found.
- `walk-coverage.test.ts` pins a seed and fails if the walks stop reaching any deep state (queue, grant, merge, bounce, abandonment, expiry) or any refusal code.
- Results: line coverage 99.9%, branch coverage 94%. Clean at `FC_NUM_RUNS=2000` (5 s).
- **Teeth check:** I planted one bug per invariant, ten in all, and each made its invariant's tests fail. After the review I planted four more (index without removal, index without ancestor prefixes, no clock clamp, current grace only); each was caught. All were reverted.

**Measured** (macOS, Node 24.18):
- With 1,500 leases and 400 tasks: `apply` with a keyed idempotency store takes 0.37 ms per command (`execute()` with its in-memory store, about 1.3 ms). `checkEdit` has a p99 of 0.002 ms, against the gate's 30 ms budget. Replay of 10,382 events takes 4 ms and equals the live state.
- At the lease cap (1,998 leases of 50 patterns): a scheduler claim over 500 ready tasks takes 2.5 ms, and one acquire 0.65 ms. Before the index, the reviewer measured 5.1 s for 60 tasks.

**Found and fixed along the way:**
- fast-check 5's `fc.assert` returns a Promise. Without `await`, a failing property showed up only as an unhandled rejection while the test stayed green.
  - Every call is now awaited.
  - Biome's `nursery/noFloatingPromises` is an error.
- The first walks were shallow: about 10 steps, with actors unrelated to the tasks they acted on, so they reached no merge or abandonment.
  - Walks are now longer and owner-aware.
  - The coverage test guards against this coming back.

**Review** (a fresh reviewer subagent; no blocker; its own 1,600-walk fuzzer found no invariant failure under a non-decreasing clock). Fixed, each with a regression test:
- A relay clock stepping back could revive an expired lease into a second overlapping exclusive lease (invariant 2). Core now acts at `max(now, last event time)`, and the reducer refuses an event from the past.
- The 50-agent cap was skipped when a known offline agent reconnected.
- State had no bound: unlimited contract placeholders and agent records. Contracts are capped at 200; agent records at 200, with idle offline agents forgotten.
- One agent could take all 2,000 leases, and the overlap scan was quadratic. Each agent now gets at most 500, and overlap goes through an index.
- Lowering `abandon_grace_min` after a disconnect shortened that agent's grace (invariant 8). The deadline at disconnect is now recorded and the later one governs.
- ADR 0007's promised reference model for patterns was missing (now `reference.test.ts`).
- `checkEdit` treated a path ending in `/**` as free; it is now `invalid`.
- Results and events shared objects (message refs, settings, the reorder queue, constant error outcomes).
- The reducer silently ignored an unknown event type; it now throws.
- Walk gaps (settings, re-import, admin revocation, linked leases, new agents) and a loose `toEqual` in the replay check.

Recorded rather than changed: the idempotency key has no agent in it (ADR 0005), so agents of one member must not reuse ids; they send uuid v4. `contract_subscribe` is agent-only (DESIGN §9 corrected), the scheduler's "unblocks" count and the full limits list are now in ADR 0009, and update and bounce notes go up to 1,000 as ADR 0009 says.

## Decisions
- **§15 answers:**
  - Q1: **Crewlatch**, renamed from AgentRoom (DESIGN §16).
  - Q2: Apache-2.0.
  - Q3: Node ≥ 24.15.
  - Q4: native Windows in v0.1, through a CI `windows-latest` job.
  - Q5: Cloudflare first. The DO relay is Phase 2 and the Node relay Phase 7.
  - Q6: warn on human commits.
  - Q7: `hack/main`.
- **Amendments:** A1–A13 are approved, with A10 committed-only and A13 at 30 min.
- **Plan review:** a retry with the same id and a different payload gets `idempotency_conflict` (ADR 0009).
- **A14 (2026-12-20):** `[ ]` and `( )` are literal in lease patterns, for route files such as `app/[id]`, `[...slug]` and `(group)`. `{ }` are refused, with an error that asks for one pattern per path. `*`, `?` and `!` stay refused. A refused pattern's error now names the parser's reason, from a fixed list.
- **GitHub (2026-12-20):** a private repo, `pietro33100/crewlatch`. Before the first push, the history was scanned (no secrets, tokens, session ids, logs or home paths), `.gitignore` gained secrets, `.dev.vars`, `.wrangler/` and logs, and every commit's author and committer were rewritten to the GitHub no-reply address. That rewrite changed every commit id, so ids quoted before 2026-12-20 no longer exist. This repo's `user.email` is now the no-reply address.

- **Phase 2 (2026-12-20):**
  - `crewlatch relay dev` spawns this workspace's pinned wrangler until Phase 7, then runs the Node relay in-process, so the published CLI never carries workerd.
  - Room creation needs the relay's create secret and fails closed without one.
  - A15: 16 KiB inbound frames until hello succeeds (larger closes 1009), 1 MiB after (larger is refused, the socket stays open), outbound frames over 1 MiB as parts.

## Next
1. **Push `phase-2` and run CI** (needs your OK). It is the first run of the workerd tests on Windows and Node 26.
2. Phase 3, the local agent process and the CLI, starting in plan mode. From Phase 2 it inherits:
   - `crewlatch relay dev` = `scripts/wrangler.ts`'s `startDev` (`wrangler dev --local --ip 127.0.0.1`, state in `.wrangler/state`, the secret in `.dev.vars`);
   - **command ids must be unique per member, not per connection**: a member's agents and its CLI share a token, and idempotency is keyed by (member, id). Use uuid v4;
   - the client sends the exact `{"v":1,"kind":"ping"}` every 30 s, reassembles `part` frames, and resumes with `last_seq`;
   - `scripts/client.ts` is a minimal reference client.
3. Phase branches stay stacked: `phase-3` starts from `phase-2`, and `main` is fast-forwarded once a phase's CI is green.

## Known issues and open items
- **CI notice:** on Windows, `pnpm/action-setup`'s installer prints Node's `DEP0190` deprecation warning (it spawns with `shell: true`). It comes from that third-party action, not from Crewlatch, and is harmless.
- **`gh` lives in `/opt/homebrew/bin`**, which isn't on the PATH of agent shells; call it by full path. Pushes use `gh auth git-credential` as a one-off helper, so the global git config stays unchanged.
- **`rebase_needed` covers lease overlap only.** Overlap with other agents' branches needs git, and comes in Phase 6.
- **The clock is clamped only backwards.** A relay clock that jumps forward expires leases, the slot and abandonment early in real time; that is safe for invariant 2 but surprising. Workers have no monotonic clock that survives a move to another host, so a forward jump can't be detected; it shows up later as a counted step-back.
- **Hello timeout granularity:** the liveness sweep runs every 2 minutes while sockets are open, so a socket that never says hello can live for about 2 min 10 s, not 10 s. At most 32 such sockets per room.
- **Untestable locally:** production's frozen clock (the read-once rule is what makes local tests representative) and whether the output gate covers `ws.send` (the relay awaits `storage.sync()` before any frame that reports a commit, so it doesn't rely on it).
- **The cost figures assume** production counts rows written as local workerd reports them (UNDOCUMENTED), and that auto-answered pings may be billed as incoming messages.
- **Workerd tests on Windows** have not run yet; CI will run them on the first approved push.
- **The lease index** is a per-process cache of 16 rooms. A relay hosting more rooms in one isolate rebuilds the index when it switches; correct, just slower.
- Carried over from Phase 0:
  - We rely on two undocumented behaviors: hooks calling the unlisted `_hook`, and `mcp_tool` on in-session `/resume`. Both need contract tests in Phase 3.
  - An interactive session doesn't restart a crashed local process (A11 mitigates this).
  - Live Claude Code checks on Windows are unverified.
  - The asyncRewake waiter is deaf after its `timeout`, so it re-arms at every Stop.
  - The asyncRewake and monitor wakes are untested in `-p` mode.
  - `additionalContext` on SessionStart(`clear`) is not separately verified.
  - The Stop waiter costs about 60 ms of CPU in unconfigured repos.
