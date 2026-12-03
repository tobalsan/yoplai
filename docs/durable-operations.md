# Durable operations

How to move a user onto Durable and back, and what to expect while you do. Backup and restore are not covered here yet.

Durable mode is a per-user setting ([configuration](configuration.md#durable-mode)). On a single-user gateway the one user is `local`. Moving a user is an ordered procedure, and a message retried by its producer across it never runs twice.

## Cutover (turn Durable on)

Turn it on from **Account settings**, or with `PUT /api/me/durable-mode` `{ "enabled": true }`. The gateway then runs these steps for that user only:

1. **Fence.** New events of the user wait instead of being admitted. Events of other accounts are not delayed.
2. **Drain the legacy backend.** The flip waits until no legacy session of the user holds queued work (`pendingMessages` or `pendingUserMessages`). Legacy turns that are running are never aborted and finish on the legacy path. Wait is at most 30 seconds.
3. **Flip.** The setting is written.
4. **Release.** Held and new events go to Durable.

What the user sees: a message sent during the flip is accepted a moment later and answered once, by Durable. A legacy run that was still going finishes and posts on the old path.

The flip itself waits up to 30 seconds for events that are being admitted at that moment. If one does not finish, the flip is abandoned: the setting stays as it was and `PUT` answers `503`. Try again.

## Rollback (turn Durable off)

Turn it off the same way. The steps are the same, except step 2 drains Durable for the user:

- The user's Main, private-thread and channel-thread runs must settle, and their queued channel replies must be sent, dropped or uncertain. Webhook and job runs are background work and are not waited for.
- The wait is at most 30 seconds.

What the user sees: a Durable turn that ends inside the window is delivered before the setting is written. New messages then go to the legacy runner. The Durable store is kept, so turning Durable on again resumes where the user left off.

**At the 30 second bound nothing is cancelled and nothing is promised.** The flip completes and aborts no run. A Durable run still going may finish. It may also be denied at a later authority check (every tool call checks the setting; model requests do only on runners that resolve authority per request) and then fails with the normal failure note. A reply that is queued but not yet dispatched is dropped by the delivery check, and a send that is already dispatched may still succeed. Wait for the user's work to end before you roll back.

After a rollback the old web client lists the user's Durable Main as "Durable chat (read-only)" and each private thread as "Durable thread: … (read-only)". They open without a composer. A send to one of them is rejected (`409` for Main, `404` for a thread on `POST /api/agents/:id/messages`, `send_rejected` on the WebSocket), so a message never lands in the wrong place. Only the owner sees these chats. Agents or users that never used Durable get no rows and no Durable store.

## Retries across a flip

The gateway remembers which backend took each producer event (Slack, Mattermost and Discord DMs from a paired owner, and webhook deliveries that carry a delivery id) for **1 hour**. If a retry now maps to the other backend, it is answered as a duplicate and nothing runs.

- Slack retries a failed delivery up to three times: almost at once, after 1 minute and after 5 minutes. The Slack extension's own duplicate check keeps 10 minutes in memory. One hour covers both.
- The pin survives a gateway restart (`producer-pins.sqlite` in the home directory).
- Web sends are not pinned. A double click across a flip can show two messages.
- A webhook without a delivery id gets no duplicate check, as before.

Two gaps are accepted and not mitigated:

1. A legacy handoff that fails after the gateway told the channel to continue on the legacy path, and is retried only after a flip. The retry is dropped as a duplicate, and the user sends the message again.
2. A process exit in the instant between a Durable input commit and the pin write (two separate databases). A retry after a later flip can run on the legacy path.

## Shell and runner combinations

| Browser shell | Runner | When |
|---|---|---|
| Legacy | Legacy | Setting off |
| Durable | Durable | Setting on |
| Stale legacy tab | Durable | After a flip on. Main sends carry a `clientSendId` and go to Durable. Explicit older legacy sessions stay on the legacy runner. |
| Stale Durable tab | Legacy | After a rollback. Sends to `durable-main` or `thread:<id>` are rejected. |

After a rollback the legacy runner continues the legacy session history only. It does not see turns that exist only in Durable. Those turns are readable by their owner in the read-only chats and by nobody else.

## Limits

Both bounds are starting values, not sourced limits. Override them in the gateway environment if the pilot needs it.

| Setting | Default | Variable |
|---|---|---|
| Wait for events being admitted | 30 s | `YOPLAI_FLIP_HOLD_MS` |
| Wait for the old backend | 30 s | `YOPLAI_FLIP_DRAIN_MS` |
| Producer pin window | 1 hour | none |
