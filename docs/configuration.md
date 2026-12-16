# Configuration

Mage uses v3 configuration: instance settings live in `$MAGE_HOME/mage.json`, and each agent has its own workspace containing `agent.yaml`.

## Paths and discovery

`MAGE_HOME` defaults to `~/.mage`. `mage.json` is required and is not created automatically.

```json
{
  "version": 3,
  "agents": ["agents/*"],
  "sessions": { "idleMinutes": 360 },
  "gateway": { "bind": "loopback", "port": 4000 },
  "ui": { "enabled": true, "bind": "loopback", "port": 3000 },
  "extensions": {}
}
```

Agent entries may be exact directories or glob patterns relative to config file. Every matched directory must contain flat `agent.yaml`; its `id` must match directory basename. If `agents` is omitted, Mage discovers `$MAGE_HOME/agents/*`. Mage ignores the legacy top-level `pool` key and logs one warning per process.

Migrate old centralized agent records with:

```bash
pnpm mage agents migrate
```

## Agent management from the web UI

Use **New agent** on the Agents page to create an agent under
`$MAGE_HOME/agents/<id>/`. Open **Agent settings** in its chat to change
its identity, avatar, model, reasoning, fallback model, instructions, and skills.
The main model picker groups models by source. For Pi, the selected credential source is saved with
the model and used for instruction drafting and in-process Pi runs. If its
credential becomes unavailable, choose another source or reconnect it. Existing
agents without a saved source keep their usual credential precedence. If the
model cannot generate instructions, creation uses a template.

| `agentManagement` | Single-user gateway | Multi-user gateway |
| --- | --- | --- |
| Unset | On when the bound gateway listener is loopback | Off by default |
| `false` | Off | Off |
| `true` | On | Admins and superadmins |
| `"admin"` | On | Admins and superadmins |
| `"anyone"` | On | Approved users create and edit their own agents. Staff edit agents they can chat with. |
| `"superadmin"` | On | Superadmins only |

### CLI runtimes on a multi-user gateway

A runtime that sets `singleUserOnly` (every CLI runtime) is refused on a multi-user gateway
by default. `cliRuntimes.multiUser` sets who may use them. It takes `false`, `"superadmin"`,
`"admin"` or `"anyone"` (`admin` includes superadmins, `anyone` is any approved user). `true`
is rejected. A value in `mage.json` wins and locks the form. Otherwise a superadmin sets it
in **Admin → Agent management** under **Who can use local CLIs**, saved in
`cli-runtimes.json` in `$MAGE_HOME` and applied at once. Unset and unsaved means Off.

Saving a level that lets more people in asks the superadmin to accept a warning: the CLIs run
on this machine with full access and no sandbox, for everyone allowed, and personal plans such
as Claude Pro or Max may not allow shared use. Each acceptance is recorded in
`cli-runtimes.json` (`level`, `userId`, `at`). A level set in `mage.json` counts as accepted.
Lowering the level or turning it off saves at once.

At or above the level, an account sees the Device tabs in the model picker (it still needs agent
edit rights under `agentManagement`) and can chat with CLI runtime agents. Below it, the account
sees neither, and its turns on those agents are refused on the server. In rooms, the user whose
message mentions the agent is checked. A channel or DM author with no Mage account gets no CLI
turn. With the setting Off, agents stay listed and new input is refused with the single-user-only
message. Nothing in `agent.yaml` changes. Team jobs and webhooks are not gated by level.
`GET /api/runtimes/status` and the Server CLIs page (`/settings/admin/server-clis`, also for a linked gateway through the relay) are for superadmins only, and only while the
setting is on.

A headless gateway behind a loopback reverse proxy should set
`agentManagement: false` to opt out of the loopback default. Management is
always on for the local single-user desktop gateway. Each linked gateway
applies its own policy. **Create on** offers the gateways where you can
create, and the model picker follows your choice.

On a linked gateway, select **Choose folder** to enter an absolute path or a
path starting with `~/`, which refers to the gateway user's home. The parent
must already exist. Choose an empty or new folder outside existing agent
workspaces, with an unused agent ID as its name and no glob characters in the
path. The gateway adds the path to its discovery rules if needed and loads
the new agent immediately.

When you open the web UI from a LAN address, set `web.baseUrl` to the URL
you use in the browser, including its scheme and port. The gateway checks
that origin on agent management writes.

On a multi-user gateway, a superadmin can change the mode at **Admin →
Agent management**. A value in `mage.json` takes precedence and locks
the form. Otherwise the gateway uses the saved mode in
`$MAGE_HOME/agent-management.json`, then the default. Saving the mode in
Admin applies immediately.

New multi-user agents start Private to their creator, including when an
admin creates them. Ownership is recorded in `.created-by.json`. Owners
keep chat access when the mode changes. Members can edit and set their
own agents Public in `"anyone"` mode. The **Sharing** switch controls
company-wide chat access. Staff manage team assignments and can use the
switch when they have both edit and visibility permissions. Agents with
no access row are Public by default.

| Skill group | Source | Default and controls |
| --- | --- | --- |
| Global | Built-ins and `skill-library/default` | Always on. A default skill's `.mage.json` can restrict which agents receive it. |
| Agent | The agent's workspace `skills/` | On by default. Anyone who can edit the agent can turn a workspace skill off in `skills.disabled` in `agent.yaml`. Multi-user System skills are shown in the sidebar only to superadmins. |
| User | Your own and shared skills | Off by default. Anyone with chat access can enable their own selection for this agent, including in read-only settings. |

Personal skill selections are saved under `agents.<id>` in each user's
`skill-library/users/<user-id>/state.json`. The old `enabled` list is
ignored, so previously enabled personal skills start off for every agent.

## Agent configuration

```yaml
id: agent-1
name: Agent One
description: General assistant
model:
  provider: anthropic
  model: claude-sonnet-4-5
auth:
  mode: oauth
reasoning: medium
queueMode: queue
system_files:
  - PERSONA.md
  - USER.md
extensions:
  scheduler:
    enabled: true
```

Common fields:

| Field                                 | Meaning                                                     |
| ------------------------------------- | ----------------------------------------------------------- |
| `id`                                  | Unique id; must match workspace folder                      |
| `name`                                | Display name                                                |
| `system_files`                        | Ordered prompt files; `AGENTS.md` is prepended when present |
| `sdk`                                 | `pi` (default) or the ID of a loaded [extension runtime](extensions.md#agent-runtimes) |
| `role`                                | Optional one-line title shown below the agent name          |
| `description`                         | Display fallback when Role is absent. Seeds instructions on creation from the web UI. |
| `avatar`                              | Optional avatar                                             |
| `model.provider`                      | Provider id; required for Pi                                |
| `model.model`                         | Model id                                                    |
| `model.base_url`                      | Claude SDK API/proxy URL                                    |
| `model.auth_token`                    | Claude SDK auth override; prefer `$env:`                    |
| `auth.mode`                           | `oauth`, `api_key`, or `proxy` for Pi                       |
| `auth.profileId`                      | Optional Pi credential profile id                           |
| `reasoning`                           | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`   |
| `thinkLevel`                          | Deprecated alias for `reasoning`                            |
| `queueMode`                           | `steer`, `queue`, or `interrupt`. Defaults to `steer` in Durable and `queue` in classic sessions. |
| `retryMaxAttempts`                    | Attempts for a transient provider error; default 3          |
| `fallback_model`                      | Optional fallback `{ provider, model }`                     |
| `modelRouting`                        | Pi chat opt-in; defaults disabled, optional `categories`; see [routing guide](model-routing.md) |
| `retryBaseDelay`                      | Initial retry delay in seconds; default 2                   |
| `introMessage`                        | Custom message shown after `/new`                           |
| `heartbeat`, `dream`, `webhooks`      | Periodic and webhook-triggered behavior                     |
| `reflect`                             | `true` or `{ enabled, cadence, provider, model, timeoutMs }`. Adds a self-improvement prompt so the agent saves lessons in the same turn. Off by default. Only `enabled` has an effect now; the other fields are reserved |
| `extensions`                          | Per-agent extension opt-ins/overrides and channel settings |
| `globalSkills`                        | Include global agent skills when true                       |
| `sandbox`                             | Per-agent Docker isolation settings                         |
| `onecliToken`                         | Per-agent OneCLI proxy token, usually `$env:...`            |

On first run Mage creates missing `AGENTS.md` and `USER.md` without overwriting existing files. Custom prompt files such as `PERSONA.md` in the example above must be created explicitly and listed in `system_files`.

Put per-agent messaging settings under `extensions.<id>` in `agent.yaml`. The web and desktop settings forms write flat fields such as `dmEnabled` and comma-separated `channelIds`. They store credential values in the agent's `.env` and write `$env:NAME` references into YAML. Save or toggle a channel to apply changes live. See [channel setup and fields](channels.md#set-up-a-channel-for-one-agent).

Nested routing policies such as `dm.allowFrom` can still be set in YAML. When present, `dmEnabled` overrides `dm.enabled`, and `channelIds` replaces the nested `channels` map.

The top-level `mattermost`, `slack`, `telegram`, `discord`, and `irc` blocks are deprecated. The loader folds each existing block into `extensions.<id>` without rewriting the file. The top-level settings take precedence, and the extension block supplies the optional `enabled` toggle. Edit legacy settings in `agent.yaml` and enable or disable the channel in the app.

Pi turns that fail on a transient provider error (rate limit, 5xx, queue/backpressure hint, connection reset) are retried in place, on the host and inside the sandbox alike. Retry delays double after each attempt unless the provider supplies a `Retry-After` hint. Eligibility is per turn, not per run: only the failed assistant turn is dropped from the model context, then the run resumes in place, so tool calls and results from earlier turns are preserved and the user message is never re-sent. Partial text streamed by the failed turn is discarded with it. The dropped turn stays in the session transcript for history.

### Agent runtimes

Installing a runtime extension makes it available to all eligible agents on the gateway. The model picker's Device tabs offer the runtime's models and use the CLI's own login. A Device tab without its runtime extension is hidden: there is no login-only fallback, and Mage no longer reads Pi, Codex, Claude Code or OpenCode logins. Install the extension from the model-access dialog, first-run onboarding or the catalog. An agent still pinned to one of those logins keeps loading, but its turns fail until you pick a CLI runtime model or another source.

Set `extensions.<id>.enabled: false` in `mage.json` to disable a runtime extension on the gateway. The same setting in `agent.yaml` opts out one agent. CLI runtime extensions that auto-detect an executable accept an optional `extensions.<id>.path` override from **Admin → Extensions**.

An extension runtime ID uses lowercase letters, digits and hyphens. Pi requires a `model` block. An extension runtime with no `model` uses `{ provider: <sdk>, model: "default" }` and can require a named model through its own validation.

- An unloaded runtime or its providing extension disabled for this agent gives `sdk: <id> is not available: install the extension that provides it`.
- `fallback_model` needs support from the selected runtime, and `sandbox.enabled: true` is refused for any extension runtime. The error reads `<field> is not supported with sdk: <id>`. `modelRouting`, `codemode`, `codemodeLimits` and `toolDeferral` are Pi-only: they stay in `agent.yaml` but are inactive on a runtime that does not declare them, and apply again on a Pi model.
- A single-user-only runtime on a multi-user gateway, while `cliRuntimes.multiUser` is Off, reports the agent name and runtime ID. A runtime can also report its own configuration errors.
- The gateway logs runtime configuration errors with the agent name at startup, and one info line per agent naming its inactive Pi-only settings. The agent stays listed; after an error its turns show the error. Other agents continue to run.
- The removed IDs `openclaw` and `claude` still fail schema validation with `<id> SDK was removed, use pi`.

### Agent sandbox keys

Set `sandbox.enabled: true` to enable Docker isolation. `sandbox.durable` defaults
to `false`. Set it to `true` for a Pi agent to run Durable file and shell tools
in a container scoped to each conversation. `sandbox.idleTimeout` defaults to
300 seconds. See [Container isolation](container-isolation.md#durable-sandbox-for-pi-agents)
for workspace mounts, proxy settings and the legacy-only `maxRunTime` and `timeout` keys.

### Durable mode

Open **Settings → General** from the sidebar in web or desktop and turn on
**Durable mode** to use Durable Main and private threads with active host agents
and sandboxed Pi agents opted in through `sandbox.durable`. The setting starts off. Each account has its own setting on a
multi-user gateway. On a single-user gateway the setting applies gateway-wide.
Linked agents use the linked account's setting on their gateway.

Pi agents in Durable Main use built-in models and [providers configured in
`models.json`](models-and-skills.md#custom-providers). Extension runtime agents
use the runtime's own credentials. If its extension is removed or disabled, the
agent stays in Durable and its next turn shows the availability notice in Main
or the private-thread feed.

Turning it off sends new messages through the legacy runner and preserves
your Durable transcripts for when you turn it back on. The gateway first waits
up to 30 seconds for your Durable turns to finish and deliver (turning on waits
for your queued legacy messages the same way), and the old web chat keeps your
Durable Main and private threads as read-only chats. A message retried by its
channel across the switch runs once. See [Durable operations](durable-operations.md).
Sandboxed agents with `sandbox.durable: false` continue through the legacy runner.
The gateway ignores the deprecated `durable` key in `agent.yaml` and warns
once per agent per process.

A user's web chat opens their Main even after choosing New Chat. Opening an
explicit older session continues that legacy chat. Main accepts plain text,
can deliver files and MCP Apps from tools, and holds drafts when a reply reviewer
is configured. Model, prompt and tool catalog changes apply to the next idle
turn. Tool access and credentials are checked again on every call.

- `codemode: true` enables QuickJS scripts. A script declares a deadline using first-line `// @options: {"timeout_ms": N}`. The host adds no default script or turn deadline.
- `toolDeferral.enabled: false` exposes the full catalog immediately. With deferral enabled, `tool_search` loads matching tools and keeps them available on the conversation branch.
- `retryMaxAttempts` is the total attempt count, including the first request. `retryBaseDelay` is the initial delay in seconds. Durable classifies provider errors and applies exponential backoff. A replayable eligible failure can continue once on `fallback_model` after the primary run fails. Safety refusals skip retry and fallback.
- `modelRouting.enabled` has no effect on Durable Main. The gateway logs that once per agent and uses the configured default model.

See
[the API contract](api.md#durable-main) and [storage](data-layout.md#durable-web-main).

### Updating instructions from chat

Ask a Pi agent explicitly to change its instructions, for example, "From now on, always answer in French." The agent uses gateway tools to write on the host; sandbox mounts of `AGENTS.md` and `agent.yaml` remain read-only.

| Tool | Replaces | Allowed requester |
| --- | --- | --- |
| `agent_update_instructions({ expected, content })` | The calling agent's own `AGENTS.md` | Admin or superadmin |
| `shared_update_system_file({ file, expected, content })` | An existing Markdown file directly in `$MAGE_HOME/shared` | Superadmin only |

The single-user operator counts as a superadmin. In multi-user mode, the run must identify an eligible account; an admin may change instructions for any agent they can chat with. Plain users must ask an admin, and shared-file changes require a superadmin.

Both tools require a human chat source (`web`, `slack`, `discord`, `telegram`, `mattermost`, `irc`) with no agent sender. Scheduled jobs, webhooks, heartbeats, dreams, orchestrator runs, and agent-to-agent turns are refused. Human replies in bound Slack and Mattermost threads remain eligible even when the run is marked `background`.

IRC trusts configured `humanNicks` as the user in single-user mode; nicknames are not authenticated. All other IRC authors are treated as agent senders and refused.

Multi-user changes currently require the web app or Slack with a linked eligible account. Discord, Mattermost, Telegram, and IRC do not supply a platform account ID; these surfaces must use the web app or ask an admin. Single-user mode works on every listed chat surface.

`expected` is the full current file text and `content` the full replacement. A stale `expected` refuses the write: re-read and retry. A missing `AGENTS.md` can be created with `expected: ""`. Shared `file` must be a bare `.md` filename: no paths, `..`, new files, or symlink escapes. This shared folder is separate from the sandbox's `/shared` mount setting.

Successful calls return a unified diff; shared-file results also identify every configured agent that loads the file. Web chat shows the diff in the tool block; agents confirm the changed file in one short reply on messaging surfaces. Updated instructions and shared files apply on the next turn without a reload. Agents change these files only on an explicit user request; lessons still belong in skills or `memory.md`.

Deployments that copy repository files such as `config/shared/*.md` into `$MAGE_HOME/shared` overwrite chat edits on the next deploy; these tools do not push changes back to that repository.

## Environment and secrets

Use shell environment, `$MAGE_HOME/.env`, or agent-local `.env`; reference values as `$env:NAME`.

```dotenv
# $MAGE_HOME/.env
OPENROUTER_API_KEY=...
```

Provider SDKs and `$env:OPENROUTER_API_KEY` config references can resolve that value. Agent-local resolution precedence is agent `.env`, `$MAGE_HOME/.env`, `mage.json` `env`, then `process.env`. Shell variables already present are not overwritten by root config. Agent-local values are gateway-side aliases and extension context; do not assume they enter global process or sandbox environment.

Never commit `.env`, `auth.json`, agent credentials, bot tokens, or webhook secrets. `$secret:` support was removed; use `$env:`.

## Root configuration reference

Core `mage.json` fields:

| Field                                | Meaning                                                             |
| ------------------------------------ | ------------------------------------------------------------------- |
| `version`                            | Config version; current value is `3`                                |
| `agents`                             | Agent directory or glob, or array of them                           |
| `defaultProjectManager`              | Legacy agent-list hint for the configured project lead                               |
| `gateway`, `ui`, `server`, `web`     | Network and public/base URL settings                                |
| `canvas`                             | Dashboard serving (`enabled`, optional public `baseUrl`)            |
| `apps`                               | Isolated MCP Apps origin and listener port                         |
| `rooms.lendAgents`                    | Offer eligible Pi agents to the linked account's rooms. Defaults to `false`. |
| `sessions.idleMinutes`               | Logical-session idle rotation; default 360                          |
| `agentLoop`                          | Agent-to-agent loop limits (`maxAgentTurns`, `maxHops`)             |
| `extensions`                         | Built-in/external extension configuration                           |
| `extensionEnvAllowlist`              | Optional array of shared env names allowed in agent extension blocks |
| `extensionsPath`                     | External extension directory; defaults to `$MAGE_HOME/extensions` |
| `sandbox`, `onecli`, `oauth`         | Isolation (incl. `sandbox.gatewayTransport`: `http`/`socket`), proxy, and host OAuth settings |
| `maintenance`                        | Model for gateway-owned background LLM tasks                        |
| `modelRouting`                       | Session routing classifier/table; `mode` defaults `off`; see [routing guide](model-routing.md) |
| `modelQuota`                         | Host subscription polling and the nav-rail usage rings; `enabled` defaults `true`, applies on reload; see [quota ownership](model-routing.md#poller-ownership-per-host) |
| `localUser` | Optional single-user profile with `name` and `email` strings. |
| `branding`                           | Optional organization name/logo/icon                                |
| `notifications.channels`             | Named Discord/Slack/Mattermost delivery targets                     |
| `dream`                              | Global nightly-consolidation prompt/timeout/window                  |
| `env`                                | Lowest-precedence instance env values; prefer `.env` for secrets    |
| `subagents`             | Legacy CLI subagent profiles      |

Schema in `packages/shared/src/types.ts` is final source of truth. Extension-specific fields belong in [Extensions](extensions.md) and owning package READMEs.

### Extension environment references

An `agent.yaml` setting under `extensions.<id>` can use `$env:NAME` when
`NAME` is defined in that agent's workspace `.env` or listed in the shared
`extensionEnvAllowlist` in `mage.json`. Add names from the gateway process
environment, the gateway home `.env`, or `mage.json` `env` to the allowlist
when an agent extension needs to use them. At load, the gateway drops each
disallowed setting or array entry and logs the agent, extension, and env name.
Agent root fields and gateway-wide extension settings keep their usual
environment resolution.

### Branding

```json
{
  "branding": {
    "name": "Acme AI",
    "logo": "branding/logo.svg",
    "icon": "branding/icon.png"
  }
}
```

Paths are relative to `$MAGE_HOME`. The logo appears on the sign-in page and at the top of the sidebar rail, where it links to the home page; without a logo the rail shows no brand mark. The icon should be a square PNG of at least 512px. Mage uses it for the browser favicon, the Safari and iOS app icon, and the web app manifest. Without an icon, Mage shows its own icon in all three places.

### Maintenance model

Gateway-owned work such as core session titles uses `maintenance` when set:

```json
{
  "maintenance": {
    "provider": "anthropic",
    "model": "claude-haiku-4-5"
  }
}
```

Both fields are required. The Pi model runtime resolves its credentials from an existing OAuth login, a stored API key, or the provider's host environment key; OneCLI is not used. When omitted, maintenance work uses the session agent's configured model.

### Image generation

Set `imageGeneration` at the top level of `mage.json` to enable the `generate_image` tool for every agent, including sandboxed, scheduled, and background runs. Omit the setting or set `enabled: false` to hide the tool. A configured entry defaults to `enabled: true`.

```json
{
  "imageGeneration": { "provider": "openai-codex" }
}
```

This uses the gateway's connected ChatGPT OAuth account and defaults to `gpt-image-2`. The account's image quota is shared across agents. The Codex image endpoint is undocumented and may change or restrict access.

For another backend, set both `provider` and `model` to an image-generation entry in the Pi catalog, such as OpenRouter's `google/gemini-3.1-flash-image-preview`. The gateway resolves that provider's credentials independently of the agent's chat model.

Generated images are saved in the conversation files folder. The agent calls `send_file` to preview the image in chat and can reuse the saved path. Each revised prompt generates a fresh image. Failures are final for that call, with no model fallback. Codex errors distinguish quota exhaustion, a missing or expired connection, and rejected access. Other provider errors use a fixed message that omits backend response text.

### Model routing

Model routing chooses and durably locks a model for eligible chat sessions of opted-in Pi agents. `off` (the default) bypasses routing, `shadow` records a pick while keeping the usual model, and `enforce` applies enforce-mode locks. Shadow locks are never promoted. See the [routing guide](model-routing.md) for eligibility, quota policy, failure behavior, rollout and rollback.

Merge the top-level `modelRouting` object from [the example configuration](examples/model-routing.json) into `mage.json`. It contains a versioned, global table of 13 categories. Each row has `id`, `definition`, `examples`, two `{ provider, model, effort }` picks (`claude` and `chatgpt`), and a `pool` preference: `either`, `prefer_claude`, or `prefer_chatgpt`. Picks use Pi provider/model identifiers and supported reasoning levels (`off` rather than `none`). Loading and hot reload check the structural schema, including duplicate category IDs. For active routing, startup additionally checks catalog models, supported efforts, floor and agent category references, and that each opted-in agent retains at least two categories; these cross-configuration checks do not run on hot reload.

| Setting | Default | Meaning |
| --- | --- | --- |
| `mode` | `off` | Routing stage: `off`, `shadow`, or `enforce` |
| `version` | `unversioned` | Operator-supplied table version |
| `classifier` | `{ "provider": "openai", "model": "gpt-6-luna" }` | Pi classifier model, using OpenAI's classifier operation |
| `thresholds.score` | `0.8` | Minimum confident category score |
| `thresholds.pace` | `1.15` | Above this weekly pace, switch away from a preferred pool when both pools have known quota |
| `budgets.predicateMs` | `2000` | Predicate deadline in milliseconds |
| `budgets.categoryMs` | `4000` | Category deadline in milliseconds |
| `maxRetries` | `1` | Bounded retry count, `0`–`2`, within the stage deadline |
| `floor` | support, office, writing, single-tool categories | Category IDs retained in restricted agent category sets |
| `table` | `[]` | Global category definitions and model picks |

The exact default floor is `customer_support_reply`, `office_deliverable`, `writing_marketing`, and `single_tool_call`; each must exist in an active table. Agents may opt in and optionally restrict their categories in `agent.yaml`:

```yaml
modelRouting:
  enabled: true
  categories: [office_deliverable, single_tool_call, web_research]
```

Omitting `categories` uses the global table; an explicit list is combined with the floor. Omitting the per-agent `modelRouting` object leaves routing disabled; when present, it requires an `enabled` boolean. Only opted-in Pi chat turns route; other agents and automation keep their configured model.

The classifier requires `OPENAI_API_KEY` in the gateway process environment, including values loaded from `$MAGE_HOME/.env`. Agent-local credentials and ChatGPT/Codex subscription OAuth do not authenticate this classifier. Missing credentials, timeouts, invalid responses, and exhausted retries return an unavailable result so callers can retain the configured agent model; no vendor request is needed for table validation.

Routing mode and agent opt-in changes apply to following turns after hot reload (default mtime polling interval: 5000 ms); running turns are not interrupted. Catalog/effort/category validation runs at startup only, so restart after table changes and for the first switch to `enforce`. `off` retains durable locks, and re-enabling enforcement resumes stored enforce locks.

Quota polling and the usage rings are on by default. Root `modelQuota: { "enabled": false }` turns them off; **Settings → General → Usage limits** (superadmin, `PUT /api/admin/model-quota`) writes the same key. `modelQuota.display` sets what rings and bars show: `"used"` (the default) or `"left"`, the share of each limit still available. Settings → General → Usage limits → **Show usage as** writes it. Warning colours follow the share used either way. A change applies on the next config reload, without a restart. Passive Claude quota-header capture runs either way. The store is in memory and local to this gateway; see [poller ownership and host separation](model-routing.md#poller-ownership-per-host). On an `either` routing row, unknown/stale quota locks the usual model; a preferred row may keep its preference.

The example merges Pom's per-agent definitions into one global definition per category and deduplicates examples across agents. Review these definitions before rollout: a CRM record list or a simple Excel export remains `single_tool_call`, while an authored report, analytical spreadsheet, or deck is `office_deliverable`. Gordon's base picks map to `anthropic`/`openai-codex`; the pinned offline Pi catalog lacks `gpt-6.1-terra`, so the example uses `gpt-5.6-terra`. `edit_agent_dashboard` copies the office picks with `prefer_claude`; `lead_contact_lookup` copies the single-tool picks with `either`.

Source pool guidance with conditions is flattened into one preference: support and web research prefer ChatGPT; writing, office work, summaries, SaaS workflows, hard reasoning, orchestration, and dashboards prefer Claude; the remaining categories use either pool. In particular, summary input length, workflow risk, high-stakes exceptions, and orchestration worker placement are guidance for operator review rather than executable conditions in this table.

### Local profile

On a single-user gateway, desktop setup and **Settings → General** write the optional root `localUser` object. Server owners can set it directly in `mage.json`, for example `"localUser": { "name": "Alex Moreau", "email": "alex@example.com" }`. Both fields are optional. Uploaded photos live in `$MAGE_HOME/local-user/`. The browser looks up the email’s Gravatar if no photo is uploaded.

### Notification channels

Named channels are referenced by the scheduler and `mage notify`:

```json
{
  "notifications": {
    "channels": {
      "default": { "slack": "C0123456789", "mattermost": "abcdefghijklmnopqrstuvwxyz" },
      "alerts": { "discord": "1234567890" }
    }
  },
  "extensions": {
    "mattermost": {
      "url": "$env:MATTERMOST_URL",
      "token": "$env:MATTERMOST_BOT_TOKEN"
    }
  }
}
```

`mattermost` is a channel ID (normally 26 characters). For example, `MATTERMOST_URL` can be `https://mattermost.example.com`. Mattermost uses the `--from` agent's `extensions.mattermost` block when configured and otherwise uses the root block. The `url` and `token` always come from the same block. Both accept `$env:NAME` references, including agent-local env values.

The default notify surface, `all`, sends to every surface with an ID on the channel key; `both` remains an alias of `all`. Explicit `discord`, `slack`, or `mattermost` selects only that surface. A configured surface with missing credentials returns a failed result; the overall notification succeeds if any surface succeeds. `notifications.adminChannel` can name a Mattermost channel key for provider-quota alerts, and orchestrator HITL channels use these same targets.

## Extensions

Root `extensions.<id>` configures and loads extension. Tool-style extensions additionally require agent `extensions.<id>` opt-in unless documented otherwise.

```json
{
  "extensions": {
    "subagents": { "enabled": true },
    "scheduler": { "enabled": true }
  }
}
```

See [Extensions](extensions.md).

### Extension catalog

The `extensionCatalog` setting in `mage.json` controls the catalog.

| Setting | Meaning |
| ------- | ------- |
| `extensionCatalog.enabled` | Defaults to `true`. Set it to `false` to disable the catalog. |
| `extensionCatalog.url` | Defaults to `https://github.com/tobalsan/yoplai-extensions/releases/latest/download/catalog.json`. |

Use HTTPS for the catalog URL. The gateway accepts HTTP for direct loopback requests only. Every redirect must use HTTPS.

## Gateway and UI

| Setting                    | Meaning                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------- |
| `gateway.port`             | API/WS port; default 4000                                                                         |
| `gateway.bind`             | `loopback`, `lan`, or `tailnet`                                                                   |
| `gateway.host`             | Explicit bind host override                                                                       |
| `ui.enabled`               | Start web UI with gateway; default true                                                           |
| `ui.port`                  | UI port; default 3000                                                                             |
| `ui.bind`                  | `loopback`, `lan`, or `tailnet`                                                                   |
| `ui.tailscale.mode`        | `off` or `serve`                                                                                  |
| `ui.tailscale.resetOnExit` | Reset serve config on exit (`tailscale serve reset`, wipes non-Mage entries too); default false |

Prefer `loopback` until authentication and a secure access path are configured. For Tailscale Serve, both gateway and UI binds must be loopback; Mage maps UI below `/mage` and API/WS to gateway.

### MCP Apps

The gateway captures MCP view results and provides isolated view routes. The main web chat displays views inline or in a resizable side panel and reuses one view per server/resource URI within a session. See [MCP App views](web-ui.md#mcp-app-views) for display modes, replay and state-loss limits; no extra configuration enables the panel or reuse.

`apps.port` defaults to `4001` and binds on the gateway's interface. For trusted local chat origins, the view origin defaults to the other loopback host, as in Dar: chat on `localhost` or a `*.localhost` name gets `http://127.0.0.1:<apps.port>`, and chat on `127.0.0.1` or `[::1]` gets `http://localhost:<apps.port>`. Apps such as tldraw treat `*.localhost` as production and stop rendering without a license. `pnpm dev` does not probe the Apps port; choose another `apps.port` if it is taken. Desktop launches pick an Apps port before starting the gateway. If the listener still fails to bind, the gateway normally continues with views unavailable. With `MAGE_WEB_DIST` set (as in the packaged desktop app), the gateway exits instead and the desktop app shows its startup error page with Restart.

For a proxied deployment:

```json
{
  "apps": {
    "origin": "https://views.example.net",
    "port": 4001
  }
}
```

Use a different registrable domain from the chat for production. Add DNS and a proxy site forwarding only to the apps listener; do not apply `X-Frame-Options: SAMEORIGIN` to that site, and verify the final headers through the proxy. Keep the chat site's framing protection. The configured origin must be a bare HTTPS origin with a different hostname from the chat; a different port on the same hostname does not isolate cookies. HTTP is allowed only on loopback or `*.localhost`. Authentication cookies remain host-only; do not configure a cross-subdomain cookie domain.

Remote chat origins, including Tailscale Serve, require an explicit `apps.origin`. Missing or invalid origins leave chat working without Apps views. `POST view` accepts only configured trusted chat origins from its browser `Origin` header. `/api/capabilities` reports `apps.available` for listener readiness; eligibility is also checked for each view request.

Views receive only declared CSP origins; wildcards and entries with paths are dropped. `resourceDomains` also accepts the `blob:` and `data:` schemes. Camera, microphone and geolocation are disabled. Results larger than 5 MB are not captured; view HTML is limited to 5 MB. Tickets expire after one hour, and session deletion removes captured records and revokes tickets; archiving retains them. Replay re-reads the view resource without re-running the tool. See [the gateway contract](llms.md#mcp-apps-gateway) for routes and protocol details.

## Sessions

`sessionKey` identifies the logical conversation and defaults to `main`. `sessions.idleMinutes` defaults to 360.

In Durable chats, `queueMode: steer` is the default. Pi adds follow-ups after the current tool round. CLI runtimes finish the current turn before processing the follow-ups. Explicit `queue` waits for the current turn to finish on both Pi and CLI runtimes. With `interrupt`, a new message from the same requester stops the active turn and starts the next one. Messages from other participants wait their turn. Background inputs such as subagent reports retain steering behavior.

Classic sessions default to `queue` and also use it when configured with `steer`. Classic queueing can deliver to the active turn if its runtime supports it. Classic `interrupt` stops the active turn for the same requester.

Agent-to-agent callers can identify the sending agent and hop count. Root `agentLoop.maxAgentTurns` defaults to 8 consecutive agent-authored inbound turns per conversation, and `agentLoop.maxHops` defaults to 5. Either value can be overridden for an agent with the same `agentLoop` object in `agent.yaml`. Human-authored turns reset the consecutive-turn counter; turns over either limit are completed silently without invoking the model.

## Compatibility and migration

Startup and reload ignore `extensions.board`, `extensions.projects`, and `extensions.threadit` in root config and agent YAML before resolving secrets. The gateway warns once per operation with the extension IDs and leaves the config files untouched. Top-level `taskboard` and `projects` are obsolete. See the [release notes](../CHANGELOG.md#unreleased) for retained data.

Use `pnpm mage agents migrate` for centralized v2 `agents[]` records. Do not hand-convert current v3 agent folders back into inline objects.

### Legacy Yoplai names

- Set `MAGE_HOME` and other `MAGE_*` environment variables for new installs. Each corresponding `YOPLAI_*` variable still works when the Mage variable is unset, with one warning per name.
- Home selection checks `MAGE_HOME`, `YOPLAI_HOME`, then the directory of `YOPLAI_CONFIG`. Without an override, it uses `~/.mage` if it contains a config, then `~/.yoplai` if it contains one. A new install uses `~/.mage`.
- In the selected home, `mage.json` takes precedence over `yoplai.json`. Use `$MAGE_HOME` in config values. Older values starting with `$YOPLAI_HOME` still expand with a warning.
- The `yoplai` CLI alias still works. Run `mage gateway install` to migrate a service under `com.yoplai.gateway` to `com.mage.gateway`.
- Curated skills can still use `.yoplai.json`. A `.mage.json` sidecar takes precedence.
- Pinned `yoplai-agent` images still work. The default is `mage-agent:latest`. If your install cannot build images, run `docker tag yoplai-agent:latest mage-agent:latest` or set `sandbox.image` explicitly.

## OneCLI

OneCLI native proxy config is top-level:

```json
{
  "onecli": {
    "enabled": true,
    "gatewayUrl": "http://localhost:10255",
    "dashboardUrl": "http://localhost:10254",
    "mode": "proxy",
    "ca": { "source": "file", "path": "~/.onecli/gateway/ca.pem" }
  }
}
```

`gatewayUrl` is required; only `proxy` mode is supported. Set agent `onecliToken` separately. Container behavior is covered in [Container isolation](container-isolation.md).
