# Mage Release Notes

All notable changes to Mage are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) (pre-1.0:
the minor slot carries breaking changes, the patch slot carries compatible ones).

Breaking changes are marked **⚠ BREAKING**.

## [Unreleased]

### Added
- Durable Activity keeps thought times, nested Code Mode calls, and stopped CLI tool history after reload, and identifies answers with thought-only traces. ([ALG-1065](https://linear.app/algodyn/issue/ALG-1065))

- Durable feeds include agent-written tool activity labels and live extension progress. ([ALG-1062](https://linear.app/algodyn/issue/ALG-1062))

- Browse and preview shared files, app views, and room files across linked computers in the Artifacts section. ([ALG-1061](https://linear.app/algodyn/issue/ALG-1061))

- See and manage a linked agent’s Mac access in the right panel, including its connection state and permissions for the current chat. ([ALG-1036](https://linear.app/algodyn/issue/ALG-1036))

- See who asked for a webhook and the latest delivery outcome in the Webhooks panel. ([ALG-1039](https://linear.app/algodyn/issue/ALG-1039))
- Browse, search, and reopen files and app views from an agent’s Artifacts panel.

- Manage agent webhooks beside chat and see when one needs approval.

- Add and set up extensions and custom MCP servers from the agent chat panel, and connect accounts in a sign-in popup. ([ALG-1037](https://linear.app/algodyn/issue/ALG-1037))

- Added an Artifacts API for browsing shared files and app views across agents, rooms, and linked gateways.
- View and switch agent extensions from chat, with an alert when a connection needs attention.
- View and manage an agent’s scheduled jobs from chat, with recent runs and an alert when the latest run fails.
- Create jobs and run them immediately from the Jobs panel in agent chat.

- Durable chat and room traces show tool timing and short CLI tool output previews.

### Changed
- Edit agent settings beside the conversation, with unsaved changes protected when leaving the panel. ([ALG-1032](https://linear.app/algodyn/issue/ALG-1032))


- Room threads show the source message’s time and can jump to it in the room feed. The thread composer has a mention button, and the phone toolbar can return to Room. ([ALG-1056](https://linear.app/algodyn/issue/ALG-1056))

- Split room details and instructions into resizable panels, and open live runs directly from the room agent list. Longer room ownership labels can wrap on phones.

- Redesigned the room toolbar with participant faces, direct access to instructions, and room and thread titles.
- Refreshed Durable chat subagent rows and running indicators, and added readable, timed Pi SDK tool entries in the side-panel log.
- Redesigned room messages, mentions, thread links, and empty rooms. Shared files and files produced by agents appear as cards in the feed.
- Redesigned the agent conversation toolbar with a Memory ring and one More menu for desktop and phone.
- Durable chats open Memory in a resizable agent tools panel with a phone tab strip and clearer open loops, decisions, summaries, and plan.

- Redesigned the Chats sidebar with an updated pinned shelf, foldable Agents section, and clearer unread and working states across desktop and phone.
- Refreshed New room, Share and Archived rooms, including mobile dialog sheets and role menus.

- Refreshed direct-chat message styling with channel attribution, recent day labels, visible reply actions, and smaller image previews.
- Redraw chat and room composers, show what Send does during an agent run, and move model repair beside the draft.
- Device approval cards show the command’s working folder, indicate when the linked agent is waiting, and open the chat’s device access controls.

- Durable conversation tabs and the Threads menu follow the Mage design, with Nova on each conversation that has a live agent run.

- Restyled the navigation rail and usage cards and added instant, keyboard-accessible navigation tooltips.

- **⚠ BREAKING**: A `theme.css` that sets `--accent` to restyle primary should rename it to `--primary`; `--accent` now sets the orange brand accent.
- Web and desktop now use Lucide icons, including icons from existing Teams and an up arrow for chat Send. The ink Stop pill keeps its label on phones.

- Dashboards default to the Mage palette in light and dark and honor the new deployment theme tokens.

### Fixed

- Device links reconnect automatically when a Mac wakes and its gateway connection has gone stale. ([ALG-1009](https://linear.app/algodyn/issue/ALG-1009))
- Markdown links with blocked or empty destinations display as plain text.
- CLI extension progress no longer appears as model reasoning in Durable chats.

### Removed

- Removed the per-chat thinking level dropdown and the `/think` command (including `/t`). Use the agent’s Reasoning setting to set the chat thinking level. Chat sends ignore the legacy `thinkLevel` field.

## v0.31.1 — Slack access and chat recovery

_Released 2026-12-18._

Multi-user Slack bots check workspace membership, and Durable Slack agents can receive files in more conversations. Routed chats can recover from exhausted provider quota, and gateway shutdown releases the MCP Apps port promptly.

**Upgrade:** Before upgrading a multi-user gateway, check that each Slack bot token has `users:read`. If it doesn't, open OAuth & Permissions in the Slack app settings, add `users:read` under Bot Token Scopes, and reinstall the app in its workspace. Without the scope, the bot ignores human messages, mentions, and reactions that require a membership check. Slash commands in channels and DMs that reach the membership check return a private refusal, even for paired users. Single-user gateways do not need this scope for inbound checks.

### Changed

- Multi-user Slack bots refuse guests and external senders and ignore messages and reactions flagged as coming from externally shared channels. Unpaired workspace members get separate legacy sessions for each DM channel.
- Scheduled script tools now tell agents how to read successful tool responses and errors.

### Fixed

- Settings and Administration scrollbars stay hidden until you scroll.
- Correct mislabeled raster image uploads without renaming them, and repair image MIME types when existing Pi-backed Durable chats replay them to the model.
- Gateway shutdown releases the MCP Apps port promptly and logs the stalled step before forcing exit if teardown runs past its deadline.
- Routed chats can temporarily switch providers when their locked provider runs out of 5-hour quota. Quota failures prompt users to resend when the next turn can switch.
- Sandboxed Bash commands default to a 300-second tool timeout so a hung command can fail without ending the agent's run.
- Agents can save writable shared skills by name. Name conflicts and multi-user saves without a user return HTTP 409 and 403, respectively.
- Durable Slack agents receive files attached to mentions in unbound channels and group DMs, and to replies in unlocked threads, even when the reply contains only a file.
- Slack bots start even if saved progress is unreadable, and log the recovery failure.

## v0.31.0 — Mage, subagents and richer Rooms

_Released 2026-12-17._

Yoplai is now Mage, with a new icon and desktop startup animation. Agents can hand work to subagents and show their progress in chat. Share files directly in Rooms, preview HTML and CSV without downloading, and let room agents follow up when delegated work finishes.

### Removed

- **⚠ BREAKING** AIHub compatibility is gone. Move an old `~/.aihub/aihub.json` and its data to `~/.mage/mage.json` and the surrounding Mage home. Replace `AIHUB_*`, `$AIHUB_HOME`, and `VITE_AIHUB_*` with Mage names; use `MAGE_HOME` (the directory), not `AIHUB_CONFIG` (the file). Update `aihub` scripts to call `mage`, retire the old `com.aihub.gateway` service and `/aihub` Tailscale route manually, and rebuild sandbox images that emit `---AIHUB_*---` markers. Old AIHub headers, OAuth popup names, browser keys, and project-local `.aihub/` paths are no longer read. The orchestrator binaries `yoplai-claude-rpc-shim` and `aihub-claude-rpc-shim` are gone; scripts must call `mage-claude-rpc-shim` instead.
- **⚠ BREAKING** Board, Projects, and Threadit are gone. Remove their obsolete gateway and agent config blocks (`extensions.board`, `extensions.projects`, `extensions.threadit`) and top-level `taskboard` and `projects`; Mage ignores them without rewriting your files. Update integrations that used the Projects, Areas, Activity, Taskboard, Board or spawn-options API routes. The old `yoplai projects`, `yoplai slices`, and singular `yoplai subagent` commands are gone; standalone profiles still work with `mage subagents`. Bookmarks show a removal notice, old project folders, worktrees, and Threadit data stay on disk, and you can still unlink old Threadit accounts in Pairings.

### Added

- Host agents can use the native `subagent` tool with CLI profiles or gateway Pi SDK models. Wait for a result or get a background report in Durable Main or a private thread. The extension is on by default for single-user gateways; multi-user gateways opt in through `extensions.subagents`. Set `extensions.subagents.maxActiveRuns` to change the default of eight active runs per agent and owner.
- Sandboxed agents can delegate to Pi SDK subagents without leaving their container. Pi SDK starts and resumes can borrow the caller's extension tools with `inheritTools: true`.
- Watch live subagent progress and elapsed time in Durable Main and private threads, including on linked gateways. Open logs, stop a run, or jump from its background activity to the dispatch or report.
- The `subagent` tool suggests gateway models with configured credentials, and its `models` action lets agents filter them. CLI agents see suggestions in their prompts, and an invalid target gets guidance on what to try next. Set `extensions.subagents.builtinModels: false` to hide suggestions and disable discovery.
- Edit subagent profiles and built-in model suggestions in Settings → Configuration → Subagents. Multi-user superadmins use Agent management for the selected gateway. Changes apply to the next run.
- Host subagent profiles can use OpenCode, Antigravity, and Grok from the existing Device model picker, including resuming sessions.
- Set your name, email, and photo on a single-user gateway in desktop setup or Settings → General. Agents and new room messages use the saved name.
- Open or reuse a Slack group DM by passing multiple user IDs to `slack.send_message`. Add the `mpim:write` scope and reinstall the Slack app to enable outbound group DMs.
- Attach files to room or room-thread messages with the file picker or drag-and-drop. Files appear on the message and in Room files, and mentioned agents can open them.
- Room agents can attach supported files up to 25 MB by path with `room_file_attach`, including across linked gateways.
- Preview HTML mockups in rooms with a Source toggle, and view CSV exports as spreadsheet tables.
- Background subagents can report privately to their parent in a room or room thread. The room shows a completion card and the parent's follow-up. Upgrade linked gateways together for room reports and file attachments by path.
- Mage supplies a favicon, iOS home screen icon, and web app icon by default. A configured `branding.icon` still overrides them.

### Changed

- **⚠ BREAKING** Yoplai is now Mage. Update commands and scripts to `mage`, `pnpm mage` or `pnpm mage:dev`, package references to `@mage/*`, and supported gateway environment variables and config placeholders to their Mage names. Replace `YOPLAI_CONFIG=/srv/bot/yoplai.json` with `MAGE_HOME=/srv/bot` (the containing directory), not `MAGE_CONFIG`. Frontend builds that use `VITE_YOPLAI_DEV` or `VITE_YOPLAI_UI_PORT` must switch to `VITE_MAGE_DEV` or `VITE_MAGE_UI_PORT`, respectively. New installs use `~/.mage/mage.json`; existing Yoplai homes, config files, and supported gateway environment aliases still work, with Mage names taking precedence. The `yoplai` alias is retained only for the gateway CLI. See [legacy name compatibility](docs/configuration.md#legacy-yoplai-names).
  - Run `mage gateway install` to migrate `com.yoplai.gateway` to `com.mage.gateway`, and update Tailscale links from `/yoplai` to `/mage`.
  - Update sandbox automation to use the `mage-agent:latest` image, `mage-agents` network, `mage-agent-…` container names, `mage.*` labels, and `---MAGE_*---` output markers. Source installs build the new default image on demand. Pinned old Yoplai images still work; for packaged installs that cannot build images, run `docker tag yoplai-agent:latest mage-agent:latest` or set `sandbox.image` to the old image.
  - Quit Yoplai.app before launching Mage.app. With no home override, Mage moves the old packaged home to `~/Library/Application Support/Mage/home` and leaves a link for saved paths. Sign in again and select your theme in Mage.app.
  - Use `MAGE`, `data-mage-edit`, and `mage:params` in new dashboards. Existing Yoplai dashboard syntax, curated skill files, and extension catalog entries still work.
- **⚠ BREAKING** Slack group DMs no longer use the `channels` map. By default, bot mentions in any group DM can reach the component bot's first agent, even in conversations the map previously excluded. Replace old group DM routes with one policy, such as `"groupDm": {"agent": "support", "allow": ["G123"]}`. Both fields are optional for a component bot; omit `agent` for an agent bot. Per-DM routes to different agents have no equivalent. Set `"groupDm": false` to disable group DM delivery. See the [Slack setup guide](packages/extensions/slack/README.md) for scopes and events.
- Agent management permissions save on selection and ask for confirmation before widening access to the gateway's CLI runtimes.
- Mage desktop has a new app and Dock icon.
- Mage desktop starts with an animated logo and sound, then opens the app through an iris transition. Reduced motion uses a still logo and a fade.
- Agents without a custom image or emoji use animated ribbon avatars. Choose a shape, mood, and color in the avatar editor.

### Fixed

- Pinned agents stay visible while the sidebar scrolls on desktop and phones. A tall pinned section scrolls with the sidebar so the rest of the list stays reachable.
- Administration remembers the last linked gateway when reopened without a gateway in the URL.
- The sidebar rail shows the configured `branding.logo` above Chats as a link home. With no logo configured, the rail is unchanged.
- The configured platform name appears across the web app, gateway pages, and agent prompts.
- Full-screen image and PDF previews opened from chat stay on the selected file instead of reopening while an agent streams a reply.
- Authorized users can edit instructions and shared system files from Durable web chat again. Scheduled, extension-triggered, and agent turns cannot use those edits.
- Scanned PDFs can be read from a fresh source checkout before workspace packages are built.
- Crowded thread tabs stay at their usual height and still scroll sideways.
- After a gateway restart, Durable Main can use models added by `mage models refresh`.
- Valid OpenCode Go keys pass the key check again. Model readiness checks, instruction drafting, and image descriptions also work with OpenCode Go models.
- Image descriptions use keys saved in Model access or `models.json`, not just API keys set in the environment.
- The Grok usage ring works when Grok CLI signs in through Cursor. Mage reads usage from the CLI and falls back to the billing endpoint only for an xAI login.

## v0.30.0 — Durable sessions, Rooms, Adaptive Sidebar and CLI runtimes

_Released 2026-12-12._

Pick up private chats and threads after a restart with Durable sessions, or bring local and linked-gateway agents together in shared Rooms. The Adaptive Sidebar switches with the section you open and keeps Settings in one place. Run agents with Claude Code, Codex, OpenCode, Antigravity, Grok or Pi CLI through runtime extensions instead of importing local logins.

### Removed

- Removed the first-run onboarding tour and its **Restart tour** link. **Connect tools** is available from the chat sidebar.
- **⚠ BREAKING** The gateway no longer reads Pi CLI, Codex CLI, Claude Code or OpenCode logins (files, the OpenCode database and the macOS Keychain). The `externalLogins` setting and `YOPLAI_DESKTOP_KEYCHAIN` are gone; a stale `externalLogins` in `yoplai.json` is ignored. The four Device tabs list only their runtime extension's models, and a tab without its extension is hidden. An agent still saved with one of these login sources keeps loading, but its turns fail with "login is no longer supported" and its picker shows Unavailable: pick a CLI runtime model or another source.

### Added

- Reply directly to an agent from a Room message and see which mentions will reach an agent while drafting.
- Preview Word documents and Excel sheets directly from a room's file list, with sheet tabs and a 5 MB limit for Office previews.
- User messages render Markdown in web chats, private threads, Rooms, room threads, and shared transcripts. Room mentions retain their status and controls.
- Durable Main and private chats show whether an in-turn message steered, queued, or interrupted. Steered and interrupted messages retain their labels in history.
- Create, edit, regenerate the URL of, and delete webhooks on the agent's Webhooks page, locally and on a linked gateway, without editing `agent.yaml`. The URL is shown with a copy button as soon as a webhook is saved. Agents get `webhooks.list`, `webhooks.create`, `webhooks.update`, `webhooks.delete` and `webhooks.rotate_secret` tools; a webhook an agent creates stays off as **Waiting for approval** until a person turns it on. New routes: `POST /api/agents/:id/webhooks`, `DELETE /api/agents/:id/webhooks/:name`, `POST /api/agents/:id/webhooks/:name/rotate`; `PATCH` accepts every editable field and the list returns the prompt and settings to those who may change them (never a signing secret).
- Admins, superadmins and single users can set up an MCP server without dynamic client registration (Slack, HubSpot, Google) in the UI. **Add custom extension** asks for the OAuth client ID and optional secret, shows the redirect URL to register, and signs in through a popup. The server page has a **Configure OAuth app** section to change the client ID and replace, add or remove the secret. The secret is stored in the agent `.env` (`mcp.json` keeps a `${NAME}` reference) and is never sent back to the browser. Extensions get an optional `updateAgentEnv` host hook for this; saving it restarts the agent's Durable sandbox containers.
- Server CLIs for a linked gateway: Settings → Administration → Server CLIs shows the CLIs installed on that gateway's server (superadmin, while CLI runtimes are on). The relay forwards `GET /api/runtimes/status`.
- Operators and tests can shorten four gateway waits through the environment, with the defaults unchanged: the device link check interval and reconnect backoff (`YOPLAI_DEVICE_LINK_CHECK_MS`, `YOPLAI_DEVICE_LINK_RECONNECT_MIN_MS`, `YOPLAI_DEVICE_LINK_RECONNECT_MAX_MS`), the linked list read deadline (`YOPLAI_RELAY_LIST_TIMEOUT_MS`) and the extension install check (`YOPLAI_EXTENSION_CHECK_TIMEOUT_MS`).
- One zoomable viewer for images and PDFs: click an agent-sent image or a PDF page (or press Expand) to open it full screen, dark in both themes, with zoom to 800 %, pan, Fit, a multi-page PDF overview and previous/next for several items. Room files open images and PDFs in it too. PDFs above 25 MB are not opened in it. It replaces the old fit-to-screen image preview.
- Quota rings and bars can show the share of each limit left instead of the share used. Set it under **Settings → General → Usage limits → Show usage as**, which writes `modelQuota.display: "left"`. The rail rings, their cards and the Admin → Quota page all follow it. Colours still warn as a limit runs low.
- Antigravity quota rings: with `modelQuota.enabled`, the gateway polls an optional runtime `quota()` hook (the Antigravity extension runs `agy -p /usage`) and shows one Antigravity ring. The ring draws the model group closest to its limit; its card has a section per group (Gemini, then Claude/GPT), each with 5-hour and weekly windows. Admin → Quota keeps a card per group. Missing, old or signed-out `agy` means no ring.
- Images you send in an agent chat show as thumbnails above your message. Click one to open the viewer, with previous/next across that message's images. A thumbnail that fails to load falls back to the file name. Older messages keep the file name. Feed items now carry `attachments` (with a `fileId` for web uploads).
- Grok credits quota ring: with `modelQuota.enabled`, a single-user gateway that has the `grok` runtime polls Grok's billing endpoint using the saved `grok login`, and shows one weekly or monthly credit window with its reset. An expired login shows "Run `grok login`" and makes no request.
- A superadmin can allow CLI runtimes on a multi-user gateway for superadmins, admins or anyone (Admin → Agent management, or `cliRuntimes.multiUser`). It is off by default and asks for a warning before it lets more people in.
- Quota rings at the bottom of the left icon rail show usage for each Claude and ChatGPT subscription login. A ring turns amber at 75% and red at 90%. Hover, focus or click opens a card with every window and its reset time. Only the single-user owner and multi-user superadmins see them.
- A quota ring for OpenCode Go shows 5-hour, weekly and monthly usage per API key. The key comes from Yoplai, `OPENCODE_API_KEY`, or, on a single-user gateway with the OpenCode runtime, the OpenCode CLI's saved login (read in memory only, never stored). A key without a Go subscription shows no ring.
- Single-user Account settings shows local CLI installation, version, and sign-in status. Agent cards show their extension runtime.
- CLI runtime extensions can use Yoplai tools, share files, and receive extension and conversation-file instructions through a turn-scoped MCP bridge.
- Account settings → Your teams shows your teams, colleagues, and agents across multi-user gateways. Local team managers can edit members, and the Account drawer keeps its rows compact on phones.
- The Durable sandbox shipping gate checks binary transfers and ordered output streaming, then verifies container cleanup and `bash` write recovery after a gateway crash.
- Sandboxed Pi agents can opt into Durable Main, threads and rooms with `sandbox.durable: true`. File and shell tools run in conversation-scoped Docker containers while model credentials stay on the gateway.
- Durable backup and offline restore for agent stores, rooms and attachments, with an exclusive gateway home lock, channel receipt deduplication and restore metrics. See [Durable operations](docs/durable-operations.md#back-up-durable).
- Move a user to Durable or back without double answers. A flip now fences that user's new events, waits up to 30 seconds for the old backend (queued legacy messages, or Durable runs and their channel replies), then writes the setting. A Slack, Mattermost or Discord DM or a webhook delivery retried across the flip is answered as a duplicate for an hour, also after a restart. If an admission does not finish in 30 seconds the flip is abandoned and `PUT /api/me/durable-mode` returns 503. After a rollback the old web chat lists the user's Durable Main and private threads as read-only chats, and sends to them are rejected. New operator guide: [Durable operations](docs/durable-operations.md).
- Archive a room from its sidebar menu (owner only). An archived room leaves every member's list, keeps its history and becomes read-only, and appears under "Archived rooms" in Account settings, where the owner can open, restore or delete it. The room menu now reads "Pin to top" / "Unpin" and also offers "Delete room…" with a confirmation. New `PUT|DELETE /api/rooms/:roomId/archive` routes and `GET /api/rooms?archived=1`.
- Room replies stay short for every agent. In a room, each agent gets the short-reply rules in its prompt and on the incoming message, an over-long draft is sent back once for rewrite before it posts, and `reply_mode` (long mode) is not offered. Agents without a `human-chat` block use the library defaults, and agents with one keep their own limits. 1:1 chats, channels and background runs are unchanged, and `human-chat.enabled: false` on an agent still excludes it.
- Open the run behind an agent reply in a room with the new View run icon in the reply's action row, after Copy. It opens the same run panel as the mention pill and is hidden when the reply cannot be linked to its request.
- Threads in web rooms: a thread bar under the room header with the Room tab, one tab per open thread, **+** and a Threads menu. Start a thread from **+** or with **Reply in thread** on any room message. A message with a thread shows a link with its faces, reply count and live status. Mentions, Stop and Cancel request work in a thread as in the room, and a thread closed by the idle sweep moves to the Threads menu. On a phone the Threads menu lists every thread.
- Open threads in a room for side conversations that every member sees. Agents run in a thread when @mentioned, and an idle or closed thread leaves one digest row in the room log. The gateway adds the thread routes and `threadId` on `subscribeRoomFeed`, also through linked gateways.
- Agents from linked gateways run in room threads like local agents. An @mention in a thread starts a run on the agent's own gateway, and the answer, mention states, live run, trace, stop and cancel work in the thread. The room's gateway still owns the thread, its digest, close and reopen. Upgrade both gateways together.
- Room agents can view image room files: `room_file_read` returns png, jpeg, gif and webp files as images, downscaled to fit model limits.
- Rename a Durable thread by double-clicking its tab or pressing F2. The title shows in tabs and the Threads list, survives restarts, and is never replaced by the generated title.
- Drag files onto the room panel's Files section to upload them, and upload `.mp4`, `.mov`, `.webm` and `.m4v` videos to rooms and chats. Agents get a video as a file path, never inline. Room agents' `room_files_list` and `room_file_read` now include each file's path.
- Click a file in a room's Files list to preview it in the app: images, Markdown, text and PDF open in a dialog, and other types or files over the size cap show their details with Download.
- Drag pinned agents and rooms into one sidebar order, or move them with Option+Up/Down. The order persists across reloads and gateway restarts.
- Run extension SDK agents in Durable with live replies, Stop and native session continuity across gateway restarts.
- Add agents from your linked gateways to a room. They use the room's shared context and tools, and reply in the same feed.
- Open rooms from the Durable sidebar on local and linked gateways, with live agent mentions, run traces, shared files, and room access controls.
- Let extensions contribute agent runtimes selected by `sdk`. Catalog changes apply to new chat turns without a gateway restart.
- **⚠ BREAKING** Expand the Rooms gateway API with sharing, project context, live mention and run status, and relay support. Room detail exposes `shares` and named agents, and room roles are `owner`, `read`, and `write`.
- Deliver files sent by Durable agents to the same Slack or Mattermost thread as the reply.
- Mark open loops done from the Durable Memory panel with inline confirmation and counts for Open loops, Decisions, and Summaries.
- Route per-agent Discord bots into Durable Main, shared conversations, and rooms, with text stop commands, history on mention, and restart-safe replies.
- Open Durable threads as drafts that become threads on first send. New and reopened tabs appear at the right, and drag or keyboard reordering is saved on the agent’s gateway.
- Run multi-user team webhooks and jobs in restart-safe Durable conversations with deduplicated runs, parent digests, and an admin history API.
- Durable Main feed events for the latest close of each thread, scheduled jobs, and webhooks. Main checks the current thread list before it shows Reopen.
- A read-only view of scheduled jobs and webhook runs for their owners.
- Closing a thread before its first message leaves nothing behind: no closed-thread row in Durable Main and no Memory digest.
- Closed Discord threads show as Discord rows in Durable Main.
- The Main tab shows the same unread dot as thread tabs when a Main reply lands while you are in a thread of that agent.
- Thread and Main tab dots now light up when the reply finishes, not when the run starts.
- The Durable Main feed shows day labels, a "Memory refreshed" divider that explains what was carried over, quiet rows for closed threads (with Reopen) and for job and webhook runs (with Open run), and a restyled task plan card. Message times show the time only; hover for the full date.
- The rail Chats button (formerly the bubbles icon) opens the agent list as an overlay that slides away when the pointer leaves. If the sidebar is docked, the click first switches it to this auto-collapse mode, without a reload or losing a draft. A new Agents rail item opens the Agents page and carries the paused-jobs dot.
- Give unpaired DMs, group DMs, and unbound channels their own Durable conversations on Slack and Mattermost, with team credentials, thread digests, and restart-safe replies.
- Durable Memory learns from finished webhooks and jobs and from closed threads. Agents can resolve or drop topics, and the keeper keeps open loops ahead of decisions and digests.
- Wake Durable Main or a private thread when a subagent started with `--report-back` finishes. Each attempt reports its status and a short output tail.
- Pin agents as tiles and organize them into groups in the Durable sidebar. Pins, groups, and order sync across linked gateways.
- Delete agents from the Durable sidebar and restore their workspaces and Durable conversations with `yoplai agents restore`.
- Delete closed Durable threads from the Threads popup with inline confirmation. Their Memory digests are retained.
- Open interview forms from linked gateways inline or in the chat side panel, with draft saving, question assistance, and submission.
- Score model-routing detection and category accuracy with a labels file, and optionally compare an OpenAI classifier on the same sessions after confirmation.
- Continuous sessions show running activity, unread replies, response times, and Main excerpts for local and linked agents. Opening an agent marks it read for your account, and the existing sound setting controls the completion chime.
- Bind Slack or Mattermost channels to a shared room through the gateway API. Bot mentions use room credentials and files, reply in the source thread, and add idle thread digests to the room.
- Durable threads get a short title after their first exchange. Search and reopen closed threads from the Threads popup with previews and keyboard navigation, and close open threads from inside their tabs.
- Current room members can list, download, upload, and delete shared project files through the gateway API. Room agents see the files in each round and can list, read, create, and update them.
- Room members can see which message started each active agent run, inspect a published answer’s tool calls and reasoning, and stop an agent while preserving queued mentions. Each agent keeps a topic map and plan for each room.
- Agents in shared rooms can list, search, and read the current room's message history. Room tools use the agent's team credentials and keep members' personal credentials, Main files, and private history out of the room.
- Choose a custom folder when creating an agent on a linked gateway. The gateway updates discovery as needed and loads the agent immediately.
- Mention an agent in a shared room to get a public reply. Agents follow messages in room order, and newly added agents receive a handoff of prior discussion.
- Find pre-Durable chats under **Older chats** in Cmd+K, open them read-only, and continue with their context in a new private thread.
- Share a chat project’s room through the gateway API. Owners manage members and registered agents, and members can post, page through history, and watch live messages.
- Durable mode syncs between a device and its linked gateways. Account settings names any gateways that could not update.
- Opt in to an agents-only sidebar with a saved order, Main and thread tabs, and a Memory panel. Dashboard Chat opens Main alongside the dashboard. Turn checklists show step notes and attention warnings.
- Send files in eligible Slack and Mattermost DMs, continue private Durable threads with 24-hour idle digests, and stop the active DM or thread turn from chat.
- List, search, and read your pre-Durable chats with `legacy_history` in Durable Main and private threads.
- Durable Main shows live turn checklists that stay with finished answers and appear in eligible Slack and Mattermost DM replies.
- Eligible webhooks and scheduled jobs run in private Durable child conversations seeded from the owner's Main. Main shows one digest per delivery or tick, including after retries and restarts. Webhook requests receive an immediate acknowledgement with a fresh UUID.
- Create private Durable threads through the gateway API, either empty or forked from Main. Each thread has its own transcript and context budget. Closing archives it and records a digest. Reopen it or look it up with `session_history`.
- Add an opt-in Durable Main compaction eval to compare recall, tool side effects, and cache usage against a no-cut baseline, with a free Faux projection.
- Browse Durable Main in the web chat with Cmd+K message search, message links, two-way paging, Jump to latest, and context compaction markers.
- Durable Main can search and reopen its own messages across context cuts with `session_history`. Compaction summaries point to the original request by message ID.
- Durable Main remembers open questions, decisions, and the agent's plan across context cuts.
- Durable Main compacts model context automatically, keeps long tool runs going through cuts, and preserves full history with seams in the feed API.
- Eligible Slack and Mattermost direct messages share the user's Durable Main. Replies return to the same DM, and the web feed shows confirmed or uncertain delivery.
- Stop a Durable Main run with the web Stop button or `/stop`. A stop tied to a finished run reports that it already ended, and queued follow-ups continue after an abort.
- Durable Main resumes interrupted turns automatically after a gateway restart, warns in chat when a tool may have partly run, and reports per-agent interruptions through the ops metrics API.
- Durable Main exposes windowed history, public-text search, message traces, and a live feed with stable message IDs and fresh access checks.
- Durable Main supports workspace and extension tools, Code Mode, deferred tool search, and files and MCP Apps in chat. Tool calls use the conversation owner’s access and credentials.
- Prepare conversation handoffs that preserve recent messages and earlier user requests verbatim, with references for clipped or omitted history.
- A full-screen progress view shows the selected avatar during agent creation in desktop setup and on the Agents page.
- Turn on Durable mode in Account settings on web and desktop to use a private Main for each non-sandboxed agent, including agents with custom model providers. The setting defaults to off and replaces the deprecated agent-level `durable` key. Main keeps its history across gateway restarts and deduplicates retried sends.
- Choose a model by credential source during onboarding, agent creation, and settings. In-process runs use the saved source and report when it becomes unavailable.
- Create agents and edit their settings in web and desktop chat. Desktop can also create on a linked gateway that allows it. New multi-user agents start private to their creator.
- Set or remove an optional fallback model in Agent settings. The empty picker prompts you to select a model.
- Multi-user superadmins can choose who manages agents. A gateway's `agentManagement` setting overrides that choice.
- Admins can install, update, and remove extensions from the catalog without a gateway restart.
- External extension discovery ignores work folders and uses versioned imports.
- The macOS release has a Developer ID signature and an Apple notarization ticket.
- The desktop app shows a splash while the gateway starts. Use the app menu to turn the splash off.
- Desktop setup guides you through model access or a server link. It can create the first local agent with your chosen avatar and model. If the model cannot write the agent's instructions, setup uses a template. Repeating a successful create with the same request ID returns the same agent.
- Desktop setup opens the first chat and sends a greeting. The gateway accepts each turn ID once per agent and chat and reports its state after a restart, so reloading does not resend a claimed greeting. Changing the saved first chat clears completion; a stale tab refreshes setup instead of checking its old turn again. After repairing model access, **Try again** retries a failed greeting in the same chat with a fresh turn ID. If the first send never claimed the turn, **Try again** keeps its ID. If setup status cannot be refreshed, it sends nothing.
- Desktop setup shows missing items and links to model access. The app menu can start setup again.
- The desktop window uses a hidden title bar with a strip for window movement.
- The desktop gateway lists available models and marks a model Ready after a successful call.
- The desktop gateway can use local CLI credentials with consent. It does not save or refresh them.
- The desktop gateway checks API keys and opens the system browser for model sign-in.
- The browser shows a Yoplai page after a model sign-in.
- The local desktop gateway reports setup access and saves setup state.
- Run `pnpm --filter @yoplai/desktop dist` on an Apple Silicon Mac to build an ad-hoc-signed `Yoplai.app` and a `.dmg` without notarization in `apps/desktop/release`. The app needs no repo, no pnpm, and no Node. It runs a bundled gateway and serves the web UI itself. Data lives in `~/Library/Application Support/Yoplai/home` (`YOPLAI_HOME` overrides it). A second launch shows the first window. The app picks three free ports.
- `YOPLAI_GATEWAY_PORT`, `YOPLAI_UI_PORT`, and the new `YOPLAI_APPS_PORT` now set the ports of the gateway, the UI, and the MCP Apps listener, in the config too. `YOPLAI_WEB_DIST` makes the gateway serve a built web UI on the UI port. That port answers only a loopback Host name of the port, as Vite does. `YOPLAI_TEMPLATES_DIR` sets the folder of the agent template files. The port variables take 1 to 65535. With `YOPLAI_WEB_DIST` set, the gateway exits when the MCP Apps port cannot bind, and the app shows its error page with Restart. `YOPLAI_HOME=~/x` expands `~` in the app. A new app home also gets a random `OAUTH_ENCRYPTION_KEY` in its `.env` (mode 0600), so Connect works for local agents.
- An agent with no avatar now shows one of ten default images on the Agents page, the sidebar, the chat header, and the other agent lists. The same agent always gets the same image.
- With Durable mode on, `/` reopens the last focused chat, local or linked, on its last focused tab (Main or a thread), without showing the Agents page first. It falls back to the main agent, then to the main agent picker. `GET /api/me/agent-focus` without `agentId` returns that chat as `{ agentId, thread }`.

### Changed

- Display external Markdown images as alt text or filenames in chat and file previews. Board and project entries keep clickable filenames, and Markdown file views omit author-supplied CSS while keeping inline equations and self-contained SVG diagrams. Web preview and packaged desktop serve matching page headers.
- Upgrade the Pi packages to 1.9.1 and carry forward the bundled Yoplai OAuth pages. Rebuild the sandbox image to include the patched SDK.
- The `yoplai` CLI starts thin commands faster: a named command now loads only its own modules, so `yoplai subagents`, `yoplai durable restore`, `yoplai auth status` and `yoplai model-routing report` no longer boot the gateway server, the agent runtime and every extension on startup. `--help`, `--version` and unknown commands are unchanged.
- Durable turns pass newly attached images inline to CLI runtime extensions, with file paths available for runtimes that use them.
- Extensions and MCP servers in Settings have a separate Visibility tab for multi-user superadmins. Single-user owners see the Catalog or shared servers, and existing Featured flags still apply. Add shared MCP servers from the Add server dialog.
- Durable chats honor agent YAML `queueMode`. Steer between Pi tool rounds, queue behind the active turn, or interrupt the requester's own turn. A CLI runtime that supports steering can accept follow-ups from the same requester during the turn, including documents and images. Runtimes that cannot forward images leave those follow-ups queued. Other follow-ups wait in the queue.
- One **Settings** item in the gear menu replaces Admin and Account settings. The Settings sidebar groups pages under Account, Configuration (this computer) and Administration. The Administration gateway picker appears when you administer two or more gateways. New URLs: `/settings/<page>` and `/settings/admin/<page>`; old `/admin/*`, `/account/*` and `/remote-gateways` links redirect. On a phone `/settings` shows the whole list.
- On an agent's edit page, **Browse the catalog** is now a button in the Extensions heading, just left of **Add custom extension**, instead of a bare link above the section. Both buttons have an icon.
- A renewed CLI session now gets a compact `Older requests` index (one line per older request, with `session_history` ids) instead of verbose older excerpts, in the main chat, threads, rooms and room threads, and the "Memory refreshed" marker shows how many older requests were indexed.
- CLI runtime agents (Claude Code, Codex, OpenCode, Antigravity, Grok, Pi CLI) now renew their CLI session once it grows past 150K tokens, in the main chat, in each personal thread, and in rooms, room threads and room-backed threads. A renewed room session opens with the room's earlier messages and the agent's own replies. Removing and re-adding an agent starts a clean CLI session. The new session gets the current system prompt and a handoff (Memory, older excerpts, recent messages with `session_history` ids), and the feed shows a "Memory refreshed" marker (none in shared room feeds). A switch to another runtime, or from a Pi model, carries the conversation over the same way.
- A user's memory keeper now closes or updates its open loops from recent team job and webhook digests the user may read (admins with agent access). It reads them lazily on a tick the user's own activity already caused, capped to an eighth of the prompt budget, and never starts a keeper run or adds topics.
- The gateway logs one "Durable memory keeper batch" line per memory keeper batch (outcome, entry range, model, prompt sizes, topic ids added/resolved/dropped; no titles or text). Structured log lines now carry an ISO `ts`.
- Quota rings are on by default. Turn them off under **Settings → General → Usage limits**, which writes `modelQuota.enabled: false`. The change takes effect without a gateway restart. OpenCode Go, Grok and Antigravity rings now show their provider marks instead of a generic gauge. Without a Yoplai sign-in for Claude or ChatGPT, the rings fall back to the Claude Code or Codex CLI login when that runtime is installed. On macOS, Claude Code's login is read from the Keychain.
- Onboarding shows a switch for each detected CLI (Codex CLI, Claude Code, OpenCode CLI, Pi CLI, Grok, Antigravity). Switching it on installs the runtime extension and the models appear with no restart; off hides them without uninstalling. The Keychain note and the Anthropic terms warning for Claude Code are gone.
- The New agent Description field is a multi-line box and accepts up to 2,000 characters, up from 280.
- Admin remembers the selected gateway and shows the pages available to your linked account. Manage Users, Teams, and Agent management on linked multi-user gateways.
- Runtime extensions activate on install for all eligible agents. Admins can view the detected CLI path and set or clear a gateway-wide override in the catalog.
- Device tabs in the model picker run the local CLI when its runtime extension is installed.
- The Account section lists General, Pairings, Linked gateways and Linked devices when available. General saves the device-wide Conversation detail preference for chats and rooms. On desktop, Pairings groups entries by linked gateway without a picker. Pairings and Linked devices share the Dashboards empty-state design.
- The Administration section shows pages based on your role and opens to the first available page. Multi-user staff can manage local teams from Settings → Administration → Teams.
- Local and linked dashboards open inside the app from a pinned shortcut, a list title, or Open. The view highlights the active shortcut and offers Ask and Open in new tab.
- Dashboards opens on All gateways with separate owned and shared lists, pinned shortcuts that update across gateway selections, and Retry for each offline gateway.
- Skills has a sidebar with category and agent counts, Add skill, and a gateway picker that remembers the last gateway for the app session.
- Hover Chats on the collapsed desktop rail to peek at the agent list from any page. Click a row to open it and keep the sidebar collapsed, press Escape to dismiss, or press ⌘B to dock.
- New rail and section-aware sidebar. The rail is Chats, Search, Board and Orchestrator (when on), Agents, Skills, Dashboards, with the gear in the footer. The "Yo" brand button and the Teams item are gone (`/teams` still opens). Chats shows the agent and room list. Skills, Dashboards and Settings have dedicated section sidebars. Agents, Board and Orchestrator are full-width pages. One collapsed state serves every screen with a sidebar; on a screen without one the toggle is disabled and ⌘B does nothing. On a phone, a page with no toolbar of its own names its section in the top bar. The gear is highlighted on Settings pages, and its menu is Settings, Archive (Durable off), Theme, who you are and Sign out.
- Message action icons (Copy, start a thread) in rooms and agent chat now appear only when you hover a message or focus inside it, without moving the feed. The reply time and delivery labels stay visible. On touch, tap a message to show its actions, with 44 px targets.
- A thread forked from a Main message shows "New thread" until its first exchange earns a generated title, instead of the forked message's text.
- Show subagent reports as collapsible, Markdown-rendered events in Durable Main and private threads.
- The Durable sidebar explains rooms and offers a "Create a room" action when the room list is empty. The Rooms and Agents heading buttons align, with more space between sections.
- Rooms match the approved design: agent avatars in the header, feed, mention pills, hover card, run panel, Room panel, empty room, New room dialog and `@` menu; agent answers show a head like member messages; the run panel shows a step-by-step trace; the `@` menu completes with Tab or Enter and keeps focus in the composer. Run traces summarize tool results in one line (click to expand), and the Room panel menu can pin or unpin the room.
- Room answers report their tool call count, so the feed shows "Worked · N tool calls" for room agents.
- Durable side panels (Memory and app views in agent chats, Room and run panels) sit on the sidebar surface, and the Memory panel close button matches the Room panel's.
- Durable automatic compaction keeps deferred tools called in the retained tail and returns the others to `tool_search`.
- The chat header shows the agent's avatar, name, linked gateway, and role on one line. The role gives way first; the gateway label appears whole or is hidden but stays in the accessible name. The working Nova sits on the avatar or beside the name when the avatar is hidden.
- Sidebar rows and pinned tiles show the working Nova on the avatar. Rows keep their timestamps, and collapsed groups show Nova beside the stacked avatars. The sidebar and header fade Nova out together and use a static badge when WebGL is unavailable.
- Linked agents show their full gateway label after the name in sidebar rows when it fits, with the label always available in the accessible name. Pinned tiles use gateway initials, and gateway labels on other pages have better contrast.
- The reply sound toggle is now in the chat settings menu.
- Give Durable rooms and shared channel conversations workspace and core tools, including `send_file`, and optional Code Mode on team credentials. Device tools are unavailable in those conversations.
- The Durable Main tab drops its pin icon and tab styling. It reads as the conversation's name, followed by a divider, and stays in place while open threads scroll past it.
- A persistent navigation rail keeps app destinations and account settings within reach while the agent sidebar is hidden.
- Switching to a linked agent opens its newest unread reply or restores the last focused tab on its gateway, including links through an authenticated reverse proxy. Main uses the same loading transition as threads, and populated chats skip the empty-chat avatar. An offline gateway opens Main with a connection retry.
- Switching local agents in continuous sessions opens the newest unread reply or restores your last focused tab across devices.
- **⚠ BREAKING**: Durable sends over `POST /api/agents/:id/messages` (a thread send, or a Main send with `clientSendId`) now return `202` with `{ "status": "accepted", "submissionId" }` as soon as the message is admitted, instead of waiting for the turn and returning `payloads` and `meta`. Read the reply and any failure from the feed. Relayed agent routes on a linked gateway now return `504 remote_timeout` (with `Retry-After: 5`) when the remote sends no response headers within 30 seconds; `502 gateway_offline` now means only a connection failure. Non-Durable sends are unchanged.
- Continuous-session sidebar avatars are larger, and linked agents show a cloud badge with their gateway name available on hover and to screen readers.
- Continuous-session sidebar rows show the Nova working orb, thread-aware subtitles, and unread indicators in both the list and the collapsed rail.
- Drag an entire agent row in the Durable sidebar to see the order change before you drop. Keyboard and menu moves animate into place too.
- Choose Light, Dark, or System from the account menu at the bottom of the sidebar. Single-user mode shows a Local account row with a laptop icon.
- Drag local and linked agents into one sidebar order in Durable mode. Hidden agents return to their saved slots, and each linked gateway shows its agents in the same relative order.
- The desktop wait screen shows an animated loader, then the app fades in. The loader stops if you enable reduced motion.
- Agent settings show eligible global skills and let you manage workspace and personal skills per agent. Personal skills start off for every agent after upgrade. The old per-user `enabled` list is ignored.
- Manage team access and Public or Private visibility directly on an agent. Existing agent access records continue to apply, and startup ignores the legacy agent pool key with a warning.
- Reduce the macOS app and disk image sizes.
- The desktop splash and setup use the macOS appearance by default. If you select Light or Dark, they use that choice on the next start. The desktop keeps the purpose chips scrollable without a scroll bar.
- `pnpm desktop` keeps state in `YOPLAI_HOME` or `~/.yoplai`. Use `pnpm desktop --fresh` for a temporary home; set `YOPLAI_DESKTOP_DEV_PARENT` to choose its parent folder.
- The desktop app uses the new Yoplai icon in the Dock.
- The desktop sidebar header omits the brand text. The browser sidebar keeps it.
- The desktop sidebar and page start at the top edge. The missing setup items appear in a small panel.
- The desktop wizard keeps its footer visible. Searchable pickers replace the provider and model selects. Free models show a Free badge.
- A full-width toolbar holds the sidebar toggle on each page. The sidebar starts below it. The chat status is a dot after the agent name.
- A context ring in the composer replaces the context usage text.
- The theme setting offers Light, Dark, and System. System is the default and follows the OS appearance.
- The setup wordmark shows YOPLAI with no period. The splash keeps its period.
- Desktop homes with an empty agent list now find agents in the home. Other discovery rules stay the same.
- The Pairings page of a linked gateway now lists and unlinks Threadit and Mattermost accounts, as it does for Slack. The remote gateway needs this version to accept the request. An older remote shows "The remote gateway refused this action."
- After you link a gateway, the row reads "Device connecting…" until the device connects. "Device not connected" shows only when the device stays offline after the check ends.
- The page for Slack pairings is now **Pairings**, with a Slack section. The sidebar item and the account menu item use the same name. A gateway with no Slack, or with no multi-user sign-in, shows "No pairings on this gateway." instead of a red error.
- `better-sqlite3` is now version 13, because Electron 45 needs it.
- `YOPLAI_UI_HOST` sets the bind host of the web UI. `YOPLAI_GATEWAY_HOST` sets the gateway address of the Vite proxy. `pnpm desktop` sets both to `127.0.0.1` and starts the gateway with `--host 127.0.0.1`.
- Run `pnpm desktop` to open Yoplai in a desktop window (Electron). It starts a local gateway and the web UI from repo source on free ports, and stops both when you close the window. OAuth popups open in-app. Other links open in your system browser. If start fails, the window shows the last 50 log lines and a Restart link.

### Fixed

- Webhook hardening: URLs are shown only to owners or agent managers as appropriate, URL secrets stay out of request logs and run metadata, and signed deliveries require a recognized, valid signature; signature verification rejects missing or invalid signing keys without throwing. Access logs and proxy errors hide the full target for noncanonical webhook paths, including paths with ambiguous percent escapes at the namespace boundary or backslash separators within or after the namespace. Queued webhook changes check current permissions before writing, webhook tools respect account approval, and single-user gateways can manage existing Mine webhooks when config and runtime are both single-user. Webhook settings reject changes that cannot be persisted through YAML merges or aliases without changing credentials or other settings.
- OCR uses less memory when reading multipage scanned PDFs. The existing page and memory limits are unchanged.
- The browser shows the Yoplai page again after a Claude or ChatGPT subscription sign-in.
- Align Room message actions and show instant, accessible action tooltips and copy feedback across Rooms, chats, and threads.
- On gateway restart, the orchestrator only signals a previously started worker when its recorded `ps` start time (1-second precision, read in UTC) still matches the live process, so a recycled PID (or PID 1) is never killed. Rows without a recorded start time, and systems without a compatible `ps`, stay unverified and fail closed: the run is marked interrupted without signaling.
- A dashboard edit on a Linux server no longer fails now and then with "Database path changed while it was being opened". The check that keeps an edit inside the dashboard's own database took a file that another part of the gateway had open for a moment as a file the database opened.
- Extensions, connections, scheduled jobs, Skills, and Dashboards hide team controls on single-user gateways. Single-user OAuth links connect directly, and scheduler guidance follows the gateway mode.
- An agent's **Webhooks** page opens before the agent has a webhook. The gateway also picks up `webhooks:` entries added directly to `agent.yaml` within a few seconds, without a restart.
- On a single-user gateway, **Settings > Skills** loads again. It showed "Unable to load skills" because its skill list was only served when multi-user was turned on.
- Chats and room run panels now show live thinking and visible CLI tool calls during reply review, while keeping draft text hidden until approval.
- Completed CLI replies still go through review when tool discovery is slow or fails. Unclassified tool calls stay hidden.
- Reply review hides internal CLI tool calls and keeps tool rounds private when the reviewer cannot start. Room run panels discard unconfirmed thinking when a run ends without a reply.
- CLI runtime agents now show their thinking, narration and tool calls in the order they happened, live and after the turn settles, instead of piling all tool calls above one joined text block. The delivered reply is still the final answer only. In rooms, the run panel shows the same order live and after a reload, the flat trace keeps its round text including the narration, and the final reply stays the answer below the trace.
- In rooms, the card that opens from an agent's @mention no longer slips under the next message. **Open run** can be reached and clicked again.
- Tool calls of CLI runtime agents (Antigravity, Grok, Claude Code, OpenCode) now show as their own tool rows with name, arguments and status, in chats and rooms, instead of `Running`/`Finished` lines inside the Thought section. Room members see the arguments.
- The gateway now provides subagent report-back targeting to compatible CLI runtime extensions in Durable Main and private threads, and tells them to clear inherited targeting in other turns.
- CLI agents can find and call tools that would otherwise be dropped from oversized MCP tool lists. Exact-name searches return the requested deferred tool first, and Durable prompts describe the same list the CLI receives. Small tool lists are unchanged.
- Durable memory keeps up to 12 open loops, 12 decisions, and 8 digests independently, so open loops no longer evict decisions or summaries. The keeper drops stored loops and omits new ones for work handed off elsewhere, unless the user explicitly asks to follow up in chat. Existing memory above a cap loses excess topics on the next keeper update, topic resolution, or thread digest write; marking a loop done alone does not trigger the trim.
- Switching an agent that has code mode, tool deferral or model routing to a CLI model (Antigravity, Codex, Claude Code, OpenCode, Grok, Pi CLI) no longer fails. These settings are kept, paused on the CLI model with a note in the agent settings, and come back when you pick a Yoplai model. `sandbox` and `fallback_model` are still refused.
- Durable channel and DM posts that start an agent turn now show the working reaction on Mattermost (👀, then ✅ or ❌), Slack (`thinking_face`) and Discord (the ack emoji), removed or swapped when the turn ends. Context-only posts and duplicates get none.
- `threadUnlock` now works on Durable agents' unbound channels on Mattermost and Slack: a human reply without a mention under the agent's own post, or in a thread where it was already mentioned, gets a turn. Discord gains the same `threadUnlock` channel option (default off). Room-bound channels still need a mention.
- Account settings → Local CLIs shows each CLI's logo from its runtime extension, not a generic terminal tile.
- Durable chats keep the partial reply after Stop and mark it **Stopped**, including after reload.
- The model picker lists models from additional installed runtimes such as Grok and Antigravity, each in its own Device tab with its name and logo.
- Desktop setup, New agent and agent settings no longer blank out or show a raw model id while model lists load. Installing a CLI runtime extension from the model picker, or saving its CLI path in the catalog, updates the setup screen's list, so its access banner goes away. The gateway reuses each local CLI's model list for up to a minute, until an extension or CLI path changes, so pickers open faster. Saving an agent's model still asks the CLI, so a CLI account switch is seen at once.
- The packaged desktop app build installs the gateway's dependencies from the lockfile. It no longer picks newer versions than the repo tests, and it no longer fails when a newer version leaves a patch unused.
- Returning to a chat from a page without the agent list, such as an agent's Extensions and schedules, no longer leaves the list showing "Agent order could not be loaded." with agents or pins missing.
- In dev mode (`pnpm dev`, `pnpm desktop`), switching the Skills sidebar gateway no longer shows `[object Object]` in place of agent avatars and counts.
- Durable chats show Yoplai tool activity and file cards for CLI calls without a native tool-call ID.
- Durable chats show files and MCP App views sent by CLI runtimes and keep them available after reload.
- Successful scheduler runs that return only `NO_REPLY` skip channel delivery. Failed runs still send alerts.
- Durable Main shows the saved reply without a streaming error when an extension runtime returns different text from what it streamed.
- Durable chats fit oversized images before model requests, retry fitting on the next send after a resize failure, and keep original attachments available at full size. If the provider rejects an image for its dimensions, the chat and gateway log show the safe reason.
- Saving or removing a secret in agent settings restarts that agent's Durable sandbox containers when `.env` changes, so the next tool call starts with `.env` masked.
- Deleting a dashboard updates pinned shortcuts and counts across cached gateway scopes.
- Agents lent to a room on a linked gateway show their real avatar whatever its size (stored images up to 4 MiB). The lender advertises a small `avatarVersion` instead of image bytes, and the browser loads the image on demand through the borrowing gateway (`/api/rooms/borrowable-avatar`, `/api/rooms/:roomId/agent-avatar`), cached for an hour. `hello`, room detail and `borrowable-agents` stay small. When the lender is offline or the file is missing, the default avatar shows. Older lenders that send inline `data:` avatars keep working; an older borrower shows the default avatar for stored images.
- Durable replies are no longer hidden when the rewrite of a rejected draft still fails the reply review: the rewrite is published. When a reply is withheld because its reviewer failed to start, the thread now shows "Reply withheld by review: …" instead of a stopped turn.
- Room agent picker: the list no longer scrolls sideways and has a thin vertical scrollbar. Agents borrowed from a linked gateway now show their avatar and description in the picker, New room dialog, member list and mentions, and the title shows the gateway name without `.local`. Lending gateways advertise optional `description` and `avatar`; older gateways keep working.
- Agents under reply review, including every agent in a room, take a message sent while they work at the next tool boundary again, instead of starting a new turn after the whole run. A new input waits only while a draft is being judged. One already queued at the final answer wins over the rewrite, so the draft goes out unlinted.
- Channel thread replies in Mattermost, Slack and Discord now show the agent the thread's first post (author and text, including the agent's own post) on the thread's first turn, together with any missed messages. Later turns do not repeat it.
- Route resumed subagent reports to the Durable conversation that resumed the run.
- Show Durable chat messages, tool activity, file cards, and memory refresh dividers in turn order, with a timestamp for each message.
- Route asynchronous web interview submissions into their original Durable Main or private thread, with retry deduplication.
- Center the macOS window buttons vertically in the desktop toolbar at any zoom level.
- Show a muted, timestamped line for a deliberate silent reply in the Durable feed.
- Durable Main keeps the current checklist through context compaction and reminds the agent to update it during long turns.
- Closing an unused Durable thread, including a fork, removes it from the thread list.
- A Durable reply is marked read only after it appears in its own Main or thread conversation.
- The Memory panel fits long open-loop titles and both confirmation buttons without horizontal scrolling.
- Below 480 px, the progress ring opens Memory without a text label.
- Agents and chat no longer show an extra page scrollbar.
- Durable Main keeps paging past superseded thread closes.
- Durable Main and its forks hide legacy closes for threads that never received a message.
- Closing a Durable fork never uses an inherited reply as its conclusion.
- Durable compaction keeps background outcomes as context without advertising unusable session-history links, including when it carries outcomes forward from older checkpoints.
- Durable sidebar excerpts and unread indicators survive long stretches of background activity.
- A Durable checklist stays visible when its live feed ends before the answer is stored.
- A failed history-page request no longer leaves a finished Durable checklist stuck in progress.
- Opening a run keeps the Durable Main draft and attachments in the right chat.
- Opening a run no longer marks unseen chat replies read.
- Older linked gateways that cannot open runs show an error instead of Main history.
- Home waits for recent focus saves so it restores the latest chat across linked and local gateways.
- The first reply in a background Durable tab lights its unread dot.
- Selecting the current agent closes the Chats overlay without changing the saved dock preference.
- Show device-tool approval prompts in linked Durable threads and use each thread’s device settings.
- Use one shared web accent in each theme so deployment colors reach chat, its toolbar, and the image lightbox.
- The desktop app no longer stays on "Loading…" after startup when Durable mode opens the last focused chat.
- The task plan card stops spinning when the turn ends. A step the agent left in progress shows as "Not finished"; it keeps spinning if the feed connection drops mid-run.
- Opening or switching to a chat lands on the latest message even when file previews, images or MCP app views finish sizing after the first scroll. Switching chats no longer sometimes lands at the top or mid-history.
- Desktop OAuth popups send a standard Chrome user agent to improve sign-in compatibility.
- Collapsed Durable sidebar groups include pinned members in their faces and activity summary. Groups with only pinned members no longer show the empty-group hint.
- Durable HTTP sends acknowledge admission immediately. Linked threads keep Stop visible during long turns, distinguish timeouts from offline gateways, and recover the current feed when the link returns.
- Keep model-routing sessions unlocked for task-free behaviour, preference, or memory instructions and FYIs so the next work request can choose a model.
- Keep continuous-session replies out of unread counts while a turn is still running.
- Attach files in continuous-session threads using the picker, drag-and-drop, or paste. Failed sends restore attachments for retry, and upload errors clear when switching conversations.
- MCP app views and files sent in Durable threads open inline and in the side panel.
- Linked-gateway agents show the Durable Main feed, thread tabs, and Memory when Durable mode is enabled on both ends. The feed catches up after reconnecting.
- Main and private threads show messages and working feedback immediately, and keep one activity trace across tool rounds.
- Device commands in Durable Main use the connected chat's approval settings and workspace folder.
- Attach images and documents in Durable Main on web and desktop. Refused sends restore the draft and show the gateway's reason.
- Durable memory keeper gives reasoning models enough time and output room, and accepts a single fenced JSON payload or top-level JSON object surrounded by prose, including prose with balanced non-JSON braces. It retries competing JSON payloads, fences with bodies that do not parse as JSON, unclosed fences, and unbalanced bare containers without advancing the memory cursor. Its prompt describes the input and asks for JSON only. When the provider refuses a batch, the keeper skips that batch with a warning and continues with the next one instead of resending it forever.
- Durable memory keeper includes earlier stored turns on the next scheduled tick after a gateway restart, even if no memory batch has yet advanced the cursor.
- Durable memory keeper warnings report the failure kind and, for rejected replies, structural details instead of raw values or parser and schema error text. The separate maintenance completion warning reports the failure kind without the provider’s error text.
- Durable compaction eval is more reliable and strict: it uses a fixed Faux API identifier so projected token totals are repeatable, confirms each ledger step before its padding and asks the model to finish all three without pausing, keeps idling until its measured gap reaches six minutes (so a slow wall clock cannot invalidate a paid run by a few milliseconds), stops and marks the run invalid if a turn opens more than eight model requests, uses measured prompt usage to place cuts, skips baselines after invalid cut runs, matches complete source identifiers, and waits for in-flight keeper usage before reporting. It rejects pairs with missing or late fact plants before the first cut, requires exact recall identifiers, credits cited Memory statuses, rejects a second cut that does not split the ledger step executions, reports full-size and second-cut distances, no longer credits a quoted probe question or a negated status as a recall source, labels `--full` from the prepared variant, fixes summary attribution, rejects comparisons with unprobed cuts, a misplaced ledger cut, or a missing opening kiln read, and records stream cache retention in the reports. The eval counts a keeper call as OK only when its memory update was committed, and uses prose padding.
- Durable Main shows nested Code Mode file and MCP views after reload, preserves streamed text across tool rounds, and keeps replies and tool steps from appearing twice when history reloads mid-turn.
- Open files sent from linked gateways in a new window, including files sent from Code Mode.
- Restore inline file previews when Code Mode sends a file from a linked gateway.
- Show failed Durable Main turns in chat and history, log one safe warning per failed send, and tell the model when its previous reply failed.
- Omit unfinished blocks from agent and chat project drafts. Keep closed code fences even when an unfinished paragraph immediately follows them.
- Use the same picker for both model fields in Agent settings. Show the selected fallback source until the settings reload.
- The agent creation screen in browser setup uses the wizard background to keep text readable.
- Configure Mattermost, Slack, Telegram, Discord, IRC, and Threadit in web and desktop agent settings. Saves apply live, and incomplete setups show what is missing. Per-agent settings live under `extensions.<id>`. Deprecated top-level channel blocks still load.
- External MCP apps from linked gateways render in desktop chat and fullscreen, with edits sent back to the linked gateway.
- Same-page links scroll and move keyboard focus in linked dashboards without closing the dashboard on desktop.
- Desktop MCP Connect and Reconnect open sign-in in a separate window and refresh the server status when it finishes.
- HTML sent in chat has a readable inline preview and fills the side panel. File previews also work for agents on linked gateways.
- Web and desktop navigation keep the sidebar and current page visible while the next page loads.
- Opening Agent settings keeps the chat and its header steady while models load.
- SVG extension icons display in the admin catalog. Unavailable icons show the puzzle piece.
- Agent creation works over plain HTTP on a local network, including retries after a lost response.
- The catalog status check waits for a running install or removal, so it no longer reports an install that is then rolled back.
- Desktop agent creation still succeeds when an unrelated extension's reload hook fails.
- Desktop setup checks and uses the current model endpoint and sends Claude subscription users to sign-in.
- Desktop model calls preserve retryable errors without exposing provider diagnostics, and setup request logs hide OAuth attempt handles and queries.
- Clean sandbox runner image builds now include the workspace patches before installing dependencies.
- Extension pages and form submissions work through the packaged desktop UI.
- Desktop development passes the selected port to the MCP Apps listener.
- First-run desktop setup preserves existing OAuth encryption keys and adds any new key on its own line.
- Gateway startup and shutdown now remove only the agent containers launched from their own home (labelled `yoplai.agent.home`), so a second gateway on the same Docker daemon keeps its containers. Containers left by older gateways are no longer reaped.
- Switching a running gateway to multi-user mode disables gateway linking without requiring a restart.
- Open relay connections stop carrying chat traffic and dispatching device calls when multi-user mode turns on.
- Gateway linking rejects malformed forwarding headers and non-loopback proxy hops, matching desktop setup.
- Installing or removing the MCP extension updates the MCP pages without a reload, even when another refresh is still pending. Cached server controls disappear if MCP is removed or permissions cannot be checked.
- A linked-gateway list read that does not answer within 10 seconds ends, so the link form is no longer stuck busy. Overlapping disconnects refresh the list after the last disconnect completes.
- Pairing controls stay locked while an unlink is pending for the same account. If the account changes, the new owner's controls do not wait for the old request.
- A failed read of the local capabilities (for example HTTP 500) now shows a permission error with Retry on the local MCP servers page, not "The MCP extension is not installed". Selecting a missing linked gateway does not offer a local Retry.
- Only the Yoplai desktop window gets the first-screen fade, window-button inset and hidden sidebar branding. Another Electron host that shows the UI keeps browser chrome.
- The gateway ends a stalled catalog bundle check after 30 seconds so later catalog changes can proceed.
- Superadmins can refresh, install, update, and remove catalog extensions on a linked gateway.
- The catalog uses theme colors for update badges and errors. It shows the gateway error on the extension row.
- `pnpm dev` keeps the gateway online when the catalog changes bundles in a custom or symlinked extension folder.
- The extension catalog records the actor and bundle digests for installs, updates, and removals.
- Catalog updates and removals stop extensions while their files are still in place. Recovery reports both failures and withdraws extensions that cannot restart and their dependents.
- Hot-installed extensions get their own page route prefix at startup.
- A linked install that loses its response shows an unknown outcome and asks the user to check current status before retrying.
- A failed desktop agent create keeps the latest published configuration and can be retried with the same request ID.
- If the gateway cannot rebuild the extension routes during recovery, it stops the unavailable extensions and serves only core API routes.
- New agent forks wait for catalog changes before they reload the gateway config.
- The gateway refuses a config write from its own extension hook before it changes the file.
- The catalog refuses removal when a manual folder uses the same extension ID.
- Extension and MCP settings use team credentials in single-user mode.
- The full-screen chat panel keeps its tabs and close buttons clear of the toolbar. Narrow chat toolbars group secondary controls under More chat controls. The Agents heading sits in the toolbar.
- The desktop dev home does not generate an OAuth key if the shell supplies one.
- The macOS release command rejects `apps/desktop/electron-builder.env` so electron-builder uses the keychain profile for notarization.
- The desktop chat repair button shows its label on one line. Dialogs stop header dragging. Full-height pages fit below the drag inset.
- The desktop UI stays black until the first screen appears. A reload does not repeat the fade.
- Desktop setup keeps agent creation and server consent available after a reload. Back and Skip cancel pending server links. After a timeout, retry sends a new cancellation request. If cancellation fails, the wizard shows the consent link when it has the address. A temporary status error lets the user resume or cancel the link. The wizard discards old key confirmations and offers Retry if setup cannot load.
- The desktop dev proxy forwards tagged chat turns. The gateway reports duplicate IDs as `turn_exists` and rejects known slash commands on tagged turns without rejecting file paths.
- The desktop gateway lists open sign-ins and returns the same attempt on retry.
- The desktop proxy accepts model access cancellation and deletion without a body.
- Desktop agent creation avoids names that differ only in letter case and works with linked agent folders.
- Desktop setup keeps config links during migration. Restart works after you correct a config error.
- Provider rows stay in the same order when you enable a source or sign in.
- Desktop setup lists only providers that need no input other than the API key.
- A desktop key check uses the same model endpoint as chat. It stops if the model config has an error or adds custom headers.
- The desktop guard rejects IPv4 forwarding addresses in brackets.
- The desktop model picker respects the model list for the signed-in account.
- In single-user mode, the agent connections list works with no sign-in and shows team connections only. Personal connection writes answer 400 `personal_scope_unavailable`.
- The agent Extensions tab, My connections tab, and admin MCP servers page show no red error when the gateway has no MCP extension. The single-user gateway shows no "Just me" choice.
- The linked gateways page now shows "Device connecting…" and updates the device state about every 2 seconds after a link, for up to one minute. Before, the row stayed on "Device not connected" until you did something else.

## v0.29.1 — Image generation and resumable compaction

_Released 2026-11-21._

Agents can generate images, and compaction summaries follow a fixed template for resuming the conversation.

### Added

- Gateway-wide image generation from a ChatGPT subscription or a configured image model. Agents can save images to conversation files and share previews in chat.

### Changed

- Manual `/compact` and web auto-compaction request a fixed eight-section summary for resuming the conversation.

### Fixed

- Account connections only shows the Threadit and Mattermost section when a local account link exists.

## v0.29.0 — Linked gateways and device tools

_Released 2026-11-21._

Link a remote gateway with a browser sign-in, then use its agents, settings, skills, dashboards and Slack pairings from your local page. Remote agents can act on your machine through device tools that you approve. The OpenClaw SDK is gone.

### Removed

- **⚠ BREAKING**: Removed the OpenClaw SDK and the `claude` SDK id. Agents with `sdk: openclaw`, `sdk: claude`, or an `openclaw:` block now fail validation and must use `pi`.

### Added

- Extension tools receive trusted messaging reply origins on Pi and container runs; Slack delivery supports thread destinations, and Threadit adds a reply delivery sink.
- External extensions can serve authenticated browser pages and cookie-free token POSTs, re-check viewer access, and open their own pages as reusable sandboxed chat-panel frames.
- Threadit and Mattermost `!pair` links connect human accounts to signed-in Yoplai users through ten-minute, single-use, email-matched links; Account connections lists and unlinks them.
- Chat can update an agent's instructions (admins and superadmins) or existing shared Markdown system files (superadmins), with requester checks, conflict protection, and a visible diff; the single-user operator can use both tools.
- Multi-user chat share links let any signed-in colleague read the latest saved conversation, with owner-only revocation, name-only files and inert app views.
- Threadit `edit_message` tool can replace or remove a message's attachments via `attachment_ids` (full set; `[]` removes all); `body` is now optional.
- You can link a remote gateway with a browser sign-in and no copied key. Run `yoplai connect <url> [--name <name>] [--no-browser]`, or use **Link gateway** in the sidebar and the page `/remote-gateways`. You sign in on the remote gateway, approve this computer, and your local gateway stores its own key (90 days). The remote gateway needs multi-user mode; a remote with no sign-in links at once. The address must be `https://` with no path (plain `http://` only for `127.0.0.1` and `[::1]`). The page lists each link with account, device, key state, and connection state, and has Link again, Cancel, Disconnect, and Remove locally. The remote gateway has the pages `/gateway-link` (consent) and `/account/gateway-links` (see and revoke linked devices). A lost first exchange ends as "uncertain": revoke the key on `/account/gateway-links`, then link again. The browser link works only while the local gateway listens on `127.0.0.1`. `GET /api/capabilities` reports `gatewayLink` (remote) and `relayLink.available` (local). Two links of one name cannot overlap: a second start answers "already being made". When the link store is locked, the gateway answers at once, and if a dead process left the lock file, the message names the file to delete.
- `yoplai connect <url> --token <token>` links a remote that has no browser sign-in. `yoplai disconnect <name>` revokes the key of a browser link on the remote gateway first, and keeps the link when the remote does not confirm. `yoplai disconnect <name> --local-only` removes it from this computer only. `yoplai remotes` lists the links and marks browser links. `--token` refuses the name of a browser link: run `yoplai disconnect <name>` first.
- A remote gateway closes the chat and device sockets of a key when the key is revoked, replaced, expired, or deleted. An idle socket closes within five seconds. A replacement that you approved cannot use a link that you revoked or whose key you deleted. The device link list of the local gateway reports `connecting`, `connected`, `replaced`, or `unauthorized` for each link.
- The agents of a linked gateway show on the local page as `<agentId>@<name>`, with a small `@<name>` mark on the Agents page, in the chat header, and in the project agent picker. You chat with them there, including history, file upload and download. The link is stored in `$YOPLAI_HOME/remote-gateways.json` (mode 0600). The relay runs only when the gateway and the UI both listen on loopback, and not with multi-user mode or Tailscale serve. It refuses requests from browser pages of other sites, and requests that the UI proxy forwarded for a client outside loopback. A linked gateway lists only agents whose ID the relay can carry (not empty, not `.` or `..`, no `/`, `\`, `%`, `?`, `#`, or control character). The local gateway reopens a closed status link after a gateway restarts, with a growing delay of at most 30 seconds.
- The settings pages of a remote agent work on the local page: extensions and their credentials, custom and shared MCP servers (add, remove, label, icon, shared switch, config), connections, scheduled jobs, run history and traces, schedule alerts, webhooks, dashboards (open, chat, copy link, share, claim, pin, delete), and the team and visibility controls of the Edit page. Each call goes through an allowlisted relay prefix to the gateway of the agent, with the qualified agent ID. The linked key defines the remote requester, the remote gateway decides every permission, and a failed remote call never changes a local setting. A sign-in for a remote agent (core or MCP, with an explicit Just me or Whole team scope) opens in a popup through the trusted-origin endpoint `POST /api/relay/oauth/start`. The page confirms the connection from fresh remote status, and shows a message when the popup is blocked, closed, denied, or timed out. A remote needs this version (core starts need its JSON start result), and the local page needs pop-ups allowed. A page binds its data, forms, and writes to one gateway and agent: a late answer of an older page changes nothing, and a lookup or permission read that fails shows an error with Retry and no local fallback. An MCP add that failed or was cancelled waits for a list read before another add.
- The extension and MCP catalog admin pages (`/admin/extensions`, `/admin/mcp-servers`) and the dashboards page (`/dashboards`) choose a gateway with `?gateway=<name>` or the Gateway selector. The selector lists every linked gateway, also one with no visible agent. The pages use the remote requester, so a remote multi-user gateway allows only its superadmin. New local read: `GET /api/relay/gateways` (names only). Schedule alert dots follow every linked gateway and the agent of their own gateway.
- Skills work for a linked gateway. Open `/skills?gateway=<name>` or `/admin/skills?gateway=<name>`. You can list, open, enable, upload, update, share, restore, and delete skills, make import tokens, and administer them (owner, system, platform-wide disable, defaults) on that gateway. The gateway decides every role and owner rule. Uploads use one bounded multipart route with a limit of 25 MiB for the whole upload. Every skill ID works, including nested agent skills such as `agent:hr:category/folder-name`, through the alias `/api/skill-ids/:wireId`. Update the remote gateway and the local gateway together: an older gateway shows an upgrade message, and nothing falls back to Local or to the old route. Import still uses the import token and the remote root address, never the linked bearer. The remote needs `server.baseUrl` set to its HTTPS public address for an import prompt. The prompt accepts an HTTPS address on a private network, an internal name, or a tailnet name, with the exact root path `/api/skills/import`.
- You can manage the Slack pairings of a linked gateway. Open `/account/connections?gateway=<name>` or use the "Slack pairings" entry in the sidebar footer. The page lists and removes the pairings of the account that your link names on that gateway. The remote gateway needs multi-user mode; a single-user remote shows an explicit message.
- Remote dashboards open on the local page at `/remote-dashboards/<gateway>/<id>` (add the dashboard query after `?`), and in the side panel of a chat with a remote agent. The page shows the dashboard through a trusted local shell. The route is safe to copy: it holds no handle or token. Chat, the agent, and Annotate follow the access that the remote gateway reports, and a note still needs an explicit send. Reload, history, query, and theme changes load a fresh view, and a view that fails, expires, or does not finish loading shows an error with Reload. A link to another dashboard of the same gateway opens that dashboard; a link to an external website shows its address and opens only after you click Open link. A dashboard that a tool of a remote chat shows opens through the same view, for the gateway of that agent, and a remote dashboard in a side panel shows the new version after the agent updates it. A closed or replaced view frees its slot at once. The remote gateway serves a versioned embed page at `GET /d/:id/embed`, and `GET /api/capabilities` reports `dashboardEmbed`. The local gateway has routes under `/api/relay/dashboard-views` (prepare, read, release, shell, frame, edit, add); the browser never receives the linked bearer. Update the remote gateway first.
- An agent on a linked remote gateway can act on your machine with the tools `device_read`, `device_write`, `device_edit`, and `device_bash` while your local gateway is linked and online. The local gateway links to `/ws/device` of each remote gateway and runs each call with the file and shell tools of the Pi SDK. Each chat has a mode. Ask is the default: reads pass, and writes, edits, and commands wait for your approval (120 seconds). Workspace applies when the chat has a workspace folder: writes and edits inside it pass. Full passes each call. A run with no person present (scheduler, heartbeat, webhook, and similar) gets a refusal for a call that needs approval, unless you allow background calls for that remote agent. Your local gateway decides the permission with its own facts: it names the chat (the session ID that the page sends, or else its session key) and gives each message that it forwards a secret token for that turn. A call with no valid token counts as a background call. Settings belong to one saved link, so a new link under the same name starts in Ask mode with background calls off. The device link protocol is version 2: update the local and the remote gateway together. During a turn in a Full chat, the remote gateway controls the agent, so Full means trust in that gateway for that turn. New local routes: `GET /api/relay/device-links`, `GET` and `PUT /api/relay/device-settings?agentId=<id@gateway>&chat=<name>`, and `GET` and `PUT /api/relay/agent-settings`. The settings live in `$YOPLAI_HOME/device-settings.json` (mode 0600).
- The chat page has device controls for a remote agent. A call that needs your approval shows as a card in the chat (Simple and Full view) with the action, the command or path, and the buttons Approve and Refuse. The card shows each invisible character of the agent text as an escape such as `\u202E`, shows all of the text, and warns when text of a path or a file content is cut. A `device_bash` command always shows in full; a command over 20,000 characters that needs approval gets a refusal that asks for a script file. The page connects again after a drop. The chat header shows the device mode as `Device: Ask`, `Device: Workspace`, `Device: Full`, `Device: offline`, `Device: unknown`, or `Device: error`, and its panel sets the workspace folder, the Full switch, and the switch that gives the scheduled jobs of that agent full access on this device. Queued messages keep their own device permissions, and a reset of a remote chat starts a fresh chat in Ask mode that survives a reload with its pending approvals. A chat with a local agent shows none of this.
- A scheduled job can use the device tools of the user. Set `requiresDevice: true` on the job (the tools `scheduler.create_job` and `scheduler.update_job`, and the schedule requests, have the field). A background run of any source gets no `device_*` tools without it. You cannot combine it with `noAgent`, and on a multi-user gateway the job needs the credential mode `owner`. A job with the flag stops at once, before the script and the model, with the error code `device_offline` when the device is not connected. The code shows as `errorCode` on the run record and as `state.lastErrorCode` on the job in `GET /api/schedules`, and a later successful run clears it. A device that drops during the script or the run gives the same code.
- A remote agent cannot read the common secret files of your machine, unless the chat has Full access. A read of `.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.password-store`, `.config/gcloud`, `Library/Keychains`, `.docker/config.json`, `.env` files (not `.env.example`, `.env.sample`, `.env.template`, or `.env.dist`), `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, `.htpasswd`, `auth.json`, `credentials`, `credentials.json`, `id_rsa*`, `id_dsa*`, `id_ecdsa*`, `id_ed25519*`, `.pem`, `.key`, `.p12`, `.pfx`, `.keychain-db`, and `.kdbx` files, and the link, settings, token, and account files in the Yoplai home gets a refusal with no prompt. The check runs again where the file opens, on the path and on its real path, so a symbolic link does not pass. A write or edit of such a file always asks. A read is refused when the real path cannot be checked. `device_bash` is not checked against this list: it asks in Ask and Workspace mode. Limits: a hard link to a secret file, a copy with a different name, and a file that a local process swaps during a call are not covered.

### Changed

- In multi-user mode, the gateway passes agent management permissions to MCP and the web hides shared server controls for members. Writable sandboxes mount existing `mcp.json` files read-only.
- Scheduler scripts and webhook gates for sandboxed agents run in per-run containers from `/workspace` with the agent's sandbox policy. Agents without sandboxing run their scripts on the gateway host.
- In multi-user mode, shared extension settings and Enable/Disable controls require an agent manager. Shared settings accept literal values, and extensions still accept credentials through their declared secret fields.
- Chat header settings menu groups the default-agent picker, agent settings and share/copy/revoke link actions behind one cog.
- Upgrade Pi packages to 1.5.2; codemode scripts now wait for a free worker instead of failing immediately when both workers are busy. Rebuild the sandbox image after upgrading.
- **⚠ BREAKING** `yoplai connect <url>` with no `--token` needs the running local gateway and uses a browser sign-in (or links at once to a remote with no sign-in). Use `--token` for the old behavior.
- `remote-gateways.json` keeps a count of the changes of each link name, also after a removal. An older file still reads and gets the counts at the next write. An older version of Yoplai reads a count row as a link with no name, so do not run an older version on the same home. The lock file `remote-gateways.json.lock` holds the owner process ID and a random token, and only the process that made a lock deletes it.
- A multi-user gateway lets the exact `GET /api/mcp/oauth/callback` and the exact `GET /api/oauth/<provider>/callback` of a registered core OAuth provider through the authentication gate, so a sign-in finishes when the browser returns with no session cookie. The one-use state, PKCE, provider, owner scope, and start-time policy are unchanged. Unknown providers, other methods and paths, and every other route need credentials as before.

### Fixed

- Multi-user gateways return 404 for Better Auth's admin endpoints. Yoplai admins retain access to the built-in user and team administration screens.
- Owned live chats on shared agents limit session details and controls to the chat owner while keeping agent-wide activity visible.
- Threadit isolates agent sessions by top-level message so a failed turn cannot carry its saved history into other branches of the thread.
- Gateway `send_file` finishes when a file in `/workspace/data` shrinks during delivery and cleans up incomplete copies on cancellation.
- Extension catalogs mask channel credentials and display non-secret environment references by name. Agent extension blocks can use names from their workspace `.env` or `extensionEnvAllowlist` in `yoplai.json`.
- The relay requires valid loopback IP addresses in forwarding headers and for the socket peer.
- Opening chat settings no longer flashes the page while sharing or default-agent preferences load. The menu matches sidebar context menus in both themes, with icons and Agent settings first, Set as default agent hidden for the current default, then Share link.
- A linked gateway can now list and unlink the Threadit and Mattermost account links of its user. The remote accepts the gateway link key on `GET /api/surface-links` and `DELETE /api/surface-links/<id>`, and the local relay allows these two routes. The `pair` route stays closed to the relay.
- In a chat with an agent of a linked gateway, an extension view now shows "This view is not available for an agent of a linked gateway." It no longer opens the local page of the same path.
- Claude quota readings stay fresh while idle by ignoring five-hour windows without a string reset time and retaining valid weekly usage.
- When the AI provider's safety filter refuses a message, the chat no longer gets stuck. The refused turn is dropped from the saved session, so the next message works, and the user sees "The AI provider's safety filter blocked this message, so it was not kept. You can rephrase or carry on." (French too) instead of "Something went wrong". The gateway logs it at warn, not error.
- A large text attachment (JSON, CSV, text, docx, spreadsheet) no longer breaks the chat. Above 250,000 extracted characters it is not pasted into the message; the agent is told its size and reads the file from its path.
- When the prompt is too large for the model, the user now sees "The attached file or conversation is too large for the model to read in chat" (English and French) instead of "Something went wrong". Sandboxed agents no longer end such a run with a silent empty reply.
- Slack: a person with a linked Yoplai account but no access to the agent can now answer its proactive DM (reaction or thread reply). The answer runs with team credentials, like an unlinked person's, instead of being dropped with "Agent access denied".
- History, Stop, compact, and the delete, rename, pin, and archive actions of a chat encode the agent ID and the session ID in the request path. An agent ID with `#`, `?`, `/`, or `%` no longer reaches another agent.
- The OAuth result page no longer says "Google returned an error" for other providers. It names the provider that denied, or says "The provider" when the callback has no state.

## v0.28.1 — Dashboard forms and annotation polish

_Released 2026-11-11._

Dashboard forms work again, and Annotate keeps notes in progress and names the element each note points at.

### Fixed

- Forms on dashboards now work. The dashboard sandbox blocked the submit button before the page script ran. A native form post still goes nowhere.
- A note in progress on a dashboard is no longer lost by a stray click or Esc, and each note chip names the element it points at.

## v0.28.0 — Artifacts in chat, editable dashboards + safer scheduled jobs

_Released 2026-11-10._

Files, images, HTML reports, PDFs and Canvas dashboards that agents send now show in web chat and in a side panel with reorderable tabs that survive reload; files can open in a full browser tab on the isolated apps origin. Dashboards can be edited on the live page (tick, set values, comment, add rows, all audited) and annotated from chat, so the agent applies notes in one go. Agents' files in project chats are saved to the project. Scheduled jobs are safer: scripts are checked when a job is saved, jobs pause after repeated credential refusals and tell their owner, and agents offer a place to post results. Mattermost gains `yoplai notify` delivery and thread unlock for replies to the bot's own posts. Sandboxed runs recover from rotated OAuth logins, and container codemode scripts time out per call instead of stopping the run.

### Upgrade notes

- **Rebuild the agent runner image.** The 401 login recovery and per-call codemode timeouts live in the container runner; containers on an older image keep the old behavior.
- **Update extensions with this release.** Google Drive grants from before v0.27.0 keep reading only with extensions that include ALG-632 (`minimumScopes`); deploy extensions main alongside this release.
- **Open in browser and remote file views need `apps.origin`.** Without an HTTPS apps origin on a separate hostname, remote chats keep file cards and Download.

### Added

- Dashboards can now be editable: pages declare editable columns so owners and writers (and read-only viewers on the rows a page guard gives them) tick, set values and comment without chat; owners and writers can also add and hide rows. Every change is audited.
- Dashboards shown in web chat have an **Annotate** mode for owners and writers who can chat with the page's agent: click any part of the page, leave a note, and send all notes in one message with the page and element context so the agent applies the edits.
- Web chat composer accepts pasted images (Cmd+V or Ctrl+V) with the same checks and 25 MB limit as drag and drop, and HTML files can be uploaded; agents receive the raw HTML text.
- Credential-paused schedules persist their reconnect reason, notify paired Slack owners once when no delivery target is configured, and show authorized agent red dots, chat reconnect/resume banners, and a credentials badge.

- Scheduler agents offer configured delivery destinations once when creating or meaningfully editing jobs, with paired Slack DMs for private jobs and channels for team jobs.
- Mattermost channels with `threadUnlock` enabled accept untagged human replies to the bot's own posts, including job deliveries, `send_message` and `notify`.
- Files sent by agents in project chats are also saved to the project with upload limits and text extraction; identical agent files are deduplicated, name clashes keep both versions, and `send_file` reports the project outcome without blocking chat delivery.
- Web chat restores side panel tabs, their order and active selection after reload in the same browser tab, separately for each agent and chat; narrow layouts stay inline.

- Web chat side panel tabs keep artifacts and dashboards open together, with per-tab close, state-preserving switching, drag and keyboard reorder, and chat cards showing active or inactive tab state.
- Canvas dashboards appear in web chat and the side panel, refresh after later tool updates, and replay from saved sessions without an apps origin. Dashboard pages and rows offer Chat to users with agent access, returning creators to their original conversation when available or opening a fresh chat with the dashboard kept beside the first message.
- File views offer Open in browser on the isolated apps origin for HTML, PDF, images and plain text. Live HTML, Markdown and PDF sends open the side panel when the split fits; replay and narrow layouts stay inline, and the compact file card focuses the panel.
- Webhooks have a Run as setting (Mine or Team) on their agent configuration page: Team keeps existing credentials, while Mine uses the signed-in owner's personal connections with team fallback and owner-only edits. Each webhook also has an ON/OFF switch (`enabled`); a disabled webhook returns 404 and starts no run. `GET /api/agents/:id/webhooks` now returns each webhook's `enabled` state and full `url` (including its secret; base is `server.baseUrl` when set, else the gateway address), and `PATCH` accepts `enabled` alongside `credentialMode`.
- Anonymous GET access to the MCP OAuth client metadata document, without an agent query parameter, for Client ID Metadata Document authorization.
- File views render PDF pages (first 50, including generic-typed `.pdf`) and Markdown Mermaid diagrams through pinned jsDelivr libraries in the opaque report frame. Invalid/protected PDFs or library failures keep the file card and Download; broken diagrams keep their source, and plain Markdown needs no CDN. File views refuse chat messages and model-context updates.
- File views in web chat show their title, type, size and original Download, reuse each exact filename separately, and hide only the currently displayed file's duplicate card. Older versions and unavailable views keep their cards, including across reload and Expand/Collapse.
- `send_file` displays HTML, sanitized Markdown, images (including SVG), text, JSON and CSV in a built-in web chat MCP App viewer, with replay, optional titles and file-scoped access. HTML reports run in an opaque sandbox with CDN scripts/fonts and no API connections; unsupported or oversized files remain cards.
- Agent-sent PNG, JPEG, GIF and WebP files appear inline in web chat with an accessible lightbox and original downloads. New `send_file` outputs infer missing MIME types from their filenames; SVG and older generic files remain download cards.
- MCP App views can send guarded text messages into web chat and set the latest per-view context for the next Pi or container run. Context stays out of canonical user history, is consumed after a successful run, and is lost on gateway restart; SDK sessions may retain it.
- MCP App views in web chat can expand into one resizable side panel, including app-requested fullscreen, with a narrow-screen overlay and mode/size updates. Calls to the same server/resource URI update one view; replay uses the latest captured data without rerunning tools. Expand and collapse each reload the view once and may lose unsaved app state.
- Mattermost delivery for `yoplai notify`, provider-quota alerts and orchestrator HITL, with agent/root bot credentials and default `all` surfaces (`both` remains an alias).

### Changed

- Chat project file names now wrap to show in full instead of being cut off, and show the full name on hover.

### Fixed

- A dashboard that links to a page the viewer can't open no longer breaks: the link shows disabled ("Not shared with you") and the rest of the page loads. Pages can hide such links with `YOPLAI.canLink()`. Opening an unshared dashboard's URL shows which dashboard it is and whom to ask instead of a bare 404.
- The first view in the web chat side panel no longer goes blank when a second tab opens; a view whose sandbox reloads now loads again.
- Web chat scrolls from the side gutters, not only the center column, and the Schedules page no longer jumps while cron monitoring polls.
- Web chat header no longer overlaps or clips controls when the chat column is narrow, including with the sidebar open (name truncates, New chat becomes icon-only, controls wrap to a second row); compaction summaries render as markdown.
- Compaction summaries no longer show large blank gaps around headings and lists; their markdown spacing matches assistant messages.
- A container codemode script that runs out of time now fails only that tool call with its printed output and the calls it made, instead of the whole run stopping at 315 seconds. Scripts get 300 seconds unless their first line sets `// @options: {"timeout_ms": N}`, trimmed to the turn time; container guidance states the limit and that `store()` writes are lost on failure.
- Scheduler `create_job`/`update_job` tools reject a missing, workspace-escaping or non-executable `script` when the job is saved, not at its first run, with a hint that scripts run on the gateway host relative to the agent workspace root.
- Sandboxed runs on a gateway-seeded OAuth token recover once when the provider returns 401 because another run rotated the shared login: the runner fetches the gateway's current token and resumes the failed turn without repeating the user message. If the gateway has no newer token, the run uses `fallback_model` when set. Provider 401s are logged as `auth` instead of `network`, a refresh rejected with `invalid_grant` logs one "<provider> login expired, re-auth needed" error, and quota-poller `token_error` logs carry the refresh error text.
- Extensions can declare `minimumScopes` on their OAuth requirement: a grant holding those scopes keeps working while the connect card still asks for the full requested set. With the matching extensions release, Google Drive grants that had writing on before v0.27.0 keep reading Drive and Sheets; only write tools ask for one Google reconnect.
- Scheduler shutdown waits for pending saves so completed one-shot jobs stay disabled after restart.
- Per-agent Mattermost, Slack and Telegram settings saved under `extensions` now load on restart; nested disable toggles are respected, existing top-level settings win, and incomplete setup warns without exposing values.
- Concurrent project subagent interrupts and CLI output preserve valid state, interruption requests, and session IDs.
- Runtime subagents that exit immediately now persist their final status and CLI session for resume.
- Heartbeat runs already in flight finish safely during extension shutdown, including their saved output.
- Project subagents that exit immediately now persist their completion and release the project-space write lease, including resumed runs.
- Canvas dashboard links can open new tabs without sandboxing the destination page.
- Long text PDFs extract beyond 30 pages; OCR reads up to 30 scanned pages with a partial-text note, and project files show precise extraction failure reasons.
- Mattermost reports a clear server-root URL error when a team URL returns HTML instead of the API.
- Claude quota polling accepts a missing idle window, logs safe HTTP/payload diagnostics, and emits one error alert per login outage after 30 minutes without a good quota reading.

## v0.27.0 — Model routing, MCP App views + Mattermost

_Released 2026-11-04._

Opt-in model routing picks a model and effort per chat session with a bounded classifier, locks it for the session, and can run in shadow mode first; superadmins get a Quota tab with per-login subscription usage. MCP App views now render inline in web chat. Scheduler scripts can call agent tools with short-lived tokens, and superadmins can read every scheduled job. Mattermost joins Slack as a bot channel. Webhooks gain prompt frontmatter and gate scripts, and the new optional `human-chat` extension keeps replies short. Quick chat and embedded chats are gone, and `SOUL.md` is no longer loaded by default.

### Upgrade notes

- **⚠ BREAKING — `SOUL.md` is no longer loaded.** It is not created, loaded by default, or picked up by agent migration. To keep it, add `system_files: [SOUL.md]` to `agent.yaml` (or `system_files: [{ path: SOUL.md, required: true }]` to require it).
- **Quick chat is removed.** Embedded chats in the context panel, projects board, board home and project lead sessions are gone. Use the main chat; subagent run follow-ups still work.
- **Model routing is opt-in and off by default.** Turn it on per agent, start in shadow mode, and check `yoplai model-routing report` before enforcing. Setting it back to off rolls back immediately. The classifier needs an OpenAI API key; without one, or on any classifier failure, sessions use the configured model. See the model-routing operator guide.
- **Subscription quota tracking is opt-in** via `modelQuota.enabled`. Without it the Quota tab has no poller data.
- **MCP App views need `apps.origin` and `apps.port`.** Views run on a separate, isolated listener; set both so browsers can reach it. Without them tool results fall back to text.
- **Codemode limits.** Sandboxed scripts are capped at 200 nested tool calls and 10 concurrent gateway calls by default; raise them with `codemodeLimits`.
- **Sandbox and Harbor eval images now use Node 24 LTS.** Rebuild custom images that start `FROM yoplai-agent:latest`. The gateway still supports Node 22.19+.
- **`yoplai gateway restart` refuses while work is running.** Check with `yoplai gateway idle`, or pass `--force`.
- **Human-chat moved to the `@yoplai/extension-human-chat` package.** Existing `extensions.human-chat` config keeps working; install the package where it is enabled.
- **Google Drive write mode now needs full Drive access.** Add the `drive`, `spreadsheets` and `presentations` scopes to the OAuth consent screen (see `docs/oauth-google-drive-setup.md`). Users with writing already on must reconnect Google once.
- **Poisoned Pi sessions** (tools lost after compaction) can be dry-run and repaired with backups using `scripts/repair-session-tools.ts`.

### Added

#### Model routing and quota

- Opt-in model routing for Pi chat sessions: a bounded, fail-open OpenAI classifier with a 13-category seed picks model and effort once per session, and the choice survives restarts and compaction.
- Routing modes off, shadow and on, with offline table validation and fallback to the configured model when routing is unavailable.
- Shadow evaluation: private-data-free routing records and trace metadata, reported with `yoplai model-routing report`.
- Per-login subscription quota tracking from Claude response headers and opt-in usage pollers (`modelQuota.enabled`).
- Superadmin **Quota** tab with usage bars, reset times, pace, freshness and errors.
- Host and container routing E2E suite and an operator guide for rollout, rollback, quota ownership and shadow reports.

#### Chat and MCP Apps

- MCP App views render inline under their tool calls in simple and full chat, with saved-data replay, an isolated view listener (`apps.origin`/`apps.port`) and text fallback. App-only tools stay out of capability discovery.
- Unread chat dots, a turn-finished chime across browser tabs, and a sound toggle beside the chat avatar.
- Refresh saved MCP server icons from server details and the admin catalog.
- MCP server instructions from the initialize handshake reach the agent as namespace instructions.
- Deferred tool summaries list every tool name per group and how to load it.

#### Scheduler

- Scheduler scripts can call agent tools with temporary agent-scoped tokens (owner or team credentials), revoked after each script and redacted from output.
- Superadmins can view every scheduled job with its run history, trace and output; other users' jobs show their owner and stay read-only.

#### Channels and webhooks

- Mattermost bot channel with threads, direct messages, files, proactive tools and scheduler delivery.
- Slack delivers full Markdown, text, CSV, JSON and code snippets as attachments and accepts PowerPoint files. Web and gateway uploads accept JSON, legacy PowerPoint and `.markdown`.
- Webhook prompt-file frontmatter sets model and reasoning and can run fail-open gate scripts; edits apply on the next request.
- Webhook gates can return `sessionScope` to keep conversation context and `abort: true` to stop a session; extensions can stop runs with `ExtensionContext.abortRun`.

#### Agent runtime and extensions

- Optional `human-chat` extension (`extensions.human-chat: {}`): lints human-turn replies for short, one-topic answers, asks for one hidden rewrite when needed, adds a `reply_mode` tool and `/topics`, and queues follow-ups as their own turns. Limits are configurable (`max_sentences`, `sentence_leeway`, `max_sentence_words`, `word_leeway`).
- `reflect` agent option adds a self-improvement prompt so the agent saves lessons to skills and `memory.md` in the same turn. Off by default.
- `yoplai gateway idle` reports running agent turns, subagents and orchestrator workers (exit 1 when busy).
- Google Drive write mode (`allowWrite`) can update existing files the user can edit, in place and in their original format, instead of making copies. No new setting: the existing write checkbox covers it.

### Changed

- Recurring scheduled jobs pause after three consecutive credential refusals instead of the first; successful or other failed runs and explicit re-enabling reset the persisted streak.
- Superadmin agent config tabs hide other users' private dashboards and Mine jobs by default, with a remembered toggle.
- Sidebar chats fit on one line with full titles on hover or focus; click a project folder or name to toggle its chats, and open the project page from its row menu.
- `send_file` accepts files in conversation sub-folders and sends them by basename.
- `yoplai gateway restart` refuses while work is running unless `--force` is passed.
- Agents may create workspace skills when the user asks explicitly.
- Human-chat now ships as the optional `@yoplai/extension-human-chat` package behind generic extension hooks; a missing package logs an error without blocking startup.
- Sandbox and Harbor eval images run on Node 24 LTS.
- Caller mistakes (MCP invalid params, `session_history`, tasks, dashboards, document tools, file output) log at warning instead of error; responses are unchanged.
- Quieter, structured gateway logs: one access line per request, fewer repeated lines, and job/session context on scheduler and channel failures.

### Removed

- **⚠ BREAKING** `SOUL.md` is no longer created or loaded by default (see Upgrade notes).
- Quick chat and unused embedded chats from the context panel, projects board, board home and project lead sessions.

### Fixed

- Pi agents try their configured fallback once on HTTP 400 `invalid_request_error`.
- Extension tool schemas are validated against JSON Schema 2020-12; legacy forms are repaired and only invalid tools are dropped.
- Pi tool schemas survive compaction.
- Recurring scheduler jobs pause on credential refusals and tell owners to reconnect; scheduler waits for distant jobs are capped.
- Codemode scripts stop when their run is cancelled and have bounded tool fan-out.
- Container PDF extraction and image description read files from the current conversation.
- Missing API-key errors name the right environment variable (e.g. `OPENCODE_API_KEY`).
- Gateway access logs redact OAuth codes, state and other secret query parameters.
- Tool-call cleanup no longer leaks abort listeners and timers.
- Gateway restarts reclaim stale same-repo Vite previews and report early web UI exits.
- Extension settings save a value changed back to its previous state.
- MCP cards show before live discovery finishes, keep their order, and retry unreachable servers individually; icon refresh timeouts and failed saves show as errors.
- OAuth extension connects from settings stay in the same tab.
- Extension and MCP server details are readable on phones.
- Sidebar project buttons and row menus stay aligned and within the viewport; sidebar refreshes pause in hidden tabs.
- Queued chat messages keep tool activity in place without duplicate pills.
- Slack acknowledges queued messages once per run, then uses hourglass reactions.
- Mattermost threads keep their owner across replies and restarts, recover from silent disconnects, and bound stalled calls.
- Mattermost `url` accepts an `$env:` reference.
- Threadit items that failed can run again after a board Retry.
- Google profile photos refresh on sign-in and show across user lists, with initials as fallback.

## v0.26.0 — Chat projects, Skills directory + owned dashboards

Chat gets personal projects with shared instructions, files, references and notes, plus pinned and archived chats, full-text search, a personal main agent, and copy buttons for replies and code blocks. A new **Skills** page lets each user upload, share, import and roll back skills, and superadmins can promote skills to defaults. Dashboards now have owners: new pages are private, owners share them with selected users or the whole platform, and users can pin them. Agents get opt-in codemode, deferred tool loading, structured tool results, per-conversation writable files, a `session_history` tool, and browser previews in sandboxes. Scheduled jobs gain opt-in run history with live traces. A new Threadit extension connects agents to a Threadit board, and Slack agents can add reactions. Agents have Public/Private visibility, separate from team ownership.

### Upgrade notes

- **Agent visibility replaces "All teams".** Agents assigned to All teams migrate once to Public agents with no team. Public agents are open to every approved user. Private agents need a shared team. API writes with team mode `all` now return 400.
- **Sign-up no longer adds users to teams.** `extensions.multiUser.autoJoinPublicTeams` is ignored, and the team Private field has no effect. Use **Teams → No team** to put new users in teams.
- **New dashboards are private to their creator.** Dashboards that existed before the upgrade keep the old agent access checks until an owner claims them on the **Dashboards** page.
- **The orchestration Projects navigation is now named Board.** **Projects** now means personal chat projects.

### Added

#### Chat and sessions

- Copy complete agent replies as formatted HTML and clean text, or copy individual code blocks, from the main web chat in simple and full views, with accessible mobile controls and clipboard feedback.
- Search your chat titles and full user/assistant transcripts from the sidebar or Cmd/Ctrl+K, with highlighted snippets and keyboard navigation. Replaces the inline session filter, Board project palette and embedded-chat Cmd+K reset.
- A personal main agent: a character-select picker on home, fresh chats on return, and quick changes from a star in the chat header or on Agents page cards (with confirmation; main agent listed first and highlighted), plus a settings cog in the chat header whose Back link returns to that chat. A click anywhere on an Agents card opens a chat with that agent. Available in single-user and multi-user installs; blank home visits do not create saved sessions.
- Archive sessions: put chats away with reversible archive from the sidebar row menu (hidden for MAIN session). Archived chats disappear from the sidebar, reachable from the new `/archive` page (link in sidebar footer in single-user, account menu in multi-user) with Open, Restore, and Delete actions. Archiving preserves pin and project membership so restoring returns the chat where it was. Opening an archived session shows a clear banner "This chat is archived. Sending a message will restore it." with a Restore button; sending a message automatically unarchives. Archive, restore, and delete actions now show success toasts ("Chat archived", "Chat restored", "Chat deleted"). Sidebar session and project row menus now close on outside click and Escape key, and opening one menu closes any other open menu. `PATCH /api/agents/:agentId/sessions/:sessionId` accepts `archived: boolean` (rejects MAIN with 400); `GET /api/agents/sessions` excludes archived by default, pass `?includeArchived=1` to include them. Persisted as append-only `meta` entry (`key: "archived"`, value: timestamp or `null`).
- Multi-user account menu: clicking the avatar/name/email row in the sidebar footer opens a popover menu with Account connections, Archive, and Logout (with icons and separator before Logout). Menu closes on outside click, Escape, route change, or item selection. Single-user mode has no account panel; the `/archive` link appears in the sidebar footer (below theme toggle) in single-user mode, while multi-user accesses it via the account menu.
- Sidebar row menu now shows icons (Pin `fa-thumbtack`, Move to project `fa-folder`, Remove from project `fa-folder-minus`, Rename `fa-pen`, Archive `fa-box-archive`, Delete `fa-trash`) and a separator before Delete to visually distinguish the destructive action.
- Pin sessions from the sidebar row menu; pinned chats stay above Recent, remain searchable, and persist across reloads.
- Show a safe, localized, persisted assistant notice when a run fails; optionally notify a configured admin channel for provider quota exhaustion, throttled per provider/model to once per hour.

#### Chat projects

- Project create/rename/delete and chat rename/delete now use in-app dialogs instead of native prompts; project page redesigned with chats list and context cards (Instructions, Files, References, Notes) in a right rail. Instructions and Notes render as markdown and are edited in a modal (Edit button; Esc cancels, ⌘/Ctrl+Enter saves). In project chats, the header shows the project as a pill next to the agent name and the back button returns to the project.
- `session_history` now also reads other agents' sessions in the current chat Project (listed as `agent/session`), and the project prompt tells the agent so. Same-user only; follows `sessionHistory.enabled`.
- Agents now receive saved project reference paths alongside title/description so they can read referenced wiki files directly; the reference API and UI still hide paths.
- Create project modal asks for the project's purpose and drafts starting instructions from it via a separate `POST /chat-projects/:id/instructions/draft` call (maintenance model, falls back to the raw text; retries never duplicate the project), and accepts optional files to upload on creation.
- Share memory across agents in a personal chat project: agent-added wiki references with private paths, removable references, and editable dated project notes refreshed each turn.
- Personal chat project files: upload, list, and delete documents/images, with bounded extracted context and read-only sandbox access.
- Set instructions for a chat project and start a new chat with your chosen agent; project chats receive the latest instructions and a prompt to suggest useful wiki references on every turn.
- Create personal chat projects, move chats between them, and browse project chats above Pinned and Recent; deleting a project keeps its chats. The orchestration Projects navigation is now labelled Board.

#### Skills

- Superadmins can mark an agent workspace skill as System on **Admin → Skills** in multi-user mode. System agent skills are hidden from the **Skills** page. Agents still load them.
- Superadmins can transfer a user skill to another user on **Admin → Skills**. This restores a skill whose owner is banned, rejected or removed. The list shows an **Owner inactive** label.
- Superadmins can move an agent workspace skill to the default skills with **Make default** on **Admin → Skills**. All agents and users get it, always on. A name that another skill already uses is blocked. The dialog lists the paths outside the skill folder that the skill refers to, and asks you to confirm.
- Skills directory with private uploads, per-user enablement across Pi agents, named read/write and platform-wide read sharing, import tokens, ten-version rollback, and chat-driven creation with `skill_save`; host and sandbox runs resolve the same managed skills each turn.

#### Dashboards

- Pin owned or shared dashboards to a personal Pinned section on the Dashboards page; pins persist across reloads and restarts.
- Private-by-default owned dashboards, selected-user/platform-wide read/write sharing, a Dashboards home, private legacy claiming, and durable published HTML separate from live drafts/history. Viewing/management is independent of agent access; publication still requires agent execution. Create/update publish explicitly; `dashboard_link` only returns readable links.
- Add preinstalled Chromium and `playwright-cli` to sandbox agents, with authenticated dashboard previews and a visual-check recipe for themes, mobile layouts, and drill-downs.

#### Agent runtime and tools

- Optional tool output schemas for structured codemode results in host and container runs, including full large results and Slack history/replies; connection refusals and declared tool errors retain their data and signal errors.
- Deferred tool loading for Pi host and container runs: searchable extension/MCP tools, bounded capability summaries, per-agent always-on overrides, and branch-aware restoration of loaded tools.
- Per-agent Pi codemode for host and container runs, with nested tool calls grouped in chat and parented tracing spans.
- Per-conversation writable files for extension downloads and edits, available at `/workspace/files` in sandboxes, with local Pi `send_file` support and requester-private output downloads.
- `sandbox.gatewayTransport: "socket"` lets sandboxed runs reach the gateway through a read-only mounted Unix socket that serves only `/internal`, instead of `host.docker.internal`. Fixes every gateway tool (`dashboard_link`, scheduler tools, `extract_document`, extension and MCP tools) and OAuth renewal failing with `fetch failed` whenever containers have no route to the host, as under rootless Docker.
- Add a core `session_history` agent tool to list, search, and read the agent's own past sessions as condensed text (tool calls merged, thinking dropped, long text truncated with drill-down). Enabled by default; disable with `sessionHistory.enabled: false`.

#### Scheduler

- With cron monitoring enabled, Scheduled jobs refresh every two seconds and show a pulsing Running badge with elapsed time until execution finishes.
- Scheduled run history refreshes automatically, and running traces show live thinking, tool results, and output while following the bottom until you scroll up.
- Scheduled run traces show the prompt, thinking, tool calls and results, and final output, preserving the run's original storage identity after sharing a job.
- Opt-in cron monitoring (`enableCronMonitoring: true`) records scheduler run history and links scheduled job titles to status, duration, script output, and error details.
- The `create_job` and `update_job` agent tools accept a per-job model override.

#### Channels and extensions

- Slack agents can add emoji reactions with `slack.add_reaction`, targeting the current inbound message or an explicit message.
- Threadit masking now hides JSON secret values with escaped quotes whole; tool names that are raw commands (Codex style) are labelled `Running: …` and masked.
- Threadit `activity: "safe" | "detailed"` setting (root or per agent). `detailed` is the default: it posts `task.checkpoint` labels and tool targets to the activity pane of the board. Labels show the full first bash command line, file paths, or one identifying argument, with light secret masking. Set `activity: "safe"` to post no tool targets.
- Threadit agent tools (`threadit.*`). Agents use the board through the gateway, so the sandbox needs no token. `threadit.register` makes an agent account and saves the token. It never shows the token. The poller starts with a new token and waits for approval of a new account. Threadit works with only a `baseUrl`.
- Extensions can save their own per-agent config and secrets through `ctx.updateAgentExtensionConfig`.
- Threadit extension (`threadit`): an agent signs in to a Threadit board with an agent account token (`extensions.threadit.token`), answers mentions and replies, shows tool progress as board activities, honors stop requests, and resumes or safely finishes in-flight items after a restart.
- Slack `threadUnlock` can now be set at the top level of the Slack config (`extensions.slack.threadUnlock` or `agent.slack.threadUnlock`) as a default for all channels; a per-channel `threadUnlock` value still overrides it.

#### Admin and multi-user

- Set `branding.icon` to a square PNG in `$YOPLAI_HOME` to give the instance its own favicon and app icon. Safari "Add to Dock", iOS "Add to Home Screen", and the web app manifest use it.
- Superadmins can mark global system extensions and HTTP MCP servers in Admin Extensions, hiding them from users and admins on agent configuration pages while preserving runtime behavior. System flags remove Top stars in multi-user mode and appear in the settings audit log.
- Public/Private agent visibility separates chat access from team ownership, with team-scoped management, scheduler access checks, and a staff No team view for placing newcomers; sign-up no longer joins teams and legacy All teams agents migrate to Public.

### Changed

- The skill menu on **Skills** now lists Share, Update, Versions and Delete, each with an icon. Share was Manage access, and Update was Replace. Your own skills no longer show the "You" owner line.
- The Import, Version history and Update dialogs on **Skills** have a clearer layout. Import shows numbered steps and puts Copy prompt first. The import prompt now tells the other assistant to ask which skills to import before it sends any. Lists show as rows, and an empty history shows a short note.
- The agent Dashboards tab and the Dashboards page use one aligned row layout: title, an access pill (Private, Can view, Can edit, people count or Everyone) and fixed icon actions. "Manage access" opens a new Share dialog with "People with access" and "General access". Superadmins see "Owned by" for dashboards that nobody shared with them.
- The user picker in the dashboard Share dialog and on the Teams page is now a search box. Type part of a name or email, then pick a user with the mouse or the arrow keys and Enter. Enter adds the picked user at once, with no click on Add.
- The team Members dialog uses the same layout as the dashboard Share dialog: a search box to add members (faded, with the hint "All users are already in this team" when nobody is left to add), rows with initials and email, an "All users" checkbox in its own "General membership" section, and agent avatars with Public/Private icons. Member changes save from the dialog footer, and closing with unsaved changes asks to discard them first.
- Admins can add a Public agent to their own teams from the agent settings page, also when they are not in its teams. Private agents still need a shared team.
- Removing an agent from a team, in the team Members dialog or with the team buttons on the agent settings page, now asks for confirmation. If a Private agent has no team left, the message says that only a superadmin can assign it again. For a Public agent, it says that any admin can.
- The Agents page no longer shows admins the agents that they cannot chat, for example a Private agent of another team. Admins still see unforked agents so that they can assign them. Superadmins still see every agent.
- The Dashboards page shows each agent group with the agent avatar and puts the dashboard rows in a bordered panel. More space separates the sections.
- The Pi SDK packages are now at 1.3.0 in the gateway and the sandbox agent runner.

### Fixed

- You can now attach `.pptx` files in the web chat. The gateway still refuses a `.pptx` name with a wrong MIME type.
- Non-allowlisted proactive Slack DM replies and reactions now use a separate session per DM conversation, preserving requester ownership and thread delivery.
- Multi-user instances without an agent pool let approved users and admins use plain agents, including chat, avatars and capability self-enable. Existing fork restrictions also apply to agent lists.
- Agents no longer name other users' private dashboards when they list dashboards. Every run now gets a short rule: `dashboard_link` is the only source for the user's dashboards, and the agent does not mention or hint at others. Also, `dashboard_link` with no slug returns `{ dashboards, note }`.
- A Pi run now switches to `fallback_model` when the primary provider is unreachable ("Connection error.").
- With codemode on, a script call with wrong arguments now adds the tool's signature to the codemode result. The model then uses the correct parameter names on the next try. A call to a deferred tool that is not loaded now tells the model to use `tool_search`.
- Langfuse traces now show the system prompt that the model got, including the `deferred-tools` section and later changes from loaded tools.
- Preserve the original message before follow-ups during Pi startup, and honor early cancellation on host and sandbox runs without starting the cancelled prompt.
- Pi startup cancellation remains an aborted run after the SDK 1.3 upgrade instead of becoming an agent error, on host and sandbox agents.
- Gateway API forwarding works with Node.js 24's request validation, and fresh read-only sandbox workspaces create the conversation-files and IPC mount targets before launch.
- Maintenance-model calls (session auto-titles, tool labels, project instruction drafts) no longer send `temperature`, which reasoning models such as `openai-codex` reject with "Unsupported parameter: temperature".
- Threadit: a download cannot write outside the workspace through a symlink. Sandbox uploads read `/workspace/data` and `/workspace/uploads`. A disabled agent drops its token. An agent that enables Threadit later gets a poller without a restart.
- Slack's default `threadPolicy: always` keeps each opener and all thread replies in one persisted session owned by the opener, retaining attachments while each sender uses their own credentials; different senders wait for separate turns.
- Container `send_file` now waits for gateway media registration and file-card emission before reporting success, returns registration failures to the agent, and logs failed outbound file requests.
- Preserve the complete chat transcript after Pi compaction, show expandable summaries and the compaction status in both history views, and load older messages on demand without counting archived usage toward active context.
- Give gateway tools per-call timeouts and cooperative cancellation so a hung tool returns an error without losing the turn.
- Preserve gateway tool deadlines and cancellation over Unix-socket transport, including dashboard tools.
- Honor each sandbox tool call's timeout without false idle kills, clamp Bash to the remaining turn budget, and verify stop-to-kill shutdown enforcement.
- Keep sessions usable after `/compact` when retained messages include attachments: the reseeded Pi session now references files as text instead of dataless images that made Anthropic reject every later turn (`image.source.base64.data: Field required`).
- Preserve assistant text replay signatures in persisted Pi sessions so subsequent OpenAI Responses turns do not fail with an invalid message ID, while continuing to redact credentials.
- Preserve Pi OAuth credentials during initial authentication, per-run model overrides, and fallback model selection instead of converting access tokens into API-key overrides that break OAuth-only providers such as `openai-codex`.
- Canvas dashboards no longer show "This dashboard hit an error" for errors thrown by browser extensions injected into the page (e.g. an extension reading `sessionStorage`, which the sandboxed dashboard document forbids). Errors whose source is a `chrome-extension://`, `moz-extension://` or `safari-web-extension://` script are ignored; the page's own errors still surface.

## v0.25.0 — Canvas dashboards, personal credentials + team-scoped admin

Agents can now publish live Canvas dashboards: self-contained HTML pages behind stable, team-authorized links, backed by read-only SQLite queries, a versioned Dashboard Kit, a built-in dashboard skill with templates, version history, and a Dashboards tab per agent. Credentials become personal: Google OAuth, MCP servers, and extension tokens each support **Just me** and **Whole team** connections, personal ones follow you across agents, Slack users can pair their Slack identity with their Yoplai account, and scheduled jobs pick whose credentials they use. Extension and MCP setup gets a full UI overhaul (MCP servers as first-class cards, credential tabs with status pills, a connect prompt, Top extensions, shared MCP servers), extensions now ship their own OAuth providers (Zendesk moves to OAuth). Multi-user mode adds email/password sign-in, auto-approval, private teams, an onboarding tour, a settings audit log, and scopes admins to their teams. Web chat folds thinking and tool calls into lean groups with friendly labels; Slack agents gain thread, Canvas, List, and channel tools plus proactive-DM replies; Discord bots can talk to each other; the scheduler gains one-shot jobs plus pause/delete; Langfuse moves to SDK v5; and sandboxes protect operator files and support rootless Docker.

### Upgrade notes

- **Admins are scoped to their teams.** Only superadmins see every agent and create or delete teams; make sure each admin is a member of the teams they manage.
- **New users are auto-approved** unless `extensions.multiUser.autoApprove: false` is set, and join public teams at sign-up unless `extensions.multiUser.autoJoinPublicTeams: false`. Existing teams become private once on upgrade; new teams default to public.
- **Slack threads need a mention** in `requireMention` channels; set `threadUnlock: true` to keep the old "one mention unlocks the thread" behavior.
- **OAuth providers come from extensions.** Google and Zendesk descriptors are no longer built in; upgrade the external Gmail/Google Drive/Zendesk extensions together with the platform.
- **Zendesk defaults to OAuth.** Configure `oauth.providers.zendesk` (with `subdomain`), or set `mode: api_key` on the extension to keep API-token auth.
- **Sandboxed agents can no longer write `AGENTS.md` or `agent.yaml`**, and `SOUL.md`/`USER.md` templates are no longer re-seeded into existing workspaces.

### Added

#### Canvas dashboards

- Agents can publish self-contained HTML files from their `data/dashboards/` directory through stable, team-authorized, CSP-sandboxed Canvas links using the `dashboard_link` tool.
- Canvas dashboards can run confined read-only SQLite queries on every load with bound viewer/URL parameters, capped results, drill-down links, and visible query diagnostics. `data-db` paths are relative to the agent workspace root (e.g. `data/app.db`); sandboxed agents can only query databases under `data/`.
- Canvas dashboards have a versioned public Dashboard Kit with light/dark and A4 print themes (dark follows the OS `prefers-color-scheme`, overridable with `data-theme="light"`/`"dark"`), common interactive components, sanitized Markdown, CSV export, and vendored ECharts charting.
- Dashboard Kit v2 (`/d-assets/v2/`): "needs attention" callouts, KPI strips with number/currency/percent formatting, deltas and sparklines, status pills, segmented filters, table column formatters, pills, links, severity dots and a show-all row cap, a `format` helper, and calmer chart theming (faint grids, area fills, readable heatmaps for skewed data). The dashboard skill now ships design rules agents follow. Existing `/d-assets/v1/` pages keep working and pick up the refreshed styles.
- Agents discover a built-in dashboard skill with cloneable HR, OKR, and customer-success Canvas templates, seeded SQLite schemas, and a rebuildable CS wiki workflow. OKR starters form their own shareable template family.
- `dashboard_link` lints each dashboard page without running its code and returns a `problems` list: script syntax errors, top-level names that collide with browser globals (`top`, `window`, `document`, `location`) or other scripts, echarts.js/kit.js load order, `/d-assets/v1/` use, undeclared `YOPLAI.data` names, inline `on*=` handlers next to module scripts, queries returning 0 rows, and `YOPLAI.link` targets that do not exist in `data/dashboards/`. Dashboard Kit also shows a banner when a page throws at runtime, and the skill and templates put page code in `<script type="module">`.
- Canvas keeps the latest 20 observed copies of dashboards outside Git workspaces and provides a `dashboard_versions` tool to list or restore them without changing their links.
- Agents can fully remove Canvas dashboards with `dashboard_delete`, clearing the HTML file, stable link registration, and saved versions while preserving shared databases.
- Each accessible agent has a Dashboards tab with dashboard titles, last updates, and Open/Copy link actions. Dashboards declaring required URL arguments (`yoplai:params`) nest beneath their linking parents without Open/Copy actions; unlinked ones appear under **Needs parameters**.

#### Credentials and connections

- Google OAuth connections can be personal ("Just me") or shared ("Whole team"); tool calls use the requester's personal account, then the team account, otherwise a connect link. Existing connections remain shared.
- Remote MCP OAuth connections support personal and shared credentials, with requester-specific reconnect links and existing grants retained as team.
- Extension API tokens support **Just me** credentials encrypted per requester, with existing team credentials as fallback and a configuration link when missing. The **Just me** tab lets you set every field, not only the token (e.g. your own Jira email, subdomain or project keys); fields left at the team value keep following it.
- Extension settings forms can unset credentials: **Remove my credentials** on Just me, and **Remove team credentials** on Whole team for admins (`DELETE /api/agents/:id/extensions/:extensionId/credentials`). Non-secret settings are kept.
- Agent **My connections** tab lists your personal OAuth, MCP, and extension token connections with a **Just me** and a **Whole team** status column per service; **Disconnect** removes only your personal credentials. Account settings list your Slack pairings and let you unpair.
- Slack users can link existing Yoplai accounts with private, single-use, ten-minute `!pair` links; each paired sender's requests use their own personal credentials, with team-only credentials for unpaired users. Agents are told when a Slack sender is unpaired and can call the new `slack.pair` tool to share a pairing link, so users never need to type `!pair`. The pairing page uses the platform theme and `branding.name`/logo.
- Slack credential refusals provide one personal connection link that pairs an unpaired sender and connects Google OAuth, an extension token, or extension-owned OAuth for a specific resource, with reconnect links and a confirmation in the original thread. Forwarded links are refused before the form is shown.
- External extensions can request Slack connection links and register OAuth completion hooks through the host context; connector registration is restricted to the extension's own ID.
- Extensions declare their own OAuth providers (`oauthProviders` descriptors), registered by the gateway at load (equivalent duplicates are fine, conflicting ones fail the load). Descriptors support `tokenAuth: "basic"` (HTTP Basic client credentials), `accountFromTokenResponse` (account label from the token response), and `tokenRequestFormat: "json"` (JSON token/refresh/revoke bodies, e.g. Notion).
- Extensions can choose OAuth scopes from merged root/agent settings; missing grants return a reconnect link requesting those scopes. OAuth extensions sharing one provider account (e.g. Gmail and Google Drive) each get a Connect card requesting their own scopes.
- Extensions can offer OAuth instead of API keys: in OAuth mode the agent page shows only the Connect button. Zendesk connects via OAuth (provider URLs take `{subdomain}` from `oauth.providers.zendesk`; rotating refresh tokens are refreshed single-flight).
- Google Drive's write setting is separate for Just me and Whole team, sits inside the connect card, saves as soon as you toggle it, and Connect requests the matching scopes.
- Scheduled jobs record their creator and let chat and web users choose **Mine** (owner) or **Team** credentials. Mine jobs also use personal connections made on another agent, ahead of the team connection; unusable personal connections produce a delivered reconnect error.

#### Extensions and MCP servers

- Remote MCP servers appear as individual extension cards. Members can add HTTP servers with immediate OAuth, disconnect credentials, and (admins) remove shared servers with confirmation.
- MCP servers look and behave like normal extensions: sorted alphabetically with them, the whole card links to a config page (`/agents/:agentId/mcp-servers/:serverName`) with Just me / Whole team connect for OAuth servers (showing the connected account), a JSON config editor (secrets masked) for non-OAuth HTTP servers, and Remove.
- Servers added from the UI get a readable key from their site (`mcp.linear.app` → `linear`, then `linear_2`), and cards show the server-reported name and description once connected, saved as `displayName`/`description` on UI-added `mcp.json` entries. Any server entry, stdio included, may set optional `displayName` and `description`. Servers without an icon show the official MCP logo; HTTP servers show their website icon (cached in `$YOPLAI_HOME/mcp/icons.json`).
- Adding a custom extension shows a confirmation toast with the server name, and a warning toast when the server is already added.
- Superadmins have an **MCP servers** admin tab (`/admin/mcp-servers`) to add a shared MCP server for all agents, shown as a card grid; agent pages get Enable/Disable for shared servers and a superadmin-only form to edit their name and description.
- Superadmins can star "top" extensions and MCP servers (including shared ones) on the **Top extensions** admin tab; starred items sort first in every agent's extension list and feed the connect prompt.
- "Connect <agent> to your tools" prompt: the first time you open each agent's chat, a dialog lists recommended extensions and MCP servers with descriptions, shows which are connected, and lets you connect, enable, grant missing permissions, or set up the rest — API-key extensions (Notion, Jira, …) are set up inside the dialog. It waits while an onboarding tour step is shown. Reopen it with **Connect tools** next to **Restart tour**.

#### Multi-user and admin

- Email/password sign-in (`extensions.multiUser.emailAndPassword.enabled`), with a sign-in / create-account form on the login page. `oauth.google` is no longer required; `/api/capabilities` reports `authMethods`.
- **⚠ BREAKING** Multi-user `autoApprove` setting (default `true`) controls whether new sign-ups are approved immediately or wait for admin approval.
- Private teams with creation controls, list badges, and a one-click Private/Public toggle. New users join public teams as removable members at sign-up by default (`extensions.multiUser.autoJoinPublicTeams: false` for manual membership). Existing teams become private once on upgrade; new teams default to public.
- First-run onboarding tour (driver.js) for multi-user logins: walks through the agent grid, agent settings, extensions, connections, dashboards, and a first chat. Skippable at every step; status is saved per user via `GET/PUT/DELETE /api/me/onboarding`, and existing users see it once on next login. A "Restart tour" link sits in the sidebar footer.
- Append-only settings audit in gateway-owned `audit.db`, with redacted secret changes and an admin-only `/api/audit/settings` API.

#### Chat

- Web chat shows friendly tool-call lines (e.g. "Listed Claap workspaces"). Labels come instantly from the tool name and key arguments, refined by per-tool templates the maintenance model generates once and stores in `tool-labels.json`. Consecutive tool calls collapse into a "Ran commands" / "Called tools" sub-section; bash commands render in monospace and full-view bash output as a terminal-style block.
- Agents can return exactly `NO_REPLY` to keep a turn in history without delivering text on any channel; web chat hides it in simple view and shows the raw token in full view.

#### Slack

- Slack agents can read thread parents and replies with `slack.get_thread_replies`, including cursor paging and time windows.
- Slack agents can list, create, read, find sections in, edit, share, and delete Slack Canvases, and find, read, create, update, and delete Slack List items, with dedicated agent tools.
- Slack agent tools `slack.join_channel` and `slack.leave_channel` (require `channels:join`, `channels:manage`/`groups:write` scopes and app reinstall).
- Slack DMs support `dm.proactiveReplies` (`enabled`, `maxReplies`): users outside `dm.allowFrom` can reply in the thread of a DM the agent sent them, e.g. an HR agent reaching out to employees. `dm.reactionNotifications` lets DM reactions reach the agent; reaction turns include the reacted message text and post replies in its thread, and channel context exposes `conversation_id`.
- Slack channel option `threadUnlock` (default `false`): with `requireMention: true`, one mention unlocks a thread so later replies there need no mention.

#### Discord

- Discord can allow all or selected bot users to trigger agents with explicit mentions through `extensions.discord.allowBots`, with self/webhook protection, history capture, and gateway loop guarding.
- Discord agents can @-mention other bots: `discord.list_users` includes bot accounts (flagged `bot: true`), and sender, history, and thread starter show each author as `name (<@id>)`, with `, bot` for bots. Replies to other bots are posted once, complete, instead of streamed.

#### Scheduler, agents and runtime

- Scheduler jobs support one-shot `runAt` times through the API, CLI, and agent tools. Missed jobs fire after restart, then disable themselves while retaining output and history.
- Agents can trigger a manual run of their own scheduler jobs with the `scheduler.run_job` tool.
- Scheduled jobs tab: on/off switch to pause or resume a job, and a delete button with a confirmation dialog. Team jobs can only be paused, resumed, or deleted by admins and superadmins (also enforced for the API and chat tool).
- Agent-authored runs support configurable consecutive-turn and hop-count loop guards through global or per-agent `agentLoop` settings.
- Sandboxed agents can run under rootless Docker: `YOPLAI_CONTAINER_USER` sets the container `uid:gid` (default: the gateway process uid, correct for a rootful daemon).
- Langfuse generations show the provider/model.

### Changed

- **⚠ BREAKING** Admins are scoped to their teams: they only see, chat with, and configure agents of teams they belong to, and only add/remove members of those teams. Only superadmins see everything and create or delete teams.
- **⚠ BREAKING** OAuth providers ship with extensions: Google and Zendesk descriptors are no longer built into the platform.
- **⚠ BREAKING** Zendesk defaults to OAuth; set `mode: api_key` with `subdomain`, `email`, and `apiKey` to keep the API-token setup.
- **⚠ BREAKING** Slack channels with `requireMention` no longer auto-unlock threads after a mention; every thread message needs a mention unless the channel sets `threadUnlock: true`.
- **⚠ BREAKING** Sandboxed agents mount `AGENTS.md` and `agent.yaml` read-only (including on a fresh workspace's first run), so agents can't rewrite their operator instructions or sandbox/tool config; a missing `AGENTS.md` is restored. `SOUL.md`/`USER.md` templates are no longer re-seeded into existing workspaces, so operators can remove them.
- Whole-team extension setup (shared credentials, team OAuth connections, shared MCP server config) is admin-only; other users see it read-only and set up their own connection (adding a custom extension no longer offers them a team choice).
- Personal Google connections and personal extension tokens/settings (e.g. Zendesk, Notion, Pipedrive) follow you across agents: set them once and they apply on every agent where the extension is enabled, with no reconnecting per agent. Team values stay per agent, and reconnecting keeps scopes already granted.
- Agent edit page: extension cards use two columns and the on/off toggle is gone. A card shows a checkmark once credentials exist for Just me or Whole team (secrets or an OAuth connection), otherwise a "+" linking to its config page. Saving personal credentials or connecting OAuth turns the extension on for the agent; extensions without settings are enabled/disabled from their details page. Removing credentials turns a credentialed extension off. The list renders once in final order instead of reshuffling as MCP cards and stars load.
- Clicking an extension card opens one page with the extension details and its settings form; the separate **Configure** step is gone (old `/agents/<id>/extensions/<ext>/config` links still work).
- Extension, Google OAuth, and MCP connection pages show credentials in **Just me** / **Whole team** tabs ("Only used by you" / "Can be used by the whole team") instead of a dropdown. Each tab shows a status pill (green connected/configured, red needs reconnecting or missing access, gray not set up), admin-managed tabs show a lock icon, and pages open on the tab in use (Just me, else Whole team, else Just me). Usernames and emails show in clear.
- Extension settings without Just me/Whole team tabs render in a bordered panel; checkbox settings align their description under the label.
- Agent **Scheduled jobs** tab is a list: recurrence reads in plain language ("Monday and Thursday at 07:30") with the time zone, a prompt preview, a paused marker, and a Mine/Team switch. The create-job form is removed; ask the agent in chat to create jobs.
- Team scheduled jobs are shared with everyone on the agent; Mine jobs stay private. Switching modes updates ownership, Team cards show the original creator, and scheduler guidance explains when to choose each mode.
- Agent catalog hides agents a non-admin can't chat (e.g. private-team agents) instead of showing an inert card, and `/pool-actions` no longer returns team names for agents the user can't access.
- Web chat folds consecutive thinking and tool calls into one muted, collapsible "Working / Worked for Ns" group (expanded while streaming, collapsed once done) in both views. Thinking lines show a live excerpt, then "Thought for Ns"; bubbles and timestamps on thinking and tool lines are gone.
- The chat thinking-level selector is shown to superadmins only.
- Dashboard skill separates a strict technical contract from design guidance and offers layout archetypes (monitor, brief, worklist, profile, compare, guide), so dashboards vary in shape. Agents sharing drill-down dashboards include the query string in the link.
- Dashboard assets are cached for a week instead of a year.
- Slack: when a long run completes, the progress bubble is deleted instead of left as "Completed."; failed and interrupted runs keep their status line.
- Slack agents are told their final text is delivered to the thread automatically, so they no longer reply through `slack.send_message`.
- Langfuse tracing uses the Langfuse JS SDK v5 (OpenTelemetry) instead of v3, so traces keep flowing once the server moves to `events_only` ingestion. Session IDs, environment, metadata, and the trace tree are unchanged; session/user/tags are stamped on every observation. Missing keys now disable tracing instead of failing.
- Upgraded the Pi SDK packages to 0.87.1 so Anthropic OAuth requests for Claude Opus 5.5 report the required Claude Code version; gateway retries and interrupted tool-call repair update Pi's canonical session context.
- Model context-size data updated for new models (incl. Claude Sonnet 5.5).

### Fixed

- Gateway no longer crashes at startup when one agent's extension config is invalid (e.g. a missing credential); it logs a structured error and skips that extension for that agent.
- `/internal/tools` returns the upstream error's 4xx/5xx status (e.g. Google 404) instead of masking every failure as 500, so agents diagnose causes correctly.
- Sessions no longer fail on every prompt after `/compact` with `Cannot read properties of undefined (reading 'input')`.
- Pi sessions (host and sandboxed) no longer break permanently with `tools.N.custom.input_schema: JSON schema is invalid` when an MCP tool schema has a field such as `assignee`: session redaction keeps tool declarations verbatim.
- Scheduler tool params use `anyOf` for nullable fields, so models such as opencode-go MiMo no longer leak tool calls as text.
- Subagent reasoning effort reaches the CLI: codex uses `model_reasoning_effort` (was ignored) and pi gets `--thinking` (was dropped); orchestrator and `subagents start` fall back to profile reasoning.
- Sessions whose first turn was aborted now get an automatic title on a later turn instead of staying untitled.
- Messages sent mid-turn appear after the agent's already-streamed thinking, text, and tool calls instead of jumping above them, and follow-ups sent before the first prompt starts run behind the user's message instead of ahead of it. Pi history keeps each assistant message with its own tool calls, so reloaded chats keep that order.
- Live web-chat streams stay scoped to their originating conversation when switching sessions.
- The "Context compacted." notice stays where compaction happened instead of pinning to the bottom.
- Thinking and activity durations survive page reloads and stopped runs (start/end times stored on thinking blocks).
- Removed the blinking text cursor on streaming messages, which sometimes showed mid-turn before later thinking or tool traces.
- Generic "Progress updated." status lines no longer appear in web chat or the Slack progress bubble.
- Blank UI after a gateway restart: shutdown stops the Vite preview process tree, and Tailscale-served UIs bind to loopback even with LAN UI configuration.
- Users return to their requested dashboard or app deep link after Google sign-in, and Canvas drill-down links keep their query string through login.
- Canvas dashboards follow the web UI's light/dark choice (via a `yoplai-theme` cookie, falling back to `prefers-color-scheme`) and inherit deployment colours from `$YOPLAI_HOME/theme.css`.
- Canvas charts: a missing ECharts or invalid option shows a short message instead of blanking the dashboard; re-rendering replaces the chart cleanly; legends sit at the bottom without overlapping titles; headings stay with their charts across printed page breaks.
- No-argument `dashboard_link` calls discover dashboard files before they are registered, and a file vanishing mid-listing no longer hides the others.
- CS `client`/`qbr` templates show a "No client selected" link back to Clients instead of a blank page when opened without parameters.
- Sandboxed Pi agents load the built-in skills (such as `dashboard`), and headless eval runs start Canvas so dashboard evals work.
- Langfuse records the system prompt again for new Pi sessions after the Pi 0.87 upgrade, and queued messages are traced as user input instead of creating input-less traces or closing the active run's trace early.
- Slack `get_channel_history`/`get_thread_replies` include text from message blocks and attachments, so bot posts (e.g. Zendesk) no longer appear empty.
- Slack pairing no longer fails the origin check (browsers sent `Origin: null` under `no-referrer`), and paired users in user-scoped sessions now receive connect links.
- Connecting an account (e.g. Gmail) on an extension page turns the extension on for any member who connects, not only admins.
- OAuth extensions sharing one provider account (e.g. Gmail and Google Drive) no longer show as set up until their own scopes are granted; the connect prompt shows "Grant permissions" for them and a spinner while enabling.
- Adding a custom extension "Just me" no longer flashes an OAuth popup when you are already connected to that server from another agent.
- Non-admins no longer see "Remove server" on MCP server pages; a rejected removal says only admins can remove the server.
- Returning to the agent extensions tab, or moving between the extension list and MCP server pages, no longer blanks the page while MCP status loads.
- Top extensions shows MCP display names instead of config keys.
- Onboarding tour stays on its target as late-loading cards re-render, and adapts its Gmail steps when Gmail is already connected or only needs a grant.
- Extension pages open almost instantly: the credential encryption key is derived once instead of per extension (~600 ms → ~20 ms per catalog request).
- OAuth descriptors are registered before extensions activate on runtime reload, so providers are present during start.

## v0.24.0 — Capability discovery, auto-titled sessions + resilient model runs

Agents that hit a dead end can now discover platform extensions and MCP servers, redirect to a better-equipped colleague, or self-enable no-secret capabilities after confirmation. Web chat gets a centered new-chat hero, a "New chat" button, auto-generated session titles, and a sidebar redesign. Model runs are far more resilient: transient provider errors retry in place, agents can declare a `fallback_model`, sandboxed agents can use OAuth-only providers, and `yoplai models refresh` picks up newly released models without an upgrade. Langfuse sessions become filterable, and the gateway tightens CORS and bumps better-auth for security advisories.

### Added

- Core sessions now receive a short automatic sidebar title after their first successful Pi response. Configure the optional root `maintenance: { provider, model }` to select one shared model for gateway-owned LLM work; it uses the model runtime's OAuth, stored-key, or host-environment credential resolution.
- Sidebar session rows now use the full row width for titles: rename/delete icons overlay the row only on hover, an overflowing title slides horizontally on hover or focus so it can be read in full, and the list scrollbar stays hidden until you scroll.
- Agents can now discover platform extensions and MCP servers when their enabled tools reach a dead end, redirect to agents that already have a match, and self-enable no-secret capabilities after chat confirmation.
- Slack agents can now retrieve newest-first channel history with the `slack.get_channel_history` tool, including bounded time windows and pagination metadata.
- Chat header now has a "New chat" button (top right, after the Simple/Full toggle) that starts a fresh chat for the agent, showing the empty-chat hero like the Agents page "Chat" action.
- Web chat now opens on a centered "new chat" hero: agent avatar, a randomly-picked greeting one-liner (from a pool of 30), the composer, and prompt suggestions when configured (or a subtle note when none exist). Sending the first message slides the composer down to its docked position with a smooth ~0.4s animation. The transcript and composer now share one 720px content rail, and attach/send buttons live inside the input pill.
- Sandboxed agents can now use OAuth-only providers (e.g. `openai-codex`): when an agent has `auth.mode: oauth`, the gateway pre-refreshes the provider's OAuth credential on the host and passes only a short-lived access token into the container, and the runner renews it through a new `POST /internal/oauth-token` gateway endpoint before expiry. Refresh tokens never enter the sandbox. Note: do not configure a OneCLI secret mapping for an OAuth provider's API host — it would overwrite the injected Authorization header.
- Agents can opt into a single `fallback_model` in `agent.yaml`; after transient primary-model retries are exhausted, a silent, tool-free failed Pi turn retries once with that model.
- Added `yoplai models refresh` to fetch Pi's latest provider model catalogs into `$YOPLAI_HOME/models-store.json`, allowing newly released models to be used without upgrading Yoplai.
- Scheduler jobs in `cron/jobs.json` accept an optional `reasoning` field to override the agent's reasoning level per job.
- Agents and scheduler jobs now accept `max` as a Pi reasoning level.
- Langfuse sessions are now filterable: session IDs are formatted as `yoplai:<surface>:<agent>:<id>` and stamped with `userId` plus channel/place tags, so sessions can be filtered by agent, user, and channel like traces. Traces also record the resolved `thinkingLevel` in metadata.

### Changed

- Sidebar navigation now pairs each destination with an icon and shows icons instead of text abbreviations when collapsed.
- Raised muted-text contrast to WCAG AA across the web UI: `--text-muted` is now `#8a8a8a` (dark) and `#6b6b6b` (light), and user-message text in chat is `#a8c4ff` (dark) / `#1d4ed8` (light) instead of a low-contrast accent mix.
- Clicking "Chat" on an agent in the web Agents catalog now always starts a fresh chat session instead of resuming the agent's default "main" session. Each click mints a new logical session key; the gateway creates the new session lazily on the first message. Previous sessions remain available from the sidebar session list.
- Upgraded the pi SDK packages (`@earendil-works/pi-ai`, `pi-agent-core`, `pi-coding-agent`) from 0.80.6 to 0.84.4 across the gateway, agent-runner container, and projects extension. Model and credential resolution now goes through pi's `ModelRuntime`; `yoplai auth login/status/logout` keep the same behavior on the new provider-owned login flow.
- `ui.tailscale.resetOnExit` now defaults to `false`. The previous default ran `tailscale serve reset` on gateway shutdown/restart, which wipes the machine's entire Tailscale serve config — including entries Yoplai didn't create. Set it to `true` explicitly to opt back in.
- **Security:** better-auth bumped to 1.6.30 across web and multi-user (covers the 1.6.11 advisories, including the OAuth implicit-linking account takeover), and the gateway now reflects only the configured server/web base URL origins plus loopback dev origins in CORS instead of a wildcard.
- Toolchain now targets pnpm 12.

### Fixed

- Sandboxed Pi agents now use the same Yoplai base system prompt as host Pi agents, while retaining container-specific instructions.
- Manual scheduler runs (`yoplai scheduler run`) are now detached, so long jobs no longer trip CLI fetch timeouts while they keep running.
- Scheduler model overrides can now use an OAuth provider independently of the agent's configured provider and auth mode, including inside sandboxed runs; OAuth renewal remains scoped to the provider selected for that run.
- Agent-level Slack config (`slack:` in `agent.yaml`) no longer requires an `agent` field on each `channels` entry; the agent is implied. Previously the agent config failed validation with `slack.channels.<id>.agent: Required`.
- A chat message is no longer lost when the model run fails before the model starts (unknown model/provider, missing credentials): the message is persisted to session history before the run begins, so it survives reloads and the session stays visible in the sidebar. Also fixes a latent duplicate user entry on thinking-level fallback retries.
- Extension and MCP tool schemas no longer send regex `pattern` keywords to the model provider. Providers such as opencode-go rejected whole runs with `Invalid JSON schema: regex lookaround is not supported` when an MCP server (e.g. Claap) exposed a Zod v4 `email` pattern. Tools still validate their own inputs.
- Sandboxed agent runs now see the refreshed model catalog: the container mounts `$YOPLAI_HOME/models-store.json` (written by `yoplai models refresh`) alongside `models.json`. Previously only host agents picked up refreshed models; sandboxed runs fell back to the Pi SDK's baked-in list and failed with `Model not found` for newly released models.
- Pi agent turns (host and sandboxed) now retry transient provider failures (rate limits, 5xx responses, queue/backpressure hints, and connection resets) instead of failing the run. Host and container classify and delay retries through one shared contract. The failed turn is dropped and the conversation resumes from where it broke, so a late failure after many tool calls no longer loses the work and the user prompt is never re-sent. Configure `retryMaxAttempts` and `retryBaseDelay` per agent when the defaults of three attempts and a two-second initial delay do not fit the provider.
- `pnpm update-models` now discovers models like the gateway does: it falls back to `$YOPLAI_HOME/agents/*` when `agents` is unset in `yoplai.json`, scans `pool` agent directories, and collects top-level `subagents` models. Previously it required an explicit `agents` list and missed pool/subagent models.
- Pi CLI subagent runs now surface the assistant's final answer in `latestOutput` (`yoplai subagents list`/`status`) instead of the raw `{"type":"agent_settled"}` event, and the logs view no longer shows raw token-delta noise.
- Session persistence no longer redacts Anthropic thinking-block signatures (`thinkingSignature`), which bricked pi-adapter sessions on the next turn with API 400 `Invalid signature in thinking block`. Sessions already redacted need a fresh session.
- `yoplai user token create` no longer fails when unrelated extensions reference env vars absent from the current shell (e.g. `DISCORD_TOKEN`); only multi-user secrets are resolved.
- `yoplai subagent` and `yoplai subagents` CLI calls now authenticate to the gateway with a bearer token (`YOPLAI_TOKEN` env var, falling back to the cached `yoplai user token create` token), so they work when the multi-user extension is enabled instead of failing with `unauthorized`.

## v0.23.0 — Slack live progress, document understanding + agent dreams

Agent runs now report durable, sanitized live progress in Slack, backed by new
session-scoped task lifecycle tools. Text-only models can understand images
through generated descriptions, PDF uploads gain bounded OCR extraction, and
opt-in nightly dreams consolidate recent sessions into workspace memory.
Scheduler jobs can run scripts and deliver results straight to chat surfaces,
and teams gain a standing All users membership rule.

### Added

- Durable, session-scoped lifecycle tools for agents to adopt, checkpoint, pause, resume, and complete work.
- Agents running text-only models now receive generated descriptions for attached images and can re-query them with `describe_image`.
- PDF uploads now fall back to bounded English/French OCR, and sandboxed agents can extract PDFs from their approved workspace paths with `extract_document`.
- Agent workspaces can provide curated starting suggestions for new web chats.
- Teams can now use a standing All users membership rule, granting their agents to every current and future user.
- Forked pool agents can now serve multiple teams or use a standing All teams assignment.
- Opt-in nightly agent dreams consolidate recent sessions into durable workspace memory, with `yoplai dream <agent-id>` for manual and dry runs. The default prompt directs agents to skim repetitive scheduler-run transcripts instead of consolidating every occurrence.
- Scheduler jobs can now run a script instead of (or before) an LLM turn: `payload.script` + `noAgent: true` runs a script-only job whose exit code — never a model's self-report — decides success or failure, and `payload.script` + `payload.message` gates the agent behind the script's final stdout line (`{"wakeAgent": false}` silences the tick with no tokens spent). Opt-in `payload.quietOutput: true` skips the output file for uneventful runs. Configure both shapes via `cron/jobs.json` or the scheduler HTTP API; see `packages/extensions/scheduler/README.md`.
- Scheduler jobs can now push their result to Discord, Slack, and Telegram via a job-level `deliver` list, at the runtime level rather than through an agent tool call: agent-job responses and non-empty script stdout are delivered, silent ticks and empty script output stay silent, and any errored run always delivers an alert. A missing or failing target is recorded as a warning on the run and never blocks the other targets. See `packages/extensions/scheduler/README.md`.

### Changed

- The agent edit page's team assignment is now a compact toggle-pill row; Save and Cancel appear only when the selection has unsaved changes.
- The team detail modal's membership editing (All users toggle, Add, Remove) now stages changes locally with Save/Cancel, instead of applying each interaction to the server instantly.
- Chat suggestion cards now sit under a "What would you like to do?" lead line and carry a subtle arrow icon, making them read as tappable prompts.

### Fixed

- Slack progress message now only appears for runs longer than 30s, and follows the same thread/reply policy as the final response (was: posted on every message, always in a thread).
- Show Slack follow-ups queued behind active work as waiting, rather than interrupted.
- Slack now keeps one in-thread progress message updated with sanitized, descriptive checkpoint milestones, heartbeats, and a clear completed, failed, or interrupted outcome for each agent run.
- Sandboxed agents now deliver lifecycle checkpoints to that same safe progress message.
- Preserve active durable tasks when explicit `/stop` or `/abort` interrupts a run, and queue ordinary follow-ups instead of interrupting them.
- Sandbox agent images are rebuilt when their baked runner output drifts after a gateway upgrade, and dev-mode image rebuilds no longer fail from a wrong relative Dockerfile path.
- An agent extension with incomplete configuration no longer stops that agent's runs; the UI routes unconfigured extensions to their setup flow and rejects invalid enables instead of writing partial config.
- Google sign-in now returns users to the configured web base path instead of the server root.
- Container callback identities sent as empty strings are now rejected instead of bypassing the run-bound identity guard, and malformed container/history protocol payloads are rejected at the seam.
- The web chat compaction action now prevents duplicate in-flight requests, shows progress, times out stalled requests, and permits retry after failure.
- Gateway observability and Pi runtime session files now redact credentials and signed URL authorization after authorized execution.
- Follow-up messages and stop requests now reach only the run they were sent to: each container run gets its own IPC namespace and every queued message carries its target agent, session, and run, so a second chat with the same agent can no longer swallow another chat's follow-up or be interrupted by another chat's stop.
- A follow-up sent in the moment a run is finishing is now held for the next run instead of being silently dropped, and the reply says "queued for next run" when that happens.
- Slack no longer answers the same message twice: a Slack retry, or the overlapping message and mention deliveries of one @-mention, now produce a single agent turn. Duplicate suppression is per bot, so two Slack apps in the same channel each still receive the message, and a message the bot ignores no longer silences the mention that would have been answered.
- A Slack message whose handling fails without the failure ever reaching the user no longer suppresses Slack's own retry, so the retry can still serve it.
- Queued follow-ups now carry their source surface, and Slack channel, thread, and message identity, so a misrouted delivery can be traced without reading message content.
- Chat composer no longer sends a half-typed message when Enter confirms an IME composition (Japanese, Chinese, Korean input).
- Simultaneous compaction requests for the same session now share one compaction run instead of racing two rewrites of the same history.
- Container IPC directories left behind by a failed launch or a crashed gateway are now reclaimed instead of accumulating on disk.
- Switching a team to All users no longer erases its explicit member roster; unchecking All users restores the saved members instead of leaving the roster empty.
- Team deletion warnings now name users who would become teamless, including when the team uses the All users rule.
- Changing a fork's team assignment no longer restores its retired pre-migration team after a service restart.
- Agent chat markdown now renders raw HTML literally, preventing malformed tags from truncating messages or injecting markup.
- Scheduled job runs are now traced as `yoplai:scheduler:<agent>` in observability platforms instead of being mislabelled as chat runs.
- `yoplai scheduler update` now merges payload flags onto the job's existing payload, so changing the message no longer silently drops the job's session id or script.
- A scheduler `cron/jobs.json` entry that fails validation is now skipped on its own instead of disabling every other job of that agent.
- Agent extension settings now show root-configured Slack, Discord, Telegram, IRC, and webhooks integrations as enabled and lock their toggles so the UI cannot contradict the live configuration.
- Slack reactions are now off by default and require per-channel opt-in before they can start an agent turn.
- External extension API routes now respect the extension enabled state after hot reload.
- Browser tab titles now include configured branding, agent names, and page sections.
- The Harbor eval base image now builds the complete gateway workspace with the repository-supported Node 22 and pnpm 11 toolchain.
- Agent extension updates now keep secret references on disk while installing resolved values into the live runtime config.
- Fast agent runs no longer duplicate user history rows, and concurrent session mapping updates no longer lose newer entries.
- Board activity lookups now reject path-like project identifiers instead of scanning directories outside the configured projects root.
- Concurrent project-agnostic subagent starts now reserve labels atomically, so two requests cannot create duplicate labels under the same parent.
- Concurrent scheduler updates for one agent no longer overwrite newer job snapshots, and scheduler/heartbeat timers no longer restart themselves after extension shutdown.
- A failed Slack Socket Mode startup no longer leaves a live gateway event subscription behind while other bots continue running.
- Failed multi-user pool-agent forks now remove their partial workspace so the assignment can be retried after correcting the pool definition.
- Orchestrator claims are now scoped by configured project, so unrelated tracker issues with the same opaque provider ID can run concurrently.
- Concurrent lead-session creates, renames, archive changes, and auto-title updates no longer overwrite one another in a project's session index.
- Concurrent project Space updates are now serialized and written atomically, preventing simultaneous worker deliveries or queue actions from dropping each other's state.
- Failed project subagent workspace setup no longer leaves a phantom run record that blocks retrying the same slug.
- Concurrent project creation now allocates distinct IDs, and a stale `projects.json` counter heals from existing project directories instead of reusing an ID.
- Web chat history refreshes no longer let an older response overwrite newer history for the same agent and session.
- Sandboxed agents no longer lose container follow-up messages queued in the same millisecond or redeliver a message while its IPC handler is still pending.
- `yoplai eval run --config` now loads the exact requested file, and `--model` now applies the requested model to the agent run instead of changing output metadata only.
- Multi-user OAuth connect, status, and disconnect routes now enforce agent access, preventing users from reading or changing another team's agent connection.
- Gateway signal handling no longer exits before extension shutdown hooks finish.

## v0.22.0 — Yoplai rename + Slack session threads

The project is now Yoplai: config lives in `~/.yoplai/yoplai.json`, env vars are
`YOPLAI_*`, and the CLI is `yoplai` — with legacy AIHub names kept working behind
deprecation warnings. Slack gains session-bound threads so proactive follow-ups
keep their context, and MCP remote servers are now connectable from the UI.

### Added

- MCP extension settings now list each remote server and provide OAuth connect, reconnect, and disconnect actions per agent.
- Slack agents can create session-bound thread parents with `slack.create_thread` for proactive follow-ups that preserve context.
- Replies in Slack session-bound threads now resume the creating session and stay in that thread.
- Slack proactive DMs now leave persistent one-time visibility notes for the main agent session when the recipient replies.

### Fixed

- Gateway access logs now suppress successful fast UI polling and health checks, while retaining errors and useful request logs without ANSI status codes.
- Streamed container stderr is logged at info instead of error — agent runners write normal startup chatter there, so every chunk surfaced as `level:error` in observability. Real failures still log as errors via the container exit path.
- Project scanning no longer fails when the scan root disappears mid-scan, which raised an unhandled rejection.
- Pool globs ignore Git metadata, so repository `.git` directories no longer fail strict pool discovery; hidden agent directories stay discoverable.

### Changed

- **Project renamed AIHub → Yoplai.** The config home is now `~/.yoplai/yoplai.json` and env vars are `YOPLAI_*`. The legacy `~/.aihub`, `aihub.json`, and `AIHUB_*` names still work but log a deprecation warning. The CLI binary is now `yoplai`, with `aihub` kept as a compatibility alias (the orchestrator extension's `aihub-claude-rpc-shim` bin alias is likewise retained alongside the new `yoplai-claude-rpc-shim`). `$AIHUB_HOME` inside config values (e.g. `agents` globs) still expands, alongside the new `$YOPLAI_HOME`.
- **⚠ BREAKING (home resolution):** the default home directory is now chosen by which of `~/.yoplai` / `~/.aihub` contains a config file, not by which directory exists. A legacy `~/.aihub` holding only state (`.env`, `auth.json`, `sessions/`) but no `aihub.json` now resolves to `~/.yoplai` silently — set `YOPLAI_HOME` to pin it if that's not what you want. This replaces a bug where an empty `~/.yoplai` (e.g. created by a stray write) would silently sever a legacy install from its config.
- **⚠ BREAKING (unversioned, no legacy fallback):** `yoplai projects start --json` and `yoplai projects status --json` now emit `"type": "native"` where they previously emitted `"type": "aihub"`. Scripts matching `type === "aihub"` will silently stop matching.
- IndexedDB: the browser-side attachment staging database is renamed from `aihub` to `yoplai`, with no read-fallback to the old database. This only affects transient staged uploads that were never submitted (an in-progress project-create form, or a not-yet-submitted attachment on a project detail page) — any already-submitted/persisted project content is unaffected. Anyone with such a draft in flight at upgrade time needs to re-attach the file(s).
- The gateway's docker agent network is renamed `aihub-agents` → `yoplai-agents`, with no lookup fallback. `ensureNetwork` auto-creates it on first run, so this is low impact, but a pre-existing `aihub-agents` network is left orphaned and can be removed manually.
- The tailscale serve path for the UI moved from `/aihub` to `/yoplai` (Vite's `base` moved with it). Existing `https://<host>.ts.net/aihub` bookmarks and shared links break and must be updated — there is no redirect. The stale `/aihub` mapping in tailscaled's persistent serve config is cleared automatically the first time the gateway refreshes its serve paths after upgrade.
- The workspace's internal npm package scope changed from `@aihub/*` to `@yoplai/*`. Nothing in this repo is published, so this only affects consuming this repo as a pnpm workspace, not any published-package consumer.

Migrated automatically, nothing to do:

- The macOS launchd service label and plist filename are renamed `com.aihub.gateway` → `com.yoplai.gateway`. A pre-rename install stays fully controllable: `status`/`start`/`stop`/`restart`/`uninstall` fall back to the legacy label with a one-time deprecation warning, and `yoplai gateway install` migrates it in place (the legacy job is booted out before the new one is bootstrapped, and its plist is deleted only after the new bootstrap succeeds; a failed bootstrap rolls back to the legacy service). `uninstall` removes both when both are present.
- `yoplai-theme` localStorage key, migrated from `aihub-theme` on first read; a shared `readMigratedLocal` helper does the same move-on-read for every other renamed `yoplai:*` key, covering board, context-panel, projects, chat-session, and layout state.
- Container stdout protocol markers accept both `---YOPLAI_*---` and legacy `---AIHUB_*---` spellings; a legacy sandbox image logs one deprecation warning and still works, but should be rebuilt.
- The `x-yoplai-auth-context` header (multi-user forwarded auth) still accepts `x-aihub-auth-context`.
- The `yoplai:<agentId>` project `runAgent:` prefix still accepts the legacy `aihub:` prefix.
- Orchestrator worker session transcripts: a pre-rename `<workspace>/.aihub/{claude,pi}-sessions/` directory is renamed (moved, not copied) into `<workspace>/.yoplai/{claude,pi}-sessions/` the first time a worker resolves it, logging one `[worker-runner] Migrated legacy session dir ...` warning; after that, `.aihub` no longer exists under that workspace.
- Orchestrator project-local event logs still read rows pointing at the legacy `<project>/.aihub/codex` directory; new logs are written under `.yoplai/codex`.
- The `${aihubCli}` prompt-template variable (for custom Shaper templates under `<homeDir>/prompts/`) still resolves to the CLI path, logging one `[prompt-factory]` deprecation warning; use `${cli}` instead.

Frozen, do not touch:

- The OAuth token-at-rest encryption salt keeps its literal `aihub-oauth-token-at-rest-v2` spelling — existing `enc:v2:` ciphertext was derived from it. A new salt requires a new `enc:v3:` prefix, never an edit to the v2 salt.

### Upgrade notes

- Nothing is required. If you want to fully move off the legacy names: rename `~/.aihub` to `~/.yoplai` and `aihub.json` to `yoplai.json`, rewrite `AIHUB_*` env vars to `YOPLAI_*`, and rebuild any container image pinned as `aihub-agent:*`.

## v0.21.0 — Native IRC extension + Discord streaming

Agents can now join IRC: a native IRC channel extension with per-agent connections, DM controls, and loop protection. Discord replies stream live with acknowledgement reactions and inbound attachment support.

### Added

- Native IRC channel extension: agents participate in shared IRC rooms with bounded context, DM controls, and loop protection, providing the native gateway lifecycle and normal IRC interoperability needed for human and agent collaboration.
- IRC agent-owned connections: each agent can own its IRC credentials, routes, and DM policy, while shared gateway routing stays compatible during migration.
- IRC acknowledgement and batching: accepted messages get an immediate persistent 👀 acknowledgement (agent runs can take a while, so users know the message landed), and a per-sender `debounceMs` batches one-line-per-message IRC bursts into a single agent run — previously each line triggered its own run and unmentioned follow-ups were dropped in mention-only channels.
- Discord replies stream live into an editable message, acknowledged messages receive a configurable 👀 reaction, and supported image/PDF/Office attachments are forwarded to the agent.
- IRC supports agent-owned connections alongside the shared transport, persistent acceptance acknowledgements, per-sender channel/DM debounce, and newline- and word-aware reply splitting.

### Fixed

- Gateway tool failures now emit one-line JSON logs with extension error metadata.
- IRC debounce batches count as one A2A turn, stale batches do not dispatch to inactive agents, and application replies wait for server registration before sending.
- Discord streaming failures no longer leak timer promise rejections, and acknowledgement reactions are cleaned up for non-streamed and tool-owned forum replies.

### Fixed

- IRC replies now split on word boundaries with one message per line; they were hard-cut every 400 bytes with newlines collapsed, breaking sentences mid-word.
- IRC transport routing hardened: disabled DMs, stale lifecycle callbacks, unbounded offline output, and control-byte payloads can no longer create unsafe IRC behavior.
- A failed initial Discord message post no longer leaves the acknowledgement reaction active or surfaces as an unhandled rejection.
- Scheduler output lookup now guides agents to the list-to-output flow instead of letting them retry output reads without a job ID.
- Single-user installs stay usable without pool config; team/fork UI is hidden unless pool-backed agents are enabled.
- Routed web pages (Edit-Agent, Teams) can scroll past the viewport again; the left-nav main pane clipped overflow, hiding content below the fold.

### Changed

- All pi SDK packages aligned on ^0.80.6 (gateway, agent-runner, projects extension), removing runtime drift between in-process and sandboxed agent runs and picking up new model definitions (Sonnet 5, Fable 5, "max" thinking level).

## v0.20.0 — Teams, per-agent extensions & OAuth connections

The largest release to date: role- and team-based multi-user access control, an admin Edit-Agent hub for per-agent extension configuration, and per-agent OAuth connections (Google Drive) with tokens encrypted at rest — plus a Plane tracker for the orchestrator and scheduler/Telegram hardening.

### Fixed

- Agent chat sidebar SESSIONS list is now independently scrollable (ALG-264). The nested flex scroll chain in `AgentSidebar.tsx` was broken so the sessions list overflowed past the viewport and older sessions were unreachable; `.sidebar-content` now has `min-height: 0`, `.sidebar-sessions` has `flex: 1`, and `.sessions-list` has `flex: 1` + `min-height: 0`, so the list scrolls while the Orchestrator/Agents nav and SESSIONS header stay fixed.
- `/compact` no longer creates a duplicate sidebar thread (ALG-266). Compaction summarizes the conversation in place under the same session, but the internal summarization run used an ephemeral `compact:<sessionId>:<uuid>` session whose history file leaked into `GET /api/agents/sessions` and surfaced as a standalone thread titled "Summarize the conversat…". The sidebar listing filter (`sessionIdIsInteractive`) now excludes `compact:`/`compact-` prefixed sessions alongside the existing scheduler/slack/webhook/bench exclusions, so only the original thread remains.
- Team chat access is now enforced on every agent run/write/read surface, not just the visible agent list. Direct REST run dispatch (`/api/agents/:id/messages`, `/compact`), agent read surfaces (`/api/agents/:id`, status, history, session resume/delete/rename), WebSocket `subscribe`/`send`/status fan-out, agent-bound media upload and download, and bearer/API-token access all reject a user who lacks team access to the target agent and allow one who has it, with admin/superadmin staff bypass preserved. This closes a gap where a determined caller could bypass list-level filtering via a direct API/WS/token call. As part of this, the aggregate `GET /api/agents/status` and `GET /api/agents/sessions` endpoints (which are already filtered per user) are no longer mis-treated as single-agent addresses and wrongly rejected for non-staff users.
- Telegram `/new` now correctly starts a fresh conversation (ALG-308).

### Changed

- Team assignment now lives on the Edit-Agent page. The `/agents/:agentId/edit` page has an admin-only **Team assignment** section that assigns a never-forked pool agent to a team (via `assignPoolToTeam`) or moves an already-forked agent between teams (via `reassignFork`), showing the current team and a "will move from previous team" warning before a move. The equivalent inline Move/Assign-to-team controls have been removed from the pool catalog cards, so team assignment happens in one place. Both actions still call the existing admin-guarded fork APIs and persist; the controls remain admin/superadmin-gated.
- Scheduler jobs now default to a 30-minute timeout with an optional per-job override, so a hung job can no longer wedge the scheduler loop.
- Extension secret env-var names are now unscoped (the raw name, no agent/extension prefix), so `$env:` refs resolve against the agent's `.env` directly.
- Web navigation is unified and power/admin surfaces are gated to `superadmin`.

### Added

- OAuth token encryption at rest + operator setup docs (ALG-359): OAuth access and refresh tokens are now encrypted with AES-256-GCM before being persisted to the connection store under `$AIHUB_HOME/oauth/` — a leaked token row is ciphertext (`enc:v2:...`), not a live Google grant. The AES key is derived (scrypt, once per cipher instance) from a new `oauth.encryptionKey` instance-config secret (`$env:` refs supported, e.g. `$env:AIHUB_OAUTH_ENCRYPTION_KEY`). The store **fails closed**: when the key is unset it refuses to persist tokens (connecting a new account errors and logs a startup warning) so a plaintext token row is never created; existing legacy plaintext rows still read and are re-encrypted on next save. A new operator setup guide (`docs/oauth-google-drive-setup.md`) documents enabling the Google Drive API, configuring the OAuth consent screen with the Drive read-only scope, registering the per-deployment callback URL in the operator's own Google OAuth client, and setting the client ID/secret and encryption key in config.
- OAuth connection reliability (ALG-360): connections never silently break. Access tokens now refresh silently while the refresh token is valid (`resolveToken` refreshes within 60s of expiry against the provider token endpoint), so agents never see an expired token. A connection has a first-class three-state lifecycle — `connected` / `needs_reconnect` / `disconnected` — exposed via the service state machine and the `/api/oauth/:provider/status` `state` field. An unrecoverable refresh failure (provider `invalid_grant`, or an expired token with no refresh token) transitions the connection to `needs_reconnect` (retained, not deleted) and `resolveToken` returns a clean `reason: "needs_reconnect"` signal instead of a cryptic error; transient failures (network/5xx) keep the still-valid grant. Disconnect best-effort revokes the grant at the provider (RFC 7009 revocation endpoint) before clearing the stored connection. The `/connections` web page renders `needs_reconnect` as a distinct badge with a one-click **Reconnect** action alongside **Disconnect**.
- Per-agent OAuth connect framework (ALG-357 tracer bullet): provider registry with a Google descriptor (`packages/shared/src/oauth`), a pluggable BYO credential source, host authorize/callback routes (`/api/oauth/:provider/authorize` + `/callback`, PKCE + state), and a file-backed connection store scoped to a single (agent, provider) pair under `$AIHUB_HOME/oauth/`.
- `defineToolExtension` now supports declaring an `oauth: { provider, scopes }` requirement; at tool-build time `createTools` receives `config.oauth` with a fresh access token when connected, or a structured not-connected signal (never a raw secret, never a thrown 401).
- Web `Connections` page (`/connections`): per-agent Connect Google Drive button and a Connected state showing the connected Google account.
- Enabling an `auto-form` tier extension on the Edit-Agent page now opens a **generic, schema-driven config form** at `/agents/:agentId/extensions/:extensionId/config`. The renderer turns any extension's config JSON-schema into form fields (text/number/boolean), renders each `requiredSecrets` field as a masked/secret input, and on submit persists through the existing write path — secrets are written as `$env:` refs in `agent.yaml` with the value stored in the agent's `.env`, non-secret fields persist as plain values in `agent.yaml`, and the extension is enabled — so the configured extension takes effect on the agent's next run. The `exa` web-search extension (single `apiKey` secret) is the first auto-form extension proven end-to-end: an admin can set its API key from the form. The page is admin/superadmin-gated like the rest of the Edit-Agent hub.
- The Edit-Agent extension hub now routes each extension to one of three config surfaces when an admin enables it — the config-surface contract. **Bespoke-route** extensions self-register an optional agent-keyed config route (`configRoute: { path: "/agents/:agentId/extensions/<id>" }`, mirroring the existing `:projectId` param as `:agentId`) on the `Extension` shape or via `defineToolExtension`, and the web route registry's `WebRouteExtension` self-registration shape gained a matching optional `configRoute` so the extension mounts the client route; enabling one redirects to that page so the extension owns its custom config UI (the escape hatch for file-based config like `mcp`). **Auto-form** extensions (a meaningful config JSON-schema, no bespoke route) surface a schema-driven form path `/agents/:agentId/extensions/:extensionId/config` on enable (the generic renderer itself lands in a follow-up). **Toggle-only** extensions (no meaningful schema) flip inline with no redirect. The tier is decided from catalog metadata: a declared `configRoute` wins over a schema, which wins over toggle-only; backend API route prefixes no longer imply a config surface. Disabling any extension is always an inline flip regardless of tier. A new extension self-registers a config surface with a single optional field.
- Extensions can now be enabled and disabled per agent from the Edit-Agent page — the write path that makes the toggle real. A new admin-only `PATCH /api/agents/:agentId/extensions/:extensionId` endpoint updates an agent's `config.extensions`: it reads the agent's `agent.yaml`, merges the change (enable/disable, config fields, and/or secrets), re-validates the result against the agent schema, writes it back atomically, and invalidates the config cache so the change takes effect on the agent's next run (agent config was read-only at runtime before this — no write path existed). Secret values are never written as plaintext into `agent.yaml`: they are written as `$env:NAME` sentinels there, with the concrete value stored in the agent's `.env` file, matching the runtime `resolveEnvRefs` resolver. On the Edit-Agent page, the extension list's on/off indicator is now a clickable toggle that flips and persists an extension's enabled state (with an inline error if the write fails). The endpoint is server-side admin-guarded (staff-only in multi-user mode), not just hidden in the UI.
- Added an admin-only extension catalog endpoint for the Edit-Agent page. `GET /api/agents/:agentId/extensions` returns, for one agent, every available extension — the built-in static registry plus a runtime scan of `$AIHUB_HOME/extensions` — with that agent's current enabled/disabled state, the extension's config JSON-schema (when it exposes one, via `zod-to-json-schema`), its `requiredSecrets` (fields a UI must mask), and a config-surface **tier** (`auto-form` for schema-driven config, `bespoke-route` for extensions that self-register their own admin route, `toggle-only` otherwise). Discovery is accurate: built-in packages that cannot load are omitted (no ghosts) and every loadable one appears exactly once. The endpoint is admin-guarded (staff-only in multi-user mode). The Edit-Agent page now lists these extensions read-only with their on/off state. Tool extensions defined via `defineToolExtension` now surface their real config schema and required secrets through new optional `configJsonSchema`/`requiredSecrets` fields on the extension metadata.
- Added an admin-only Edit-Agent entry point. Hovering (or focusing) a pool catalog card now shows a subtle highlight and a small edit icon overlaid top-right; clicking it opens a new `/agents/:agentId/edit` page that identifies the target agent (name, role, avatar). Both the icon and the page are gated to admins/superadmins — non-admins never see the icon and are redirected away from the route. The page reads the pool catalog (`/api/pool`), which requires authentication but, like the rest of the catalog, exposes the same name/role/avatar to every authenticated user by design (only per-card actions are gated); the admin gate here is a UI-affordance gate, not a data gate.
- The pool catalog now resolves each agent card to the single action the current user can take. A card shows **Chat** when a fork exists, the user may chat it (a member of the fork's team, or staff), and the fork's agent is actually discoverable/runnable by the gateway config loader, **Assign to team** for admins/superadmins when no fork exists yet, and is otherwise visible-but-not-chattable (the fork is teamless, the user shares no team with it and is not staff, or the fork's agent folder is no longer discoverable on disk, e.g. renamed/removed — this closes a gap where an orphaned fork row kept showing a dead Chat button). Everyone still browses the full pool — only the action is gated. The action is resolved server-side per user via a new `GET /api/pool-actions` endpoint, and staff (admin/superadmin) always get a usable Chat action for existing forks. The Chat action routes to the fork agent, not the raw pool definition.
- Chat access now resolves from team membership instead of the direct agent allowlist. A user may chat a fork agent only if they share at least one team with it; admins and superadmins may chat any agent; a user with no team can chat no one, and a fork with no team is chattable by no one (except staff). The agent list and chat surfaces now reflect this team-gated visibility. Existing installs are migrated automatically at startup: each legacy agent assignment is converted once into a team (with its assigned users as members) linked to that agent, so prior access is preserved without further action.
- Added pool agent → team assignment via a copy-on-assign fork. Admins can assign a read-only pool agent to a team from the pool catalog; the first assignment copies the pool workspace into `$AIHUB_HOME/agents/<forkId>` (alongside functional agents, so the standard `agents` glob discovers it and it's runnable through the unchanged runtime) and records a `sourcePoolId → forkAgentId → teamId` link. A pool definition forks at most once and its single fork belongs to at most one team: re-assigning moves the fork between teams (with a "will move from previous team" warning) and unassigning clears the team link while the fork folder persists (teamless/inert). The team detail view lists a team's assigned agents, and deleting a team now reports the real set of agents that would be left teamless.
- Added user↔team membership. Admins can add and remove users from a team; a user may belong to many teams at once. The Teams page now has a per-team members view with admin-only add/remove controls, and any authenticated user can see which users belong to each team. Deleting a team now reports the real set of users who would be left teamless (those with no other team). Chat access does not yet resolve from membership — that lands in a later slice.
- Added Teams as a first-class entity. Admins can create, edit, and delete teams (name, description, optional color and icon) from a new Teams page; team names are unique and unset color/icon fall back to grey and a generic team icon. Any authenticated user can view all teams. Deleting a team shows a confirmation that reports how many users and agents would be left teamless (always zero until membership and agent↔team assignment land in later slices).
- Introduced a `superadmin` role above `admin`. The first user of a fresh instance now bootstraps as `superadmin`. Superadmins can promote/demote admins and other superadmins from the User access page; admins and regular users cannot change roles. Both `admin` and `superadmin` count as staff for approval and agent-assignment bypass.
- Orchestrator tracker seam with **Plane** support: `aihub orchestrator init-project --tracker plane` scaffolds a Plane-backed project, tracker secrets are scrubbed from worker environments, and Plane tracker setup is documented.

### Upgrade notes

- **Access control (breaking):** chat access now resolves from team membership, not the legacy agent allowlist. Legacy assignments auto-migrate to teams on first startup, preserving prior access; after upgrade, an agent with no team is chattable only by staff (admin/superadmin).
- The first user of a fresh instance now bootstraps as **superadmin**.
- **OAuth:** set `oauth.encryptionKey` (e.g. `$env:AIHUB_OAUTH_ENCRYPTION_KEY`) before connecting any account — the token store fails closed without it. Operators must register their own Google OAuth client with the Drive read-only scope and per-deployment callback URL; see `docs/oauth-google-drive-setup.md`.
- Extension secrets persist as `$env:` refs in the agent's `.env`, never as plaintext in `agent.yaml`. Secret env-var names are now unscoped — verify custom extension secret refs.
- Scheduler jobs now time out after 30 minutes by default; set a per-job override for jobs that legitimately run longer.

### Known limitations

- OAuth ships with Google Drive (read-only) as the only provider.
- The schema-driven auto-form supports text, number, and boolean fields only; richer config uses a bespoke route.

## v0.19.0 — Chat/session reliability + orchestrator run logs

Hardened interactive chat and Discord runs, added JSONL run-event logging to the orchestrator, and made the scheduler resilient to hung jobs.

### Highlights

- Store orchestrator run events as JSONL under each project path (ALG-203).
- Fixed Discord agent runs silently failing on complex/queued requests: per-invocation `onEvent` reply isolation, decoupled `runAgent` from the Carbon listener, and `replyHandled` on the queued path (ALG-205).
- Synthesize a run-level done via quiescence for the Codex runner (ALG-204).
- Sessions poll now stops and redirects to login on 401 instead of looping (ALG-255).
- Scheduler no longer wedges on hung jobs; added `jobTimeoutMs` to the config schema (ALG-189).
- Fixed stale chat "thinking" state after hung/aborted runs; show the issue identifier on active orchestrator runs.
- Made `curl` available to sandboxed agents; avoid stale Linear updates; chat links always open in a new tab.

### Upgrade notes

- New scheduler `jobTimeoutMs` config option; leaving it unset preserves prior behavior.

## v0.18.0 — Orchestrator worker-runner seam + multi-runtime workers

Introduced a pluggable orchestrator worker-runner seam with Codex, Pi, and Claude runtimes, cut the subagents runtime dependency, and enforced real per-turn timeouts.

### Highlights

- Defined an orchestrator worker-runner seam and added Codex (app-server), Pi RPC, and Claude RPC worker runners; the default runner is now `pi`.
- Cut the orchestrator's runtime dependency on the subagents package.
- Enforced `turn_timeout_ms` as a real per-turn deadline across all protocol runners.
- Added run-history pagination; lowered default `max_active_runs` to 3; capped consecutive completed runs on still-active issues; reset the run streak when parking.
- Added per-agent gateway env aliases and honored agent-local env refs.
- Added a justfile with release/deploy recipes; hardened the media metadata store for `send_file`.

### Upgrade notes

- The default orchestrator worker runner is now `pi`; set the runner explicitly if you relied on another default.
- `max_active_runs` default lowered to 3.

### Known limitations

- Worker runtimes (Codex/Pi/Claude) must be installed and on PATH for their respective runners.

## v0.17.0 — Proactive messaging + scheduler ops

Outbound agent messaging on Discord, agent-scoped notification tokens, on-demand scheduler runs, and orchestrator dashboard polish.

### Highlights

- Added Discord proactive agent tools so agents can initiate messages, not just reply.
- Added a scheduler `run` command to trigger a configured job on demand.
- Added a monitored-projects popover to the orchestrator dashboard.
- Resolved notification bot tokens per agent scope.
- Preserved the `session` param when toggling Simple/Full chat view.

### Upgrade notes

- Discord proactive tools require the bot to have send permissions in target channels.
- Notification tokens now resolve per agent; multi-agent setups should confirm each agent's bot token configuration.

### Known limitations

- Manual scheduler runs reuse the job's configured payload/session semantics.

## v0.16.0 — Orchestrator: Linear runtime + Symphony realignment

Largest cluster: the orchestrator extension gains a first-class Linear runtime, realigns to the Symphony multi-project supervisor model, and ships a redesigned dashboard.

### Highlights

- Added a Linear runtime: polling filtered by Linear project `slugId`, rate-header parsing, and workflow-owned tracker/endpoint/auth/states config.
- Realigned config to `extensions.orchestrator.projects[]` with global + per-project supervisor concurrency and validation settings.
- Each configured project must contain an uppercase `WORKFLOW.md`.
- Added `aihub orchestrator init-project` to scaffold a project end-to-end, with an expanded generated workflow template.
- Stop workers when an issue moves to "Needs Human".
- Redesigned the `/orchestrator` dashboard: live health data, logs rendered as agent turns, filtered/bounded recent runs, pinned/opaque log drawer.
- Hardened live dispatch, parked failed workers, and unblocked Node 26 sandbox validation.

### Upgrade notes

- Orchestrator config moved from dispatch-scope to `projects[]`; existing configs must migrate.
- Each project directory must contain uppercase `WORKFLOW.md`; workflow config now owns Linear `tracker.project_slug`, endpoint/auth, states, workspace root, hooks, and prompt.
- Gateway-owned worker lifetime: startup marks open runs `interrupted_gateway_restart` instead of reattaching live sessions; restart-recovery integrations should adjust.
- Repo-label routing and git/worktree behavior were removed from orchestrator runtime (directory-only workspace layout per issue).

### Known limitations

- SQLite state is observability/history only, not authority.

## v0.15.0 — Slack agent messaging

Agents can send Slack messages as a first-class tool, backed by per-agent bot configuration.

### Highlights

- Added Slack agent tools for sending messages.
- Documented Slack bots, agent tools, and required scopes.
- Resolved secrets correctly on gateway hot reload.

### Upgrade notes

- Slack send tools require bot tokens with the documented scopes.

### Known limitations

- Outbound only; richer Slack interactivity not yet covered.

## v0.14.0 — Lead-agent session resume + chat history hardening

Past agent sessions are now listable and resumable from canonical history, with session-id validation hardening.

### Highlights

- Added `GET /api/agents/sessions` listing visible past sessions from canonical history JSONL (single- and multi-user paths).
- Added session delete/rename via `DELETE`/`PATCH /api/agents/:agentId/sessions/:sessionId`.
- WebSocket `subscribe` accepts an explicit `sessionId` for active-turn replay and stream matching.
- Added a searchable, recency-grouped Sessions sidebar with rename/delete; polls every 3s and on focus.
- Compact resumed sessions and handle legacy session edits while keeping a canonical history path.

### Upgrade notes

- **Security:** session ids are validated and `..`/dot-dot ids are rejected; clients passing arbitrary session ids must conform.
- History fetch with explicit `?sessionId=` skips `sessions.json` pointer resolution.
- New chats come from chat flows (`/new`, idle rotation); the sidebar `+ New` affordance was removed.

### Known limitations

- Sidebar session list refreshes on a 3s poll/focus rather than live push.

## v0.13.0 — Scheduler model overrides + cron agent tools

Per-job model selection for scheduled runs, agent-facing cron tools, plus auth and chat-stream fixes.

### Highlights

- Added optional scheduler job `model: { provider, model }` overrides, threaded through run contract, Pi adapter, container input, and recorded in cron output.
- Added `--provider`/`--model` to scheduler CLI add/update.
- Added agent cron tools for managing schedules from within agent runs.
- Respect manual scroll during streaming instead of force-scrolling.
- Refreshed multi-user pending-approval state and moved the user-sessions storage path.

### Upgrade notes

- Scheduler job `model` requires both `provider` and `model` when set; otherwise the agent default applies.
- User-session storage path moved; multi-user deployments should verify session persistence after upgrade.

### Known limitations

- Cron job-file edits may still require a gateway restart to take effect.

## v0.12.0 — Context compaction + boot resilience

Context-window compaction, clearer context-usage visibility, and more resilient gateway boot/model-source handling.

### Highlights

- Added context compaction support for long-running chats.
- Surfaced context usage (including cache tokens) in the web UI.
- Refreshed and added fallback model context sources; preserved model data across updates.
- Improved gateway boot resilience and dev-extension loading.
- `/new` and `/reset` bypass the auto-compact pre-send guard even above 80% estimated usage.

### Upgrade notes

- Model context sources changed; custom model definitions should be re-verified after upgrade.

### Known limitations

- Compaction thresholds/heuristics are fixed, not yet user-configurable.

## v0.11.0 — Current reliability + admin/media polish

Current snapshot adds agent-run reliability work, admin impersonation, document upload support, and chat/streaming polish.

### Highlights

- Improved reliability for concurrent, queued, and long-running agent runs.
- Added admin read-only impersonation for multi-user mode.
- Added document upload support for media handling.
- Hid private agent metadata from responses/UI paths.
- Improved sidebar header visibility and streaming/chat flicker behavior.
- Added simple thinking traces in chat.

### Upgrade notes

- Private metadata is less visible; integrations reading private agent meta from API responses may need adjustment.
- Admin impersonation is read-only for writes by design.

### Known limitations

- Latest moving target; future in-app changelog should treat this as current snapshot until next release.

## v0.10.0 — Decentralized agent + scheduler config

Configuration ownership moved out of monolithic `aihub.json`: agents live in per-agent `agent.yaml`, schedules live under agent workspaces in `cron/jobs.json`.

### Highlights

- Added config v3 with agent discovery via root `aihub.json` `agents` globs/paths.
- Added root-only per-agent `agent.yaml` definitions with folder/name validation.
- Added `aihub agents migrate` to split legacy centralized config into agent workspaces.
- Moved scheduler jobs to per-agent `cron/jobs.json` with cron/tz/startAt shape.
- Standardized scheduler output under `<workspace>/cron/output/<jobId>/...`.
- Updated heartbeat to reuse scheduler-style output/routing helpers.
- Simplified agent workspace loading and deferred subagent config loading.
- Decoupled extension routes further from core runtime.

### Upgrade notes

- Legacy centralized `aihub.json` agent definitions must migrate to config v3.
- Agent IDs must match workspace folder/root `agent.yaml` expectations.
- Legacy `interval`/`daily` scheduler shapes migrate to cron-style jobs.
- Scheduler API/storage ownership moved per agent; direct global schedule-file assumptions should be updated.

### Known limitations

- `cron/jobs.json` edits may require gateway restart; no full live watcher yet.
- Malformed per-agent scheduler files are isolated with warnings and ignored for that agent.

## v0.9.0 — Scheduler/auth polish after refactor

Post-refactor release focused on UX polish, opt-in runtime behavior, bearer-token auth, and safer scheduler runs.

### Highlights

- Added lead-agent reasoning config parity and project repo edit affordance.
- Polished project lifecycle UI, project editors, inline project titles, and Agent FAB gating.
- Made scheduler and heartbeat opt-in extensions.
- Added bearer-token API auth for multi-user mode.
- Added scheduler CLI.
- Isolated scheduled job runs into unique scheduler sessions unless `payload.sessionId` is explicitly provided.

### Upgrade notes

- Scheduler/heartbeat must be enabled explicitly via extension config.
- Scheduler jobs no longer share one transcript by default; set `payload.sessionId` to preserve continuity.

### Known limitations

- Scheduler storage still mostly centralized at this point; deeper per-agent config lands in v0.10.0.

## v0.8.0 — Architecture refactor stabilization

Large internal architecture refactor split runtime seams while preserving product behavior, then stabilized board navigation and slice editing.

### Highlights

- Refactored gateway, web, container, projects, subagents, orchestrator, and realtime internals into clearer seams.
- Upgraded Pi SDK and made HITL channel optional.
- Fixed slice thread editing and board canvas/back navigation after refresh.

### Upgrade notes

- Private imports into gateway/web internals may break due to module moves.
- Custom integrations should verify Pi SDK/tool compatibility.

### Known limitations

- Mostly internal; regressions most likely in custom/private integration paths.

## v0.7.0 — Slices + orchestrator reliability

Project work moved to slice-first execution with Worker/Reviewer/Merger orchestration, blockers, HITL notifications, and board lifecycle UX.

### Highlights

- Added slice storage, `aihub slices` CLI, migration helpers, scope map generation, and lifecycle status model.
- Re-keyed orchestrator dispatch from project IDs to slice IDs.
- Added Worker/Reviewer/Merger flow, integration branches, stale-run interrupts, spawn backoff, stall detection, conflict parking, and done-slice pings.
- Added slice blockers, repo overrides/invariants, pitch/specs doc surfaces, and durable reviewer feedback.
- Added board lifecycle views, embedded project/slice navigation, inline doc editing, thread markdown, live slice kanban refresh, activity feed, and run timeline.
- Added `aihub notify` for HITL notifications.

### Upgrade notes

- Orchestrator state and concurrency became slice-keyed, not project-keyed.
- Project-level docs shifted toward `PITCH.md`; slice specs shifted toward `SPECS.md`.
- Automation must account for slice statuses and blocker resolution.

### Known limitations

- Missing/stale blockers can intentionally block dispatch.
- Human intervention still required for some merge/conflict paths.

## v0.6.0 — Board, scratchpad, runtime subagents

Board became the central home: lead chat, scratchpad, runtime subagents, projects/worktrees overview, and extension tools.

### Highlights

- Added Board extension home route, persistent board chat, stop/queue controls, and full-history renderer.
- Added scratchpad API, internal tools, prompt contribution, editor UI, and line tools.
- Added project-agnostic subagents runtime and CLI/API surface.
- Added extension prompt/tool model, sanitized tool names, and large tool-result spooling.
- Added `/board/projects` scanning, project panels, worktree discovery, Space cache, and worktree/run state enrichment.
- Added webhooks extension and Slack/thread improvements.

### Upgrade notes

- Board/subagents flows depend on extensions being configured.
- Some legacy internal subagent tool wiring was removed in favor of extension tools.

### Known limitations

- Board project scan/perf behavior was still actively tuned.

## v0.5.0 — Extension extraction

Core gateway features were extracted into first-party extensions, making optional surfaces explicit and reducing core coupling.

### Highlights

- Moved optional capabilities out of core and into first-party extensions.
- Extracted heartbeat, scheduler, Langfuse, multi-user, Discord, Slack, and projects into extension packages.
- Added shared extension contracts and extension loading.

### Upgrade notes

- Built-ins became extension-shaped; deployments need explicit extension config where applicable.
- Custom integrations importing private component paths likely need updates.

### Known limitations

- Extension ecosystem still young; follow-up build/runtime fixes landed after this cut.

## v0.4.0 — Components, auth, containers, media

Runtime platform matured: modular components, connectors, multi-user auth, Langfuse, sandbox containers, evals, and file exchange.

### Highlights

- Added modular component foundation and extracted simple gateway components.
- Added connector framework, OneCLI integration, `$AIHUB_HOME`, env resolution, and skill/tool filtering.
- Added multi-user auth startup flow and protected web/API paths.
- Added Langfuse tracing over history/stream events.
- Added Docker-backed agent runner, container adapter, internal tool dispatch, OneCLI proxy wiring, and sandbox mounts.
- Added media/file upload/download foundation and agent file output support.
- Added eval runner and Harbor eval scaffolding.

### Upgrade notes

- Config/runtime paths changed around `$AIHUB_HOME`, connectors, and component enablement.
- `--template` usage moved toward `--subagent`.
- Containerized agents changed attachment/tool/file-output expectations.

### Known limitations

- Component extraction not yet full extension packaging.

## v0.3.0 — Project UI, Space, and worktree workflow

Yoplai grew into a project operating surface: UI v2/v3, project agent panels, Space/worktree workflow, and richer realtime state.

### Highlights

- Added kanban homepage, agents sidebar, context panel, project detail tabs, mobile polish, and command/search flows.
- Added project agent panel/chat, spawn templates, role prompts, and run-mode controls.
- Added Space-first workspace core, branch diffs, integration controls, and worktree-aware prompts.
- Added realtime project file refresh, activity/comment separation, status indicators, and context usage warnings.
- Added areas, SPECS task parsing, checklist support, and repo validation.

### Upgrade notes

- Project documents moved beyond README-only assumptions toward SPECS/tasks/structured metadata.
- CLI/template flows changed; automation should align with newer project spawn/start semantics.

### Known limitations

- Slice/orchestrator model not yet present.

## v0.2.0 — Projects + subagent loop

Projects and subagents became usable together: create work, spawn agents, monitor logs, resume/kill runs.

### Highlights

- Added Projects API, CLI, kanban UI, project detail surfaces, and project creation flows.
- Added subagent list/logs/spawn/interrupt/resume/kill APIs and CLI commands.
- Added project-aware prompts, repo-path handling, worktree mode, and live monitoring panel.
- Added heartbeat runner/CLI and richer web run controls.

### Upgrade notes

- Project/subagent command behavior changed from ad hoc runs toward project IDs and resolved repo/worktree paths.
- Scripts should prefer explicit project IDs and run metadata.

### Known limitations

- Orchestration still manual; recovery from conflicts/stalls remained best-effort.

## v0.1.0 — Initial gateway foundation

First usable Yoplai shape: gateway, web chat, sessions, WebSocket streaming, and early multi-SDK preparation.

### Highlights

- Added gateway/web baseline with WebSocket streaming and session persistence.
- Added full-history chat view, thinking indicators, markdown rendering, and live subscription plumbing.
- Added AMSG/Discord basics and workspace bootstrap/session key support.
- Prepared multi-SDK architecture and config surfaces.

### Upgrade notes

- Early internal config/runtime paths changed quickly; no stable migration contract yet.

### Known limitations

- Pre-projects, pre-board, pre-extensions.
