# Extensions

Yoplai optional features are extensions. Root `extensions.<id>` loads/configures extension; agent `extensions.<id>` opts into tool-style features unless `enabled: false`.

```json
{
  "extensions": {
    "scheduler": { "enabled": true },
    "projects": { "enabled": true, "root": "~/projects" }
  }
}
```

```yaml
# agent.yaml
extensions:
  scheduler:
    enabled: true
```

Some messaging transports retain supported per-agent compatibility config. Webhooks load on every gateway, with no config switch, so an agent's **Webhooks** page opens before its first webhook exists.

## Built-in catalog

| ID             | Purpose                                    | Detailed reference                                                                          |
| -------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `board`        | Board shell, projections, scratchpad       | [package README](../packages/extensions/board/README.md)                                    |
| `discord`      | Discord guild/DM/forum transport           | [Discord guide](discord.md) / [package README](../packages/extensions/discord/README.md)    |
| `heartbeat`    | Periodic check-ins, scheduler-gated        | [Scheduling](scheduling.md)                                                                 |
| `human-chat`   | Short replies with one hidden rewrite     | [Short chat replies](#short-chat-replies-human-chat)                                         |
| `irc`          | IRC transport                              | [package README](../packages/extensions/irc/README.md)                                      |
| `langfuse`     | Agent tracing and observations             | package source/config schema                                                                |
| `mattermost`   | Mattermost channel/thread/DM transport     | [Messaging channels](channels.md#mattermost) / [package README](../packages/extensions/mattermost/README.md) |
| `multiUser`    | Better Auth, teams, agent forks, isolation | [package README](../packages/extensions/multi-user/README.md)                               |
| `orchestrator` | Tracker-backed autonomous workers          | [package README](../packages/extensions/orchestrator/README.md)                             |
| `projects`     | Projects, slices, subagents, Space         | [Projects guide](projects.md) / [package README](../packages/extensions/projects/README.md) |
| `threadit`     | Threadit board agent (poller and `threadit.*` tools) | [package README](../packages/extensions/threadit/README.md)                                 |
| `scheduler`    | Cron, scripts, delivery                    | [Scheduling](scheduling.md) / [package README](../packages/extensions/scheduler/README.md)  |
| `slack`        | Slack Socket Mode transport                | [package README](../packages/extensions/slack/README.md)                                    |
| `subagents`    | Project-agnostic CLI runs                  | [package README](../packages/extensions/subagents/README.md)                                |
| `telegram`     | Telegram transport                         | [package README](../packages/extensions/telegram/README.md)                                 |
| `webhooks`     | HTTP webhook triggers                      | [Webhooks](webhooks.md)                                                                     |

## Short chat replies (`human-chat`)

The optional `@yoplai/extension-human-chat` package provides this feature, using the `human-chat` library from `github:agentropie/human-chat`. Opt-in for each agent outside rooms, off by default:

```yaml
# agent.yaml
extensions:
  human-chat: {}        # or a bare `human-chat:` key. `enabled: false` turns it off
  # human-chat:
  #   log: /path/to/long-mode.jsonl  # default: <workspace>/data/human-chat/long-mode.jsonl
  #   max_sentences: 5       # limits: all optional. The human-chat library sets these defaults
  #   sentence_leeway: 0     # extra sentences allowed before the lint fails
  #   max_sentence_words: 25
  #   word_leeway: 5         # extra words allowed in a sentence before the lint fails
```

When on, replies to a human follow the human-chat rules: one topic, 1-5 sentences, at most one question. Human sources are web, Telegram, Discord, Slack, Mattermost, and IRC. The agent gets the rules in its system prompt, a nudge on each human turn, and a `reply_mode` tool to declare long mode. The extension reviews the held reply when the turn ends; on failure, the gateway asks for one hidden rewrite and delivers that rewrite even if it fails review again. Live streaming stops for these turns. In normal chat, a follow-up waits for its own turn. Scheduler, heartbeat, webhook, agent-sender, background, and compaction runs keep their normal behavior. A message that is exactly `/topics` after trimming lists the open topic plans in `<workspace>/topics/` without calling the model. Internals: [llms.md](llms.md).

In a room, human-chat is on for every agent, with or without this block. The agent gets the room reply rules (at most 5 short sentences of at most 25 words by default, or its own limits) in its prompt and on each incoming message, an over-long draft is sent back for one rewrite before it posts, and `reply_mode` is not offered. There is no per-room opt-out; `enabled: false` on the agent still excludes it. Non-Pi agents get the nudge and the rewrite, but not the prompt rules.

The gateway always loads the extension, but it stays inert outside rooms until an agent opts in. If the package or one of its dependencies is missing, startup and config reload continue with human-chat unavailable; each enabled agent gets an error identifying the agent, extension, package, and underlying import failure. Other extension failures retain their existing behavior.

## External extensions

External extensions load from `extensionsPath`, or `$YOPLAI_HOME/extensions` by default. Discovery accepts directories and symlinked directories.

Extensions can contribute routes, services, lifecycle hooks, capabilities, CLI commands, web routes, prompt text, tools, delivery sinks, and OAuth requirements. Tool bundles use `packages/shared/src/tool-extension.ts` and object-shaped Zod parameter schemas.

### Catalog installs and manual installs

Open **Admin → Extensions** to use the catalog. In multi-user mode, only a
superadmin on the selected gateway can use it. Install, update, and removal do
not require a restart.

A valid `.install.json` in an extension folder marks a catalog install. The
catalog never changes a folder without a valid record. It also never changes a
symlink, even if its target has a valid record.

Removal keeps the agent settings. A loaded extension that needs the target
blocks removal. Agent use alone does not block removal.

If the gateway crashes after moving the old version out but before moving the
new version in, the extension folder may be missing. There is no automatic
restore. With the gateway stopped, check the backup's `.install.json` under
`<extensionsPath>/.trash/<id>-<uuid>` for the expected ID and version. If
`<extensionsPath>/<id>` is absent, move the matching backup folder back to
that path and restart the gateway. Do not overwrite an existing folder.

Runtime extensions become available to all eligible agents after installation.
Enable other extensions on each agent that needs them. In multi-user mode,
you need permission to manage the agent to enable an extension for the team.

See [Configuration](configuration.md#extension-catalog) and the
[catalog API](api.md#extension-catalog).

### Agent runtimes

An extension can return `AgentRuntime[]` from `getRuntimes()`. The gateway calls the hook while loading the extension, before it calls `start()`. An agent selects a runtime by ID in `agent.yaml`, for example `sdk: field-notes`. Runtime IDs use lowercase letters, digits and hyphens. The gateway rejects conflicting IDs at extension load and names both owners. Core reserves `pi`, `claude` and `openclaw`.

An installed external extension that returns at least one runtime loads with
an empty config by default. If that config fails validation, the gateway logs a
warning and skips the extension. Set `extensions.<id>.enabled: false` in
`yoplai.json` to disable it on the gateway, or in `agent.yaml` to opt out one agent.

Import `AgentRuntime`, `RuntimeRunParams`, `RuntimeHost`, `SdkRunResult` and `SdkCapabilities` from `@yoplai/shared`. A runtime supplies an ID, display name, capabilities, `resolveDisplayModel(agent)` and `run(params)`. Use `features` to opt in to `modelRouting`, `fallbackModel`, `codemode`, `toolDeferral` or `autoTitle`. Omitted flags default to false. Model routing can select `params.model` per turn, and auto-title runs a separate host completion. Web compaction, managed skill selection per turn and sandbox execution are Pi-only.

Set `singleUserOnly: true` to restrict the runtime to a single-user gateway. A multi-user gateway refuses it unless a superadmin allows CLI runtimes for a level of accounts (`cliRuntimes.multiUser`, see [configuration](configuration.md#cli-runtimes-on-a-multi-user-gateway)); accounts below that level cannot see or use agents on it. An optional `validateAgentConfig(agent)` returns `{ valid, errors }`. Optional `status()` returns `RuntimeStatus` with `installed` and optional `binaryPath`, `version`, `signedIn` and `loginCommand`. `binaryPath` is the resolved executable, whether detected or overridden. Optional `listModels()` returns `RuntimeModel[]` with an `id` and optional `label` per model. The latter two hooks can reject. Optional `quota(signal?)` returns `{ groups: [{ id, label, windows }] }` (`QuotaWindow[]` from `@yoplai/shared`) or `undefined` when there is nothing to show. With `modelQuota.enabled`, the gateway polls the `antigravity` runtime's `quota()` every 5 minutes (100 s timeout, exponential backoff on `undefined`, a throw or a timeout) and shows one nav-rail ring per group; a missing runtime or hook means no ring. Gateway code can discover installed runtimes and their feature and hook flags through `listAgentRuntimes()`.

A runtime extension that detects its binary reads the optional gateway override
at `extensions.<id>.path` in `yoplai.json`. An absent key means auto-detect.
Admins can set **Binary path** on the installed catalog row. **Clear** removes
the key and restores detection.

`status()` feeds Account settings → Local CLIs. Yoplai displays `loginCommand` for users to run themselves.

#### Turn contract

Each `run` owns one whole agentic turn and handles its model calls and tool results internally. Normal chat and Durable use the same contract. In Durable, the model layer calls `run` once per generation and streams the reply and thinking to the feed, and records each native tool call as a tool row (name, arguments, status) outside the thinking text. Runtime agents can answer in Main, private threads, background conversations, rooms, shared channel conversations and DMs. The runtime manages its own tools, credentials and native context. Durable skips model retries and automatic compaction for runtime agents.

- Pass `message` through verbatim. It may include sender headers such as `[from Alex via web]` and attachment text. Durable can combine pending inputs in order, separated by a blank line, with each input's own header. Treat that whole string as one input. Append `nudge`, when provided, to model input after `message` and omit it from history.
- Files reach the runtime by path. Add attachment lines only for `params.attachments`, after calling `host.normalizeAttachments(list)`. The host checks real paths against the inbound media directory. Durable inlines file paths and document text in `message`, for example `Image: sample.png\nPath: /path/to/sample.png`.
- Use `host.sessionMeta.read(key)` and `write(key, value)` for session state such as a native session ID. Scope is the run's agent, opaque `sessionId` and opaque `sessionOwnerId`, where null is shared storage. A new session starts with no runtime metadata. Durable stores it per conversation and runtime, including across gateway restarts. A thread fork starts a fresh native session and receives its thread seed and new inputs.
- Treat the text from `await host.systemPrompt()` as opaque. In chat it joins the Yoplai preamble, system files, rendered context, first-run bootstrap, extension contributions, self-improvement guidance when enabled, the conversation files directory and allowed workspace and global skills. The Durable prompt uses the shared builder and explains the sender header. Use the separate `renderedContext` with `params.context` for the `system_context` history event.
- Call `await host.mcp?.()` for a turn-scoped Streamable HTTP endpoint. Pass its `url` and `Authorization: Bearer <token>` header to the CLI. Keep the token out of prompts and logs. The endpoint binds to loopback and closes access on completion or abort. Calls use the turn's Yoplai identity. In Durable chats, the gateway emits Yoplai tool events for calls without a native tool-call ID. Emit Yoplai tool events from the extension only for calls whose MCP request carries your CLI's native ID. Strip your CLI's MCP server prefix and pass the advertised tool name, native tool-call ID, and `"call"` or `"result"` to `resolveTool`. Use the returned name and view on stream and history events, and suppress hidden tools. If an oversized list advertises search and dispatch tools, the gateway emits dispatch events under the real target name even when the request uses a native ID. The wrapper is hidden from the runtime’s event projection. Older gateways may omit `host.mcp`.
- Emit the reply once through `onEvent` as `text` stream chunks and through `onHistoryEvent` as `assistant_text`. Emit a `meta` history event with usage and stop reason. Return the same final text in `SdkRunResult.text` for HTTP and channel replies and silent-turn detection. Durable can use the returned answer and may ignore history events.
- Stop on `abortSignal`, including when the host never calls `abort(handle)`. The optional `abort` hook also runs in Durable when the runtime publishes a session handle. Normal chat also supports `queueMessage` and the `queueWhileStreaming` and `fullHistory` capability flags.
- In Durable, `run(params)` receives optional `params.images` with `RuntimeImage` blocks from newly consumed user inputs in send order. Each block contains a MIME type and base64 data without a data URL prefix. The field is `undefined` when there are no images. `message` still includes `Image: <filename>\nPath: <path>`, so runtimes without inline image support can ignore `params.images` and use the file path.
- To enable mid-turn steering in Durable, declare `capabilities.steering: true`, publish the active handle through `onSessionHandle`, and implement `steer(handle, message, images?)`. Pass the text and any images to the running turn verbatim. Document text is included in `message`. When present, `images` holds `RuntimeSteerImage` blocks with a MIME type and base64 data without a data URL prefix. Return `"accepted"` once the CLI takes the input, by the time `run` settles. Return `"rejected"` or throw when it cannot. If `images?.length` is nonzero and the runtime cannot forward them, return `"rejected"` so the input stays queued for the next turn. Durable tries only the oldest queued input in steer mode, for a human send from the same requester. Accepted inputs are placed in the active turn and share its settlement. Other inputs remain queued for later.
- Throw `UserFacingError` for messages safe to display in chat. Both hosts honor the `userFacing` brand across bundled copies of `@yoplai/shared`. Check the Durable Main or private-thread feed for runtime availability and other user-facing errors. Future additions to `RuntimeRunParams` and `host` will be optional.

Catalog installs, updates and removals publish a new runtime set without restarting the gateway. A running turn keeps its original runtime, including native queue and Stop. Keep resources needed by in-flight turns alive through the extension's `stop()`; those turns finish on their own. The next turn uses the new version or shows the unavailable-runtime notice. See [agent runtime configuration](configuration.md#agent-runtimes).

### Browser pages and tool frames

`registerPageRoutes(app)` optionally registers Hono routes relative to `/x/<extensionId>`. The host checks that the extension is enabled on every request. In multi-user mode it supplies `c.get("multiUserAuthContext")`; unauthenticated page GETs redirect to `/login?returnTo=...`, while other methods return 401. Cookie-authenticated writes remain read-only during impersonation. Single-user gateways pass through without an account.

Declare cookie-free POST patterns in `tokenAuthenticatedRoutes: [{ method: "POST", path: "/:id/submit" }]`. These routes still require the extension to be enabled, but the extension must authenticate an expiring signed token, re-check its viewer and form access on every call, and provide CORS headers. Sandboxed pages can post `text/plain` JSON without cookies or a preflight, following Canvas. Never issue a write token while `multiUserAuthContext.impersonator` is active. `ctx.canUserAccessAgent(userId, agentId)` re-checks current account eligibility and agent authorization without importing host auth internals; it returns true in single-user mode.

The context bound to an extension exposes `pageRoutePrefix` only when its page hook is supported, and `supportsFrameViews` advertises tool-frame support. A tool can return a top-level `frameView: { url, title, key }`: `url` must be a same-origin path within that extension's `/x/<extensionId>` prefix. Absolute URLs, foreign extension paths and escaping traversal are refused. The host captures the frame in the existing owner-scoped view records; it never uses an extension's MCP Apps provider. Keys are namespaced by extension, and repeated keys reuse the same panel tab. Live results open the existing opaque sandbox on wide screens; history replay stays inline. Older hosts lack these optional context fields, so extensions can return a link or a clear unsupported-host error.

A page that calls back must derive its base path from `location.pathname`, trimming a trailing slash. Linked gateways proxy token-authenticated POST operations one segment below that path. [Extension view proxy](relay-configuration.md#extension-view-proxy)

Secrets resolve before extension validation. Missing IDs and invalid config fail or warn at startup according to extension contract. Missing tool-extension tokens remain configurable at runtime: affected calls return a configuration link while unrelated tools keep working. Agent-local `.env` lets two agents reuse names such as `SLACK_TOKEN` without sharing values.

### Run origins and delivery

Messaging transports set optional `RunAgentParams.origin: { sink, destination }`.
The gateway forwards it to `ExtensionAgentToolContext.origin` for both Pi and
container tool calls. Extensions can retain it with a pending interaction and
later call `ctx.getDeliverySink(origin.sink)` using the saved destination.
Web, scheduler and IRC runs leave it unset; older hosts also omit it.

| Sink | `destination.channel` |
| --- | --- |
| `slack` | `CHANNEL_ID[:THREAD_TS]` |
| `mattermost` | `CHANNEL_ID[:ROOT_POST_ID]` |
| `threadit` | `THREAD_ID[:PARENT_MESSAGE_ID]` |
| `telegram` | Chat ID |
| `discord` | Channel ID (a forum reply uses its thread channel) |

Slack and Threadit sinks preserve the supplied thread or parent, and Threadit
uses the agent's current board credentials. Sinks throw on delivery failure.
Telegram and Discord delivery stays at the chat/channel level.

Slack, Mattermost, and Discord register an optional `ctx.registerChannelOwnerResolver`
and submit eligible DMs with `ctx.submitChannelInput`. Pass the verified
speaker, bound owner, stable platform request ID and reply route. The route
records the Slack team, Mattermost server, or Discord guild as the workspace,
along with the bot key, channel, and optional
`ingress.thread` parent ID. Pass saved inbound files as `attachments`, even
when the typed `text` is empty. A failed text-file download can supply
`attachmentPreview` for model context. Pass available parent text as
`threadRoot` for the child's first input. Channel thread replies carry it too, as
`"<author>: <text>"` of the thread's first post (the agent's name when it wrote it);
omit it when the post cannot be fetched. An `admitted`
result transfers delivery to the gateway, including on duplicate admission.
When the gateway observes the turn this input started, `admitted` also carries
`settled`, a promise that never rejects and resolves `done`, `failed` or
`stopped`. Extensions show their working reaction only when `settled` is set
and clear it when it resolves.
A `not_durable` result uses the legacy route.
The verified envelope establishes the DM at admission. The resolver also
receives `verifyDestination: true` before delivery to recheck the channel
type and participants with the provider.

Discord uses the guild ID for guild places and `@me` for DMs. Guild thread
ingress supplies the parent channel as `channel` and the thread channel as
`thread`. A root reply can carry the original message ID in `replyUnder`.

Use `ctx.submitChannelCommand` with the same agent, owner, actor and route.
`command: "stop"` targets the running turn of Main or the specified child and
returns `stopped` or `already_finished`. `command: "ignored"` checks
eligibility for reset and compact commands and returns `ignored`. A
`not_durable` result hands the command back to the extension's legacy flow.

For a shared place, omit `owner` and pass `kind: "dm" | "group" | "channel"`,
the verified platform actor and route, a `mentioned` flag, and `message`
with the platform ID and Unix timestamp in milliseconds. An `ignored`
admission ends processing. A `not_durable` result delegates fallback to
the extension. Use the same place kind and actor for channel commands.
The gateway selects room bindings before opening shared channels.

Register a `ctx.registerChannelPlaceVerifier` for the ingress surface.
Verify the route and destination with the bot credential. When
`unpaired: true` is requested, require a verified 1:1 DM and a confirmed
absence of an account link. In multi-user mode a missing pairing service
cannot confirm that absence. A thrown verification or lookup permits the
extension to release the event claim and let the platform redeliver.
With `command: true`, verify the group or channel actor's membership even
when they are outside the mention allowlist. Delivery rechecks verification
and the shared conversation's current generation.

Register `ctx.registerChannelParticipants` to list group members and
optional linked owners using the workspace or server pairing lookup.
This lookup applies independently of a 1:1 DM route. The host retries
failed lookups during thread close. The channel history reader can
receive a place `kind` to select the matching route and sender policy.

Delivery sinks can return `{ receipt: string }` for an acknowledged post.
A Durable reply supplies a `durable` argument with `ingress` and an optional `feedUrl`.
Main replies can also supply a configured `durable.feedUrl`. Send through
that ingress bot in one attempt and return the
provider post ID. The worker records a missing receipt or thrown error as
uncertain. Existing scheduler and tool callers can use sinks that return void.

### Chat commands and reply review

Extensions can implement `getChatCommands(agent, context)` to return commands matched against the complete, trimmed incoming message. Each command's `run(context)` returns its reply without a model turn. `ExtensionTurnContext` extends the normal hook context with the resolved `workspaceDir` and `sessionId`.

In normal chat, `reviewsReplies(agent, { sessionId })` prevents follow-ups from steering into an active turn. The session is optional. `getReplyReviewer(agent, context)` selects the turns to review. Creating a reviewer must have no side effects: `begin()` and `end()` own its per-turn state. A reviewer may provide a `nudge`; `review(draft)` returns `{ ok: true }` or `{ ok: false, rewriteHint }`; optional `done(verdict, { rewritten })` observes its final verdict. The gateway holds reply text and history, combines all failing reviewers' hints into one hidden rewrite, reviews the rewrite once, then delivers it. Silent and aborted replies do not call `done`.

These hooks are optional; extensions without them keep their existing behavior. `ExtensionAgentTool.core: true` keeps a tool directly declared on the host Pi adapter when deferred tool loading is enabled.

### Tool result schemas

Tool authors may declare an optional Zod `outputSchema` beside `parameters`:

```ts
{
  name: "get_deal",
  description: "Read a deal",
  parameters: z.object({ id: z.number() }),
  outputSchema: z.object({ id: z.number(), org_id: z.number().optional() }),
  execute: async ({ id }) => client.getDeal(id),
}
```

The helper converts both schemas to JSON Schema with `$refStrategy: "none"`. Direct `ExtensionAgentTool` records declare `outputSchema` as JSON Schema. Agent and discovery tools retain it, including tools deferred until `tool_search`; scripts can call deferred tools before loading their declarations.

For a tool with an output schema, both Pi hosts add `structuredContent`, a JSON-safe copy of the full raw result, alongside the existing text `content` and raw `details`. Codemode resolves that object and describes its fields; scripts can read `deal.org_id` without `JSON.parse`. Container text previews, spill files and timeout notes remain unchanged, while scripts receive the full result. Success schemas describe results but are never enforced at runtime, so refusal/error objects can have different shapes.

Only a schema-bearing result whose top-level `isError` is exactly `true` sets the Pi error flag. Such a result still resolves its structured data in codemode; thrown failures reject. Existing `{ ok: false, error }` results keep their behavior. Connection/reconnection refusals carry `isError: true`. Tools without an output schema retain their text-only script behavior and existing error classification. Older hosts ignore the additive metadata; newer hosts accept older extensions without it.

Adapted external MCP tools expose one generic `CallToolResult` schema (`content`, optional `structuredContent` and `isError`), without forwarding a server-specific output schema. Disconnected MCP stubs declare the same metadata but retain their refusal payloads.

## Per-scope settings for OAuth extensions

For OAuth extensions without credential fields (for example Google Drive's **Enable creating and writing files**), the extension form follows the connect card's **Just me** / **Whole team** tab. Each tab keeps its own value and its own OAuth scopes: **Just me** is stored per user and applies only when you have your own connection (unset means off, never the team value); **Whole team** is the admin-managed agent setting. Clicking **Connect** or **Reconnect** saves the tab's pending checkbox first, so no separate Save is needed. `PATCH` with `credentialScope: "personal"` works for any member; the catalog adds `oauth.personalScopes` for the Just me tab.

## Personal extension API tokens

Open an agent's extension configuration form and fill in the **Just me** tab: your token plus any setting you need to differ, such as your own Jira email or subdomain. Fields left at the team value keep following it. This is available to signed-in users with access to that agent. Admins of a linked team and superadmins can manage shared settings and credentials. Other members can view team settings and edit their own settings in **Just me**.

Each tool call uses your personal token first, then existing team configuration. Without either, it asks you to configure the extension using an exact form link. Scheduled jobs and other runs without a signed-in requester use team configuration only. Existing YAML/env tokens remain shared; no migration is needed. Saving or rotating a personal token takes effect on the next call, including tools already collected for a conversation.

Personal token fields are encrypted in `$YOPLAI_HOME/credentials` using `oauth.encryptionKey`; a missing encryption key prevents saving. The UI and model receive field presence and links, never stored personal token values; your non-secret overrides are shown back to you only. Personal values are literal, so `$env:` references are rejected. The catalog masks credentials, including channel tokens, and displays non-secret team references as `$env:NAME`. Team saves send only changed fields, and personal OAuth saves omit inherited references.

The existing `PATCH /api/agents/:id/extensions/:extensionId` endpoint accepts `{"credentialScope":"personal","config":{"email":"<you>"},"secrets":{"apiToken":"<token>"}}`. Personal scope accepts any declared config field. `config` replaces your previous setting overrides, while secrets merge. The server derives the user from authentication and rejects a supplied `userId`.

`credentialScope: "team"` or an omitted scope requires agent management in multi-user mode for every extension, including settings changes and Enable/Disable. Single-user operators can edit team settings. In both modes, team `config` rejects `$env:` references, including inside nested objects and arrays. Team `secrets` accepts literal values for declared secret fields, and the server writes their references to `agent.yaml`. Every catalog entry includes `canConfigureTeam`. When applicable, entries also include `personalSecretFields` (names only) and `personalConfigValues` (your setting overrides).

To unset credentials, the extension form shows **Remove my credentials** (Just me) or **Remove team credentials** (Whole team, agent managers). Personal removal uses `DELETE /api/agents/:id/connections/extension/:extensionId` and clears all your values for that extension. Team removal uses `DELETE /api/agents/:id/extensions/:extensionId/credentials`, which drops the secret fields from `agent.yaml` (and the `.env` values Yoplai wrote for them) while keeping non-secret settings and the enabled flag. Secrets configured at the gateway root are not affected.

An extension can also save its own per-agent config. It calls `ctx.updateAgentExtensionConfig(agentId, extensionId, patch)`. The patch has the same shape as the REST write: `enabled`, `config`, `secrets`, and `removeSecrets`. The host writes `agent.yaml` and the agent `.env`, then reloads the config. An extension can write only its own `extensionId`. Threadit uses this in `threadit.register`.

An extension can also set and remove variables in the agent `.env` with `ctx.updateAgentEnv?(agentId, { set, remove })`, for a secret that a config file refers to as `${NAME}`. Names must start with the extension id in upper case plus `_` (`MCP_` for `mcp`). The host writes the `.env` (mode 0600) under the agent lock and signals the env change, so the agent's Durable sandbox containers restart. The hook is absent on older gateways.

## Multi-user mode

Enable under `extensions.multiUser`:

```json
{
  "extensions": {
    "multiUser": {
      "enabled": true,
      "oauth": {
        "google": {
          "clientId": "$env:GOOGLE_CLIENT_ID",
          "clientSecret": "$env:GOOGLE_CLIENT_SECRET"
        }
      },
      "allowedDomains": ["example.com"],
      "sessionSecret": "$env:BETTER_AUTH_SECRET"
    }
  }
}
```

At least one sign-in method is required: `oauth.google` and/or `"emailAndPassword": { "enabled": true }` (Better Auth email/password; the login page shows whichever are configured).

Gateway creates `$YOPLAI_HOME/auth.db`. First registered user becomes an approved superadmin. Later users are approved automatically unless `"autoApprove": false`, which leaves them pending admin approval. Superadmins create/delete teams and see every agent; admins manage only the teams they belong to and their agents. Sessions and history become user-scoped. Enabling multi-user mode does not migrate existing single-user history.

New users receive no explicit team membership at sign-up; legacy `autoJoinPublicTeams` config keys are accepted and ignored. All users teams retain live membership. Public agents are available to every approved user, including users with no team; Private agents require membership in a linked team (superadmins bypass this). Agent team links decide management independently of visibility: only a superadmin or an admin in a linked team may change visibility, assignments, team credentials/OAuth, or pause/resume/delete Team jobs. Legacy All teams assignments migrate once to teamless Public agents; writes accept only explicit team lists. The team Private field remains in the API but is inert and hidden in the UI. Staff can use Teams → No team to place newcomers into teams they manage; pending users remain blocked from all agents until approved.

Roles are user/admin/superadmin. Headless clients can use `yoplai user token create|list|revoke` and bearer authentication. Full setup and agent visibility and team behavior: [multi-user README](../packages/extensions/multi-user/README.md).

An agent with no access record is Public by default. Every approved user and admin can list and use it, including chat, avatars, and capability self-enable. Once a record exists, its Public flag and team links govern who lists and uses the agent. Admins manage agents through shared teams, and a superadmin can set visibility before an agent joins a team.

## Optional web routes

Web app fetches `/api/capabilities` and lazy-loads enabled route bundles. Core web imports must not hard-depend on optional board/project modules.
