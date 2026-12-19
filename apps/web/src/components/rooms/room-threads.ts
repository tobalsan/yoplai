import { closeRoomThread, fetchRoomThreads, reopenRoomThread, startRoomThread, type RoomRef } from "../../api/rooms";
import type { ThreadApi } from "../chat/thread-scope";

/**
 * Room threads on the shared thread bar: a "Room" first tab, no unread marks, no rename, delete or reorder
 * (the gateway has none of them). The bar's key is ignored because one room view serves one room.
 */
export function roomThreadApi(room: RoomRef, canStart: () => boolean): ThreadApi {
  return {
    rootLabel: "Room",
    tablistLabel: "Room and threads",
    unreadMarks: false,
    workingSource: "room",
    allThreadsInMenu: true,
    canStart,
    list: () => fetchRoomThreads(room),
    start: (_key, messageId) => startRoomThread(room, messageId),
    close: (_key, thread) => closeRoomThread(room, thread),
    reopen: (_key, id) => reopenRoomThread(room, id),
  };
}
