import type { ChannelSurface, FeedItem, RoomMention, SubagentCompletion } from "@mage/shared";

export type RoomMessage = {
  roomId: string;
  seq: number;
  id: string;
  producerId: string;
  authorId: string;
  authorName: string;
  audience: string;
  text: string;
  timestamp: number;
  surface?: ChannelSurface | null;
  authorKind?: "user" | "agent" | "digest" | "subagent";
  completion?: SubagentCompletion;
  agentId?: string | null;
  ref?: { conversationId: number; answerId: number; toolCalls?: number } | null;
  mentions?: string[];
  mentionStates?: RoomMention[];
  replyTo?: string[];
};

export function projectRoomMessage(row: RoomMessage): FeedItem {
  const { id, text, timestamp } = row;
  if (row.authorKind === "subagent" && row.completion) {
    return { id, role: "event", kind: "subagent-completion", text, timestamp, ...row.completion };
  }
  if (row.authorKind === "agent") {
    return { id, role: "assistant", text, timestamp, sender: row.authorName, toolCallCount: row.ref?.toolCalls ?? 0,
      ...(row.replyTo?.length && { replyTo: row.replyTo }) };
  }
  if (row.authorKind === "digest") {
    return { id, role: "user", text, timestamp, sender: row.authorName };
  }
  return { id, role: "user", text, timestamp, sender: row.authorName, senderId: row.authorId, surface: row.surface ?? "web",
    ...(row.mentionStates?.length && { mentions: row.mentionStates }) };
}
