# Scheduler Extension

Yoplai scheduler stores jobs per agent and fires them on a recurring cron schedule or once at a specified time.

## Enable / disable

Add `extensions.scheduler` to `yoplai.json` to load scheduler routes and CLI support:

```json
{
  "extensions": {
    "scheduler": { "enabled": true }
  }
}
```

`enabled: false` is a runtime kill switch only. The extension still loads, and
HTTP API / `yoplai scheduler` commands still read and write per-agent
`cron/jobs.json` files. Timers do not start and jobs do not fire. Extension
shutdown prevents an already-pending tick from re-arming the timer.

## Run monitoring (experimental)

Set root `enableCronMonitoring: true` in `yoplai.json` to record run history
(default: `false`). `/api/capabilities` exposes `enableCronMonitoring`.
Scheduled job titles then link to `/agents/:agentId/schedules/:jobId/runs`.
The read-only page shows start time, duration, status (`running`, `ok`, `error`,
`interrupted`), run kind (`woke_agent`, `silent_tick`, `script_only`), exit code,
script/gate output, and errors, including for completed one-shot jobs.
The list refreshes every two seconds, keeping running runs pinned at the top
with a running indicator, so new runs appear without reloading.

`GET /api/schedules/:agentId/:id/runs` returns `{ runs: [...] }`, running first,
then newest first. Mine history is readable by its owner and eligible superadmins;
Team history is visible to agent members. Access follows the job's current
mode, so sharing a Mine job exposes its past runs. With the flag off the
endpoint returns 404 and titles stay plain text. A run becomes `ok` after
scheduler finalization, so you can trigger it again immediately unless another
run has already started. A timed-out job can still be busy while it stops.

Each run has one atomically replaced record at
`cron/runs/<jobId>/<runId>.json`, serialized with other per-agent scheduler
writes. It retains the effective prompt and original session storage owner
(`storageOwnerId: null` for shared Team storage). Successful uneventful quiet
runs remove their record, matching existing output suppression; failures and
woken-agent runs remain. Recording is latched at run start, so disabling the
flag mid-run still completes its record. Startup marks leftover running
records interrupted even when the flag is off. No backfill or pruning.

Click a run to open its trace. Finished agent runs open at the final assistant
output; scroll up for the prompt (including appended gate context), expandable
thinking, and tool calls with arguments, status, and results. Script-only and
silent ticks show their recorded gate output and outcome without a conversation.
Running traces refresh every two seconds (target visibility within five seconds),
showing thinking, text, tool calls, and buffered tool results before they are saved.
The view follows the bottom until you scroll up; scroll back down to resume.
Completion switches to the finished view automatically without a reload.

`GET /api/schedules/:agentId/:id/runs/:runId/trace` returns
`{ run, messages }`, where `messages` merges canonical full history with the live
turn while the run is running. It uses the same
flag and access checks as the runs list. The host's trusted full-history accessor
reads the run's recorded storage owner, so a Mine run remains readable after
switching the job to Team, even for another authorized member.
The live snapshot includes completed tool turns awaiting persistence and their
results, and must match the recorded storage owner. Already flushed messages
are not duplicated. Finished runs use persisted history only.

Runs with their own session return that exact session. For pinned sessions, the
run records `pinnedSession`; the trace starts at the first user message at or
after run start matching its recorded prompt, and ends before the next user
(including scheduler) message. No match returns an empty trace. Sequential ticks
are isolated, but concurrent writers or queued ticks may blur the slice: pinned
traces are best effort. Editing the job's session later does not change new runs'
recorded session mode.
For a running pinned session, live data is attached only when its initial prompt
matches the run's recorded prompt, preventing unrelated active turns from leaking
into the trace.

## Storage

Each agent owns its jobs:

```text
<workspace>/cron/jobs.json
<workspace>/cron/output/<job_id>/YYYY-MM-DD_HH-mm-ss.md
```

Disk shape omits `agentId`; it is implied by the workspace:

```json
{
  "version": 1,
  "jobs": [
    {
      "id": "morning-digest",
      "name": "Morning digest",
      "enabled": true,
      "schedule": {
        "cron": "0 8 * * *",
        "tz": "Europe/Paris",
        "startAt": "2026-05-19T07:00:00.000Z"
      },
      "model": { "provider": "anthropic", "model": "claude-sonnet-4" },
      "reasoning": "high",
      "payload": { "message": "Summarize overnight events." },
      "timeoutMs": 1800000,
      "createdAt": "2026-05-19T07:00:00.000Z"
    }
  ]
}
```

`model` is optional. When present, both `provider` and `model` are required and the scheduled run uses that model instead of the agent default. Jobs without `model` keep using the agent default.

`reasoning` is an optional top-level job field (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) that overrides the agent's configured reasoning level for that run. Jobs without `reasoning` keep using the agent default.

`timeoutMs` is an optional top-level job field: the per-run timeout in milliseconds for that job. Falls back to `extensions.scheduler.jobTimeoutMs`, then the 30-minute built-in default.

`credentialMode` is `"owner"` (Mine) or `"team"` (Team). Mine jobs are private to their `ownerUserId` and use the owner's personal credentials, falling back to team credentials when absent. An expired or revoked personal credential fails with a reconnect error. Team jobs have no owner, are visible and editable by everyone with agent access, and use only team credentials. Authenticated creation defaults to Mine; legacy ownerless and userless jobs remain Team. Switching to Team clears the owner; switching to Mine claims the job for the requester.

Recurring jobs count consecutive credential refusals from completed agent runs, including run-now, in the optional persisted `credentialRefusals` field (legacy jobs start at zero). The first two refusals keep the job enabled and report the refusal count; the third pauses it. Any completed non-refusal run, including rejection or timeout, resets the count; explicitly re-enabling also resets it. One-shot jobs do not change the counter. The top-level server-owned `pausedReason` stores the integration, connect-card path and pause timestamp across restarts. On pause, configured deliveries and owner notifications include an absolute reconnect link and the step to resume in the agent's Schedules tab. Owner jobs without delivery targets notify registered user channels once per pause; Slack DMs only the newest pairing in the agent bot's workspace. Missing pairings stay silent, and send failures or timeouts only log warnings. Team jobs never DM. The app shows a red Agents-link/card dot and chat banner only to the private owner or team-job managers with agent access, plus a "Paused: credentials" job badge. Resume clears the reason and alerts; any explicit `enabled` update clears the reason. Jobs paused before this feature are not backfilled. Re-enable it with the existing `enabled` setting after reconnecting; its normal schedule resumes. Agent rejections and timeouts keep the job enabled, even if a refusal was seen before the rejection or timeout. One-shot jobs retain their existing completion behavior.

`createdByUserId` records the authenticated creator and never changes when ownership changes. `GET /schedules` resolves `createdByDisplayName` server-side for Team jobs; their cards show "Created by <name>" or "Created by you". Legacy and hand-written jobs without a creator show no label.

In multi-user mode, eligible superadmins also see other users' Mine jobs in `GET /schedules`, with `ownerDisplayName` and an "Owned by <name>" label ("another user" if unavailable). They can read run history, traces, and latest output, but cannot pause, resume, change mode, delete, or run those jobs. Agent access checks still apply. Admins, members, single-user mode, and the `scheduler.list_jobs` agent tool keep their existing visibility.

Choose Team for channel delivery, "for the team"/"everyone", or shared routines; choose Mine for DM delivery, personal data ("my inbox", "my Drive"), or reminders. When unclear, ask "Private to you, or shared with the team?" After creation, say "Created as a private job" or "Shared with the team". Set `credentialMode` on create or update through the API or scheduler tools.

## One-shot schedules

Use `schedule: { "runAt": "2026-10-05T14:30:00Z" }` for a job that runs once. Exactly one of `runAt` or `cron` is required; recurring jobs still require `cron` and `tz`, and `startAt` remains a cron-only not-before floor. A missed `runAt` remains due and fires after gateway restart. After any completed run, including a failed script or agent run, the job is disabled; its output and job record remain available.

The API and `cron/jobs.json` accept an ISO 8601 timestamp with timezone. The CLI and agent tools also accept `in 30m` and `in 2h`, resolving these to an absolute timestamp when the job is created or updated. `scheduler list` displays one-shot schedules as `once <timestamp>` with an empty next-run column after completion.

Malformed `cron/jobs.json` logs one warning and is treated as empty for that
agent. In-process writes for one agent are serialized and atomically renamed,
so concurrent API/tool/run-state updates cannot overwrite newer job snapshots.
Scheduler shutdown waits for pending saves before returning, preserving completed one-shot jobs across restart.
Gateway hot reload also refreshes manual file edits.

## Job shapes: agent, script-only, gated

There is no `kind` field. A job's `payload` shape decides what fires. All three shapes can be created by writing/editing `cron/jobs.json` directly, through `POST`/`PATCH` on the HTTP API, or via the `scheduler.create_job`/`scheduler.update_job` agent tools — all three validate through the same `SchedulePayloadSchema`. The `yoplai scheduler` CLI has not been extended for `script`/`noAgent`/`quietOutput` yet; it still only creates plain agent jobs.

| Shape                          | Payload                             | What runs                                                                                                                                 |
| ------------------------------ | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Agent job (default, unchanged) | `message` only                      | `runAgent` with `message` as the prompt                                                                                                   |
| Script-only                    | `script` + `noAgent: true`          | The script's **exit code** decides `ok`/`error`. `runAgent` is never called. `message` is rejected on this shape.                            |
| Gated agent job                | `script` + `message` (no `noAgent`) | The script runs first as a $0 gate; its final stdout line decides whether `runAgent` fires at all.                                        |

`script` is a path relative to the agent's workspace directory (never absolute, never containing a `..` segment — see Containment below).

### 1. Agent job (today's behavior)

```json
{
  "id": "morning-digest",
  "name": "Morning digest",
  "enabled": true,
  "schedule": { "cron": "0 8 * * *", "tz": "Europe/Paris" },
  "payload": { "message": "Summarize overnight events." }
}
```

### 2. Script-only (`noAgent: true`)

Use this for deterministic recurring work where the script itself _is_ the job — token rotation, watchdogs, health checks. No tokens spent, no agent loop; success is decided mechanically from the exit code, so a failing script can never be misreported as a success.

```json
{
  "id": "rotate-token",
  "name": "Rotate API token",
  "enabled": true,
  "schedule": { "cron": "0 */6 * * *", "tz": "UTC" },
  "payload": {
    "script": "scripts/rotate-token.sh",
    "noAgent": true,
    "quietOutput": true
  },
  "timeoutMs": 60000
}
```

`quietOutput: true` skips writing an output file for uneventful runs (see below) — appropriate for a job that fires often and rarely has anything worth keeping.

### 3. Gated (`script` + `message`, wakeAgent gate)

Use this for a cheap, frequent check that should only spend tokens when something actually changed — file-change gates, threshold alerts, new-rows pollers.

```json
{
  "id": "watch-inbox",
  "name": "Watch inbox for new attachments",
  "enabled": true,
  "schedule": { "cron": "*/5 * * * *", "tz": "UTC" },
  "payload": {
    "script": "scripts/inbox-gate.sh",
    "message": "New attachments arrived. Triage them.",
    "quietOutput": true
  },
  "timeoutMs": 30000
}
```

## Calling agent tools from a script

Script-only and gated jobs can call the agent's tools through the gateway while
their script runs. Mine (`credentialMode: "owner"`) uses the owner's personal
connection with team fallback; Team uses team credentials only. The scheduler
checks the owner's agent access before starting an owner-mode script.

The gateway provides these environment variables when it supports script tool tokens:

| Variable | Value |
| --- | --- |
| `YOPLAI_TOOL_URL` | Base URL for gateway tool requests from the script |
| `YOPLAI_TOOL_SOCKET` | Unix socket path for HTTP requests when a sandboxed script uses socket transport |
| `YOPLAI_TOOL_TOKEN` | Temporary bearer token scoped to this agent and script run |
| `YOPLAI_AGENT_ID` | Job's agent ID |
| `YOPLAI_SESSION_ID` | Synthetic `scheduler:<jobId>:<runId>` session, separate from any pinned agent session |
| `YOPLAI_RUN_ID` | Unique script run ID, including when run monitoring is disabled |

The scheduler adds no raw provider credentials. Host scripts inherit the gateway
process environment. Sandboxed scripts use the configured sandbox environment
and receive the run variables listed above.

Send `POST <YOPLAI_TOOL_URL>/internal/tools` with JSON
`{ tool, args, agentId, agentToken, sessionId, runId }`. Optional `X-Agent-Id`
and `X-Agent-Token` headers must match the body when sent. These examples list
scheduled jobs; replace `tool` and `args` with the agent tool you need.

This shell script uses curl and jq over either transport.

```bash
#!/bin/bash
set -euo pipefail

set --
if [[ -n "${YOPLAI_TOOL_SOCKET:-}" ]]; then
  set -- --unix-socket "$YOPLAI_TOOL_SOCKET"
fi

jq -n '{
  tool: "scheduler.list_jobs",
  args: {},
  agentId: env.YOPLAI_AGENT_ID,
  agentToken: env.YOPLAI_TOOL_TOKEN,
  sessionId: env.YOPLAI_SESSION_ID,
  runId: env.YOPLAI_RUN_ID
}' | curl "$@" --silent --show-error --fail-with-body --max-time 30 \
  -H 'Content-Type: application/json' \
  --data-binary @- "$YOPLAI_TOOL_URL/internal/tools"

# Gated jobs must finish with their wake decision.
printf '\n{"wakeAgent": false}\n'
```

This Node.js script uses fetch over HTTP transport. Save it as an executable `.mjs` file.

```javascript
#!/usr/bin/env node
const env = process.env;
const response = await fetch(`${env.YOPLAI_TOOL_URL}/internal/tools`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  signal: AbortSignal.timeout(30_000),
  body: JSON.stringify({
    tool: "scheduler.list_jobs",
    args: {},
    agentId: env.YOPLAI_AGENT_ID,
    agentToken: env.YOPLAI_TOOL_TOKEN,
    sessionId: env.YOPLAI_SESSION_ID,
    runId: env.YOPLAI_RUN_ID,
  }),
});
if (!response.ok) throw new Error(`Tool request failed (${response.status})`);
console.log(await response.json());
console.log(JSON.stringify({ wakeAgent: false }));
```

The token is revoked as soon as the script runner settles, including failures,
spawn errors and timeouts. This can include a short stdio-drain or process-kill
grace period. New calls then return 403; calls still in flight return 409
`run cancelled`, and their late results are discarded. Cancellation is
cooperative: it cannot guarantee an external side effect stops.

Do not save or forward the token. The scheduler replaces its exact value with
`[redacted]` in captured stdout, stderr and errors before recording, logging or
delivery; encoded variants are not covered.

For host scripts, the URL uses the running gateway port and configured bind
host, with loopback for wildcard binds. A CLI `--host` override must agree with
that configuration. Sandboxed scripts use the configured
[gateway transport](../../../docs/container-isolation.md#gateway-transport).

## The wakeAgent gate

On a gated job (`script` + `message`) the scheduler runs the script first and parses its **final stdout line** (last non-empty trimmed line) as JSON:

| Final stdout line                                                                 | Result                                                                                                             |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `{"wakeAgent": false}`                                                            | **Silent tick** — no `runAgent` call, no tokens spent. Recorded as an `ok` run with the `ok (silent tick)` status. |
| `{"wakeAgent": true, "context": {...}}`                                           | Agent runs with `message` as the prompt, with the serialized `context` object appended.                            |
| `wakeAgent` key omitted, final line isn't valid JSON, or there's no stdout at all | **Defaults to `true`** — the agent runs with `message` unchanged.                                                  |

Non-zero exit or a timed-out script is always recorded as `error` (exit code + stderr) and the agent is **never invoked** — a watchdog that fails cannot fail silently into a false "ok".

`noAgent: true` jobs ignore the wakeAgent line entirely; only the exit code matters.

When the gate wakes the agent, the prompt sent to `runAgent` is:

```
<message>

Gate context:
<serialized context JSON>
```

(the `Gate context:` block is omitted when the gate didn't include a `context` value).

### Sample gate script: a file-change gate

A gate script must print exactly one JSON line as the _last_ line of stdout — everything before it is free-form and gets stored as the gate output in the run's log. This example wakes the agent only when the watched file's checksum changes.

```bash
#!/bin/bash
# scripts/inbox-gate.sh — wakes the agent only when inbox.json changed.
set -euo pipefail

STATE_FILE="data/gate-state/inbox.cksum"
WATCH_FILE="inbox.json"

mkdir -p "$(dirname "$STATE_FILE")"

if [ ! -f "$WATCH_FILE" ]; then
  echo '{"wakeAgent": false}'
  exit 0
fi

current_checksum=$(cksum < "$WATCH_FILE")
previous_checksum=$(cat "$STATE_FILE" 2>/dev/null || echo "")

if [ "$current_checksum" = "$previous_checksum" ]; then
  echo "no change"
  echo '{"wakeAgent": false}'
  exit 0
fi

echo "$current_checksum" > "$STATE_FILE"
new_count=$(jq 'length' "$WATCH_FILE")

echo "inbox.json changed, $new_count entries"
echo "{\"wakeAgent\": true, \"context\": {\"newCount\": $new_count}}"
```

This runs under `bash` because of its `.sh` extension (see Interpreter policy below), so it does not need the executable bit set. Every line before the final JSON line — `"no change"`, `"inbox.json changed, N entries"` — is captured as the gate's stdout and, on a woke run, shown in the output file's `## Gate Output` section.

## Script runtime

Scripts for sandboxed agents run in a fresh container from `/workspace`.
Use `/workspace/data` for writes with the default read-only workspace or use
workspace-relative paths such as `data/gate-state` from the working directory.
The script sees the agent's workspace and configured mounts, with session
uploads and conversation-file mounts excluded. A normal directory in the
workspace remains visible. See
[script isolation](../../../docs/container-isolation.md#scheduler-scripts-and-webhook-gates).
Scripts for agents without sandboxing run on the gateway host from the agent's
workspace directory.

## Interpreter policy

- `.sh` and `.bash` scripts run as `bash <script-path>` without requiring the executable bit.
- Other scripts run directly. Add a shebang and set the executable bit with `chmod +x`.

The runner captures stdout and stderr up to 64 KiB per stream and appends
`[output truncated]` when a stream exceeds the cap.

On timeout, the host runner kills the whole script process group, including
child processes. Script containers are cleaned up on failure, timeout, or
extension shutdown.

## Containment rules

`payload.script` must be a workspace-relative path:

- Absolute paths are rejected at schema-validation time (`payload.script must be a relative path contained in the agent root`).
- Paths containing a `..` segment are rejected at schema-validation time, same message.
- At fire time the resolved path's **realpath** is checked against the workspace directory's realpath, so a symlink inside the workspace that points outside it is also rejected (`script path escapes workspace: <script>`) — schema validation alone can't catch that, since it only sees the literal string.
- A script path that doesn't resolve to an existing file fails with `script not found: <path>`.

The agent tools `scheduler.create_job` and `scheduler.update_job` apply the
same containment, existence, and executable-bit checks when saving a new
`script`. Updates that leave `script` unchanged skip the check. Save the path
as `scripts/check-status.sh`. The script itself can use paths under
`/workspace` when it runs in a sandbox.

## Delivery (`deliver`)

When creating a job without a destination, the agent asks once whether to post results, offering only destinations available to that agent and requester. Private (owner) jobs get paired Slack DM options only; team jobs get channel options and require you to name the channel. The same offer applies when changing a job's payload, schedule or credential mode, but not when renaming or pausing/resuming it. Already naming a destination or declining avoids another question; no compatible destination means no question. A destination receives results and failure alerts according to the rules below.

A job may optionally push its result to comm-channel extensions, in addition to (never instead of) the
`cron/output/<job_id>/<ts>.md` file, which stays the default and canonical record. `deliver` is a **job-level**
field — a sibling of `payload`, not inside it — and delivery happens at the runtime level after a run resolves,
never as an LLM tool call. The agent must **not** call `*.send_message` itself for cron results; the scheduler
does it mechanically, the same way it decides success/failure from a script's exit code rather than trusting
the model to say so.

```json
{
  "id": "watch-inbox",
  "name": "Watch inbox for new attachments",
  "enabled": true,
  "schedule": { "cron": "*/5 * * * *", "tz": "UTC" },
  "payload": {
    "script": "scripts/inbox-gate.sh",
    "message": "New attachments arrived. Triage them.",
    "quietOutput": true
  },
  "deliver": [
    { "target": "slack", "channel": "C0123456789" },
    { "target": "telegram", "user": "12345" },
    { "target": "discord", "channel": "998877665544332211" }
  ],
  "timeoutMs": 30000
}
```

Each entry is `{ target, channel? | user? }` — `target` names the extension whose sink handles it (`slack`,
`telegram`, `discord`); exactly one of `channel` or `user` addresses the destination within that extension.
Empty/blank values are rejected at schema-validation time. `target`/`channel`/`user` are extension-specific
strings, not IDs the scheduler interprets itself — see each extension's own README for what its sink expects:
[discord](../discord/README.md#scheduler-delivery-sink), [slack](../slack/README.md#scheduler-delivery),
[telegram](../telegram/README.md#delivery-sink), [mattermost](../mattermost/README.md#delivery-sink).

### What gets delivered, and when a run stays silent

| Run                                                                       | Delivered text                                                                                            |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Agent job                                                                 | The runner's final response.                                                                              |
| Script-only job                                                           | Trimmed stdout. **Empty stdout delivers nothing** — a quiet success stays quiet.                          |
| Gated job, silent tick                                                    | Nothing — the gate chose not to wake the agent, and that is the point.                                    |
| Gated job, woke agent                                                     | The agent's response.                                                                                     |
| Any shape, run errored (non-zero exit, script timeout, or runner failure) | **Always delivered** — an error alert naming the job and the error text. A watchdog cannot fail silently. |

A successful run whose response or stdout is only the `NO_REPLY` token sends nothing and has no `## Delivery` section in its output file.

### Failure is a warning, not a run failure

Delivery is best-effort per target:

- A `target` with no registered sink at fire time, or a sink that throws, is recorded as a **warning** on the
  run and noted in the output file's `## Delivery` section (`<target>: warning: <message>`) — it does **not**
  flip the run's `ok`/`error` status.
- One failing target never blocks the others: every configured target is attempted independently.

Outcomes also land in runtime state as `state.lastDelivery: [{ target, ok, error? }]`, visible via
`scheduler.list_jobs`.

### Truncation

Delivered text is capped at **4000 characters** (fits Telegram's 4096-character message limit with room for
transport metadata) with a `[truncated]` marker appended when the cap is hit. Longer results are truncated,
never dropped.

### No irc sink

`packages/extensions/irc/` exposes no proactive send path — there is no `irc.send_message` agent tool or
exported send function to share, unlike discord/slack/telegram. A `deliver` entry with `"target": "irc"` has
no sink registered for it and is recorded as a delivery warning, same as any other unregistered target.

## Output files & `quietOutput`

Every run writes `<workspace>/cron/output/<job_id>/<ts>.md` by default, including `ok` and `ok (silent tick)` runs. Runtime state (`lastRunAtMs`, `lastStatus`, `lastExitCode`, `lastRunKind`, `scheduler.list_jobs`, CLI table) updates on **every** tick regardless of whether a file was written.

Opt in per-job with `payload.quietOutput: true` to skip the output file for **uneventful** runs only:

- a script-only run that exited 0 with empty (trimmed) stdout, or
- a silent tick.

Errors, woke-agent runs, and any run with non-empty output **always** write the file, even with `quietOutput: true`. `quietOutput: true` requires `payload.script` (it has no effect on a plain agent job).

### `Status:` values

The output file's `**Status:**` line (and `status_label` frontmatter key) is one of:

| Status                        | Meaning                                                                                                                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ok`                          | Plain agent job succeeded, or a script-only job exited 0.                                                                                                                                              |
| `ok (silent tick)`            | Gated job; the gate's final line said `wakeAgent: false`.                                                                                                                                              |
| `woke agent`                  | Gated job; the gate woke the agent and the agent run completed.                                                                                                                                        |
| `script failed (exit N)`      | The script exited non-zero; `N` is the exit code (also recorded as `exit_code` in frontmatter).                                                                                                        |
| `script failed (exit signal)` | The script was killed by a signal (not via the scheduler's own timeout).                                                                                                                               |
| `error`                       | Any other failure — the underlying agent run failed, or the script's own timeout fired (`script exceeded the <ms>ms timeout and was killed`). The full error text is always in the `## Error` section. |

For a woke-agent run, the file includes both the script's stdout (`## Gate Output`) and the agent's response (`## Response`). A script-only run's stdout is itself the `## Response`. `session_id` and `## Prompt` are only rendered when the run actually has one — script-only and silent-tick runs never start a session.

Each run writes hybrid frontmatter + readable markdown; a plain agent-job run looks like:

```md
---
job_id: "morning-digest"
agent_id: "devagent"
session_id: "scheduler:morning-digest:..."
run_type: cron
fired_at: 2026-05-19T07:00:00.000Z
finished_at: 2026-05-19T07:00:14.000Z
status: ok
duration_ms: 14000
status_label: "ok"
schedule: "0 8 * * * Europe/Paris"
---

# Cron Job: Morning digest

**Job ID:** morning-digest
**Run Time:** 2026-05-19 07:00:00
**Schedule:** 0 8 \* \* \* Europe/Paris
**Status:** ok

## Prompt

...

## Response

...
```

A script failure adds `exit_code` to the frontmatter and puts the error text under `## Error` instead of `## Response`; a woke-agent run adds a `## Gate Output` section before `## Response`, as described above.

## Schedule schema

Current schedule shape:

```json
{
  "cron": "0 8 * * *",
  "tz": "Europe/Paris",
  "startAt": "2026-05-19T07:00:00.000Z"
}
```

- `cron`: cron expression parsed by `cron-parser`
- `tz`: required IANA timezone
- `startAt`: optional valid ISO date anchor

Breaking change for old clients: old `interval` / `daily` schedule variants are
removed. Migration rewrites them to cron + timezone.

## HTTP API

```http
GET    /api/schedule-alerts
GET    /api/schedules?agent=<agent-id>
POST   /api/schedules
PATCH  /api/schedules/:agentId/:id
DELETE /api/schedules/:agentId/:id
GET    /api/schedules/:agentId/:id/tail
```

Create still takes `agentId` in the JSON body:

```bash
curl -X POST localhost:4000/api/schedules \
  -H "Content-Type: application/json" \
  -d '{
    "agentId": "devagent",
    "name": "Morning digest",
    "schedule": { "cron": "0 8 * * *", "tz": "Europe/Paris" },
    "model": { "provider": "anthropic", "model": "claude-sonnet-4" },
    "payload": { "message": "Summarize overnight events." }
  }'
```

Breaking change for old clients: update/delete/tail are agent-scoped paths.
Old non-agent-id paths (`PATCH /api/schedules/:id`, `DELETE /api/schedules/:id`)
are gone.

## CLI

```bash
yoplai scheduler add <agent-id> --cron "0 8 * * *" --tz Europe/Paris -m "..."
yoplai scheduler add <agent-id> --run-at "in 30m" -m "Remind me..."
yoplai scheduler add <agent-id> --cron "0 8 * * *" --tz Europe/Paris -m "..." --provider anthropic --model claude-sonnet-4
yoplai scheduler list [--agent <agent-id>]
yoplai scheduler update <agent-id> <job-id> --cron "*/30 * * * *" --tz UTC
yoplai scheduler update <agent-id> <job-id> --run-at "2026-10-05T14:30:00Z"
yoplai scheduler update <agent-id> <job-id> --provider openai --model gpt-5
yoplai scheduler rm <agent-id> <job-id>
yoplai scheduler tail <agent-id> <job-id>
```

A job-level model override resolves credentials for its provider independently
of the agent's default provider and auth mode. OAuth-only overrides such as
`openai-codex` require a host login (`yoplai auth login openai-codex`); sandboxed
runs receive only the short-lived access token for the providers authorized by
that run.

CLI can edit files while scheduler runtime is disabled.

## Agent tools

When `extensions.scheduler.enabled` is not `false`, agents receive scheduler tools for their own jobs only:

- `scheduler.list_jobs`
- `scheduler.create_job`
- `scheduler.update_job`
- `scheduler.delete_job`
- `scheduler.run_job` (manual run now, detached; same as `POST /api/schedules/:agentId/:id/run`)
- `scheduler.get_latest_output`

Tools accept either cron + timezone or `runAt`, generate job ids server-side, create enabled jobs by default, and support optional `sessionId`. They do not expose model or reasoning overrides. `create_job`/`update_job` accept `script`, `noAgent`, and `quietOutput` alongside `message`, following the same shape rules as the payload schema (see Job shapes above), plus an optional `timeoutMs`: the per-run timeout in milliseconds (default 30 minutes; falls back to `extensions.scheduler.jobTimeoutMs`, then the 30-minute built-in). `update_job` only changes payload fields you pass; omitted fields keep their existing value.

Run the isolated API and script-only gateway check separately from unit tests with `pnpm test:e2e:scheduler`. It allocates a free port and temporary `YOPLAI_HOME`, waits about one minute for a one-shot job, checks timing/output/disabled state, and removes the temporary home on exit.

`scheduler.get_latest_output` requires `jobId`. Call `scheduler.list_jobs` first and pass a returned `jobs[n].id`; optional `maxChars` bounds preview length from 1 to 20,000 characters (default 4,000). `Output not found` means job has not produced stored output yet.

## Hot reload

Gateway polls config, agent YAML files, and agent `cron/jobs.json` files every 5 seconds. Manual cron file edits refresh scheduler state without restart.
