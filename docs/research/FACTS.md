# Facts Crewlatch relies on (Phase 0, 2026-12-19; re-checked 2026-12-22 on 2.1.355)

**Phase 3 re-check (S-f, `spikes/f-token-free-harness`).** F7, F8, F9 and F14 hold on 2.1.355. F17 was wrong and is corrected. F8 and F15 now cover `/branch`, and F7 a crash during a call. New facts: F39–F51. Phase 4 added F52–F64, and the contract tests also pass on 2.1.356. In CI, U1 and U3 also hold on Ubuntu and Windows, and U2 on Ubuntu.

These facts were verified against Claude Code **2.1.353**, Node 24.18 and macOS 27. **Crewlatch's minimum Claude Code is 2.1.328**, the first version with `onFailure` on `mcp_tool`. Everything else used is older or unversioned in the docs. CI and contract tests pin 2.1.355. Each fact has a minimum version where the docs state one, and a source: a research sheet (R1–R5, with doc URLs inside) or a spike (S-a … S-e, with measured numbers). **Bold** marks facts that change the spec. Re-verify everything here when Claude Code's minor version moves.

## Hooks into the local process
| # | Fact | Min version | Source |
|---|---|---|---|
| F1 | `type: "mcp_tool"` hooks call a tool on an already-connected MCP server, with fields `server`, `tool`, `input`, `timeout` (seconds) and `onFailure`. | 2.1.328 (`onFailure` for mcp_tool) | R1, S-a |
| F2 | **A plugin server is addressed as `plugin:<plugin>:<server>`. Its tools appear to the model as `mcp__plugin_<plugin>_<server>__<tool>`.** | – | R1, R2, S-a |
| F3 | `input` string values support `${path}` substitution from the hook input JSON (`${tool_input.file_path}`, `${session_id}`, `${source}`, …). The tool never sees the full hook input. Every value arrives as a **string**: a missing path becomes `""` and a boolean becomes `"false"`. Interpolation inside larger strings works. | – | R1, S-a |
| F4 | The tool must return one text item holding a JSON object. `{}` means no objection. Text that isn't JSON is "treated as plain text" and allows. `isError` is a non-blocking error. | – | R1, S-a |
| F5 | The mcp_tool round trip is **p50 4 ms, max 8 ms** (n=10). A `node` command hook costs p50 61 ms. | – | S-a |
| F6 | PreToolUse fails open on timeout, a crash, or a server that isn't connected yet. While the server is still connecting, the hook waits up to its own `timeout` (bounded by `MCP_TIMEOUT`, 30 s by default) and then skips. | – | R1, S-a |
| F7 | **What happens after a server crash depends on the mode.** With `-p`, Claude Code respawns the server on the next hook call (about 60 ms). In an **interactive** session it does **not** restart it: every later `mcp_tool` hook is skipped (fail open), and `/mcp` shows ✘ until the user reconnects. The exception is F51. A failed plugin server is skipped for 15 min (R2). | – | S-a (both modes), R2 |
| F8 | **`mcp_tool` hooks do not run on SessionStart at launch** (`startup`, launch-time `resume` via `--resume` or `--continue`, and `--fork-session`): "no MCP client context". They do run on `compact`, `clear`, **in-session `/resume`** and in-session `/branch` (source `fork`, 2.1.355). Command hooks run on every source. | – | R1, S-b, S-e |
| F9 | A hook may call a tool the server **does not list** in `tools/list`. The call works and the model never sees the tool. This is undocumented behavior, so it has a contract test (U1). | – | S-d, S-f |
| F10 | `additionalContext` (inside `hookSpecificOutput`) reaches the model on UserPromptSubmit, PostToolUse, PostToolBatch (once per batch) and SessionStart. The cap is 10,000 chars per field. An empty `{}` adds nothing to the request. | – | R1, S-a, S-b |
| F11 | The edit tools are `Edit` and `Write` (`file_path`, always absolute) and `NotebookEdit` (`notebook_path`, not guaranteed absolute). `MultiEdit` no longer exists. Input validation runs before PreToolUse. | – | R1, S-a |
| F12 | When several hooks decide, deny wins. Deny holds even under bypassPermissions. A hook can never grant a permission its rules deny. | – | R1 |
| F13 | SessionEnd hooks share a **1.5 s** budget that plugin timeouts can't raise. SessionEnd also fires on `/clear` (`reason: "clear"`) and on in-session `/resume` (`reason: "resume"`), with the process carrying on. | – | R1, S-e |
| F14 | `async`/`asyncRewake` exist only on command hooks. `asyncRewake` exit 2 wakes an idle session at once; stderr is shown as a system reminder. The hook's `timeout` is enforced, and consecutive wakes are capped at 8. | – | R1, R2, S-c |

## Session and process identity
| # | Fact | Source |
|---|---|---|
| F15 | `session_id` is in every hook input. It is stable across compaction, `--resume` and `--continue`. It **changes on `/clear`**, on `--fork-session` and on in-session `/branch` (both have source `fork`). | S-e |
| F16 | **There is one MCP server process per Claude Code process.** It survives `/clear`, in-session `/resume` and `/branch`. A launch with `--resume`, `--continue` or `--fork-session` starts a new one. Its env `CLAUDE_CODE_SESSION_ID` is set at spawn, so it goes stale after `/clear`. | S-e, R2 |
| F17 | The server's cwd is the project directory. It gets `CLAUDE_PROJECT_DIR`, `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PLUGIN_DATA` and `CLAUDE_CODE_SESSION_ID`. **It does not get `CLAUDE_PID`** (corrected 2026-12-22: missing on 2.1.319, .352, .353 and .355). Its parent pid is the Claude Code process, and equals the `CLAUDE_PID` that command hooks get. That is undocumented, so it has a contract test (U3). Command hooks also get their own current `CLAUDE_CODE_SESSION_ID`. | S-a, S-e, S-f |
| F18 | On shutdown the server gets SIGINT, then SIGTERM after 100 ms, then SIGKILL after another 400 ms. | R2, R4 |

## Waking an idle session (S-c, interactive, n=5)
| # | Mechanism | Turn start p50/max | Constraint |
|---|---|---|---|
| F19 | `asyncRewake` Stop hook (no version stated) | 24 / 33 ms | Killed at its `timeout`, then can't wake the session until the next Stop. A long `timeout` is honoured: with 3600, it woke the session after 657 s idle, turn start +145 ms. |
| F20 | channel (`notifications/claude/channel`; on v2.1.232+ a 2026-07-28-revision server silently fails to register) | 27 / 38 ms | Needs `--dangerously-load-development-channels plugin:<name>@inline` and a dialog on every launch. Interactive only. Subject to the `channelsEnabled` policy. Fails on MCP revision 2026-07-28. |
| F21 | inbox socket `CLAUDE_CODE_MESSAGING_SOCKET` (v2.1.224+), posted by the MCP server | 31 / 34 ms | The line format is undocumented. The message appears as a user prompt. Subject to `crossSessionInbound`. |
| F22 | plugin monitor (`experimental.monitors`, under `experimental` since v2.1.129; v2.1.310+ on some providers) | 246 / 252 ms | Experimental key. Not run under `-p`. A mid-turn event arrives as tool output. |
| F23 | Every mechanism fires UserPromptSubmit when it starts a turn, so the `mcp_tool` digest hook can add labelled details. | S-c |

## Plugin packaging
- F24: The layout is `.claude-plugin/plugin.json`, with `.mcp.json`, `hooks/hooks.json`, `skills/<name>/SKILL.md`, `commands/` and `monitors/monitors.json` at the plugin root. `${CLAUDE_PLUGIN_ROOT}` and `${CLAUDE_PLUGIN_DATA}` resolve in hook commands and MCP args; monitors get the substitution but no exported env (R2).
- F25: `--plugin-dir` loads a plugin as `<name>@inline`. Project-scoped enablement uses `enabledPlugins` in `.claude/settings.json`, and each user still installs the plugin once. `claude plugin validate` exists (R2).
- F26: Server `instructions` are truncated at 4,096 chars. Tools are deferred behind tool search by default, unless `_meta["anthropic/alwaysLoad"]` is set (per-tool `false` is respected since v2.1.285). Results over 50,000 chars spill to a file (R2, R4).
- F27: Plugins can't ship default permission allow rules (R2). The model's calls to plugin tools prompt unless the user adds allow rules.
- F27b: `allowManagedHooksOnly` (managed settings) blocks plugin hooks, and with them Crewlatch. This is a deployment constraint for managed orgs (R2).

## MCP SDK (R4)
- F28: `@modelcontextprotocol/server` **2.6.x** (stable since 2026-07-27) needs Node ≥ 20 and zod ≥ 4.2, and installs 4 packages. v1 `@modelcontextprotocol/sdk` 1.32 installs 95 packages, including express and hono, and is in maintenance until about 2027-01.
- F29: Connect with `connect(new StdioServerTransport())`, which stays on revision 2025-11-25. Revision 2026-07-28 breaks channels. Never write to stdout; pass a stderr logger.
- F30: `enable()`/`disable()` send `list_changed` automatically. In the SDK, disabled tools can't be called, so the unlisted `_hook` (F9) needs a custom `tools/call` path.

## Relay runtimes (R5)
- F31: Durable Objects: SQLite-backed (the default, and the only choice on Free); `transactionSync` (no BEGIN); a single-threaded, input-gated room; the Hibernation API with free protocol pings; one alarm per object, delivered at least once; 32,768 sockets per room; 16 KiB socket attachment.
- F32: Pricing: incoming WebSocket messages bill at 20:1, outgoing are free. A hibernated room accrues no duration. A 48 h, four-agent hackathon fits the Free tier. The tightest limit is 100k rows written per day.
- F33: Wrangler is v4 and the config is `wrangler.jsonc`. `@cloudflare/vitest-pool-workers` is deprecated and replaced by `@cloudflare/vitest-plugin`.
- F34: Node: `node:sqlite` loads on 24.18 with no flag and no warning (release candidate since 24.15). Node has a built-in WebSocket client but no server, so we use `ws` 8.x. **Node 26 is Active LTS** (EOL 2029-04), and Node 24 has been in Maintenance since 2026-10-20 (EOL 2028-04).

## Positioning re-check (R3)
- F35: Cross-session messaging now wakes idle sessions and reaches the same account's other machines through Remote Control. It is still plain text, the same account only, with no tasks, leases or git.
- F36: Agent teams are still one lead session on one machine.
- F37: MCP Agent Mail (now Rust) has advisory leases, pre-commit and pre-push guards, and networked HTTP with auth. It is poll-only, has no per-person or account model, and no merge queue. Its license is "MIT with OpenAI/Anthropic Rider", which grants Anthropic no rights. **Ideas only: no code, no running it, no benchmarking against it.**
- F38: **dotcommander/agentroom** (github.com/dotcommander/agentroom, MIT, read 2026-12-19) is a Go library and CLI on Redis Streams (Redis ≥ 6.2). It is namespaced by repo and branch. Its features:
  - room events, directed inboxes, task claims, and TTL leases on several resource kinds (`path:`, `db:` and others);
  - a `guard` preflight command that the agent runs, which exits 3 on a conflict;
  - acknowledged "quiet windows" for exclusive operations, TTL presence, `ask` (blocks for a correlated reply), `wait`, and work handoff.

  It integrates with Claude Code through command hooks: SessionStart (a boot digest), UserPromptSubmit (a presence refresh) and SessionEnd. Codex and Pi integrate through an `AGENTS.md` block. Its docs call delivery "pull-on-demand, not a push". Access is one shared Redis credential, with no per-person identity, roles or invites. It has no merge queue. Sources: its README, `docs/integrations.md` and `docs/agent-guide.md`. **We study its ideas only. No code.**

## Phase 3 additions (2026-12-22, Claude Code 2.1.355)
- F39: **`mcp_tool` hooks may run twice.** Since 2.1.354 they are retried when their server restarts or its connection keeps dropping (changelog). Every `_hook` handler must be idempotent.
- F40: **`defaultEnabled: false` also applies to `--plugin-dir`:** the plugin doesn't load until `enabledPlugins["<name>@inline"]` is `true` in project, local or flag settings (S-f). From a marketplace, install writes an explicit `false` to user settings, and a repo's `enabledPlugins` overrides it.
- F41: The real `claude` runs against a loopback Messages API stub with a temporary `CLAUDE_CONFIG_DIR` and a dummy `ANTHROPIC_AUTH_TOKEN`, in `-p` and interactive sessions. No login, no tokens (S-f).
- F42: The PowerShell tool's input matches Bash's, with the command in `command`. The docs tell hooks that inspect shell commands to match `Bash|PowerShell`.
- F43: The model isn't always told about MCP tools through `tools`. Claude Code names most of them in a system message ("deferred tools", loaded with ToolSearch), so a check that a tool is hidden has to search the whole request.
- F44: `claude -p` closes the server as soon as the answer is out, and waits for async hooks that are still running. At exit, `mcp_tool` hooks on SessionEnd are skipped ("no MCP client context"), in `-p` and interactive sessions. The server gets signals instead (F50; an earlier version of this fact said it sees only its stdin closing, which was wrong). A waiter that kept looking for the server added 3 s to every `-p` run.
- F45: A plugin's `bin/` is on the PATH of the Bash tool (docs). PowerShell, the executable bit and `.cmd` aren't mentioned. Plugin variables such as `CLAUDE_PLUGIN_ROOT` are not given to Bash tool commands.
- F46: `engines.claude-code` in `plugin.json` is a semver range, honoured since 2.1.323; versions 2.0.15–2.1.75 reject a manifest that has it (docs).
- F47: Managed settings are in `/Library/Application Support/ClaudeCode/` (macOS), `/etc/claude-code/` (Linux) or `C:\Program Files\ClaudeCode\` (Windows): `managed-settings.json` and `managed-settings.d/*.json`. MDM, registry and server-managed settings also exist and can't be read from there. `disableAllHooks` counts in any settings file, `allowManagedHooksOnly` only in managed ones (docs).
- F48: Claude Code from npm (`@anthropic-ai/claude-code@2.1.355`) runs without its postinstall script, and all contract tests pass on it.
- F49: The trust dialog reads "Trust this folder?" in a plain repo and "Trust this repository?" in a linked worktree. Both open on "No, exit".
- F50: **How the server is told to stop**, measured on 2.1.355 (macOS), the same at the end of `claude -p` and on quitting an interactive session: SIGINT, then SIGTERM about 103 ms later. SIGKILL would follow at about 500 ms (F18). A SIGTERM without a SIGINT just before it is therefore somebody else's kill. Command hooks on SessionEnd run after the server has gone. Windows has no such signals; what happens there is unverified.
- F51: **A server that dies while a hook is calling it is started again, for that call only**, in an interactive session (2.1.355). The new process answers `initialize` and stays alive, but later hooks are still skipped as "not connected". So a live server doesn't prove that hooks reach it.

## Phase 4 additions (2026-12-22, Claude Code 2.1.355, S-g `spikes/g-delivery`)
- F52: `${tool_use_id}` substitutes on PreToolUse and PostToolUse, with the same value in both. Array items work with a dot (`${tool_calls.0.tool_use_id}`), not with brackets.
- F53: `${agent_id}` is `""` in the main conversation and the subagent's id inside a subagent, on PreToolUse, PostToolUse and PostToolBatch. PostToolBatch runs for a subagent's batches too.
- F54: **When an `mcp_tool` hook times out, the server gets `notifications/cancelled` for that request**, right at the limit. The tool then runs, and PostToolUse follows within milliseconds. PostToolUse runs only after a tool that succeeded (docs).
- F55: **A wake can be recognised**: UserPromptSubmit's `prompt` is then `<task-notification>…Stop hook feedback…` with the waiter's line in it. No field says where a prompt came from.
- F56: The cap of 8 wakes in a row (F14) starts again at each typed prompt.
- F57: **Nothing ends an `asyncRewake` hook but its own exit, its `timeout` or the end of Claude Code.** Not a new turn: two waiters mean two turns for one event. Not `/clear`: the old waiter wakes the new session. At the end it gets SIGTERM.
- F58: `claude -p` waits up to 30 s for a waiter that doesn't exit, after it has closed the server.
- F59: After Esc there is no Stop hook. `Interrupt` hooks run instead (2.1.335 and later; docs).
- F60: A plugin command that a person types reaches the prompt hook as it was typed (`/crewlatch:say hello "all" $HOME`), not as its expanded text.
- F61: `claude purge --yes <path>` deletes a project's transcripts, its entry in `.claude.json` (folder trust included) and its typed prompts, also when the folder is gone, and leaves projects with similar names alone. Up to 5 snapshots in `backups/` may still hold the entry, until they rotate out.
- F62: **A plugin's `bin/` isn't always on the Bash tool's PATH.** If Claude Code can't take its snapshot of the shell, because `~/.zshrc` ends with an error or takes more than 10 s, the whole session runs without it: `command not found`. `${CLAUDE_PLUGIN_ROOT}` in a command's text is replaced by the full path, which always works.
- F63: **The last message of a request isn't always the tool result.** After a slow command (45 s in our test) Claude Code adds a `system` message of its own behind it. A test that asks what Claude was told has to read everything since the last assistant message. (Contract test, 2.1.356)
- F64: **On Windows, Claude Code writes the project keys in `.claude.json` with forward slashes** (`C:/Users/…`), and `claude purge` finds them from a path with backslashes. Older entries, or those of the desktop app, may have backslashes, according to bug reports. (Contract test in CI, 2.1.355)

**Phase 5 additions** (Claude Code 2.1.356 against the token-free stub, 2026-12-22; `spikes/h-tasks`):

- F65: **A Stop hook can keep Claude going.** `additionalContext` from an `mcp_tool` Stop hook continues the turn, with `-p` and in a session. Claude reads `Stop hook additional context: …` in a system reminder, and the person sees `Stop hook says: …`. No UserPromptSubmit hook runs for that continuation, so whatever a prompt resets has to be reset at the Stop.
- F66: `${stop_hook_active}` is `"false"` at the first Stop of a turn and `"true"` at every later one. Continuations with a tool call in between went on 10 times out of 10. Without one, 8 went on and the ninth Stop ended the turn.
- F67: **`!command` runs no hooks.** Neither PreToolUse nor UserPromptSubmit sees a shell command that a person types with `!`.

**Phase 6 additions** (git 2.50.1, Claude Code 2.1.358 against the token-free stub, 2026-12-24; `spikes/i-git-hooks`):

- F68: **`CLAUDE_CODE_SESSION_ID` is in the environment of every Bash tool command, and of commands typed with `!`.** Nothing there tells the two apart. `CLAUDECODE` may also be set in an IDE's terminals (docs), so it doesn't mean that Claude ran the command.
- F69: **A Bash command that reaches its timeout isn't killed.** It moves to the background, and when it ends Claude is told its exit code and where its output is, in a session and in `-p`. In `-p` it is stopped after 10 more minutes.
- F70: `git rebase` and `git rebase --continue` don't run pre-commit. The `git commit` that ends a conflicted merge does. `git commit <path>` gives the hook a temporary index in `GIT_INDEX_FILE`.
- F71: For a push that isn't a fast-forward, pre-push runs with nothing on stdin, and git refuses the push. Exit codes don't tell why a push failed: it is 1 for the hook, for git and for the server.
- F72: `pnpm install --lockfile-only` and `npm install --package-lock-only` settle a lockfile in the middle of a rebase from the merged `package.json`, without installing anything (pnpm 12.30.1, npm 11.16.0). npm still runs the project's own `preinstall`, `postinstall` and `prepare` unless it gets `--ignore-scripts`, and pnpm loads `.pnpmfile.cjs` even then.
- F73: On pre-push's stdin the first field is what was typed as the source, spaces included: `HEAD^{/an old one}`. Only the last three fields have a fixed place.
- F74: When a rebase stops because a commit can't be made, though nothing conflicts (signing fails), `git rebase --continue` refuses with "you have staged changes", also after the cause is gone. After a resolved conflict it does go on.
- F75: A rebase leaves submodules at the commits they were at, and `git status` then shows them as changed.

**Phase 8 additions** (Claude Code 2.1.358 and npm 11.16.0 against the token-free stub and a registry stub, 2026-12-25; `spikes/j-npm-install`):

- F76: **A plugin can come from an `npm` source**, and from an `http` registry on 127.0.0.1 if that is the user's own default one (`npm_config_registry`). So an install can be tested without publishing. Install scripts never run (docs).
- F77: **`claude plugin update` can update the wrong copy.** Enabling a plugin in `.claude/settings.local.json` adds an install record for that repo (`local`) beside the user's. A plain update in the repo changes only the `local` record and reports success, and sessions go on loading the user's version. With `install --scope local` there is one record, and the update works.
- F78: `npm trust` needs a package that exists, so a package's first version can't be published with trusted publishing (npm's docs, 2026-12-25).
- F79: `claude plugin validate` says that claude.ai refuses plugins with files in `bin/`. Claude Code loads them.
- F80: **`claude plugin update` doesn't look at the marketplace's repo.** It says "already at the latest version" until `claude plugin marketplace update <name>` has run.
- F81: `claude plugin install <plugin> --marketplace <owner/repo> --scope local` adds the marketplace and installs, in one command. If another marketplace has the same name, it refuses. It keeps the other settings in the file, and a `true` already in `enabledPlugins`. `claude plugin list --json` says for each plugin whether it is on in the current folder.
- F82: **npm's trusted publishing** (npm's docs, 2026-12-25): needs npm 11.5.1, a GitHub-hosted runner and `id-token: write`. A publisher set up after 2026-09-03 may only run `npm stage publish` unless you allow more, and is dropped if nothing is published through it within two days. A staged version (npm 11.15) goes public only when a maintainer approves it with 2FA. Staging a package that doesn't exist publishes a public placeholder, `0.0.0-stage`.
- F83: **`npx <name>` takes the newest version,** also when it has an older one in its cache (npm 11.16.0: `missingFromTree` in libnpmexec, and seen with a stand-in registry). It asks before it downloads, once per wording: `npx x` and `npx x@latest` are two entries in its cache. A copy in `node_modules` or installed globally comes first.
