# ADR 0008: Plugin packaging, with a bundled local process and no npx

- Status: Accepted. Node ≥ 24.15 was chosen on 2026-12-19 (§15 Q3), with native Windows in scope (§15 Q4).
- Date: 2026-12-19

## Context
Spec §4.5: bundle the built local process into the plugin, so that starting a session doesn't depend on `npx` or the network.

## Evidence
- R2 and S-a: `${CLAUDE_PLUGIN_ROOT}` resolves in `.mcp.json` args and hook commands. `--plugin-dir` loads a plugin in place as `<name>@inline`. Installed plugins are copied into a cache, so every path must be relative to `CLAUDE_PLUGIN_ROOT`, and state belongs in `CLAUDE_PLUGIN_DATA`, which survives updates.
- R4: the v2 MCP SDK bundles cleanly with esbuild (vendored Ajv, no dynamic requires). This is untested here, so CI will smoke-test the bundle.
- S-a: a fresh `node` process costs about 60 ms, which is fine for the once-per-launch SessionStart shim.

## Decision
- `packages/plugin/dist/` holds three esbuild bundles, each ESM and single-file, targeting `node24`:
  - `local.js`, the MCP server;
  - `session-start.js`, the SessionStart shim;
  - `waiter.js`, the wake waiter and monitor fallback.

  They are built in CI and committed into the plugin's release artifact, not into the git source tree.
- `.mcp.json` runs `node ${CLAUDE_PLUGIN_ROOT}/dist/local.js`. There are no `npx` calls and no install step.
- Plugin name `agentroom` and server key `agentroom` (§15 Q1: the name stays AgentRoom; `agentroom` was free on npm on 2026-12-19). Hooks therefore use `plugin:agentroom:agentroom`.
- **Enablement is project-scoped**, as spec §4 prefers. `plugin.json` sets `defaultEnabled: false`, each user installs the plugin once, and `agentroom join` sets `enabledPlugins` for the plugin in the repo's `.claude/settings.json` (F25). Phase 3 verifies that `defaultEnabled` behaves as documented. Without `.agentroom.json` the plugin is inert anyway: no tools, `{}` from hooks, a silent shim, and a waiter that exits at once.
- **Requirement:** `node` ≥ 24.15 on PATH. The SessionStart shim checks `process.versions.node` and prints a one-line requirement if it's too old. `doctor` checks this too. Bun was considered and not chosen (§15 Q3). The bundles are plain JS, so the same `dist/` runs on macOS, Linux and Windows. `.mcp.json` and the command hooks call `node`. The Windows CI job checks that the bundles run there. Whether Claude Code on Windows launches them the same way needs a live, logged-in session, so it is an open item.
- Validation: `claude plugin validate` runs in CI.

## Consequences
Session start is offline-safe and quick. The plugin release must be rebuilt for every local-process change. Node must be present on every teammate's machine.
