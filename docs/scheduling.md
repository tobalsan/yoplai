# Scheduling and periodic work

Scheduler extension owns cron jobs, scripts/gates, run outputs, and delivery. Heartbeat and nightly dreams are related periodic services with distinct configuration.

## Enable scheduler

```json
{
  "extensions": {
    "scheduler": { "enabled": true }
  }
}
```

Jobs live in `<agent-workspace>/cron/jobs.json`; output lives under `cron/output/<job-id>/`.

Jobs created by a signed-in user through chat or the web UI record that user as `ownerUserId` and default to `credentialMode: "owner"`. Owner mode uses the owner's personal connection when present, otherwise the team connection; a personal connection needing reconnection stops the run and reports which integration to reconnect. Team mode uses only team credentials. Existing jobs and jobs created from config or without a signed-in user default to team mode. The mode can be changed through scheduler tools or the web UI.

## Durable mode

When an eligible owner's job reaches the agent, the tick runs in a private
`job:<job id>:<fire time in ms>` conversation seeded from the owner's Main.
It uses the agent's configured model with background authority. Main gets one
`<job name> · job` digest after settlement, including failed or stopped ticks.
A retry for the same tick and gateway restart recovery reuse that digest.

On multi-user gateways, eligible team jobs have one Durable parent named
`teamjob:<job id>`. Each tick uses team credentials and starts with the
parent's earlier digests and shared memory. It has workspace tools, Code Mode
when enabled, and core tools. Device, memory, and turn-plan tools are
unavailable. The parent gets one digest per settled tick. Gateway admins can
read the digests and child transcripts through the [team runs API](api.md#team-runs).

The scheduler still sends responses to configured delivery targets. The shared
cron output omits the response and records run status and metadata, and the
ledger links to the tick key. Device-required jobs, pinned sessions, jobs on
ineligible agents, and jobs whose owner has Durable mode off use the existing
path. Script-only runs and gates that skip the agent produce their usual output.

## CLI

```bash
yoplai scheduler add my-agent --cron "0 * * * *" --tz UTC \
  -m "Run hourly check"

yoplai scheduler add my-agent --cron "0 9 * * *" \
  --tz America/New_York \
  -m "Generate standup" \
  --provider anthropic --model claude-sonnet-4

yoplai scheduler list --agent my-agent
yoplai scheduler run my-agent <job-id>
yoplai scheduler tail my-agent <job-id>
yoplai scheduler rm my-agent <job-id> -y
```

Manual run uses same execution/output path, works for disabled jobs, and does not shift next cron fire. Concurrent execution of same job is rejected/skipped.

Scheduler supports plain agent prompts, script-only jobs, wake-agent script gates, quiet outputs, model/reasoning overrides, timeouts, and channel/user delivery. For exact JSON schemas, script security, tool fields, and examples see [scheduler README](../packages/extensions/scheduler/README.md).

## HTTP example

```bash
curl -X POST http://127.0.0.1:4000/api/schedules \
  -H 'Content-Type: application/json' \
  -d '{
    "name": "Hourly check",
    "agentId": "my-agent",
    "schedule": { "cron": "0 * * * *", "tz": "UTC" },
    "payload": { "message": "Run hourly check" }
  }'
```

Scheduler hot-reloads config, agent YAML, and cron files. Enabled agents receive self-only scheduler tools.

## Heartbeat

Heartbeat periodically asks agent to check in and only alerts configured channel on notable response.

```yaml
heartbeat:
  every: 30m
  prompt: Check on your human
  ackMaxChars: 300
```

Agent replies containing `HEARTBEAT_OK` within acknowledgement limit are not delivered. Empty response is also quiet. Alerts and errors write output under `cron/output/__heartbeat__/`. Heartbeat requires scheduler enabled; otherwise it logs warning and does not run.

## Nightly dreams

Dreams consolidate durable lessons from recent sessions:

```yaml
dream: true
# or
dream:
  enabled: true
  time: "02:30"
  provider: anthropic
  model: claude-sonnet-4
```

`provider` and `model` must be paired. State and journals live in agent `dreams/`; successful run advances consolidation window.

Global overrides:

```json
{
  "dream": {
    "prompt": "Custom consolidation instructions...",
    "timeoutMs": 1800000,
    "coldStartHours": 24
  }
}
```

Run now or inspect without mutation:

```bash
yoplai dream my-agent
yoplai dream my-agent --dry-run
```
