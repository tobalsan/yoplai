# Yoplai documentation

`README.md` covers simplest local installation. This index links advanced configuration and operations.

## Operate Yoplai

- [Configuration](configuration.md) — v3 instance and agent settings, environment, networking
- [Session model routing](model-routing.md) — locks, quota ownership, shadow rollout, enforcement and rollback
- [Self-hosting](self-hosting.md) — background service, server exposure, upgrades, backups
- [Durable operations](durable-operations.md) — cutover, rollback, retries across a flip, shell and runner combinations
- [Container isolation](container-isolation.md) — Docker sandboxes and OneCLI
- [Data layout](data-layout.md) — config, credentials, sessions, history, media, project files

## Connect and automate

- [Extensions](extensions.md) — extension model, catalog, multi-user mode, owning references
- [Channels](channels.md) — Discord, Slack, Telegram, and IRC
- [Webhooks](webhooks.md) — external HTTP triggers
- [Scheduling](scheduling.md) — cron jobs, heartbeat, and nightly dreams
- [OAuth](oauth.md) — Pi provider authentication and extension OAuth
- [Personal credentials from Slack](slack-credential-connect.md) — one-link pairing/connect flow and extension OAuth hook

## Use and extend

- [Web UI](web-ui.md) — routes, chat, projects, and navigation
- [CLI](cli.md) — command families and remote targeting
- [API](api.md) — HTTP and WebSocket surface
- [Projects](projects.md) — project/slice documents, subagents, Space workflow
- [Models and skills](models-and-skills.md) — custom providers and agent resources
- [Development](development.md) — dev modes, remote web development, validation

## Specialized references

- [Discord reference](discord.md)
- [Google Drive OAuth setup](oauth-google-drive-setup.md)
- [End-to-end validation](validation_e2e.md)
- [LLM repository map](llms.md)

Extension package READMEs remain authoritative for exhaustive extension-specific schemas and behavior.
