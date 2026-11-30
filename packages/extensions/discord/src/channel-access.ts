import { ChannelType, OverwriteType, PermissionFlagsBits } from "discord-api-types/v10";
import {
  getSurfaceLinkService, limitChannelReply, type ChannelHistoryReader, type ChannelOwnerResolver,
  type ChannelPlaceVerifier, type ChannelVerifier, type DeliverySink, type DiscordConfig,
} from "@yoplai/shared";
import { getDiscordContext } from "./context.js";
import { DISCORD_DM_GUILD, DISCORD_SCOPE, discordDmOwner, discordTimestamp } from "./durable-channel.js";
import { discordGuildPolicy, isDiscordUserMessage, type MessageData } from "./handlers/message.js";
import { matchesUserAllowlist } from "./utils/allowlist.js";

type DiscordUser = { id: string; username?: string; discriminator?: string; bot?: boolean };
type PermissionOverwrite = { id: string; type: OverwriteType; allow: string; deny: string };
type DiscordChannel = {
  id: string; type: number; recipients?: DiscordUser[];
  guild_id?: string; parent_id?: string; permission_overwrites?: PermissionOverwrite[];
};
type DiscordGuild = { id: string; owner_id: string; roles: { id: string; permissions: string }[] };
type DiscordMember = { user: DiscordUser; roles: string[] };
type DurableReply = NonNullable<Parameters<DeliverySink>[0]["durable"]>;

function canReadChannel(guild: DiscordGuild, channel: DiscordChannel, member: DiscordMember) {
  const roles = new Set([guild.id, ...member.roles]);
  let permissions = guild.roles.reduce((bits, role) => roles.has(role.id) ? bits | BigInt(role.permissions) : bits, 0n);
  if (guild.owner_id === member.user.id || (permissions & PermissionFlagsBits.Administrator)) return true;
  const overwrites = channel.permission_overwrites ?? [];
  const everyone = overwrites.find(({ id, type }) => id === guild.id && type === OverwriteType.Role);
  if (everyone) permissions = (permissions & ~BigInt(everyone.deny)) | BigInt(everyone.allow);
  let allow = 0n;
  let deny = 0n;
  for (const entry of overwrites) {
    if (entry.type === OverwriteType.Role && entry.id !== guild.id && roles.has(entry.id)) {
      allow |= BigInt(entry.allow);
      deny |= BigInt(entry.deny);
    }
  }
  permissions = (permissions & ~deny) | allow;
  const own = overwrites.find(({ id, type }) => id === member.user.id && type === OverwriteType.Member);
  if (own) permissions = (permissions & ~BigInt(own.deny)) | BigInt(own.allow);
  const required = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory;
  return (permissions & required) === required;
}

function platformUser(actor: { id: string; name: string }): DiscordUser {
  const [username, discriminator = "0"] = actor.name.split("#", 2);
  return { id: actor.id, username, discriminator };
}

export function createDiscordChannelAccess(config: DiscordConfig, getBotId: () => string | undefined) {
  const request = async <T>(path: string, signal: AbortSignal, body?: object): Promise<T | undefined> => {
    const response = await fetch(`https://discord.com/api/v10${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bot ${config.token}`, "Content-Type": "application/json" },
      signal, redirect: "error", body: body && JSON.stringify(body),
    });
    if (!body && (response.status === 403 || response.status === 404)) return;
    if (!response.ok) throw new Error(`Discord API error ${response.status}`);
    return response.json() as Promise<T>;
  };
  const getChannel = (channel: string, signal: AbortSignal) =>
    request<DiscordChannel>(`/channels/${encodeURIComponent(channel)}`, signal);
  const isDirectMessage = async (id: string) => {
    const channel = await getChannel(id, AbortSignal.timeout(5_000));
    return channel?.id === id && channel.type === ChannelType.DM;
  };
  const getIdentity = async (signal: AbortSignal) => getBotId() ?? (await request<DiscordUser>("/users/@me", signal))?.id;
  const getMember = (guild: string, user: string, signal: AbortSignal) =>
    request<DiscordMember>(`/guilds/${encodeURIComponent(guild)}/members/${encodeURIComponent(user)}`, signal);

  async function guildChannel(guild: string, id: string, signal: AbortSignal) {
    const channel = await getChannel(id, signal);
    if (channel?.id === id && channel.guild_id === guild &&
        (channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement)) return channel;
  }

  async function dmRecipient(channelId: string, userId: string) {
    const channel = await getChannel(channelId, AbortSignal.timeout(5_000));
    const recipient = channel?.recipients?.[0];
    return channel?.id === channelId && channel.type === ChannelType.DM &&
      channel.recipients?.length === 1 && recipient?.id === userId ? recipient : undefined;
  }

  function allowedDm(user: DiscordUser) {
    return user.id !== getBotId() && !user.bot && config.dm?.enabled !== false &&
      (!config.dm?.allowFrom?.length || matchesUserAllowlist(user, config.dm.allowFrom));
  }

  const resolveDmOwner: ChannelOwnerResolver = async ({ ingress, actor, verifyDestination }) => {
    if (ingress.surface !== "discord" || ingress.guild !== DISCORD_DM_GUILD || ingress.thread ||
        actor.surface !== "discord" || actor.guild !== DISCORD_DM_GUILD || config.dm?.enabled === false) return;
    const user = verifyDestination ? await dmRecipient(ingress.channel, actor.id) : platformUser(actor);
    if (user && allowedDm(user)) return discordDmOwner(actor.id, config);
  };

  const verifyPlace: ChannelPlaceVerifier = async ({ ingress, actor, kind, unpaired, command }) => {
    if (ingress.surface !== "discord" || actor.surface !== "discord" || ingress.guild !== actor.guild) return false;
    const { guild, channel, thread } = ingress;
    if (kind === "dm") {
      if (guild !== DISCORD_DM_GUILD || thread || config.dm?.enabled === false) return false;
      const user = await dmRecipient(channel, actor.id);
      if (!user || !allowedDm(user)) return false;
      if (!unpaired) return true;
      if (getDiscordContext().getConfig().extensions?.multiUser?.enabled !== true) return config.dm?.allowFrom?.length !== 1;
      const links = getSurfaceLinkService();
      return links !== undefined && links.resolve("discord", DISCORD_SCOPE, actor.id) === undefined;
    }
    if (kind !== "channel" || guild === DISCORD_DM_GUILD ||
        discordGuildPolicy(config, guild, channel, command ? undefined : platformUser(actor)).reason) return false;
    const signal = AbortSignal.timeout(5_000);
    const [parent, bot] = await Promise.all([guildChannel(guild, channel, signal), getIdentity(signal)]);
    if (!parent || !bot || (await getMember(guild, bot, signal))?.user?.id !== bot) return false;
    if (thread) {
      const child = await getChannel(thread, signal);
      if (child?.id !== thread || child.guild_id !== guild || child.parent_id !== channel ||
          (child.type !== ChannelType.PublicThread && child.type !== ChannelType.AnnouncementThread)) return false;
    }
    // A live event proves the sender saw the place. Recheck current membership for commands.
    if (!command) return true;
    if ((await getMember(guild, actor.id, signal))?.user?.id !== actor.id) return false;
    if (!thread) return true;
    const membership = await request<{ id: string; user_id: string }>(
      `/channels/${encodeURIComponent(thread)}/thread-members/${encodeURIComponent(actor.id)}`, signal,
    );
    return membership?.id === thread && membership.user_id === actor.id;
  };

  const verifyChannel: ChannelVerifier = async ({ surface, workspace, channelId, owner }) => {
    if (surface !== "discord" || owner !== undefined || workspace === DISCORD_DM_GUILD ||
        discordGuildPolicy(config, workspace, channelId).reason) return false;
    const signal = AbortSignal.timeout(5_000);
    const [channel, bot] = await Promise.all([guildChannel(workspace, channelId, signal), getIdentity(signal)]);
    if (!channel || !bot) return false;
    const [guild, member] = await Promise.all([
      request<DiscordGuild>(`/guilds/${encodeURIComponent(workspace)}`, signal),
      getMember(workspace, bot, signal),
    ]);
    return guild?.id === workspace && member?.user?.id === bot && canReadChannel(guild, channel, member);
  };

  const readHistory: ChannelHistoryReader = async ({ ingress, before, after, notBefore, limit }) => {
    if (ingress.surface !== "discord" || ingress.guild === DISCORD_DM_GUILD) return { messages: [], more: false };
    const { guild, channel } = ingress;
    if (discordGuildPolicy(config, guild, channel).reason) return { messages: [], more: false };
    const signal = AbortSignal.timeout(10_000);
    const target = ingress.thread ?? channel;
    const pageSize = Math.min(100, Math.max(1, limit));
    // Discord accepts one cursor per request. Read the page immediately before the mention.
    const params = new URLSearchParams({ before: before.id, limit: String(pageSize) });
    const [bot, posts] = await Promise.all([
      getIdentity(signal),
      request<MessageData[]>(`/channels/${encodeURIComponent(target)}/messages?${params}`, signal),
    ]);
    if (!bot || !posts) return { messages: [], more: false };
    const messages = posts.flatMap((post) => {
      if (post.channel_id !== target || !isDiscordUserMessage(post, bot) ||
          discordGuildPolicy(config, guild, channel, post.author).reason || !post.content?.trim()) return [];
      const timestamp = discordTimestamp(post.id, post.timestamp);
      if (!Number.isFinite(timestamp) || timestamp < notBefore || timestamp >= before.timestamp ||
          post.id === before.id || (after && (post.id === after.id || timestamp <= after.timestamp))) return [];
      return [{ id: post.id, timestamp, text: post.content, author: post.author.username ?? post.author.id }];
    });
    return { messages: messages.reverse().slice(-pageSize), more: posts.length >= pageSize &&
      discordTimestamp(posts[posts.length - 1].id, posts[posts.length - 1].timestamp) > Math.max(notBefore, after?.timestamp ?? 0) };
  };

  async function deliver(text: string, { ingress, feedUrl }: DurableReply) {
    const channel = ingress.thread ?? ingress.channel;
    const reference = !ingress.thread && ingress.replyUnder;
    const content = limitChannelReply(text, 2000, feedUrl && !ingress.thread ? `[Read in web chat](${feedUrl})` : undefined);
    const message = await request<{ id: string }>(`/channels/${encodeURIComponent(channel)}/messages`, AbortSignal.timeout(10_000), {
      content,
      ...(reference && { message_reference: { message_id: reference } }),
    });
    if (!message?.id) throw new Error("Discord delivery returned no message ID");
    return { receipt: message.id };
  }

  return { isDirectMessage, resolveDmOwner, verifyPlace, verifyChannel, readHistory, deliver };
}
