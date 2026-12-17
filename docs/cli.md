# CLI

Build gateway before using repository-local CLI:

```bash
pnpm build
pnpm mage --help
```

To install the CLI from your checkout, put the pnpm global bin directory on your PATH:

```bash
pnpm build
pnpm add --global "link:$PWD/apps/gateway"
mage --help
```

## Command families

```text
mage gateway ...          run or manage gateway (`idle` checks for running work; `restart` refuses unless idle, `--force` overrides)
mage agent list           list agents
mage agents migrate       migrate centralized v2 agents to v3 folders
mage agents trash         list entries in the local agent trash
mage agents restore <entry>  restore an agent to its original workspace
mage send ...             send agent message
mage notify ...           send Discord, Slack or Mattermost notification
mage models refresh       refresh Pi's cached model catalogs
mage model-routing report --since <ISO-date>  evaluate fresh shadow sessions (`--until`, repeatable `--agent`, `--json`, `--out`), score `--labels <file>`, and replay stored text through the configured OpenAI endpoint with `--replay-classifier openai/<model>` and `--yes` or interactive confirmation
mage auth ...             provider OAuth login/status/logout
mage user token ...       multi-user bearer token management
mage scheduler ...        cron job management
mage subagents ...        standalone CLI subagent runtime
mage orchestrator ...     tracker orchestrator management
mage webhooks rotate ...  rotate webhook URL secret
mage dream ...            run/inspect nightly consolidation
mage eval run ...         headless eval turn
```

Use `--help` for current flags. Extension command details:

- [Scheduler README](../packages/extensions/scheduler/README.md)
- [Subagents README](../packages/extensions/subagents/README.md)
- [Orchestrator README](../packages/extensions/orchestrator/README.md)

## Common examples

```bash
pnpm mage agent list
pnpm mage send -a my-agent -m "Hello"
pnpm mage notify --channel default --message "Build finished"
pnpm mage notify --from my-agent --channel default --surface mattermost --mention alex --message "Build finished"
pnpm mage subagents profiles
pnpm mage models refresh
pnpm mage auth status
```

`notify --surface` accepts `discord`, `slack`, `mattermost`, or `all` (the default). `all` sends to every surface configured on the channel key; `both` is a compatibility alias. For Mattermost, `--mention` takes a username, not a user ID: `alex` or `@alex` prefixes `@alex`. An ID is used as given and will not ping a user. Discord and Slack mentions still take user IDs. Mattermost credentials come as a pair from the `--from` agent's `mattermost` block, otherwise root `extensions.mattermost` (see [notification channels](configuration.md#notification-channels)).

## Remote gateway targeting

HTTP CLI URL precedence:

1. `MAGE_API_URL`
2. `MAGE_URL` compatibility alias
3. `apiUrl` in `$MAGE_HOME/mage.json`

Token precedence:

1. `MAGE_TOKEN`
2. config token

```bash
MAGE_API_URL=https://host.example \
MAGE_TOKEN=... \
pnpm mage subagents list
```

Local config commands use `--config` then the [default config search](configuration.md#legacy-yoplai-names).

## Agent migration

```bash
pnpm mage agents migrate --help
```

This converts v2 centralized `agents[]` to v3 per-agent `agent.yaml`.

## Agent trash

Use `mage agents trash` to find an entry, then run
`mage agents restore <entry>` on the gateway that owns it. Restore puts
the workspace and Durable store back in their original locations and re-adds
the agent's explicit discovery rule if it was removed. A running gateway picks
up the restored agent at its next config reload or restart.

Restore requires the original ID and paths to be free. The agent returns
unpinned and ungrouped, with its chats, threads, and memory.

## Runtime subagent report-back

From Durable Main, a private thread, a room root, or a web room thread, add
`--report-back` to `mage subagents start` to wake that conversation when the run
ends. `--report-to <target>` also enables reporting. Targets are `main`,
`thread:<id>`, `room:<roomId>`, and `room:<roomId>/thread:<threadId>`.
For rooms, the target must exactly match the calling conversation and the CLI
must authenticate as its owner. `--report-instruction <text>` gives the parent
a private instruction.

Resume from a room shell to use its current membership. Resume from a terminal
without report options to keep the stored target and membership. See the [Subagents README](../packages/extensions/subagents/README.md#cli-examples).
