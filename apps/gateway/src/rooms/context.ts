import type { TranscriptEntry } from "../history/transcript.js";
import type { RoomMessage } from "./projection.js";

function authorName(row: RoomMessage) {
  return row.authorKind === "digest" ? "Thread digest" : row.authorName;
}

function textWithRoomFiles(row: RoomMessage) {
  if (!row.attachments?.length) return row.text;
  const files = row.attachments.map(({ filename, fileId }) => `${filename} [fileId ${fileId}]`).join(", ");
  return `${row.text}\nAttachments (room files): ${files}. Open them with room_file_read.`;
}

function visibleTo(rows: RoomMessage[], agentId: string) {
  return rows.filter((row) => row.agentId !== agentId || (row.authorKind !== "agent" && row.authorKind !== "subagent"));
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
      "[from " + authorName(row).replace(/[\r\n[\]]/g, " ") + " via " + (row.surface ?? "web") + "]\n" + textWithRoomFiles(row) +
      (history?.has(row.seq) ? "\n\n" + history.get(row.seq) : "")).join("\n\n"),
  };
}

/** `keepId` stays even when the receiving agent wrote it: a thread forked from that answer starts without the agent's room conversation. */
export function roomHandoffTranscript(rows: RoomMessage[], agentId: string, keepId?: string): TranscriptEntry[] {
  return toTranscript(rows.filter((row) => row.id === keepId || visibleTo([row], agentId).length));
}

/**
 * What a session renewed partway through the room opens with: rows before `firstSeq` (the first undispatched input
 * arrives in the message itself) and every answer of this agent, whatever its seq, as `roomInput` drops those from the message.
 */
export function roomRenewalTranscript(rows: RoomMessage[], agentId: string, firstSeq: number): TranscriptEntry[] {
  return toTranscript(rows.filter((row) => (row.seq < firstSeq && (row.authorKind !== "subagent" || row.agentId !== agentId)) ||
    (row.authorKind === "agent" && row.agentId === agentId)));
}

function toTranscript(rows: RoomMessage[]): TranscriptEntry[] {
  return rows.map((row) => ({
    id: row.id, role: row.authorKind === "agent" ? "assistant" : "user",
    timestamp: row.timestamp, text: textWithRoomFiles(row), author: { name: authorName(row) },
    ...(row.surface && { surface: row.surface }), ...(row.authorKind === "digest" && { digest: true as const }),
  }));
}
