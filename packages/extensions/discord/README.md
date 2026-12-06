# Discord Extension

The Discord extension connects Yoplai agents to Discord guild channels, DMs, reactions, slash commands, and forum-channel threads.

See [docs/discord.md](../../../docs/discord.md) for setup, config reference, forum-channel behavior, and the `discord.create_forum_thread` agent tool.

For a worked scheduler workflow, see [docs/examples/discord-forum-cron.md](../../../docs/examples/discord-forum-cron.md).

## Scheduler delivery sink

Registers as delivery sink id `discord`. A `deliver` destination's `channel` is sent to
directly (channel, thread, or DM-channel ID); `user` opens a DM via `POST /users/@me/channels`
first, then sends into it. Both reuse the same send path as the `discord.send_message` agent
tool, but the sink throws on failure instead of returning `{ ok: false }` — the scheduler
records that as a warning on the run.

```json
{ "target": "discord", "channel": "998877665544332211" }
```

## Thread unlock

Per-channel option `guilds.<id>.channels.<id>.threadUnlock` (default `false`), same meaning as on
Mattermost and Slack. On a Durable agent's unbound channels, a human reply with no mention in a
public or announcement thread counts as a mention when the thread was started from the agent's own
post, or when the agent was already mentioned in that thread since the gateway started. Replies by
bots always need a mention, room-bound channels stay mention-only, and the option reads the parent
channel's config. It takes effect on Durable per-agent bots; component bots accept the field but
have no Durable path.
