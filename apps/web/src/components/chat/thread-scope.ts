import type { RoomThread } from "../../api/rooms";
import { closeThread, deleteThread, fetchThreads, renameThread, reopenThread, saveThreadOrder, startThread, type DurableThread } from "../../api/durable";

/** What the thread bar needs from a thread. Agent chat and room threads both fit it. */
export type ThreadRow = Omit<DurableThread, "order"> & {
  order?: number;
  /** Room threads: an agent has a live run in the thread, plus what the room needs to describe it. */
  working?: boolean;
  startedBy?: { id: string; name: string };
} & Partial<Pick<RoomThread, "fork" | "replyCount" | "participants" | "workingAgents" | "lastReplyAt">>;

/**
 * The thread API one bar talks to. The key identifies the conversation (an agent ID, a room key).
 * Without `rename`, `remove` or `reorder` the bar offers neither the action nor its shortcut.
 */
export type ThreadApi = {
  /** Label of the first tab: "Main" for an agent, "Room" for a room. */
  rootLabel: string;
  /** Accessible name of the tab list. */
  tablistLabel: string;
  /** Show agent unread marks. Rooms have none. */
  unreadMarks: boolean;
  /** Agent chats track runs in the activity snapshot. Rooms use their thread rows. */
  workingSource: "agent" | "room";
  /** On a phone the Threads menu lists open threads too, because the tab strip is hidden. */
  allThreadsInMenu: boolean;
  /** The conversation takes no new thread (an archived room). Starting one is refused, existing threads stay readable. */
  canStart?(): boolean;
  list(key: string): Promise<ThreadRow[]>;
  start(key: string, messageId?: string): Promise<ThreadRow>;
  close(key: string, thread: ThreadRow): Promise<ThreadRow>;
  reopen(key: string, id: string): Promise<ThreadRow>;
  rename?(key: string, id: string, title: string): Promise<ThreadRow>;
  remove?(key: string, id: string): Promise<void>;
  reorder?(key: string, ids: string[]): Promise<void>;
};

/** The agent chat's Durable threads. */
export const durableThreadApi: ThreadApi = {
  rootLabel: "Main",
  tablistLabel: "Conversation and threads",
  unreadMarks: true,
  workingSource: "agent",
  allThreadsInMenu: false,
  list: fetchThreads,
  start: startThread,
  close: closeThread,
  reopen: reopenThread,
  rename: renameThread,
  remove: deleteThread,
  reorder: saveThreadOrder,
};
