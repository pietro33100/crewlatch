# Progress

## Current phase
**Phase 0: research, spikes and design. Complete.** Branch `phase-0`, local commits only, not pushed. Phase 1 has not started; it begins in plan mode when you say go.

## Done (2026-12-19)
- Doc research by 5 parallel subagents: `docs/research/R1`–`R5`, consolidated in `docs/research/FACTS.md` (F1–F37, with versions and sources).
- Spikes a–e in `spikes/`, each with commands and measured numbers. Index: `spikes/README.md`.
- `docs/DESIGN.md`, plus ADRs 0001–0008 in `docs/adr/`.
- `docs/AMENDMENTS.md`: A1–A13 proposed spec changes, with the evidence and your decision for each.
- Fresh-reviewer pass over DESIGN.md against the spec. It found 2 blockers, 16 should-fix items and nits. The fixes:
  - added the asyncRewake long-timeout result;
  - re-ran the crash test **interactively**: a crashed server is not restarted;
  - added the resume, continue and fork identity spike;
  - added reproduction scripts for the substitution and short-timeout results;
  - revised DESIGN and the ADRs: robustness split, project-scoped enablement, authorization table, task state machine, worktree-safe credentials, `hello` by `agent_id`, per-agent snapshots, lease renewal, wake details, no-allow rule, name and `machine_label` hygiene;
  - added amendments A9–A13.

## Decisions (2026-12-19)
- **§15 answers:**
  - Q1: name AgentRoom (npm `agentroom` was free).
  - Q2: Apache-2.0.
  - Q3: Node ≥ 24.15.
  - Q4: **native Windows in v0.1**, verified by a GitHub Actions `windows-latest` job.
  - Q5: **Cloudflare first**. The DO relay is Phase 2, the Node relay Phase 7.
  - Q6: warn on human commits.
  - Q7: `hack/main`.
- **Amendments:** approved A1–A3, A5, A6, and A13 (grace 30 min). A8 is settled by Q3. Declined: A4, A7, A9–A12. DESIGN §15 lists the consequences.

## Next
1. Phase 1, on a new branch `phase-1`, starting in plan mode:
   - pnpm monorepo, TypeScript strict, lint and format, vitest;
   - CI on Node 24 and 26, on Ubuntu and `windows-latest`;
   - `CLAUDE.md`, plus `LICENSE` and SPDX headers for Apache-2.0;
   - `packages/core` with property tests for every §6 invariant.
2. CI only runs once the repo has a GitHub remote. Creating one, and pushing to it, waits for your go-ahead.
3. Phase 2 is now the Cloudflare relay, with the Node relay moved to Phase 7. The Phase 2 plan settles how `agentroom relay dev` runs workerd locally.

## Known issues and open items
- **Undocumented behavior we rely on:** an unlisted `_hook` that hooks can still call (S-d), and `mcp_tool` running on in-session `/resume` (S-e). Both need contract tests in Phase 3.
- **In an interactive session, a crashed local process stays down** (S-a). The gate fails open, silently, until the user reconnects in `/mcp`. A11's warning was declined, so the design only makes a crash rare, through the front/worker split.
- **Wake signalling is open** (A4 declined). The waiter is the asyncRewake Stop hook, but how it learns about events without a socket is settled in the Phase 4 plan.
- **A member-set `done_when` runs on the merger's machine** (A10 declined). This conflicts with invariant 9; see DESIGN §14, risk 9.
- **Byte-exact lease paths** (A9 declined). On macOS and Windows, two spellings that differ only in case are different leases for the same file.
- **Windows is unverified.** All spikes ran on macOS. Live Claude Code checks on Windows need a logged-in Windows session, which CI doesn't have.
- **The asyncRewake waiter is deaf after its `timeout`.** A long `timeout` is honoured (3600 s woke the session after 657 s idle), so the design uses 4 h and re-arms at every Stop. After a long idle period, the model's first action took about 3 s because the prompt cache was cold. The wake itself took 145 ms.
- SessionStart(resume) context from a command hook does reach the model (a random token was quoted), but haiku muddled its answer. Re-check with the real shim in Phase 3.
- The asyncRewake and monitor wake mechanisms were not tested in `-p` / headless mode.
- Not separately verified: `additionalContext` delivery on SessionStart(`clear`). It uses the same path as `compact`, which was verified. `defaultEnabled: false` behavior is checked in Phase 3.
- Reviewer nit still open: the plugin's Stop waiter spawns `node` on every Stop, even in unconfigured repos. It is async and non-blocking, but costs about 60 ms of CPU each time. Phase 3 can measure a shell pre-check.
- `pnpm` is not installed on this machine. Phase 1 will use `corepack enable`, which ships with Node, and will ask first if that needs anything beyond it.
- Local Node is 24.18, in maintenance. Node 26 is the Active LTS. `engines` is `>=24.15`, and CI covers both.
