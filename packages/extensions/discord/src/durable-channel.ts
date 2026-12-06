import { ChannelType } from "discord-api-types/v10";
import {
  durableChannelCommandReply,
  getSurfaceLinkService,
  parseDurableChannelCommand,
  type ChannelMessageInput,
  type DiscordConfig,
} from "@yoplai/shared";
import type { CarbonClient } from "./client.js";
import { getDiscordContext } from "./context.js";
import { containsMention, processMessage, type MessageData } from "./handlers/message.js";
import { AckReaction } from "./utils/ack-reaction.js";
import type { collectDiscordAttachments } from "./utils/attachments.js";

export const DISCORD_SCOPE = "https://discord.com";
export const DISCORD_DM_GUILD = "@me";

type AttachmentResult = Awaited<ReturnType<typeof collectDiscordAttachments>>;

export function discordTimestamp(id: string, timestamp?: string): number {
  const parsed = timestamp && Date.parse(timestamp);
  if (typeof parsed === "number" && Number.isFinite(parsed)) return parsed;
  return /^\d+$/.test(id) ? Number(BigInt(id) >> 22n) + 1420070400000 : NaN;
}

export function discordDmOwner(userId: string, config: DiscordConfig): string | undefined {
  if (getDiscordContext().getConfig().extensions?.multiUser?.enabled === true) {
    return getSurfaceLinkService()?.resolve("discord", DISCORD_SCOPE, userId);
  }
  return config.dm?.allowFrom?.length === 1 ? "local" : undefined;
}

export function discordMessageContent(data: MessageData, config: DiscordConfig, botId: string | undefined) {
  const mention = containsMention(data.content.trim(), botId, data.mentions, config.mentionPatterns);
  const command = parseDurableChannelCommand(mention.cleanedContent);
  return { ...mention, command, isCommandText: !!command || /^![a-z]/i.test(mention.cleanedContent) };
}

/** The message a thread was started from: "<author>: <text>" if it has text, and whether the agent's bot wrote it. */
async function discordThreadRoot(client: CarbonClient, data: MessageData, agentId: string, botId: string | undefined) {
  const { parent_channel_id: parent, channel_id: thread } = data;
  if (!parent || data.id === thread) return {};
  try {
    const root = await client.rest.get(`/channels/${parent}/messages/${thread}`) as
      { content?: string; author?: { id: string; username?: string } };
    if (!root.author) return {};
    const own = root.author.id === botId;
    const text = root.content?.trim();
    const author = own ? getDiscordContext().getAgents().find(({ id }) => id === agentId)?.name ?? agentId : root.author.username ?? root.author.id;
    return { own, text: text ? `${author}: ${text}` : undefined };
  } catch {
    console.debug(`[discord:${agentId}] Could not resolve thread root`);
    return {};
  }
}

export async function offerDiscordMessage({
  client, data, channelType, agentId, config, botId, bound, mentionedThreads,
  content: { mentioned, cleanedContent, command, isCommandText }, isDirectMessage, collectFiles,
}: {
  client: CarbonClient;
  data: MessageData;
  channelType: number | undefined;
  agentId: string;
  config: DiscordConfig;
  botId: string | undefined;
  bound: boolean;
  /** Threads where a mention was admitted by the Durable path; owned by the bot, cleared on stop. */
  mentionedThreads: Set<string>;
  content: ReturnType<typeof discordMessageContent>;
  isDirectMessage: (channel: string) => Promise<boolean>;
  collectFiles: () => Promise<AttachmentResult>;
}): Promise<boolean> {
  const ctx = getDiscordContext();
  if ((!ctx.submitChannelInput && !ctx.submitChannelCommand) || data.author.bot) return false;
  const channel = data.parent_channel_id ?? data.channel_id;
  const gate = processMessage({ ...data, channel_id: channel }, config, botId);
  if (gate.isDm) {
    if (!gate.shouldReply || !await isDirectMessage(channel)) return false;
  } else if (channelType !== ChannelType.GuildText && channelType !== ChannelType.GuildAnnouncement &&
      channelType !== ChannelType.AnnouncementThread && channelType !== ChannelType.PublicThread) {
    return false;
  }

  const surface = "discord";
  const guild = data.guild_id ?? DISCORD_DM_GUILD;
  const { id, username, discriminator } = data.author;
  const name = username && discriminator && discriminator !== "0" ? `${username}#${discriminator}` : username ?? id;
  const input = {
    agentId, surface,
    actor: { surface, guild, id, name },
    route: {
      sink: surface, destination: { channel },
      ingress: {
        surface, guild, channel, botKey: agentId,
        ...(data.parent_channel_id ? { thread: data.channel_id } : data.guild_id ? { replyUnder: data.id } : {}),
      },
    },
  } as const;
  const owner = gate.isDm ? discordDmOwner(id, config) : undefined;
  const kind = gate.isDm ? "dm" : "channel";
  if (command && !bound) {
    const reply = durableChannelCommandReply(await ctx.submitChannelCommand?.(
      owner ? { ...input, owner, command } : { ...input, kind, command },
    ));
    if (reply) {
      await client.rest.post(`/channels/${data.channel_id}/messages`, { body: { content: reply } }).catch(() => {
        ctx.logger.warn("Could not acknowledge Durable Discord command", { agentId, channel });
      });
      return true;
    }
  }
  if (!ctx.submitChannelInput || (gate.isDm && command) || (!gate.shouldReply && gate.reason !== "mention_required")) return false;
  const text = gate.isDm ? gate.normalizedContent : cleanedContent;
  const files = gate.isDm ? await collectFiles() : undefined;
  if (gate.isDm && !text && !files?.attachments.length) return true;
  const root = gate.isDm ? {} : await discordThreadRoot(client, data, agentId, botId);
  const threadRoot = root.text;
  const message = {
    ...input,
    requestId: `discord:${guild}:${channel}:${data.id}`,
    text,
    ...(files?.attachments.length && { attachments: files.attachments }),
  };
  const realMention = !gate.isDm && mentioned && !isCommandText;
  const thread = data.parent_channel_id ? data.channel_id : undefined;
  const threadUnlock = !gate.isDm && !bound && gate.channelConfig?.threadUnlock === true;
  const unlocked = threadUnlock && !realMention && !isCommandText && !!thread && (root.own === true || mentionedThreads.has(thread));
  const shared: ChannelMessageInput = {
    ...message, ...(threadRoot && { threadRoot }), kind, mentioned: realMention || unlocked,
    message: { id: data.id, timestamp: discordTimestamp(data.id, data.timestamp) },
  };
  const result = await ctx.submitChannelInput(owner ? { ...message, owner } : shared);
  if (realMention && threadUnlock && thread && result.status === "admitted") mentionedThreads.add(thread);
  // Durable turns settle after admission: acknowledge only a turn the host reports, and clear it when it ends.
  if (result.status === "admitted" && result.settled && config.acknowledgeMessages !== false) {
    const ack = new AckReaction(client, data.channel_id, data.id, config.ackEmoji ?? "👀");
    void ack.add().then(async () => {
      await result.settled;
      await ack.remove();
    });
  }
  return result.status !== "not_durable";
}
