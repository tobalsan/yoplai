import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, defineEntry, type ConversationId, type EntryId, type SubmissionId, type TaskId } from "@earendil-works/pi-durable";
import type { ChannelActor, ChannelMessage, ChannelPlaceKind, ChannelIngress, ChannelRoute, FileAttachment, McpAppViewReference, RunFailureKind, StoredInTurnMode, SubagentReportInput } from "@mage/shared";
import type { WebSender } from "./contract.js";

export type StoredSubagentReport = Pick<SubagentReportInput, "label" | "runId" | "attempt" | "status" | "error" | "instruction" | "output">;

type WebInput = {
  timestamp: number;
  sender: WebSender;
  surface?: "web";
  route: { surface: "web"; user: string };
  text: string;
  attachments?: { filename: string; mimeType: FileAttachment["mimeType"]; fileId?: string }[];
  inTurn?: StoredInTurnMode;
  subagent?: StoredSubagentReport;
  extension?: true;
};
type ChannelEntry = Pick<WebInput, "timestamp" | "text" | "attachments"> & {
  surface: ChannelActor["surface"];
  actor: ChannelActor;
  owner?: string;
  route: ChannelRoute;
};

export type BackgroundChild = {
  id: ConversationId;
  owner?: string;
  teamParent?: string;
  name: string;
  kind: "job" | "webhook";
  createdAt?: number;
};

export type TeamParent = {
  id: ConversationId;
  name: string;
  kind: BackgroundChild["kind"];
};

export type SharedParent = {
  id: ConversationId;
  kind: ChannelPlaceKind;
  ingress: ChannelIngress;
  firstMessage: ChannelMessage;
  lastThreadDigest?: string;
  archived?: boolean;
};

export type SharedParentRef = { key: string; id: ConversationId };

export type MainIdentityMap = {
  conversations: Record<string, number>;
  children?: Record<string, BackgroundChild>;
  parents?: Record<string, SharedParent>;
  teamParents?: Record<string, TeamParent>;
};

// Durable stores persist these identifiers across upgrades.
export const MainMap = defineDoc<MainIdentityMap>({
  kind: "yoplai.main",
  version: 1,
  scope: "session",
  initial: () => ({ conversations: {} }),
  checkpointWhen: (_state, _ops, { deltasSinceBase }) => deltasSinceBase >= 100,
});

export type StoredInput = WebInput | ChannelEntry;
export const InputEntry = defineEntry<StoredInput>("yoplai.web-input");
export const RoomInput = defineEntry<{ roomId: string; firstSeq: number; lastSeq: number; eventIds: string[]; publicText?: string; mentioned?: boolean; anchor?: string }>("yoplai.room-input");
export const ChildSeedEntry = defineEntry("yoplai.child-seed");
export const ChildInputEntry = defineEntry<{
  timestamp: number;
  text: string;
  surface: BackgroundChild["kind"];
  name: string;
  owner?: string;
  deliveryId?: string;
}>("yoplai.child-input");
export const ChildDigestEntry = defineEntry<{
  timestamp: number;
  text: string;
  excerpt?: string;
  surface: "job" | "webhook";
  name: string;
  key: string;
  status: "done" | "unanswered" | "aborted";
}>("yoplai.child-digest");
export type FailureNoteData = { submissionId: SubmissionId; kind: RunFailureKind; accessError?: string; userMessage?: string };
export const FailureNoteEntry = defineEntry<FailureNoteData>("yoplai.failure-note");

export const RUNTIME_API = "yoplai-runtime";
export type RuntimeToolView = {
  id: string;
  name: string;
  arguments: JsonValue;
  view?: McpAppViewReference;
  timestamp: number;
  endedAt?: number;
  outputPreview?: string;
  /** Set on native calls. A call that got no result is settled, not failed. */
  isError?: boolean;
  interrupted?: true;
  /** Stored for the record; display rows are flat. */
  parentToolCallId?: string;
  /** Thinking blocks before the call. Entries without it (views only) project first. */
  afterThinking?: number;
};
/** Narration that came before the final answer. Placed like a tool row. */
export type RuntimeTextView = { type: "text"; text: string; afterThinking: number };
export type RuntimeRow = RuntimeToolView | RuntimeTextView;
export const isRuntimeText = (row: RuntimeRow): row is RuntimeTextView => "type" in row;
export const RuntimeToolsEntry = defineEntry<RuntimeRow[]>("yoplai.runtime-tools");
export type RuntimeStoppedData = { task: TaskId; timestamp: number; provider: string; model: string; rows: RuntimeRow[] };
export const RuntimeStoppedEntry = defineEntry<RuntimeStoppedData>("yoplai.runtime-stopped");
/** Passive marker: the CLI session was renewed. `firstKept` is the first input the new session received. */
export const SessionRenewedEntry = defineEntry<{ firstKept: EntryId; timestamp: number; indexed?: number }>("yoplai.session-renewed");

export const AbortedRuns = defineDoc<{ byFirst: Record<string, number[]> }>({
  kind: "yoplai.aborted-runs",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ byFirst: {} }),
  checkpointWhen: (_state, _ops, { deltasSinceBase }) => deltasSinceBase >= 100,
});

export type ReviewDecision = { state: "stream" | "held" | "approved" | "rejected"; hint?: string; digest?: string; answeredAt?: number; hiddenTools?: string[]; by?: string; unavailable?: true };

export const ReviewDoc = defineDoc<{
  byTask: Record<string, ReviewDecision>;
  rewriteFor?: number;
}>({
  kind: "yoplai.reply-review",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ byTask: {} }),
  checkpointWhen: (_state, _ops, { deltasSinceBase }) => deltasSinceBase >= 100,
});

export type ThreadRecord = {
  conversationId: ConversationId;
  owner: string;
  createdAt: number;
  tabOrder?: number;
  surfaceKey?: string;
  parent?: SharedParentRef;
  roomId?: string;
  membershipGeneration?: number;
  lastActivityAt?: number;
  title?: string;
  dashboardId?: string;
  forkedAt?: EntryId;
  forkedFrom?: string;
  generation: number;
  closed: boolean;
  deletedAt?: number;
  seeded?: boolean;
  digestedGeneration?: number;
};

export function isPrivateThread(thread: ThreadRecord | undefined, owner: string): thread is ThreadRecord {
  return thread?.owner === owner && !thread.roomId && !thread.parent && thread.deletedAt === undefined;
}

export type GroupDigestLink = {
  ingress: ChannelIngress;
  threadId: string;
  generation: number;
  title: string;
  note: string;
};

export const ThreadMap = defineDoc<{
  threads: Record<string, ThreadRecord>;
  channelCursors?: Record<string, ChannelMessage>;
  groupLinks?: Record<string, GroupDigestLink>;
}>({
  kind: "yoplai.threads",
  version: 1,
  scope: "session",
  initial: () => ({ threads: {} }),
  checkpointWhen: (_state, _ops, { deltasSinceBase }) => deltasSinceBase >= 100,
});

export const ThreadSeedEntry = defineEntry("yoplai.thread-seed");
export type ThreadNoteData = {
  timestamp: number;
  threadKey?: string;
  threadId?: string;
  title: string;
  note: string;
  surface?: ChannelActor["surface"];
  group?: boolean;
};

export const ThreadNoteEntry = defineEntry<ThreadNoteData>("yoplai.thread-note");
