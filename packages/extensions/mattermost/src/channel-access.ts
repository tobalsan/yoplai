import { getSurfaceLinkService, type ChannelHistoryRequest, type ChannelHistoryResult } from "@yoplai/shared";
import type { MattermostRestClient } from "./client.js";
import { matchesUserAllowlist } from "./utils/allowlist.js";

export async function verifyChannel(rest: MattermostRestClient, channelId: string, botId: string, owner?: string) {
  const signal = AbortSignal.timeout(5_000);
  const channel = await rest.getChannel(channelId, signal, { singleAttempt: true });
  if (channel.id !== channelId || (channel.type !== "O" && channel.type !== "P") || channel.shared || channel.delete_at) return false;
  const linked = owner ? getSurfaceLinkService()?.list(owner).filter(({ surface, scope }) =>
    surface === "mattermost" && scope === rest.baseUrl) : undefined;
  if (owner && !linked?.length) return false;
  const member = async (id: string) => {
    const record = await rest.getChannelMember(channelId, id, signal).catch(() => undefined);
    return record?.channel_id === channelId && record.user_id === id;
  };
  if (!await member(botId)) return false;
  if (!owner) return true;
  return (await Promise.all(linked!.map(({ externalId }) => member(externalId)))).some(Boolean);
}

export async function readChannelHistory(
  rest: MattermostRestClient, { ingress, before, after, notBefore, limit, kind }: ChannelHistoryRequest,
  botId: string, users: string[] | undefined, userNames: ReadonlyMap<string, string>,
): Promise<ChannelHistoryResult> {
  const signal = AbortSignal.timeout(10_000);
  const posts = ingress.thread
    ? await rest.getPostThread(ingress.thread, before, limit, signal)
    : await rest.getChannelPostsSince(ingress.channel, Math.max(notBefore, after?.timestamp ?? 0), signal, { singleAttempt: true });
  const candidates = posts.filter((post) => {
    const { id, channel_id, user_id, root_id, create_at: timestamp, message } = post;
    return channel_id === ingress.channel && user_id !== botId && !post.type && !post.delete_at && !!message &&
      id !== before.id && id !== after?.id && timestamp >= notBefore && timestamp < before.timestamp &&
      (!after || timestamp > after.timestamp) &&
      (ingress.thread ? id === ingress.thread || root_id === ingress.thread : !root_id);
  });
  const scoped = kind === "group" && users?.length ? candidates.slice(-limit) : candidates;
  const currentUsernames = new Map<string, string | undefined>();
  if (kind === "group" && users?.length) {
    const ids = new Set(scoped.map(({ user_id }) => user_id).filter((id) => !matchesUserAllowlist({ id }, users)));
    await Promise.all([...ids].map(async (id) => {
      const user = await rest.getUser(id, signal, { singleAttempt: true }).catch(() => undefined);
      currentUsernames.set(id, user?.username);
    }));
  }
  const messages = scoped.flatMap(({ id, user_id, create_at: timestamp, message: text }) => {
    const username = currentUsernames.has(user_id) ? currentUsernames.get(user_id) : userNames.get(user_id)?.replace(/^@/, "");
    if (users?.length && !matchesUserAllowlist({ id: user_id, username }, users)) return [];
    return [{ id, timestamp, text, author: username ?? user_id }];
  });
  return { messages: messages.slice(-limit), more: posts.length >= limit };
}
