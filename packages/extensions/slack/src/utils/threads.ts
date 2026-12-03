import type { SlackThreadPolicy, SlackWebClient } from "../types.js";

export type ThreadParentInfo = {
  author: string;
  /** Slack user and bot IDs of the post, when Slack returned them. */
  userId?: string;
  botId?: string;
  content: string;
  timestamp: number;
};

const threadParentCache = new Map<string, ThreadParentInfo>();

function cacheKey(channel: string, threadTs: string): string {
  return `${channel}:${threadTs}`;
}

function slackTsToMs(ts: string | undefined): number {
  if (!ts) return Date.now();
  const parsed = Number(ts) * 1000;
  return Number.isFinite(parsed) ? parsed : Date.now();
}

export async function getThreadParent(
  client: SlackWebClient,
  channel: string,
  threadTs: string | undefined,
  messageTs?: string,
  workspace?: string,
): Promise<ThreadParentInfo | null> {
  if (!threadTs || threadTs === messageTs) return null;

  const key = workspace ? JSON.stringify([workspace, channel, threadTs]) : cacheKey(channel, threadTs);
  const cached = threadParentCache.get(key);
  if (cached) return cached;

  try {
    const result = await client.conversations.history({
      channel,
      latest: threadTs,
      inclusive: true,
      limit: 1,
    });
    const parent = result.messages?.[0];
    if (!parent || (workspace && parent.ts !== threadTs)) return null;

    const info: ThreadParentInfo = {
      author: parent.username ?? parent.user ?? "unknown",
      userId: parent.user,
      botId: parent.bot_id,
      content: parent.text ?? "",
      timestamp: slackTsToMs(parent.ts),
    };
    threadParentCache.set(key, info);
    return info;
  } catch {
    return null;
  }
}

export function resolveReplyThreadTs(
  policy: SlackThreadPolicy | undefined,
  messageTs: string,
  threadTs?: string
): string | undefined {
  switch (policy ?? "always") {
    case "always":
      return threadTs ?? messageTs;
    case "never":
      return undefined;
    case "follow":
      return threadTs && threadTs !== messageTs ? threadTs : undefined;
  }
}

const SESSION_PREFIX = "slack";

export function buildSlackSessionKey(
  channel: string,
  threadTs?: string,
  messageTs?: string,
  policy?: SlackThreadPolicy
): string {
  const rootTs = threadTs ?? ((policy ?? "always") === "always" ? messageTs : undefined);
  return rootTs ? `${SESSION_PREFIX}:${channel}:${rootTs}` : `${SESSION_PREFIX}:${channel}`;
}

export function buildSlackHistoryKey(
  channel: string,
  threadTs?: string
): string {
  return threadTs ? `${channel}:${threadTs}` : channel;
}

export type ReactionMessageInfo = {
  threadTs?: string;
  author?: string;
  text?: string;
};

export async function lookupReactionMessage(
  client: SlackWebClient,
  channel: string,
  messageTs: string
): Promise<ReactionMessageInfo | undefined> {
  try {
    const result = await client.conversations.history({
      channel,
      latest: messageTs,
      inclusive: true,
      limit: 1,
    });
    const msg = result.messages?.[0];
    if (!msg) return undefined;
    const author = msg.user ?? msg.bot_id;
    // history can return an earlier message when messageTs is a thread reply.
    const text = msg.ts === messageTs ? msg.text : undefined;
    if (msg.thread_ts && msg.thread_ts !== msg.ts) {
      return { threadTs: msg.thread_ts, author, text };
    }
    if ((msg.reply_count ?? 0) > 0) return { threadTs: msg.ts, author, text };
    return { author, text };
  } catch {
    return undefined;
  }
}
