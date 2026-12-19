import type { FeedDetail } from "@mage/shared/types";
import type { ChatProjectFile } from "../../api/chat-projects";
import { formatFileSize } from "../../lib/attachments";
import { Icon } from "../ui/Icon";
import { fileTypeLabel, roomFileIcon } from "./roomFiles";

/** Successful writes in a settled reply, in call order. Each file appears once. */
export function replyRoomFileIds(detail: FeedDetail | undefined): string[] {
  const ids = new Set<string>();
  for (const call of detail?.toolCalls ?? []) {
    if (call.name !== "room_file_create" && call.name !== "room_file_attach" && call.name !== "room_file_update") continue;
    if (call.status !== "done" || call.isError || !call.result?.text) continue;
    try {
      const result: unknown = JSON.parse(call.result.text);
      if (result && typeof result === "object" && "id" in result && typeof result.id === "string") ids.add(result.id);
    } catch { /* A result that does not identify a room file has no card. */ }
  }
  return [...ids];
}

export function RoomFileCard(props: {
  file: Pick<ChatProjectFile, "name" | "mimeType"> & Partial<Pick<ChatProjectFile, "size">>;
  onOpen: () => void;
}) {
  return <button type="button" class="room-file-card" aria-label={props.file.name + ", in room files"} onClick={props.onOpen}>
    <span class="room-file-card-icon"><Icon name={roomFileIcon(props.file)} aria-hidden="true" /></span>
    <span class="room-file-card-details">
      <strong>{props.file.name}</strong>
      <span>{[fileTypeLabel(props.file), formatFileSize(props.file.size ?? 0)].filter(Boolean).join(" · ")}</span>
    </span>
  </button>;
}
