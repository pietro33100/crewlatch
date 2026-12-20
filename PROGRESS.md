# Progress

## Current phase
**Phase 1: monorepo and core engine. Complete, and CI is green.** The code is in the private GitHub repo `pietro33100/crewlatch`, on branches `phase-0` and `phase-1`; `main` is fast-forwarded to `phase-1`. Phase 2, the Cloudflare relay, has not started. It begins in plan mode in a new session.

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

## Decisions (2026-12-19)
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

## Next
1. Phase 2, the Cloudflare Durable Object relay, starting in plan mode:
   - framing schemas (ADR 0005);
   - auth, invites and token hashes (ADR 0004);
   - the SQLite event log, snapshots and the idempotency table;
   - alarms at `nextDeadline`;
   - tests on workerd via `@cloudflare/vitest-plugin`.
   
   The plan settles how `crewlatch relay dev` runs workerd locally.
2. Phase branches stay stacked: `phase-2` starts from `phase-1`, and `main` is fast-forwarded once a phase's CI is green.

## Known issues and open items
- **CI notice:** on Windows, `pnpm/action-setup`'s installer prints Node's `DEP0190` deprecation warning (it spawns with `shell: true`). It comes from that third-party action, not from Crewlatch, and is harmless.
- **`gh` lives in `/opt/homebrew/bin`**, which isn't on the PATH of agent shells; call it by full path. Pushes use `gh auth git-credential` as a one-off helper, so the global git config stays unchanged.
- **`rebase_needed` covers lease overlap only.** Overlap with other agents' branches needs git, and comes in Phase 6.
- **The clock is clamped only backwards.** A relay clock that jumps forward expires leases early; that is safe for invariant 2 but surprising. The relay should use a monotonic source.
- **The lease index** is a per-process cache of 16 rooms. A relay hosting more rooms in one isolate rebuilds the index when it switches; correct, just slower.
- **The frame schemas** (`hello`, `welcome`, `ack`, `err`, `evt`) are not in core yet. They come with the relay in Phase 2.
- Carried over from Phase 0:
  - We rely on two undocumented behaviors: hooks calling the unlisted `_hook`, and `mcp_tool` on in-session `/resume`. Both need contract tests in Phase 3.
  - An interactive session doesn't restart a crashed local process (A11 mitigates this).
  - Live Claude Code checks on Windows are unverified.
  - The asyncRewake waiter is deaf after its `timeout`, so it re-arms at every Stop.
  - The asyncRewake and monitor wakes are untested in `-p` mode.
  - `additionalContext` on SessionStart(`clear`) is not separately verified.
  - The Stop waiter costs about 60 ms of CPU in unconfigured repos.
