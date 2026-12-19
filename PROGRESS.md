# Progress

## Current phase
**Phase 0: research, spikes and design. Complete, waiting on your answers.** Branch `phase-0`, local commits only.

## Done (2026-12-19)
- Doc research by 5 parallel subagents: `docs/research/R1`–`R5`, consolidated in `docs/research/FACTS.md` (F1–F37, with versions and sources).
- Spikes a–e in `spikes/`, each with commands and measured numbers. Index: `spikes/README.md`.
- `docs/DESIGN.md`, plus ADRs 0001–0008 in `docs/adr/`.
- `docs/AMENDMENTS.md`: A1–A8 proposed spec changes, with the evidence for each.
- Fresh-reviewer pass over DESIGN.md against the spec. It found 2 blockers, 16 should-fix items and nits. The fixes:
  - added the asyncRewake long-timeout result;
  - re-ran the crash test **interactively**: a crashed server is not restarted;
  - added the resume, continue and fork identity spike;
  - added reproduction scripts for the substitution and short-timeout results;
  - revised DESIGN and the ADRs: robustness split, project-scoped enablement, authorization table, task state machine, worktree-safe credentials, `hello` by `agent_id`, per-agent snapshots, lease renewal, wake details, no-allow rule, name and `machine_label` hygiene;
  - added amendments A9–A13.

## Next
1. You answer spec §15 Q1–Q7 and amendments A1–A8.
2. Phase 1 (on a new branch `phase-1`): pnpm monorepo, TypeScript strict, lint and format, vitest, CI, `CLAUDE.md`, and `packages/core` with property tests for every §6 invariant.

## Known issues and open items
- **Undocumented behavior we rely on:** an unlisted `_hook` that hooks can still call (S-d), and `mcp_tool` running on in-session `/resume` (S-e). Both need contract tests in Phase 3.
- **In an interactive session, a crashed local process stays down** (S-a). The gate fails open until the user reconnects in `/mcp`. The design makes this rare (front/worker split) and visible (a waiter warning). See A11.
- **The asyncRewake waiter is deaf after its `timeout`.** A long `timeout` is honoured (3600 s woke the session after 657 s idle), so the design uses 4 h and re-arms at every Stop. After a long idle period, the model's first action took about 3 s because the prompt cache was cold. The wake itself took 145 ms.
- SessionStart(resume) context from a command hook does reach the model (a random token was quoted), but haiku muddled its answer. Re-check with the real shim in Phase 3.
- The asyncRewake and monitor wake mechanisms were not tested in `-p` / headless mode.
- Not separately verified: `additionalContext` delivery on SessionStart(`clear`). It uses the same path as `compact`, which was verified. `defaultEnabled: false` behavior is checked in Phase 3.
- Reviewer nit still open: the plugin's Stop waiter spawns `node` on every Stop, even in unconfigured repos. It is async and non-blocking, but costs about 60 ms of CPU each time. Phase 3 can measure a shell pre-check.
- `pnpm` is not installed on this machine. Phase 1 will use `corepack enable`, which ships with Node, and will ask first if that needs anything beyond it.
- Local Node is 24.18 (maintenance). Node 26 is the Active LTS (pending §15 Q3 / A8).
