# Subagents Extension

The `subagents` extension lets agents delegate to the gateway's Pi SDK models. Host
agents can also delegate to installed coding CLIs. The native `subagent` tool and the
`yoplai subagents` CLI use the same run store.

Single-user gateways load it by default. On multi-user gateways, add
`"subagents": {}` under `extensions` in `yoplai.json` to opt in. Disable it
with `extensions.subagents.enabled: false` at the gateway or agent.
The gateway must be running for `yoplai subagents ...` commands.

Durable Web chat shows live progress for native starts and resumes in Main and private threads. Async runs also appear above the composer. Dispatch rows open the log, stop active runs, copy the run ID, or jump to the current attempt’s async report.

## What It Owns

- Pi SDK sessions and CLI process lifecycle for `codex`, `claude`, and `pi`
- Run metadata, state, progress, raw logs, and normalized log reads
- Resume, interrupt, archive, unarchive, and delete actions
- Realtime `subagent_changed` websocket broadcasts
- Parent-scoped run filtering for ChatView, Board, and other extensions

Host callers can choose an existing `cwd`. Sandboxed callers use the parent's
container and always work in `/workspace`.

## Storage

Runs are stored under:

```text
$YOPLAI_HOME/sessions/subagents/runs/<runId>/
  config.json
  state.json
  progress.json
  logs.jsonl
  history.jsonl
  pi-session.jsonl  # Pi session persistence
```

Run ids are opaque and stable, for example:

```text
sar_mabc1234xyz
```

## Parent Scopes

Parents are metadata used for filtering. The runtime stores them but does not
interpret them.

Common parent strings:

```text
agent-session:<agentId>:<sessionKey>
board:<boardId>
projects:<projectId>
```

Use parents to keep each surface focused. For example, Board can show runs for
the selected chat session with `agent-session:lead:main`, or broader board work
with `board:main`.

## Profiles

Profiles live in `yoplai.json` under `extensions.subagents.profiles`.

```json
{
  "extensions": {
    "subagents": {
      "maxActiveRuns": 8,
      "profiles": [
        {
          "name": "Researcher",
          "runtime": "pi-sdk",
          "provider": "openai",
          "model": "gpt-4.1-mini",
          "description": "Summarize workspace findings"
        },
        {
          "name": "Worker",
          "cli": "codex",
          "model": "gpt-5.3-codex",
          "reasoningEffort": "medium",
          "labelPrefix": "worker"
        }
      ]
    }
  }
}
```

Pi SDK profiles require `provider` and `model` and can set `reasoningEffort`
or `thinking`. Use the native tool to start and resume Pi SDK runs. HTTP
and CLI callers receive 400 for those actions and can still list, inspect,
stop, archive, and delete their runs. CLI and API callers can override
`cli`, `model`, and `reasoningEffort` on CLI profiles.

## Native tool

`start` takes a conversation-unique `label`, a `prompt`, and either a `profile`
or a gateway `provider` and `model`. Ad hoc runs accept `reasoningEffort`.
`cwd` defaults to the calling agent's workspace. Pi SDK children have
`read`, `bash`, `edit`, and `write`. A host child's shell uses the agent's
environment with `YOPLAI_CONVERSATION_*` removed.

`resume` takes a `runId` and a new `prompt` and continues the saved session.
Both actions default to `mode: "sync"`, return the attempt's final answer,
and stop when the calling turn stops. Parallel sync calls can overlap.
Use `mode: "async"` for report-back into Durable Main or a private thread.
`start` accepts an optional `reportInstruction` in async mode.
The prompt lists configured profiles first, then fast and strong gateway models
with configured credentials. Pi callers also see their current model. Ad hoc
starts from CLI runtimes use gateway models and gateway credentials. Sandboxed
callers get the same gateway model suggestions and see Pi SDK profiles.

Call `{ "action": "models", "provider": "orchard", "query": "small" }` to find
more targets. Both filters are optional. The provider matches exactly and the
query matches model IDs or names without regard to case. Results include
separate `provider` and `model` values, the display name, context window, image
input, reasoning, and whether the model is free. If results are truncated,
narrow the filters. An unknown model or profile error suggests valid targets.

Set `extensions.subagents.builtinModels: false` in `yoplai.json` to hide generated
suggestions in prompts and errors and disable the `models` action. Explicit
provider and model starts remain available.

CLI runtimes can impose their own MCP deadlines. Keep sync work short
on those runtimes and use async for longer work in eligible conversations.

Sandboxed agents can use Pi SDK profiles or a gateway provider/model.
Durable sandboxes also support async report-back. Legacy containers support sync,
including a per-call `timeout` in seconds. Custom legacy images must contain
`/app/container/agent-runner/dist/env-server-main.js`.

Set `inheritTools: true` on a Pi SDK `start` or `resume` to share the parent's
extension tools, including MCP connectors, under the same conversation identity.
Each attempt defaults to workspace tools. Inheritance excludes gateway core
tools and delegation tools. Async inheritance also excludes device tools and
uses background authorization.

`status`, `logs`, and `stop` take a `runId`. Pass the previous `cursor` as
`since` to read the next page of logs. `list` takes an optional `status`
filter. All actions scope existing runs to the calling agent and owner.
The `maxActiveRuns` setting defaults to eight active runs per agent and owner.
This includes CLI starts attributed to the agent.

### Legacy profiles

Top-level `subagents` templates also resolve as runtime profiles while project
screens migrate to the runtime extension. Those templates use `cli`:

```json
{
  "subagents": [
    {
      "name": "Worker",
      "cli": "codex",
      "model": "gpt-5.3-codex",
      "reasoning": "medium",
      "type": "worker",
      "runMode": "worktree"
    }
  ]
}
```

## Authentication

With the multi-user extension enabled, all `/api/subagents` routes require
authentication, so CLI commands must send a bearer token. The CLI resolves it
from `YOPLAI_TOKEN`, falling back to the token cached by
`yoplai user token create --user <email>` (see the
[multi-user README](../multi-user/README.md#cli-yoplai-user-token)).
Without multi-user, no token is needed.

## CLI Examples

Start a Codex subagent in a repo:

```sh
yoplai subagents start \
  --cli codex \
  --cwd /Users/me/code/app \
  --label worker-a \
  --prompt "Implement the settings page"
```

Start with a model and reasoning effort:

```sh
yoplai subagents start \
  --cli codex \
  --cwd /Users/me/code/app \
  --label reviewer-a \
  --model gpt-5.3-codex \
  --reasoning-effort high \
  --prompt "Review the current diff"
```

Start from a profile:

```sh
yoplai subagents start \
  --profile Worker \
  --cwd /Users/me/code/app \
  --label worker-b \
  --prompt "Add tests for the billing flow"
```

Attach a run to the current lead-agent chat session:

```sh
yoplai subagents start \
  --cli claude \
  --cwd /Users/me/code/app \
  --label docs-worker \
  --parent agent-session:lead:main \
  --prompt "Draft API docs for the new endpoints"
```

Wake the agent that delegated a run from Durable Main or a private thread:

```sh
yoplai subagents start \
  --cli codex \
  --cwd /work/sample \
  --label inventory \
  --report-back \
  --report-instruction "Summarize the inventory" \
  --prompt "Count the items"
```

`--report-to main` or `--report-to thread:<id>` implies `--report-back` and
changes the destination within the same agent and owner. The CLI requires a
Durable Main or private thread origin, including when you specify a destination.
In multi-user mode, the bearer token must belong to the conversation owner.

Each completed, failed, or interrupted attempt sends its status, error when
available, instruction when supplied, and up to 2,000 characters from the end of
its last visible output.
The result starts a turn in an idle conversation or steers a busy one at its
next model boundary. Admission waits for idle while reply review or after-run
work is pending. A missing, closed, or room-backed target thread falls back to
the owner's Main. The receiving agent uses its tools to follow the instruction.
Omit these flags when you do not need a follow-up.

List active runs:

```sh
yoplai subagents list --status running
```

List runs for a parent:

```sh
yoplai subagents list --parent board:main
```

Inspect one run:

```sh
yoplai subagents status sar_mabc1234xyz
```

Read logs from the beginning:

```sh
yoplai subagents logs sar_mabc1234xyz --since 0
```

Resume a completed or interrupted run:

```sh
yoplai subagents resume sar_mabc1234xyz \
  --prompt "Continue with the remaining failing tests"
```

An opted-in run reports to the Durable conversation that called `resume`.
A terminal resume keeps the stored destination and instruction. In Durable
Main or a private thread, use `--report-back` or `--report-to` to enable reporting
on a quiet run. Use either flag with `--report-instruction` to set the instruction
for this attempt. A Durable resume clears the stored instruction unless it
supplies a new one.

Stop a running process but keep its run record:

```sh
yoplai subagents interrupt sar_mabc1234xyz
```

Hide a run from normal lists:

```sh
yoplai subagents archive sar_mabc1234xyz
```

Restore an archived run:

```sh
yoplai subagents unarchive sar_mabc1234xyz
```

Delete a run record and its files:

```sh
yoplai subagents delete sar_mabc1234xyz
```

For scripts and agents, add `--json` to receive machine-readable output:

```sh
yoplai subagents list --parent agent-session:lead:main --json
```

## HTTP API

The CLI calls the same gateway API used by web clients and extensions:

```http
GET    /api/subagents
POST   /api/subagents
GET    /api/subagents/:runId
POST   /api/subagents/:runId/resume
POST   /api/subagents/:runId/interrupt
POST   /api/subagents/:runId/archive
POST   /api/subagents/:runId/unarchive
DELETE /api/subagents/:runId
GET    /api/subagents/:runId/logs?since=0
```

Useful list filters:

```http
GET /api/subagents?status=running
GET /api/subagents?parent=agent-session:lead:main
GET /api/subagents?includeArchived=true
```

List and detail responses include `latestOutput` and `lastActiveAt`, so UIs can
render a compact overview without fetching logs for every run.

Runtime routes only expose the authenticated owner's runs. Older records
without an owner and single-user starts use `local`. `POST /api/subagents`
accepts an optional `agentId`. The CLI supplies it when
`YOPLAI_CONVERSATION_AGENT_ID` is set. Unattributed runs appear in the owner's
HTTP and CLI lists.

`POST /api/subagents` accepts an optional `reportBack` object:

```json
{
  "agentId": "scout",
  "owner": "local",
  "target": "thread:example",
  "instruction": "Summarize the inventory"
}
```

`target` accepts `main` or `thread:<id>`. Only `instruction` is optional.
The gateway returns `403` when a submitted `owner` differs from the
authenticated user. A resume can include `reportBack` to update an opted-in
run's destination. Set `enableReportBack: true` to apply it to a quiet run.
Native sync resume clears the destination and returns the answer directly.

## Realtime Events

The gateway sends runtime updates to the owner's sockets on multi-user gateways.

```ts
type SubagentChangedEvent = {
  type: "subagent_changed";
  runId: string;
  owner: string;
  parent?: { type: string; id: string };
  status: "starting" | "running" | "done" | "error" | "interrupted";
};
```

Clients should refetch `/api/subagents` or `/api/subagents/:runId` after this
event. Output-triggered updates are throttled.

## Operational Notes

- `resume` is rejected while a run is active.
- `interrupt` stops the attempt and keeps the run.
- `archive` hides the run from normal lists.
- `delete` removes the run directory.
- Labels are unique per parent.
- Raw CLI output stays in `logs.jsonl`; API logs are normalized for UI stability.
