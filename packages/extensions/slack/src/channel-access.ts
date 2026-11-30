import type { WebClient } from "@slack/web-api";
import type { ChannelHistoryRequest, ChannelHistoryResult } from "@yoplai/shared";
import { getSlackPairingService } from "./pairing.js";
import { matchesUserAllowlist, type AllowlistEntry } from "./utils/allowlist.js";

export async function verifyChannel(client: WebClient, channelId: string, workspace: string, owner?: string) {
  const { channel } = await client.conversations.info({ channel: channelId });
  if (channel?.id !== channelId || (!channel.is_channel && !channel.is_group) ||
      channel.is_im || channel.is_mpim || channel.is_ext_shared ||
      ("is_ext_ws_shared" in channel && channel.is_ext_ws_shared === true) || channel.is_archived || channel.is_member !== true) return false;
  if (!owner) return true;
  const paired = new Set(getSlackPairingService()?.list(owner)
    .filter(({ workspaceId }) => workspaceId === workspace).map(({ slackUserId }) => slackUserId));
  if (!paired.size) return false;
  let cursor: string | undefined;
  do {
    const page = await client.conversations.members({ channel: channelId, limit: 200, cursor });
    if (page.members?.some((id) => paired.has(id))) return true;
    cursor = page.response_metadata?.next_cursor;
  } while (cursor);
  return false;
}

export async function slackChannelMembers(client: WebClient, channel: string) {
  const members: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.conversations.members({ channel, limit: 200, cursor });
    members.push(...page.members ?? []);
    cursor = page.response_metadata?.next_cursor;
  } while (cursor);
  return members;
}

export async function readChannelHistory(
  client: WebClient, { ingress, before, after, notBefore, limit }: ChannelHistoryRequest,
  botUserId: string | undefined, botId: string | undefined, users: AllowlistEntry[] | undefined,
): Promise<ChannelHistoryResult> {
  const request = {
    channel: ingress.channel,
    oldest: after?.id ?? (notBefore / 1000).toFixed(6),
    latest: before.id,
    // Keep the exact binding boundary, then filter the triggering post and the prior cursor below.
    inclusive: true,
    limit,
  };
  const page = ingress.thread
    ? await client.conversations.replies({ ...request, ts: ingress.thread })
    : await client.conversations.history(request);
  const messages = (page.messages ?? []).flatMap((message) => {
    const { ts, user, bot_id, text, thread_ts } = message;
    const username = "username" in message && typeof message.username === "string" ? message.username : undefined;
    const timestamp = Number(ts) * 1000;
    if (!ts || !user || !text || user === botUserId || (botId && bot_id === botId) ||
        ts === before.id || ts === after?.id || timestamp < notBefore || timestamp >= before.timestamp ||
        (after && timestamp <= after.timestamp) ||
        (ingress.thread ? ts !== ingress.thread && thread_ts !== ingress.thread : thread_ts && thread_ts !== ts) ||
        (users?.length && !matchesUserAllowlist(user, users))) return [];
    return [{ id: ts, timestamp, author: username || user, text }];
  });
  if (!ingress.thread) messages.reverse();
  return { messages, more: !!(page.has_more || page.response_metadata?.next_cursor) };
}
