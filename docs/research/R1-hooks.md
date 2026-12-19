# R1 — Claude Code hooks: verified facts

- **Sources** (cited below by short prefix):
  - `H` = https://code.claude.com/docs/en/hooks (hooks reference, read in full)
  - `G` = https://code.claude.com/docs/en/hooks-guide (read in full)
  - `T` = https://code.claude.com/docs/en/tools-reference
  - `MCP` = https://code.claude.com/docs/en/mcp · `PC` = https://code.claude.com/docs/en/plugins/components · `ENV` = https://code.claude.com/docs/en/env-vars · `CLI` = https://code.claude.com/docs/en/cli-reference · `SDK` = https://code.claude.com/docs/en/agent-sdk/typescript · `XS` = https://code.claude.com/docs/en/cross-session-messaging · `GL` = https://code.claude.com/docs/en/glossary
  - `BIN` = strings in the installed binary `~/.local/share/claude/versions/2.1.353`. These are not documentation. Treat them as hints to verify.
- **Date read**: 2026-12-19. **Applies to**: Claude Code v2.1.353 (installed). Every version gate below is ≤ v2.1.353, so all of them are met.
- **Unknowns**: anything the docs don't state is marked **UNCONFIRMED**.

## 1. Config schema, locations, matchers

- **Three levels**: event → matcher group → handlers. `{"hooks": {"PreToolUse": [{"matcher": "...", "hooks": [{...handler}]}]}}` [H#configuration].
- **Locations**: user, project, and local settings; managed policy; plugin `hooks/hooks.json`; skill frontmatter; subagent frontmatter [H#hook-locations].
- **Plugin hooks file**: it wraps the event map in a top-level `"hooks"` key and takes an optional `description`. "When a plugin is enabled, its hooks merge with your user and project hooks" [H#reference-scripts-by-path]. A file without the wrapper "fails to load". The manifest `hooks` key loads together with `hooks/hooks.json` [PC#hooks].
- **When plugin hooks register**: "registers them when a session loads the plugin". Also: "If a plugin finishes loading after the session starts, your prompt can reach Claude without the context from that plugin's hooks" [PC#when-plugin-hooks-fire, H#sessionstart].
- **Merging across levels**: entries "merge across settings levels rather than replacing each other". `disableAllHooks` turns them all off. `allowManagedHooksOnly` blocks user, project, local, and plugin hooks [H#hook-locations].
- **Matcher evaluation** [H#matcher-patterns]:
  - `"*"`, `""`, or omitted: match all.
  - Only letters, digits, `_`, `-`, spaces, `,`, `|`: an exact string or a list ("`Edit|Write` and `Edit, Write` each match either tool exactly").
  - Any other character: a JS regex, "unanchored" (`RegExp.prototype.test`), so `Edit.*` also matches `NotebookEdit`. Use `^…$` for a whole-string match.
  - Matchers are "case-sensitive" [G#hook-not-firing].
  - A `matcher` on an event without matcher support "is silently ignored".
- **MCP tool names**: `mcp__<server>__<tool>`. To match a whole server, "The `.*` is required": `mcp__memory` alone matches nothing [H#match-mcp-tools].
- **Plugin MCP tool names**: `mcp__plugin_<plugin-name>_<server-name>__<tool>`. "A matcher written against the bare server key never fires for these tools." Use the same scoped name in `if` [H#match-mcp-tools]. "any character outside `A-Z`, `a-z`, `0-9`, `_`, and `-` is replaced with `_`" [MCP#plugin-provided-mcp-servers].
- **`if` field** [H#common-fields, G#filter-by-tool-name-and-arguments-with-the-if-field]:
  - Takes one permission rule only, with "no `&&`, `||`, or list syntax".
  - "Only evaluated on `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PermissionRequest`, `PermissionDenied`, and `PreSkillShellCommand`. On other events, a hook with `if` set doesn't run."
  - For `Read`, `Edit`, `Write`, and `NotebookEdit`, it matches the file path. "To cover `Edit` and `Write`, use two handlers."
  - It is "best-effort".

## 2. Handler types and fields

- **Five types**: `command`, `http`, `mcp_tool`, `prompt`, `agent`. Agent hooks "are experimental and may change" [H#hook-handler-fields].
- **Common fields** [H#common-fields]: `type`, `if`, `timeout`, `statusMessage`, `once`.
  - `timeout` is "Seconds before canceling".
  - `statusMessage` is a "Custom spinner message displayed while the hook runs".
  - `once`: "Only honored for hooks declared in skill frontmatter; ignored in settings files and agent frontmatter".
- **Default timeouts** [H#timeouts, G#limitations]:
  - `command`, `http`, `mcp_tool`: 600 s. `prompt`: 30 s. `agent`: 60 s (the guide says "or 30 on `UserPromptSubmit`").
  - Event overrides: `UserPromptSubmit`, `Interrupt`, `PreModelSwitch`, `PostModelSwitch` default to 30 s. `MessageDisplay` defaults to 10 s. `SessionEnd` hooks "share a 1.5-second budget".
- **command fields** [H#command-hook-fields]: `command`, `args`, `async`, `asyncRewake`, `shell`, `onFailure`.
  - Exec form: with `args` set, there is no shell. Placeholders are substituted "as plain strings".
  - Shell form: without `args`, it runs with `sh -c` on macOS and Linux.
  - `onFailure` requires v2.1.295+.
- **http fields** [H#http-hook-fields]: `url`, `headers` (with `$VAR` interpolation), `allowedEnvVars` ("Required for any env var interpolation to work"), and `onFailure`. The body is the hook JSON as POST `application/json`.
- **http responses** [H#http-response-handling]:
  - 2xx with an empty body: success.
  - 2xx with plain text, a non-2xx status, or a connection failure: non-blocking error.
- **mcp_tool fields** [H#mcp-tool-hook-fields]: `server`, `tool`, `input`, `onFailure`.
  - `server`: for a plugin-bundled server, "this is the scoped name `plugin:<plugin-name>:<server-name>`, such as `plugin:my-plugin:db`, not the bare server key". Also confirmed in [PC#server-names-tool-names-and-reloads] and [MCP#plugin-provided-mcp-servers].
  - `input`: "String values support `${path}` substitution from the hook's JSON input, such as `"${tool_input.file_path}"`".
  - `onFailure` on mcp_tool requires v2.1.328+ [H#block-the-action-when-a-hook-fails].
  - `async` and `asyncRewake` are **not** mcp_tool fields: async "is only available on `type: "command"` hooks" [H#configure-an-async-hook].
- **`${path}` substitution — UNCONFIRMED parts**:
  - What a missing path yields (empty string, literal text left in place, or an error) isn't documented.
  - Whether a non-string value (object or number) is JSON-stringified or kept typed isn't documented.
  - Whether whole-object references like `"${tool_input}"` work isn't documented.
  - Only string *values* are interpolated; whether keys are isn't documented.
  - BIN only repeats the doc text. BIN also has "An MCP tool hook can't run because the input in its definition is nested more than [N] levels deep" (the N is UNCONFIRMED).
- **How the mcp_tool result is read** [H#mcp-tool-hook-fields]:
  - "have the MCP tool return a single text content item containing only a JSON output object".
  - `isError: true` is a "non-blocking error and execution continues" unless `onFailure: "block"` is set.
  - An oversized or unreadable answer gives "no verdict". On `PreToolUse`, "Claude Code refuses the tool call the hook was checking"; on other events it is non-blocking.
  - Whether a plain-text (non-JSON) result is injected as context the way command stdout is: UNCONFIRMED.
- **mcp_tool when the server is connecting or down** [H#when-the-server-is-still-connecting]:
  - On events that can block or change the result (`PreToolUse`, `Stop`), Claude Code "waits for a connecting server … for at most `MCP_TIMEOUT` and within the hook's own `timeout`".
  - "On observational events, such as `Notification` or `SessionEnd`, it doesn't wait."
  - "If the server isn't connected at that point, the hook fails". It never starts OAuth.
  - `MCP_TIMEOUT` default is "30000, or 30 seconds" (server startup) [ENV].
- **mcp_tool counts as failed** when "server isn't connected, or its tool returns an error". With `"block"` on events such as `PreToolUse` or `UserPromptSubmit`, "a non-empty answer also counts unless it's `{}` or JSON that sets a hook output field other than `reason`" [H#block-the-action-when-a-hook-fails].
- **Events that skip mcp_tool** [H#events-that-fire-before-mcp-servers-are-available]:
  - "`SessionStart` at launch, including with `--continue` or `--resume`, and every `Setup` event fire before the session's MCP servers are available to hooks". These hooks are skipped. The debug log records "`mcp_tool hooks are not available for the 'SessionStart' hook event (no MCP client context)`".
  - "When `SessionStart` fires again later in the session, after `/clear` or a compaction, its `mcp_tool` hooks run."
  - By matcher: `startup` → skipped. `resume` at launch → skipped. `clear` and `compact` → run. In-session `/resume`, `fork` from `--fork-session` at launch, and mid-session `/branch` or `/fork`: UNCONFIRMED. A `--fork-session` launch is probably skipped because it fires "at launch".
  - SessionStart "Only `type: "command"` and `type: "mcp_tool"` hooks are supported". Setup supports `command` only [H#sessionstart, H#prompt-based-hooks].
- **mcp_tool and permissions (BIN, UNCONFIRMED)**: BIN contains "[tool] needs a person's approval, which a hook's call can't ask for, so this hook gave no verdict. Where that tool can be set to always allow, that lets the hook run". It also contains a cloud-only message: "a hook's call skips the permission check". Check by experiment whether the plugin's own tool needs an allow rule.
- **prompt and agent hooks** [H#prompt-hook-configuration, H#agent-based-hooks]:
  - Fields: `prompt` (with `$ARGUMENTS`), `model`, `timeout`, and `continueOnBlock` (prompt only).
  - Response: `{"ok", "reason", "impossible"}`.
  - Agents get "up to 50 turns" and run in `dontAsk` mode.
  - Supported events: all five types on PreToolUse, PostToolUse, PostToolUseFailure, PostToolBatch, Stop, SubagentStop, UserPromptSubmit, UserPromptExpansion, Task*, TeammateIdle, PermissionDenied. Not on Notification, SessionEnd, FileChanged, CwdChanged, Pre/PostCompact, Interrupt, etc. [H#prompt-based-hooks].

## 3. async / asyncRewake

- **async**: "runs in the background without blocking. Ignored on `Interrupt`". It "can't block or control Claude's behavior: response fields like `decision`, `permissionDecision`, and `continue` have no effect" [H#command-hook-fields, H#run-hooks-in-the-background].
- **asyncRewake**: "runs in the background and wakes Claude on exit code 2. The hook's stderr, or stdout if stderr is empty, is shown to Claude as a system reminder". It is "Ignored on `Interrupt`" [H#command-hook-fields]. BIN: "Implies async."
- **Timeouts**: "Once an async hook is running in the background, Claude Code doesn't enforce `timeout` on it. Claude Code still enforces `timeout` on a hook you run with `asyncRewake`" [H#configure-an-async-hook].
- **Plain async delivery**: "After the background process exits, Claude Code delivers the `additionalContext` and `systemMessage` fields … to Claude on the next conversation turn … neither field is shown to you" [H#how-async-hooks-execute].
- **JSON format**: the JSON must be alone on stdout or on its own line. Multi-line JSON requires v2.1.295+. Fields with the wrong type are dropped with a `--debug` warning [H#how-async-hooks-execute].
- **Idle sessions**: "If the session is idle, an async hook's JSON response waits until the next user interaction. An `asyncRewake` hook that exits with code 2 wakes an idle session immediately." Also: "Each execution creates a separate background process" [H#limitations].
- **`-p` mode**: "Claude Code kills any async hook still running at teardown and finalizes it with outcome `cancelled`". "delivers an async hook's results only while the session runs" [H#configure-an-async-hook].
- **Visibility**: "Async hook completion notifications are suppressed by default". Use `Ctrl+O` or `--verbose` to see them [H#how-async-hooks-execute].
- **Not available from background hooks**: `onFailure`, `terminalSequence`, and `classifierContext` [H#block-the-action-when-a-hook-fails, H#emit-terminal-notifications, H#annotate-a-result-for-the-auto-mode-classifier].
- **Internal fields (BIN, undocumented)**: "@internal Custom prefix for the system-reminder shown to the model when an asyncRewake hook exits with code 2" and "@internal One-line summary shown to the user in the terminal … Defaults to "Stop hook feedback"". BIN also has "started no turn: hook wake limit reached", so a wake limit exists; its value is UNCONFIRMED.
- **UNCONFIRMED**:
  - What happens to a still-running async or asyncRewake hook when a new turn starts (it probably keeps running).
  - Whether interactive sessions kill async hooks at exit or `/clear`.
  - Whether asyncRewake needs interactive mode. The docs only cover `-p` teardown.

## 4. Events (fire point · matcher · input · output)

- **SessionStart**: fires when a session "begins or resumes" [H#sessionstart].
  - Matchers: `startup`, `resume` (`--resume`, `--continue`, `/resume`), `clear`, `compact`, `fork`.
  - Input: `source`, plus optional `model`, `agent_type`, `session_title`. On resume or fork (v2.1.251+): `seconds_since_last_response`, `context_tokens`, `prompt_cache_likely_expired`, `estimated_cache_write_usd`.
  - Output: `additionalContext`, `initialUserMessage` (only in `-p`/SDK), `sessionTitle`, `watchPaths`, `reloadSkills`. Plain-text stdout is added as context. No blocking: exit 2 "Shows stderr to user only".
  - "Claude Code sends your prompt once the synchronous SessionStart hooks finish".
- **UserPromptSubmit**: no matcher [H#userpromptsubmit].
  - It also fires on scheduled-task or `/loop` fires, on a background subagent "reporting back", and on "A message another session sends".
  - Default timeout 30 s. On timeout, output "is discarded. The prompt still reaches Claude without that context".
  - Input: `prompt`, `session_title`, and `attachments` (v2.1.348+).
  - Output: `decision:"block"`, `reason` (shown to the user, "Not added to context"), `additionalContext`, `sessionTitle`, `suppressOriginalPrompt`.
  - "Neither channel produces a visible transcript entry. Plain stdout and the `additionalContext` value are each injected as a system reminder that starts with the hook's name".
- **PreToolUse**: matcher is the tool name; it doesn't fire for `EndConversation`, `@` mentions, or skill-injected commands [H#pretooluse].
  - Input: `tool_name`, `tool_input`, `tool_use_id`. For MCP tools, also `mcp_server` `{name, source}`, where `source` is e.g. `plugin` (v2.1.274+). "Base trust decisions on `source`" [H#pretooluse-input].
  - Output in `hookSpecificOutput` [H#pretooluse-decision-control]:
    - `permissionDecision`: `allow`, `deny`, `ask`, or `defer`. `defer` "requires non-interactive mode"; in interactive mode it goes through the normal flow.
    - `permissionDecisionReason`: "For `"deny"`, shown to Claude".
    - `updatedInput`: "Replaces the entire input object".
    - `additionalContext`.
  - Precedence across hooks: "`deny` > `defer` > `ask` > `allow`".
  - "Deny and ask rules … are still evaluated regardless of what the hook returns".
  - A `deny` blocks "even in `bypassPermissions` mode" [G#hooks-and-permission-modes].
  - Top-level `decision`/`reason` "are deprecated for this event".
- **PostToolUse**: runs "after a tool completes successfully"; matcher is the tool name [H#posttooluse].
  - Input adds `tool_response` and `duration_ms`.
  - Output: `decision:"block"` (adds `reason` next to the result), `additionalContext`, `updatedToolOutput`, `classifierContext` (v2.1.236+). Exit 2 shows stderr to Claude.
  - It doesn't run "when a `Bash` command or a process outside Claude Code rewrites the same file".
- **PostToolBatch**: "Runs once after every tool call in a batch has resolved, before Claude Code sends the next request". No matcher. Input `tool_calls[]`, where `tool_response` is the serialized model-visible content. `additionalContext` is "injected once before the next model call". `block` or `continue:false` stops the loop [H#posttoolbatch].
- **Stop**: "Does not run if the stoppage occurred due to a user interrupt"; API errors fire `StopFailure` instead [H#stop].
  - Input: `stop_hook_active`, `last_assistant_message`, `background_tasks[]`, `session_crons[]`.
  - Output: `decision:"block"` + `reason`, or `hookSpecificOutput.additionalContext` ("Non-error feedback … The conversation continues"; the user sees `Stop hook says: …`).
  - Loop cap: "after stop hooks have continued the turn eight times in a row, Claude Code overrides the next block". The count resets on a tool call. Change it with `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`.
  - Structured-output turns can't be continued.
- **SessionEnd** [H#sessionend]:
  - Matchers and `reason`: `clear`, `resume`, `logout`, `prompt_input_exit`, `other`.
  - JSON output is discarded and nothing can block it.
  - "default timeout of 1.5 seconds … when you exit, run `/clear`, or switch sessions with interactive `/resume`".
  - A per-hook `timeout` raises the budget "up to 60 seconds", but "Timeouts set on plugin-provided hooks don't raise the budget".
  - `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS` overrides the budget; v2.1.268+ applies it per hook too.
- **Notification** [H#notification]:
  - Matcher values: `permission_prompt` (~6 s), `idle_prompt` ("about 60 seconds" after Claude finishes, with no typing and no background agent running), `auth_*`, `elicitation_*`, `agent_needs_input`, `agent_completed`, `quota_auto_resume_*`, `plugin_notification`.
  - Input: `message`, `title`, `notification_type`.
  - It "can't block". `systemMessage` and `continue` are discarded; `terminalSequence` is kept.
- **FileChanged** [H#filechanged]:
  - The matcher "is split on `|` and each segment is registered as a literal filename in the working directory". A second filter step uses the basename.
  - `watchPaths` (absolute paths) can come from SessionStart, CwdChanged, or FileChanged.
  - It detects changes "with a filesystem watcher … no matter what changed the file".
  - Input: `file_path` (absolute) and `event` (`change`, `add`, `unlink`).
  - No decision control. `systemMessage` appears as a "brief terminal notification".
  - It has `CLAUDE_ENV_FILE`.
- **CwdChanged**: no matcher. Input `old_cwd` and `new_cwd`. Output `watchPaths` and `systemMessage`. Can't block. Has `CLAUDE_ENV_FILE` [H#cwdchanged].
- **PreCompact and PostCompact** [H#precompact, H#postcompact]:
  - Matcher: `manual` or `auto`.
  - PreCompact input: `trigger`, `custom_instructions`. Exit 2 or `decision:"block"` blocks compaction. Its exit-0 stdout becomes compaction-summary instructions, capped at 10,000 chars.
  - PostCompact input: `compact_summary`. No decision control.
  - Both discard `systemMessage` and `continue`.
  - `SessionStart` with `compact` fires after compaction [G#re-inject-context-after-compaction].
- **Interrupt** (v2.1.335+) [H#interrupt]:
  - Matcher is `source`: `user`, `session`, or `system`. Input also has `reason` (`stop`, `permission_denied`, `rewind`, `other`) and `via` (`terminal`, `client`).
  - Output and exit code are ignored except `terminalSequence`. Default timeout 30 s.
  - It doesn't run "while Claude Code is exiting".
- **Others** (exist; no detail needed here): Setup, InstructionsLoaded, UserPromptExpansion, PreSkillShellCommand, MessageDisplay, PermissionRequest, PermissionDenied, PostToolUseFailure, SubagentStart/Stop, TaskCreated/Completed, StopFailure, TeammateIdle, ConfigChange, DirectoryAdded, WorktreeCreate/Remove, Pre/PostModelSwitch, Elicitation/ElicitationResult [H#hook-lifecycle].

## 5. Output fields: presentation, caps, transcript

- **Universal fields** [H#json-output]:
  - `continue` (default `true`): `false` "ends its turn". It "doesn't block a `PreToolUse` tool call".
  - `stopReason`: shown to the user and "stays in the conversation".
  - `suppressOutput`: "Has no effect".
  - `systemMessage`: a "Warning message shown to the user".
  - `terminalSequence`: OSC allowlist; interactive mode only.
- **Size cap**: "`additionalContext`, `systemMessage`, and `initialUserMessage` strings, and its plain stdout, are capped at 10,000 characters", measured per field and per hook. Over the cap, the text is saved to a file and replaced by "the file path and a preview of up to the first 2,000 characters". "Claude Code doesn't ask Claude to read the file" [H#json-output].
- **How additionalContext is presented** [H#add-context-for-claude]:
  - "Claude Code wraps the string in a system reminder and inserts it into the conversation at the point where the hook fired … it doesn't appear as a chat message in the interface."
  - A system reminder is wrapped in `<system-reminder>` tags inside a user message [GL#system-reminder].
  - Literal `<system-reminder>` tags in the string get `<` escaped to `&lt;`.
  - When several hooks return it, "Claude receives all of the values".
- **Where additionalContext lands**: SessionStart and SubagentStart at the conversation start. UserPromptSubmit and UserPromptExpansion with the prompt. Pre/PostToolUse, PostToolUseFailure, and PostToolBatch "next to the tool result". Stop and SubagentStop at turn end, and the conversation continues. PostModelSwitch with the next request [H#add-context-for-claude].
- **Must be nested**: `additionalContext` must sit inside `hookSpecificOutput`. "if you place it at the top level … Claude Code silently ignores it" [G#structured-json-output]. Debug log: "Hook JSON output had unrecognized keys" [G#fields-at-the-wrong-level].
- **Phrasing**: "Write the text as factual statements … Text framed as out-of-band system commands can trigger Claude's prompt-injection defenses" [H#add-context-for-claude].
- **Resume**: injected text "is saved in the session transcript". On resume, mid-session context is replayed, not re-run, so values "become stale". SessionStart re-runs on resume [H#add-context-for-claude].
- **Empty output**: "Exit code 0 with no output means the hook has no decision to report" [H#how-a-hook-resolves]. "When the hook succeeds, Claude Code shows nothing in the conversation" [G#auto-format-code-after-edits]. A context-free reminder being injected anyway is not documented. For an mcp_tool returning `{}` this is UNCONFIRMED but very likely the same.
- **stdout must be pure JSON**: "Print nothing but the JSON object to stdout". Profile echoes break parsing; the debug log then shows "Hook output does not start with {" [H#json-output, G#shell-profile-output-before-the-json].
- **Events that discard output**: `systemMessage` and `continue` are discarded by Notification, SessionEnd, Setup, InstructionsLoaded, Pre/PostCompact, ConfigChange, MessageDisplay, Worktree*, and Elicitation*. CwdChanged and FileChanged show `systemMessage` as a terminal notification only [H, per event].

## 6. Common input fields and session identity

- **Common fields** [H#common-input-fields]:
  - `session_id`, `transcript_path`, `cwd`, `hook_event_name`.
  - `prompt_id`: "Absent until the first user input".
  - `scratchpad_dir`: v2.1.257+; may be absent.
  - `permission_mode`: "Not all events receive this field". It is `default`, `plan`, `acceptEdits`, `auto`, `dontAsk`, or `bypassPermissions`.
  - `effort.level`.
  - `transcript_path` "may lag the in-memory conversation".
- **Subagents**: `agent_id` and `agent_type` are present inside a subagent or teammate, and `agent_type` also with `--agent` [H#common-input-fields]. Settings and plugin hooks "also run inside subagents" [H#hook-locations].
- **`cwd` vs `CLAUDE_PROJECT_DIR`**: `cwd` "follows Claude" (worktree, `cd`), while `${CLAUDE_PROJECT_DIR}` "remains the same" [H#reference-scripts-by-path].
- **session_id lifecycle**:
  - `/clear` ends a session (SessionEnd `clear`) and starts one (SessionStart `clear`) [H#sessionend, H#sessionstart].
  - `CLAUDE_CODE_SESSION_ID` "matches the `session_id` field in the hook JSON input and is updated on `/clear`. An MCP server subprocess retains the ID it was spawned with. On `--resume <session-id>` it receives the resumed ID … On `--continue` or `--resume` without an explicit ID it may receive the initial startup ID instead" [ENV].
  - Resume reuses the ID: `--fork-session` exists to "create a new session ID instead of reusing the original" [CLI].
  - Compaction keeping the same `session_id` isn't stated explicitly; the docs only imply it ("without leaving the session" [sessions#manage-context-within-a-session]). UNCONFIRMED.

## 7. File-editing tools and input fields

- **Write**: `{file_path, content}`. **Edit**: `{file_path, old_string, new_string, replace_all}` [H#pretooluse-input, SDK FileWriteInput/FileEditInput].
- **Absolute paths**: "For the file tools `Write`, `Edit`, and `Read`, `tool_input.file_path` is always absolute … expands `~` and relative paths before hooks run". On Windows, backslash separators are kept [H#pretooluse-input].
- **NotebookEdit**: `{notebook_path, cell_id?, new_source, cell_type?, edit_mode?: "replace"|"insert"|"delete"}` [SDK NotebookEditInput, T#notebookedit-tool-behavior]. Whether `notebook_path` is normalized to absolute: UNCONFIRMED. It is not in the absolute-path list.
- **MultiEdit**: absent from the built-in tool table [T] and from the SDK `ToolInputSchemas` union [SDK#tool-input-types]. It appears to be removed. No removal version was found: UNCONFIRMED.
- **Other writers**: `Bash` and `PowerShell`. PostToolUse `tool_response.bashEditDiff` lists `changedFiles` (abs paths, ≤200) plus `createdFiles` and `deletedFiles` (v2.1.335+). It is "best effort and in public beta … not to enforce a policy" (v2.1.269+; recorded by default only in auto and bypass modes) [H#bash].
- **Permission rules**: `Edit(...)` rules cover "Edit, Write, NotebookEdit" [T#configure-tools-with-permission-rules-and-hooks].

## 8. Execution semantics

- **Parallelism**: "When an event fires, its matching hooks run in parallel". Prompt and agent hooks run at most 12 at a time [H#hook-handler-fields].
- **Deduplication**: "If you define the same handler in more than one settings file, it runs once. A plugin's or skill's copy of the same handler stays separate" [H#hook-handler-fields].
- **Merging decisions**: the most restrictive wins (`deny`, `defer`, `ask`, `allow`). "Don't rely on one hook's `deny` to suppress side effects in another hook" [G#combine-results-from-multiple-hooks]. Multiple `updatedInput` rewrites: Claude Code "doesn't merge the rewrites or guarantee which rewrite the tool runs with" [G#limitations].
- **Fail-open by default**: "On `PreToolUse`, a timed-out `command`, `http`, or `mcp_tool` hook doesn't block the tool call … don't count on a stalled hook to act as a gate" [H#timeouts]. Any exit code other than 0 or 2 is a non-blocking error [H#exit-code-output].
- **`onFailure: "block"`**: makes a failure "do what exit code 2 does on that event". It has no effect on Stop, SubagentStop, TaskCompleted, TeammateIdle, or background hooks [H#block-the-action-when-a-hook-fails].
- **Exit code 2**: on PreToolUse, stderr becomes the denial shown to Claude. "a `PreToolUse` call stays blocked even if you return `"allow"`" [H#exit-code-output].
- **Background processes from sync hooks**: un-redirected children delay completion "up to 10 seconds". After an allow, this can cause a block: "stdio went quiet" [H#hooks-that-start-a-background-process].
- **Working directory**: hooks run "in the current directory with Claude Code's environment". If that directory was deleted, a fallback chain applies [H#hook-handler-fields]. Command hooks have "no controlling terminal" [H#hook-input-and-output].
- **Environment variables**:
  - `CLAUDE_PROJECT_DIR` [H#reference-scripts-by-path].
  - `CLAUDE_PLUGIN_ROOT` (changes per plugin version; "Don't write state there") and `CLAUDE_PLUGIN_DATA` (`~/.claude/plugins/data/<id>/`, survives updates) [PC#reference-plugin-paths-and-store-data].
  - `CLAUDE_PLUGIN_OPTION_<KEY>` [PC#environment-quoting-and-matching-mcp-tools].
  - `CLAUDE_ENV_FILE`: only for SessionStart, Setup, CwdChanged, FileChanged [H#persist-environment-variables].
  - Also: `CLAUDE_CODE_SESSION_ID`, `CLAUDE_EFFORT`, `CLAUDE_PID`, `CLAUDECODE=1`, `CLAUDE_CODE_CHILD_SESSION=1` (v2.1.172+), `CLAUDE_CODE_REMOTE`, `CLAUDE_CODE_MESSAGING_SOCKET` and `CLAUDE_CODE_MESSAGING_TOKEN` (v2.1.224+ / v2.1.228+) [ENV].
  - `OTEL_*` and `CLAUDE_CODE_OAUTH_TOKEN` are scrubbed [H#environment-variables-a-hook-inherits].
- **Workspace trust**: in interactive mode, settings-file hooks are held back "until you accept the workspace trust dialog". `-p` sessions treat the folder as trusted [H#workspace-trust].
- **Live reload**: direct edits are "normally picked up automatically by the file watcher". `/hooks` is a read-only browser [H#disable-or-remove-hooks, H#the-/hooks-menu].

## 9. Debugging

- **Flags**: `claude --debug` writes to `~/.claude/debug/<session-id>.txt` and "doesn't print to the terminal". `--debug-file <path>` writes to a chosen path. `/debug` turns logging on mid-session [H#debug-hooks, G#check-what-a-hook-did].
- **Category filter**: `--debug='mcp,startup'` or `'!mcp'`. "The filter binds only in the `=` form" [CLI].
- **Timing lines** (v2.1.296+): `Hooks:` lines end in a duration, e.g. "`Hooks: PostToolUse:Write [.claude/hooks/log-write.sh] finished with status 0 (31ms)`". Other endings: "`timed out after <N>ms`, `cancelled`, `moved to the background`, or `failed to start`". The docs cite this for command hooks; whether mcp_tool hooks produce the same lines is UNCONFIRMED [H#debug-hooks].
- **Verbose**: `CLAUDE_CODE_DEBUG_LOG_LEVEL=verbose` adds "hook matcher counts and query matching" [H#debug-hooks]. `Ctrl+O` opens the transcript view, which shows async completions and hook notices [G#check-what-a-hook-did].

## 10. Adjacent native mechanism (cross-session messaging)

- **Availability**: v2.1.224+ on macOS and Linux. "messaging is on with nothing to enable" [XS].
- **Delivery**: "When the receiving session is idle, Claude Code starts a new turn with the message". During a turn, it is read "between tool calls" [XS#message-delivery]. Such messages fire UserPromptSubmit [H#userpromptsubmit].
- **Inbox socket**: each session binds one and exports it as `CLAUDE_CODE_MESSAGING_SOCKET` "before any hook runs, including `SessionStart`". A hook posting to its own session's socket is "own-child" and is delivered. The connection must send a complete line within 30 s [XS#the-sessions-inbox-socket].

## Implications for Crewlatch

- **Plugin naming**: `mcp_tool.server` must be `plugin:<plugin>:<server>`, and matchers for Crewlatch's own tools must be `mcp__plugin_<plugin>_<server>__.*`, never the bare key.
- **Launch registration**: SessionStart `startup` and `resume` at launch skip mcp_tool. Register at launch with a `command` hook (exec form, `${CLAUDE_PLUGIN_ROOT}`), or lazily on the first UserPromptSubmit or PreToolUse mcp_tool call. `clear` and `compact` can use mcp_tool.
- **Lease gate scope**: match `Edit|Write|NotebookEdit` (MultiEdit is gone). Key on `tool_input.file_path` (absolute) or `notebook_path` (normalize it yourself).
- **Lease gate failure handling**: the gate fails open on timeout or error. Set `onFailure:"block"` (mcp_tool v2.1.328+) and an explicit small `timeout`, since the default is 600 s.
- **Lease gate reply**: deny with `permissionDecision:"deny"` plus a factual `permissionDecisionReason`. Return `{}` when there's no objection.
- **Shell writes**: Bash and PowerShell writes bypass Edit/Write hooks. Treat `bashEditDiff`, FileChanged, or a Stop-time `git status` as detection only, not enforcement.
- **Message injection**: use `additionalContext` on UserPromptSubmit, PostToolBatch (one injection per batch, so no duplicates across parallel calls), and Stop (which continues the turn). Stay under 10,000 chars and phrase it as facts. Empty output adds nothing.
- **Idle wake**: mcp_tool can't be async. The only documented ways to wake an idle session are an `asyncRewake` command hook exiting 2 (its timeout is still enforced, and a "wake limit" exists) or posting to the native inbox socket. Both need a command-hook shim.
- **Stop-hook loops**: guard Stop hooks with `stop_hook_active`. The 8-in-a-row continuation cap ends the turn anyway.
- **SessionEnd budget**: SessionEnd gets 1.5 s total, plugin timeouts can't raise it, and mcp_tool there doesn't wait for a connecting server. Make lease release best-effort and back it with TTL or heartbeat expiry.
- **Identity**: `session_id` changes on `/clear`, but the stdio MCP server keeps its spawn-time `CLAUDE_CODE_SESSION_ID`. Pass identity per call via `input: {"session_id": "${session_id}", "agent_id": "${agent_id}"}` rather than trusting server env. Missing-path behavior is UNCONFIRMED, and `agent_id` is absent in the main thread.
- **Connection wait**: on blocking events, mcp_tool waits up to `MCP_TIMEOUT` (30 s default) for a connecting server, and every hook in the group waits with it. Keep the Crewlatch server's startup fast.
- **Idempotency**: hooks run in parallel, and a plugin's copy isn't deduplicated against a user's identical hook. Make the coordination tools idempotent.
- **To verify by experiment**: `${path}` behavior on missing and non-string values, whether a hook's call to Crewlatch's own tool needs an allow rule, and async hook fate on a new turn or at exit.
- **Debugging**: use `claude --debug-file <path>` and grep for `Hooks:` lines, `mcp_tool hooks are not available`, and `Hook output does not start with {`.
