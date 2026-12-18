import { readAgentChannelConfig } from "./config.js";
import { admitSlackSender } from "./admission.js";
import { App, SocketModeReceiver } from "@slack/bolt";
import { WebClient } from "@slack/web-api";
import type {
  AgentConfig,
  ChannelIngress,
  ChannelPlaceKind,
  ChannelHistoryReader,
  ChannelVerifier,
  ChannelPlaceVerifier,
  ChannelParticipants,
  ChannelOwnerResolver,
  ChannelConversationType,
  FileAttachment,
  FileOutputEvent,
  SlackComponentChannelConfig,
  SlackComponentConfig,
  SlackComponentDmConfig,
} from "@mage/shared";
import { classifyRunFailure, durableChannelCommandReply, parseDurableChannelCommand, runFailureMessage, DEFAULT_MAIN_KEY } from "@mage/shared";
import { platformName } from "@mage/shared/branding";
import { getSlackContext } from "./context.js";
import { readChannelHistory, slackChannelMembers, verifyChannel } from "./channel-access.js";
import { resolveSlackDmOwner, verifySlackPlace } from "./bot-registry.js";
import {
  detectBangCommand,
  processMessage,
  type MessageData,
} from "./handlers/message.js";
import {
  MAX_UPLOAD_SIZE_BYTES,
  downloadSlackFile,
  extractSlackFilePreview,
  formatSlackFileError,
  isSupportedSlackFile,
  uploadSlackFileToMedia,
  type SlackFile,
} from "./utils/attachments.js";
import {
  formatReactionMessage,
  processReaction,
  type ReactionData,
} from "./handlers/reactions.js";
import {
  handleAbortCommand,
  handleHelpCommand,
  handleNewCommand,
  handlePingCommand,
  type SlackCommandData,
  type SlackCommandTarget,
  type SlackRespond,
} from "./handlers/commands.js";
import { matchesUserAllowlist } from "./utils/allowlist.js";
import { splitMessage } from "./utils/chunk.js";
import { buildSlackContext } from "./utils/context.js";
import {
  createSlackEventDeduper,
  describeSlackEventIdentity,
  type SlackEventDeduper,
  type SlackEventIdentity,
} from "./utils/dedupe.js";
import { clearHistory, getHistory, recordMessage } from "./utils/history.js";
import { escapeMrkdwn, markdownToMrkdwn } from "./utils/mrkdwn.js";
import { withProactiveDmNotes, withThreadBindings } from "./store-scope.js";
import type { SlackThreadSessionBinding } from "./thread-session-bindings.js";
import {
  buildSlackHistoryKey,
  buildSlackSessionKey,
  getThreadParent,
  lookupReactionMessage,
  resolveReplyThreadTs,
} from "./utils/threads.js";
import {
  startThinkingReaction,
  trackDurableTurn,
  stopAllThinkingReactions,
  stopThinkingReaction,
} from "./utils/typing.js";
import type { SlackWebClient } from "./types.js";
import {
  createSlackProgressDisplay,
  type SlackProgressDisplay,
} from "./progress.js";
import { getSlackProgressStore } from "./progress-store.js";
import { toolCallMilestone } from "./tool-milestones.js";
import { createBusyNoticePolicy } from "./busy-notice.js";
import { getSlackPairingService, SlackPairingError } from "./pairing.js";
import {
  type ActiveSlackSender,
  cacheSlackWorkspace,
  getCachedSlackWorkspace,
  getSlackWorkspace,
  legacySlackDmSessionKey,
  resolveSlackRequester,
  resolveProactiveSlackRequester,
  SLACK_PAIR_LINK_PLACEHOLDER,
  trackSlackSender,
} from "./requester.js";

export type SlackBot = {
  app: App;
  agentId: string;
  start: (signal?: AbortSignal) => Promise<void>;
  stop: () => Promise<void>;
  matchesIngress: (ingress: ChannelIngress) => boolean;
  resolveDmOwner: ChannelOwnerResolver;
  verifyChannel: ChannelVerifier;
  verifyPlace: ChannelPlaceVerifier;
  participants: ChannelParticipants;
  readChannelHistory: ChannelHistoryReader;
  postDmReply: (channel: string, text: string, thread?: string) => Promise<string | undefined>;
  uploadDmFile: (channel: string, file: { data: Uint8Array; filename: string; title: string }, thread?: string) => Promise<void>;
};

type SlackMessageTarget = {
  agent: AgentConfig;
  config: SlackComponentConfig;
  channelConfig?: SlackComponentChannelConfig;
  dmConfig?: SlackComponentDmConfig;
  isMainSession: boolean;
  logPrefix: string;
  // Non-allowlisted DM reply under a proactive message; counted before running.
  proactiveReply?: boolean;
};

type SlackReactionTarget = {
  agent: AgentConfig;
  config: SlackComponentConfig;
  logPrefix: string;
  dmConfig?: SlackComponentDmConfig;
};

type ThinkingStreamDisplay = {
  cleanup: () => Promise<void>;
  setSessionId: (sessionId: string | undefined) => void;
};

const MAX_THINKING_CHARS = 3000;
const THINKING_UPDATE_INTERVAL_MS = 3000;
const SLACK_CLIENT_PING_TIMEOUT_MS = 20_000;
const PROGRESS_ORPHAN_TIMEOUT_MS = 60_000;

function createSocketModeApp(token: string, appToken: string, dedicated = false): App {
  return new App({
    token,
    ...(dedicated ? { deferInitialization: true, clientOptions: { timeout: 10_000 } } : {}),
    receiver: new SocketModeReceiver({
      appToken,
      clientPingTimeout: SLACK_CLIENT_PING_TIMEOUT_MS,
      ...(dedicated ? {
        installerOptions: { clientOptions: { timeout: 4_000, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true } },
      } : {}),
    }),
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function toSlackFiles(value: unknown): SlackFile[] {
  if (!Array.isArray(value)) return [];
  const files: SlackFile[] = [];
  for (const item of value) {
    const file = asRecord(item);
    if (Object.keys(file).length === 0) continue;
    files.push({
      id: asString(file.id),
      name: asString(file.name),
      title: asString(file.title),
      mimetype: asString(file.mimetype),
      filetype: asString(file.filetype),
      size: asNumber(file.size),
      url_private_download: asString(file.url_private_download),
      url_private: asString(file.url_private),
      subtype: asString(file.subtype),
      mode: asString(file.mode),
      preview: asString(file.preview),
    });
  }
  return files;
}

function slackTsToMs(ts: string | undefined): number {
  if (!ts) return Date.now();
  const parsed = Number(ts) * 1000;
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function toMessageData(raw: unknown, isAppMention = false): MessageData | null {
  const event = asRecord(raw);
  const ts = asString(event.ts);
  const channel = asString(event.channel);
  if (!ts || !channel) return null;

  return {
    ts,
    text: asString(event.text) ?? "",
    channel,
    user: asString(event.user),
    userName: asString(event.username),
    bot_id: asString(event.bot_id),
    channel_type: asString(event.channel_type),
    thread_ts: asString(event.thread_ts),
    isAppMention,
    externallyShared: event.is_ext_shared_channel === true || event.is_ext_shared === true || event.is_ext_ws_shared === true,
    files: toSlackFiles(event.files),
  };
}

function toSlackEventIdentity(
  body: unknown,
  data: MessageData
): SlackEventIdentity {
  const envelope = asRecord(body);
  return {
    eventId: asString(envelope.event_id),
    team: asString(envelope.team_id),
    channel: data.channel,
    ts: data.ts,
  };
}

// Claims the inbound Slack event's identity just before an agent turn is
// started. Returns false (and logs by identity only, never message text)
// when the event was already claimed — by Slack's own retry or by the
// overlapping message/app_mention listeners firing for the same action.
//
// Deliberately called only once the bot has decided it will reply: claiming a
// delivery the bot then ignores would burn the shared channel/ts key and
// silence the sibling delivery that would have answered.
function claimSlackMessageEvent(
  deduper: SlackEventDeduper,
  body: unknown,
  data: MessageData,
  logPrefix: string
): boolean {
  const identity = toSlackEventIdentity(body, data);
  if (deduper.claim(identity)) return true;
  console.debug(
    `${logPrefix} Suppressed duplicate Slack event: ${describeSlackEventIdentity(identity)}`
  );
  return false;
}

// Releases a claim taken above when handling the event failed without the
// failure ever being reported anywhere (see the release() calls in
// handleSlackMessage). This re-opens the message/app_mention overlap window
// for this event, which is acceptable: losing the message outright is worse.
function releaseSlackMessageEvent(
  deduper: SlackEventDeduper,
  body: unknown,
  data: MessageData
): void {
  deduper.release(toSlackEventIdentity(body, data));
}

function slackThreadUnlockKey(
  data: MessageData,
  includeRoot = false
): string | undefined {
  const threadTs = data.thread_ts ?? (includeRoot ? data.ts : undefined);
  return threadTs ? `${data.channel}:${threadTs}` : undefined;
}

function mentionsSlackBot(
  data: MessageData,
  botUserId: string | undefined
): boolean {
  return Boolean(
    data.isAppMention ||
    (botUserId && new RegExp(`<@${botUserId}>`).test(data.text ?? ""))
  );
}

function resolveGroupDmTarget(
  channel: string,
  agent: AgentConfig,
  config: SlackComponentConfig
): SlackMessageTarget | null {
  const policy = config.groupDm;
  if (policy === false || (policy?.allow && !policy.allow.includes(channel))) return null;

  const channelConfig = { agent: agent.id, requireMention: policy?.requireMention ?? true };
  return {
    agent,
    config: { ...config, channels: { [channel]: channelConfig } },
    channelConfig,
    isMainSession: false,
    logPrefix: `[slack:${agent.id}]`,
  };
}

function withoutSlackMentionRequirement(
  target: SlackMessageTarget,
  channel: string
): SlackMessageTarget {
  const channelConfig = target.config.channels?.[channel];
  const effectiveChannelConfig: SlackComponentChannelConfig = {
    ...channelConfig,
    agent: channelConfig?.agent ?? target.agent.id,
    requireMention: false,
  };

  return {
    ...target,
    config: {
      ...target.config,
      channels: {
        ...target.config.channels,
        [channel]: effectiveChannelConfig,
      },
    },
    channelConfig: effectiveChannelConfig,
  };
}

function isDmUserAllowed(
  dm: SlackComponentDmConfig | undefined,
  user: string | undefined
): boolean {
  const allowFrom = dm?.allowFrom;
  return !allowFrom?.length || (!!user && matchesUserAllowlist(user, allowFrom));
}

/**
 * A DM thread reply from a user outside allowFrom may still be admitted when
 * proactiveReplies is on; whether the thread is a tracked proactive message
 * (and under maxReplies) is checked once the event is claimed.
 */
function asProactiveReplyTarget(
  data: MessageData,
  target: SlackMessageTarget
): SlackMessageTarget | null {
  const dm = target.dmConfig;
  if (!dm?.proactiveReplies?.enabled) return null;
  if (!data.thread_ts || data.thread_ts === data.ts) return null;
  const dmConfig = { ...dm, allowFrom: undefined };
  return {
    ...target,
    dmConfig,
    config: { ...target.config, dm: dmConfig },
    proactiveReply: true,
  };
}

function claimProactiveReply(
  target: SlackMessageTarget,
  data: MessageData
): boolean {
  if (!data.thread_ts) return false;
  try {
    return withProactiveDmNotes(getSlackContext().getDataDir(), (store) =>
      store.claimReply(
        target.agent.id,
        data.channel,
        data.thread_ts!,
        target.dmConfig?.proactiveReplies?.maxReplies
      )
    );
  } catch (err) {
    console.debug(`${target.logPrefix} Proactive reply check failed:`, err);
    return false;
  }
}

function isTrackedProactiveMessage(
  agentId: string,
  channel: string,
  ts: string
): boolean {
  try {
    return withProactiveDmNotes(getSlackContext().getDataDir(), (store) =>
      store.isTracked(agentId, channel, ts)
    );
  } catch {
    return false;
  }
}

/** DM reactions reuse the channel reaction pipeline via a synthesized route. */
function dmReactionTarget(
  channel: string,
  agent: AgentConfig,
  config: SlackComponentConfig,
  dm: SlackComponentDmConfig | undefined,
  logPrefix: string
): SlackReactionTarget | null {
  if (!channel.startsWith("D") || !dm || dm.enabled === false) return null;
  const mode = dm.reactionNotifications ?? "off";
  if (mode === "off") return null;
  return {
    agent,
    logPrefix,
    dmConfig: dm,
    config: {
      ...config,
      channels: {
        ...config.channels,
        [channel]: {
          agent: agent.id,
          reactionNotifications: mode,
          reactionAllowlist: dm.reactionAllowlist,
        },
      },
    },
  };
}

function toReactionData(raw: unknown): ReactionData | null {
  const event = asRecord(raw);
  const item = asRecord(event.item);
  const reaction = asString(event.reaction);
  const user = asString(event.user);
  if (!reaction || !user) return null;
  return {
    reaction,
    user,
    item: {
      channel: asString(item.channel),
      ts: asString(item.ts),
      thread_ts: asString(item.thread_ts),
    },
  };
}

async function getChannelMetadata(client: SlackWebClient, channel: string) {
  try {
    const result = await client.conversations.info({ channel });
    return {
      name: result.channel?.name,
      topic: result.channel?.topic?.value,
    };
  } catch {
    return {};
  }
}

async function getSlackUserDisplayName(
  client: Pick<SlackWebClient, "users">,
  userId: string | undefined
): Promise<string | undefined> {
  if (!userId || !client.users?.info) return undefined;
  try {
    const result = await client.users.info({ user: userId });
    const profile = result.user?.profile;
    return (
      profile?.display_name?.trim() ||
      profile?.real_name?.trim() ||
      result.user?.real_name?.trim() ||
      result.user?.name?.trim() ||
      undefined
    );
  } catch {
    return undefined;
  }
}

function resolveSlackConversationType(
  data: MessageData
): ChannelConversationType {
  if (data.channel_type === "im") return "direct_message";
  if (data.channel_type === "mpim") return "group_direct_message";
  if (data.thread_ts && data.thread_ts !== data.ts) return "thread_reply";
  return "channel_message";
}

function slackToolTargetsThread(
  event: unknown,
  channel: string,
  threadTs: string | undefined
): boolean {
  if (!event || typeof event !== "object") return false;
  const candidate = event as Record<string, unknown>;
  if (candidate.type !== "tool_call") return false;
  if (
    candidate.name !== "slack.send_message" &&
    candidate.name !== "slack_send_message"
  ) {
    return false;
  }
  const input =
    candidate.arguments && typeof candidate.arguments === "object"
      ? (candidate.arguments as Record<string, unknown>)
      : candidate.args && typeof candidate.args === "object"
        ? (candidate.args as Record<string, unknown>)
        : undefined;
  return input?.channel === channel && input.threadTs === threadTs;
}

/** Models mangle long random tokens, so replies carry a placeholder the bot fills in. */
function withPairingLink(
  payloads: Array<{ text?: string }>,
  link: string | undefined
): Array<{ text?: string }> {
  if (!link) return payloads;
  if (!payloads.some((p) => p.text?.includes(SLACK_PAIR_LINK_PLACEHOLDER))) {
    return [...payloads, { text: `Link your ${escapeMrkdwn(platformName(getSlackContext().getConfig().branding))} account: ${link}` }];
  }
  return payloads.map((p) => ({
    ...p,
    text: p.text?.split(SLACK_PAIR_LINK_PLACEHOLDER).join(link),
  }));
}

async function sendSlackReply(
  client: SlackWebClient,
  channel: string,
  payloads: Array<{ text?: string }>,
  threadTs?: string
): Promise<void> {
  for (const payload of payloads) {
    if (!payload.text) continue;
    const text = markdownToMrkdwn(payload.text);
    for (const chunk of splitMessage(text)) {
      await client.chat.postMessage({
        channel,
        text: chunk,
        mrkdwn: true,
        thread_ts: threadTs,
        unfurl_links: false,
        unfurl_media: false,
      });
    }
  }
}

async function sendSlackError(
  client: SlackWebClient,
  channel: string,
  threadTs: string | undefined,
  text: string
): Promise<void> {
  await client.chat.postMessage({
    channel,
    text,
    mrkdwn: true,
    thread_ts: threadTs,
  });
}

async function sendSlackFileError(
  client: SlackWebClient,
  channel: string,
  threadTs: string | undefined,
  text: string
): Promise<void> {
  await client.chat.postMessage({
    channel,
    text,
    mrkdwn: true,
    thread_ts: threadTs,
    unfurl_links: false,
    unfurl_media: false,
  });
}

async function collectSlackAttachments(params: {
  data: MessageData;
  client: SlackWebClient;
  botToken: string;
  threadTs?: string;
}): Promise<{ contentSuffix: string; attachments: FileAttachment[] }> {
  const { data, client, botToken, threadTs } = params;
  const files = data.files ?? [];
  if (files.length === 0) return { contentSuffix: "", attachments: [] };

  const saveMediaFile = getSlackContext().saveMediaFile;
  if (!saveMediaFile) {
    throw new Error(
      "Media upload is not available in the Slack extension context"
    );
  }

  const snippets: string[] = [];
  const attachments: FileAttachment[] = [];

  for (const file of files) {
    if (file.size && file.size > MAX_UPLOAD_SIZE_BYTES) {
      await sendSlackFileError(
        client,
        data.channel,
        threadTs,
        formatSlackFileError(file, "File exceeds the 25MB upload limit")
      );
      continue;
    }

    if (!isSupportedSlackFile(file)) {
      await sendSlackFileError(
        client,
        data.channel,
        threadTs,
        formatSlackFileError(
          file,
          `Unsupported file type ${file.mimetype ?? file.filetype ?? "unknown"}`
        )
      );
      continue;
    }

    try {
      const downloaded = await downloadSlackFile(file, botToken);
      attachments.push(await uploadSlackFileToMedia(downloaded, saveMediaFile));
    } catch (err) {
      const preview = extractSlackFilePreview(file);
      if (preview) snippets.push(preview);
      const reason = err instanceof Error ? err.message : "Download failed";
      await sendSlackFileError(
        client,
        data.channel,
        threadTs,
        formatSlackFileError(file, reason)
      );
    }
  }

  return {
    contentSuffix: snippets.join("\n\n"),
    attachments,
  };
}

function createSlackMessageAttachmentCollector() {
  const ttlMs = 10 * 60 * 1000;
  const maxEntries = 5000;
  const entries = new Map<string, { expiresAt: number; result: ReturnType<typeof collectSlackAttachments> }>();

  return (team: string, params: Parameters<typeof collectSlackAttachments>[0]) => {
    const { data } = params;
    if (!data.files?.length) return collectSlackAttachments(params);

    const now = Date.now();
    for (const [key, entry] of entries) {
      if (entry.expiresAt > now) break;
      entries.delete(key);
    }

    const key = `${team}:${data.channel}:${data.ts}`;
    const existing = entries.get(key);
    if (existing) return existing.result;

    // Cache the promise so both Slack deliveries share an in-flight download.
    const result = collectSlackAttachments(params).catch((error: unknown) => {
      if (entries.get(key)?.result === result) entries.delete(key);
      throw error;
    });
    entries.set(key, { expiresAt: now + ttlMs, result });
    if (entries.size > maxEntries) {
      const oldest = entries.keys().next();
      if (!oldest.done) entries.delete(oldest.value);
    }
    return result;
  };
}

function withContentSuffix(content: string, suffix: string): string {
  const trimmed = content.trim();
  if (!suffix) return trimmed;
  return trimmed ? `${trimmed}\n\n${suffix}` : suffix;
}

async function uploadSlackFileOutput(params: {
  client: SlackWebClient;
  channel: string;
  threadTs?: string;
  event: FileOutputEvent;
}): Promise<void> {
  const { client, channel, threadTs, event } = params;
  try {
    const readMediaFile = getSlackContext().readMediaFile;
    if (!readMediaFile) {
      throw new Error(
        "Media download is not available in the Slack extension context"
      );
    }
    if (!client.files?.uploadV2) {
      throw new Error("Slack file upload API is not available");
    }
    const media = await readMediaFile(event.fileId);
    await client.files.uploadV2({
      channel_id: channel,
      thread_ts: threadTs,
      file: media.data,
      filename: media.filename || event.filename,
      title: media.filename || event.filename,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : "Upload failed";
    await sendSlackFileError(
      client,
      channel,
      threadTs,
      `Could not upload ${event.filename} to Slack: ${reason}`
    );
  }
}

function formatThinkingMessage(text: string): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  const truncated =
    trimmed.length > MAX_THINKING_CHARS
      ? trimmed.slice(0, MAX_THINKING_CHARS) + "…"
      : trimmed;
  // Break into lines after sentences (.) and dashes (-)
  const formatted = truncated.replace(/\.\s+/g, ".\n").replace(/ - /g, "\n- ");
  return `🧠 Thinking:\n${formatted}`;
}

function startThinkingStreamDisplay(params: {
  client: SlackWebClient;
  channel: string;
  threadTs: string;
  agentId: string;
  sessionKey: string;
  deleteOnComplete: boolean;
  logPrefix: string;
}): ThinkingStreamDisplay {
  const {
    client,
    channel,
    threadTs,
    agentId,
    sessionKey,
    deleteOnComplete,
    logPrefix,
  } = params;
  let messageTs: string | undefined;
  let matchedSessionId: string | undefined;
  let closed = false;
  let unsubscribe: () => void = () => {};
  let posting = false;
  let pendingPost: Promise<void> | null = null;
  let latestText: string | undefined;
  let lastUpdateTime = 0;
  let throttleTimer: ReturnType<typeof setTimeout> | null = null;
  let accumulatedThinking = "";

  const setSessionId = (sessionId: string | undefined) => {
    if (!sessionId) return;
    matchedSessionId = sessionId;
  };

  const matchesRun = (event: {
    agentId: string;
    sessionId: string;
    sessionKey?: string;
  }) => {
    if (event.agentId !== agentId) return false;
    if (matchedSessionId) return event.sessionId === matchedSessionId;
    if (event.sessionKey !== sessionKey) return false;
    matchedSessionId = event.sessionId;
    return true;
  };

  const doUpdate = async (text: string) => {
    if (!messageTs || closed) return;
    try {
      await client.chat.update({ channel, ts: messageTs, text, mrkdwn: true });
      lastUpdateTime = Date.now();
    } catch (err) {
      console.debug(`${logPrefix} Thinking message update failed:`, err);
    }
  };

  const publishThinking = async (text: string) => {
    latestText = text;

    // First message: post it immediately
    if (!messageTs && !posting) {
      posting = true;
      pendingPost = (async () => {
        try {
          const result = await client.chat.postMessage({
            channel,
            text,
            mrkdwn: true,
            thread_ts: threadTs,
            unfurl_links: false,
            unfurl_media: false,
          });
          messageTs = result.ts;
          lastUpdateTime = Date.now();
        } catch (err) {
          console.debug(`${logPrefix} Thinking message post failed:`, err);
        } finally {
          posting = false;
          pendingPost = null;
        }
      })();
      await pendingPost;
      return;
    }

    // Still posting the first message — just buffer
    if (posting) return;

    // Throttle updates: if enough time has passed, update now
    const elapsed = Date.now() - lastUpdateTime;
    if (elapsed >= THINKING_UPDATE_INTERVAL_MS) {
      if (throttleTimer) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      await doUpdate(text);
    } else if (!throttleTimer) {
      // Schedule a trailing update
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        if (!closed && latestText && messageTs) {
          doUpdate(latestText);
        }
      }, THINKING_UPDATE_INTERVAL_MS - elapsed);
    }
  };

  const cleanup = async () => {
    if (closed) return;
    closed = true;
    unsubscribe();
    if (throttleTimer) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
    await pendingPost;
    if (!deleteOnComplete || !messageTs) return;
    try {
      await client.chat.delete({ channel, ts: messageTs });
    } catch (err) {
      console.debug(`${logPrefix} Thinking message cleanup failed:`, err);
    }
  };

  unsubscribe = getSlackContext().subscribe("agent.stream", async (payload) => {
    const event = payload as {
      type: "thinking" | "done" | "error";
      data?: string;
      agentId: string;
      sessionId: string;
      sessionKey?: string;
    };
    if (!matchesRun(event)) return;
    if (event.type === "thinking") {
      if (closed) return;
      accumulatedThinking += event.data ?? "";
      const text = formatThinkingMessage(accumulatedThinking);
      try {
        await publishThinking(text);
      } catch (err) {
        console.debug(`${logPrefix} Thinking message update failed:`, err);
      }
      return;
    }
    if (event.type === "done" || event.type === "error") {
      await cleanup();
    }
  });

  return { cleanup, setSessionId };
}

/** Posts a pairing link privately to the trusted Slack sender (never model-chosen). */
async function sendPairingLink(
  client: SlackWebClient,
  channel: string,
  user: string,
  threadTs: string | undefined
): Promise<void> {
  const pairing = getSlackPairingService();
  const workspace = pairing ? await getSlackWorkspace(client) : undefined;
  let text = "Account pairing requires web login and a verified Slack workspace. Contact your administrator.";
  if (pairing && workspace) {
    try {
      const link = await pairing.issue(workspace, user, client);
      text = `Link your existing ${escapeMrkdwn(platformName(getSlackContext().getConfig().branding))} account: ${link}\nThis single-use link expires in 10 minutes.`;
    } catch (error) {
      text = error instanceof SlackPairingError ? error.message : "Slack pairing is unavailable. Please try again.";
    }
  }
  await client.chat.postEphemeral({ channel, user, text, thread_ts: threadTs, mrkdwn: true });
}

async function handleBangCommand(
  data: MessageData,
  client: SlackWebClient,
  target: SlackMessageTarget,
  bang: { command: "new" | "stop" | "pair"; arg?: string }
): Promise<boolean> {
  if (!data.user) return false;

  if (bang.command === "pair") {
    await sendPairingLink(client, data.channel, data.user, data.thread_ts);
    return true;
  }

  const requesterUserId = await resolveSlackRequester(client, data.user);
  const sessionKey = target.isMainSession
    ? legacySlackDmSessionKey(data.channel, requesterUserId)
    : buildSlackSessionKey(data.channel, data.thread_ts);
  const effectiveSessionKey = bang.arg || sessionKey;
  const binding = data.thread_ts && data.thread_ts !== data.ts
    ? withThreadBindings(getSlackContext().getDataDir(), (store) =>
        store.getBinding(data.channel, data.thread_ts!, target.agent.id))
    : undefined;
  const sessionOwnerId = binding?.owner === undefined ? requesterUserId : binding.owner ?? undefined;

  if (bang.command === "new") {
    try {
      const ctx = getSlackContext();
      if (binding) {
        await ctx.resetSession(target.agent.id, binding.sessionId, sessionOwnerId);
        withThreadBindings(ctx.getDataDir(), (store) =>
          store.deleteBinding(data.channel, data.thread_ts!, target.agent.id));
      }
      const cleared = binding ? undefined : await ctx.clearSessionEntry(
        target.agent.id,
        effectiveSessionKey,
        requesterUserId
      );
      if (cleared) {
        ctx.deleteSession(target.agent.id, cleared.sessionId);
        await ctx.invalidateHistoryCache(target.agent.id, cleared.sessionId, requesterUserId);
      }
      await client.chat.postEphemeral({
        channel: data.channel,
        user: data.user,
        text: "Context cleared, new session started.",
        mrkdwn: true,
      });
    } catch (err) {
      const text = err instanceof Error ? err.message : "Unknown error";
      await client.chat.postEphemeral({
        channel: data.channel,
        user: data.user,
        text: `Error: ${text}`,
        mrkdwn: true,
      });
    }
    return true;
  }

  if (bang.command === "stop") {
    try {
      const agentResult = await getSlackContext().runAgent({
        agentId: target.agent.id,
        userId: requesterUserId,
        ...(binding ? { sessionId: binding.sessionId, sessionOwnerId: sessionOwnerId ?? null } : {}),
        message: "/stop",
        sessionKey: effectiveSessionKey,
        source: "slack",
        slackDelivery: {
          channel: data.channel,
          threadTs: data.thread_ts,
          eventId: data.ts,
        },
      });
      await client.chat.postEphemeral({
        channel: data.channel,
        user: data.user,
        text: agentResult.payloads[0]?.text ?? "Abort requested.",
        mrkdwn: true,
      });
    } catch (err) {
      const text = err instanceof Error ? err.message : "Unknown error";
      await client.chat.postEphemeral({
        channel: data.channel,
        user: data.user,
        text: `Error: ${text}`,
        mrkdwn: true,
      });
    }
    return true;
  }

  return false;
}

async function handleSlackMessage(
  data: MessageData,
  client: SlackWebClient,
  target: SlackMessageTarget,
  botUserId: string | undefined,
  busyNotice: ReturnType<typeof createBusyNoticePolicy>,
  // Returns false when this delivery duplicates one already being acted on.
  claimEvent: () => boolean = () => true,
  // Drops the claim taken via claimEvent above. Only called on a genuine
  // unhandled failure (see the two call sites below), never when an error
  // was already caught and reported to the user.
  releaseEvent: () => void = () => {},
  collectAttachments: typeof collectSlackAttachments = collectSlackAttachments,
  submitDm?: (text: string, collectFiles: () => ReturnType<typeof collectSlackAttachments>) => Promise<boolean>,
): Promise<void> {
  // Detect bang commands on raw text before any normalization/mention gating.
  // Bang commands bypass mention requirements — they're slash-command alternatives.
  const rawBang = target.proactiveReply
    ? undefined
    : detectBangCommand(data.text?.trim() ?? "");
  if (rawBang && (data.bot_id || (botUserId && data.user === botUserId))) {
    return; // never process bot's own messages
  }
  // Claim at most once per delivery: a bang command that falls through to
  // normal handling must not be rejected by its own earlier claim.
  let claimResult: boolean | undefined;
  const claimOnce = (): boolean => (claimResult ??= claimEvent());
  // Drops the claim taken above, if any, and resets the memo so this same
  // call cannot short-circuit back to a claim that no longer exists.
  const releaseClaim = (): void => {
    if (!claimResult) return;
    releaseEvent();
    claimResult = undefined;
  };
  const fileThreadTs = data.thread_ts ?? data.ts;
  let collected: ReturnType<typeof collectSlackAttachments> | undefined;
  const collectFiles = () => collected ??= collectAttachments({
    data, client, botToken: target.config.token ?? "", threadTs: fileThreadTs,
  });
  const dm = submitDm && data.channel_type === "im" && !target.proactiveReply
    ? processMessage(data, target.config, botUserId)
    : undefined;
  if (submitDm && dm?.shouldReply) {
    if (!claimOnce()) return;
    try {
      if (await submitDm(dm.normalizedContent, collectFiles)) return;
    } catch (error) {
      releaseClaim();
      throw error;
    }
  }
  if (rawBang) {
    if (!claimOnce()) return;
    try {
      const handled = await handleBangCommand(data, client, target, rawBang);
      if (handled) return;
    } catch (err) {
      // A failed error reply leaves nothing communicated. Allow Slack to retry.
      releaseClaim();
      throw err;
    }
  }

  let binding: SlackThreadSessionBinding | undefined;
  if (data.thread_ts && data.thread_ts !== data.ts) {
    try {
      binding = withThreadBindings(
        getSlackContext().getDataDir(),
        (store) =>
          store.getBinding(data.channel, data.thread_ts!, target.agent.id)
      );
    } catch (err) {
      console.debug(`${target.logPrefix} Thread binding lookup failed:`, err);
    }
  }

  const result = dm ?? processMessage(
    data,
    binding?.source === "agent"
      ? withoutSlackMentionRequirement(target, data.channel).config
      : target.config,
    botUserId
  );
  const historyLimit = target.config.historyLimit ?? 20;

  if (!result.shouldReply) {
    if (result.reason && result.reason !== "author_is_bot") {
      console.debug(`${target.logPrefix} Ignored: ${result.reason}`);
    }
    return;
  }

  if (!claimOnce()) return;
  if (target.proactiveReply && !claimProactiveReply(target, data)) {
    console.debug(`${target.logPrefix} Ignored: proactive_reply_not_allowed`);
    return;
  }
  const threadPolicy = target.channelConfig?.threadPolicy ?? target.dmConfig?.threadPolicy;
  const historyKey = buildSlackHistoryKey(data.channel, data.thread_ts);
  const defaultReplyThreadTs = resolveReplyThreadTs(
    target.channelConfig?.threadPolicy ?? target.dmConfig?.threadPolicy,
    data.ts,
    data.thread_ts
  );
  const replyThreadTs = binding ? data.thread_ts : defaultReplyThreadTs;
  // Proactive participants keep their own DM session and owner, not the bound session.
  if (target.proactiveReply) binding = undefined;

  let thinkingDisplay: ThinkingStreamDisplay | null = null;
  let progressDisplay: SlackProgressDisplay | null = null;
  let failureKind: import("@mage/shared").RunFailureKind | undefined;
  let runAborted = false;
  let resultSessionId: string | undefined;
  let sessionKey: string | undefined;
  try {
    const { contentSuffix, attachments } = await collectFiles();
    const content = withContentSuffix(result.normalizedContent, contentSuffix);
    if (!content && attachments.length === 0) return;

    // Also detect bang commands on normalized content (after mention stripping).
    // This handles "@bot !new" where the raw text starts with a mention, not !.
    const normalizedBang =
      rawBang || target.proactiveReply ? undefined : detectBangCommand(content);
    if (normalizedBang && attachments.length === 0) {
      const handled = await handleBangCommand(
        data,
        client,
        target,
        normalizedBang
      );
      if (handled) return;
    }

    const requesterUserId = target.proactiveReply
      ? await resolveProactiveSlackRequester(client, data.user, target.agent.id)
      : await resolveSlackRequester(client, data.user);
    sessionKey = target.proactiveReply
      ? buildSlackSessionKey(data.channel)
      : target.isMainSession
        ? legacySlackDmSessionKey(data.channel, requesterUserId)
        : buildSlackSessionKey(data.channel, data.thread_ts, result.isDm ? undefined : data.ts, threadPolicy);
    await startThinkingReaction(
      client,
      data.channel,
      data.ts,
      target.agent.id,
      {
        sessionKey,
      }
    );
    thinkingDisplay = target.config.showThinking
      ? startThinkingStreamDisplay({
          client,
          channel: data.channel,
          threadTs: replyThreadTs ?? data.ts,
          agentId: target.agent.id,
          sessionKey,
          deleteOnComplete: target.config.deleteThinkingOnComplete !== false,
          logPrefix: target.logPrefix,
        })
      : null;
    progressDisplay = createSlackProgressDisplay({
      client,
      channel: data.channel,
      threadTs: replyThreadTs,
      logPrefix: target.logPrefix,
      store: getSlackProgressStore(),
      owner: target.logPrefix,
    });
    progressDisplay.start();

    const [channelMeta, threadParent, senderName] = await Promise.all([
      getChannelMetadata(client, data.channel),
      getThreadParent(client, data.channel, data.thread_ts, data.ts),
      getSlackUserDisplayName(client, data.user),
    ]);
    const sender = senderName ?? data.user ?? "unknown";
    recordMessage(
      historyKey,
      {
        author: sender,
        content: data.text ?? "",
        timestamp: slackTsToMs(data.ts),
      },
      50,
      data.ts
    );
    const conversationType = resolveSlackConversationType(data);
    const proactiveDmNotes =
      target.isMainSession &&
      conversationType === "direct_message" &&
      (!data.thread_ts || data.thread_ts === data.ts)
        ? takeProactiveDmNotes(target.agent.id, data.user, data.channel)
        : [];
    const channelName = channelMeta.name;
    const placeChannel = `#${channelName ?? data.channel}`;
    const threadName =
      conversationType === "thread_reply"
        ? `thread:${data.thread_ts ?? data.ts}`
        : undefined;
    const place =
      conversationType === "direct_message"
        ? `direct message / ${sender}`
        : conversationType === "group_direct_message"
          ? `group direct message / ${sender}`
          : conversationType === "thread_reply"
          ? `${placeChannel} / ${threadName}`
          : placeChannel;
    const sessionOwnerId = binding?.owner === undefined ? requesterUserId : binding.owner ?? undefined;
    const ctx = getSlackContext();
    // Resolve persisted availability explicitly: an indexed ID alone can outlive its history.
    if (binding && !(await ctx.hasSession(target.agent.id, binding.sessionId, sessionOwnerId))) {
      await ctx.resetSession(target.agent.id, binding.sessionId, sessionOwnerId);
      const entry = await ctx.ensureSession(target.agent.id, sessionKey, sessionOwnerId);
      binding = withThreadBindings(ctx.getDataDir(), (store) => store.setBinding({
        ...binding!, sessionId: entry.sessionId,
      }));
    } else if (!binding && !result.isDm && !target.isMainSession && (threadPolicy ?? "always") === "always") {
      const entry = await ctx.ensureSession(target.agent.id, sessionKey, sessionOwnerId);
      binding = withThreadBindings(ctx.getDataDir(), (store) => store.setBinding({
        channelId: data.channel,
        threadTs: data.thread_ts ?? data.ts,
        agentId: target.agent.id,
        sessionId: entry.sessionId,
        owner: sessionOwnerId ?? null,
        source: "inbound",
      }));
    }
    const requesterId = `slack:${await getSlackWorkspace(client) ?? "unknown"}:${data.user ?? "unknown"}`;
    const context = buildSlackContext({
      metadata: {
        channel: "slack",
        place,
        conversationType,
        sender,
        conversationId: data.channel,
      },
      channelName,
      channelTopic: channelMeta.topic,
      threadName,
      threadParent: threadParent ?? undefined,
      proactiveDmNotes: proactiveDmNotes.map((note) => note.text),
      unpairedSender: Boolean(getSlackPairingService()) && !requesterUserId,
      history: getHistory(historyKey, historyLimit),
    });

    const fileUploads: Promise<void>[] = [];
    let slackToolPostedToThread = false;
    const slackToolCallsToThread = new Set<string>();
    const activeSender: ActiveSlackSender | undefined = data.user
      ? { agentId: target.agent.id, sessionKey, requesterId, client, user: data.user, channel: data.channel, messageTs: data.ts, threadTs: replyThreadTs }
      : undefined;
    let untrack: (() => void) | undefined;
    const runAgent = async (sessionId?: string) => {
      untrack = activeSender
        ? trackSlackSender(Object.assign(activeSender, { sessionId, threadTs: replyThreadTs }))
        : undefined;
      try {
        const response = await runAgentFor(sessionId);
        if (!response.meta.queued) untrack?.();
        return response;
      } catch (error) {
        untrack?.();
        throw error;
      }
    };
    const runAgentFor = (sessionId?: string) =>
      getSlackContext().runAgent({
        agentId: target.agent.id,
        userId: requesterUserId,
        sessionOwnerId: sessionOwnerId ?? null,
        requesterId,
        message: content,
        attachments,
        ...(sessionId ? { sessionId } : {}),
        sessionKey,
        source: "slack",
        origin: { sink: "slack", destination: { channel: replyThreadTs ? `${data.channel}:${replyThreadTs}` : data.channel } },
        slackDelivery: {
          channel: data.channel,
          threadTs: replyThreadTs,
          eventId: data.ts,
        },
        background: Boolean(sessionId),
        context,
        onDeferredResult: async (outcome) => {
          try {
            if ("error" in outcome) {
              if (!runAborted) await sendSlackError(client, data.channel, replyThreadTs, runFailureMessage(failureKind ?? classifyRunFailure(outcome.error), target.agent.language ?? "en"));
            } else if (!outcome.result.meta.queued && !slackToolPostedToThread) {
              await sendSlackReply(client, data.channel, withPairingLink(outcome.result.payloads, activeSender?.pairingLink), replyThreadTs);
            }
            await Promise.all(fileUploads);
          } finally {
            untrack?.();
            await stopThinkingReaction(client, data.channel, data.ts);
          }
        },
        onEvent: (event) => {
          if (event.type === "error") failureKind = event.kind ?? "generic";
          if (event.type === "done" && event.meta?.aborted) runAborted = true;
          if (event.type === "done") {
            untrack?.();
            if (event.meta?.aborted) void stopThinkingReaction(client, data.channel, data.ts);
          }
          if (event.type === "progress")
            progressDisplay?.milestone(event.label);
          if (event.type === "tool_call") {
            const toolMilestone = toolCallMilestone(event.name);
            if (toolMilestone) progressDisplay?.milestone(toolMilestone);
          }
          if (
            event.type === "tool_call" &&
            slackToolTargetsThread(event, data.channel, replyThreadTs)
          ) {
            slackToolCallsToThread.add(event.id);
          }
          if (
            event.type === "tool_result" &&
            !event.isError &&
            slackToolCallsToThread.has(event.id)
          ) {
            slackToolPostedToThread = true;
          }
          if (event.type !== "file_output") return;
          fileUploads.push(
            uploadSlackFileOutput({
              client,
              channel: data.channel,
              threadTs: fileThreadTs,
              event,
            })
          );
        },
      });
    const agentResult = await runAgent(binding?.sessionId);
    resultSessionId = agentResult.meta.sessionId;
    thinkingDisplay?.setSessionId(agentResult.meta.sessionId);

    if (agentResult.meta.queued) {
      await progressDisplay.finish("waiting");
      const run = await ctx.getActiveRun?.(target.agent.id, agentResult.meta.sessionId, sessionOwnerId).catch(() => undefined);
      const notice = busyNotice(JSON.stringify([target.agent.id, data.channel, sessionKey]), run, !target.proactiveReply);
      if (notice.kind === "reply") {
        await sendSlackReply(
          client,
          data.channel,
          [{ text: notice.text }],
          replyThreadTs
        );
      } else {
        try {
          await client.reactions.add({ channel: data.channel, timestamp: data.ts, name: "hourglass_flowing_sand" });
        } catch {
          // Slack may reject duplicate reactions or unavailable scopes.
        }
      }
      await thinkingDisplay?.cleanup();
      return;
    }

    if (!slackToolPostedToThread) {
      await sendSlackReply(
        client,
        data.channel,
        withPairingLink(agentResult.payloads, activeSender?.pairingLink),
        replyThreadTs
      );
    }
    await Promise.all(fileUploads);

    await progressDisplay.finish(
      agentResult.meta.aborted ? "interrupted" : "completed"
    );

    if (target.config.clearHistoryAfterReply === true) {
      clearHistory(historyKey);
    }
    await thinkingDisplay?.cleanup();
    await stopThinkingReaction(client, data.channel, data.ts);
  } catch (err) {
    getSlackContext().logger.error("[slack] agent reply failed", (err instanceof Error ? err.message : String(err)).split(/\r?\n/, 1)[0], {
      agentId: target.agent.id,
      channel: "slack",
      sessionKey,
      ...((resultSessionId ?? binding?.sessionId) ? { sessionId: resultSessionId ?? binding?.sessionId } : {}),
    });
    try {
      const aborted = runAborted || (err instanceof Error && err.name === "AbortError");
      await progressDisplay?.finish(aborted ? "interrupted" : "failed");
      if (!aborted) {
        await sendSlackError(client, data.channel, replyThreadTs, runFailureMessage(failureKind ?? classifyRunFailure(err), target.agent.language ?? "en"));
      }
      await thinkingDisplay?.cleanup();
      await stopThinkingReaction(client, data.channel, data.ts);
    } catch (reportErr) {
      // The error above couldn't even be reported to the user (e.g. Slack
      // itself is unreachable), so nothing was actually communicated.
      // Release so Slack's retry is processed instead of being suppressed
      // for the rest of the claim's TTL.
      releaseClaim();
      throw reportErr;
    }
  }
}

function takeProactiveDmNotes(
  agentId: string,
  userId: string | undefined,
  channelId: string
) {
  return withProactiveDmNotes(getSlackContext().getDataDir(), (store) =>
    store.takeNotes(agentId, userId, channelId)
  );
}

async function handleSlackReaction(
  data: ReactionData,
  client: SlackWebClient,
  target: SlackReactionTarget,
  action: "add" | "remove",
  botUserId: string | undefined,
  botId: string | undefined
): Promise<void> {
  if (botUserId && data.user === botUserId) {
    console.debug(`${target.logPrefix} Reaction ignored: self_reaction`);
    return;
  }
  const channel = data.item.channel;
  const proactiveReply = Boolean(
    target.dmConfig &&
    !isDmUserAllowed(target.dmConfig, data.user) &&
    target.dmConfig.proactiveReplies?.enabled &&
    channel &&
    data.item.ts &&
    isTrackedProactiveMessage(target.agent.id, channel, data.item.ts)
  );
  if (
    target.dmConfig &&
    !isDmUserAllowed(target.dmConfig, data.user) &&
    !proactiveReply
  ) {
    console.debug(`${target.logPrefix} Reaction ignored: dm_user_not_allowed`);
    return;
  }
  const route = channel ? target.config.channels?.[channel] : undefined;
  const mode = route?.reactionNotifications ?? "off";
  let result = processReaction(data, target.config, undefined, botUserId);
  let messageInfo: Awaited<ReturnType<typeof lookupReactionMessage>>;
  if (mode === "own" && result.reason === "no_message_author") {
    messageInfo = await lookupReactionMessage(
      client,
      channel ?? "",
      data.item.ts ?? ""
    );
    result = processReaction(
      data,
      target.config,
      messageInfo?.author,
      botUserId,
      botId
    );
  }
  if (!result.shouldProcess || !result.channel || !result.messageTs) {
    if (result.reason && result.reason !== "channel_not_configured") {
      console.debug(`${target.logPrefix} Reaction ignored: ${result.reason}`);
    }
    return;
  }

  const context = buildSlackContext({
    reaction: {
      emoji: data.reaction,
      user: data.user,
      messageId: result.messageTs,
      action,
    },
  });

  try {
    if (!messageInfo && !data.item.thread_ts) {
      messageInfo = await lookupReactionMessage(
        client,
        result.channel,
        result.messageTs
      );
    }
    const reactionThreadTs = data.item.thread_ts ?? messageInfo?.threadTs;
    const requesterUserId = proactiveReply
      ? await resolveProactiveSlackRequester(client, data.user, target.agent.id)
      : await resolveSlackRequester(client, data.user);
    const agentResult = await getSlackContext().runAgent({
      agentId: target.agent.id,
      userId: requesterUserId,
      message: formatReactionMessage(data, action, messageInfo?.text),
      sessionKey: proactiveReply
        ? buildSlackSessionKey(result.channel)
        : target.dmConfig
          ? legacySlackDmSessionKey(result.channel, requesterUserId)
          : buildSlackSessionKey(result.channel, reactionThreadTs),
      source: "slack",
      origin: { sink: "slack", destination: { channel: `${result.channel}:${reactionThreadTs ?? result.messageTs}` } },
      slackDelivery: {
        channel: result.channel,
        threadTs: reactionThreadTs,
        eventId: result.messageTs,
      },
      context,
    });
    if (!agentResult.meta.queued) {
      await sendSlackReply(
        client,
        result.channel,
        agentResult.payloads,
        reactionThreadTs ?? result.messageTs
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message === "Agent access denied") {
      getSlackContext().logger.warn(`${target.logPrefix} Reaction denied`, {
        agentId: target.agent.id,
        slackUser: data.user,
        channel: result.channel,
        reason: err.message,
      });
      return;
    }
    console.error(`${target.logPrefix} Reaction error:`, err);
  }
}

function setupSlackBroadcasts(params: {
  client: SlackWebClient;
  textAccumulators: Map<string, string>;
  acceptsAgent: (agentId: string) => boolean;
  getBroadcastChannel: () => string | undefined;
  logPrefix: string;
}): () => void {
  const {
    client,
    textAccumulators,
    acceptsAgent,
    getBroadcastChannel,
    logPrefix,
  } = params;

  return getSlackContext().subscribe("agent.stream", async (payload) => {
    const event = payload as {
      type: "text" | "done" | "error";
      data?: string;
      agentId: string;
      sessionId: string;
      source?: string;
    };
    if (!acceptsAgent(event.agentId)) return;
    if (event.source === "slack" || event.source === "heartbeat") return;

    const broadcastChannel = getBroadcastChannel();
    if (!broadcastChannel) return;

    const mainEntry = await getSlackContext().getSessionEntry(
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
        for (const chunk of splitMessage(markdownToMrkdwn(text))) {
          await client.chat.postMessage({
            channel: broadcastChannel,
            text: chunk,
            mrkdwn: true,
            unfurl_links: false,
            unfurl_media: false,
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
  });
}

function resolveCommandTarget(
  componentConfig: SlackComponentConfig,
  agentsById: Map<string, AgentConfig>,
  fallbackAgent: AgentConfig | undefined,
  command: SlackCommandData
): SlackCommandTarget | null {
  const route = componentConfig.channels?.[command.channel_id];
  if (route) {
    if (
      route.users &&
      route.users.length > 0 &&
      !matchesUserAllowlist(command.user_id, route.users)
    ) {
      return null;
    }
    const agent = agentsById.get(route.agent);
    return agent
      ? {
          agent,
          config: componentConfig,
          channelConfig: route,
          isDm: false,
        }
      : null;
  }

  const isDm = command.channel_id.startsWith("D");
  if (
    isDm &&
    componentConfig.dm?.enabled !== false &&
    componentConfig.dm?.agent
  ) {
    if (
      componentConfig.dm.allowFrom &&
      componentConfig.dm.allowFrom.length > 0 &&
      !matchesUserAllowlist(command.user_id, componentConfig.dm.allowFrom)
    ) {
      return null;
    }
    const agent = agentsById.get(componentConfig.dm.agent);
    return agent ? { agent, config: componentConfig, isDm: true } : null;
  }

  if (!componentConfig.channels && fallbackAgent) {
    return {
      agent: fallbackAgent,
      config: componentConfig,
      isDm,
    };
  }

  return null;
}

type SlackBotWiring = {
  app: App;
  agentId: string;
  botKey: string;
  token: string;
  logPrefix: string;
  dmFor(agentId: string): SlackComponentDmConfig | undefined;
  resolveMessageTarget(data: MessageData): SlackMessageTarget | null;
  resolveReactionTarget(data: ReactionData): SlackReactionTarget | null;
  resolveCommandTarget(command: SlackCommandData): SlackCommandTarget | null;
  recoveryPrefixes(): string[];
  acceptsAgent(agentId: string): boolean;
  getBroadcastChannel(): string | undefined;
  initialize?: () => Promise<void>;
};

/** Event, command, and lifecycle wiring shared by the component and per-agent bots. */
function wireSlackBot(w: SlackBotWiring): SlackBot {
  const { app, logPrefix, resolveMessageTarget, resolveReactionTarget } = w;
  const client = app.client as unknown as SlackWebClient;
  const textAccumulators = new Map<string, string>();
  const unlockedThreadKeys = new Set<string>();
  // Threads where a mention was admitted by the Durable path (unlockedThreadKeys is also filled by legacy listeners).
  const durableMentionedThreads = new Set<string>();
  // One claim store per bot: sibling bots in the same channel see the same
  // user message under different event_ids, so a shared store would let one
  // bot's claim suppress every other bot's copy.
  const deduper = createSlackEventDeduper();
  const collectMessageAttachments = createSlackMessageAttachmentCollector();
  const busyNotice = createBusyNoticePolicy();
  let cleanupBroadcasts: (() => void) | null = null;
  let progressRecovery: ReturnType<typeof setInterval> | undefined;
  let botUserId: string | undefined;
  let botId: string | undefined;
  let stopped = false;
  let replyClient: WebClient | undefined;
  let uploadClient: WebClient | undefined;
  const clientForDm = () => replyClient ??= new WebClient(w.token, {
    slackApiUrl: app.client.slackApiUrl,
    timeout: 10_000,
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
  });
  const matchesIngress = (ingress: ChannelIngress) => !stopped && ingress.surface === "slack"
    && ingress.botKey === w.botKey && ingress.team === getCachedSlackWorkspace(client);
  const placeMessage = (channel: string, kind?: ChannelPlaceKind): MessageData => ({
    channel, channel_type: kind === "group" ? "mpim" : "channel", ts: "", text: "",
  });
  const channelTarget = (channel: string, agentId: string, kind?: ChannelPlaceKind) => {
    const target = resolveMessageTarget(placeMessage(channel, kind));
    return target?.agent.id === agentId ? target : undefined;
  };
  const placeKinds = new Map<string, Promise<"group" | "channel">>();
  const classifyPlace = async (channel: string, type?: string) => {
    if (type === "mpim") return "group";
    if (type || channel.startsWith("D")) return "channel";

    let kind = placeKinds.get(channel);
    if (!kind) {
      kind = clientForDm().conversations.info({ channel }).then(
        (result) => result.channel?.id === channel && result.channel.is_mpim ? "group" : "channel",
        (error: unknown) => {
          console.debug(`${w.logPrefix} Could not classify Slack conversation ${channel}:`, error instanceof Error ? error.message : String(error));
          return "channel";
        }
      );
      placeKinds.set(channel, kind);
    }
    return kind;
  };
  const classifyMessage = async (data: MessageData) => {
    if (!data.channel_type && await classifyPlace(data.channel) === "group") {
      data.channel_type = "mpim";
    }
  };
  const sharedRoute = (agentId: string, team: string, channel: string, user: string, thread?: string) => {
    const ingress = { surface: "slack", team, botKey: w.botKey, channel, ...(thread && { thread }) } as const;
    return { agentId, actor: { surface: "slack", team, id: user, name: user } as const,
      route: { sink: "slack", destination: { channel }, ingress } };
  };

  const verifyDirectMessage = async (id: string, user: string) => {
    const { channel } = await clientForDm().conversations.info({ channel: id });
    // Slack's Channel type omits the verified peer from its IM response.
    return channel?.id === id && channel.is_im === true && !channel.is_mpim && !channel.is_ext_shared &&
      !("is_ext_ws_shared" in channel && channel.is_ext_ws_shared === true) && "user" in channel && channel.user === user;
  };
  const verifyPlace: ChannelPlaceVerifier = async ({ agentId, ingress, actor, kind, command, unpaired }) => {
    if (!matchesIngress(ingress) || !botUserId || actor.surface !== "slack" || actor.team !== getCachedSlackWorkspace(client) ||
        actor.id === botUserId) return false;
    if (kind === "dm") {
      const dm = w.dmFor(agentId);
      if (!dm || dm.enabled === false || !isDmUserAllowed(dm, actor.id)) return false;
      if (!unpaired) return verifyDirectMessage(ingress.channel, actor.id);
      const multiUser = getSlackContext().getConfig().extensions?.multiUser?.enabled === true;
      if (multiUser ? !getSlackPairingService() : dm.allowFrom?.length === 1) return false;
      if (!await verifyDirectMessage(ingress.channel, actor.id)) return false;
      const pairing = getSlackPairingService();
      return !multiUser || (pairing !== undefined && pairing.resolve(actor.team, actor.id) === undefined);
    }
    const target = channelTarget(ingress.channel, agentId, kind);
    if (!target || (!command && target.channelConfig?.users?.length && !matchesUserAllowlist(actor.id, target.channelConfig.users))) return false;
    const { channel } = await clientForDm().conversations.info({ channel: ingress.channel });
    if (channel?.id !== ingress.channel || channel.is_im || channel.is_archived || channel.is_ext_shared ||
        ("is_ext_ws_shared" in channel && channel.is_ext_ws_shared === true)) return false;
    if (kind === "group") {
      if (!channel.is_mpim) return false;
    } else if (channel.is_mpim || (!channel.is_channel && !channel.is_group) || channel.is_member !== true) return false;
    if (!command && channel.is_member === true) return true;
    const members = await slackChannelMembers(clientForDm(), ingress.channel);
    return members.includes(botUserId) && (!command || members.includes(actor.id));
  };

  const dmRoute = async (
    agentId: string, team: string, channel: string, user: string, thread?: string,
  ) => {
    const input = sharedRoute(agentId, team, channel, user, thread);
    const request = { agentId, ingress: input.route.ingress, actor: input.actor };
    const owner = await resolveSlackDmOwner(request);
    if (owner) return { ...input, owner };
    if (await verifySlackPlace({ ...request, kind: "dm", unpaired: true })) return { ...input, kind: "dm" as const };
  };

  const isBound = (team: string | undefined, channelId: string) => !!team &&
    getSlackContext().isChannelBound?.({ surface: "slack", workspace: team, channelId }) === true;
  const collectLegacyAttachments = (body: unknown, data: MessageData): typeof collectSlackAttachments => {
    const team = toSlackEventIdentity(body, data).team ?? getCachedSlackWorkspace(client);
    if (!team || data.channel_type === "im") return collectSlackAttachments;
    return (params) => collectMessageAttachments(team, params);
  };

  const submitPlaceMessage = async (data: MessageData, target: SlackMessageTarget, body: unknown, eventClient: SlackWebClient) => {
    const { channel, user, ts } = data;
    const cachedTeam = getCachedSlackWorkspace(client);
    const event = toSlackEventIdentity(body, data);
    const team = event.team ?? cachedTeam;
    if (event.team && cachedTeam && event.team !== cachedTeam) return isBound(cachedTeam, channel) || isBound(event.team, channel);
    const bound = isBound(team, channel);
    if (!user || data.channel_type === "im") return bound;
    const ctx = getSlackContext();
    const externallyShared = data.externallyShared || asRecord(body).is_ext_shared_channel === true;
    const pair = async () => {
      if (!bound) return false;
      if (data.bot_id || data.user === botUserId || !claimSlackMessageEvent(deduper, body, data, target.logPrefix)) return true;
      try {
        await sendPairingLink(eventClient, channel, user, data.thread_ts);
      } catch (error) {
        releaseSlackMessageEvent(deduper, body, data);
        throw error;
      }
      return true;
    };
    if (detectBangCommand(data.text.trim())?.command === "pair") return pair();
    const gate = processMessage(data, target.config, botUserId);
    const text = gate.normalizedContent;
    const thread = data.thread_ts !== ts ? data.thread_ts : undefined;
    const command = parseDurableChannelCommand(text || data.text);
    if (command && ctx.submitChannelCommand && team && !bound && !externallyShared && !data.bot_id && user !== botUserId) {
      // The gateway verifies membership for commands, including senders outside the mention allowlist.
      const kind = await classifyPlace(channel, data.channel_type);
      const claimBody = { team_id: team };
      if (!claimSlackMessageEvent(deduper, claimBody, data, target.logPrefix)) return true;
      try {
        const reply = durableChannelCommandReply(await ctx.submitChannelCommand({
          ...sharedRoute(target.agent.id, team, channel, user, thread), kind, command,
        }));
        if (reply) {
          await eventClient.chat.postMessage({ channel, text: reply, ...(thread && { thread_ts: thread }) }).catch(() => {
            ctx.logger.warn("Could not acknowledge Durable Slack command", { agentId: target.agent.id, channel });
          });
          return true;
        }
      } catch (error) {
        releaseSlackMessageEvent(deduper, claimBody, data);
        throw error;
      }
      releaseSlackMessageEvent(deduper, claimBody, data);
    }
    if (!gate.shouldReply && gate.reason !== "mention_required") return bound;
    if (gate.shouldReply && detectBangCommand(text)?.command === "pair") return pair();
    if (!ctx.submitChannelInput || !team) return bound;
    const bangText = /^![a-z]/i.test(text);
    const realMention = mentionsSlackBot(data, botUserId) && !bangText && !command;
    const kind = bound ? "channel" : await classifyPlace(channel, data.channel_type);
    const name = data.userName ?? (realMention && bound ? await getSlackUserDisplayName(clientForDm(), user) : undefined);
    const input = sharedRoute(target.agent.id, team, channel, user, thread);
    const parent = await getThreadParent(eventClient, channel, thread, ts, team);
    const rootAuthor = !parent ? undefined
      : (botUserId && parent.userId === botUserId) || (botId && parent.botId === botId) ? target.agent.name
        : await getSlackUserDisplayName(eventClient, parent.userId) ?? parent.author;
    const threadRoot = parent?.content.trim() ? `${rootAuthor}: ${parent.content.trim()}` : undefined;
    const threadUnlock = !bound && (target.channelConfig?.threadUnlock ?? target.config.threadUnlock) === true;
    const threadKey = slackThreadUnlockKey(data, true);
    const ownRoot = !!parent && ((botUserId && parent.userId === botUserId) || (botId && parent.botId === botId));
    const unlocked = threadUnlock && !realMention && !command && !bangText && !!thread && !data.bot_id && user !== botUserId &&
      !!threadKey && (ownRoot || durableMentionedThreads.has(threadKey));
    const mentioned = realMention || unlocked;
    const files = mentioned && !bound && !externallyShared && data.files?.length
      ? await collectMessageAttachments(team, {
        data, client: eventClient, botToken: target.config.token ?? "", threadTs: thread ?? ts,
      })
      : undefined;
    const result = await ctx.submitChannelInput({
      ...input, kind, surface: "slack", text, mentioned, message: { id: ts, timestamp: Number(ts) * 1000 },
      ...(threadRoot && { threadRoot }),
      ...(files && { attachments: files.attachments, attachmentPreview: files.contentSuffix || undefined }),
      requestId: `slack:${team}:${channel}:${ts}`, externallyShared,
      actor: { ...input.actor, name: name ?? user },
    });
    if (realMention && threadUnlock && threadKey && result.status === "admitted") durableMentionedThreads.add(threadKey);
    trackDurableTurn(result, eventClient, channel, ts);
    return result.status !== "not_durable" || isBound(team, channel);
  };

  app.message(async ({ message, client: eventClient, body }) => {
    if (stopped) return;
    const data = toMessageData(message);
    if (!data) return;
    await classifyMessage(data);
    if (stopped) return;
    const target = resolveMessageTarget(data);
    if (!target) return;
    if (!data.bot_id && !(botUserId && data.user === botUserId)) {
      const admission = await admitSlackSender(client, {
        user: data.user,
        externallyShared: data.externallyShared || asRecord(body).is_ext_shared_channel === true,
        logPrefix: target.logPrefix,
      });
      if (!admission.ok || stopped) return;
    }
    if (await submitPlaceMessage(data, target, body, eventClient as unknown as SlackWebClient)) return;
    const threadUnlock =
      !target.dmConfig &&
      (target.channelConfig?.threadUnlock ?? target.config.threadUnlock) ===
        true;
    const mentioned = mentionsSlackBot(data, botUserId);
    const unlockKey = slackThreadUnlockKey(data, mentioned);
    if (threadUnlock && unlockKey && mentioned) {
      unlockedThreadKeys.add(unlockKey);
    }
    const threadKey = slackThreadUnlockKey(data);
    const effectiveTarget =
      threadUnlock && threadKey && unlockedThreadKeys.has(threadKey)
        ? withoutSlackMentionRequirement(target, data.channel)
        : target;
    await handleSlackMessage(
      data,
      eventClient as unknown as SlackWebClient,
      effectiveTarget,
      botUserId,
      busyNotice,
      () => claimSlackMessageEvent(deduper, body, data, target.logPrefix),
      () => releaseSlackMessageEvent(deduper, body, data),
      collectLegacyAttachments(body, data),
      async (text, collectFiles) => {
        const ctx = getSlackContext();
        if ((!ctx.submitChannelInput && !ctx.submitChannelCommand) || !data.user ||
            text.split(/\s+/, 1)[0]?.toLowerCase() === "!pair") return false;
        const team = getCachedSlackWorkspace(client);
        const event = toSlackEventIdentity(body, data);
        if (!team || (event.team && team !== event.team)) return false;
        const thread = data.thread_ts !== data.ts ? data.thread_ts : undefined;
        const input = await dmRoute(target.agent.id, team, data.channel, data.user, thread);
        if (!input) return false;
        const command = parseDurableChannelCommand(text);
        if (command) {
          const reply = durableChannelCommandReply(await ctx.submitChannelCommand?.({ ...input, command }));
          if (!reply) return false;
          await eventClient.chat.postMessage({ channel: data.channel, text: reply, ...(thread && { thread_ts: thread }) }).catch(() => {
            ctx.logger.warn("Could not acknowledge Durable Slack command", { agentId: input.agentId, channel: data.channel });
          });
          return true;
        }
        if (!ctx.submitChannelInput) return false;
        const { attachments, contentSuffix } = await collectFiles();
        if (!text && !attachments.length && !contentSuffix) return true;
        const [name, parent] = await Promise.all([
          getSlackUserDisplayName(clientForDm(), data.user),
          getThreadParent(eventClient as unknown as SlackWebClient, data.channel, thread, data.ts, team),
        ]);
        const message = {
          agentId: input.agentId, route: input.route, surface: "slack" as const,
          actor: { ...input.actor, name: name ?? input.actor.name }, text,
          attachments, attachmentPreview: contentSuffix || undefined, threadRoot: parent?.content,
          requestId: `slack:${team}:${data.channel}:${event.eventId ?? data.ts}`,
        };
        const result = await ctx.submitChannelInput("kind" in input
          ? { ...message, kind: input.kind, message: { id: data.ts, timestamp: Number(data.ts) * 1000 }, mentioned: false }
          : { ...message, owner: input.owner });
        trackDurableTurn(result, eventClient as unknown as SlackWebClient, data.channel, data.ts);
        return result.status !== "not_durable";
      }
    );
  });

  app.event("app_mention", async ({ event, client: eventClient, body }) => {
    if (stopped) return;
    const data = toMessageData(event, true);
    if (!data) return;
    await classifyMessage(data);
    if (stopped) return;
    const target = resolveMessageTarget(data);
    if (!target) return;
    if (!data.bot_id && !(botUserId && data.user === botUserId)) {
      const admission = await admitSlackSender(client, {
        user: data.user,
        externallyShared: data.externallyShared || asRecord(body).is_ext_shared_channel === true,
        logPrefix: target.logPrefix,
      });
      if (!admission.ok || stopped) return;
    }
    if (await submitPlaceMessage(data, target, body, eventClient as unknown as SlackWebClient)) return;
    const threadUnlock =
      !target.dmConfig &&
      (target.channelConfig?.threadUnlock ?? target.config.threadUnlock) ===
        true;
    const unlockKey = slackThreadUnlockKey(data, true);
    if (threadUnlock && unlockKey) {
      unlockedThreadKeys.add(unlockKey);
    }
    const threadKey = slackThreadUnlockKey(data);
    const effectiveTarget =
      threadUnlock && threadKey && unlockedThreadKeys.has(threadKey)
        ? withoutSlackMentionRequirement(target, data.channel)
        : target;
    await handleSlackMessage(
      data,
      eventClient as unknown as SlackWebClient,
      effectiveTarget,
      botUserId,
      busyNotice,
      () => claimSlackMessageEvent(deduper, body, data, target.logPrefix),
      () => releaseSlackMessageEvent(deduper, body, data),
      collectLegacyAttachments(body, data)
    );
  });

  app.event("reaction_added", async ({ event, client: eventClient, body }) => {
    if (stopped) return;
    const data = toReactionData(event);
    if (!data) return;
    const channel = data.item.channel;
    if (channel && (isBound(asString(asRecord(body).team_id), channel) || isBound(getCachedSlackWorkspace(client), channel))) return;
    const target = resolveReactionTarget(data);
    if (!target) return;
    const admission = await admitSlackSender(client, {
      user: data.user,
      externallyShared: asRecord(body).is_ext_shared_channel === true,
      logPrefix: target.logPrefix,
    });
    if (!admission.ok || stopped) return;
    await handleSlackReaction(
      data,
      eventClient as unknown as SlackWebClient,
      target,
      "add",
      botUserId,
      botId
    );
  });

  app.event("reaction_removed", async ({ event, client: eventClient, body }) => {
    if (stopped) return;
    const data = toReactionData(event);
    if (!data) return;
    const channel = data.item.channel;
    if (channel && (isBound(asString(asRecord(body).team_id), channel) || isBound(getCachedSlackWorkspace(client), channel))) return;
    const target = resolveReactionTarget(data);
    if (!target) return;
    const admission = await admitSlackSender(client, {
      user: data.user,
      externallyShared: asRecord(body).is_ext_shared_channel === true,
      logPrefix: target.logPrefix,
    });
    if (!admission.ok || stopped) return;
    await handleSlackReaction(
      data,
      eventClient as unknown as SlackWebClient,
      target,
      "remove",
      botUserId,
      botId
    );
  });

  const registerCommand = (
    name: "/new" | "/stop" | "/help" | "/ping",
    handler: (
      command: SlackCommandData,
      target: SlackCommandTarget,
      respond: SlackRespond
    ) => Promise<void>
  ) => {
    app.command(name, async ({ command, ack, respond }) => {
      await ack();
      if (stopped || isBound(command.team_id, command.channel_id)) return;
      const admission = await admitSlackSender(client, { user: command.user_id, logPrefix });
      if (!admission.ok) {
        await respond({ text: "This Slack account cannot use this app.", response_type: "ephemeral" });
        return;
      }
      if (stopped) return;
      const target = w.resolveCommandTarget({
        channel_id: command.channel_id,
        user_id: command.user_id,
        text: command.text,
      });
      const durableCommand = parseDurableChannelCommand(name);
      const team = getCachedSlackWorkspace(client);
      const ctx = getSlackContext();
      if (durableCommand && ctx.submitChannelCommand && team && command.team_id === team) {
        const { channel_id: channel, user_id: user } = command;
        const kind = await classifyPlace(channel);
        const served = !channel.startsWith("D") && resolveMessageTarget(placeMessage(channel, kind));
        const input = target?.isDm ? await dmRoute(target.agent.id, team, channel, user)
          : served ? { ...sharedRoute(served.agent.id, team, channel, user), kind }
            : undefined;
        const reply = input && durableChannelCommandReply(await ctx.submitChannelCommand({ ...input, command: durableCommand }));
        if (reply) {
          await respond({ text: reply, response_type: "ephemeral" });
          return;
        }
      }
      if (!target) {
        await respond({ text: "No agent is configured for this Slack route.", response_type: "ephemeral" });
        return;
      }
      await handler(
        {
          channel_id: command.channel_id,
          user_id: command.user_id,
          requesterUserId: await resolveSlackRequester(client, command.user_id),
          text: command.text,
        },
        target,
        respond as SlackRespond
      );
    });
  };

  registerCommand("/new", handleNewCommand);
  registerCommand("/stop", handleAbortCommand);
  registerCommand("/help", handleHelpCommand);
  registerCommand("/ping", handlePingCommand);

  return {
    app,
    agentId: w.agentId,
    matchesIngress,
    async verifyChannel({ workspace, channelId, agentId, owner, botKey }) {
      if (stopped || !botUserId || (botKey && botKey !== w.botKey) ||
          workspace !== getCachedSlackWorkspace(client) || !channelTarget(channelId, agentId)) return false;
      return verifyChannel(clientForDm(), channelId, workspace, owner);
    },
    verifyPlace,
    async participants({ agentId, ingress }) {
      if (!matchesIngress(ingress) || !botUserId || !channelTarget(ingress.channel, agentId, "group")) return [];
      const { channel } = await clientForDm().conversations.info({ channel: ingress.channel });
      if (channel?.id !== ingress.channel || !channel.is_mpim || channel.is_ext_shared || channel.is_archived) return [];
      const members = await slackChannelMembers(clientForDm(), ingress.channel);
      if (!members.includes(botUserId)) return [];
      const pairing = getSlackPairingService();
      const multiUser = getSlackContext().getConfig().extensions?.multiUser?.enabled === true;
      if (multiUser && !pairing) throw new Error("Slack pairing is unavailable");
      const dm = w.dmFor(agentId);
      const workspace = getCachedSlackWorkspace(client)!;
      return members.filter((id) => id !== botUserId).map((id) => ({
        id, owner: multiUser ? pairing?.resolve(workspace, id) : dm?.allowFrom?.length === 1 && isDmUserAllowed(dm, id) ? "local" : undefined,
      }));
    },
    async readChannelHistory(request) {
      const target = channelTarget(request.ingress.channel, request.agentId, request.kind);
      if (!target || !matchesIngress(request.ingress)) return { messages: [], more: false };
      return readChannelHistory(clientForDm(), request, botUserId, botId, target.channelConfig?.users);
    },
    async resolveDmOwner({ agentId, ingress, actor, verifyDestination }) {
      const dm = w.dmFor(agentId);
      if (!matchesIngress(ingress) || !dm || dm.enabled === false || actor.surface !== "slack" ||
          ingress.surface !== "slack" || actor.team !== ingress.team || actor.id === botUserId ||
          !isDmUserAllowed(dm, actor.id)) return;
      const multiUser = getSlackContext().getConfig().extensions?.multiUser?.enabled === true;
      if (!multiUser && dm.allowFrom?.length !== 1) return;
      if (verifyDestination && !await verifyDirectMessage(ingress.channel, actor.id)) return;
      return multiUser ? resolveSlackRequester(client, actor.id) : "local";
    },
    async postDmReply(channel, text, thread) {
      const result = await clientForDm().chat.postMessage({
        channel, text, ...(thread && { thread_ts: thread }), mrkdwn: true, unfurl_links: false, unfurl_media: false,
      });
      return result.ts;
    },
    async uploadDmFile(channel, { data, filename, title }, thread) {
      uploadClient ??= new WebClient(w.token, {
        slackApiUrl: app.client.slackApiUrl,
        timeout: 60_000,
        retryConfig: { retries: 0 },
        rejectRateLimitedCalls: true,
      });
      await uploadClient.files.uploadV2({
        ...(thread ? { channel_id: channel, thread_ts: thread } : { channel_id: channel }),
        file: Buffer.isBuffer(data) ? data : Buffer.from(data), filename, title,
      });
    },
    start: async (signal) => {
      stopped = false;
      try {
        const auth = await client.auth?.test();
        signal?.throwIfAborted();
        botUserId = auth?.user_id;
        botId = auth?.bot_id;
        if (auth?.team_id) {
          cacheSlackWorkspace(client, auth.team_id);
          getSlackPairingService()?.registerClient(auth.team_id, client);
        }
      } catch {
        botUserId = undefined;
        botId = undefined;
      }
      signal?.throwIfAborted();
      await w.initialize?.();
      signal?.throwIfAborted();
      await app.start();
      if (stopped || signal?.aborted) {
        await app.stop();
        return;
      }
      const recoverTimedOutSlackProgress = async () => {
        try {
          await getSlackProgressStore()?.recoverTimedOut(
            w.recoveryPrefixes(),
            PROGRESS_ORPHAN_TIMEOUT_MS,
            async (record) => {
              await client.chat.update({
                channel: record.channel,
                ts: record.ts,
                text: "Interrupted.",
                mrkdwn: true,
              });
            }
          );
        } catch (error) {
          console.error(`${logPrefix} Progress recovery error:`, error);
        }
      };
      await recoverTimedOutSlackProgress();
      if (stopped || signal?.aborted) return;
      progressRecovery = setInterval(() => {
        void recoverTimedOutSlackProgress();
      }, PROGRESS_ORPHAN_TIMEOUT_MS);
      cleanupBroadcasts = setupSlackBroadcasts({
        client,
        textAccumulators,
        acceptsAgent: w.acceptsAgent,
        getBroadcastChannel: w.getBroadcastChannel,
        logPrefix,
      });
      console.log(`${logPrefix} Started Socket Mode bot`);
    },
    stop: async () => {
      stopped = true;
      cleanupBroadcasts?.();
      if (progressRecovery) clearInterval(progressRecovery);
      cleanupBroadcasts = null;
      textAccumulators.clear();
      unlockedThreadKeys.clear();
      durableMentionedThreads.clear();
      stopAllThinkingReactions(client);
      await app.stop();
    },
  };
}

export function createSlackBot(
  agents: AgentConfig[],
  componentConfig: SlackComponentConfig
): SlackBot | null {
  if (!componentConfig.token || !componentConfig.appToken) return null;

  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
  const fallbackAgent = agents[0];
  const groupDmAgentId = componentConfig.groupDm === false ? undefined : componentConfig.groupDm?.agent;
  const groupDmAgent = groupDmAgentId === undefined ? fallbackAgent : agentsById.get(groupDmAgentId);
  const routedAgentIds = new Set<string>();

  for (const route of Object.values(componentConfig.channels ?? {})) {
    routedAgentIds.add(route.agent);
  }
  if (componentConfig.dm?.agent) {
    routedAgentIds.add(componentConfig.dm.agent);
  }
  if (!componentConfig.channels && fallbackAgent) {
    routedAgentIds.add(fallbackAgent.id);
  }
  if (componentConfig.groupDm !== false && groupDmAgent) {
    routedAgentIds.add(groupDmAgent.id);
  }
  if (!agents.some((agent) => routedAgentIds.has(agent.id))) {
    return null;
  }

  const app = createSocketModeApp(
    componentConfig.token,
    componentConfig.appToken
  );

  const resolveMessageTarget = (
    data: MessageData
  ): SlackMessageTarget | null => {
    if (data.channel_type === "im") {
      if (!componentConfig.dm || componentConfig.dm.enabled === false)
        return null;
      if (!componentConfig.dm.agent) return null;
      const dmAgent = agentsById.get(componentConfig.dm.agent);
      if (!dmAgent) return null;
      const target: SlackMessageTarget = {
        agent: dmAgent,
        config: componentConfig,
        dmConfig: componentConfig.dm,
        isMainSession: true,
        logPrefix: `[slack:${dmAgent.id}]`,
      };
      return isDmUserAllowed(componentConfig.dm, data.user)
        ? target
        : (asProactiveReplyTarget(data, target) ?? target);
    }

    if (data.channel_type === "mpim") {
      return groupDmAgent ? resolveGroupDmTarget(data.channel, groupDmAgent, componentConfig) : null;
    }

    const route = componentConfig.channels?.[data.channel];
    if (route) {
      const agent = agentsById.get(route.agent);
      if (!agent) return null;
      return {
        agent,
        config: componentConfig,
        channelConfig: route,
        isMainSession: false,
        logPrefix: `[slack:${agent.id}]`,
      };
    }

    if (!componentConfig.channels && fallbackAgent) {
      return {
        agent: fallbackAgent,
        config: componentConfig,
        isMainSession: false,
        logPrefix: `[slack:${fallbackAgent.id}]`,
      };
    }

    return null;
  };

  const resolveReactionTarget = (
    data: ReactionData
  ): SlackReactionTarget | null => {
    const channel = data.item.channel;
    if (!channel) return null;
    const dmAgent = componentConfig.dm?.agent
      ? agentsById.get(componentConfig.dm.agent)
      : undefined;
    if (channel.startsWith("D")) {
      return dmAgent
        ? dmReactionTarget(
            channel,
            dmAgent,
            componentConfig,
            componentConfig.dm,
            `[slack:${dmAgent.id}]`
          )
        : null;
    }
    const route = componentConfig.channels?.[channel];
    if (!route) return null;
    const agent = agentsById.get(route.agent);
    return agent
      ? { agent, config: componentConfig, logPrefix: `[slack:${agent.id}]` }
      : null;
  };

  return wireSlackBot({
    app,
    agentId: "slack",
    botKey: "component",
    token: componentConfig.token,
    dmFor: (agentId) => componentConfig.dm?.agent === agentId ? componentConfig.dm : undefined,
    logPrefix: "[slack]",
    resolveMessageTarget,
    resolveReactionTarget,
    resolveCommandTarget: (command) =>
      resolveCommandTarget(componentConfig, agentsById, fallbackAgent, command),
    recoveryPrefixes: () =>
      [...routedAgentIds].map((agentId) => `[slack:${agentId}]`),
    acceptsAgent: (agentId) => routedAgentIds.has(agentId),
    getBroadcastChannel: () => componentConfig.broadcastToChannel,
  });
}

export function createSlackAgentBot(agent: AgentConfig): SlackBot | null {
  const agentSlackConfig = readAgentChannelConfig(agent);
  if (!agentSlackConfig) return null;
  const slackConfig = agentSlackConfig as SlackComponentConfig;
  const app = createSocketModeApp(
    agentSlackConfig.token,
    agentSlackConfig.appToken,
    true
  );
  const logPrefix = `[slack:${agent.id}]`;

  const resolveMessageTarget = (
    data: MessageData
  ): SlackMessageTarget | null => {
    if (data.channel_type === "im") {
      if (!agentSlackConfig.dm || agentSlackConfig.dm.enabled === false) {
        return null;
      }
      const target: SlackMessageTarget = {
        agent,
        config: slackConfig,
        dmConfig: agentSlackConfig.dm,
        isMainSession: true,
        logPrefix,
      };
      return isDmUserAllowed(agentSlackConfig.dm, data.user)
        ? target
        : asProactiveReplyTarget(data, target);
    }

    if (data.channel_type === "mpim") {
      return resolveGroupDmTarget(data.channel, agent, slackConfig);
    }

    const channels = agentSlackConfig.channels;
    const channelConfig = channels?.[data.channel];
    if (channels && Object.keys(channels).length > 0 && !channelConfig) {
      return null;
    }

    return {
      agent,
      config: slackConfig,
      channelConfig: channelConfig && { ...channelConfig, agent: agent.id },
      isMainSession: false,
      logPrefix,
    };
  };

  const resolveReactionTarget = (
    data: ReactionData
  ): SlackReactionTarget | null => {
    const channel = data.item.channel;
    if (!channel) return null;
    if (channel.startsWith("D")) {
      return dmReactionTarget(
        channel,
        agent,
        slackConfig,
        agentSlackConfig.dm,
        logPrefix
      );
    }

    const channels = agentSlackConfig.channels;
    if (channels && Object.keys(channels).length > 0 && !channels[channel]) {
      return null;
    }

    const reactionConfig: SlackComponentConfig = channels
      ? slackConfig
      : {
          ...slackConfig,
          channels: {
            [channel]: {
              agent: agent.id,
            },
          },
        };

    return {
      agent,
      config: reactionConfig,
      logPrefix,
    };
  };

  const resolveAgentCommandTarget = (
    command: SlackCommandData
  ): SlackCommandTarget | null => {
    const channelConfig = agentSlackConfig.channels?.[command.channel_id];
    if (channelConfig) {
      if (
        channelConfig.users &&
        channelConfig.users.length > 0 &&
        !matchesUserAllowlist(command.user_id, channelConfig.users)
      ) {
        return null;
      }
      return {
        agent,
        config: slackConfig,
        channelConfig: { ...channelConfig, agent: agent.id },
        isDm: false,
      };
    }

    const isDm = command.channel_id.startsWith("D");
    if (isDm) {
      if (!agentSlackConfig.dm || agentSlackConfig.dm.enabled === false) {
        return null;
      }
      if (
        agentSlackConfig.dm.allowFrom &&
        agentSlackConfig.dm.allowFrom.length > 0 &&
        !matchesUserAllowlist(command.user_id, agentSlackConfig.dm.allowFrom)
      ) {
        return null;
      }
      return {
        agent,
        config: slackConfig,
        isDm: true,
      };
    }

    if (!agentSlackConfig.channels) {
      return {
        agent,
        config: slackConfig,
        isDm: false,
      };
    }

    return null;
  };

  return wireSlackBot({
    app,
    agentId: agent.id,
    botKey: "agent:" + agent.id,
    token: agentSlackConfig.token,
    dmFor: (agentId) => agentId === agent.id ? agentSlackConfig.dm : undefined,
    initialize: () => app.init(),
    logPrefix,
    resolveMessageTarget,
    resolveReactionTarget,
    resolveCommandTarget: resolveAgentCommandTarget,
    recoveryPrefixes: () => [logPrefix],
    acceptsAgent: (agentId) => agentId === agent.id,
    getBroadcastChannel: () => agentSlackConfig.broadcastToChannel,
  });
}
