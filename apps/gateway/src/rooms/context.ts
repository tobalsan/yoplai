import type { TranscriptEntry } from "../history/transcript.js";
import type { RoomMessage } from "./projection.js";

function authorName(row: RoomMessage) {
  return row.authorKind === "digest" ? "Thread digest" : row.authorName;
}

function visibleTo(rows: RoomMessage[], agentId: string) {
  return rows.filter((row) => row.authorKind !== "agent" || row.agentId !== agentId);
}

export function roomInput(rows: RoomMessage[], agentId: string, history?: ReadonlyMap<number, string>) {
  const events = visibleTo(rows, agentId);
  if (!events.length) return;
  const mentionIds = events.filter((row) => row.authorKind !== "agent" && row.authorKind !== "digest" &&
    row.mentions?.includes(agentId) && !row.mentionStates?.some((mention) => mention.agentId === agentId &&
      (mention.state === "ended" || mention.state === "replied")))
    .map(({ id }) => id);
  return {
    eventIds: events.map(({ id }) => id),
    anchor: mentionIds[0],
    mentionIds,
    content: events.map((row) =>
      "[from " + authorName(row).replace(/[\r\n[\]]/g, " ") + " via " + (row.surface ?? "web") + "]\n" + row.text +
      (history?.has(row.seq) ? "\n\n" + history.get(row.seq) : "")).join("\n\n"),
  };
}

/**
 * `keepId` stays even when the receiving agent wrote it: a thread forked from that answer starts without the agent's room conversation.
 * `ownReplies` keeps all of this agent's answers, for a session that renews partway through the room.
 */
export function roomHandoffTranscript(rows: RoomMessage[], agentId: string, keepId?: string, ownReplies = false): TranscriptEntry[] {
  return rows.filter((row) => ownReplies || row.id === keepId || visibleTo([row], agentId).length).map((row) => ({
    id: row.id, role: row.authorKind === "agent" ? "assistant" : "user",
    timestamp: row.timestamp, text: row.text, author: { name: authorName(row) },
  }));
}
