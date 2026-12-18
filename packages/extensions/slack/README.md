# Slack Extension

Connects Mage agents to Slack over Socket Mode. Routes channel messages,
direct messages, app mentions, and reactions to agents, and exposes agent tools
for proactively sending Slack messages.

## Enable / disable

The extension runs in two modes; both can be active at once.

### Component bot (shared)

One bot shared across agents, configured under `extensions.slack` in `mage.json`:

```json
{
  "extensions": {
    "slack": {
      "enabled": true,
      "token": "xoxb-...",
      "appToken": "xapp-...",
      "channels": {
        "C0123456789": { "agent": "main", "requireMention": false }
      },
      "dm": { "enabled": true, "agent": "main" }
    }
  }
}
```

`enabled: false` is a runtime kill switch: the extension still loads (so agent
tools remain available), but the component bot does not start.

### Per-agent bot

An agent can run its own bot with a dedicated app/token. Agent config now lives
in each agent's own folder as `agent.yaml`, so add a `slack` block there:

```yaml
# <agent-workspace>/agent.yaml
id: main
name: Main
model:
  provider: anthropic
  model: claude
slack:
  token: xoxb-...
  appToken: xapp-...
  channels:
    C0123456789:
      requireMention: false
  dm:
    enabled: true
```

## Progress recovery

Slack bots start even if saved progress cannot be recovered. An empty or corrupt
progress file is logged and treated as having no pending progress messages.

## File attachments

Send Markdown (`.md`, `.markdown`), text, CSV, JSON or Slack code snippets in a
DM or thread to give the agent the complete file. Snippets with other extensions
or no extension are saved as text with `.txt` appended to their display name.
Images (JPEG, PNG, GIF, WebP), PDF, Word, Excel and PowerPoint (`.pptx`, `.ppt`)
are also supported, up to 25MB per file. SVG remains web-only. In Durable mode,
attach files when mentioning the agent in an unbound channel or group DM, or
when replying in a thread the agent has unlocked.

If a text file cannot be downloaded or saved, the bot posts an error and passes
along any available preview clearly marked as truncated. Other files in the
message still get processed. Unsupported formats receive a threaded error.

## Routing

- **Channels** — keys under `channels` are Slack channel IDs (`C...` or older private-channel IDs beginning with `G`), with
  optional `requireMention`, `threadUnlock`, `threadPolicy` (`always` |
  `never` | `follow`), and a `users` allowlist. In the component bot each
  channel also takes an `agent` to route to; in a per-agent bot the agent is
  implied.
- **Group DMs** use `groupDm` in the same Slack block for both bot types.
  The component bot routes them to `groupDm.agent` or to the first agent by
  default. Subscribe to [`message.mpim`](https://docs.slack.dev/reference/events/message.mpim/)
  with `mpim:history` for replies without a mention.
- **Thread unlock** — `threadUnlock` (default `false`). With `requireMention`
  on and `threadUnlock: true`, one mention in a thread lets the bot answer later
  messages in that thread without a mention (in-memory; resets on gateway
  restart). With the default, every message needs a mention, threads included.
  Set `threadUnlock` at the top level of the Slack config to default it for
  channels and group DMs. A per-channel value overrides it for that channel.
- **Direct messages** — the component bot routes DMs via `dm.agent`; a per-agent
  bot just needs `dm.enabled`. Restrict senders with `dm.allowFrom`.
- **Mentions / reactions** — `app_mention`, `reaction_added`, and
  `reaction_removed` events are routed to the resolved agent. Reaction turns
  depend on `reactionNotifications` (`off` by default) per channel, or on `dm`
  for DMs; the reacted message's text is included and any reply is posted in
  its thread.
- **Proactive-DM replies** — see
  [Replies to proactive DMs](#replies-to-proactive-dms-private-agents-that-reach-out).

### Reply rules (defaults)

Set `requireMention` on a channel route or in `groupDm`. Set `threadUnlock` at
the top level to default it for channels and group DMs.

| Situation | Bot replies to |
| --- | --- |
| Channel listed, no flags | Mentions only (`requireMention` defaults `true`, `threadUnlock` `false`) |
| `requireMention: false` | Every message |
| `requireMention: true` + `threadUnlock: true` | Mentions; after a mention in a thread, all later messages in that thread until gateway restart |
| `channels` map set, channel not listed | Nothing |
| Component bot, `channels` omitted | Any channel, routed to first agent; mentions only |
| Component bot, `channels: {}` | Nothing |
| Per-agent bot, `channels` omitted or `{}` | Any channel; mentions only |
| Thread created with `slack.create_thread` (e.g. scheduled job thread) | Every message, no mention; binding is stored on disk and survives restart |
| Group DM, `groupDm` omitted or `{}` | Mentions in any group DM the bot is in |
| `groupDm: false` | Nothing |
| `groupDm: { allow: ["G0123456789"] }` | Mentions in listed group DMs |
| `groupDm: { allow: [] }` | Nothing |
| `groupDm: { requireMention: false }` | Every message in allowed group DMs (combine with `allow` to restrict IDs) |
| DM (`dm` enabled) | Every message; no mention |

Durable shared conversations still require a bot mention or an unlocked thread.

Gateway restart clears unlocked threads only; session-bound threads persist.

With `threadPolicy: always` (the default), each top-level channel message and
its thread replies share one session in the opener's store (personal if paired,
shared otherwise). Bindings survive restart and retain ingested attachments;
each turn still uses its sender's identity and credentials. Different senders
wait for separate turns when the thread is busy. These inbound bindings do not
bypass mention requirements or `threadUnlock`. `follow` and `never` retain
channel keys for top-level messages and thread keys for existing threads;
DM/main-session keys are unchanged.

When a message is queued during an active run, Slack replies once per
conversation/run with the running task (if active in the task ledger), elapsed
time, confirmation that the message is queued, and `!stop` to cancel the run.
Further queued messages receive an hourglass reaction instead. The reply follows
the route's thread policy. Proactive DM replies omit `!stop` because bang commands
are disabled for those senders. If run details are unavailable, Slack sends one
generic busy reply, then reactions.

`!new` in a bound thread clears its session and binding; the next admitted
message binds a new session to that sender. `!stop` targets the bound session.
If its history is unavailable, the next reply creates and binds a replacement
in the recorded owner's store. Legacy bindings without an owner continue to
use the requester's store.
A mention means `<@bot>`, an `app_mention` event, or a `mentionPatterns` match
(thread unlock triggers on `<@bot>`/`app_mention` only).

Other options: `historyLimit`, `clearHistoryAfterReply`, `mentionPatterns`,
`broadcastToChannel`, `showThinking`, `deleteThinkingOnComplete`.

Every inbound message's channel context includes `conversation_id` (the Slack
`D...`/`G...`/`C...` ID), so the agent can pass it straight to
`slack.get_channel_history`. Group DMs are labelled
`conversation_type: group_direct_message`.

## Replies to proactive DMs (private agents that reach out)

**Use case.** An HR agent holds private data, so only the HR team may chat with
it freely (`dm.allowFrom`). But HR also wants the agent to message employees
("Please confirm your start date", "Your leave request needs a document") and
let them answer — *without* opening the agent to everyone. `proactiveReplies`
does exactly that: anyone outside `allowFrom` can reply **only in the thread of a
DM the agent sent them**, and only a limited number of times.

```yaml
# agents/henry/agent.yaml
slack:
  token: $env:SLACK_BOT_TOKEN
  appToken: $env:SLACK_APP_TOKEN
  dm:
    enabled: true
    allowFrom:            # HR team: full, unrestricted DM access
      - U0HRLEAD01
      - U0HRPARTNER
    proactiveReplies:
      enabled: true
      maxReplies: 1       # each employee may answer each proactive DM once
    reactionNotifications: own   # a reaction on the agent's DM also reaches it
```

Flow:

1. The agent (or a scheduled job) calls `slack.send_message` with an employee's
   user ID (`U...`). The top-level message is recorded as a *proactive DM*.
2. The employee replies **in that message's thread** → the agent receives it
   (with the original message as `thread_starter`) and answers in the thread.
3. After `maxReplies` accepted replies, further replies in that thread are
   silently ignored. Omit `maxReplies` for unlimited replies.
4. Top-level DMs, replies under non-proactive messages, and slash commands from
   non-allowlisted users stay rejected. `!` text in an admitted proactive thread
   reply is processed as an ordinary message, without executing a command.
5. An admitted reply or reaction runs as the person's paired Mage account only
   if that account has access to the agent. Otherwise it runs with team
   credentials, like an unpaired person's, and a warning is logged.

| Option | Meaning |
| --- | --- |
| `dm.proactiveReplies.enabled` | Allow non-allowlisted users to reply in the thread of a proactive DM. |
| `dm.proactiveReplies.maxReplies` | Accepted replies per proactive message (≥ 1; omitted = unlimited). Counts only accepted replies; allowlisted users are never counted. |
| `dm.reactionNotifications` | `off` (default) \| `own` \| `all` \| `allowlist` — same semantics as the channel option (see below). |
| `dm.reactionAllowlist` | Users whose reactions count when `reactionNotifications: allowlist`. |

**Reactions** in DMs trigger a turn according to `reactionNotifications`:
`own` = reactions on the agent's messages, `all` = any message, `allowlist` =
only users in `reactionAllowlist`. A non-allowlisted user's reaction counts only
on a proactive DM. Reactions never consume `maxReplies`. The turn receives the
reacted message's text; a reply (if the agent gives one rather than `NO_REPLY`)
is posted in that message's thread. Tell the agent in its instructions what
reactions mean (e.g. ✅ = confirmed), otherwise it usually stays silent.

Notes:

- Only messages sent **after** enabling the feature are tracked
  (`$MAGE_HOME/slack-proactive-dm-notes.db`, table `proactive_dm_messages`).
  Only top-level sends are tracked; `slack.send_message` with `threadTs` is not.
- Replies must be in the thread; use `dm.threadPolicy` as usual for how the
  agent's own answers are threaded.
- Non-allowlisted participants' admitted replies and reactions share a stable
  `slack:<D-channel>` session key across proactive message roots. Thread bindings
  do not override this routing. Paired participants use their own session store;
  unpaired participants use the shared store with separate keys. Allowlisted
  participants continue to use `main`.
- Existing idle expiry and resets still apply; a stable key does not retain
  history indefinitely. Pairing changes the store without migrating history.
- Needs `im:history` and `reactions:read` scopes plus the `message.im`,
  `reaction_added`, and `reaction_removed` bot events.

## Agent tools

The extension contributes tools (via `getAgentTools`) to every agent, letting
agents **proactively** send Slack messages — independent of an inbound message.
This is the path used by scheduled jobs.

| Tool | Purpose |
| --- | --- |
| `slack.create_thread` | Post a thread parent to a channel ID (`C...`) or user ID (`U...`, delivered as a DM), bind it to the active agent session, and return the resolved channel + parent timestamp for follow-up replies. |
| `slack.send_message` | Send to a conversation or user ID via `channel`, or supply 1–8 Slack user IDs via `users`. Several users open or reuse one group DM. The result includes its channel ID and message timestamp. Pass `threadTs` for a thread reply. One-to-one DMs leave a one-time visibility note when the user replies. Markdown is converted to Slack mrkdwn and long messages are chunked. |
| `slack.add_reaction` | Add an emoji by `name` (for example `white_check_mark`). Omit both `channel` and `timestamp` to react to the current inbound message, or supply both for an explicit message. Ambiguous and non-message runs require an explicit target. Posts no text; final agent replies are still delivered normally. |
| `slack.list_channels` | List channel IDs + names (filterable by name substring) so agents can resolve/remember IDs. Backed by the `conversations.list` Web API. |
| `slack.join_channel` | Join a public channel by ID (`C...`) so the bot can read history and receive messages without a manual invite. Private channels still need an invite. Backed by the `conversations.join` Web API. |
| `slack.leave_channel` | Leave a channel by ID (`C...` or `G...`). Backed by the `conversations.leave` Web API. |
| `slack.list_users` | List user IDs + display names (filterable) for DM targeting. Backed by the `users.list` Web API. |
| `slack.get_channel_history` | Retrieve channel history by conversation ID (`C...`, `D...`, or `G...`) in newest-first order. Page backward by passing the previous result's oldest `ts` as `latest`. Thread metadata identifies threads; use `slack.get_thread_replies` to read them. Backed by the `conversations.history` Web API. |
| `slack.get_thread_replies` | Read a thread by conversation ID and parent `threadTs`, including the parent, in oldest-first order. Supports `limit`, `oldest`, `latest`, and `inclusive`; pass `nextCursor` as `cursor` until `hasMore` is false. Backed by the `conversations.replies` Web API. |
| `slack.canvas_list` | List canvases visible to the bot, optionally by channel, with page-based paging (`files.list` with `types=canvas`). |
| `slack.canvas_create` | Create a canvas from optional Markdown. Without `channel` it is private to the bot; share it with `slack.canvas_share`. |
| `slack.canvas_read` | Read a canvas (ID or URL) as Slack HTML (`files.info` + authenticated download), truncated to `maxChars`. Element ids are section ids for editing. |
| `slack.canvas_find_sections` | Find section ids by header type or contained text (`canvases.sections.lookup`). |
| `slack.canvas_edit` | Insert, replace, or delete canvas Markdown by section (`canvases.edit`). |
| `slack.canvas_share` | Grant channels or users read or write access (`canvases.access.set`). |
| `slack.canvas_delete` | Delete a canvas (`canvases.delete`). |
| `slack.list_lists` | List Slack Lists visible to the bot, optionally by channel, with page-based paging (`files.list` with `types=list`; undocumented by Slack but verified live). |
| `slack.list_read` | Read Slack List rows and, when non-empty, column IDs, names, types, and select choices needed for updates. |
| `slack.list_update_cells` | Update up to 100 typed cells in Slack List rows. |
| `slack.list_item_create` | Create a Slack List row with typed initial cell values. |
| `slack.list_item_delete` | Delete a Slack List row. |

### Bound thread handoffs

`slack.create_thread` is the handoff tool for scheduled or proactive work. It
posts the parent message first, then stores a binding from `(channel, parent
timestamp, agent)` to the active session. A later human reply in that Slack
thread resumes the bound session, rather than using normal channel or DM
routing. Bound replies stay in that same thread even if the channel's
`threadPolicy` is `never`.

The tool accepts either a channel ID or a user ID. A user ID opens a Slack DM;
the returned `channel` is the resolved DM channel ID, and `ts` is its parent
timestamp. Proactive DM sends made with `slack.send_message` leave a one-time
visibility note in the agent's main session on the recipient's next top-level
DM reply. A reply to a thread created with `slack.create_thread` instead
follows the thread binding and resumes the bound session; it does not leak into
the main session.

See [the Slack thread cron example](../../../docs/examples/slack-thread-cron.md)
for a complete scheduled handoff.

## Scheduler delivery

This extension registers a delivery sink under id `"slack"` for the scheduler's
`deliver` feature (see the [scheduler README](../scheduler/README.md)). A job's
`deliver` entry maps `channel` to `CHANNEL_ID[:THREAD_TS]` and `user` to a Slack user
ID (passed as the `channel` param on `chat.postMessage`, which is how Slack
DMs). The sink shares `slack.send_message`'s send path (chunking, mrkdwn
conversion, and the proactive-DM note), so a delivered cron result behaves the
same as a manual send for these purposes. Transport runs expose this destination
to extension tools as `origin`, preserving the reply thread for later delivery.

```json
"deliver": [{ "target": "slack", "channel": "C0123456789" }]
```

When a private recurring job pauses for credentials and has no delivery targets,
the scheduler can notify its owner through Slack's registered user notifier.
It sends one DM to the owner's newest account pairing in the agent bot's
workspace, using the same proactive-DM send path. No matching pairing, no bot
client, or single-user mode means no DM. Team jobs and jobs with delivery
targets use their existing delivery behavior; in-app pause alerts remain available.

### Client resolution

When a tool runs, it resolves a Slack Web API client in this order:

1. The live **per-agent** bot client (`getActiveBot(agent.id)`), if running.
2. The live **component** bot client (`getComponentBot()`), if running.
3. A token-only `@slack/web-api` `WebClient` built from the agent's `slack.token`
   (in `agent.yaml`), falling back to `extensions.slack.token`.

Step 3 means proactive sends work even when no Socket Mode bot is listening
(e.g. a scheduled job firing a digest). If no token is configured for the
agent, the tools return `{ ok: false, error }`.

`enabled: false` only stops the bot from listening — the agent tools still
function via the token fallback.

## Account pairing

With multi-user web sign-in enabled, send `!pair` to the bot in an allowed channel,
thread, or DM. The bot replies privately with a single-use link that expires after
ten minutes. Open it, sign in to your **existing** Mage account, check the Slack
identity shown, and select **Connect Slack**. Pairing never creates a Mage account.
Subsequent requests resolve your personal credentials first, then team credentials;
unpaired Slack users only use team credentials. Every sender in a shared thread
is resolved independently, including reactions and control commands.

Multi-user bots verify each inbound sender's Slack workspace membership using
`users:read`. They refuse guests and external users, and ignore messages and
reactions from externally shared channels. Slash commands verify the sender.
Unpaired employees can use the bot with team credentials, and their legacy DM
sessions are scoped to their DM channel.

Your Slack and Mage emails must be the same (comparison ignores case and outer
whitespace). Different emails intentionally cannot pair. A forwarded link cannot
pair to a recipient with a different email: the server fetches the original
Slack user's email again at redemption and refuses mismatches. Hidden/missing
email, Slack API errors, or timeouts also refuse pairing; no unchecked fallback.

Administrators: enable web login, configure the public UI URL (`server.baseUrl`,
or `web.baseUrl` when the former is unset),
and grant the bot `users:read` and **`users:read.email`**, reinstalling the Slack
app after changing scopes. Pairing records and hashed expiring tokens live in
`$MAGE_HOME/slack-pairing.db`; no Slack token is stored there.

A future alternative is **Sign in with Slack** (Slack OpenID Connect): redirect
from Mage to Slack, then pair only when Slack's verified user ID equals the
link's original user ID. This supports differing emails, but needs Slack sign-in
scopes, a redirect URL, and one extra first-use consent click; it is not implemented.

## Required OAuth scopes

The bot token needs scopes matching the features you use:

| Feature | Scopes |
| --- | --- |
| `slack.create_thread`, `slack.send_message` | `chat:write` (and `chat:write.public` to post to channels the bot has not joined) |
| `slack.send_message` to several users | `mpim:write` for [`conversations.open`](https://docs.slack.dev/reference/methods/conversations.open/) |
| Group DM detection on mentions | `mpim:read` for [`conversations.info`](https://docs.slack.dev/reference/methods/conversations.info/) |
| Group DM message events | `mpim:history` for `message.mpim` |
| File delivery from `send_file` | `files:write` |
| `slack.add_reaction`, built-in thinking reaction | `reactions:write` |
| `slack.list_channels` | `channels:read` (public), `groups:read` (private) |
| `slack.join_channel` | `channels:join` |
| `slack.leave_channel` | `channels:manage` (public), `groups:write` (private) |
| `slack.list_users` | `users:read` |
| Multi-user inbound sender verification | `users:read` |
| `!pair` account pairing | `users:read`, `users:read.email` |
| `slack.get_channel_history`, `slack.get_thread_replies` | `channels:history` (public), `groups:history` (private), `im:history` (DM), `mpim:history` (group DM) |
| Canvas tools | `canvases:read`, `canvases:write`, `files:read` (reading content) |
| Lists tools | `files:read` (`slack.list_lists`), `lists:read` (`slack.list_read`), `lists:write` (create, update, delete); Slack Lists require a paid workspace plan |
| Socket Mode events | `app_mentions:read`, `channels:history`, `im:history`, `reactions:read`, plus an app-level token (`xapp-...`) for `connections:write` |

`conversations.list` only returns private channels the bot is a member of.
Missing scopes surface as a `missing_scope` error in the tool result.
Reinstall the Slack app after adding scopes so the bot token receives them.

History and thread retrieval also require the bot to be a member of private channels and
DMs; scopes alone do not grant access. Both tools accept
conversation IDs (`C...`, `D...`, or `G...`), not user IDs, unlike the send
tools. Slack may restrict page sizes and rate-limit affected commercially
distributed apps to roughly one request per minute, so large requested limits
can require multiple API calls.

## Connect a personal credential from Slack

When a requested tool lacks credentials, the bot shares one ten-minute link to pair (if necessary) and connect Google/Gmail or an extension API token with **Just me** scope. Already-paired users go directly to Google; token connections show only their token fields. Pairing requires matching Slack/Mage emails and is refused before connecting when verification fails. Completion posts “You're connected, try again” in the original thread; retry the request yourself. Reconnect uses the same flow. Links are single-use and lost on gateway restart; request a new link after expiry or a failed provider authorization.

See [flow and extension hook](../../../docs/slack-credential-connect.md).
