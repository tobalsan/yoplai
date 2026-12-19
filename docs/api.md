# API

Gateway exposes Hono HTTP API and `/ws` realtime broker. Enabled extensions add routes; disabled extension endpoints return `extension_disabled` behavior.

## Core

| Method | Path                       | Purpose                                |
| ------ | -------------------------- | -------------------------------------- |
| GET    | `/health`                  | Process health                         |
| GET    | `/api/ops/metrics`         | Per-agent gateway process counters     |
| GET    | `/api/admin/durable/delivery` | Durable channel queue and uncertain deliveries |
| GET    | `/api/capabilities`        | Enabled UI/runtime capabilities        |
| GET    | `/api/runtimes/status`     | Local CLI status (single-user, or multi-user superadmin with CLI runtimes on) |
| GET/PUT | `/api/admin/cli-runtimes` | Who may use CLI runtimes on a multi-user gateway (superadmin) |
| GET    | `/api/agents`              | List available agents                  |
| GET    | `/api/agents/:id`          | Agent detail for the caller            |
| DELETE | `/api/agents/:id`          | Move an agent to its gateway's trash   |
| GET    | `/api/agents/:id/status`   | Agent run status                       |
| POST   | `/api/agents/:id/messages` | Send a message and receive a Durable admission acknowledgement or a legacy run result |
| GET    | `/api/agents/:id/history`  | Session history (`sessionKey`, `view`) |
| GET    | `/api/agents/sessions` | Sidebar session summaries (`includeArchived=1` optional) |
| GET    | `/api/agents/sessions/search?q=words` | Full-text search of the caller's interactive chats |
| GET    | `/api/agents/:id/legacy-sessions/:sessionId` | Read an older chat in Durable mode |
| GET    | `/api/agents/:id/team-runs` | List an agent’s Durable team webhooks and jobs (admin) |
| POST   | `/api/agents/:id/legacy-sessions/:sessionId/continue` | Continue an older chat in a private Durable thread |
| GET/PUT/DELETE | `/api/agents/:id/sessions/:sessionId/share` | Read/create/revoke an owner-only chat share link (multi-user only) |
| GET    | `/api/shared-chats/:token` | Read a shared chat's persisted transcript (authenticated, multi-user only) |
| GET    | `/api/media/download/:id`  | Managed media download                 |
| GET/PUT | `/api/me/durable-mode`  | Read or set the caller's Durable mode   |
| GET/PUT | `/api/me/sidebar-order` | Read or set the caller's sidebar agent order, pins, and groups |
| GET | `/api/me/agent-activity` | Read the caller's continuous-session sidebar activity |
| PUT | `/api/me/agent-read` | Mark an agent's latest response as seen |
| GET | `/api/me/agent-focus?agentId=<id>` | Resolve the tab to open on an agent switch |
| GET | `/api/me/agent-focus` | Resolve the last focused agent and its tab (no `agentId`) |
| PUT | `/api/me/agent-focus` | Save the caller's last focused tab |
| GET | `/api/agents/:id/memory` | Read the caller's Durable topics, plan, and gauge |
| GET/POST | `/api/agents/:id/webhooks` | List webhooks, or create one (201 with its URL) |
| PATCH/DELETE | `/api/agents/:id/webhooks/:name` | Change a webhook's settings, or delete it |
| POST | `/api/agents/:id/webhooks/:name/rotate` | Replace the webhook's URL secret and return the new URL |
| WS     | `/ws`                      | Send/subscribe streaming protocol      |

Exact request/response schemas in `packages/shared` and route source are authoritative.

### Webhooks

The webhook routes need permission to configure the agent's extensions. Only
the owner may change, enable, rotate or delete a Mine (`credentialMode: owner`)
webhook. A webhook created here is on at once; one created by an agent tool waits
for approval (`pendingApproval: true`) until a user turns it on. The signing
secret is write-only. Fields and rules: [webhooks.md](webhooks.md#settings-api).

### Local CLI status

`GET /api/runtimes/status` returns one row per loaded extension runtime, ordered
by display name. Each row has `id`, `displayName`, and `state`. Probe results can
also include `installed`, `path` (the resolved binary path), `version`, `signedIn`,
and `loginCommand`. States are `signed-in`, `signed-out`, `installed` when sign-in
is unreported, `not-installed` when the binary is missing, and `unknown` when the
probe is unavailable, fails, or exceeds eight seconds.

The gateway caches probes for 30 seconds. Use `?refresh=1` to recheck. Responses
use `Cache-Control: no-store`. A multi-user gateway answers 404 unless the caller is
a superadmin and CLI runtimes are on (`cliRuntimes.multiUser`). `/api/capabilities` sets
`localClis: true` for that caller.

### CLI runtimes setting

`GET /api/admin/cli-runtimes` returns `{ mode, source, locked }` (`mode` is `off`, `superadmin`,
`admin` or `anyone`; `source` is `default`, `ui` or `config`). `PUT` takes `{ level, warningAccepted? }`.
Multi-user and superadmin only (403 otherwise); a value in `mage.json` answers 403 `mode_locked`.
A level that lets more people in than the saved one answers 409 `warning_required` and saves
nothing until the request carries `warningAccepted: true`.

### Subagent settings

- `GET /api/admin/subagents` returns `{ available, builtinModels, profiles, builtin, clis }`.
- `GET /api/admin/subagents/models` returns the agent picker catalog with Device models limited to installed, allowed Pi CLI, Codex CLI and Claude Code runtimes.
- `PUT /api/admin/subagents/builtin-models` takes `{ enabled }`.
- `POST /api/admin/subagents/profiles` takes `{ profile }`. Edit with `PUT` or remove with `DELETE` at `/api/admin/subagents/profiles?name=<current name>`.

Single-user owners and multi-user superadmins can use these routes on the selected gateway. Writes reload `mage.json` and return 409 `subagents_off` when the extension is off. Profile validation returns 400 `invalid_profile` with field errors. Edits preserve other keys on the stored profile.

### Agent listing

`GET /api/agents` includes `runtimeName` for extension-runtime agents. It uses
the runtime display name or falls back to the SDK ID if the runtime is unavailable.
Built-in Pi agents omit the field.

### Agent deletion

`GET /api/agents` includes `canDelete` for the caller. Single-user gateways
always allow deletion. In multi-user mode, `agentManagement: "superadmin"`
allows superadmins, `"admin"` or `true` allows admins and superadmins, and
`"anyone"` allows each creator to delete their own agents. Off disables deletion.
Linked agents use the peer's permissions and trash.

`DELETE /api/agents/:id` returns `{ ok: true, entry }` after moving the agent's
workspace and Durable store, reloading discovery, and removing layout and
main-agent references. It returns 403 if denied, 404 for a missing agent,
and 409 with `main_agent`, `last_agent`, or `contains_agent` for protected
agents. The last-active-agent rule includes gateways launched with
`--agent-id`. To recover an entry, see [the CLI guide](cli.md#agent-trash).

Session search returns `{ items: [...] }`: sidebar summaries (including avatar)
plus `match: "title" | "content"` and an optional `snippet` for content matches.
Hits for local Durable agents have `legacy: true` and use the same private
file reader as `legacy_history`. A content hit has a zero-based `messageIndex`
when the same user or assistant message contains every query word. The index
uses the full transcript's timestamp order and matches the tool's `#<index>`
anchor. Title hits and terms found across messages or the label use the chat URL
without a message anchor.
The shown label is `title || firstUserMessage || sessionId`. Each query word is
a case-insensitive substring that must occur in the label or user/assistant text,
possibly across messages. Tool calls/results, thinking and system text do not
count. Only the caller's sessions of visible agents are scanned, including chat
Project sessions, excluding archived and non-interactive sessions. Empty queries
return no items. Title matches precede content matches, each newest first by
`lastActivity`, capped at 50. Search scans canonical history without an index;
unlike sidebar polling, search requests remain in the access log.

Chat share GET returns `{ shared: boolean, token? }`; PUT is idempotent and
returns `{ shared: true, token }`; DELETE returns `{ shared: false }` and kills
the old token immediately. A later PUT creates a new token. Owner routes require
agent access and an existing session in the caller's own history (otherwise
404). Sharing is unavailable in single-user mode.

The shared-chat endpoint grants any logged-in platform user read access through
the token, without requiring agent access. It returns
`{ agentId, agentName, title, messages }` with full canonical persisted history,
including tool calls/results and compaction entries, with system `context`
removed. It returns no owner identity, active-turn snapshot or context usage.
Each request reads the latest persisted history, without paging or streaming.
Unknown/revoked tokens and deleted sessions return 404. The share store is
`$MAGE_HOME/chat-shares.json`; it never contributes to agent prompts.
Media download permissions are unchanged: the shared UI renders filenames only.

## Ops metrics

`GET /api/ops/metrics` returns counters and the latest Durable delivery and restore metrics.
Multi-user gateways require a superadmin. Other authenticated accounts receive
403. The route is available to the local caller in single-user mode.

```json
{ "metrics": [{ "id": "interrupted_tool_calls", "agentId": "greenhouse", "value": 2 }] }
```

`interrupted_tool_calls` counts top-level Durable tool calls that ended as
interrupted. Counters reset on each restart and rows appear when the counter
first increments. Nested calls inside Code Mode are outside the count.

`queue_age_seconds` and `uncertain_deliveries` report the current Durable delivery queue for the gateway. Both use `agentId: "*"`. `restore_outcome` also uses `agentId: "*"` and includes an ISO timestamp in `at` when a restore report was present at startup. Its value is `1` for success and `0` for failure.

`GET /api/admin/durable/delivery` reports persistent delivery state across
agents. Multi-user gateways require a superadmin. Single-user gateways expose
it to the local caller. `pending` counts routes awaiting settlement and effects
awaiting send. `queueAgeSeconds` is the age of the oldest of these, or zero when
the queue is empty. `uncertain` counts effects without a confirmed outcome.

```json
{ "queueAgeSeconds": 21.5, "pending": 2, "uncertain": 1 }
```

## Durable backup

`POST /api/admin/durable/backup` creates a backup under the gateway's `backups/` directory and returns `{ folder, manifest }` with HTTP 200. Send an empty body. Multi-user gateways require a superadmin and return 403 for other authenticated accounts. The route is available locally in single-user mode. A busy gateway, failed snapshot or 30-second database pause timeout returns 503. See [Durable operations](durable-operations.md#back-up-durable).

## Desktop setup and model access

The Mage Desktop app uses these routes for first-run setup. They are not a
general API. `GET /api/capabilities` reports `desktopSetup: true` only when the
request passes the desktop access checks below.

| Method | Path | Purpose |
| ------ | ---- | ------- |
| GET/PUT | `/api/desktop-setup` | Read or patch the setup state |
| GET | `/api/desktop-setup/turns/:agentId/:sessionId/:turnId` | `{ state }`: `none`, `running`, `answered` or `failed` |
| GET | `/api/model-access` | `{ cliRuntimes, owned, oauthProviders, apiKeyProviders, attempts }`. `cliRuntimes` has one `{ id, name, detected, installed, enabled, version? }` entry for each of `codex`, `claude-code`, `opencode`, `pi-cli`, `grok` and `antigravity` |
| POST | `/api/model-access/oauth/:provider` | Start sign-in for `openai-codex` or `anthropic`; body `{ replace?, warningAccepted? }`. Returns `202` with the attempt, or `200` with the existing attempt and `resumed: true`. |
| GET | `/api/model-access/oauth/attempts/:handle` | Read `{ handle, provider, state, message? }` |
| POST | `/api/model-access/oauth/attempts/:handle/answer` | Submit `{ code }`; returns the attempt |
| POST | `/api/model-access/oauth/attempts/:handle/cancel` | Cancel without a body; returns the attempt |
| POST | `/api/model-access/api-key` | Body `{ provider, key, checkOnly?, replace? }`; returns `{ provider, model, ready, saved }` |
| POST | `/api/model-access/cli-runtimes/:id` | Body `{ enabled }` for one of the six ids above (`404` for another id). `true` installs the matching catalog extension unless its runtime is already registered, then shows the CLI's models; `false` hides them and never uninstalls. Returns the updated entry, or `{ error, message }` (`502` catalog unreachable, `404` catalog disabled, `409` busy or the runtime did not start) and leaves the switch off |
| GET | `/api/model-access/models` | `{ models: [{ provider, model, name, source, credentialType, native?, ready, default, free }] }` |
| POST | `/api/model-access/models/check` | Body `{ provider, model, source? }`; `{ provider, model, ready }` (`422` with `message` if not ready) |
| DELETE | `/api/model-access/:provider` | Remove the owned credential (`204`) |
| POST | `/api/agents` | Create a desktop agent (same guard as the routes above) |

Attempt `state` is `waiting-browser`, `waiting-code`, `done`, `failed`, or
`cancelled`. Model access responses do not return stored keys. Use
`checkOnly: true` to check an API key without saving it.

Each model row identifies one eligible `(source, provider, model)` and reports
the `credentialType` (`oauth` or `api_key`). `source` is `owned` or `environment`
for a login or key row. A CLI runtime's row also has `runtime`, and its `source`
names its Device tab (`pi`, `codex`, `claude-code`, `opencode`, or `cli`). The
gateway no longer reads Pi, Codex, Claude Code or OpenCode logins. Readiness and the default
are tracked per source. An environment row resolved by the provider itself
carries `native: true`. The agent management models endpoint returns the same row
shape and includes Device rows only on a desktop gateway with relay enabled.

`detected` is true when the CLI answers `--version` (exit 0, version on stdout or
stderr). `installed` is true when the runtime is registered in the extension
runtime, wherever it was installed from. `enabled` is `installed` and not switched
off in onboarding; the switch-off choice is stored in `desktop-hidden-runtimes.json`
in the gateway home and only hides the runtime from model lists.

Agent creation and settings accept `{ provider, model, source? }` and settings
returns the saved `source`. An in-process Pi run uses the saved source for the
agent's primary model. An agent still saved with `source` `pi`, `codex`, `claude-code`
or `opencode` loads, but its turns fail with "<Label> login is no longer supported.
Pick a CLI runtime model or another source." Source-less agents, per-run overrides, and fallback models
use normal credential precedence. Container runs use their own auth runtime.

These routes require `MAGE_DESKTOP=1`, relay enabled, and multi-user mode off.
The listener, socket peer and all forwarded addresses must be loopback. `Host`
must be `127.0.0.1`, `localhost` or `[::1]` with the gateway port. `Origin`, if
present, must be an HTTP origin using one of those hosts on the UI port. `Sec-Fetch-Site` must be absent, `same-origin` or `none`.
The guard returns `403 desktop_setup_unavailable` when access is denied and
`415 json_required` for nonempty write bodies without `application/json`.
Responses use `Cache-Control: no-store`.

Setup state is saved in `$MAGE_HOME/desktop-setup.json`. PUT accepts a partial
`DesktopSetupStateSchema` and returns the saved state. Setting `completed: true`
requires the saved `firstChat` (`{ agentId, sessionId, turnId }`) to match an
answered turn. Changing `firstChat` clears completion. To retry a claimed,
failed greeting, submit the same agent and session with a fresh UUID in
`firstChat.turnId` and the old UUID in `retryOf`. If the failed turn is no longer
current, the gateway returns `409 retry_conflict`.

Agent creation takes `{ requestId, name, purpose?, avatar, model: { provider,
model } }`. Use a UUID for `requestId`. Select an eligible model from the list.
The response is `{ id, instructions }`,
where `instructions` is `model` or `template` (`201` for creation, `200` when
reusing a saved request ID).

The create and agent settings routes accept `avatar: { shape, mood, color }`
for a ribbon, or `avatar: null` for the agent's default. The routes still accept
legacy integers from 1 to 10. The capabilities, creation permissions, and agent settings routes report `ribbonAvatars: true` when they support ribbon choices. On older gateways, send an integer for default creation or an upload. For an image upload, send the avatar choice in the multipart fields and the file in `image`. The image takes priority.

## Extension catalog

| Method | Path | `200` response |
| ------ | ---- | -------------- |
| GET | `/api/admin/extension-catalog` | Catalog list |
| POST | `/api/admin/extension-catalog/refresh` | Catalog list after a refresh |
| POST | `/api/admin/extension-catalog/:id/install` | Catalog row after an install or update |
| DELETE | `/api/admin/extension-catalog/:id` | `{ ok: true }` |
| GET | `/api/admin/extension-catalog/:id/runtime` | `{ override, runtimes: [{ id, displayName, status }] }` |
| PUT | `/api/admin/extension-catalog/:id/runtime` | `{ override }` |

Use the extension ID from the catalog row for `:id`. Send a body only for
the runtime PUT. Use `{ path: string | null }` with a path of up to 4096 characters.
`null` or an empty string clears the override. Runtime routes return `404`
when the extension does not provide a loaded runtime. Runtime status is `null`
when the hook is absent, fails, or exceeds eight seconds.

The catalog list returns `{ source, fetchedAt, stale, error?, entries }`.
`source` is the catalog URL. `fetchedAt` is an ISO timestamp or `null`.
Each row includes `id`, `usedByAgents`, and `state`: `available`, `installed`,
`update`, `manual`, or `incompatible`. A row can also include `installedVersion`.
`runtime: true` identifies an installed extension with a loaded runtime.
Catalog metadata includes `name`, `tagline`, `description`, `category`, `version`,
`minMage`, `url`, `size`, `sha256`, and optional `iconUrl` and `docsUrl`.
List and refresh rows include `iconDataUri` when the gateway can fetch a PNG
or SVG icon from its HTTPS URL within the 256 KiB limit.
Local entries without a catalog match can omit catalog metadata.

If a catalog fetch fails, list and refresh return `200` with `stale: true` and
`error`. They use the last catalog copy if one exists. Without a copy, they
return only local entries and set `fetchedAt` to `null`.

| Status | Meaning |
| ------ | ------- |
| `400` | The runtime path is missing or invalid. |
| `403` | The caller is not a superadmin in multi-user mode, or the write has an untrusted `Origin`. |
| `404` | The catalog is disabled, or the extension ID is unknown. |
| `409` | The gateway is busy with another extension change, or the operation fails. |
| `502` | The install has no usable catalog. |

Errors return `{ error: "<message>" }`. If a write supplies an `Origin` header,
it must match an allowed origin.

For a linked gateway, add `/api/relay/gateways/:name` before the full route.
The relay checks the browser origin before it forwards a write. It requires
JSON for the runtime PUT and rejects bodies on the other writes. The linked
gateway checks the linked user's role.

## Subagent report targets

`POST /api/subagents` and `POST /api/subagents/:runId/resume` accept
`reportBack` with `agentId`, `owner`, `target`, and an optional `instruction`.
Supported targets are `main`, `thread:<id>`, `room:<roomId>`, and
`room:<roomId>/thread:<threadId>`.

The authenticated user must match `owner`. For room targets, the agent needs
a current local membership in a room owned by that user, and the thread must
belong to the room. A resume with no `reportBack` retains the stored target
and membership. The parent receives the report privately on its own gateway.
The room feed receives a completion event and the parent’s follow-up.

## Extension route groups

- scheduler: `/api/schedules/*`
- standalone subagents: `/api/subagents/*`, including [Durable report-back on start](../packages/extensions/subagents/README.md#http-api)
- tracker orchestrator: `/api/orchestrator/*`
- host OAuth: `/api/oauth/:provider/*`
- multi-user auth/admin: `/api/auth/*`, `/api/me`, `/api/admin/*`, team and agent-access routes. The gateway returns 404 for Better Auth's `/api/auth/admin/*` namespace.
- webhooks: `/hooks/:agentId/:name/:secret`
- sandbox tool bridge: `/internal/tools` (per-run token required)

See owning package README for exhaustive extension endpoints, including [scheduler](../packages/extensions/scheduler/README.md) and [orchestrator](../packages/extensions/orchestrator/README.md).

## WebSocket

Clients can send run request using `agentId` plus logical `sessionKey` or explicit `sessionId`; subscribe/unsubscribe to sessions; subscribe to status/project/subagent events; receive text, thinking, tool, file, done, error, replay, and history-update events.

Use `packages/shared` stream schemas and `apps/gateway/src/server/ws-broker.ts`; do not copy protocol unions from this overview.

## Durable Main

### Account setting

`GET /api/me/durable-mode` returns `{ enabled: boolean, updatedAt?: string,
unsynced?: string[] }`. The setting defaults to off. Existing settings
without a timestamp omit `updatedAt`. Single-user gateways store one setting.
Multi-user gateways require authentication and use the caller's account,
including when a link key authenticates the caller.

`PUT /api/me/durable-mode` accepts `{ enabled: boolean, updatedAt?: string }`
and returns the stored setting. A change of `enabled` fences the user's new
events, waits up to 30 seconds for the old backend to go quiet, writes the
setting and releases the fence ([Durable operations](durable-operations.md)).
If an admission does not finish within 30 seconds, the setting is unchanged and
the route returns 503. A newer link sync that changes `enabled` follows the same
steps. A missing or non-boolean `enabled`, or an
invalid `updatedAt`, returns 400. A PUT without a timestamp saves with the
current time and immediately pushes the change to linked gateways on a
trusted device request. A timestamped PUT applies only to the receiving
gateway and only if the supplied time is newer.

Trusted device GETs reconcile with linked gateways at most once per link
per minute. A link connection also triggers reconciliation. The newest
timestamp wins, and a missing timestamp is older than any valid one. Failures
leave the local save intact. Device GET and toggle responses list affected
gateway names in `unsynced` until a successful sync. Link attempts have a
three-second deadline. `GET /api/me/durable-mode?local=1` returns only the
stored setting.

The caller's sidebar layout includes the full agent order, ordered pins, and
ordered groups. `GET /api/me/sidebar-order` returns
`{ agentIds, pinned, groups, updatedAt? }`, with empty arrays on a fresh gateway.
Each group is `{ id, name, agentIds }`. Group IDs have 1–64 ASCII letters,
digits, underscores or hyphens. Names are trimmed to 1–40 characters.
Reads filter agent IDs the caller cannot see. The `pinned` array can also
contain `room/<encoded gateway>/<roomId>` keys anywhere in its order. Encode the
linked gateway name with `encodeURIComponent` and use an empty segment for a
local room (`room//<roomId>`). Well-formed room keys bypass agent visibility
filtering. Malformed room keys and room keys in agent order or group members
are ignored. The room's pin flag on its own gateway determines whether its
tile appears.

A user PUT saves the layout at the current ISO timestamp. An omitted
`pinned` or `groups` field keeps its saved value. A supplied field replaces
its visible entries while retaining hidden agent slots in surviving groups and pins.
A supplied `pinned` array replaces the room keys in the saved order.
A group omitted from a supplied `groups` array is removed. The gateway drops
duplicates, keeps each agent in its first group, and adds every pinned or
grouped agent ID to `agentIds`. Invalid data returns 400. Multi-user gateways return
401 without an authenticated account.

Trusted device saves project each linked gateway's own raw IDs into the
order, pins, and group members. The projection carries all group definitions,
including empty groups. Trusted reads reconcile at most once per minute per
link, and reconnects trigger reconciliation immediately. Each attempt has a
three-second deadline. A newer or equally recent peer can replace its own
pins and memberships and the group definitions. The device keeps its local
timestamp. Fields omitted by older peers leave local pins or groups intact.

Peers use `GET /api/me/sidebar-order?local=1` to read just the caller's
readable agents owned by that gateway and skip reconciliation. A peer
`PUT` with `updatedAt` saves only when its timestamp is newer and does not
push to other links. It preserves memberships for agents from other gateways
in surviving groups and preserves those agents' pin slots. Room keys stay in
the device's layout and are omitted from link projections, local-only GETs,
and peer PUT responses. Peer writes and reconciliation preserve their slots.

### Sidebar activity

`GET /api/me/agent-activity` returns `{ agents: { [id]: { running, lastResponseAt, excerpt, unread } } }`
for visible continuous-session agents. Running and the latest assistant timestamp
cover the caller's Main and open threads. A reply is unread only while the agent
is idle and its `lastResponseAt` is newer than both the read mark and the baseline.
`lastResponseThread` names the conversation that owns `lastResponseAt`: a thread id,
or `null` for Main (Main wins ties). A client acknowledges the reply only while
that conversation is displayed; older gateways omit the field, so ownership is unknown.

The last Main message supplies `excerpt`, a plain-text snippet of up to 120
characters with whitespace collapsed. A file-only message appears as `Sent <file>`.
Feed events do not count toward the sidebar's message scan limit.
Entries also include these optional fields when applicable:

- `workingThread` names the most recently active running thread when Main is idle.
- `working: { main, threads }` reports whether Main is running and the IDs of all running open threads. Older linked gateways may omit it.
- `threadReply` is `{ thread, text, at }` for the newest reply in an open thread
  when it is newer than the last Main message. Inherited fork history is excluded.
- `lastMessageAt` is the timestamp of the latest Main message or displayed thread reply.
- `ownExcerpt: true` marks a user-authored Main excerpt. The excerpt omits `You: `.

Trusted requests include linked agents with qualified IDs. Older peers may omit
the optional fields. Peers can request `?local=1` to limit the result to their own agents.

`PUT /api/me/agent-read` accepts `{ agentId, seenAt }` and returns `{ ok: true }`.
Seen timestamps are in milliseconds and only move forward. The serving gateway
keeps marks per account and uses the first activity read or mark as a baseline
for old replies. In multi-user mode, both routes require authentication.

A `subscribeStatus` socket receives `{ type: "agent_activity", agentId }` for
its owner's changing activity and can refetch the summary.

### Last focused tab

`PUT /api/me/agent-focus` accepts `{ agentId, thread }` and returns `{ ok: true }`.
Use a thread ID or `null` for Main. The agent's own gateway saves the value per
user and agent. A save for a qualified linked agent ID is forwarded to its gateway
with the plain agent ID and returns HTTP 502 if the peer save fails. After a
successful forward, the calling gateway also records the focus under the qualified
ID. Each saved entry carries `at`, the save time in epoch milliseconds.

`GET /api/me/agent-focus` without `agentId` returns `{ agentId, thread }` for the
most recently focused agent, or both `null`. It skips deleted, hidden and
non-Durable agents, and linked agents whose peer is unreachable or untrusted.
`thread` is the saved open thread or `null` for Main. Entries saved before `at`
existed are ignored here.

`GET /api/me/agent-focus?agentId=<id>` returns `{ thread }`. It picks the conversation
with the newest assistant reply newer than both the agent's read mark and the
caller's baseline. Candidates are Main and the caller's open threads. When
there is no unseen reply, it returns the saved open thread or `null` for Main.
The lookup can initialize the baseline. The read mark advances through
`PUT /api/me/agent-read`.

Both routes support local and linked agents. The owning gateway requires Durable
mode and a visible agent. Multi-user gateways require authentication.
The sidebar looks up focus when switching agents. Explicit conversation links
open their target directly.

For trusted link requests, `GET /api/me/agent-focus?agentId=<id>&local=1` returns
the saved open thread or `null`, along with `replies: { main, threads }`.
The owning gateway accepts the loopback relay guard or, through a reverse proxy,
a bearer verified by multi-user authentication without `Origin`, `Sec-Fetch-Site`,
or a cookie.
`main` is the latest Main reply time in epoch milliseconds and `threads` maps
open thread IDs to their latest reply times. A conversation with no reply has
time `0`. The calling gateway uses its own read mark for the qualified ID to
choose the tab. If the peer is unavailable or omits `replies`, the calling gateway
returns `{ thread: null }`.

### Chat

The WebSocket `send` message and `POST /api/agents/:id/messages` accept
`clientSendId`, a client-generated id of up to 128 ASCII letters, digits,
underscores or hyphens. Reuse that id to retry a composed send and mint a fresh
id for each new send. It deduplicates admission within the caller's Durable
Main, including after a gateway restart.

With Durable mode off, `GET /api/agents/:id/history?sessionId=durable-main` or
`sessionId=thread:<id>` reads the caller's own Durable Main or private thread in
the legacy message shape, read-only, and `GET /api/agents/sessions` lists them as
rows with `readOnly: true`. Agents and users without a Durable store get no rows
and no store is created. A send to `durable-main` returns 409, a send to `thread:<id>` returns 404,
and a WebSocket send gets `send_rejected`. Such a send never becomes a legacy
session.

With Durable mode on, send, history, and subscribe select the caller's Main
for active non-sandboxed agents when `sessionId` is absent or equals
`durable-main`. Logical keys such as `main` and `web-*` all resolve to that
Main. An explicit legacy session id uses the legacy runner. Ordinary sends
without a `clientSendId` also use the legacy runner. Main rejects project and
desktop turn IDs. Main sends on either transport and HTTP private thread sends accept an `attachments` array
with the `path`, `mimeType`, `filename` and `size` fields returned by
`/api/media/upload`. Only `path` and `mimeType` are required. The feed shows
the filenames, and the model receives images, extracted document text, or file
paths. Uploads have a 25 MB limit.

Both the agent list and agent detail include `durable: true` when Durable mode applies
to that agent for the caller. Otherwise it omits the field.
Durable HTTP sends return `202` with `{ status: "accepted", submissionId, inTurn? }`
after admission. A retry with the same `clientSendId` returns the same ID.
Each successful WebSocket send receives `{ type: "admitted", inTurn? }`.
The optional `inTurn` is the busy-turn admission decision (`steer`, `queue`, or
`interrupt`). Idle and duplicate admissions omit it.
Admission errors return an error status with `{ error }`. Read replies and
model failure notices in the feed. A linked agent route whose gateway sends no
response headers within 30 seconds returns `504 remote_timeout` with
`Retry-After: 5`. Connection failures return `502 gateway_offline`.
The socket receives ordered public `text` across tool
rounds, then `done` or `error`. Main send refusals carry `code: "send_rejected"`
and a readable `userMessage`. If a provider retry replaces text the socket
already sent, the send ends with `error` and history shows the stored reply.
A Main WebSocket subscription receives the owner's `active_turn` snapshots
and `history_updated` events for Main and their threads. Main events carry
`sessionId: "durable-main"` and thread events carry `sessionId: "thread:<id>"`.
The initial active snapshot covers Main. Clients get a thread's initial live
state from its HTTP feed and refresh it on matching events. `subscribeFeed`
still streams Main's feed.
An interrupted WebSocket send settles with `meta.aborted: true`.

The history route serves the existing simple or full view, paging, and active
turn fields. The synthetic id is identical across accounts and resolves using
the authenticated caller. Sidebar, search, compact, delete and share routes
continue to use legacy sessions.

Full history includes captured view references on tool calls and results. The
existing `POST /api/agents/:agentId/sessions/:sessionId/mcp-apps/:toolCallId/:operation`
route accepts `durable-main` when Durable mode applies and reads the
caller’s record. An unknown record or a record owned by another user returns
404.

### Stop

`POST /api/agents/:id/stop` stops the current run in the caller's Durable Main.
Send `{ "runId": "<observed id>" }` to bind the stop to a specific run, or omit
the id to stop whichever run is current. Both outcomes return HTTP 200.
`{ "status": "stopped" }` confirms the abort. `{ "status": "already_finished" }`
means Main was idle or the supplied id no longer matched. The route returns
403 when the caller lacks access and 404 for unknown or non-Durable agents.
Queued sends kept by the abort start immediately afterward. If the gateway
restarts before they start, it resumes them for callers with Durable Main access.

Main also accepts trimmed `/stop` and `/abort` as unbound stop commands, including
sends without a `clientSendId`. The HTTP send returns the same stop result.
WebSocket sends return `done` with `meta.stopStatus` set to `stopped` or
`already_finished`, or an `error` with message `Forbidden` when access is denied.
The model and the transcript receive neither command.

### Memory

`GET /api/agents/:id/memory` reads the authenticated caller's memory for the
agent. The feed access check applies. Denied callers receive 403 and
ineligible agents return 404. An empty memory returns 200 with empty lists.

- `topics` entries contain `id`, `kind` (`open`, `decision`, or `digest`),
  `title`, `note`, `refs`, and `updatedAt`. Resolvable references contain
  `id`, `role`, `sender` when present, `timestamp`, and a clipped `text` quote
  from the caller's public Main feed. The newest resolved reference supplies
  `updatedAt`, or `null` when none resolve. A thread digest also has `threadId`.
- `plan` contains `goals`, `nextSteps`, and `updatedAt`.
- `gauge` contains `inputTokens` from the active context since the latest
  seam and `ceilingTokens` from the Main model's compaction ceiling, or
  `null` when the ceiling is unavailable.

`POST /api/agents/:id/memory/topics/:topicId/drop` takes a JSON body with the
displayed `title` and removes a matching open loop from the caller's memory.
It returns 204 on success, 409 when the ID is missing or the title has changed,
and 400 when the matching topic is a decision or summary. Send
`Content-Type: application/json` to avoid a 415 response. The same access and
eligibility checks apply as for the read route.

A dashboard's `chatHref` for a caller with access to an eligible Durable
agent is `/chat/<agentId>?dashboard=<id>`. This opens Main alongside the
dashboard, including for legacy dashboards. The legacy session and new-chat
links still apply when Durable mode is off or the agent is ineligible.

### Feed

When Durable mode applies, `/api/agents/:id/feed` exposes the caller's Main.
IDs take the form `m_<entry id>` and remain stable across gateway restarts and
context resets. An assistant item groups consecutive answer and tool rounds.

User items carry a `sender` and a `surface` of `web`, `slack`, `mattermost`,
`webhook`, or `job`. Main shows closed-thread notes, background results, and
subagent reports as `role: "event"` items. Private threads also show subagent
reports. The event's `text` contains only the outcome. Web feed search and
thread previews ignore subagent events. Agent session history, memory, and
compaction retain the original subagent report as a user message.

| Event kind | Fields in addition to `id`, `role`, `timestamp`, and `text` |
| --- | --- |
| `thread-closed` | `title`, optional `closeKey`, optional `surface` (`web`, `slack`, `mattermost`, or `discord`), optional `group`, optional `threadId` |
| `background` | `name`, `surface` (`job` or `webhook`), `status` (`done`, `unanswered`, or `aborted`), `run` |
| `subagent` | `label`, `run`, `status` (`done`, `error`, or `interrupted`), optional `error`, optional `instruction` |

A closed-thread event does not split an answer. The feed shows only the latest
close per `closeKey`. This key stays the same when the thread closes again,
even if `threadId` is absent. For old notes, the server reads the original
request ID. A legacy note for a known thread with no user turn of its own
is hidden. If the server cannot recover the thread identity, it omits
`closeKey` and keeps the row separate.
If `threadId` is present, the caller can reopen the thread with
`POST /api/agents/:id/threads/:threadId/reopen`. The web shows Reopen only if the current thread list contains that ID as closed.

Use the background event's `run` field as the key in `run=<key>` on a window
or message detail request. The run owner must have Durable feed access on the
agent that owns the run. A missing or foreign key returns 404. Do not combine
`run` with `thread`. Team-run feeds keep digests as user items with a
`run` key (see Team runs). Run windows also return
`run: { name, surface, startedAt, status? }`. The status is absent until the
run settles.

A subagent event starts a new answer group. Its `text` contains the report
output with a trailing standalone `DONE` line removed. Its `run` is the
subagent run ID used by `mage subagents status` and `mage subagents logs`.

Assistant items with channel delivery include `deliveries`, an array of
`{ surface, state }` entries. A delivery is `pending` while queued or sending,
`sent` after a channel receipt, or `uncertain` when the post could not be
confirmed. Delivery changes appear in live feed frames.

Assistant items and the current `live` state can include a `plan` object
with `steps` (1–20 entries with `id`, `text`, `status`, and an optional
one-line `note` of 1–200 characters) and an optional one-line `explanation`.
Step status is `pending`, `in_progress`, `completed`, or `attention`.
The agent writes the note and status. Slack and Mattermost render an attention
step as `- [ ] text (needs attention)` and indent the note two spaces on the next line. The latest checklist replaces the previous one in the answer
group. It can arrive before any live text and stays on the assistant item
after the turn ends and across reloads and restarts. Its tool calls are
hidden from the activity trace and tool count.

An interrupted top-level tool produces one localized `role: "failure"` item
with `kind: "tool_interrupted"` after its round's tool results. It appears in
feed windows, watch updates, and compatibility history. The notice persists
across reloads and restarts and contains no tool arguments or output. Nested
calls inside replay-safe Code Mode do not produce a notice.

Native Main compaction adds a `role: "seam"` item with its own stable `id`,
`timestamp`, label `text`, and `reason` (`threshold`, `overflow`, or `manual`).
`carried.firstKept` gives the first retained entry ID and `carried.indexed` is
the number of older requests in the model's summary. All earlier feed items
remain pageable. A mid-run seam appears immediately before the grouped
assistant item for rounds after compaction. Earlier rounds keep their original
assistant item. The summary stays in model context.

| Request | Result |
| --- | --- |
| `GET /api/agents/:id/feed?limit=50` | Latest items in feed order with `hasBefore`, `hasAfter`, and the current `live` state. |
| `GET /api/agents/:id/feed?before=<id>` | Items immediately before the anchor. |
| `GET /api/agents/:id/feed?after=<id>` | Items immediately after the anchor. |
| `GET /api/agents/:id/feed?around=<id>` | Items around and including the anchor. |
| `GET /api/agents/:id/feed/search?q=<text>&limit=20` | Case-insensitive matches in public user and assistant text, newest first. |
| `GET /api/agents/:id/feed/messages/:messageId` | An assistant item's ordered parts, public reasoning, tool calls and results. |

Detail `parts` follow stored block order. Each part is a `thinking` block
with `thinking` text, a `text` block with its own `timestamp`, or a `tool`
block with a `call` including its status and result. The flat `reasoning`
and `toolCalls` fields are still available.

- A Durable assistant item has optional `hasTrace: true` when its public detail
  contains thinking or a tool call. Use it to load detail even when
  `toolCallCount` is zero. The feed window and search omit thought text.
- Thinking parts may have `startedAt` and `endedAt` in epoch milliseconds,
  live and in detail. An open or interrupted thought can lack an end time.
  Legacy thoughts can lack both times.
- Settled Code Mode children appear in creation order after their parent,
  including calls without a view. They keep the live ID and
  `parentToolCallId`. Detail includes available times and may include a
  successful text result capped at 2,000 characters plus an ellipsis. Failed
  children omit the preview. The child call owns its optional `view`. Live
  nested rows omit times and results, and legacy rows may lack those fields.
- A classified CLI call interrupted by Stop has `stopped: true`,
  `status: "error"` and `isError: true`, with no result or end time. Calls
  that finished before Stop keep their results and status under the stopped
  item. The item and its tool count survive reload even when Stop happened
  before the first saved partial.

Windows accept limits from 1 through 200 and one selector. Search accepts limits
from 1 through 50. Invalid limits or multiple selectors return 400. A missing or
out-of-scope anchor, or a detail request for a user message, failure notice, or seam,
returns 404. A superseded close in this feed still anchors `before` and
`after`, but is not returned as an item and does not anchor `around`.
Before the first send the caller's tail and search are empty.
Search and compatibility history omit seams and events. In compatibility history,
`activeContextUsage` counts input and cache tokens from the latest assistant
usage after the most recent seam. It reports zero until that usage is available.

Send `subscribeFeed` on `/ws` with the agent ID and optional window limit.
Each subscription starts at sequence 1 with a `feed_snapshot`. A snapshot
replaces the client window. For a `feed_delta`, update or append the listed
items by ID and then discard all items before `dropBefore` when present.
Both frames carry the latest `hasBefore` and `live` values and may include seams.
User items admitted as a steer or interrupt include that `inTurn` value in live
feed updates and history. Queued and idle sends omit it.
A frame can include `revokedCloseKeys`, the close keys of deleted threads.
Remove Reopen from matching cached rows without adding any rows to the tail.
Reconnects, changes coalesced during a pending send, and feed reorderings
receive a fresh snapshot.
While a run is live, `live.runId` and the compatibility `active_turn.runId`
carry its opaque stop id when available. The id stays stable through steers,
tool rounds, and after-run work. A kept-input run started by a stop receives
a different id. Idle feed windows have `live: null`.
If account or agent access is revoked or Durable mode is turned off, the
gateway ends the subscription with `feed_end`. Send `unsubscribeFeed` to stop
receiving updates.

Code Mode file and MCP views retain their nested call IDs in live and full
history. URL-encode the entire call ID in the MCP Apps route, including any
slashes. When Durable mode applies, either `main` or `durable-main` selects the
caller's Main in that route.

### Team runs

On a multi-user gateway, `admin` and `superadmin` callers with agent access can
read the agent's Durable team webhooks and jobs, regardless of their personal
Durable preference. Other roles receive 403 `{ "error": "forbidden" }`.
Single-user gateways, ineligible agents, and unknown run keys return 404.

| Request | Result |
| --- | --- |
| `GET /api/agents/:id/team-runs` | `{ parents: [...] }` with `key`, `kind` (`webhook` or `job`), `name`, `lastActivityAt`, and the latest 20 `children`. Each child has `key`, `status` (`running`, `completed`, `failed`, or `stopped`), and `time`. Times use Unix milliseconds. `lastActivityAt` is null before any run is admitted. |
| `GET /api/agents/:id/team-runs/feed?run=<key>` | Feed window for a parent or child. The `limit`, `before`, `after`, and `around` parameters match the feed API above. |
| `GET /api/agents/:id/team-runs/messages/:messageId?run=<key>` | An assistant item's public reasoning, tool calls and results. |

Parent keys are `hook:<route name>` and `teamjob:<job id>`. The parent feed
contains a passive digest per settled run. Each digest carries a `run` key
that can open the child transcript, including runs older than the latest 20.
Pass that key as a URL-encoded query value. Team histories are read-only and
have no entries in personal feeds, threads, search, or memory.

## Durable threads

Threads are private to the caller and their agent. Enable Durable mode for
the account to use these routes. In single-user mode the caller is `local`.
An unavailable agent or disabled Durable mode returns 404.

| Request | Body | Success |
| --- | --- | --- |
| `POST /api/agents/:id/threads` | Optional `{ messageId?, title?, dashboardId? }` | 201 with the new thread |
| `GET /api/agents/:id/threads` | | 200 with open and closed threads, newest activity first |
| `POST /api/agents/:id/threads/order` | `{ ids: string[] }` in tab order | 204 with an empty body |
| `POST /api/agents/:id/threads/:threadId/close` | `{ generation }` | 200 with the thread description (`closed: true`) |
| `POST /api/agents/:id/threads/:threadId/reopen` | | 200 with the open thread |
| `POST /api/agents/:id/threads/:threadId/rename` | `{ title }` | 200 with the thread description |
| `DELETE /api/agents/:id/threads/:threadId` | | 204 with an empty body |

Each response row has `id`, `title`, `preview`, `createdAt`, `lastActivityAt`, `order`,
`closed`, `generation`, and optional `dashboardId` and `forkedFrom`. Dates are
Unix milliseconds. A stored title wins: a rename, or the generated title that
lands after the first exchange. Until then the title comes from the first new
user message (up to 80 characters), then `New thread`; a fork never borrows
the forked message as its title. Rename keeps the first line of `title`, trimmed
to 80 characters. It returns 400 for a blank title or for Main, and 404 for a
thread the caller does not own. A renamed title is never replaced by the
generated one, even if generation was already running. The preview
comes from the latest new message (up to 120 characters), then the forked
message, then an empty string. Activity starts at creation and follows the
latest new message. `dashboardId` is a caller-provided string of 1–128
characters and survives archiving and reopening.

The gateway saves the caller's open-tab order for each agent, including linked
agents on their owning gateway. Display open tabs in ascending `order`, with
Main pinned first. Older threads default to `createdAt`. Create and reopen
append at the right. Exclude Main from the reorder request. Unknown, closed
and other callers' IDs are ignored. Open threads omitted from the request keep
their order values.

Create an empty thread with no `messageId`. Supply a public `m_<n>` ID from
the caller's Main to inherit history through that user message or the whole
settled assistant answer. A missing or inaccessible message returns 404
`Message not found`. An unsettled assistant answer returns 409
`Message is still running`. The first send places a snapshot of available
agent memory in model context before the new input.

Close requires the current generation. It starts at 1 and advances once per
successful reopening. Retrying a close for an archived thread at the same
generation completes any pending effects and returns the same description. A mismatched generation
returns 409 `Stale generation`. A live turn returns 409
`Stop the thread before closing it`. Closing `main` or `durable-main` returns
400 `Main cannot be closed`. Missing and other users' threads return 404
`Thread not found`. Closing a thread with no user turn of its own soft-deletes
it. Inherited turns do not count. The thread leaves the list without writing a
Memory digest or Main note, and subsequent requests by ID return 404. Each
close of a thread with its own user turns replaces the thread's Memory digest
and stores one model-visible note per generation, using only
the thread's own turns for its conclusion. Main shows only the latest close
row for that thread. Reopening finishes pending close effects and preserves
the digest. Reopening an already open thread returns its current generation.

Delete requires a closed thread and returns 409 `Close the thread before deleting it`
for an open thread. Deleting `main` or `durable-main` returns 400
`Main cannot be deleted`. Deleted threads are excluded from results and return
404 `Thread not found` on later requests by ID, including a repeated delete.
The gateway retains the stored conversation and Memory digest.

Send with `POST /api/agents/:id/messages` and
`{ "sessionId": "thread:<threadId>", "clientSendId": "<client id>", "message": "<text>" }`.
The response is the same `202` admission acknowledgement as Durable Main.
Sending to an archived thread returns 409 `Thread is closed`. Read both open and archived
threads by adding `?thread=<threadId>` to the feed, feed search, or message detail
route. Forked messages keep their original IDs. Stop a running thread with
`POST /api/agents/:id/stop` and `{ threadId, runId? }`, or send `/stop` or
`/abort` with the thread's `sessionId`. Thread chat uses HTTP. Main keeps its
own WebSocket events, compatibility history, and channel delivery.

## Durable legacy chats

Both routes use the authenticated caller's canonical JSONL history for the
requested agent. URL-encode `:sessionId`, including any `#` or `%`. Both routes
accept archived chats by ID, read the file without backfilling from Pi, and
leave legacy files untouched.

| Request | Success |
| --- | --- |
| `GET /api/agents/:id/legacy-sessions/:sessionId` | 200 with `{ agentId, sessionId, title, archived, messages }` |
| `POST /api/agents/:id/legacy-sessions/:sessionId/continue` | 201 with the new [private thread](#durable-threads) |

The GET returns the full persisted `FullHistoryMessage[]` in transcript order
and a boolean `archived` flag. The POST takes no body and creates a thread whose
first model request includes a handoff with the legacy transcript and available
agent memory. The handoff points to `legacy_history` to recover older messages
and includes the archive flag when needed.

An unsafe session ID returns 400. Missing or foreign sessions and agents
unavailable in Durable mode return 404. Agent access denial returns 403.

## Artifacts

`GET /api/artifacts` lists captured agent files, external MCP App views, and accessible live room files newest first. Multi-user requests use the caller's own captures and current agent and room access. Dashboard and extension-frame views are excluded.

- `agentId` limits the list to one accessible agent and skips room files.
- `kind` accepts `file`, `app`, or `room-file`. `roomId` scopes the list to one accessible live room.
- `q` matches title, filename, app server or tool, or a stored thread title, case-insensitively.
- `limit` defaults to 50 and accepts 1 through 200. Pass `nextCursor` as `cursor` with the same filters to read the next page.

The response contains `items`, matching `total` before pagination, `agentTotal` before kind, room, and search filters, and `nextCursor` (null on the last page). On a linked gateway use `/api/relay/gateways/:name/api/artifacts`.

## Rooms

A room uses the owner's chat project ID. Create a room directly to list it
before the first message, or open a room for an existing project as its owner.
The `/api/chat-projects` routes require project ownership. Room routes use the
effective room role. Single-user mode uses `local` as the owner. Rooms are
available independently of the Durable mode preference.

| Request | Body | Success (200) |
| --- | --- | --- |
| `GET /api/rooms` | | `{ items: [{ id, name, role, ownerUserId, archived, pinned, unread, working }] }`. Lists live rooms only. `?archived=1` lists only archived rooms, each with `archivedAt` (ms). |
| `POST /api/rooms` | `{ name, agentIds? }` | `{ id, name, role, ownerUserId, archived }` (201) |
| `GET /api/rooms/borrowable-agents` | | `{ items: [{ id, name, description?, avatar? }] }` for the caller's connected lending gateways. A stored image avatar is a URL to `borrowable-avatar`, never image bytes. |
| `GET /api/rooms/borrowable-avatar?agent=<id>@<gateway>&v=<version>` | | The lent agent's image, fetched from the lender over the link (`Cache-Control: private, max-age=3600`). Only for the user who owns the link. 404 with `no-store` when the lender is offline or the file is unusable. |
| `GET /api/rooms/recipients` | | `{ users: [{ id, name, email, image }] }` |
| `GET /api/rooms/:roomId` | | `{ id, name, role, ownerUserId, archived, owner, shares, people, agents }` |
| `GET /api/rooms/:roomId/agent-avatar?agent=<id>@<gateway>&v=<version>` | | A borrowed member's image, for any reader of the room. Same response as `borrowable-avatar`. |
| `DELETE /api/rooms/:roomId` | | `{ ok: true }` |
| `PATCH /api/rooms/:roomId/sharing` | `{ shares }` | `{ shares }` |
| `GET /api/rooms/:roomId/{instructions,notes}` | | `{ text }` |
| `PUT /api/rooms/:roomId/{instructions,notes}` | `{ text }` | `{ text }` |
| `PUT\|DELETE /api/rooms/:roomId/pin` | | `{ ok: true, pinned }` |
| `PUT\|DELETE /api/rooms/:roomId/archive` | | `{ ok: true, archived }`. Owner only. The archive is shared by all members: the room leaves every member's list but keeps its history, pins and read marks. |
| `PUT /api/rooms/:roomId/read` | `{ seq }` | `{ ok: true }` |
| `GET /api/rooms/:roomId/files` | | `{ items: [...] }` with file metadata and an `extracted` boolean |
| `GET /api/rooms/:roomId/files/:fileId` | | Original file bytes as an attachment |
| `POST /api/rooms/:roomId/files` | Multipart `file` | File metadata (201) |
| `DELETE /api/rooms/:roomId/files/:fileId` | | `{ ok: true }` |
| `POST /api/rooms/:roomId/members` | `{ userId, mode? }` | `{ ok: true }` |
| `DELETE /api/rooms/:roomId/members/:userId` | | `{ ok: true }` |
| `POST /api/rooms/:roomId/agents` | `{ agentId }` | `{ ok: true }` |
| `DELETE /api/rooms/:roomId/agents/:agentId` | | `{ ok: true }` |
| `POST /api/rooms/:roomId/agents/:agentId/stop` | Optional `{ runId }` | `{ status: "stopped" \| "already_finished" }` |
| `GET /api/rooms/:roomId/agents/:agentId/run` | | `{ runId, items, live }` |
| `GET /api/rooms/:roomId/channels` | | `{ items: ChannelBinding[] }` |
| `PUT /api/rooms/:roomId/channels` | `{ surface, workspace, channelId }` | `ChannelBinding` |
| `DELETE /api/rooms/:roomId/channels/:bindingId` | | `{ ok: true }` |
| `POST /api/rooms/:roomId/messages` | `{ clientSendId, message }` | `{ id, seq, duplicate }`. An archived room answers 409 `Room is archived`, and ignores channel mentions and thread messages the same way. Runs already in flight may still add their reply. |
| `DELETE /api/rooms/:roomId/messages/:messageId/mentions/:agentId` | | `{ ok: true }` |
| `GET /api/rooms/:roomId/feed` | | `FeedWindow` |
| `GET /api/rooms/:roomId/feed/messages/:messageId` | | `FeedDetail` |
| `POST /api/rooms/:roomId/threads` | Optional `{ messageId }` | Thread description (201) |
| `GET /api/rooms/:roomId/threads` | | `{ items: ThreadDescription[] }` |
| `GET /api/rooms/:roomId/threads/:threadId/feed` | | `FeedWindow` |
| `GET /api/rooms/:roomId/threads/:threadId/feed/messages/:messageId` | | `FeedDetail` |
| `POST /api/rooms/:roomId/threads/:threadId/messages` | `{ clientSendId, message }` | `{ id, seq, duplicate }` |
| `POST /api/rooms/:roomId/threads/:threadId/close` | `{ generation }` | Thread description |
| `POST /api/rooms/:roomId/threads/:threadId/reopen` | | Thread description |
| `POST /api/rooms/:roomId/threads/:threadId/agents/:agentId/stop` | Optional `{ runId }` | `{ status: "stopped" \| "already_finished" }` |
| `GET /api/rooms/:roomId/threads/:threadId/agents/:agentId/run` | | `{ runId, items, live }` |
| `DELETE /api/rooms/:roomId/threads/:threadId/messages/:messageId/mentions/:agentId` | | `{ ok: true }` |

Lists include owned rooms, explicit shares and general-access rooms. The room
owner has the `owner` role. Everyone else uses the higher of their explicit share
and the general-access share. General access applies to eligible platform users.
A `read` member can read, send messages, mention agents, and manage shared files.
A `write` member can also edit instructions and notes. Sharing, agent registration,
channel management and deletion require `owner`. Missing or inaccessible rooms
return 404. An accessible route that requires a higher role returns 403.

Shares have shape `{ kind: "user", id, mode }` or `{ kind: "all", mode }`, where
`mode` is `read` or `write`. PATCH replaces the whole list. Extra fields,
duplicate shares, and users outside the eligible recipients list return 400
`invalid_shares`. Recipients use the dashboard picker and are empty in single-user
mode. Detail includes an `owner` with `id` and `name`, `people` with `id`, `name`
and nullable `image` for the owner and explicit recipients, and `agents` with
`id` and `name` for registered agents. The `all` share appears only in `shares`.

The members POST defaults to `read` and existing members migrate to `read`.
Owners can remove explicit members. A member can leave by deleting their own
explicit share. Owners and members with general access alone receive 400 when
they try to leave. Adding an ineligible user returns 400.

Room names use 1–200 characters after trimming. Creation with an inaccessible
or duplicate agent ID returns 400 and creates nothing. Room deletion also
deletes the project and withdraws agent work. An owner can remove a registered
agent after losing access to it.

Create and add-agent requests accept borrowed IDs returned by `borrowable-agents`,
such as `scout@workstation`. Use `@scout` in message text. Detail includes
`borrowed: true` and the lender's `description` and `avatar` (when sent) on these agents and lists them after their home gateway is
ready. When either agent is borrowed, equal mention IDs ignoring case return
409. This check also includes agents whose gateways are offline. An unavailable
agent on create or add returns 400.
When all joined agents are unavailable, detail includes `hasAgents: true` so
members can continue writing room context.

Stopping a run, cancelling a mention, and fetching a live run return 409 with
`{"error":"Agent's gateway is offline"}` while that agent is unavailable.
Message details still return the stored answer even when its trace is
unavailable. The host keeps room files and notes.

Pins and read marks are per user on the room's gateway. The first list that
includes a room initializes the read mark to its latest sequence. Read marks
only advance. `working` is true while any room agent has a run. `unread` is true
when another author has sent a message after the read mark and the room is idle.

Each new room run reads the shared instructions and the last 4,000 characters
of notes. A running turn keeps the text it started with. The append tools
`room_notes_append` and `project_notes_append` write plain-text bullets in
`- [Dec 1 · Ray] text` format with an English month and day and the agent's
display name. Older bullets can also use `- [2026-12-01] text` without an author.

A channel binding includes `id`, `roomId`, `surface` (`slack`, `mattermost` or `discord`),
`workspace` (Slack team ID, Mattermost server URL or Discord guild ID), `channelId`, `boundBy`,
and `createdAt` (epoch milliseconds). Members can list bindings. Only the
owner can create or delete them. Binding the same channel again returns
the existing binding. A channel in another room returns 409. An invalid
or unverified channel returns 400. Removing a missing binding returns 404.
Removing a room deletes its bindings.

File routes check current room membership on each request. Missing rooms,
inaccessible rooms, and missing or invalid file IDs return 404. Uploads share
the project MIME allow-list, text extraction, and 25 MB limit (413 above the
limit). Downloads use the stored MIME type, an attachment filename, and
`X-Content-Type-Options: nosniff`. Changes appear in the owner's project file
list and in the next room round's file context.

Sends accept a string message and a client ID of 1–128 letters, digits, dashes
or underscores. Attachments and stop commands are unsupported. Reusing a
client ID in the same room as the same author returns the original ID and
sequence with `duplicate: true`.

Mention a registered agent with `@<agentId>`. A word character immediately
before the `@` prevents a match. Letters, digits, underscores and hyphens
belong to the ID, so `@scout.notes` mentions `scout`. Matching ignores case
unless registered IDs differ only by case, in which case the spelling must
match exactly. Only members can start runs from the web room feed. [Bound channels](channels.md#channels-bound-to-rooms) accept platform bot mentions.
Untagged messages contribute context in room order, including during a turn.
Added agents receive a handoff of earlier room history and begin to see new
messages. Removing an agent withdraws its queued room inputs and aborts its run.
Room turns use Durable for active, non-sandboxed agents regardless of account
preferences.

The run starter or room owner can stop a run. Channel-origin runs can be stopped
by the room owner. Supply the `runId` from `roomRuns` to target a specific run
or use an empty request for the current one. An absent or different active run
returns `already_finished` before checking who started it. Stopping another
member's active run returns 403. An invalid body or empty `runId` returns 400.
A missing registration or inaccessible room returns 404. Kept mentions start
a continuation after stop. Kept unmentioned context waits for the next mention.

The mention author or room owner can cancel a `received` mention. The message
stays in room context. Cancelling an admitted queued batch ends all its mentions.
A working or terminal mention returns 409. An absent mention returns 404.

Any member can inspect the working run via `GET .../run`. Its `items` contain
the finished assistant rounds and their public reasoning, tool calls and
results. `live` contains the current round as `FeedLive`. The route returns
404 after the run ends.

Feed windows are ordered by increasing sequence. The default limit is 50 and the
allowed range is 1–200. Supply at most one of `before`, `after`, or `around`
with an `r_<seq>` anchor. A missing anchor or detail ID returns 404. All items
have `id`, `text`, and `timestamp` (Unix milliseconds). Member messages have
`role: "user"`, the display name in `sender`, the author ID in `senderId`, and
`surface: "web"`. An item can include `mentions: [{ agentId, state, replyId? }]`.
`received` means queued or waiting for delivery. `working` means placed in a run.
`replied` includes the public answer ID. `ended` covers stop, failure, cancellation
and agent removal. Public agent answers appear once with `role: "assistant"`,
the agent name in `sender`, `toolCallCount` (the answer's tool calls, 0 for
answers stored before it was recorded), and optional `replyTo` with
the IDs of mention messages they answer. Thread digests have `role: "user"` and
`sender: "Thread digest"`. Window `live` is null. The room-only `roomRuns`
array contains `{ agentId, messageId, runId, startedBy: { id, name } }` for each working agent.
`messageId` is the `r_<seq>` ID of the first mention in that run's inputs.
The array is empty when the room has no active runs. `roomQueued` contains
`{ agentId, messageId }` for every received mention across the entire room.

Agent message detail keeps the room message ID, timestamp, and text, and includes
the answer's public `reasoning` and `toolCalls`, including public results. A placed
steer begins a new answer group, matching the Main feed. Member messages,
thread digests, and answers whose Durable trace is unavailable return empty
trace arrays.

### Room threads

A room thread is a side conversation inside one room. Every member who can see the room
sees every thread, and a `read` ("Can chat") member can start, post to, close and reopen
one. Outsiders get 404 on every thread route. An unknown `threadId` returns 404
`Thread not found`. A thread is a scope of the room log with its own message order, not a
personal Durable thread: it never appears in `GET /api/agents/:id/threads`, in Main, in
search, in agent activity or in Memory.

`POST /api/rooms/:roomId/threads` opens an empty thread. With `{ messageId }` it opens the
thread from that room message, and an ID that is not a message of the room log returns 404
`Message not found`. Thread descriptions have shape
`{ id, title, preview, createdAt, lastActivityAt, closed, generation, startedBy: { id, name }, working, replyCount, participants, workingAgents, lastReplyAt?, fork? }`.
The title is the first line of the first message, at most 80 characters. A thread opened
from a message takes the first line of that message. It is `New thread` until the first
message. `preview` is the first line of the last message, at most 120 characters, and
falls back to the fork message. `fork` is `{ messageId, authorName, text }` with the text
capped at 500 characters. `replyCount` counts the thread's own messages from people and
agents, not the fork source, and is 0 before the first reply. `participants` is up to three
distinct authors, newest message first, as `{ id, name, kind: "user" | "agent" }`.
`workingAgents` is `{ id, name }` for each agent with a live run in the thread, and is empty
when `working` is false. `lastReplyAt` is the time of the last message and is absent before
the first one. `lastActivityAt` also moves on `reopen` and on a close by the sweeper, so use
`lastReplyAt` for "last reply". The thread feed holds only the thread's own messages, with IDs
such as `t_1` that are unique inside the thread. The list returns open and closed threads,
newest activity first.

Message bodies follow the room message rules (no attachments, no stop command). Agents
run in a thread only when a member @mentions them, with the same room scope as in the
room, and answer in the thread. A thread conversation starts with the room up to the
position where the thread branched: the selected message, or the end of the room log when
the thread was created. Later room messages do not reach it. Mention states, `roomRuns`
and `roomQueued`, stop, cancel and the run trace follow the room rules, with the thread's
runs and queue. Agents from linked gateways run in threads like local ones: the room's host
keeps the thread and the agent's own gateway runs it, so the answer shows in the thread feed
and not in the room feed.

After 24 hours without a message, or when a member closes it, a thread writes one digest
row into the room log: `[thread "<title>" closed] <first line of the last agent answer, or
no conclusion>`. It writes nothing anywhere else, and a thread with no message closes
without a row. `close` needs the current `generation`. A retry for an already closed
generation succeeds, and a stale generation returns 409. `close` returns 409 `Stop the
thread's runs before closing it` while a run is live or a mention is queued. A message to a
closed thread, or `reopen`, opens it again with the next `generation` and restarts the
24 hour clock. The next close writes a new digest. `working` on `GET /api/rooms` is true
when an agent runs in any thread of the room, but a thread message never sets `unread`.

Send `{ "type": "subscribeRoomFeed", "roomId": "orchard", "limit": 50 }` to
`/ws`. The subscription uses the same snapshot and delta rules as the agent
feed, with `roomId` as the feed identifier. Snapshots and deltas carry the
current `roomRuns` and `roomQueued` arrays, including when only status changes. Subscribing
replaces the current feed subscription. Send `unsubscribeFeed` to stop. An inaccessible room returns
a WebSocket `error`. Losing effective access through share changes, leaving,
or room deletion ends the watch with `feed_end` and `reason: "forbidden"`.
A role change that preserves access keeps the watch open. Add `"threadId"` to watch a
room thread. Its snapshots, deltas and `feed_end` frames carry `roomId` and `threadId`,
and frames of the room carry no `threadId`, so a late frame of one feed never updates or
ends another. An unknown thread returns a WebSocket `error`. See
[linked room transport](relay-configuration.md#rooms-on-linked-gateways).

## Authentication

Single-user mode has no Mage user boundary; keep it private. Multi-user extension guards `/api/*` and `/ws` using Better Auth cookie session or bearer API key. Both resolve same request auth context and agent/team access checks.

```bash
curl -H "Authorization: Bearer $MAGE_TOKEN" \
  https://host.example/api/agents
```

Webhook URL secret and internal tool token are separate authentication mechanisms.

## Media

Inbound upload is capped server-side and MIME allowlisted. Gateway stores managed files beneath `$MAGE_HOME/media`; access is subject to auth ownership in multi-user mode. Outbound agent files are registered before download.

## Settings audit

`GET /api/audit/settings` lists settings changes for admins and superadmins.
In single-user mode the local owner may read it. Other multi-user members receive
`403`. Optional query filters: `agentId`, `actorUserId`, `action`, `since`, `until`,
`limit` (default 100, maximum 500), and `cursor` (the prior response's
`nextCursor`). Dates are ISO timestamps; invalid dates, limits, or cursors return
`400`.

The response is `{ entries: [...], nextCursor: string | null }`, ordered newest
first. Entries include `id`, `createdAt`, actor user/email, impersonator ID,
action, agent, target type/ID, scope, and `changes`. Non-secret changes include
`field`, `before` and/or `after`; secret changes include only `field` and
`secret: "set" | "removed"`. Environment references in non-secret fields remain
references, never resolved environment values.

The gateway creates `$MAGE_HOME/audit.db` lazily on the first effective settings
change, independently of multi-user `auth.db`. Rows are retained indefinitely.
Audit write failures warn and allow the settings change to succeed. Direct edits
to agent YAML on disk are outside the audit; the audit covers extension settings,
credential removal, OAuth connections, scheduler credential modes, and admin
user/team/membership/assignment/fork changes. Extensions may append events using
optional `ctx.audit?.record(entry)`; secret fields must use markers rather than
values. Empty change arrays write no row.
