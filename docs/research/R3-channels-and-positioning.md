# R3: Channels, cross-session messaging, agent teams, and positioning

- **Sources:** code.claude.com/docs/en/{channels, channels-reference, cross-session-messaging, agent-teams, mcp, remote-control, plugins/manifest-reference, plugins/components, plugins/cli-reference, plugins/mods/{overview,api,reference,admin}, hooks, tools-reference, agent-view, claude-projects, share-sessions, agents, cli-reference, settings-reference, env-vars}, the llms.txt index, and the MCP Agent Mail READMEs (Python plus its Rust successor).
- **Date read:** 2026-12-19. **Installed CC:** v2.1.353. `claude --help` on v2.1.353 lists no channel flags, as the docs say it won't.
- **Conventions:** "UNCONFIRMED" means the docs don't say. "Derived" means my own inference from the quoted facts.

## 1. Channels

**What a channel is**
- It is an MCP server that pushes events into a session that is already running. It can be two-way. "A channel is an MCP server that pushes events into your running Claude Code session" (https://code.claude.com/docs/en/channels). It is a research preview: "The `--channels` flag syntax and protocol contract may change" (https://code.claude.com/docs/en/channels#research-preview).
- It runs locally over stdio, spawned by CC. "runs on the same machine as Claude Code. Claude Code spawns it as a subprocess and communicates over stdio" (https://code.claude.com/docs/en/channels-reference#overview).
- It only works while the session is open. "Events only arrive while the session is open, so for an always-on setup you run Claude in a background process or persistent terminal" (https://code.claude.com/docs/en/channels).
- Being configured as an MCP server is not enough. "Being in `.mcp.json` isn't enough to push channel messages" (https://code.claude.com/docs/en/channels#security).

**Declaring a channel in the MCP server**
- Capability: `capabilities.experimental['claude/channel']`. It is "Required. Always `{}`. Presence registers the notification listener" (https://code.claude.com/docs/en/channels-reference#server-options).
- Add `capabilities.tools: {}` only for two-way channels. `instructions` is "Recommended. Claude Code delivers it to Claude as context when the server connects" (same anchor).
- Notification method: `notifications/claude/channel`. Params are `{ content: string, meta?: Record<string,string> }` (https://code.claude.com/docs/en/channels-reference#notification-format).
- `meta` key rules: "Keys must be identifiers: letters, digits, and underscores only. Keys containing hyphens or other characters are silently dropped" (same anchor).
- Transport requirement: the "only hard requirement is the `@modelcontextprotocol/sdk` package and a Node.js-compatible runtime" (https://code.claude.com/docs/en/channels-reference#what-you-need).
- **Protocol-revision trap.** On the v2 MCP runtime (the default from v2.1.232 when feature flags are fetched), "a channel server that negotiates MCP protocol revision 2026-07-28 can't deliver channel messages, so Claude Code doesn't register it as a channel" (https://code.claude.com/docs/en/mcp#push-messages-with-channels).
  - The fix: "To keep a stdio channel server on the earlier handshake, set `MCP_PROTOCOL_NEGOTIATION` to `legacy`" (same anchor). A server built on SDK 1.x does not offer that revision (https://code.claude.com/docs/en/mcp#mcp-client-runtimes).

**Declaring a channel in a plugin**
- `plugin.json` has a top-level `"channels"` array. Each entry is a strict object: `server` (required, a key in the plugin's `mcpServers`), `displayName`, and `userConfig`. "When you declare one, Claude Code can prompt for the channel's configuration when the plugin is enabled" (https://code.claude.com/docs/en/plugins/manifest-reference#channels).
- Unknown keys inside an entry are an error: "the plugin doesn't load" (same page).
- Users enable an installed plugin "per session with `--channels plugin:<name>@<marketplace>`" (https://code.claude.com/docs/en/channels-reference#package-as-a-plugin).

**How Claude sees events**
- Claude receives `<channel source="..." k="v">body</channel>`. "The `source` attribute is set automatically from your server's configured name" (https://code.claude.com/docs/en/channels-reference#notification-format).
- For plugin servers, `source` is the scoped name, e.g. `<channel source="plugin:fakechat:fakechat">` (https://code.claude.com/docs/en/channels#quickstart).
- The terminal shows a one-line summary instead: "`← webhook: build failed on main: ...`, rather than the raw tag" (https://code.claude.com/docs/en/channels-reference#example-build-a-webhook-receiver).
- Replies don't show in the terminal: "you see the inbound message in your terminal but not the reply text" (https://code.claude.com/docs/en/channels).

**Waking an idle session, and behavior mid-turn**
- An idle session wakes and starts a turn. The docs never state this in one sentence; it is shown by the walkthrough. After `curl` to the idle session, "You'll then see Claude start responding: reading files, running commands, or whatever the message calls for" (https://code.claude.com/docs/en/channels-reference#example-build-a-webhook-receiver). The channels page says Claude can "react to things that happen while you're not at the terminal."
- While Claude is busy, events wait for the next turn and are batched. "Events queue into the session and are processed in order. If several notifications arrive while Claude is busy, they're delivered together on the next turn and Claude handles them as a group. To process independent event streams concurrently, run separate sessions" (https://code.claude.com/docs/en/channels-reference#notification-format).
  - Derived: channel events are not injected between tool calls. Cross-session messages are (see section 2).
- There is no delivery acknowledgement. "Claude Code doesn't acknowledge notifications. The `await` on `mcp.notification()` resolves when the message is written to the transport." If the server isn't registered or policy blocks it, "Claude Code drops the events silently and returns no error to your server" (same anchor).
- For confirmation the docs suggest you "track event state in your server and expose a reply tool that Claude can call to report status back" (same anchor).

**Flags**
- `--dangerously-load-development-channels` accepts "`plugin:<name>@<marketplace>` and `server:<name>` entries. Prompts for confirmation, so it takes effect in interactive sessions. With `-p`, Claude Code ignores the flag" (https://code.claude.com/docs/en/cli-reference#cli-flags).
  - "If you pass it in non-interactive mode with `-p` or through the Agent SDK, Claude Code ignores the flag and the channel doesn't register" (https://code.claude.com/docs/en/channels-reference#test-during-the-research-preview).
  - "The bypass is per-entry. Combining this flag with `--channels` doesn't extend the bypass to the `--channels` entries" (same anchor).
  - "This flag skips the allowlist only. The `channelsEnabled` organization policy still applies" (same anchor).
  - Startup shows a dialog to confirm development channels, plus folder-trust and project-server consent dialogs (https://code.claude.com/docs/en/channels-reference#example-build-a-webhook-receiver).
- `--channels` takes a "Space-separated list of `plugin:<name>@<marketplace>` entries" (https://code.claude.com/docs/en/cli-reference#cli-flags). It only accepts plugins on the Anthropic allowlist or the org's `allowedChannelPlugins`. Anything else is reported in the startup notice and doesn't register (https://code.claude.com/docs/en/channels#research-preview).
- In `-p` with an approved channel: "tools that need terminal input, such as multiple-choice questions and plan mode approval, are disabled" (https://code.claude.com/docs/en/channels#quickstart).
  - Derived: approved `--channels` entries may work in `-p`. The development flag does not.
- **`--plugin-dir` (inline) plugins are UNCONFIRMED.** Session-only plugins get the id `<name>@inline` (https://code.claude.com/docs/en/plugins/cli-reference#flags-that-load-a-plugin-for-one-session). No doc says whether `--dangerously-load-development-channels plugin:<name>@inline` works. To test: try it, or fall back to the `server:<name>` form via `.mcp.json` or `--mcp-config`.
- Channels in background sessions are UNCONFIRMED. The backgrounding carry-over list names `--mcp-config`, `--settings`, `--plugin-dir` and others, but not `--channels` (https://code.claude.com/docs/en/agent-view#what-carries-over-when-you-background).

**Allowlist and org policy**
- `channelsEnabled` (managed) is the "Master switch... Blocks all channels including the development flag when off" (https://code.claude.com/docs/en/channels#enterprise-controls).
- Defaults by plan:
  - claude.ai Team and Enterprise: blocked until an Owner enables channels.
  - Console with API key: allowed unless the org deploys managed settings.
  - "On Pro, Max, and Ultra plans, channels are available without `channelsEnabled`" (same anchor).
- When disabled: "the MCP server still connects and its tools work, but channel messages won't arrive. A startup warning tells the user" (https://code.claude.com/docs/en/channels#enable-channels-for-your-organization).
- `allowedChannelPlugins` (managed) "Replaces the Anthropic-maintained list when set." It can approve plugins from an internal marketplace (https://code.claude.com/docs/en/channels#restrict-which-channel-plugins-can-run). The string form `"plugin@marketplace"` needs v2.1.267+ (https://code.claude.com/docs/en/settings-reference#allowedchannelplugins).
- A channel in your own marketplace "still needs `--dangerously-load-development-channels` to run" unless an admin adds it to `allowedChannelPlugins` (https://code.claude.com/docs/en/channels-reference#package-as-a-plugin).

**Authentication and versions**
- Channels "require Anthropic authentication through claude.ai or a Console API key, and are not available on Amazon Bedrock, Google Cloud's Agent Platform, or Microsoft Foundry... keep feature-flag fetching on" (https://code.claude.com/docs/en/channels).
- API-key users are supported: the fakechat prerequisites say "authenticated with a claude.ai account or a Claude Console API key" (https://code.claude.com/docs/en/channels#quickstart).
- Minimum CC version for channels: not stated on the current pages (UNCONFIRMED). Versioned items do exist:
  - Relay goes only to registered channels from v2.1.234.
  - Before v2.1.234, `permission:false` was treated as declared.
  - Sanitizing of relayed text applies from v2.1.211.
  (https://code.claude.com/docs/en/channels-reference#server-options and #relay-permission-prompts)

**Reply tools**
- A reply tool is a standard MCP tool: `tools: {}` in capabilities, `ListTools` and `CallTool` handlers, and instructions that tell Claude to pass back a meta attribute such as `chat_id` (https://code.claude.com/docs/en/channels-reference#expose-a-reply-tool).
- In the walkthrough, the first `reply` call prompted for permission ("If Claude Code asks for permission for the first reply, approve it", https://code.claude.com/docs/en/channels#quickstart).
  - Derived: pre-allow `mcp__<server>__<tool>`.

**Permission relay (AgentRoom must NOT implement it)**
- Opting in takes `experimental['claude/channel/permission']: {}`. Claude Code then sends `notifications/claude/channel/permission_request` {request_id, tool_name, description, input_preview}. The verdict comes back as `notifications/claude/channel/permission` {request_id, behavior: allow|deny} (https://code.claude.com/docs/en/channels-reference#relay-permission-prompts).
- The risk: "anyone who can reply through your channel can approve or deny tool use in your session" (https://code.claude.com/docs/en/channels-reference#add-relay-to-a-chat-bridge).
- To opt out: "omit the key or set it to `false`" (#server-options). On versions before v2.1.234, `false` was treated as declared, so omit the key.

**Security advice from the reference**
- Bind locally: `hostname: '127.0.0.1'` "blocks other machines" (https://code.claude.com/docs/en/channels-reference#example-build-a-webhook-receiver).
- Refuse non-local hosts and any Origin header: "a web page on this machine can reach this port too: browsers put Origin on a POST or a cross-site read, and DNS rebinding leaves a Host that isn't local, so refuse either". The check is the regex `^(localhost|127\.0\.0\.1)(:\d+)?$` on Host, plus 403 if `origin` is present (same anchor).
- "refuse non-POST requests before anything reaches Claude" (https://code.claude.com/docs/en/channels-reference#gate-inbound-messages).
- "An ungated channel is a prompt injection vector... Gate on the sender's identity, not the chat or room identity" (same anchor).

## 2. Cross-session messaging

- **Versions and scope.** It needs v2.1.224+ on macOS, Linux and WSL 2, or v2.1.234+ on native Windows. It is "on with nothing to enable" (https://code.claude.com/docs/en/cross-session-messaging). It is scoped to "your other Claude Code sessions."
- **Tools.** "Claude discovers the target with `ListAgents` and sends with `SendMessage`" (#message-another-session). `@session` mentions need v2.1.232+. `/list-agents` (alias `/peers`) shows reachable targets (#availability). `SendMessage` also serves subagents and teammates (https://code.claude.com/docs/en/tools-reference).
- **Delivery wakes idle sessions, mid-turn too.** "The receiving Claude reads the message between tool calls during an active turn. When the receiving session is idle, Claude Code starts a new turn with the message" (#message-delivery).
- **Idle notices.** `SendMessage`'s `notify_when_idle` gives one notice when a session goes idle. It needs v2.1.236+ in both sessions, works for same-machine sessions only, and expires after 12 hours (#get-a-notice-when-another-session-goes-idle).
- **Format.** Messages are "Plain text only... Structured agent team protocol messages stay within a team" (#limitations). They arrive with the sender name and a reply address. "a one-way cross-machine message... carries no reply address" (#what-a-message-looks-like).
- **Trust.** A message "never counts as your consent". Slash-commands in it don't run. The receiver's permission prompts still fire (#how-a-session-treats-an-incoming-message).
- **Transport:**
  - Same machine: "Over a per-session socket... never through Anthropic servers".
  - Another of your machines: "Through Anthropic servers, arriving over that machine's Remote Control connection" (v2.1.225+).
  - Cloud: through Anthropic servers (#message-sessions-on-other-machines).
- **Cross-machine requires Remote Control, so one account.** Other-machine and cloud sessions are visible only "from a session that is connected to Remote Control, which needs a claude.ai sign-in... Claude can't find those sessions with an API key or on Amazon Bedrock..." (#availability).
  - Remote Control: "API keys are not supported" (https://code.claude.com/docs/en/remote-control#requirements).
  - "Use the same account and organization you use for Claude Code in the terminal" (https://code.claude.com/docs/en/remote-control#mobile-push-notifications).
  - Auto-connect "appears only in your own account's Claude apps and grants no one else access" (https://code.claude.com/docs/en/remote-control).
  - No doc describes messaging another person's or account's sessions. Derived: it is not possible.
- **Same OS user.** "Claude Code restricts the socket to your operating-system user... on a shared machine another user's sessions can't deliver to it" (#the-sessions-inbox-socket). Container and host can't reach each other, and neither can WSL and native Windows (#message-sessions-on-other-machines).
- **Local inbox socket (scripts can post).** The path is in `CLAUDE_CODE_MESSAGING_SOCKET` (v2.1.224+) and the token in `CLAUDE_CODE_MESSAGING_TOKEN` (v2.1.228+). The optional first line is `{"type":"auth","token":"<token>"}`. The connection is closed if no complete line arrives within 30 seconds (#the-sessions-inbox-socket; https://code.claude.com/docs/en/env-vars).
  - The message wire format after the auth line is UNCONFIRMED (not documented).
  - Messages from non-child processes go through inbound controls.
- **Inbound controls.**
  - `crossSessionInbound` is `accept`, `hold` or `refuse`.
  - The default depends on permission-mode class: a bypassing receiver holds messages from prompting senders.
  - At most 100 messages are held; `dialogExpiry` defaults to 5 minutes (#control-inbound-messages).
  - `isolatePeerMachines: true` requires approval before a message leaves the machine (#require-approval-for-cross-machine-messages).
  - Bare mode binds no socket. `-p` sessions do bind one (#non-interactive-sessions).
- **Limits.**
  - About 1M characters per same-machine message.
  - Bursts are refused at the sender.
  - Loops are throttled, and "queues at most 50 accepted messages".
  - Long reply chains can be cut off (#limitations).
  - A message counts toward usage like a typed prompt (#message-delivery).

## 3. Agent teams

- **Experimental, off by default.** Enable with `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1` in env or `settings.json` `env` (https://code.claude.com/docs/en/agent-teams#enable-agent-teams). "Spawning teammates also requires an interactive session"; with `-p` or the SDK no teammates spawn (same anchor).
- **Roles.** One lead session spawns teammates. "the main session is the lead for its lifetime." There are no nested teams, and "One team per session... You can't... share a team across sessions" (#limitations).
- **Components.** Team lead, Teammates, a Task list ("Shared list of work items that teammates claim and complete"), and a Mailbox ("Messaging system for communication between agents") (#architecture).
- **Local file state, so one machine.**
  - Mailbox: `~/.claude/teams/{team-name}/inboxes/{agent-name}.json`.
  - Config: `~/.claude/teams/{team-name}/config.json`.
  - Tasks: `~/.claude/tasks/{team-name}/`.
  - The team name is `session-` plus the first 8 characters of the session ID. "There is no project-level equivalent of the team config" (#architecture).
  - Display is in-process or tmux/iTerm2 panes (#choose-a-display-mode). No cross-machine mechanism is documented (derived: one machine, one user).
- **Tasks.** States are pending, in progress and completed, with dependencies ("shows as blocked... until they're completed"). Teammates self-claim, and "Task claiming uses file locking to prevent race conditions" (#assign-and-claim-tasks). Dependents unblock automatically (#architecture).
- **Delivery and waking:**
  - "when teammates send messages, they're delivered automatically to recipients."
  - Idle notifications: "when a teammate finishes and stops, it automatically notifies the lead and includes its final answer" (#context-and-communication).
  - "When Claude messages an in-process teammate that is no longer running, Claude Code brings it back in the same session" (#use-subagent-definitions-for-teammates).
  - A message wakes a teammate that is waiting on an API retry (#agents-stopping-early).
- **Hooks.**
  - `TeammateIdle`: exit 2 keeps the teammate working.
  - `TaskCreated`: exit 2 "prevent[s] creation and send[s] feedback".
  - `TaskCompleted`: exit 2 "prevent[s] completion".
  (#enforce-quality-gates-with-hooks). None of them support matchers (https://code.claude.com/docs/en/hooks).
- **Permissions.** Teammate prompts appear in the lead session. A `SendMessage` "can't answer a permission prompt on your behalf". The auto-mode classifier reviews `SendMessage` content (#permissions, #messages-between-agents).
- **Known gaps.** "Task status can lag." There is no worktree isolation: "Two teammates editing the same file leads to overwrites" (#limitations, #avoid-file-conflicts).

## 4. Other documented features that overlap the niche

- **Mods can wake a session.**
  - `$.prompt.submit({ text })` "waits until the session is idle and then starts a new turn". Claude reads it "after a sentence that names your mod as the sender" (https://code.claude.com/docs/en/plugins/mods/api#start-a-turn-from-a-background-job).
  - Timers: `$.clock.every` "keeps running between turns and doesn't start one" (#run-work-in-the-background).
  - `$.http.fetch` allows 30 seconds per call and 4 MiB bodies (https://code.claude.com/docs/en/plugins/mods/reference#limits).
  - `$.process.spawn` "streams a long-running command's output" (https://code.claude.com/docs/en/plugins/mods/api#reach-files-processes-and-the-network).
  - Mods need v2.1.287+ and are on by default. They run on any provider, and hooks run in `-p` (https://code.claude.com/docs/en/plugins/mods/overview#where-mods-run).
  - Admins can block user mods with `allowManagedModsOnly` (https://code.claude.com/docs/en/plugins/mods/admin).
- **Mods and messaging.** `$.session.send({to:{sessionId}, text})` "makes the same delivery the SendMessage tool makes". A `session.receive` hook sees inbound peer messages and can return `{consumed}` (https://code.claude.com/docs/en/plugins/mods/api#send-and-receive-messages-between-sessions).
- **asyncRewake hooks.** "An `asyncRewake` hook that exits with code 2 wakes an idle session immediately." Stderr goes to Claude as a system reminder. Timeout is still enforced, with a 600-second default for command hooks (https://code.claude.com/docs/en/hooks#run-hooks-in-the-background, #timeouts). Plain `async` results wait "until the next user interaction."
- **Monitors.**
  - Plugin monitors: "a shell command that runs in the background for the whole session. What it prints reaches Claude as notifications". Interactive only, and they need v2.1.310+ on non-flag providers (https://code.claude.com/docs/en/plugins/components#monitors). Whether a monitor line wakes an idle session is UNCONFIRMED.
  - Monitor tool: has a WebSocket source, but "Every watch... has a deadline: 5 minutes by default, at most 30 minutes", and it stops when the session is backgrounded (https://code.claude.com/docs/en/tools-reference#monitor-tool).
- **MCP events (public beta).** "Claude can subscribe to one and start working when it arrives."
  - Needs v2.1.345+, a claude.ai Pro, Max or Ultra sign-in, an interactive local session, `CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1`, and a server on revision 2026-07-28.
  - It can't run in bypassPermissions or dontAsk. With Remote Control on, a subscription lasts 30 minutes at most (https://code.claude.com/docs/en/mcp#subscribe-to-events-from-an-mcp-server).
  - Derived: this conflicts with channel registration, which requires not negotiating 2026-07-28.
- **Projects** (claude.ai/code, public beta): Claude runs parallel cloud or Remote Control threads with shared instructions and memory. "A project belongs to one user. You can't share a project with another user" (https://code.claude.com/docs/en/claude-projects#limitations).
- **Claude Tag** (Slack, Team and Enterprise plans): "Anyone in a channel can give it work, everyone in the channel sees and steers it." It spawns cloud sessions and does not coordinate local sessions (https://code.claude.com/docs/en/claude-projects#how-projects-relate-to-other-claude-code-features).
- **Session sharing** lets others read a session only: "so that other people can read the conversation" (https://code.claude.com/docs/en/share-sessions).
- **No lease, contract or merge-queue primitive exists** for local sessions across people. Agent-team tasks are session-scoped; worktrees isolate files but don't coordinate (https://code.claude.com/docs/en/agents).

## Positioning re-check

Prior claim: "it doesn't cover different people/accounts/machines with structured coordination and push delivery."

- **(a) Cross-session messaging: the claim still holds.**
  - It does push, and wakes idle sessions.
  - It does reach other machines, but only for one claude.ai account through Remote Control. No API-key, Bedrock, Vertex or Foundry sessions can reach off-machine (#availability).
  - It does not cover other people or accounts: the socket is per OS user, and there is no cross-account addressing.
  - There is no structured coordination: "Plain text only."
- **(b) Agent teams: the claim still holds.**
  - It has structured coordination (task list with dependencies and file-lock claiming, hooks) and automatic delivery.
  - But it is one lead session, with state in local `~/.claude` files, experimental, and "can't share a team across sessions." There is no cross-machine or cross-account path.
- **(c) MCP Agent Mail: the claim holds only in part.** The Python repo is "Superseded by mcp_agent_mail_rust".
  - It does have structured coordination:
    - Advisory TTL file reservations (leases), exclusive or shared.
    - A pre-commit and pre-push guard that "blocks commits touching files reserved by other agents".
    - Contact policies, `ack_required`, build slots, and 47 MCP tools.
  - It can work across machines: an HTTP server with bearer or JWT auth ("Keep the published port on loopback unless remote agents should reach it").
  - Delivery is still poll-based:
    - `fetch_inbox` ("cuts token-burn for polling agents").
    - `am inbox-events` / `fetch_inbox_events` "poll inbox state or resume a durable inbox monitor".
    - The Python integration's `PostToolUse` "inbox reminder" hook fires only after tool calls, so it cannot wake an idle session.
  - The README shows no `claude/channel` or other Claude Code push mechanism (UNCONFIRMED beyond the README).
  - Its identities are agents plus project tokens and operator roles. It has no per-person or per-account model.
  - It has no merge queue or contract model; Beads is a separate tool for tasks.
  - The claim stays true for "different people/accounts + push", not for "machines" or "structured coordination" on their own.

## Implications for AgentRoom

1. Channels are the only documented way for a non-Claude, cross-account source to start a turn in someone's local session. Build the AgentRoom local client as a stdio MCP channel server: events come in, and tools such as ack and claim go out.
2. Pin the channel server to MCP TS SDK 1.x, or set `MCP_PROTOCOL_NEGOTIATION=legacy`. If it negotiates 2026-07-28 on v2.1.232+, it silently fails to register.
3. A custom channel must start via `--dangerously-load-development-channels` in an interactive session. There is a confirmation dialog each launch, and `-p` and the SDK ignore the flag.
   - Prefer the `server:<name>` form from `.mcp.json` or `--mcp-config`. Whether `plugin:<name>@inline` works for `--plugin-dir` needs testing.
4. Team and Enterprise users need an Owner to set `channelsEnabled`. Clean `--channels` use needs an org `allowedChannelPlugins` entry for our marketplace.
5. Never declare `claude/channel/permission`. Omit the key; don't set it to `false`, which older clients treat as declared. Approvals stay local.
6. Channel notifications carry no acknowledgement and are dropped silently when unregistered. So:
   - The relay needs a durable per-agent inbox with sequence numbers.
   - The client confirms through an explicit `ack` tool.
   - The client reconciles on reconnect or SessionStart.
7. Events queue to the next turn and arrive batched. Urgent events cannot interrupt a busy turn through channels. Two routes for between-tool-call delivery:
   - A `PreToolUse` or `PostToolUse` hook check.
   - The local inbox socket. Its wire format is undocumented, so it would be an experiment.
8. Follow the reference's hardening on any local listener: 127.0.0.1 bind, Host allowlist, reject Origin, POST only.
   - Better: no inbound port at all; the client dials out to the relay.
   - Gate on the relay-authenticated sender identity, not the room.
9. Treat every payload as untrusted, since it can carry prompt injection. Keep `meta` keys to `[A-Za-z0-9_]`, because other keys are silently dropped.
10. Channels need claude.ai or a Console API key with feature flags on, so they don't work on Bedrock, Vertex or Foundry. Plan a fallback:
    - A mod's `$.prompt.submit` works on any provider from v2.1.287, but org policy can block mods.
    - Or polling through an MCP tool or hook.
11. `asyncRewake` hooks can also wake an idle session. They are bounded by the hook timeout (600 seconds by default), so they suit a long-poll loop at best. Keep them as a fallback, not the main path.
12. Don't build on cross-session messaging or Remote Control. Both are single-account and plain text. AgentRoom's value is the cross-account layer.
13. Reuse agent-teams semantics in the design: pending, in-progress and completed tasks with dependencies, atomic claim, and exit-2 quality-gate hooks like `TaskCompleted`. Those users already know this vocabulary.
14. Competitive edge to state:
    - Versus Agent Mail: cross-account humans plus push wake plus a merge queue and contracts. Agent Mail already has leases and a commit guard, so ours must at least match them.
    - Versus Claude Code features: none spans multiple people.
15. Agents must run in interactive sessions in a persistent terminal such as tmux. Whether channels survive `--bg` or backgrounding is UNCONFIRMED; test it before relying on background sessions.
