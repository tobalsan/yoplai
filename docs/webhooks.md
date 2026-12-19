# Webhooks

Agent webhooks expose secret URLs that start agent runs from external HTTP events, with per-request sessions by default and optional gate-controlled conversation sessions.

## Configure

Create a webhook on the agent's **Webhooks** page (**Add webhook**). The page
shows its full URL with a copy button as soon as it is saved, and a webhook
created there is on at once. Each row's **⋯** menu edits, regenerates the URL
of, or deletes a webhook. An agent can also manage its own webhooks with the
`webhooks.*` tools (see [Agent tools](#agent-tools)).

You can also add webhooks to agent `agent.yaml` by hand:

```yaml
id: sales
name: Sales
model: { provider: anthropic, model: claude-sonnet-4 }
webhooks:
  notion:
    prompt: "Payload: $WEBHOOK_PAYLOAD"
    langfuseTracing: true
    signingSecret: "$env:NOTION_WEBHOOK_SECRET"
    verification:
      location: payload
      fieldName: verification_token
    maxPayloadSize: 1048576
```

The gateway picks up a webhook added to a running gateway's `agent.yaml` within a few seconds, without a restart. A webhook created on the page answers a signed POST right away; one created with a tool does once a person approves it.

On startup, and when the gateway picks up a new webhook, Mage stores its URL secret in `$MAGE_HOME/webhook-secrets.json` with restrictive permissions and logs a redacted URL:

```text
[webhooks] sales/notion -> http://127.0.0.1:4000/hooks/sales/notion/[redacted]
```

Keep the URL secret private and serve public webhooks over TLS. Copy the full URL from the agent's **Webhooks** page when you can manage that webhook. Gateway access logs mask the URL secret on canonical delivery URLs and hide the entire target (including its query) for other paths in either webhook namespace, including ambiguous percent escapes at the namespace boundary, literal or encoded backslash separators, and paths changed by URL normalization. Proxy error logs hide the entire target.

If a YAML merge or alias prevents a settings change from taking effect safely,
Mage returns `409` without changing the file or credentials. Edit `agent.yaml`
directly for those changes. URL rotation does not edit YAML.

## Run as

Open an agent's configuration, then **Webhooks**, to choose **Mine** or **Team**
for each webhook. Team is the default configuration and uses only team
connections. The page defaults to Mine when the requester cannot manage Team
webhooks. Mine uses the signed-in owner's personal OAuth/MCP
connections first, with team fallback when no personal connection exists.
Mine requires multi-user mode and an authenticated user.

The setting is saved in `agent.yaml`:

```yaml
webhooks:
  incoming:
    prompt: "Review event: $WEBHOOK_PAYLOAD"
    credentialMode: owner # team (default) or owner
    ownerUserId: example-user-id
```

The UI and API derive `ownerUserId` from the authenticated session. Other
users see **Owned by <name>** and cannot change the setting, including
superadmins. Only the owner can switch back to Team, and only if they also manage the agent. This clears the owner. Switching from Team to Mine likewise requires agent management permission.
If an owner leaves, an operator must edit `agent.yaml` to recover the webhook.
An owner whose agent access has been revoked cannot start a run; the existing
run error logging and trace stream report the access failure.

After verification handshakes and signature checks, owner mode returns HTTP
409 with `Webhook owner is missing; assign an owner before running it` when
the owner is absent, or `Owner credentials require multi-user mode` when
multi-user mode is disabled. No run starts in either case.

## Enabled

Each webhook has an ON/OFF switch (`enabled`, default `true`). A disabled
webhook returns `404 Webhook not found` (same as an unknown one) before secret
checks or verification handshakes, and starts no run. Saved as
`enabled: false`; turning it back on removes the key.

```yaml
webhooks:
  incoming:
    prompt: "Review event: $WEBHOOK_PAYLOAD"
    enabled: false
```

## Approval

A webhook an agent creates with `webhooks.create` is saved with
`enabled: false` and `pendingApproval: true`, so its URL answers 404. The
Webhooks page shows it as **Waiting for approval**; review it, then turn it on
with its switch. A person turning a webhook on or off removes
`pendingApproval`. No tool can turn a webhook on or off. Only an agent manager
can approve a Team webhook. Only its owner can approve a Mine webhook.
**Asked by** shows when and where the agent requested it and stays after
approval. Other managers see the requester’s name in place of their private
conversation.

## Settings API

Every route requires permission to configure the agent's extensions, and
returns errors as `{ error, field? }`.

| Method | Path | Notes |
| ------ | ---- | ----- |
| GET | `/api/agents/:id/webhooks` | List of settings items |
| POST | `/api/agents/:id/webhooks` | Create from `name` and settings; 201 with the item, 409 when the name is taken |
| PATCH | `/api/agents/:id/webhooks/:name` | Change any editable field; returns the item |
| DELETE | `/api/agents/:id/webhooks/:name` | Remove the entry, its last call, its derived signing-secret variable and its URL secret |
| POST | `/api/agents/:id/webhooks/:name/rotate` | New URL secret; the old URL stops working at once |

A settings item has `name`, `credentialMode`, `enabled`, `pendingApproval`,
and an optional owner id/display name. Only a requester who may manage the
webhook receives the full secret `url` (`<base>/hooks/<agentId>/<name>/<secret>`)
and `prompt`, `langfuseTracing`, `maxPayloadSize`, `verification`
and `hasSigningSecret`, read from the raw `agent.yaml` (a `$env:` reference
comes back as the reference, never its value). A signing secret's value is
never returned. `<base>` is `server.baseUrl` when set (trailing slash removed),
otherwise the gateway's local address. Settings responses are not cacheable.

Editable settings may also include `askedBy` and `lastCall`. Tools and the
settings API return the same optional fields. `askedBy` contains an ISO `at`
timestamp and may include `userId`, `userDisplayName`, `conversation` and
`source`. On multi-user gateways, only the asking user receives the
conversation. The gateway sets this field for tool-created webhooks.

`lastCall` contains an ISO `at` timestamp. Its optional `outcome` is
`running`, `done`, `failed`, `stopped`, `skipped` or `refused`.
Its optional `reason` is `duplicate`, `bad_signature`, `too_large`,
`owner_missing` or `owner_needs_multi_user`. Calls with a wrong URL secret,
disabled webhooks and setup checks leave the last call unchanged. A restart
leaves only the time for an unfinished call. URL rotation preserves the
last call. The panel updates it when it reloads the list.

Editable fields: `prompt` (non-empty), `credentialMode`, `enabled`,
`langfuseTracing`, `maxPayloadSize` (positive integer, bytes), `verification`
(`null` clears) and `signingSecret`. A name has letters, digits, `-` and `_`
(up to 64, starting with a letter or digit) and cannot be changed. Unknown
fields, wrong types and client-supplied owner ids are rejected with 400. A
string starting with `$env:` is only accepted when it equals the stored value
(the round trip of a hand-written reference); `$secret:` is always rejected.
Nothing is written when a request is rejected. In multi-user mode, only the
owner can manage a Mine webhook, with no superadmin override. Creating, editing,
approving, rotating or deleting a Team webhook requires agent management
permission. The gateway checks current access and permissions before applying
queued changes; denied writes return 403. On a single-user gateway, a local
user can manage Team webhooks and existing Mine entries without matching a
stored owner ID. This exception applies only when config and the running gateway
both indicate single-user mode, before and after the request waits. It does not
enable Mine deliveries in single-user mode.

## Signing secret

Send the plain value as `signingSecret` (one line). The gateway writes it to the
agent's `.env` as `WEBHOOK_<NAME>_SIGNING_SECRET` and stores
`signingSecret: $env:WEBHOOK_<NAME>_SIGNING_SECRET` in `agent.yaml`. An empty
string removes it; the variable leaves `.env` once no other webhook refers to
it. Names such as `a-b` and `a_b` derive the same variable, so the second one is
refused while the first still uses it.

## Agent tools

Every agent gets `webhooks.list`, `webhooks.create`, `webhooks.update`,
`webhooks.delete` and `webhooks.rotate_secret` unless
`extensions.webhooks.enabled` is `false`. They act on the agent's own webhooks
with the API's rules, and only in a chat turn a person started (not a webhook,
job, heartbeat, agent, background, compaction, extension input or subagent
report turn). In multi-user mode they need an eligible signed-in user; only
superadmins bypass account approval. They see Team webhooks and the user's own Mine webhooks only. Team URLs and editable settings
are returned only to agent managers. No result carries a signing secret. A signing secret passed to `create` or
`update` is recorded in the conversation, so users may prefer setting it on the
Webhooks page. A created webhook waits for approval (see [Approval](#approval)).

## Durable mode

An eligible owner with Durable mode enabled gets a private child conversation
for each delivery. The child starts with a handoff from the owner's Main and
runs with background authority. Device tools are unavailable. Main receives
one short `<route> · webhook` digest after the child settles and Main is idle.
The child uses the agent's configured model and reasoning.

The gateway checks `X-GitHub-Delivery`, `webhook-id`, and `Idempotency-Key` in
that order. A stable ID deduplicates within the agent and route in Durable
mode, including after restart. An eligible retry after a route changes hands
stays with the original admission. Each delivery without a stable ID runs
independently. See the
[GitHub docs](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks#use-the-x-github-delivery-header),
[Standard Webhooks spec](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md#webhook-headers-sending-metadata-to-consumers),
and [Probo docs](https://www.probo.com/docs/developers/api/webhooks/delivery-and-recovery#http-headers).
Single-user gateways use the local owner. On multi-user gateways, eligible
team routes have a Durable parent named `hook:<route name>`. Each delivery runs
in a child seeded from the parent's earlier digests and shared memory. The
child uses team credentials, workspace tools, Code Mode when enabled, and core
tools. Device, memory, and turn-plan tools are unavailable. The parent
receives one digest per settled delivery. Gateway admins can read the parent
and child transcripts through the [team runs API](api.md#team-runs).

Team routes on agents that are ineligible for Durable use the existing
webhook session path. Owner-mode routes with no owner return 409.

## Prompts

`prompt` can be inline text or workspace-relative `.md`/`.txt` file. Paths outside workspace are rejected.

Available interpolation:

- `$WEBHOOK_ORIGIN_URL` — request URL with the URL secret replaced by `[redacted]`
- `$WEBHOOK_HEADERS`
- `$WEBHOOK_PAYLOAD`
- `$WEBHOOK_GATE_CONTEXT` — gate context serialized as JSON, or empty when absent

Legacy runs use a fresh `webhook:<agentId>:<name>:<requestId>` session unless
the gate returns a valid `sessionScope`. Langfuse uses the `webhook` surface
unless `langfuseTracing: false`. Gate context and Langfuse source URL metadata
also receive the redacted URL.

Durable prompts omit the URL secret and query string, as well as the
authorization, cookie and provider signature headers. Interpolated payload,
headers and gate context are clipped at 4,000, 1,000 and 1,000 characters,
respectively. The gate still receives its usual input.

## Frontmatter

A prompt file can start with YAML frontmatter to choose its model, reasoning,
and a gate script. The file is read on every request: edits apply to the next
call without changing `agent.yaml` or restarting the gateway.

```md
---
model: { provider: anthropic, model: claude-haiku-4-5 }
reasoning: low
script: scripts/check-alert.sh
scriptTimeoutMs: 30000
---
Review this alert: $WEBHOOK_PAYLOAD
Gate findings: $WEBHOOK_GATE_CONTEXT
```

| Key | Default | Meaning |
| --- | --- | --- |
| `model` | Agent default | `{ provider, model }`, both non-empty strings. Stored provider credentials determine authentication, including OAuth; no `mode` setting is needed. |
| `reasoning` | Agent default | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. |
| `script` | None | Gate path relative to the agent workspace. Absolute paths, `..` segments, and symlink escapes are rejected. |
| `scriptTimeoutMs` | `30000` | Positive gate timeout in milliseconds. |

For a sandboxed agent, each gate runs in its own container from `/workspace`.
It can use `/workspace/data` for writes and sees the agent's configured mounts.
Session uploads and conversation files are excluded. For an agent without
sandboxing, the gate runs on the gateway host from the agent's workspace.
See [script isolation](container-isolation.md#scheduler-scripts-and-webhook-gates).

`.sh` and `.bash` files run under Bash without an executable bit. Other files
need a shebang and `chmod +x`. Stdin receives the raw POST body or the serialized
query string for GET. The gate receives `WEBHOOK_AGENT_ID`, `WEBHOOK_NAME`,
`WEBHOOK_REQUEST_ID`, `WEBHOOK_ORIGIN_URL` (redacted), and
`WEBHOOK_HEADERS` (JSON) in its environment.

The last non-empty stdout line can return these JSON fields:

| Field | Meaning |
| --- | --- |
| `wakeAgent` | Only `false` skips the agent; otherwise it wakes. |
| `context` | Serialized into `$WEBHOOK_GATE_CONTEXT`, or appended to the prompt when that variable is absent. |
| `sessionScope` | A string that is non-empty after trimming selects `webhook:<agentId>:<name>:<sessionScope>`. The value is used verbatim, without character or length limits. Missing, non-string, empty, or whitespace-only values keep the per-request session. |
| `abort` | Only exact `true` with a valid `sessionScope` stops that session's active run, before deciding whether to wake. Without a valid scope it is ignored. |

A gate can skip a request:

```json
{"wakeAgent": false}
```

This skips the agent, creates no session or Langfuse trace, and logs one info
line: `[webhooks] <agent>/<name> gate: skipped`. Any other successful output,
including empty or non-JSON output, wakes the agent. A gate may return computed
context:

```json
{"wakeAgent": true, "context": {"knownError": true, "fixed": false}}
```

Context is serialized into `$WEBHOOK_GATE_CONTEXT`. If the template does not
use that variable, context is appended as `\n\nGate context:\n<context>`.
Request payloads and substituted values are never interpolated a second time.

Return the same scope for follow-ups in one external conversation. Agent and
webhook name remain part of the key, so scopes are isolated across agents and
webhooks. Follow-ups during an active run use the agent's configured queue
policy: default `queue` queues the turn, `interrupt` stops the current run, and
an active durable task forces `queue`. Normal session idle reset still applies.

For a stop signal that wakes the agent to post its final response:

```json
{"wakeAgent": true, "sessionScope": "<external-session-id>", "abort": true, "context": {"signal": "stop"}}
```

The abort waits for streaming to end, bounded by the existing abort timeout;
after that timeout, streaming state is cleared so the wake can proceed. This
is best effort, not a guarantee that provider execution has settled. It emits
no acknowledgement and does not pause the session's durable task; the woken
agent can pause it itself. Use `wakeAgent: false` with the scope and abort to
stop silently (leaving any durable task active). Unknown or idle sessions are
a harmless no-op and abort-only requests create no session. If the host lacks
abort support or an abort fails, the error is logged and the wake still proceeds.

Gate failures **fail open**: missing files, spawn errors, non-zero exits,
signals, and timeouts log an error with agent, webhook, reason and stderr tail,
then run the agent with the per-request session and no abort. Empty or non-JSON
output also wakes with no scope or abort. Gates are killed when the webhooks
extension stops. The HTTP response returns `{ ok: true, requestId }` immediately
with a fresh UUID on every accepted delivery, including retries. The gate sees
that UUID as `WEBHOOK_REQUEST_ID`. Durable uses the stable delivery ID
internally for deduplication.

Invalid YAML, unknown keys, invalid values, or a script path escaping the
workspace log an error naming the prompt file and do **not** run the agent.
An empty or comment-only frontmatter block is valid. Only `.md`/`.txt` prompt
files starting with a `---` line and a later closing `---` line are parsed;
unclosed blocks and inline prompts stay unchanged. A file that previously used
two such lines as Markdown horizontal rules is now interpreted as frontmatter.

## Verification and signatures

`verification` handles provider setup requests containing a configured header or
JSON payload field. Matching requests log only the configured field's value and
return the verification response without starting a run. Requests without the
field continue normal processing.

When `signingSecret` is configured, event deliveries require a valid GitHub,
Notion, or Zendesk HMAC-SHA256 signature. An unrecognized scheme or an empty or
unresolved secret fails verification. `$env:` references are supported. Payload
limit defaults to 1 MB and can be changed per webhook.

## Rotate URL secret

Use **Regenerate URL…** in the webhook's **⋯** menu, the `webhooks.rotate_secret`
tool, or the CLI:

```bash
pnpm mage webhooks rotate sales notion
```

The CLI prints the new URL for the operator. Running gateways detect rotated secrets without restart. Update the provider destination immediately after rotation.

Example prompt templates live under [`docs/examples/webhooks/`](examples/webhooks/).
