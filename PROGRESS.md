# Progress

## Current phase
**Phase 0: research, spikes and design. Complete, waiting on your answers.** Branch `phase-0`, local commits only.

## Done (2026-12-19)
- Doc research by 5 parallel subagents: `docs/research/R1`–`R5`, consolidated in `docs/research/FACTS.md` (F1–F37, with versions and sources).
- Spikes a–e in `spikes/`, each with commands and measured numbers. Index: `spikes/README.md`.
- `docs/DESIGN.md`, plus ADRs 0001–0008 in `docs/adr/`.
- `docs/AMENDMENTS.md`: A1–A8 proposed spec changes, with the evidence for each.
- Fresh-reviewer pass over DESIGN.md against the spec. Its findings are addressed or listed below.

## Next
1. You answer spec §15 Q1–Q7 and amendments A1–A8.
2. Phase 1 (on a new branch `phase-1`): pnpm monorepo, TypeScript strict, lint and format, vitest, CI, `CLAUDE.md`, and `packages/core` with property tests for every §6 invariant.

## Known issues and open items
- **Undocumented behavior we rely on:** an unlisted `_hook` that hooks can still call (S-d), and Claude Code respawning a crashed MCP server (S-a; the R2 docs say otherwise). Both need contract tests in Phase 3.
- **The asyncRewake waiter is deaf after its `timeout`.** A long `timeout` is honoured (3600 s woke the session after 657 s idle), so the design uses 4 h and re-arms at every Stop. After a long idle period, the model's first action took about 3 s because the prompt cache was cold. The wake itself took 145 ms.
- SessionStart(resume) context from a command hook does reach the model (a random token was quoted), but haiku muddled its answer. Re-check with the real shim in Phase 3.
- The asyncRewake and monitor wake mechanisms were not tested in `-p` / headless mode.
- `pnpm` is not installed on this machine. Phase 1 will use `corepack enable`, which ships with Node, and will ask first if that needs anything beyond it.
- Local Node is 24.18 (maintenance). Node 26 is the Active LTS (pending §15 Q3 / A8).
