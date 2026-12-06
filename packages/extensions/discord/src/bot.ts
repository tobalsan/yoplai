import { readAgentChannelConfig } from "./config.js";
import type { CommandInteraction } from "@buape/carbon";
import { ChannelType, MessageType } from "discord-api-types/v10";
import type {
  AgentConfig,
  AgentStreamEvent,
  DiscordComponentConfig,
  DiscordConfig,
  HeartbeatEventPayload,
} from "@yoplai/shared";
import { classifyRunFailure, runFailureMessage, DEFAULT_MAIN_KEY } from "@yoplai/shared";
import {
  createCarbonClient,
  getGatewayPlugin,
  type CarbonClient,
  type MessageHandler,
  type ReactionHandler,
  type ReadyHandler,
  type ThreadHandler,
} from "./client.js";
import { containsMention, isDiscordUserMessage, processMessage, type MessageData } from "./handlers/message.js";
import { processReaction, formatEmoji, type ReactionData } from "./handlers/reactions.js";
import { createSlashCommands } from "./handlers/commands.js";
import { buildDiscordContext } from "./utils/context.js";
import { getChannelMetadata } from "./utils/channel.js";
import { getThreadStarter } from "./utils/threads.js";
import {
  recordMessage,
  getHistory,
  clearHistory,
  type HistoryMessage,
} from "./utils/history.js";
import { splitMessage } from "./utils/chunk.js";
import { startTyping, stopAllTyping } from "./utils/typing.js";
import { formatDiscordAuthor } from "./utils/author.js";
import { getDiscordContext } from "./context.js";
import { getForumSubscribers } from "./forum-subscribers.js";
import { ToolNotes } from "./utils/tool-notes.js";
import { createThreadSessionBindingStore } from "./thread-session-bindings.js";
import { AckReaction } from "./utils/ack-reaction.js";
import { collectDiscordAttachments } from "./utils/attachments.js";
import { StreamingDisplay } from "./utils/streaming-display.js";
import { discordMessageContent, offerDiscordMessage } from "./durable-channel.js";
import { createDiscordChannelAccess } from "./channel-access.js";

export type DiscordBot = {
  client: CarbonClient;
  agentId: string;
  channelAccess?: ReturnType<typeof createDiscordChannelAccess>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
};

type DiscordMessageTarget = {
  agent: AgentConfig;
  config: DiscordConfig;
  isMainSession: boolean;
};

type DiscordReactionTarget = {
  agent: AgentConfig;
  config: DiscordConfig;
};

type ResolvedDiscordMessageTarget = DiscordMessageTarget & {
  logPrefix: string;
};

type ResolvedDiscordReactionTarget = DiscordReactionTarget & {
  logPrefix: string;
};

type ResolvedDiscordForumTarget = {
  agent: AgentConfig;
  config: DiscordConfig;
  logPrefix: string;
};

function disconnectGateway(client: CarbonClient): void {
  const gateway = getGatewayPlugin(client);
  if (!gateway) return;

  try {
    gateway.disconnect();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.includes("closed before the connection was established")) {
      throw err;
    }
  }
}

type DiscordBotFactoryOptions = {
  agentId: string;
  durable?: DiscordConfig;
  token: string;
  applicationId?: string;
  logPrefix: string;
  resolveMessageTarget: (data: MessageData) => ResolvedDiscordMessageTarget | null;
  resolveForumThreadTargets: (
    thread: { id: string; guildId?: string; parentId?: string | null }
  ) => ResolvedDiscordForumTarget[];
  resolveReactionTarget: (data: ReactionData) => ResolvedDiscordReactionTarget | null;
  createCommands?: () => ReturnType<typeof createSlashCommands> | undefined;
  acceptsAgent: (agentId: string) => boolean;
  getBroadcastChannel: (agentId: string) => string | undefined;
};

type DiscordChannelInfo = {
  id: string;
  type?: number;
  parent_id?: string | null;
  guild_id?: string;
};

function buildComponentDmConfig(enabled: boolean): DiscordConfig["dm"] {
  return {
    enabled,
    groupEnabled: false,
  };
}

function isDiscordThreadType(type: number | undefined): boolean {
  return type === ChannelType.AnnouncementThread || type === ChannelType.PublicThread || type === ChannelType.PrivateThread;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function discordToolTargetsChannel(event: unknown, channelId: string): boolean {
  if (!isRecord(event)) return false;
  if (event.type !== "tool_call") return false;
  if (
    event.name !== "discord.send_message" &&
    event.name !== "discord_send_message"
  ) {
    return false;
  }
  const input = isRecord(event.arguments)
    ? event.arguments
    : isRecord(event.args)
      ? event.args
      : undefined;
  if (!input) return false;
  return input.channel === channelId || input.channel_id === channelId;
}

async function sendDiscordReply(
  client: CarbonClient,
  channelId: string,
  payloads: Array<{ text?: string }>,
  replyToMode: DiscordConfig["replyToMode"],
  messageId: string
): Promise<void> {
  const buildBody = (chunk: string, isFirst: boolean) => {
    const body: { content: string; message_reference?: { message_id: string } } = {
      content: chunk,
    };
    if (replyToMode === "all" || (replyToMode === "first" && isFirst)) {
      body.message_reference = { message_id: messageId };
    }
    return body;
  };

  let isFirstChunk = true;
  for (const payload of payloads) {
    if (!payload.text) continue;
    const chunks = splitMessage(payload.text);
    for (const chunk of chunks) {
      await client.rest.post(`/channels/${channelId}/messages`, {
        body: buildBody(chunk, isFirstChunk),
      });
      isFirstChunk = false;
    }
  }
}

/**
 * Post a plain tool-call note message (ALG-292). Unlike replies, notes carry no
 * message_reference — they're standalone audit lines surfaced while a turn runs.
 * Long batches are split to respect Discord's per-message length limit.
 */
async function sendDiscordToolNote(
  client: CarbonClient,
  channelId: string,
  text: string
): Promise<void> {
  for (const chunk of splitMessage(text)) {
    await client.rest.post(`/channels/${channelId}/messages`, {
      body: { content: chunk },
    });
  }
}

async function sendDiscordError(
  client: CarbonClient,
  channelId: string,
  replyToMode: DiscordConfig["replyToMode"],
  messageId: string,
  text = runFailureMessage("generic", "en")
): Promise<void> {
  const errorBody: { content: string; message_reference?: { message_id: string } } = {
    content: text,
  };
  if (replyToMode !== "off") {
    errorBody.message_reference = { message_id: messageId };
  }
  await client.rest.post(`/channels/${channelId}/messages`, {
    body: errorBody,
  });
}

async function handleDiscordMessage(
  data: MessageData,
  client: CarbonClient,
  target: ResolvedDiscordMessageTarget,
  botUserId: string | undefined,
  historyLimit: number,
  clearHistoryAfterReply: boolean,
  replyToMode: DiscordConfig["replyToMode"],
  collectFiles: () => ReturnType<typeof collectDiscordAttachments>,
): Promise<void> {
  const result = processMessage(data, target.config, botUserId);

  if (!data.author.bot || data.author.id !== botUserId) {
    recordMessage(
      data.channel_id,
      {
        author: formatDiscordAuthor(data.author),
        content: data.content ?? "",
        timestamp: Date.now(),
      },
      historyLimit,
      data.id
    );
  }

  if (!result.shouldReply) {
    if (result.reason && result.reason !== "author_is_bot") {
      console.debug(`${target.logPrefix} Ignored: ${result.reason}`);
    }
    return;
  }

  const content = result.normalizedContent;
  const attachmentFiles = target.config.attachmentsEnabled === false ? [] : data.attachments ?? [];
  if (!content && attachmentFiles.length === 0) return;

  const sessionKey = target.isMainSession
    ? DEFAULT_MAIN_KEY
    : `discord:${data.channel_id}`;

  startTyping(client, data.channel_id, target.agent.id, { sessionKey }, false);

  const ack = target.config.acknowledgeMessages === false
    ? null
    : new AckReaction(client, data.channel_id, data.id, target.config.ackEmoji ?? "👀");
  if (ack) await ack.add();

  let context;
  try {
    const [channelMeta, threadStarter] = await Promise.all([
      getChannelMetadata(client, data.channel_id),
      getThreadStarter(client, data.channel_id),
    ]);
    const parentChannelMeta =
      isDiscordThreadType(channelMeta.type) && channelMeta.parentId
        ? await getChannelMetadata(client, channelMeta.parentId)
        : undefined;
    const sender = formatDiscordAuthor(data.author);
    const conversationType = !data.guild_id
      ? "direct_message"
      : isDiscordThreadType(channelMeta.type)
        ? "thread_reply"
        : "channel_message";
    const channelName =
      conversationType === "thread_reply"
        ? parentChannelMeta?.name
        : channelMeta.name;
    const threadName =
      conversationType === "thread_reply"
        ? channelMeta.name ?? `thread:${data.channel_id}`
        : undefined;
    const placeChannel = `#${channelName ?? data.channel_id}`;
    const place =
      conversationType === "direct_message"
        ? `direct message / ${data.author.username ?? data.author.id}`
        : conversationType === "thread_reply"
          ? `${placeChannel} / ${threadName}`
          : placeChannel;

    const recentHistory = getHistory(data.channel_id, historyLimit);
    context = buildDiscordContext({
      metadata: {
        channel: "discord",
        place,
        conversationType,
        sender,
      },
      channelName,
      channelTopic:
        conversationType === "thread_reply"
          ? parentChannelMeta?.topic ?? channelMeta.topic
          : channelMeta.topic,
      threadName,
      threadStarter: threadStarter ?? undefined,
      history: recentHistory.length > 0 ? recentHistory : undefined,
    });
  } catch (err) {
    getDiscordContext().logger.error("[discord] agent reply failed", (err instanceof Error ? err.message : String(err)).split(/\r?\n/, 1)[0], {
      agentId: target.agent.id, channel: "discord", sessionKey,
    });
    await ack?.remove();
    await sendDiscordError(client, data.channel_id, replyToMode, data.id, runFailureMessage(classifyRunFailure(err), target.agent.language ?? "en"));
    return;
  }

  const attachmentResult = await collectFiles();
  if (!content && attachmentResult.attachments.length === 0) {
    await ack?.remove();
    for (const error of attachmentResult.errors) await sendDiscordToolNote(client, data.channel_id, error).catch(() => {});
    return;
  }
  for (const error of attachmentResult.errors) {
    await sendDiscordToolNote(client, data.channel_id, error).catch(() => {});
  }
  const message = content;

  // Per-invocation state — not shared with any other concurrent handler call.
  // Passing onEvent scopes all stream events to this specific runAgent() call,
  // so same-channel overlapping messages cannot cross-consume each other's events.
  // runAgent() is fired without await so the Carbon listener returns fast,
  // well within Carbon 0.16's 12 s listener-timeout on the standard lane.
  let replyHandled = false;
  let accumulatedText = "";

  // Opt-in tool-call visibility (ALG-292): when enabled, surface concise
  // one-line notes about the agent's tool calls during the turn, coalesced so
  // they don't flood the channel. OFF by default. Notes are posted as their own
  // plain messages, serialized so batches arrive in order and the final reply
  // posts only after the notes drain.
  const toolNotes =
    target.config.showToolCalls === true ? new ToolNotes() : null;
  let noteChain: Promise<void> = Promise.resolve();
  const flushToolNotes = (text: string): Promise<void> => {
    noteChain = noteChain.then(async () => {
      try {
        await sendDiscordToolNote(client, data.channel_id, text);
      } catch (err) {
        // Audit notes are best-effort; a failed send must not abort the turn.
        console.debug(`${target.logPrefix} Tool-call note send failed:`, err);
      }
    });
    return noteChain;
  };
  // Bots act on MESSAGE_CREATE only, so a reply streamed by edits reaches them
  // half-written. Post bot-triggered replies once, complete.
  const display = target.config.streamReplies === false || data.author.bot
    ? null
    : new StreamingDisplay(client, data.channel_id, async () => ack?.remove(), undefined, { messageId: data.id, mode: replyToMode }, async () => { if (toolNotes) await noteChain; }, async () => ack?.remove());

  getDiscordContext()
    .runAgent({
      agentId: target.agent.id,
      message,
      attachments: attachmentResult.attachments,
      sessionKey,
      source: "discord",
      origin: { sink: "discord", destination: { channel: data.channel_id } },
      context,
      ...(data.author.bot
        ? { sender: { kind: "agent" as const, agentId: `discord:${data.author.id}` } }
        : {}),
      onEvent: (event) => {
        if (event.type === "text") {
          accumulatedText += event.data;
          if (display) display.append(event.data);
          return;
        }
        if (event.type === "done") {
          if (event.meta?.queued) {
            // Agent was queued; extend the typing indicator with TTL to match pre-fix behaviour.
            replyHandled = true;
            void ack?.remove();
            startTyping(client, data.channel_id, target.agent.id, { sessionKey }, true);
            return;
          }
          replyHandled = true;
          if (!accumulatedText) void ack?.remove();
          // Drain any remaining tool-call notes before the reply so the audit
          // trail is complete and ordered ahead of the final answer.
          if (toolNotes) {
            const finalNotes = toolNotes.takeFinal();
            if (finalNotes) void flushToolNotes(finalNotes.text);
          }
          if (display) {
            noteChain.then(() => display.finalize()).catch((err) => {
              console.error(`${target.logPrefix} Reply error:`, err);
            });
          } else if (accumulatedText) {
            noteChain
              .then(() =>
                sendDiscordReply(
                  client,
                  data.channel_id,
                  [{ text: accumulatedText }],
                  replyToMode,
                  data.id
                )
              )
              .finally(() => ack?.remove())
              .catch((err) => {
                console.error(`${target.logPrefix} Reply error:`, err);
              });
          }
          if (clearHistoryAfterReply) {
            clearHistory(data.channel_id);
          }
          return;
        }
        if (event.type === "error") {
          if (replyHandled) return;
          replyHandled = true;
          void ack?.remove();
          void display?.abort().catch((err) => console.error(`${target.logPrefix} Reply abort error:`, err));
          sendDiscordError(client, data.channel_id, replyToMode, data.id, runFailureMessage(event.kind ?? classifyRunFailure(event.message), target.agent.language ?? "en")).catch((err) => {
            console.error(`${target.logPrefix} Error reply failed:`, err);
          });
          return;
        }
        if (toolNotes) {
          toolNotes.push(event);
          const flush = toolNotes.takeFlush();
          if (flush) void flushToolNotes(flush.text);
        }
      },
    })
    .catch((err) => {
      if (replyHandled || (err instanceof Error && err.name === "AbortError")) return;
      replyHandled = true;
      void ack?.remove();
      void display?.abort().catch((err) => console.error(`${target.logPrefix} Reply abort error:`, err));
      getDiscordContext().logger.error("[discord] agent reply failed", (err instanceof Error ? err.message : String(err)).split(/\r?\n/, 1)[0], {
        agentId: target.agent.id, channel: "discord", sessionKey,
      });
      sendDiscordError(client, data.channel_id, replyToMode, data.id, runFailureMessage(classifyRunFailure(err), target.agent.language ?? "en")).catch(() => {});
    });
}

async function handleDiscordReaction(
  data: ReactionData,
  client: CarbonClient,
  target: ResolvedDiscordReactionTarget,
  botUserId: string | undefined,
  added: boolean
): Promise<void> {
  const reactionData: ReactionData = {
    emoji: data.emoji,
    user_id: data.user_id,
    channel_id: data.channel_id,
    message_id: data.message_id,
    guild_id: data.guild_id,
  };

  const guildConfig = data.guild_id
    ? target.config.guilds?.[data.guild_id]
    : undefined;
  const mode = guildConfig?.reactionNotifications ?? "off";

  if (mode === "own" && botUserId) {
    try {
      const msg = (await client.rest.get(
        `/channels/${data.channel_id}/messages/${data.message_id}`
      )) as { author?: { id: string } };
      reactionData.message_author_id = msg?.author?.id;
    } catch {
      return;
    }
  }

  const result = processReaction(reactionData, target.config, botUserId);
  if (!result.shouldProcess) {
    if (result.reason && result.reason !== "reactions_off") {
      console.debug(`${target.logPrefix} Reaction ignored: ${result.reason}`);
    }
    return;
  }

  const context = buildDiscordContext({
    reaction: {
      emoji: formatEmoji(data.emoji),
      user: data.user_id,
      messageId: data.message_id,
      action: added ? "add" : "remove",
    },
  });

  try {
    const action = added ? "reacted with" : "removed reaction";
    const message = `[SYSTEM] User ${data.user_id} ${action} ${formatEmoji(data.emoji)} on message ${data.message_id}`;

    await getDiscordContext().runAgent({
      agentId: target.agent.id,
      message,
      sessionKey: `discord:${data.channel_id}`,
      source: "discord",
      origin: { sink: "discord", destination: { channel: data.channel_id } },
      context,
    });
  } catch (err) {
    console.error(`${target.logPrefix} Reaction error:`, err);
  }
}

function forumBotCanTrigger(
  data: MessageData,
  config: DiscordConfig,
  botUserId: string | undefined
): boolean {
  if (data.webhook_id) return false;
  if (!data.author.bot) return true;
  if (data.author.id === botUserId) return false;
  const allowBots = config.allowBots;
  if (allowBots !== true && (!Array.isArray(allowBots) || !allowBots.includes(data.author.id))) {
    return false;
  }
  return containsMention(data.content?.trim() ?? "", botUserId, data.mentions, config.mentionPatterns).mentioned;
}

// Forum sessions persist every triggering message, so the buffer only holds
// bot messages that did not trigger. Keyed per agent so each bound session
// drains its own copy.
function forumHistoryKey(threadId: string, agentId: string): string {
  return `forum:${threadId}:${agentId}`;
}

function recordForumBotMessage(
  data: MessageData,
  target: ResolvedDiscordForumTarget,
  threadId: string,
  botUserId: string | undefined
): void {
  if (!data.author.bot || data.webhook_id || data.author.id === botUserId) return;
  recordMessage(
    forumHistoryKey(threadId, target.agent.id),
    {
      author: formatDiscordAuthor(data.author),
      content: data.content ?? "",
      timestamp: Date.now(),
    },
    target.config.historyLimit ?? 20,
    data.id
  );
}

function drainForumHistory(
  target: ResolvedDiscordForumTarget,
  threadId: string
): HistoryMessage[] | undefined {
  const key = forumHistoryKey(threadId, target.agent.id);
  const history = getHistory(key, target.config.historyLimit ?? 20);
  clearHistory(key);
  return history.length > 0 ? history : undefined;
}

async function handleForumThreadOpening(
  data: MessageData,
  client: CarbonClient,
  target: ResolvedDiscordForumTarget,
  threadId: string,
  parentChannelId: string,
  botUserId: string | undefined,
  onSettled?: () => void
): Promise<void> {
  const content = data.content?.trim() ?? "";
  if ((!content && !(data.attachments?.length)) || !forumBotCanTrigger(data, target.config, botUserId)) {
    recordForumBotMessage(data, target, threadId, botUserId);
    onSettled?.();
    return;
  }
  const sessionKey = `discord:forum:${threadId}:${target.agent.id}`;
  startTyping(client, threadId, target.agent.id, { sessionKey }, false);
  const ack = target.config.acknowledgeMessages === false ? null : new AckReaction(client, threadId, data.id, target.config.ackEmoji ?? "👀");
  if (ack) await ack.add();
  const saveMediaFile = getDiscordContext().saveMediaFile;
  const attachmentResult = data.attachments?.length && target.config.attachmentsEnabled !== false && saveMediaFile
    ? await collectDiscordAttachments(data.attachments, saveMediaFile)
    : { attachments: [], errors: [] };
  if (!content && attachmentResult.attachments.length === 0) {
    await ack?.remove();
    for (const error of attachmentResult.errors) await sendDiscordToolNote(client, threadId, error).catch(() => {});
    return;
  }
  for (const error of attachmentResult.errors) await sendDiscordToolNote(client, threadId, error).catch(() => {});

  let context;
  try {
    const [channelMeta, parentChannelMeta] = await Promise.all([
      getChannelMetadata(client, threadId),
      getChannelMetadata(client, parentChannelId),
    ]);
    const sender = formatDiscordAuthor(data.author);
    context = buildDiscordContext({
      metadata: {
        channel: "discord",
        place: `#${parentChannelMeta.name ?? parentChannelId} / ${
          channelMeta.name ?? `thread:${threadId}`
        }`,
        conversationType: "thread_reply",
        sender,
      },
      channelName: parentChannelMeta.name,
      channelTopic: parentChannelMeta.topic,
      threadName: channelMeta.name ?? `thread:${threadId}`,
      threadStarter: {
        author: sender,
        content,
        timestamp: Date.now(),
      },
      history: drainForumHistory(target, threadId),
    });
  } catch (err) {
    console.error(`${target.logPrefix} Forum thread context error:`, err);
    await ack?.remove();
    await sendDiscordError(client, threadId, target.config.replyToMode ?? "off", data.id, runFailureMessage(classifyRunFailure(err), target.agent.language ?? "en"));
    onSettled?.();
    return;
  }

  let accumulatedText = "";
  let replyHandled = false;
  const display = target.config.streamReplies === false || data.author.bot ? null : new StreamingDisplay(client, threadId, async () => ack?.remove(), undefined, { messageId: data.id, mode: target.config.replyToMode ?? "off" }, async () => { if (toolNotes) await noteChain; }, async () => ack?.remove());

  // Opt-in tool-call visibility (ALG-292): batched one-line tool-call notes,
  // OFF by default. Posted as plain thread messages, serialized so the final
  // reply posts only after the notes drain.
  const toolNotes =
    target.config.showToolCalls === true ? new ToolNotes() : null;
  let noteChain: Promise<void> = Promise.resolve();
  const flushToolNotes = (text: string): Promise<void> => {
    noteChain = noteChain.then(async () => {
      try {
        await sendDiscordToolNote(client, threadId, text);
      } catch (err) {
        console.debug(`${target.logPrefix} Tool-call note send failed:`, err);
      }
    });
    return noteChain;
  };

  let sessionId: string | undefined;
  getDiscordContext()
    .runAgent({
      agentId: target.agent.id,
      message: content || "[User attached a file]",
      attachments: attachmentResult.attachments,
      sessionKey,
      source: "discord",
      origin: { sink: "discord", destination: { channel: threadId } },
      context,
      ...(data.author.bot
        ? { sender: { kind: "agent" as const, agentId: `discord:${data.author.id}` } }
        : {}),
      onEvent: (event) => {
        if (event.type === "text") {
          accumulatedText += event.data;
          display?.append(event.data);
          return;
        }
        if (event.type === "done") {
          if (event.meta?.queued) {
            replyHandled = true;
            void ack?.remove();
            startTyping(client, threadId, target.agent.id, { sessionKey }, true);
            return;
          }
          replyHandled = true;
          if (!accumulatedText) void ack?.remove();
          if (toolNotes) {
            const finalNotes = toolNotes.takeFinal();
            if (finalNotes) void flushToolNotes(finalNotes.text);
          }
          if (display) {
            noteChain.then(() => display.finalize()).catch((err) => console.error(`${target.logPrefix} Forum thread reply error:`, err));
          } else if (accumulatedText) {
            noteChain
              .then(() =>
                sendDiscordReply(
                  client,
                  threadId,
                  [{ text: accumulatedText }],
                  target.config.replyToMode ?? "off",
                  data.id
                )
              )
              .finally(() => ack?.remove())
              .catch((err) => {
                console.error(`${target.logPrefix} Forum thread reply error:`, err);
              });
          }
          return;
        }
        if (event.type === "error") {
          if (replyHandled) return;
          replyHandled = true;
          void ack?.remove();
          void display?.abort().catch((err) => console.error(`${target.logPrefix} Forum thread reply abort error:`, err));
          sendDiscordError(
            client,
            threadId,
            target.config.replyToMode ?? "off",
            data.id,
            runFailureMessage(event.kind ?? classifyRunFailure(event.message), target.agent.language ?? "en")
          ).catch((err) => {
            console.error(`${target.logPrefix} Forum thread error reply failed:`, err);
          });
          return;
        }
        if (toolNotes) {
          toolNotes.push(event);
          const flush = toolNotes.takeFlush();
          if (flush) void flushToolNotes(flush.text);
        }
      },
    })
    .then((result) => {
      sessionId = result.meta.sessionId;
      const store = createThreadSessionBindingStore(getDiscordContext().getDataDir());
      try {
        store.setBinding({
          threadId,
          sessionId: result.meta.sessionId,
          agentId: target.agent.id,
          channelId: parentChannelId,
        });
      } finally {
        store.close();
      }
    })
    .catch((err) => {
      if (replyHandled || (err instanceof Error && err.name === "AbortError")) return;
      replyHandled = true;
      void ack?.remove();
      void display?.abort().catch((err) => console.error(`${target.logPrefix} Forum thread reply abort error:`, err));
      getDiscordContext().logger.error("[discord] agent reply failed", (err instanceof Error ? err.message : String(err)).split(/\r?\n/, 1)[0], {
        agentId: target.agent.id, channel: "discord", sessionKey,
        ...(sessionId ? { sessionId } : {}),
      });
      sendDiscordError(client, threadId, target.config.replyToMode ?? "off", data.id, runFailureMessage(classifyRunFailure(err), target.agent.language ?? "en")).catch(
        () => {}
      );
    })
    .finally(() => {
      onSettled?.();
    });
}

async function handleForumThreadReply(
  data: MessageData,
  client: CarbonClient,
  target: ResolvedDiscordForumTarget,
  sessionId: string,
  threadId: string,
  parentChannelId: string,
  botUserId: string | undefined
): Promise<void> {
  const content = data.content?.trim() ?? "";
  if ((!content && !(data.attachments?.length)) || !forumBotCanTrigger(data, target.config, botUserId)) {
    recordForumBotMessage(data, target, threadId, botUserId);
    return;
  }
  const sessionKey = `discord:forum:${threadId}:${target.agent.id}`;
  startTyping(client, threadId, target.agent.id, { sessionKey }, false);
  const ack = target.config.acknowledgeMessages === false ? null : new AckReaction(client, threadId, data.id, target.config.ackEmoji ?? "👀");
  if (ack) await ack.add();
  const saveMediaFile = getDiscordContext().saveMediaFile;
  const attachmentResult = data.attachments?.length && target.config.attachmentsEnabled !== false && saveMediaFile
    ? await collectDiscordAttachments(data.attachments, saveMediaFile)
    : { attachments: [], errors: [] };
  if (!content && attachmentResult.attachments.length === 0) {
    await ack?.remove();
    for (const error of attachmentResult.errors) await sendDiscordToolNote(client, threadId, error).catch(() => {});
    return;
  }
  for (const error of attachmentResult.errors) await sendDiscordToolNote(client, threadId, error).catch(() => {});

  let context;
  try {
    const [channelMeta, parentChannelMeta, threadStarter] = await Promise.all([
      getChannelMetadata(client, threadId),
      getChannelMetadata(client, parentChannelId),
      getThreadStarter(client, threadId),
    ]);
    const sender = formatDiscordAuthor(data.author);
    context = buildDiscordContext({
      metadata: {
        channel: "discord",
        place: `#${parentChannelMeta.name ?? parentChannelId} / ${
          channelMeta.name ?? `thread:${threadId}`
        }`,
        conversationType: "thread_reply",
        sender,
      },
      channelName: parentChannelMeta.name,
      channelTopic: parentChannelMeta.topic,
      threadName: channelMeta.name ?? `thread:${threadId}`,
      threadStarter: threadStarter ?? undefined,
      history: drainForumHistory(target, threadId),
    });
  } catch (err) {
    console.error(`${target.logPrefix} Forum thread context error:`, err);
    await ack?.remove();
    await sendDiscordError(client, threadId, target.config.replyToMode ?? "off", data.id, runFailureMessage(classifyRunFailure(err), target.agent.language ?? "en"));
    return;
  }

  let accumulatedText = "";
  let replyHandled = false;
  let discordToolPostedToThread = false;
  const display = target.config.streamReplies === false || data.author.bot ? null : new StreamingDisplay(client, threadId, async () => ack?.remove(), undefined, { messageId: data.id, mode: target.config.replyToMode ?? "off" }, async () => { if (toolNotes) await noteChain; }, async () => ack?.remove());

  // Opt-in tool-call visibility (ALG-292): batched one-line tool-call notes,
  // OFF by default. Posted as plain thread messages, serialized so the final
  // reply posts only after the notes drain.
  const toolNotes =
    target.config.showToolCalls === true ? new ToolNotes() : null;
  let noteChain: Promise<void> = Promise.resolve();
  const flushToolNotes = (text: string): Promise<void> => {
    noteChain = noteChain.then(async () => {
      try {
        await sendDiscordToolNote(client, threadId, text);
      } catch (err) {
        console.debug(`${target.logPrefix} Tool-call note send failed:`, err);
      }
    });
    return noteChain;
  };

  getDiscordContext()
    .runAgent({
      agentId: target.agent.id,
      message: content || "[User attached a file]",
      attachments: attachmentResult.attachments,
      sessionId,
      sessionKey,
      source: "discord",
      origin: { sink: "discord", destination: { channel: threadId } },
      context,
      ...(data.author.bot
        ? { sender: { kind: "agent" as const, agentId: `discord:${data.author.id}` } }
        : {}),
      onEvent: (event) => {
        if (discordToolTargetsChannel(event, threadId)) {
          discordToolPostedToThread = true;
        }
        if (event.type === "text") {
          accumulatedText += event.data;
          if (!discordToolPostedToThread) display?.append(event.data);
          return;
        }
        if (event.type === "done") {
          if (event.meta?.queued) {
            replyHandled = true;
            void ack?.remove();
            startTyping(client, threadId, target.agent.id, { sessionKey }, true);
            return;
          }
          replyHandled = true;
          if (!accumulatedText || discordToolPostedToThread) void ack?.remove();
          if (toolNotes) {
            const finalNotes = toolNotes.takeFinal();
            if (finalNotes) void flushToolNotes(finalNotes.text);
          }
          if (discordToolPostedToThread) {
            void display?.abort().catch((err) => console.error(`${target.logPrefix} Forum thread reply abort error:`, err));
          } else if (display) {
            noteChain.then(() => display.finalize()).catch((err) => console.error(`${target.logPrefix} Forum thread reply error:`, err));
          } else if (accumulatedText && !discordToolPostedToThread) {
            noteChain
              .then(() =>
                sendDiscordReply(
                  client,
                  threadId,
                  [{ text: accumulatedText }],
                  target.config.replyToMode ?? "off",
                  data.id
                )
              )
              .finally(() => ack?.remove())
              .catch((err) => {
                console.error(`${target.logPrefix} Forum thread reply error:`, err);
              });
          }
          return;
        }
        if (event.type === "error") {
          if (replyHandled) return;
          replyHandled = true;
          void ack?.remove();
          void display?.abort().catch((err) => console.error(`${target.logPrefix} Forum thread reply abort error:`, err));
          sendDiscordError(
            client,
            threadId,
            target.config.replyToMode ?? "off",
            data.id,
            runFailureMessage(event.kind ?? classifyRunFailure(event.message), target.agent.language ?? "en")
          ).catch((err) => {
            console.error(`${target.logPrefix} Forum thread error reply failed:`, err);
          });
          return;
        }
        if (toolNotes) {
          toolNotes.push(event);
          const flush = toolNotes.takeFlush();
          if (flush) void flushToolNotes(flush.text);
        }
      },
    })
    .catch((err) => {
      if (replyHandled || (err instanceof Error && err.name === "AbortError")) return;
      replyHandled = true;
      void ack?.remove();
      void display?.abort().catch((err) => console.error(`${target.logPrefix} Forum thread reply abort error:`, err));
      getDiscordContext().logger.error("[discord] agent reply failed", (err instanceof Error ? err.message : String(err)).split(/\r?\n/, 1)[0], {
        agentId: target.agent.id, channel: "discord", sessionKey, sessionId,
      });
      sendDiscordError(client, threadId, target.config.replyToMode ?? "off", data.id, runFailureMessage(classifyRunFailure(err), target.agent.language ?? "en")).catch(
        () => {}
      );
    });
}

function toMessageData(data: {
  id: string;
  content?: string | null;
  type?: number;
  timestamp?: string;
  channel_id: string;
  guild_id?: string;
  webhook_id?: string;
  author: {
    id: string;
    username?: string;
    discriminator?: string;
    bot?: boolean;
  };
  mentions?: Array<{ id: string }>;
  attachments?: Array<{ filename: string; url: string; size?: number; content_type?: string | null }>;
}): MessageData {
  return {
    id: data.id,
    content: data.content ?? "",
    type: data.type,
    timestamp: data.timestamp,
    channel_id: data.channel_id,
    guild_id: data.guild_id,
    webhook_id: data.webhook_id,
    author: {
      id: data.author.id,
      username: data.author.username,
      discriminator: data.author.discriminator,
      bot: data.author.bot,
    },
    mentions: data.mentions,
    attachments: data.attachments,
  };
}

function mentionsBot(data: MessageData, botUserId: string | undefined): boolean {
  return Boolean(botUserId && data.mentions?.some((mention) => mention.id === botUserId));
}

function withoutMentionRequirement(
  config: DiscordConfig,
  guildId: string | undefined,
  channelId: string
): DiscordConfig {
  if (!guildId) return config;

  const guildConfig = config.guilds?.[guildId];
  return {
    ...config,
    guilds: {
      ...config.guilds,
      [guildId]: {
        ...guildConfig,
        requireMention: false,
        reactionNotifications: guildConfig?.reactionNotifications ?? "off",
        channels: {
          ...guildConfig?.channels,
          [channelId]: {
            ...guildConfig?.channels?.[channelId],
            enabled: guildConfig?.channels?.[channelId]?.enabled ?? true,
            requireMention: false,
          },
        },
      },
    },
  };
}

async function enrichThreadParent(
  data: MessageData,
  client: CarbonClient
): Promise<{ data: MessageData; type?: number; failed: boolean }> {
  if (!data.guild_id) return { data, failed: false };

  try {
    const channel = (await client.rest.get(
      `/channels/${data.channel_id}`
    )) as DiscordChannelInfo;
    if (typeof channel?.type !== "number") return { data, failed: true };
    if (!isDiscordThreadType(channel.type)) return { data, type: channel.type, failed: false };
    if (!channel.parent_id) return { data, type: channel.type, failed: true };
    return {
      data: { ...data, parent_channel_id: channel.parent_id },
      type: channel.type,
      failed: false,
    };
  } catch {
    return { data, failed: true };
  }
}

async function getLatestThreadMessage(
  client: CarbonClient,
  threadId: string
): Promise<Parameters<typeof toMessageData>[0] | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const messages = (await client.rest.get(
      `/channels/${threadId}/messages?limit=1`
    )) as Array<Parameters<typeof toMessageData>[0]>;
    if (messages[0]) return messages[0];
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return null;
}

async function resolveDiscordClientId(
  token: string,
  applicationId: string | undefined,
  logPrefix: string
): Promise<string | null> {
  if (applicationId) return applicationId;
  try {
    const res = await fetch("https://discord.com/api/v10/oauth2/applications/@me", {
      headers: { Authorization: `Bot ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      const data = await res.json();
      return data.id as string;
    }
  } catch {
    // Ignore fetch errors.
  }
  console.error(
    `${logPrefix} Failed to get application ID. Set 'applicationId' in config.`
  );
  return null;
}

function setupDiscordBroadcasts(params: {
  client: CarbonClient;
  logPrefix: string;
  textAccumulators: Map<string, string>;
  acceptsAgent: (agentId: string) => boolean;
  getBroadcastChannel: (agentId: string) => string | undefined;
  getBotUserId: () => string | undefined;
}): () => void {
  const {
    client,
    logPrefix,
    textAccumulators,
    acceptsAgent,
    getBroadcastChannel,
    getBotUserId,
  } = params;

  const unsubscribeBroadcast = getDiscordContext().subscribe(
    "agent.stream",
    async (payload) => {
      const event = payload as AgentStreamEvent;
      if (!acceptsAgent(event.agentId)) return;
      if (event.source === "discord" || event.source === "heartbeat") return;

      const broadcastChannel = getBroadcastChannel(event.agentId);
      if (!broadcastChannel) return;

      const mainEntry = await getDiscordContext().getSessionEntry(
        event.agentId,
        DEFAULT_MAIN_KEY
      );
      if (!mainEntry || mainEntry.sessionId !== event.sessionId) return;

      const accKey = `${event.agentId}:${event.sessionId}`;
      if (event.type === "text") {
        const current = textAccumulators.get(accKey) ?? "";
        textAccumulators.set(accKey, current + event.data);
        return;
      }
      if (event.type === "done") {
        const text = textAccumulators.get(accKey);
        textAccumulators.delete(accKey);
        if (!text) return;
        try {
          const chunks = splitMessage(text, 2000);
          for (const chunk of chunks) {
            await client.rest.post(`/channels/${broadcastChannel}/messages`, {
              body: { content: chunk },
            });
          }
        } catch (err) {
          console.error(`${logPrefix} Broadcast error:`, err);
        }
        return;
      }
      if (event.type === "error") {
        textAccumulators.delete(accKey);
      }
    }
  );

  const unsubscribeHeartbeat = getDiscordContext().subscribe(
    "heartbeat.event",
    async (rawPayload) => {
      const payload = rawPayload as HeartbeatEventPayload;
      if (!acceptsAgent(payload.agentId)) return;
      if (payload.status !== "sent") return;
      if (!payload.to || !payload.alertText) return;

      if (!getBotUserId()) {
        console.warn(`${logPrefix} Heartbeat delivery skipped: bot not ready`);
        return;
      }

      const gateway = getGatewayPlugin(client);
      if (!gateway?.isConnected) {
        console.warn(
          `${logPrefix} Heartbeat delivery skipped: gateway not connected`
        );
        return;
      }

      try {
        const chunks = splitMessage(payload.alertText, 2000);
        for (const chunk of chunks) {
          await client.rest.post(`/channels/${payload.to}/messages`, {
            body: { content: chunk },
          });
        }
        console.log(`${logPrefix} Heartbeat alert delivered to ${payload.to}`);
      } catch (err) {
        console.error(`${logPrefix} Heartbeat delivery error:`, err);
      }
    }
  );

  return () => {
    unsubscribeBroadcast();
    unsubscribeHeartbeat();
  };
}

async function createConfiguredDiscordBot(
  options: DiscordBotFactoryOptions
): Promise<DiscordBot | null> {
  const textAccumulators = new Map<string, string>();
  const handledMessageIds = new Set<string>();
  const handledThreadIds = new Set<string>();
  const openingForumThreadIds = new Set<string>();
  const unlockedThreadIds = new Set<string>();
  const durableMentionedThreads = new Set<string>();
  let cleanupBroadcasts: (() => void) | null = null;
  let botUserId: string | undefined;
  const channelAccess = options.durable && createDiscordChannelAccess(options.durable, () => botUserId);

  const handleOrdinaryMessage = async (data: MessageData, type: number | undefined, client: CarbonClient, live: boolean) => {
    const target = options.resolveMessageTarget(data);
    if (!target) return;
    const content = discordMessageContent(data, target.config, botUserId);
    if (!live) {
      // Only the live message proves command authorship. Leave its ID unclaimed.
      if (content.isCommandText || handledMessageIds.has(data.id)) return;
      handledMessageIds.add(data.id);
    }
    const ctx = getDiscordContext();
    const address = data.guild_id && {
      surface: "discord" as const, workspace: data.guild_id, channelId: data.parent_channel_id ?? data.channel_id,
    };
    const bound = Boolean(address && ctx.isChannelBound?.(address));
    let files: ReturnType<typeof collectDiscordAttachments> | undefined;
    const collectFiles = (signal?: AbortSignal) => {
      const attachments = target.config.attachmentsEnabled === false ? [] : data.attachments ?? [];
      const save = ctx.saveMediaFile;
      return files ??= attachments.length && save
        ? collectDiscordAttachments(attachments, save, signal)
        : Promise.resolve({ attachments: [], errors: [] });
    };
    if (channelAccess && await offerDiscordMessage({
      client, data, channelType: type, agentId: target.agent.id, config: target.config, botId: botUserId, bound, mentionedThreads: durableMentionedThreads, content,
      isDirectMessage: channelAccess.isDirectMessage, collectFiles: () => collectFiles(AbortSignal.timeout(10_000)),
    }).catch((error: unknown) => {
      handledMessageIds.delete(data.id);
      throw error;
    })) {
      if (files) {
        for (const error of (await files).errors) {
          await sendDiscordToolNote(client, data.channel_id, error).catch(() => {});
        }
      }
      return;
    }
    if (bound || (address && ctx.isChannelBound?.(address))) return;

    // Legacy alone unlocks threads for subsequent unmentioned messages.
    if (data.parent_channel_id && !data.author.bot && mentionsBot(data, botUserId)) {
      unlockedThreadIds.add(data.channel_id);
    }
    const config = data.parent_channel_id && unlockedThreadIds.has(data.channel_id)
      ? withoutMentionRequirement(target.config, data.guild_id, data.channel_id)
      : target.config;
    await handleDiscordMessage(
      data, client, { ...target, config }, botUserId, config.historyLimit ?? 20,
      config.clearHistoryAfterReply ?? true, config.replyToMode ?? "off", collectFiles,
    );
  };

  const handleCreatedThread = async (
    thread: { id: string; guildId?: string; parentId?: string | null; type?: number; join?: () => Promise<void> },
    client: CarbonClient
  ) => {
    if (handledThreadIds.has(thread.id)) return;
    handledThreadIds.add(thread.id);

    try {
      await thread.join?.();
    } catch {
      // Already joined, not joinable, or missing permissions. Message routing can
      // still work for threads Discord delivers to the gateway.
    }

    try {
      const message = await getLatestThreadMessage(client, thread.id);
      if (!message) return;
      if (handledMessageIds.has(message.id)) return;
      const msgData: MessageData = {
        ...toMessageData({
          ...message,
          guild_id: message.guild_id ?? thread.guildId,
        }),
        parent_channel_id: thread.parentId ?? undefined,
      };
      if (!isDiscordUserMessage(msgData, botUserId)) return;
      if (thread.parentId) {
        const forumTargets = options.resolveForumThreadTargets(thread);
        if (forumTargets.length > 0) {
          handledMessageIds.add(message.id);
          for (const target of forumTargets) {
            await handleForumThreadOpening(
              msgData,
              client,
              target,
              thread.id,
              thread.parentId,
              botUserId
            );
          }
          return;
        }
      }
      const enriched = thread.parentId && isDiscordThreadType(thread.type)
        ? { data: msgData, type: thread.type, failed: false }
        : await enrichThreadParent(msgData, client);
      if (enriched.failed) return;
      await handleOrdinaryMessage(enriched.data, enriched.type, client, false);
    } catch (err) {
      console.debug(`${options.logPrefix} Thread create ignored: ${err}`);
    }
  };

  const handleMessage: MessageHandler = async (data, client) => {
    if (data.webhook_id || data.author.id === botUserId) return;

    if (data.type === MessageType.ThreadCreated) {
      await handleCreatedThread(
        {
          id: data.id,
          guildId: data.guild_id,
          parentId: data.channel_id,
          join: async () => {
            await client.rest.put(`/channels/${data.id}/thread-members/@me`);
          },
        },
        client
      );
      return;
    }

    const baseMsgData = toMessageData(data);
    if (!isDiscordUserMessage(baseMsgData, botUserId) || handledMessageIds.has(data.id)) return;
    handledMessageIds.add(data.id);

    const store = createThreadSessionBindingStore(getDiscordContext().getDataDir());
    let bindings;
    try {
      bindings = store.getBindings(baseMsgData.channel_id);
    } finally {
      store.close();
    }

    if (bindings.length > 0) {
      const forumTargets = options.resolveForumThreadTargets({
        id: baseMsgData.channel_id,
        guildId: baseMsgData.guild_id,
        parentId: bindings[0].channelId,
      });
      for (const binding of bindings) {
        const target = forumTargets.find(
          (candidate) => candidate.agent.id === binding.agentId
        );
        if (!target) continue;
        await handleForumThreadReply(
          baseMsgData,
          client,
          target,
          binding.sessionId,
          binding.threadId,
          binding.channelId,
          botUserId
        );
      }
      return;
    }

    const enriched = await enrichThreadParent(baseMsgData, client);
    if (enriched.failed) return;
    const enrichedMsgData = enriched.data;
    if (enrichedMsgData.parent_channel_id) {
      const forumTargets = options.resolveForumThreadTargets({
        id: enrichedMsgData.channel_id,
        guildId: enrichedMsgData.guild_id,
        parentId: enrichedMsgData.parent_channel_id,
      });
      if (forumTargets.length > 0) {
        if (!enrichedMsgData.content.trim()) return;
        if (openingForumThreadIds.has(enrichedMsgData.channel_id)) return;
        openingForumThreadIds.add(enrichedMsgData.channel_id);
        let pendingOpenings = forumTargets.length;
        const markOpeningSettled = () => {
          pendingOpenings -= 1;
          if (pendingOpenings <= 0) {
            openingForumThreadIds.delete(enrichedMsgData.channel_id);
          }
        };
        for (const target of forumTargets) {
          await handleForumThreadOpening(
            enrichedMsgData,
            client,
            target,
            enrichedMsgData.channel_id,
            enrichedMsgData.parent_channel_id,
            botUserId,
            markOpeningSettled
          );
        }
        return;
      }
    }

    await handleOrdinaryMessage(enrichedMsgData, enriched.type, client, true);
  };

  const handleThreadCreate: ThreadHandler = async (data, client) => {
    const thread = data as {
      id: string;
      guild_id?: string;
      guildId?: string;
      parent_id?: string | null;
      parentId?: string | null;
      newly_created?: boolean;
      type?: number;
      join?: () => Promise<void>;
    };
    if (thread.newly_created !== true) return;
    await handleCreatedThread(
      {
        id: thread.id,
        guildId: thread.guild_id ?? thread.guildId,
        parentId: thread.parent_id ?? thread.parentId,
        join: thread.join,
        type: thread.type,
      },
      client
    );
  };

  const handleReaction: ReactionHandler = async (data, client, added) => {
    const target = options.resolveReactionTarget(data);
    if (!target) return;

    await handleDiscordReaction(
      data,
      client,
      target,
      botUserId,
      added
    );
  };

  const commands = options.applicationId ? options.createCommands?.() : undefined;
  const hasCommands = Boolean(commands);

  const handleReady: ReadyHandler = async (data, client) => {
    botUserId = data.user.id;
    console.log(`${options.logPrefix} Bot ready as ${data.user.username} (${botUserId})`);

    if (hasCommands) {
      try {
        await client.handleDeployRequest();
        console.log(`${options.logPrefix} Slash commands deployed`);
      } catch (err) {
        console.error(`${options.logPrefix} Failed to deploy commands:`, err);
      }
    }
  };

  const clientId = await resolveDiscordClientId(
    options.token,
    options.applicationId,
    options.logPrefix
  );
  if (!clientId) {
    return null;
  }

  const client = createCarbonClient({
    token: options.token,
    clientId,
    commands,
    onMessage: handleMessage,
    onThreadCreate: handleThreadCreate,
    onReaction: handleReaction,
    onReady: handleReady,
  });

  return {
    client,
    agentId: options.agentId,
    channelAccess,
    start: async () => {
      cleanupBroadcasts = setupDiscordBroadcasts({
        client,
        logPrefix: options.logPrefix,
        textAccumulators,
        acceptsAgent: options.acceptsAgent,
        getBroadcastChannel: options.getBroadcastChannel,
        getBotUserId: () => botUserId,
      });
    },
    stop: async () => {
      cleanupBroadcasts?.();
      cleanupBroadcasts = null;
      textAccumulators.clear();
      handledMessageIds.clear();
      handledThreadIds.clear();
      unlockedThreadIds.clear();
      durableMentionedThreads.clear();
      stopAllTyping(client);
      disconnectGateway(client);
    },
  };
}

export async function createDiscordBot(agent: AgentConfig): Promise<DiscordBot | null> {
  const discordConfig = readAgentChannelConfig(agent);
  if (!discordConfig?.token?.trim()) return null;
  const token = discordConfig.token;
  const logPrefix = `[discord:${agent.id}]`;

  return createConfiguredDiscordBot({
    agentId: agent.id,
    durable: discordConfig,
    token,
    applicationId: discordConfig.applicationId,
    logPrefix,
    resolveMessageTarget: (data) => ({
      agent,
      config: discordConfig,
      isMainSession: !data.guild_id || discordConfig.channelId === data.channel_id,
      logPrefix,
    }),
    resolveForumThreadTargets: (thread) =>
      thread.parentId && discordConfig.forumChannels?.includes(thread.parentId)
        ? [{ agent, config: discordConfig, logPrefix }]
        : [],
    resolveReactionTarget: () => ({
      agent,
      config: discordConfig,
      logPrefix,
    }),
    createCommands: () => createSlashCommands({ agent }),
    acceptsAgent: (agentId) => agentId === agent.id,
    getBroadcastChannel: () =>
      discordConfig.broadcastToChannel ?? discordConfig.channelId,
  });
}

function buildDiscordRouteConfig(
  componentConfig: DiscordComponentConfig,
  channelId: string,
  guildId: string | undefined,
  requireMention: boolean | undefined
): DiscordConfig {
  return {
    token: componentConfig.token,
    applicationId: componentConfig.applicationId,
    dm: buildComponentDmConfig(false),
    groupPolicy: "allowlist",
    guilds: guildId
      ? {
          [guildId]: {
            requireMention: requireMention ?? true,
            reactionNotifications: "off",
            channels: {
              [channelId]: {
                enabled: true,
                requireMention,
              },
            },
          },
        }
      : undefined,
    historyLimit: componentConfig.historyLimit ?? 20,
    clearHistoryAfterReply: componentConfig.clearHistoryAfterReply ?? true,
    replyToMode: componentConfig.replyToMode ?? "off",
    mentionPatterns: componentConfig.mentionPatterns,
    allowBots: componentConfig.allowBots,
    broadcastToChannel: componentConfig.broadcastToChannel,
    showToolCalls: componentConfig.showToolCalls,
  };
}

function buildDiscordDmRouteConfig(
  componentConfig: DiscordComponentConfig
): DiscordConfig {
  return {
    token: componentConfig.token,
    applicationId: componentConfig.applicationId,
    dm: buildComponentDmConfig(true),
    groupPolicy: "disabled",
    historyLimit: componentConfig.historyLimit ?? 20,
    clearHistoryAfterReply: componentConfig.clearHistoryAfterReply ?? true,
    replyToMode: componentConfig.replyToMode ?? "off",
    mentionPatterns: componentConfig.mentionPatterns,
    allowBots: componentConfig.allowBots,
    broadcastToChannel: componentConfig.broadcastToChannel,
    showToolCalls: componentConfig.showToolCalls,
  };
}

function resolveMessageTarget(
  componentConfig: DiscordComponentConfig,
  agentsById: Map<string, AgentConfig>,
  data: MessageData
): ResolvedDiscordMessageTarget | null {
  if (!data.guild_id) {
    if (componentConfig.dm?.enabled === false) return null;
    if (!componentConfig.dm?.agent) return null;
    const agent = agentsById.get(componentConfig.dm.agent);
    if (!agent) return null;
    return {
      agent,
      config: buildDiscordDmRouteConfig(componentConfig),
      isMainSession: true,
      logPrefix: `[discord:${agent.id}]`,
    };
  }

  const route =
    componentConfig.channels?.[data.channel_id] ??
    (data.parent_channel_id
      ? componentConfig.channels?.[data.parent_channel_id]
      : undefined);
  if (!route) return null;

  const agent = agentsById.get(route.agent);
  if (!agent) return null;

  return {
    agent,
    config: buildDiscordRouteConfig(
      componentConfig,
      data.channel_id,
      data.guild_id,
      route.requireMention
    ),
    isMainSession: false,
    logPrefix: `[discord:${agent.id}]`,
  };
}

function resolveReactionTarget(
  componentConfig: DiscordComponentConfig,
  agentsById: Map<string, AgentConfig>,
  data: ReactionData
): ResolvedDiscordReactionTarget | null {
  if (!data.guild_id) {
    if (componentConfig.dm?.enabled === false) return null;
    if (!componentConfig.dm?.agent) return null;
    const agent = agentsById.get(componentConfig.dm.agent);
    if (!agent) return null;
    return {
      agent,
      config: buildDiscordDmRouteConfig(componentConfig),
      logPrefix: `[discord:${agent.id}]`,
    };
  }

  const route = componentConfig.channels?.[data.channel_id];
  if (!route) return null;

  const agent = agentsById.get(route.agent);
  if (!agent) return null;

  return {
    agent,
    config: buildDiscordRouteConfig(
      componentConfig,
      data.channel_id,
      data.guild_id,
      route.requireMention
    ),
    logPrefix: `[discord:${agent.id}]`,
  };
}

function resolveForumThreadTargets(
  componentConfig: DiscordComponentConfig,
  agents: AgentConfig[],
  thread: { guildId?: string; parentId?: string | null }
): ResolvedDiscordForumTarget[] {
  if (!thread.guildId || !thread.parentId) return [];

  return getForumSubscribers(thread.parentId, agents).map((agent) => ({
    agent,
    config: buildDiscordRouteConfig(
      componentConfig,
      thread.parentId!,
      thread.guildId,
      false
    ),
    logPrefix: `[discord:${agent.id}]`,
  }));
}

function resolveCommandTarget(
  componentConfig: DiscordComponentConfig,
  agentsById: Map<string, AgentConfig>,
  interaction: CommandInteraction
): { agent: AgentConfig; config: DiscordConfig } | undefined {
  const raw = interaction.rawData as { channel_id?: string; guild_id?: string };
  if (!raw.channel_id) return undefined;

  if (!raw.guild_id) {
    if (componentConfig.dm?.enabled === false || !componentConfig.dm?.agent) {
      return undefined;
    }
    const agent = agentsById.get(componentConfig.dm.agent);
    if (!agent) return undefined;
    return {
      agent,
      config: buildDiscordDmRouteConfig(componentConfig),
    };
  }

  const route = componentConfig.channels?.[raw.channel_id];
  if (!route) return undefined;
  const agent = agentsById.get(route.agent);
  if (!agent) return undefined;
  return {
    agent,
    config: buildDiscordRouteConfig(
      componentConfig,
      raw.channel_id,
      raw.guild_id,
      route.requireMention
    ),
  };
}

export async function createDiscordComponentBot(
  agents: AgentConfig[],
  componentConfig: DiscordComponentConfig
): Promise<DiscordBot | null> {
  if (!componentConfig.token) return null;

  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
  const routedAgentIds = new Set<string>();

  for (const route of Object.values(componentConfig.channels ?? {})) {
    routedAgentIds.add(route.agent);
  }
  if (componentConfig.dm?.agent) {
    routedAgentIds.add(componentConfig.dm.agent);
  }
  for (const agent of agents) {
    if ((readAgentChannelConfig(agent)?.forumChannels ?? []).length > 0) {
      routedAgentIds.add(agent.id);
    }
  }

  if (!agents.some((agent) => routedAgentIds.has(agent.id))) {
    return null;
  }

  return createConfiguredDiscordBot({
    agentId: "discord",
    token: componentConfig.token,
    applicationId: componentConfig.applicationId,
    logPrefix: "[discord]",
    resolveMessageTarget: (data) =>
      resolveMessageTarget(componentConfig, agentsById, data),
    resolveForumThreadTargets: (thread) =>
      resolveForumThreadTargets(componentConfig, agents, thread),
    resolveReactionTarget: (data) =>
      resolveReactionTarget(componentConfig, agentsById, data),
    createCommands: () =>
      createSlashCommands({
        resolveAgent: (interaction) =>
          resolveCommandTarget(componentConfig, agentsById, interaction)?.agent,
        resolveDiscordConfig: (interaction) =>
          resolveCommandTarget(componentConfig, agentsById, interaction)?.config,
      }),
    acceptsAgent: (agentId) => routedAgentIds.has(agentId),
    getBroadcastChannel: () => componentConfig.broadcastToChannel,
  });
}
