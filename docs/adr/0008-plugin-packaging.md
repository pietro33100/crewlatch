# ADR 0008: Plugin packaging, with a bundled local process and no npx

- Status: Accepted. Node ≥ 24.15 was chosen on 2026-12-19 (§15 Q3), with native Windows in scope (§15 Q4).
- Updated 2026-12-22 (Phase 3, approved with its plan): the CLI ships inside the plugin.
- Updated 2026-12-25 (Phase 8, A21): ADR 0016 has how the plugin is delivered and enabled. It replaces the point on enablement below: that is per person now, in `.claude/settings.local.json`.
- Date: 2026-12-19

## Context
Spec §4.5: bundle the built local process into the plugin, so that starting a session doesn't depend on `npx` or the network.

## Evidence
- R2 and S-a: `${CLAUDE_PLUGIN_ROOT}` resolves in `.mcp.json` args and hook commands. `--plugin-dir` loads a plugin in place as `<name>@inline`. Installed plugins are copied into a cache, so every path must be relative to `CLAUDE_PLUGIN_ROOT`, and state belongs in `CLAUDE_PLUGIN_DATA`, which survives updates.
- R4: the v2 MCP SDK bundles cleanly with esbuild (vendored Ajv, no dynamic requires). This is untested here, so CI will smoke-test the bundle.
- S-a: a fresh `node` process costs about 60 ms, which is fine for the once-per-launch SessionStart shim.

## Decision
- `packages/plugin/dist/` holds four esbuild bundles, each ESM and single-file, targeting `node24` (`session-start.js` targets `node18`, so an old Node can run it and be told it is too old):
  - `local.js`, the MCP server;
  - `session-start.js`, the SessionStart shim;
  - `waiter.js`, the wake waiter and monitor fallback;
  - `cli.js`, the `crewlatch` command, started by `bin/crewlatch` (`bin/crewlatch.cmd` on Windows). Claude Code puts a plugin's `bin/` on the Bash tool's PATH, `/crewlatch:join` and Phase 6's merge need the command there, and the npm package comes only in Phase 8.

  They are built in CI and committed into the plugin's release artifact, not into the git source tree.
- `.mcp.json` runs `node ${CLAUDE_PLUGIN_ROOT}/dist/local.js`. There are no `npx` calls and no install step.
- Plugin name `crewlatch` and server key `crewlatch` (§15 Q1: Crewlatch. `crewlatch` was free on npm and GitHub on 2026-12-19). Hooks therefore use `plugin:crewlatch:crewlatch`.
- **Enablement is project-scoped**, as spec §4 prefers. `plugin.json` sets `defaultEnabled: false`, each user installs the plugin once, and `crewlatch join` sets `enabledPlugins` for the plugin in the repo's `.claude/settings.json` (F25). `defaultEnabled: false` also stops `--plugin-dir` (F40), so until there is a marketplace `join` prints a start line with `--settings` instead of writing `enabledPlugins`. Without `.crewlatch.json` the plugin is inert anyway: no tools, `{}` from hooks, a silent shim, and a waiter that exits at once.
- **Requirement:** `node` ≥ 24.15 on PATH. The SessionStart shim checks `process.versions.node` and prints a one-line requirement if it's too old. `doctor` checks this too. Bun was considered and not chosen (§15 Q3). The bundles are plain JS, so the same `dist/` runs on macOS, Linux and Windows. `.mcp.json` and the command hooks call `node`. The Windows CI job checks that the bundles run there. Whether Claude Code on Windows launches them the same way needs a live, logged-in session, so it is an open item.
- Validation: `claude plugin validate` runs in CI.

## Consequences
Session start is offline-safe and quick. The plugin release must be rebuilt for every local-process change. Node must be present on every teammate's machine.
