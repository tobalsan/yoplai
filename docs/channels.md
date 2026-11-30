# Messaging channels

Yoplai supports Discord, Slack, Telegram, Mattermost, IRC, and Threadit.

## Set up a channel for one agent

In the web or desktop app, open the agent's settings and choose the channel under **Extensions**. Enter its settings and save. Use **Disable** to stop the bot or **Enable** to reuse its saved settings. An incomplete setup shows **Enabled, not connected** and names the missing settings.

The form writes settings under `extensions.<id>` in `agent.yaml`. It saves tokens and passwords in the agent's `.env` and keeps `$env:NAME` references in YAML. Shared bots are configured in `yoplai.json`.

| Channel | Per-agent fields |
| --- | --- |
| Mattermost | `url`, `token`, `dmEnabled`, and comma-separated `channelIds`. Enable DMs or add a channel to receive messages. |
| Slack | `token`, `appToken`, `dmEnabled`, and comma-separated `channelIds`. An empty list allows every channel the bot is in. |
| Telegram | `token`, comma-separated `allowedUsers` and `allowedChats`. An empty list allows nobody. |
| Discord | `token`. Add a nested `dm` or `guilds` policy in YAML for advanced routing. |
| IRC | `host`, `port`, `tls` (on by default), `nick`, optional `password` and `nickservPassword`, comma-separated `channelIds`, and `dmEnabled`. |
| Threadit | `baseUrl` and `token`. You can provide the URL first, run `threadit.register` from the agent's chat, and approve the account on the board. |

Existing top-level `mattermost`, `slack`, `telegram`, `discord`, and `irc` blocks still load and log a deprecation warning. Edit those settings in `agent.yaml` and use the app to enable or disable the channel.

Never commit bot/app tokens. Put them in `$YOPLAI_HOME/.env` or agent-local `.env` and reference with `$env:`.

## Channels bound to rooms

Room owners can attach a Slack or Mattermost channel through the [Rooms API](api.md#rooms).
Single-user gateways also accept Discord text and announcement channels.
The channel must be public or private, without external sharing, and have
a participating room bot that can run there under its current routing and
allowlist settings. In multi-user mode, link the owner's platform account
with `!pair` and make sure that account belongs to the channel too. A channel
can belong to one room at a time.

Mention the bot to run the room's agent with team credentials, room files,
workspace and core tools, and Code Mode when enabled. Room turns have no device
tools. A top-level mention and its answer appear in the room feed. A mention
in a thread continues that thread's own room conversation. After 24 hours
without an admitted mention, the thread leaves a digest in the room. A new
mention reopens it. Replies are single posts under the original mention or
in the existing thread. The gateway rechecks the binding, agent registration,
bot membership, and external sharing before posting. Channel participation
grants no access to the web room feed.

The bot reads one page of missed messages between mentions, up to 50, starting
at or after the binding date. The first top-level mention starts without
channel history. The first thread mention can read back to the thread root
within the binding window. The answering conversation keeps the imported
text as model context. It stays out of the room log, web feed, search,
`session_history`, and the memory keeper. Platform edits and deletions do
not revise already imported context. Unmentioned messages, attachments,
reactions, and agent commands do not trigger room runs. `!pair` still links
accounts.

- Slack verification uses `channels:read` for public channels and
  `groups:read` for private channels. History uses `channels:history` and
  `groups:history`. Internal customer-built apps have Tier 3 limits
  (50+ requests per minute). New installations of commercially distributed
  apps outside the Marketplace can be limited to 15 messages and one request
  per minute. [Slack API rate changes](https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps/)
- Mattermost reads posts since the previous mention or a page from the thread.
  The gateway keeps at most the latest 50 eligible posts from a channel read.
- If a history read times out, is rate limited, or lacks permission, the
  mention still runs. History reads use a single attempt.

## Discord

Supports guild channels, DMs, forum threads, reactions, slash commands, proactive tools, and delivery.

```json
{
  "extensions": {
    "discord": {
      "enabled": true,
      "token": "$env:DISCORD_BOT_TOKEN",
      "channels": {
        "CHANNEL_ID": { "agent": "my-agent", "requireMention": true }
      },
      "dm": { "enabled": true, "agent": "my-agent" }
    }
  }
}
```

Create Discord application, enable Message Content Intent, grant required permissions, and configure token/application id. Full policies, reactions, forum behavior, and commands: [Discord guide](discord.md).

### Durable conversations in Discord

Configure a per-agent Discord bot to use Durable. In single-user mode, a DM
from the sole entry in `dm.allowFrom` shares Main with web chat when Durable
is enabled for that owner. Verified unpaired DMs use one shared conversation
per sender on team credentials, including on multi-user gateways. Both
routes accept supported files and reply in the original DM.

In a served guild channel, mention the bot to start or continue the channel
conversation. A room binding takes precedence. Root mentions get a Discord
reply in the same channel. Public and announcement threads get their own
conversation and reply in the same thread. After 24 hours idle, a thread
digests into its channel conversation or bound room. At each eligible
mention, the bot fetches missed messages from Discord, beginning at the first
mention for unbound channels or the binding time for rooms. The parent
channel's policy applies to threads. Private threads use legacy routing in
unbound channels and are ignored in bound channels.

Type `!stop` to stop a Durable DM, unbound channel, or public thread turn.
Text `/stop` works when Discord sends it as a message. Text reset or compact
commands acknowledge continuity. Room-bound channels ignore these commands.
Discord replies are posted once with a receipt and capped at 2,000 characters.
Discord threads require guild channels. Joining group DMs uses the user OAuth
scope `gdm.join`, while Yoplai connects through bot-token gateway events.

Enable **Message Content Intent** and grant **View Channel**, **Read Message
History**, **Send Messages**, and **Send Messages in Threads** on served
channels. Discord documents that posting reopens an archived thread unless
it is locked. Validation used an isolated Yoplai gateway and a simulated
Discord API. Installed-app grants and archived-thread posting await real-app
verification. [Permissions](https://docs.discord.com/developers/topics/permissions) · [Threads](https://docs.discord.com/developers/topics/threads)

## Slack

Uses Bolt Socket Mode; no public callback URL is required for messages.

Prerequisites:

1. Create Slack app.
2. Enable Socket Mode.
3. Create app-level `xapp-` token with `connections:write`.
4. Install app and obtain bot `xoxb-` token.
5. Add scopes needed for mentions/history/chat/files/DM/reactions/users/commands.

```json
{
  "extensions": {
    "slack": {
      "enabled": true,
      "token": "$env:SLACK_BOT_TOKEN",
      "appToken": "$env:SLACK_APP_TOKEN",
      "channels": {
        "C01ABCDEF": {
          "agent": "my-agent",
          "requireMention": false,
          "threadPolicy": "always"
        }
      },
      "dm": { "enabled": true, "agent": "my-agent" }
    }
  }
}
```

Thread policy values are `always`, `never`, and `follow`. Channel/user allowlists, reaction notifications, thinking display, files, proactive threads, and per-agent bots are supported. Slash commands include `/new`, `/stop`, `/help`, and `/ping`; add them to Slack app manifest. Full reference: [Slack README](../packages/extensions/slack/README.md).

## Telegram

Telegram supports private/group routing and proactive delivery. Configure bot token/routing per [Telegram README](../packages/extensions/telegram/README.md).

## Mattermost

Works with self-hosted Mattermost and Mattermost Cloud (tested on 12.0). The bot is a Mattermost bot account; it listens on the WebSocket API and replies over REST, so it needs no public URL, slash command, or plugin.

```json
{
  "extensions": {
    "mattermost": {
      "enabled": true,
      "url": "https://chat.example.com",
      "token": "$env:MATTERMOST_BOT_TOKEN",
      "channels": {
        "CHANNEL_ID": { "agent": "my-agent", "requireMention": true }
      },
      "dm": { "enabled": true, "agent": "my-agent" }
    }
  }
}
```

The bot serves the public and private channels listed under `channels`. An enabled DM route can also serve group DMs. Legacy channel replies go under the triggering post. Configure a dedicated bot under `extensions.mattermost` in the agent's `agent.yaml`. The flat `channelIds` and `dmEnabled` fields also work in YAML.

The same bot URL and token also serve `yoplai notify --surface mattermost`. Configure the destination channel ID under `notifications.channels.<key>.mattermost`. Notify uses `extensions.mattermost` for the `--from` agent when configured and otherwise uses the root block. See [notification channels](configuration.md#notification-channels).

Use the server root for `url` (e.g. `https://chat.example.com`, including any deployment subpath), never a team URL; team scoping comes from the bot's team membership and channel IDs, and DMs are cross-team.

Server setup, as a system admin:

1. **Allow bot accounts.** System Console › Integrations › Bot Accounts › _Enable Bot Account Creation_: true.
2. **Create the bot.** Product menu › Integrations › Bot Accounts › _Add Bot Account_. Pick a username (people will mention it, e.g. `@yoplai`), a display name, and a description. Keep the role _Member_. Leave `post:all` and `post:channels` unchecked: the bot only posts where it is a member.
3. **Copy the token.** Mattermost shows the bot's access token once, after creation. Put it in `$YOPLAI_HOME/.env` (or the agent's `.env`) as `MATTERMOST_BOT_TOKEN=...` and reference it as `$env:MATTERMOST_BOT_TOKEN`. To replace it later, use _Create New Token_ on the bot's card, then delete the old one.
4. **Add the bot to teams and channels.** A bot created from a team's Integrations page is in that team. Add it to other teams from System Console › User Management › Teams › _Add Members_. In each channel it should serve, public or private, run `/invite @yoplai` or use _Add Members_.
5. **Find the channel ID.** Channel name › _View Info_, or the channel's ⋮ menu. Put it under `channels`.
6. **Direct messages.** People open a DM with the bot like with anyone. Set `dm.agent` (shared bot) or a `dm` block (per-agent bot). Use `dm.allowFrom` to restrict who may write.

Behind a reverse proxy, `/api/v4/websocket` must pass WebSocket upgrades (the Mattermost web app needs this too). Mentions, threads, `!new`, reactions, files, reconnection, tools, and delivery are in the [Mattermost README](../packages/extensions/mattermost/README.md).

Human senders can use `!pair` to link their Yoplai identity through a ten-minute, single-use link sent by DM. Multi-user sign-in and a matching email visible to the bot are required. Linked runs use that user's personal credentials and agent access; thread storage ownership stays unchanged. Manage links in **Account connections**; see [Account linking](../packages/extensions/mattermost/README.md#account-linking).

## Slack and Mattermost DMs in Durable Main

With Durable mode enabled, an allowed 1:1 DM from a paired sender with agent
access lands in that person's web Main. Slack bots need the `im:read` scope
to verify the DM. [Slack scopes](https://docs.slack.dev/reference/scopes/im.read/)

Single-user gateways bind a DM to the local Main only when the routing bot
has exactly one `dm.allowFrom` entry and it matches the sender. Each bot's
allowlist is evaluated separately. If you configure several single-sender
bots for one agent, their senders share that agent's local Main.

Eligible top-level DMs can include files or consist entirely of attachments.
The agent receives the uploaded files and the web feed displays their names
alongside the typed message.

A reply inside a DM thread opens a private Durable child and answers inside
the same thread. The child uses the DM owner's credentials and appears in
their web thread list. After 24 hours idle, Main receives a digest. A later
reply reopens the child and the next idle period produces another digest.

Use `!stop` to stop the active Main turn from the DM or the active child turn
from inside the thread. An idle conversation replies “Nothing is running.”
Slack's registered `/stop` targets Main because app slash commands run
outside message threads. [Slack slash commands](https://docs.slack.dev/interactivity/implementing-slash-commands/)
`!new`, `!reset`, `/new`, `!compact`, and `/compact` reply that the
conversation is continuous. Mattermost handles these commands as message text.
`!pair` opens the account-linking flow.

Paired senders with Durable mode off use legacy routing. Eligible Durable
replies return as one post through the receiving bot. Long Main replies link to the web feed when a base URL is
configured. The feed shows an uncertain delivery when the gateway cannot
confirm the post. These deliveries require manual checking and are never
retried automatically.

## Shared Durable conversations in Slack and Mattermost

Active agents without a sandbox use one conversation per unpaired 1:1 DM
sender, group DM, or served channel without a room binding. Personal Durable
settings apply to paired DMs. A room binding takes precedence for channels.
Shared turns and their threads use the agent's team credentials and their own
memory and history. They offer workspace tools, core tools such as `send_file`,
and Code Mode when enabled. Device tools are unavailable.
The web feed, thread list, search, and room routes omit shared conversations.

- **Unpaired DMs** answer each allowed message in the same DM. After pairing,
  the first DM eligible for Durable Main closes idle open children into the DM,
  adds one digest line to Main, and archives the DM conversation. An active
  turn or queued input defers the digest to the next eligible DM. Pairing
  followed only by web chat leaves the digest pending. If the sender later
  unpairs, their next DM starts a fresh shared conversation. A platform retry
  across the pairing transition can be admitted once in each conversation.
- **Group DMs and channels** answer on a bot mention. The first mention sets
  the history floor and imports no history. Later mentions read up to 50
  missed root posts or replies in the current thread. History stays in the
  model input and reflects platform edits and deletions at read time. A
  history error or timeout leaves the turn free to run. Slack uses its
  channel routes for group DMs. Mattermost uses a configured channel route
  or its DM route and sender allowlist. A group served only by the Mattermost
  DM route is ignored when the agent is ineligible for Durable.
- **Threads** answer in the original thread and leave a digest in their
  shared parent after 24 hours idle. Later replies reopen the child. Closing a
  group DM thread also writes one model-visible line in each current paired
  participant's Main if they have agent access and Durable enabled.
- **Commands and delivery** use the current place. Any participant can use
  `!stop`. Slack's native `/stop` targets the group or channel parent.
  `!new` and `/compact` acknowledge continuity. Replies go to the
  original place through the receiving bot. A pending reply survives a
  restart. An unconfirmed send is marked uncertain and requires manual checking.

Slack bot scopes for `conversations.history` and `conversations.replies` are
`channels:history`, `groups:history`, `im:history`, and `mpim:history`
for the respective surfaces. Use the corresponding `:read` scopes for
conversation and membership verification. Subscribe to `message.im` and
`message.mpim` for DMs, `app_mention` for channel mentions, and
`message.channels` and `message.groups` for channel text commands. Slack's
native `/stop` uses the app's slash-command registration. [Slack history](https://docs.slack.dev/reference/methods/conversations.history/) · [Slack thread history](https://docs.slack.dev/reference/methods/conversations.replies/) · [Slack conversation membership](https://docs.slack.dev/reference/methods/conversations.members/) · [Slack events](https://docs.slack.dev/reference/events/)

Mattermost uses the bot's `posted` WebSocket events, bot membership, and the
`read_channel` permission for root and thread reads. Slack scopes and
Mattermost permissions were checked against the provider references. The
credential and event calls were exercised with local test peers. Installed
workspace grants and live service responses remain unverified. [Mattermost API](https://docs.mattermost.com/api/)

## IRC

IRC supports TLS/plain connections, channel and DM routing, mention/reply-all policies, batching, context, and safe reply formatting. See [IRC README](../packages/extensions/irc/README.md).

## Threadit

Threadit is a polling channel: an agent with a Threadit agent-account token answers messages that mention it or reply to it. Configure `extensions.threadit.token` (`$env:THREADIT_TOKEN`) in `agent.yaml` and `baseUrl` in the agent or root `extensions.threadit`. Replies, 👀/✅ reactions, activities, stop requests, and restart recovery are described in the [Threadit README](../packages/extensions/threadit/README.md).

Human senders can use `!pair` to receive a ten-minute, single-use linking URL in the thread. Set an email in the Threadit profile first; it must match the signed-in Yoplai email. Linked runs use that user's personal credentials and agent access, with a distinct requester per human and shared thread storage. Manage links in **Account connections**; see [Account linking](../packages/extensions/threadit/README.md#account-linking).

## Channel context

Inbound Slack/Discord/Mattermost runs append normalized channel context to system prompt and canonical history, including source, place, conversation type, sender, and available thread/history metadata. Gateway/web/CLI runs do not receive messaging channel context.

## Proactive delivery

Scheduler jobs can deliver results to registered Discord, Slack, Telegram, or Mattermost sinks. Agent tools may also send messages/create threads where extension permits. Missing/failed delivery target is recorded without changing scheduler run outcome.

## Heartbeat

Heartbeat alerts use configured transport and requires scheduler. See [Scheduling](scheduling.md).
