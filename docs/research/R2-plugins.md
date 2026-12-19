# R2 — Claude Code plugins: layout, plugin MCP servers, monitors, loading

- **Sources**: Claude Code docs, starting from the index https://code.claude.com/docs/llms.txt. Pages read: plugins/manifest-reference, plugins/components, plugins/loading, plugins/cli-reference, plugins/create, plugins/create-marketplace, plugins/marketplace-reference, plugins/install, plugins/security, plugins/mods/{overview,api,reference}, mcp, env-vars, settings-reference, permissions, tools-reference, hooks, skills, commands, cross-session-messaging, channels(-reference), errors, agent-sdk/typescript, changelog.
- **Date read**: 2026-12-19. **Installed CC**: v2.1.353 (`claude --version`). The top changelog entry is 2.1.353 (Dec 18, 2026).
- **Conventions**: `[D]` = `https://code.claude.com/docs/en`. "vX+" = minimum Claude Code version. **UNCONFIRMED** = the docs don't say it; the point is an inference or still needs a test. Hooks are covered in depth in R1 and channels in R3.

## 1. Plugin layout, `plugin.json`, paths, variables

- The manifest is optional. Without it the plugin name comes from the directory or the marketplace entry. Save it as `.claude-plugin/plugin.json`: "Put every other plugin file at the plugin root, not inside `.claude-plugin/`." [D]/plugins/manifest-reference#manifest-file
- `name` is the only required key. It must be kebab-case, with no spaces, `@`, `:` or path separators. "Every component is namespaced under it." Names that start `claude-`, `anthropic-` or `cc-plugin-` are a validate **error**. `claude` as a whole word elsewhere is a warning. [D]/plugins/manifest-reference#name
- **Every top-level key**: `$schema`, `name`, `displayName`, `version`, `description`, `author{name,email,url}`, `homepage`, `repository`, `license`, `keywords`, `metadata` (not read by CC), `icon`/`documentationUrl`/`supportUrl`/`privacyPolicyUrl`/`termsOfServiceUrl` (directory listing only), `defaultEnabled` (default `true`), `engines{"claude-code": "<semver>"}` (v2.1.323+; v2.0.15–v2.1.75 reject the manifest), `dependencies`, `network{hosts}` (v2.1.328+, informational, "doesn't allow or block any host"), `userConfig`, `types` (mod `.d.ts`), `channels`, `skills`, `commands`, `agents`, `hooks`, `mcpServers`, `lspServers`, `outputStyles`, `workflows`, `experimental{themes,monitors,evals}`. [D]/plugins/manifest-reference#fields
- An unknown top-level key "is stripped and the plugin loads" (validate warns). An unknown key inside a `userConfig` option, a `channels` entry, an `lspServers` config or a `monitors` entry is an error, and "the plugin doesn't load". [D]/plugins/manifest-reference#unrecognized-fields
- **Inline vs file**: `hooks`, `mcpServers`, `lspServers` and `experimental.monitors` accept inline config. `commands` accepts an object map `{name: {source|content, description, argumentHint, model, allowedTools}}`. `agents` (`.md` files only), `skills` (directories only), `outputStyles`, `workflows` and `experimental.themes` take paths only. [D]/plugins/manifest-reference#component-path-forms
- **How each key combines with its default location**: `commands`, `agents`, `outputStyles`, `workflows`, `experimental.themes` and `experimental.monitors` *replace* the default location. `skills` *adds* to it. `hooks`, `mcpServers` and `lspServers` *merge*: the default file loads first, and "a server name declared later replaces an earlier one". [D]/plugins/manifest-reference#how-each-key-combines-with-its-default-location
- **Path rules**: a path must be relative and start with `./` ("A path such as `commands/foo.md` fails validation"). `skills` also accepts `"."`, and `mcpServers` also accepts an `https://` `.mcpb` URL. A path must exist and resolve inside the plugin root. `..`, a symlink that leads out, and (on macOS/Linux) any backslash are rejected. [D]/plugins/manifest-reference#path-rules · [D]/plugins/loading#paths-that-escape-the-plugin-directory
- **Standard layout**: `skills/<name>/SKILL.md`, `commands/*.md`, `agents/*.md`, `hooks/hooks.json` (needs a top-level `"hooks"` wrapper), `.mcp.json` (the `mcpServers` wrapper is optional), `.lsp.json`, `output-styles/`, `workflows/`, `themes/`, `monitors/monitors.json`, `bin/`. `bin/` goes on the Bash tool's PATH, *after* the user's PATH. "A `CLAUDE.md` at the plugin root isn't loaded as context." [D]/plugins/manifest-reference#standard-layout
- `${CLAUDE_PLUGIN_ROOT}` is the "absolute path of the plugin's installed version". For a copied install that is `~/.claude/plugins/cache/<mkt>/<plugin>/<version>/`, so it changes with every version: "Don't write state there". For `--plugin-dir` plugins and relative-path plugins in a local marketplace, it is the source directory, loaded in place. [D]/plugins/manifest-reference#environment-variables · [D]/plugins/loading#in-place-and-copied-plugins
- `${CLAUDE_PLUGIN_DATA}` = `~/.claude/plugins/data/<id>/`. The id is sanitized: `my-plugin@my-marketplace` → `my-plugin-my-marketplace`. The directory is "created on first reference and kept across plugin updates" and deleted when the last install is uninstalled, unless you pass `--keep-data`. `${CLAUDE_PROJECT_DIR}` = "The project root", "usually the directory the session started in". [D]/plugins/components#reference-plugin-paths-and-store-data
- **Where `${...}` resolves and what each process receives**:
  - Hooks: resolves anywhere in `command`/`args`. Exported: `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PLUGIN_DATA`, `CLAUDE_PROJECT_DIR`, `CLAUDE_PLUGIN_OPTION_<KEY>`.
  - Monitors: resolves in `command`. Nothing is exported.
  - MCP stdio servers: resolves in `command`, `args` and `env`. Exported: ROOT, DATA, PROJECT_DIR.
  - Skill, command and agent Markdown: substituted inline.
  - The variables "aren't present in the environment of commands Claude runs through the Bash tool". [D]/plugins/manifest-reference#where-each-variable-resolves
- **Plugin-shipped settings**: no manifest key and no standard-layout entry exists for settings or permissions. The v2.1.49 changelog says "Plugins can ship `settings.json` for default configuration", but the current docs don't say which keys it supports → **UNCONFIRMED** (historically only `agent`). There is **no documented way for a plugin to ship default allow rules**. The nearest mechanism is a skill or command's `allowed-tools`, which lasts one invocation (§8). [D]/changelog
- **Node dependencies**: auto-installed into the *cached copy* when the plugin has a `package.json` plus an npm or bun lockfile. Limits: registry pins only, `--ignore-scripts`, 60 s timeout. They are **not** installed for in-place plugins (`--plugin-dir`, local-path marketplace): "Install them there yourself, or from a hook into `${CLAUDE_PLUGIN_DATA}`". [D]/plugins/loading#node-js-package-dependencies

## 2. Plugin MCP servers

- **Names**: in `/mcp` and in an `mcp_tool` hook's `server` field, the server is `plugin:<plugin>:<server>`. Tools are `mcp__plugin_<plugin>_<server>__<tool>`, with "any character outside `A-Z`, `a-z`, `0-9`, `_`, and `-` replaced with `_`". Use the full tool name in permission rules, `allowed-tools` and hook matchers. A matcher on the bare server key "never fires". [D]/mcp#plugin-provided-mcp-servers · [D]/plugins/components#server-names-tool-names-and-reloads
- If a tool's full name is over 128 chars, CC leaves it out of the tools Claude gets. Keep `plugin` + `server` + `tool` names short. [D]/mcp#tools-with-names-longer-than-128-characters
- **Startup**: "At session startup, Claude Code connects the servers for enabled plugins automatically." Enabling or disabling a plugin mid-session connects or disconnects its servers once the change applies. `/cd` (v2.1.246+) does the same for the new directory's plugins. [D]/mcp#plugin-provided-mcp-servers
- **`/reload-plugins`**: "a server whose configuration is unchanged keeps its connection. A server whose configuration changed reconnects, and one you removed disconnects." A reload that adds or removes a plugin MCP server is *held* when it would invalidate the prompt cache ("Run /reload-plugins --force to apply"). In non-interactive sessions a reload doesn't connect or disconnect plugin MCP servers. [D]/plugins/cli-reference#reloads-that-change-mcp-tools
  - Implied: editing the server's code while its config stays the same keeps the old process running. Use `/mcp reconnect <server>`. [D]/commands
- **One process per session**: a channel is a stdio server that "Claude Code spawns … as a subprocess and communicates over stdio", and each CC process connects its own servers. The docs mention no sharing across sessions. Whether subagents get their own connection is **UNCONFIRMED** (they presumably use the parent's). [D]/channels-reference#overview
- **`/clear`**: `CLAUDE_CODE_SESSION_ID` is set in stdio MCP subprocesses, and "An MCP server subprocess retains the ID it was spawned with". Hooks and Bash get the new ID after `/clear`. Implied: **the server isn't respawned on `/clear`, and its env session ID goes stale**. On `--continue` or `--resume` without an ID, the server "may receive the initial startup ID". [D]/env-vars
- **Working directory** of a plugin stdio server: not documented → **UNCONFIRMED** (the SDK `projectConfigRoot` note implies stdio servers start in the project dir). The docs advise reading `CLAUDE_PROJECT_DIR` "to resolve paths without depending on the working directory". MCP `roots/list` carries the session's working dirs (v2.1.203+). A plugin's `headersHelper` runs from the plugin root. [D]/mcp#option-3-add-a-local-stdio-server · [D]/mcp#where-the-helper-runs
- **Environment**: a plugin server gets the "same environment variables as manually configured servers" (it inherits the user's shell env), plus ROOT, DATA, PROJECT_DIR and `CLAUDE_CODE_SESSION_ID`. `CLAUDE_CODE_MCP_ALLOWLIST_ENV=1` limits it to "a safe baseline environment plus the server's configured `env`". `${user_config.KEY}` works in `env`. `CLAUDE_CODE_MESSAGING_SOCKET` is documented for hooks and Bash only; for MCP it is **UNCONFIRMED**. [D]/mcp#plugin-provided-mcp-servers · [D]/env-vars
- **Shutdown** (macOS/Linux): "`SIGINT`, then `SIGTERM` if the process is still running 100 milliseconds later, then `SIGKILL` after a further 400 milliseconds". Save state fast. [D]/mcp#how-claude-code-stops-a-stdio-server
- **Timeouts**:
  - `MCP_TIMEOUT`: server startup, default 30000 ms.
  - Stdio servers connect 3 at a time (`MCP_SERVER_CONNECTION_BATCH_SIZE`).
  - `MCP_TOOL_TIMEOUT` defaults to about 28 h. A per-server `timeout` (≥1000) overrides it. Stdio servers have no per-request timer.
  - Idle limit: 30 min for stdio (`CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`).
  - A call running past 2 min in the main conversation "moves to a background task" (`CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS`).
  - [D]/mcp#time-limits-on-mcp-tool-calls · [D]/mcp#automatic-backgrounding-of-long-tool-calls
- **Failure** (interactive): whether the process exits mid-session or never connects, "Claude Code marks the server as failed. To start it again, select **Reconnect**". There is **no auto-restart**. In `-p`, a server that exited restarts on the next tool call.
  - A plugin stdio server that failed is skipped for 15 min, also in new sessions: "Skipping connection (recent failure cached…)". Editing `command`, `args` or `env` retries it. v2.1.345 fixed a case where the skip lingered after a corrected config.
  - With tool search on, Claude is told which server failed and why.
  - [D]/mcp#stdio-servers-that-exit-or-fail-to-start · [D]/errors#skipping-connection-recent-failure-cached-retries-automatically-in-15-min-or-edit-the-plugin-config-to-retry-now
- **`list_changed`**: "In an interactive terminal session, Claude Code fetches the updated list from that server". In `-p` and the SDK only the tool list refreshes. Whether a mid-session tool-list change costs the prompt cache is **UNCONFIRMED** for MCP; mods must pass `breakPromptCache: true` to change the tool list. [D]/mcp#dynamic-tool-updates · [D]/plugins/mods/reference#send-a-changed-tool-list
- **Server `instructions`**: supported. "Only tool names and server instructions load at session start". Instructions are cut at 4,096 chars, as are upfront tool descriptions; a deferred tool's description is cut at 16,384. Change both with `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH` (v2.1.280+). Put key words first. [D]/mcp#tool-search-for-mcp-server-authors
- **Tool search and deferral** are on by default: MCP tool definitions are deferred, and Claude sees names only until it runs `ToolSearch`.
  - Per tool: `_meta["anthropic/alwaysLoad"]: true` in `tools/list` loads that tool upfront.
  - Per server: config `alwaysLoad: true` exempts the server.
  - `alwaysLoad: false` in config defers every tool (v2.1.287+).
  - A tool that sets its own `false` stays deferred even when its plugin server is `alwaysLoad: true` (v2.1.285+).
  - `ENABLE_TOOL_SEARCH=false|auto|auto:N` changes the mode.
  - [D]/mcp#mark-a-tool-to-load-upfront-or-stay-deferred · [D]/mcp#exempt-a-server-from-deferral
- **Output limits**:
  - `MAX_MCP_OUTPUT_TOKENS` defaults to 25,000. A warning shows past 10,000 tokens.
  - A text result over 50,000 chars "saves … to a file" and Claude gets the path. `_meta["anthropic/maxResultSizeChars"]` raises this to at most 500,000.
  - `isError` text over ~11,000 chars keeps only its first and last 5,000.
  - Hook-side: an `mcp_tool` hook answer over 16 MiB fails.
  - [D]/mcp#mcp-output-limits-and-warnings
- **Other `tools/list` `_meta` keys and annotations**:
  - `anthropic/requiresUserInteraction: true`: the user is prompted on every call, "even in `acceptEdits`, `auto`, and `bypassPermissions`".
  - `readOnlyHint`: the call runs in parallel with other read-only calls and can be retried.
  - `idempotentHint`: the call can be retried.
  - `_meta.ui.visibility` without `"model"`: the tool isn't given to Claude.
  - [D]/mcp#require-approval-for-a-specific-tool · [D]/mcp#tool-availability
- **Policy**: `allowedMcpServers` (`serverName` | `serverCommand` | `serverUrl`) also gates plugin servers. "Once the allowlist contains any `serverCommand` entry, a stdio server must match a `serverCommand` entry". `claude mcp get` redacts a plugin stdio server's env (`NAME=[REDACTED]`). [D]/settings-reference#allowedmcpservers

## 3. Plugin monitors (`experimental.monitors`)

- **Fields** (strict object):
  - `name`: "unique within the plugin".
  - `command`: "Shell command Claude Code runs as a persistent background process in the session working directory".
  - `description`: "shown in the task panel and notification summaries".
  - `when`: `"always"` (default) "starts at session start and on plugin reload"; `"on-skill-invoke:<skill>"` "starts the first time that skill runs".
  - Location: `monitors/monitors.json`, or `experimental.monitors` as a path or an inline array. A top-level `monitors` key still loads, with a warning.
  - [D]/plugins/manifest-reference#monitors
- **Semantics**: "What it prints reaches Claude as notifications, so Claude can react to a log or a status change without being asked to watch it." The command runs in a shell in the session's cwd, "with your full user permissions and outside the sandbox". [D]/plugins/components#monitors
- **Restrictions**:
  - "plugin monitors don't start in non-interactive mode with the `-p` flag".
  - `${user_config.*}` → the monitor doesn't start (an error names it). No `CLAUDE_PLUGIN_OPTION_*` either.
  - Path vars are substituted but *not exported*, so quote `"${CLAUDE_PLUGIN_ROOT}"`.
  - On Bedrock, Vertex or Foundry, or with telemetry or nonessential traffic off, monitors need v2.1.310+.
  - [D]/plugins/components#monitors
- **Where monitors don't load**: monitors of a repo-embedded plugin (`<repo>/.claude/skills/<name>/`) "do not load". `allowManagedHooksOnly` blocks a plugin's monitors unless the plugin is force-enabled (v2.1.310+). [D]/plugins/loading#trust-check-and-component-limits-for-repository-plugins · [D]/settings-reference#what-runs-under-allowmanagedhooksonly
- **Lifecycle**:
  - A monitor runs until the session ends.
  - "if you disable a plugin mid-session, Claude Code doesn't stop monitors that are already running".
  - After a copied plugin updates, monitors keep the old path: "Monitors require a session restart".
  - Since v2.1.317, exit skips the "Background work is running" prompt for plugin monitors.
  - **UNCONFIRMED**: whether a monitor restarts after it crashes or exits (nothing documented; assume no), whether `/reload-plugins` starts a duplicate of a running `always` monitor, and what `/clear` does to it.
  - [D]/plugins/components#monitors · [D]/plugins/loading#when-auto-update-runs · [D]/changelog
- **stdout → what Claude sees**: the plugin docs don't say whether each line is its own notification or lines are batched → **UNCONFIRMED**. For the Monitor tool (same machinery?), "each stdout line is an event". Since v2.1.274 "a script's final output and its exit now arrive as one notification instead of two", so some coalescing exists. **UNCONFIRMED**: size or rate limits per line, and behavior mid-turn. (For channels, "If several notifications arrive while Claude is busy, they're delivered together on the next turn".) [D]/agent-sdk/typescript#monitor · [D]/changelog
- **Waking an idle session**: not stated explicitly for monitors → **UNCONFIRMED, test early**. Supporting evidence:
  - A task-notification origin is a "Synthetic turn injected for a delivery that arrives without a fresh user prompt, such as a finished background task".
  - The Stop-hook docs describe a "session is paused waiting for background work to wake it back up".
  - CC "prepends a notice to task notifications … saying that they're automated events".
  - [D]/agent-sdk/typescript#sdkmessageorigin · [D]/hooks#stop-input
- **History**: plugin monitors were added in v2.1.105 as a top-level `monitors` key and moved under `experimental` in v2.1.129. "Fixed session title being derived from plugin monitor notifications" (v2.1.141). [D]/changelog

## 4. Built-in Monitor tool (model-invoked)

- **Input** `{description, timeout_ms, command | ws{url, protocols}}`. `command`: "emits one event per stdout line". `ws`: one event per text frame; binary frames become a placeholder, and a message over 1 MiB ends the watch. It returns `{taskId, timeoutMs}`, and `TaskStop` cancels it. [D]/agent-sdk/typescript#monitor · [D]/tools-reference#websocket-source
- **Always has a deadline**: "5 minutes by default, at most 30 minutes, and at most 10 minutes" in a single-prompt `-p` run. "At the deadline the watch ends. Claude gets one notice, so it can start the watch again". The no-timeout `persistent` option was removed in v2.1.271. [D]/tools-reference#monitor-tool · [D]/changelog
- **Permissions and platform**: it uses "the same permission rules as Bash". A bare `Bash` deny rule means "Claude doesn't have the Monitor tool". On Windows it needs Git Bash. In `-p`, the run waits for an armed watch to fire or time out. [D]/tools-reference#monitor-tool · [D]/headless
- **Waking an idle session**: not stated in the docs. Watches are background tasks (`task_type` `local_bash`, reported through task notifications), so presumably the same mechanism as §3 → **UNCONFIRMED**. Its deadline makes it unsuitable as a permanent listener unless Claude re-arms it.

## 5. `userConfig`

- **Option fields**: `type` (`string|number|boolean|directory|file`), `title`, `description` (those three are required), plus `required`, `default`, `options` (v2.1.271+; older versions can't load the plugin at all), `multiple`, `sensitive`, `min`/`max`. Keys are `[A-Za-z_][A-Za-z0-9_]*`. Each option is also a `/config` row (v2.1.269+), except sensitive options and multiple lists. [D]/plugins/manifest-reference#user-configuration
- **When the dialog opens**: on `/plugin install` when a required option has no default, on enabling the plugin from `/plugin`, and on `/plugin configure <plugin>@<mkt>`. "`claude plugin install` … never prompts": use `--config KEY=VALUE` or `claude plugin configure <id> --values-stdin` instead, which prints "Configuration saved. Restart Claude Code to apply it." [D]/plugins/components#when-the-configuration-dialog-appears · [D]/plugins/cli-reference#plugin-configure
- **Storage**: non-sensitive values go under `pluginConfigs["<id>"].options` in **user** settings. Project and local entries are ignored ("a cloned repository must not be able to supply them", v2.1.207). Sensitive values go in "the macOS Keychain …, falling back to `~/.claude/.credentials.json`". [D]/settings-reference#pluginconfigs
- **How values reach components**:
  - `${user_config.KEY}` is substituted in MCP and LSP config (`command`/`args`/`env`), exec-form hook `args`, and skill/agent content. In skill and agent content a sensitive value becomes a placeholder.
  - `CLAUDE_PLUGIN_OPTION_<KEY>` is exported to hooks only.
  - Shell-form hooks, monitors and `headersHelper` reject `${user_config.*}`.
  - [D]/plugins/manifest-reference#reference-a-saved-value

## 6. Loading and enablement

- **`--plugin-dir <dir|.zip>`** (repeatable) loads a plugin for one session as `<name>@inline` (scope `session`), in place. `/reload-plugins` picks up edits.
  - A folder of plugins loads too (v2.1.265+).
  - `CLAUDE_CODE_PLUGIN_DIRS` takes absolute paths (v2.1.280+) and can't be set from project settings.
  - The session-only copy "replaces a same-named installed marketplace plugin" silently.
  - `"<name>@inline": false` disables it. Managed `disableSideloadFlags` can block the flags.
  - [D]/plugins/create#load-a-plugin-for-one-session · [D]/plugins/loading#name-conflicts
- **Local marketplace**: a directory holding `.claude-plugin/marketplace.json` with `{name, owner{name}, plugins:[{name, source:"./plugins/x"}]}`.
  - `claude plugin marketplace add ./dir` records it as `directory` in user `extraKnownMarketplaces`. Then run `claude plugin install x@mkt [--scope user|project|local]` (default `user`).
  - A relative-path plugin in a local marketplace "loads in place …; edits … take effect at the next session start or `/reload-plugins`, without a version bump". No dependency install, and no refresh before install.
  - [D]/plugins/create-marketplace#create-a-marketplace · [D]/plugins/loading#in-place-and-copied-plugins
- **Project scope**: `--scope project` writes `enabledPlugins` into the committed `.claude/settings.json`. That "doesn't download it" for collaborators: each one adds the marketplace and installs (otherwise "isn't installed here"). A repo's `extraKnownMarketplaces` is honored only after workspace trust. [D]/plugins/install#choose-an-install-scope · [D]/plugins/loading#enabled-in-project-settings-but-not-installed
- **Precedence** (per plugin id, lowest to highest): `--add-dir` < user < project < local < `--settings` flag < managed. Opt out of a project-enabled plugin locally with `false` in `.claude/settings.local.json`. [D]/plugins/loading#find-where-a-plugin-is-enabled
- **Enabled only in some repos**: yes. Two options:
  - Ship `defaultEnabled: false` ("Whether the plugin starts enabled when the user hasn't set it") and set `true` in the chosen repos' `.claude/settings.json` or `.local.json`.
  - Install with `--scope local/project`; `installed_plugins.json` records `projectPath`.
  - Once an `enabledPlugins` entry is written, it persists across updates.
  - [D]/plugins/manifest-reference#defaultenabled · [D]/plugins/cli-reference#plugin-list
- **Repo-embedded plugin** `<repo>/.claude/skills/<name>/.claude-plugin/plugin.json` → `<name>@skills-dir`.
  - Loads only after workspace trust, and only from the primary working dir (no parent search).
  - Its MCP servers get per-server approval; `.mcpb` bundles are skipped.
  - Its monitors don't load.
  - `claude plugin init <name>` scaffolds the same layout in `~/.claude/skills/`.
  - [D]/plugins/loading#plugins-shared-through-a-repository
- **Validation**: `claude plugin validate <path> [--strict] [--json]` (exit codes 0/1/2; MCP entry checks v2.1.281+). Also `/plugin validate <path>` in a session, `claude plugin details <name>` (inventory plus "Projected token cost"), and `claude plugin list --json` (`mcpServerNamespace` v2.1.335+). [D]/plugins/cli-reference#plugin-validate
- **`-p` runs**: `/plugin` isn't available in `-p`, but installed plugins load. `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1` waits for background installs. [D]/plugins/install#jetbrains-non-interactive-runs-and-the-agent-sdk

## 7. Hiding a tool from the model while keeping it callable

- **Deny rules**: a bare-name deny rule "removes the tool from Claude's context entirely, so Claude never sees it". A scoped rule only blocks matching calls. Settings skip any `mcp__` rule written with parentheses. [D]/permissions#manage-permissions · [D]/permissions#match-by-input-parameter
- **PreToolUse hooks**: their decisions "don't bypass permission rules"; deny and ask rules still apply. [D]/permissions#precedence-among-rules-hooks-and-mods
- **`mcp_tool` hooks**: fields `server` (`plugin:<p>:<s>`), `tool`, `input` (with `${tool_input.x}` substitution), `onFailure` (v2.1.328+).
  - They're skipped on `SessionStart` at launch and on `Setup` ("no MCP client context"); they do run on a later `SessionStart` after `/clear` or compaction.
  - On blocking events they wait up to `MCP_TIMEOUT` for a server that is still connecting.
  - To return a decision, the tool should send "a single text content item containing only a JSON output object".
  - **UNCONFIRMED**: whether permission deny rules or the model-visibility filter apply to `mcp_tool` hook calls (the docs are silent), and whether a hook can call a tool that is absent from `tools/list` (silent; at protocol level a server may serve `tools/call` for unlisted names).
  - [D]/hooks#mcp-tool-hook-fields
- **Documented hidden-but-callable path: MCP Apps visibility plus mods.**
  - A tool whose `_meta.ui.visibility` omits `"model"` is not given to Claude.
  - Mods `$.mcp.call(…, { asApp: true })` (v2.1.353) calls "MCP tools marked app-only (`_meta.ui.visibility: ["app"]`), which stay hidden from the model".
  - `$.mcp.call` "Calls a tool on a connected MCP server, with no permission prompt".
  - A mod's `tool.offer` hook can drop a tool from the main tool list (`isOffered`, v2.1.331+, breaks the prompt cache).
  - [D]/mcp#tool-availability · [D]/changelog · [D]/plugins/mods/admin · [D]/plugins/mods/reference#send-a-changed-tool-list

## 8. Skills and commands in plugins

- **Names**: `skills/review/SKILL.md` → `/<plugin>:review`. Frontmatter `name` "replaces the last segment and the plugin prefix stays". The bare `/review` also works "unless another command already uses that name". `commands/db/migrate.md` → `/<plugin>:db:migrate`. A plugin-root `SKILL.md` should set `name`. Agents are `<plugin>:<name>`. [D]/skills#how-a-skill-gets-its-command-name · [D]/plugins/components#commands
- **Frontmatter**: `name`, `description` (combined with `when_to_use`, "truncated at 1,536 characters"), `when_to_use`, `argument-hint`, `arguments`, `disable-model-invocation`, `user-invocable`, `allowed-tools`, `disallowed-tools`, `model`, `effort`, `context: fork`, `agent`, `background`, `hooks`, `paths`, `shell`, `metadata`, `license`, `compatibility`. Command files take the same fields except `name` and `paths`. Unknown fields are ignored silently. [D]/skills#frontmatter-reference
- **`disable-model-invocation: true`**: "Description not in context"; Claude can't invoke the skill unless the user's message names `/skill`. `user-invocable: false` hides it from the `/` menu. [D]/skills#control-who-invokes-a-skill
- **`allowed-tools`**: pre-approves tools after invocation, and "the grant clears when you send a message after the turn that invokes the skill ends". `${CLAUDE_PLUGIN_ROOT}` is substituted inside its Bash rules. For plugin MCP tools, list the full `mcp__plugin_…` names. [D]/skills#pre-approve-tools-for-a-skill
- **Arguments**: `$ARGUMENTS`, `$ARGUMENTS[N]`, `$N`, and `$name` (from `arguments`), with shell-style quoting. If no placeholder is present, the text is appended as `ARGUMENTS: <value>`. Also available: `${CLAUDE_SESSION_ID}`, `${CLAUDE_SKILL_DIR}`, `${CLAUDE_PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_DATA}`, and `` !`cmd` `` injection. [D]/skills#available-string-substitutions
- **Size**: "Keep `SKILL.md` under 500 lines". After compaction each invoked skill is re-attached with its first 5,000 tokens, within a 25,000-token total. The description listing budget is 1% of context. MCP prompts appear as `/server:prompt (MCP)`. [D]/skills#skill-content-lifecycle · [D]/mcp#use-mcp-prompts-as-commands

## 9. Other ways to push into or wake a session (details in R1/R3)

- **Cross-session messaging** (v2.1.224+, built in: `ListAgents`/`SendMessage`): "When the receiving session is idle, Claude Code starts a new turn with the message."
  - Inbox socket: `CLAUDE_CODE_MESSAGING_SOCKET`, plus `CLAUDE_CODE_MESSAGING_TOKEN`, exported to hooks and Bash. An auth line `{"type":"auth","token":…}` is optional on macOS/Linux.
  - Messages are plain text, capped at about 1M chars; at most 50 are queued; `crossSessionInbound` is `accept|hold|refuse`.
  - Wire format past the auth line: **UNCONFIRMED**.
  - [D]/cross-session-messaging#message-delivery · [D]/cross-session-messaging#the-sessions-inbox-socket
- **Hooks**: an `asyncRewake` hook "wakes an idle session immediately" on exit 2; consecutive wakes are capped at 8. **Mods**: `$.prompt.submit({text})` "waits until the session is idle and then starts a new turn", and `$.session.send` sends to another session. [D]/hooks#run-hooks-in-the-background · [D]/plugins/mods/api#start-a-turn-from-a-background-job
- **Channels**: MCP `notifications/claude/channel` (research preview). They need `--channels` and an allowlist, or `--dangerously-load-development-channels`, and don't work in `-p`. [D]/channels-reference#notification-format

## Implications for AgentRoom

1. **Names**: plugin name, server key and tool names must stay short and `[A-Za-z0-9_-]`. Tools become `mcp__plugin_<plugin>_<server>__<tool>` (≤128 chars); hooks and `allowed-tools` must use these full names, and the `mcp_tool` `server` field uses `plugin:<plugin>:<server>`.
2. **Server lifetime**: there is one local-agent process per CC process. It isn't respawned on `/clear`, so its `CLAUDE_CODE_SESSION_ID` goes stale. Track the live session ID through hooks (`SessionStart` source=`clear`/`resume`) and pass it to the server, for example with a hook that calls a tool.
3. **No auto-restart**: a crashed stdio server stays failed until the user reconnects in `/mcp`, and a plugin server failure is cached for 15 min. The server must not exit on recoverable errors, must start fast (under 30 s `MCP_TIMEOUT`), and should keep state in `${CLAUDE_PLUGIN_DATA}` so it can resume.
4. **Shutdown**: the server has about 100 ms between SIGINT and SIGTERM, so make the shutdown path near-instant (flush state, release locks or ports).
5. **Working directory**: the server's cwd is UNCONFIRMED. Resolve the project from `CLAUDE_PROJECT_DIR` (exported to plugin stdio servers) and/or MCP `roots/list`, never from cwd.
6. **Tool loading**: tools are deferred by default. Put critical guidance in server `instructions` (≤4,096 chars; they load at session start) and mark the 1–3 core tools `_meta["anthropic/alwaysLoad"]: true`.
7. **Result size**: keep tool results under 50,000 chars (otherwise they are written to a file), or set `anthropic/maxResultSizeChars`. Paginate.
8. **Monitors**: a plugin monitor is the documented way to push events from a process into Claude. It is interactive-only (not `-p`), not in repo-embedded plugins, has no userConfig, gets no env vars, and needs a session restart after an update. Whether it wakes an idle session and how lines are batched are UNCONFIRMED, so spike-test both on v2.1.353 before relying on them.
9. **Monitor command**: the monitor command should be a thin client, for example one that tails a FIFO, socket or file the local agent writes, with one compact line per event. Treat its stdout as model input (prompt-injection surface, token cost).
10. **Fallbacks for waking an idle session** (all documented): an `asyncRewake` hook (exit 2), cross-session inbox socket posts from a hook or Bash child, or a mod's `$.prompt.submit`. The built-in Monitor tool caps at 30 min, so it isn't a durable listener.
11. **Hidden tools**: a bare deny rule removes a tool from context, but `mcp_tool` hook behavior with denied or unlisted tools is UNCONFIRMED. The only documented hidden-but-callable path is MCP Apps `visibility: ["app"]` plus a mod `$.mcp.call({asApp:true})` (v2.1.353). Otherwise keep internal RPC off MCP (for example the local socket).
12. **Secrets**: userConfig `sensitive` values reach the MCP server only through `${user_config.KEY}` in `env`/`args`. Hooks get `CLAUDE_PLUGIN_OPTION_*`, monitors get nothing. Values are user-scope only, so a repo can't preset them.
13. **Distribution**: develop with `--plugin-dir` (id `agentroom@inline`). For teams, use a local or git marketplace plus `--scope project` and `defaultEnabled: false`, so the plugin is enabled only in chosen repos; each user still installs once. Run `claude plugin validate --strict` in CI.
14. **Reloads**: `/reload-plugins` keeps a server whose config is unchanged, so code edits during development need `/mcp reconnect plugin:agentroom:<server>`. Adding or removing servers mid-session is held behind `--force` because it invalidates the prompt cache.
15. **Overlap with cross-session messaging**: CC already ships same-machine `SendMessage`/`ListAgents` with idle wake-up and inbound controls. AgentRoom should either build on it or clearly differentiate (rooms, persistence, structure), and must respect `crossSessionInbound`.
