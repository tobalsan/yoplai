import { platformName } from "@mage/shared/branding";
import { assertCliRuntimeRun } from "../agent-management/cli-runtimes.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import {
  AgentDoc, CompactionTask, configure, createRegistry, defineExtension, GenerationTask, Harness, hook, InboxDoc, LiveDoc, ProviderDoc,
  type AgentChange, type Conversation, type ConversationCreateOptions, type ConversationId, type ConversationView, type Cursor, type EntryDraft, type EntryId, type EntryRecord, type Extension, type HookApi, type LiveState, type SettledSubmissionRecord, type Submission, type SubmissionId, type TaskId, type Tx,
} from "@earendil-works/pi-durable";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  DEFAULT_RETRY_BASE_DELAY_SECONDS, DEFAULT_RETRY_MAX_ATTEMPTS, DURABLE_MAIN_SESSION_ID, channelWorkspace, isPiSdk, resolveQueueMode, runFailureMessage, type AgentConfig, type AgentMemory, type FeedItem, type FeedWindow, type FileAttachment, type FullHistoryMessage,
  type ChannelAdmission, type TurnOutcome, type ChannelCommand, type ChannelCommandResult, type ChannelIngress, type DmChannelInput, type ChannelMessageInput, type ChannelMessage, type ChannelHistoryResult, type JobTickInput, type JobTickResult, type WebhookAdmission, type WebhookInput, type DurableStopResult, type HistoryViewMode, type RunAgentResult, type SimpleHistoryMessage, type StreamEvent, type WsActiveTurnSnapshot, type WsServerMessage,
  type InTurnMode, type ExtensionInput, type ExtensionInputResult, type SubagentReportInput, type SubagentReportResult,
} from "@mage/shared";
import { getAgent, loadConfig, resolveWorkspaceDir } from "../config/index.js";
import { durableAgentEligible, durableModeFor } from "../durable-mode/resolve.js";
import { isSafeModelAccessError } from "../desktop/model-auth.js";
import { messageText, oneLine } from "../history/condense.js";
import { buildHandoff } from "../history/handoff.js";
import { legacyTranscript } from "../history/legacy-transcript.js";
import { generateSessionTitle } from "../maintenance/session-auto-title.js";
import { readToolLabels } from "../maintenance/tool-labels.js";
import { historyPage } from "../history/page.js";
import { logError, logWarn } from "../logging.js";
import type { OpsMetrics } from "../server/ops-metrics.js";
import { appendAttachmentContext, buildDocumentAttachmentContext, getAttachmentFilename, isImageAttachment, normalizeInboundAttachment, normalizeInboundAttachments } from "../sdk/attachments.js";
import { createDurableModels, type DurableModelsFactory } from "./models.js";
import { IMAGE_DIMENSIONS_REJECTION } from "../provider-bad-request.js";
import { runtimeFailureMessage } from "./runtime-failure.js";
import { preventRuntimeReplay, type RuntimeLiveTools } from "./runtime.js";
import { COMPACTION_MEMORY_CHARS, compactionInputCeiling, INPUT_CEILING_TOKENS, createMainCompactionSettings, keptLoadedTools, summarizeCompaction } from "./compaction.js";

import { DurableAttachmentError, ThreadError, type DurableWebInput, type WebSender } from "./contract.js";
import type { GatewayExtensionContext } from "../extensions/context.js";
import { isExtensionLoaded } from "../extensions/registry.js";
import { requireActorExecution, userMayReadTeamRuns, type ExtensionRuntime } from "../extensions/runtime.js";
import { closeKey, feedDetail, feedItems, feedSearch, isFeedMessage, settledActivityText, subagentReportAsUser } from "./feed-projection.js";
import { getMcpAppView } from "../mcp-apps/capture.js";
import { continueStoppedRun, DurableFeed, emptyFeedWindow, entryId, observeFeed, runIdFor, type FeedSelector } from "./feed.js";
import { createReplyReview, draftDigest, WITHHELD_REPLY } from "./review.js";
import { abortWithoutFallback, durableFailureKind, fallbackOriginalInputs, getModelPolicy, originalFallbackInput, readFallbackStatus, reserveFallback, setModelPolicy, settleFallback } from "./fallback.js";
import { durableExecutionEnv, durableReportEnv } from "./env.js";
import { DurableSandboxPool } from "./sandbox/pool.js";
import { activityInstructions, durableInstructions, durablePromptContributions } from "./prompt.js";
import { ensureWorkspaceFiles } from "../agents/workspace.js";
import { buildRuntimeSystemPrompt } from "../sdk/system-prompt.js";
import { turnPlanTools } from "./turn-plan.js";
import { MemoryKeeper, type KeeperOptions, type TeamOutcomes } from "./keeper.js";
import { packTeamOutcomes } from "./team-outcomes.js";
import { createMemoryTools } from "./memory-tools.js";
import { editTopic, emptyMemory, MemoryDoc, putThreadDigest, recordMemorySource, renderMemory, threadDigest } from "./memory.js";
import { durableHistoryIds, durableSessionHistory, type ReadableConversation } from "./session-history.js";
import type { ContainerExecutionEnv } from "./sandbox/container-env.js";
import { createDurableTools, DurableAccessDenied } from "./tools.js";
import { inputsFromRequester, isHumanInput, requesterOwner } from "./requester.js";
import { ChildDigestEntry, ChildInputEntry, ChildSeedEntry, type BackgroundChild, type MainIdentityMap, FailureNoteEntry, type FailureNoteData, InputEntry, isPrivateThread, MainMap, ReviewDoc, ThreadMap, ThreadNoteEntry, ThreadSeedEntry, type ThreadRecord, type SharedParent, type SharedParentRef, type GroupDigestLink, type ThreadNoteData, type StoredSubagentReport } from "./state.js";
import { describeThread, firstLine, SURFACE_THREAD_IDLE_MS, threadMessages, threadOrder, threadRef } from "./threads.js";
import { durableStorePath } from "./store-path.js";
import { DeliveryQueue, type DeliveryFixture } from "./outbox.js";
import { RoomConversations, type RoomDelivery } from "./rooms.js";
import type { ReceiptLedger } from "./receipt-ledger.js";
import type { MaintenancePause } from "../durable-mode/maintenance.js";
import { channelHistoryContext } from "./channel-history.js";
import { mayDeliverToRoom, sharedParentKey, sharedPlaceEligible, type RoomDeliveryRoute, type SharedDeliveryRoute } from "./delivery.js";
import type { RoomMembership, RoomStore } from "../rooms/store.js";

import { handoffTranscript } from "./background.js";

const CHILD_DIGEST_CHARS = 500;
const context = BACKGROUND_CONTEXT;
const REVIEW_WINDOW_OPEN = Symbol("review window open");
const toolSearch = createToolSearchExtension();
const routingWarnings = new Set<string>();

function inLane<Key, Result>(lanes: Map<Key, Promise<void>>, key: Key, operation: () => Promise<Result>) {
  const result = (lanes.get(key) ?? Promise.resolve()).then(operation);
  const tail = result.then(() => undefined, () => undefined);
  lanes.set(key, tail);
  void tail.then(() => {
    if (lanes.get(key) === tail) lanes.delete(key);
  });
  return result;
}

function primaryModel(agent: AgentConfig) {
  return { provider: isPiSdk(agent.sdk) ? agent.model.provider : agent.sdk, modelId: agent.model.model };
}

function threadNote(requestId: string, note: Omit<ThreadNoteData, "timestamp">) {
  const timestamp = Date.now();
  const content = `[${note.group ? "group DM thread" : "thread"} ${JSON.stringify(note.title)} closed] ${note.note}`;
  return {
    type: "write" as const, requestId,
    entry: { kind: ThreadNoteEntry.kind, data: { ...note, timestamp }, model: [{ role: "user" as const, content, timestamp }] },
  };
}

async function hasWork(tx: Tx, id: ConversationId) {
  return Boolean((await tx.doc(LiveDoc, id)).run) || (await tx.doc(InboxDoc, id)).items.some(({ mode }) => mode !== "write");
}

function surfaceThreadKey(ingress: ChannelIngress) {
  const workspace = channelWorkspace(ingress);
  return `sthread:${ingress.surface}:${workspace}:${ingress.channel}:${ingress.thread}`;
}

function findSurfaceThread(threads: Record<string, ThreadRecord>, owner: string, key: string, room?: RoomMembership, parent?: SharedParentRef) {
  return Object.entries(threads).find(([, thread]) => thread.deletedAt === undefined && thread.owner === owner && thread.surfaceKey === key &&
    thread.roomId === room?.roomId && thread.membershipGeneration === room?.generation && thread.parent?.id === parent?.id);
}

function surfaceThreadDue(thread: ThreadRecord, now: number) {
  if (!thread.surfaceKey || thread.deletedAt !== undefined) return false;
  return thread.closed
    ? thread.digestedGeneration !== thread.generation
    : thread.lastActivityAt !== undefined && now - thread.lastActivityAt >= SURFACE_THREAD_IDLE_MS;
}

function nextThreadOrder(threads: Record<string, ThreadRecord>, owner: string, now: number) {
  return Object.values(threads).reduce((order, thread) =>
    isPrivateThread(thread, owner) && !thread.closed ? Math.max(order, threadOrder(thread) + 1) : order, now);
}
export type DurableHostOptions = {
  createModels?: DurableModelsFactory;
  afterMainCommit?: () => void | Promise<void>;
  /** Test fixture: runs after an input commit and its producer pin, before the admission returns. */
  afterInputCommit?: () => void | Promise<void>;
  /** Test fixture for classified calls before Durable commits a partial. */
  runtimeTraceFixture?: { partialIntervalMs: number; onClassified(): void };
  beforeRoomCommit?: (delivery: RoomDelivery, signal: AbortSignal) => void | Promise<void>;
  beforeRoomFanout?: (scope: Omit<RoomDelivery, "lastSeq">, signal: AbortSignal) => void | Promise<void>;
  afterBackupAgentSnapshots?: (signal: AbortSignal) => void | Promise<void>;
  backupPauseMs?: number;
  afterRoomCommit?: (delivery: RoomDelivery, signal: AbortSignal) => void | Promise<void>;
  afterChildSettlement?: () => void | Promise<void>;
  afterThreadArchive?: () => void | Promise<void>;
  afterThreadNote?: () => void | Promise<void>;
  now?: () => number;
  threadSweepIntervalMs?: number;
  fixture?: { extension: Extension; invisibleTools?: readonly string[] };
  wakeDelivery?: () => void;
  onActivity?: (owner: string) => void;
  deliveryFixture?: DeliveryFixture;
  receipts?: ReceiptLedger;
  maintenance?: MaintenancePause;
  keeper?: KeeperOptions;
};

/** A Durable chat the old client lists after a rollback. It carries the fields of a legacy session row. */
export type ReadOnlyChat = {
  sessionId: string;
  title: string;
  createdAt: number;
  lastActivity: number;
  messageCount: number;
  firstUserMessage: string;
};
type WebSubmission = DurableWebInput & { threadId?: string; subagent?: StoredSubagentReport; extension?: true };
type Admission = {
  surface: "web";
  sender: WebSender;
  text: string;
  requestId: string;
  attachments?: FileAttachment[];
  deviceTurnToken?: string;
  subagent?: StoredSubagentReport;
  extension?: true;
} | DmChannelInput | RoomThreadAdmission | SharedChannelAdmission;
type ReadSharedHistory = (notBefore: number, after?: ChannelMessage) => Promise<ChannelHistoryResult | undefined>;
type SharedChannelAdmission = ChannelMessageInput & {
  delivery: SharedDeliveryRoute;
  history?: {
    first: ChannelMessage;
    read: ReadSharedHistory;
  };
};
type RoomThreadAdmission = ChannelMessageInput & {
  delivery: RoomDeliveryRoute;
  notBefore: number;
  readHistory(after?: ChannelMessage): Promise<ChannelHistoryResult | undefined>;
  attachments?: never;
  attachmentPreview?: never;
};
const CHANNEL_NO_LONGER_ELIGIBLE = Symbol("channel-no-longer-eligible");
type ChildAdmission = {
  scope: { owner: string; teamParent?: never } | { owner?: never; teamParent: string };
  kind: BackgroundChild["kind"];
  name: string;
  key: string;
  text: string;
  deliveryId?: string;
  signal?: AbortSignal;
  onCommitted?: () => void | Promise<void>;
};

export class DurableHost {
  readonly deliveries: DeliveryQueue;
  private readonly feed: DurableFeed;
  private readonly keeper: MemoryKeeper;
  private readonly rooms?: RoomConversations;
  private readonly settlingChildren = new Map<ConversationId, Promise<RunAgentResult>>();
  private readonly waitingDigests = new Set<string>();
  private readonly childKeys = new Map<ConversationId, string>();
  private readonly teamScopes = new Map<ConversationId, { key: string; parentId: ConversationId }>();
  private readonly titlingThreads = new Set<string>();
  private readonly threadIds = new Map<ConversationId, string>();
  private readonly sharedAdmissions = new Map<string, Promise<void>>();
  private readonly sharedScopes = new Map<ConversationId, { key: string; parent: SharedParent }>();
  private readonly mainIds = new Set<ConversationId>();
  private readonly deviceTurnTokens = new Map<ConversationId, string>();
  private readonly mainWaiters = new Map<string, Set<(id: ConversationId) => void>>();
  private readonly admissions = new Map<ConversationId, Promise<void>>();
  private readonly conversationMutations = new Map<ConversationId, Promise<void>>();
  private readonly roomReportAdmissions = new Map<string, Promise<void>>();
  private readonly listeners = new Map<string, Set<(event: WsServerMessage) => void>>();
  private readonly liveRuntimeTools = new Map<ConversationId, RuntimeLiveTools>();
  private readonly feedListeners = new Map<ConversationId, Set<(revokedCloseKey?: string) => void>>();
  private threadSweepTimer?: ReturnType<typeof setInterval>;
  private threadSweep?: Promise<void>;

  private constructor(
    private readonly harness: Harness,
    storage: Awaited<ReturnType<typeof openNodeSqliteStorage>>,
    private readonly models: Awaited<ReturnType<DurableModelsFactory>>,
    private readonly agent: AgentConfig,
    private readonly runtime: ExtensionRuntime,
    private readonly providerConversations: Map<string, ConversationId>,
    private readonly owners: Map<ConversationId, string>,
    private readonly tools: ReturnType<typeof createDurableTools>,
    private readonly boundary: Extension,
    private readonly codemode: ReturnType<typeof createCodemodeExtension>,
    private readonly sandbox: CodemodeSandbox,
    private readonly containerPool: DurableSandboxPool,
    private readonly review: ReturnType<typeof createReplyReview>,
    private readonly memoryTools: Extension,
    private readonly options: DurableHostOptions,
    private readonly roomStore?: RoomStore,
    private readonly channels?: GatewayExtensionContext,
  ) {
    this.deliveries = new DeliveryQueue(harness, agent.id, async (conversation, submission) => {
      const status = await submission.status(context);
      if (status.status === "queued" || status.status === "placed") return "waiting";
      const result = await this.effectiveSettlement(conversation, status, false);
      if (!result) return "waiting";
      if (result.status === "unanswered") {
        if (result.reason !== "aborted") await this.recordFailure(conversation, submission.id, result);
        return undefined;
      }
      if (result.type === "write") return undefined;
      const answer = await this.publicAnswer(conversation, result.answer);
      if (answer?.text) return result.answer;
    }, async (conversation, id) => {
      const answer = await this.publicAnswer(conversation, id);
      if (answer?.text) return { text: answer.text, plan: await this.feed.answerPlan(conversation, id) };
    }, (conversation, id) => this.feed.answerFiles(conversation, id), (id) => this.refreshFeed(id), options.deliveryFixture, roomStore, options.receipts, options.maintenance);
    this.feed = new DurableFeed(harness, agent, (selected) => {
      const names = tools.invisibleNames(selected);
      for (const name of options.fixture?.invisibleTools ?? []) names.add(name);
      return names;
    }, (conversation, callId) => {
      const owner = this.rooms?.sessionRef(conversation.id) ? undefined : this.owners.get(conversation.id);
      if (owner === undefined) return;
      return getMcpAppView({ agentId: agent.id, sessionId: this.sessionRef(conversation.id), userId: owner === "local" ? undefined : owner }, callId);
    }, this.deliveries, storage, ({ id }) => this.liveRuntimeTools.get(id));
    this.keeper = new MemoryKeeper(harness, this.feed, models, agent.id, options.keeper ?? {}, (key, id) =>
      this.threadIds.has(id) && this.rooms?.sessionRef(id) === key && this.rooms.mayRun(id) === true,
      (owner, since, maxBytes) => this.readTeamOutcomes(owner, since, maxBytes));
    if (roomStore) this.rooms = new RoomConversations(harness, roomStore, agent.id, {
      active: () => durableAgentEligible(getAgent(agent.id)),
      name: () => (getAgent(agent.id) ?? agent).name,
      fallbackReport: (input, reason) => this.fallbackRoomReport(input, reason),
      reviewWindowOpen: review.reviewWindowOpen,
      waitForReviewWindow: review.waitForReviewWindow,
      handoffMaxChars: () => {
        const current = getAgent(agent.id) ?? agent;
        const fallback = isPiSdk(current.sdk) && current.fallback_model;
        return this.handoffMaxChars(primaryModel(current),
          fallback ? { provider: fallback.provider, modelId: fallback.model } : undefined);
      },
      register: async (id, owner) => {
        this.owners.set(id, owner);
        await this.registerProviderSession(id);
      },
      mutate: (id, action) => this.mutateConversation(id, action),
      configure: async ({ id }, useStoredInstructions) => {
        const stored = useStoredInstructions ? (await this.harness.snapshot(AgentDoc, id, context))?.instructions ?? null : undefined;
        const { change, primary, fallback } = await this.configureFor(id, stored);
        return async (tx) => {
          await configure(tx, id, change);
          await setModelPolicy(tx, id, primary, fallback);
        };
      },
      restore: async (conversation, mirror) => {
        const [current, live] = await Promise.all([
          this.harness.snapshot(AgentDoc, conversation.id, context),
          this.harness.snapshot(LiveDoc, conversation.id, context),
        ]);
        // Already-admitted mirror work has a persisted prompt. Startup can recover it while its host is offline.
        const { change } = await this.configureFor(conversation.id, mirror ? current?.instructions ?? null : undefined);
        await conversation.configure({
          ...change, model: current?.model ?? change.model,
          instructions: live?.run ? current?.instructions ?? change.instructions : change.instructions,
        }, context);
      },
      answer: async (conversation, id) => {
        const answer = await this.publicAnswer(conversation, id);
        if (!answer?.text) return answer;
        return { ...answer, toolCalls: (await this.feed.answerDetail(conversation, id))?.toolCalls.length };
      },
      failure: (conversation, id, result) => this.recordFailure(conversation, id, result),
      enqueue: (tx, conversationId, id, routes) => this.deliveries.enqueue(tx, conversationId, id, routes, this.now()),
      beforeFanout: options.beforeRoomFanout,
      beforeCommit: options.beforeRoomCommit,
      afterCommit: options.afterRoomCommit,
    }, options.maintenance);
  }

  async roomWatermarks() {
    return await this.rooms?.watermarks() ?? [];
  }

  static async open(home: string, agent: AgentConfig, runtime: ExtensionRuntime, metrics: OpsMetrics, options: DurableHostOptions, rooms?: RoomStore, channels?: GatewayExtensionContext) {
    if (isPiSdk(agent.sdk) && !agent.model.provider) throw new Error("Durable requires model.provider to be set.");
    let harness: Harness | undefined;
    let host: DurableHost | undefined;
    const providerConversations = new Map<string, ConversationId>();
    const models = await (options.createModels ?? createDurableModels)(agent, async (sessionId) => {
      const id = sessionId && providerConversations.get(sessionId);
      if (harness && id) {
        if ((host?.rooms?.mayRun(id) ?? host?.teamMayRun(id) ?? host?.sharedMayRun(id)) === false) throw new DurableAccessDenied();
        const [policy] = await Promise.all([getModelPolicy(harness, id), preventRuntimeReplay(harness, id)]);
        return policy;
      }
    }, async (sessionId) => {
      const id = sessionId && providerConversations.get(sessionId);
      if (!host || !harness || !id) throw new DurableAccessDenied();
      const { agent, config, principal } = await host.tools.authority(id);
      const conversation = await harness.conversation(id, context);
      const threadId = host.threadIds.get(id);
      const thread = threadId === undefined ? undefined : (await harness.snapshot(ThreadMap, context))?.threads[threadId];
      const forkedAt = thread?.forkedAt;
      if (!conversation) throw new DurableAccessDenied();
      const captureToolViews = host.rooms?.mayRun(id) === undefined && host.owners.has(id);
      const owner = host.owners.get(id);
      const ref = await host.reportConversationRef(id);
      const env = durableReportEnv(agent.id, owner && ref ? { owner, ref } : undefined);
      const opened = host;
      const inRoom = host.rooms?.mayRun(id) !== undefined;
      const renewable = owner !== undefined && !host.sharedScopes.has(id) &&
        (inRoom || host.mainIds.has(id) || isPrivateThread(thread, owner));
      // A room's own conversations share the room feed, which shows no per-agent seam.
      const seam = !host.rooms?.opens(id);
      return {
        agent, config, principal, conversation, harness, forkedAt, renewable, seam, captureToolViews, tools: host.tools, env,
        onTraceClassified: options.runtimeTraceFixture?.onClassified,
        registerLiveTools(state: RuntimeLiveTools) {
          opened.liveRuntimeTools.set(id, state);
          return {
            refresh: () => {
              if (opened.liveRuntimeTools.get(id) === state) opened.refreshFeed(id);
            },
            close: () => {
              if (opened.liveRuntimeTools.get(id) !== state) return;
              opened.liveRuntimeTools.delete(id);
              if (state.progress.size) opened.refreshFeed(id);
            },
          };
        },
        handoff: (before: EntryId) => opened.cliSessionSeed(conversation, id, before),
      };
    });
    const compactionSettings = createMainCompactionSettings(models);
    const store = durableStorePath(home, agent.id);
    await fs.mkdir(path.dirname(store), { recursive: true, mode: 0o700 });
    const storage = await openNodeSqliteStorage(store);
    const registry = createRegistry();
    const owners = new Map<ConversationId, string>();
    const memoryTools = createMemoryTools((id) => host?.memoryKey(id));
    const conversationContainer = (id: ConversationId, { agent, config, principal, roomProject }: Awaited<ReturnType<ReturnType<typeof createDurableTools>["authority"]>>) =>
      containerPool.environment(id, agent, config, {
        conversationFiles: principal.conversationFiles.hostPath,
        userId: principal.userId,
        roomFiles: roomProject?.filesPath,
      });
    const tools = createDurableTools(agent.id, runtime, registry, (id) => owners.get(id),
      (id) => host?.sessionRef(id) ?? DURABLE_MAIN_SESSION_ID,
      (id) => host?.childKeys.has(id) ?? false,
      (id) => host?.mainIds.has(id) === true || (host?.threadIds.has(id) === true && !host.sharedScopes.has(id)),
      (id) => host?.deviceTurnTokens.get(id),
      (id) => host?.rooms?.mayRun(id),
      () => metrics.increment("interrupted_tool_calls", agent.id), async (id, args) => {
        if (!host) throw new Error("Durable host is not open.");
        return host.sessionHistory(id, args);
      }, rooms, (id) => host?.teamMayRun(id) ?? host?.sharedMayRun(id), async (id) => host?.runHasNonHumanInput(id) ?? false,
      async (id) => host?.reportConversationRef(id), async (id): Promise<ContainerExecutionEnv | undefined> => {
        const access = await tools.authority(id);
        if (access.agent.sandbox?.enabled) return conversationContainer(id, access);
      });
    const review = createReplyReview(agent, runtime, tools.authority, tools.invisibleNames, () => {
      if (!harness) throw new Error("Durable host is not open.");
      return harness;
    });
    const sandbox = new CodemodeSandbox({ memoryLimitBytes: 256 * 1024 * 1024 });
    const containerPool = new DurableSandboxPool(home, agent.id);
    const codemode = createCodemodeExtension({ sandbox, models: false });
    registry.install(codemode);
    const boundary = defineExtension({
      name: "mage-run-boundary",
      hooks: [hook(GenerationTask, {
        async afterRun(run, api, context) {
          host?.noteTurn(api.conversationId, run.last);
          await host?.rooms?.finishTurn(api.conversationId);
          const inbox = await api.snapshot(InboxDoc, api.conversationId, context);
          if ((host?.rooms?.mayRun(api.conversationId) ?? host?.sharedMayRun(api.conversationId)) !== false && inbox?.items.some(({ mode }) => mode !== "write")) {
            await host?.configureQueuedRun(api.conversationId);
          }
          return undefined;
        },
      }), hook(CompactionTask, {
        async beforeCompact(compaction, api, context) {
          const summary = await summarizeCompaction(compaction, api, context, async () => {
            const selected = (await api.snapshot(AgentDoc, api.conversationId, context))?.extensions;
            const names = tools.invisibleNames(Array.isArray(selected) ? selected : []);
            for (const name of options.fixture?.invisibleTools ?? []) names.add(name);
            return names;
          }, async () => {
            const key = host?.memoryKey(api.conversationId);
            if (key === undefined) return;
            const memory = await api.snapshot(MemoryDoc, key, context);
            return memory && renderMemory(memory, COMPACTION_MEMORY_CHARS);
          });
          if (compaction.reason === "threshold" || compaction.reason === "overflow") {
            try {
              await host?.pruneLoadedTools(compaction.firstKept, api, context);
            } catch (error) {
              logWarn("Durable compaction tool prune failed", {
                agentId: agent.id, conversationId: api.conversationId, reason: compaction.reason,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
          return summary;
        },
      })],
    });
    registry.install(boundary);
    registry.install(review.extension);
    registry.install(memoryTools);
    registry.install(turnPlanTools);
    registry.install(CodingTools);
    registry.install(toolSearch);
    registry.install(tools.gate);
    if (options.fixture) registry.install(options.fixture.extension);
    try {
      harness = await Harness.open(storage, {
        models,
        registry,
        async env({ conversationId }) {
          const access = await tools.authority(conversationId);
          const { agent, config } = access;
          if (agent.sandbox?.enabled) return conversationContainer(conversationId, access);
          const owner = owners.get(conversationId);
          const ref = await host?.reportConversationRef(conversationId);
          return durableExecutionEnv(agent, config, owner && ref ? { owner, ref } : undefined);
        },
        settings() {
          const current = getAgent(agent.id) ?? agent;
          return {
            compaction: isPiSdk(current.sdk) ? compactionSettings(current) : { enabled: false },
            steeringMode: "all", followUpMode: "all",
            ...(options.runtimeTraceFixture && { progress: { partialIntervalMs: options.runtimeTraceFixture.partialIntervalMs } }),
            ...(current.sandbox?.env?.PI_CACHE_RETENTION === "long" && { stream: { cacheRetention: "long" } }),
            retry: isPiSdk(current.sdk) ? {
              maxRetries: (current.retryMaxAttempts ?? DEFAULT_RETRY_MAX_ATTEMPTS) - 1,
              baseDelayMs: Math.round((current.retryBaseDelay ?? DEFAULT_RETRY_BASE_DELAY_SECONDS) * 1000),
            } : { enabled: false },
          };
        },
      }, context);
      host = new DurableHost(harness, storage, models, agent, runtime, providerConversations, owners, tools, boundary, codemode, sandbox, containerPool, review, memoryTools, options, rooms, channels);
      await host.resume();
      host.threadSweepTimer = setInterval(() => host?.wakeThreadSweep(), options.threadSweepIntervalMs ?? 60_000).unref();
      return host;
    } catch (error) {
      if (host) await host.close();
      else {
        if (harness) await harness.close(context);
        else await storage.close(context);
        await Promise.all([sandbox.close(), containerPool.close()]);
      }
      throw error;
    }
  }

  private noteTurn(id: ConversationId, last: EntryId) {
    // Web room threads do not feed the room's Memory.
    if (this.threadIds.has(id) || this.childKeys.has(id) || this.rooms?.isThread(id)) return;
    const key = this.memoryKey(id);
    if (key !== undefined) this.keeper.noteTurn(key, id, last);
  }

  /** Memory and earlier messages, with ids, to open a new CLI session partway through a conversation. */
  private async cliSessionSeed(conversation: Conversation, id: ConversationId, before: EntryId) {
    const transcript = this.rooms?.opens(id)
      ? await this.rooms.renewalTranscript(conversation, id, before)
      : handoffTranscript((await this.feed.read(conversation)).records).filter((entry) => Number(entry.id.slice(2)) < before);
    if (!transcript) return { text: "", indexed: 0 };
    const key = this.memoryKey(id);
    const memory = key === undefined ? undefined : await this.harness.snapshot(MemoryDoc, key, context);
    const memoryText = memory && renderMemory(memory, COMPACTION_MEMORY_CHARS);
    const { text, indexed } = buildHandoff({
      transcript, memory: memoryText ? { text: memoryText } : undefined, templates: await readToolLabels(),
      maxChars: INPUT_CEILING_TOKENS,
      // Only where session_history can open every indexed id: a room-backed private thread reads the room log, not its own feed.
      olderIndex: this.rooms?.opens(id) || this.rooms?.sessionRef(id) === undefined,
    });
    return { text, indexed };
  }

  private memoryKey(id: ConversationId) {
    const shared = this.sharedScopes.get(id);
    return shared ? sharedMemoryKey(shared.parent.id) : this.rooms?.sessionRef(id) ?? userMemoryKey(this.owners.get(id));
  }

  private teamMayRun(id: ConversationId) {
    if (this.teamScopes.has(id)) return this.childKeys.has(id) && loadConfig().extensions?.multiUser?.enabled === true &&
      durableAgentEligible(getAgent(this.agent.id));
  }

  private sharedMayRun(id: ConversationId) {
    const scope = this.sharedScopes.get(id);
    if (scope) return !scope.parent.archived && sharedPlaceEligible(this.agent.id, scope.parent.kind, scope.parent.ingress, this.roomStore);
  }

  async roomDetail(roomId: string, ref: { conversationId: number; answerId: number }, threadId?: string) {
    const conversation = await this.rooms?.conversationFor(roomId, threadId);
    if (!conversation || conversation.id !== ref.conversationId) return;
    const detail = await this.feed.roomAnswerDetail(conversation, ref.answerId as EntryId);
    // Removal or a config change can occur while the transcript is read.
    if (this.rooms?.mayRun(conversation.id)) return detail;
  }

  async roomRun(roomId: string, threadId?: string) {
    const conversation = await this.rooms?.conversationFor(roomId, threadId);
    if (!conversation) return;
    const run = await this.feed.roomRun(conversation);
    if (this.rooms?.mayRun(conversation.id)) return run;
  }

  wakeRoom(roomId: string, threadId?: string) {
    this.rooms?.wake(roomId, threadId);
  }

  /** Wakes the room and every thread of it where this agent holds a conversation or a pending mention. */
  wakeRoomScopes(roomId: string) {
    this.rooms?.wakeScopes(roomId);
  }

  private async mainId(user: string): Promise<ConversationId | undefined> {
    const map = await this.harness.snapshot(MainMap, context);
    return map?.conversations[`main:${user}`] as ConversationId | undefined;
  }

  /** Test seam for identity recovery. This ID never goes over HTTP or WebSocket. */
  async conversationIdFor(user: string): Promise<string | undefined> {
    const id = await this.mainId(user);
    return id === undefined ? undefined : String(id);
  }

  /** A passive write fixture for entry kinds the HTTP interface cannot create. */
  async writePassiveEntry(owner: string, entry: EntryDraft, requestId?: string) {
    const conversation = await this.mainFor(owner);
    if (!conversation) throw new Error("Seed a Durable Main before writing an entry.");
    await conversation.commit((tx) => conversation.admit(tx, { type: "write", entry, requestId }), context);
  }

  async submitWeb(
    sender: WebSender,
    input: DurableWebInput & { threadId?: string },
    onEvent?: (event: StreamEvent) => void,
    deviceTurnToken?: string,
    onAdmitted?: (inTurn?: InTurnMode) => void,
  ): Promise<RunAgentResult> {
    const { conversation, submission, duplicate, inTurn } = await this.admitWebInput(sender, input, deviceTurnToken);
    onAdmitted?.(inTurn);
    try {
      const wait = await this.attachSubmission(conversation, submission, sender.id, !duplicate, onEvent);
      return await wait();
    } finally {
      this.clearDeviceTurnToken(conversation.id, duplicate, deviceTurnToken);
    }
  }

  async admitWeb(sender: WebSender, input: DurableWebInput & { threadId?: string }, deviceTurnToken?: string) {
    const { submission, inTurn } = await this.acceptWebInput(sender, input, deviceTurnToken);
    return { status: "accepted" as const, submissionId: submission.id, ...(inTurn && { inTurn }) };
  }

  submitSubagentReport(input: SubagentReportInput): Promise<SubagentReportResult> {
    if (input.target !== "main" && "roomId" in input.target) {
      const { rooms } = this;
      if (!rooms) return Promise.resolve({ status: "not_durable" });
      const report = { ...input, target: input.target };
      return inLane(this.roomReportAdmissions, input.requestId, async () => {
        const main = await this.mainFor(input.owner);
        if (main && await main.commit((tx) => tx.submissionByRequest(main.id, "web:" + input.requestId + ":main"), context)) {
          return { status: "admitted", duplicate: true };
        }
        return rooms.submitReport(report);
      });
    }
    const { label, runId, attempt, status, error, instruction, output } = input;
    return this.submitTargetedWebInput({ ...input, label: "Subagent " + label }, { label, runId, attempt, status, error, instruction, output });
  }

  private async fallbackRoomReport(input: SubagentReportInput & { target: import("@mage/shared").RoomReportTarget }, reason: string): Promise<SubagentReportResult> {
    if (!await this.mayReadFeed(input.owner, input.owner)) {
      this.channels?.logger.warn(`[subagents] no Durable destination for report ${input.requestId}`);
      return { status: "not_durable" };
    }
    const { roomId, threadId } = input.target;
    return this.submitSubagentReport({ ...input, target: "main", requestId: input.requestId + ":main",
      text: `Room ${roomId}${threadId === undefined ? "" : " thread " + threadId} (${reason}):\n${input.text}` });
  }

  submitExtensionInput(input: ExtensionInput): Promise<ExtensionInputResult> {
    return this.submitTargetedWebInput(input);
  }

  private async submitTargetedWebInput(
    { owner, label, target, text, requestId }: ExtensionInput,
    subagent?: StoredSubagentReport,
  ): Promise<ExtensionInputResult> {
    const sender = { id: owner, name: label };
    let message = text;
    let clientSendId = requestId;
    if (target !== "main") {
      if ("roomId" in target) return { status: "not_durable" };
      const { threadId } = target;
      try {
        const { duplicate } = await this.acceptWebInput(sender, { message, clientSendId, threadId, subagent, extension: true });
        return { status: "admitted", duplicate };
      } catch (error) {
        if (!(error instanceof ThreadError) || (error.status !== 404 && error.status !== 409)) throw error;
      }
      message = `Thread ${threadId}:\n${text}`;
      clientSendId += ":main";
    }
    const { duplicate } = await this.acceptWebInput(sender, { message, clientSendId, subagent, extension: true });
    return { status: "admitted", duplicate };
  }

  private async acceptWebInput(sender: WebSender, input: WebSubmission, deviceTurnToken?: string) {
    const { conversation, submission, duplicate, inTurn } = await this.admitWebInput(sender, input, deviceTurnToken);
    void this.attachSubmission(conversation, submission, sender.id, !duplicate)
      .then((wait) => wait())
      .finally(() => this.clearDeviceTurnToken(conversation.id, duplicate, deviceTurnToken))
      .catch((error: unknown) => {
        logError("Could not complete Durable web submission", error, { agentId: this.agent.id, submissionId: submission.id });
      });
    return { submission, duplicate, inTurn };
  }

  private clearDeviceTurnToken(id: ConversationId, duplicate: boolean, token?: string) {
    if (!duplicate && token && this.deviceTurnTokens.get(id) === token) this.deviceTurnTokens.delete(id);
  }

  private async admitWebInput(
    sender: WebSender,
    { message, clientSendId, attachments, threadId, subagent, extension }: WebSubmission,
    deviceTurnToken?: string,
  ) {
    // New personal input is refused before it is queued, joined or steered into a live run.
    if (!subagent) await assertCliRuntimeRun(getAgent(this.agent.id) ?? this.agent, { actorKind: "user", actorUserId: sender.id });
    const thread = threadId === undefined ? undefined : await this.requireThread(sender.id, threadId);
    if (thread?.closed) throw new ThreadError(409, "Thread is closed");
    const conversation = thread ? await this.threadConversation(thread) : await this.openMain(sender.id);
    if (thread) await this.registerProviderSession(conversation.id);
    const checkThread = threadId === undefined ? undefined : () => {
      if (this.threadIds.get(conversation.id) !== threadId) throw new ThreadError(404, "Thread not found");
      return true;
    };
    const admitted = await this.admit(conversation, {
      surface: "web", sender, text: message, requestId: "web:" + clientSendId, attachments, deviceTurnToken, subagent, extension,
    }, checkThread).catch((error: unknown) => {
      // Thread deletion can also revoke access while idle model configuration is in flight.
      checkThread?.();
      throw error;
    });
    return { conversation, ...admitted };
  }

  submitChannel(input: DmChannelInput, eligible: () => Promise<boolean>, onCommitted?: () => void | Promise<void>): Promise<ChannelAdmission> {
    const key = sharedParentKey("dm", input.actor, input.route.ingress);
    return inLane(this.sharedAdmissions, key, async () => {
      if (!await eligible()) return { status: "not_durable" };
      await this.digestPairedDm(key, input.owner, eligible);
      return this.submitPairedChannel(input, eligible, onCommitted);
    });
  }

  private async submitPairedChannel(input: DmChannelInput, eligible: () => Promise<boolean>, onCommitted?: () => void | Promise<void>): Promise<ChannelAdmission> {
    // A steer into a busy conversation needs no dispatch, so the gate sits here too.
    await assertCliRuntimeRun(getAgent(this.agent.id) ?? this.agent, { actorKind: "user", actorUserId: input.owner });
    const { ingress } = input.route;
    const conversation = ingress.thread
      ? await this.openSurfaceThread(input.owner, ingress)
      : await this.openMain(input.owner);
    const admitted = await this.admit(conversation, input, eligible, onCommitted).catch((error: unknown) => {
      if (error !== CHANNEL_NO_LONGER_ELIGIBLE && !(error instanceof DurableAccessDenied)) throw error;
    });
    if (!admitted) return { status: "not_durable" };
    const { submission, duplicate } = admitted;
    if (duplicate) return { status: "admitted", duplicate };
    return { status: "admitted", duplicate, settled: this.observeTurn(this.attachSubmission(conversation, submission, input.owner, true)) };
  }

  submitSharedChannel(
    input: ChannelMessageInput & { kind: SharedParent["kind"] }, eligible: () => Promise<boolean>, readHistory: ReadSharedHistory,
  ): Promise<ChannelAdmission> {
    const key = sharedParentKey(input.kind, input.actor, input.route.ingress);
    return inLane(this.sharedAdmissions, key, () => this.admitSharedPlace(key, input, eligible, readHistory));
  }

  private async admitSharedPlace(
    key: string, input: ChannelMessageInput & { kind: SharedParent["kind"] }, eligible: () => Promise<boolean>, readHistory: ReadSharedHistory,
  ): Promise<ChannelAdmission> {
    if (!await eligible()) return { status: "not_durable" };
    const { kind, actor, message, route } = input;
    const { ingress } = route;
    const parent = await this.harness.commit(async (tx) => {
      const map = await tx.doc(MainMap);
      map.parents ??= {};
      const existing = map.parents[key];
      if (existing && !existing.archived) return { ...existing, ingress: { ...existing.ingress }, firstMessage: { ...existing.firstMessage } };
      const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
      const parentIngress = { ...ingress };
      delete parentIngress.thread;
      delete parentIngress.replyUnder;
      const stored: SharedParent = { id, kind, ingress: parentIngress, firstMessage: message };
      map.parents[key] = stored;
      return stored;
    }, context);
    if (kind !== "dm" && message.timestamp < parent.firstMessage.timestamp) return { status: "ignored" };
    if (!this.sharedScopes.has(parent.id)) this.sharedScopes.set(parent.id, { key, parent });
    await this.registerProviderSession(parent.id);
    const conversation = ingress.thread
      ? await this.openSurfaceThread("", ingress, undefined, { key, id: parent.id })
      : await this.threadConversation({ conversationId: parent.id });
    const admitted = await this.admit(conversation, {
      ...input,
      delivery: { actor, route, shared: { key, parentId: parent.id, kind } },
      ...(kind !== "dm" && { history: { first: parent.firstMessage, read: readHistory } }),
    }, eligible).catch((error: unknown) => {
      if (error !== CHANNEL_NO_LONGER_ELIGIBLE && !(error instanceof DurableAccessDenied)) throw error;
    });
    if (!admitted) return { status: "ignored" };
    if (admitted.duplicate) return { status: "admitted", duplicate: true };
    return { status: "admitted", duplicate: false, settled: this.observeTurn(this.attachSubmission(conversation, admitted.submission, "", false)) };
  }

  /** Never rejects: failures are recorded in the feed, the caller only learns the outcome. */
  private observeTurn(attached: Promise<() => Promise<RunAgentResult>>): Promise<TurnOutcome> {
    return attached.then((wait) => wait()).then(
      (result): TurnOutcome => result.meta.aborted ? "stopped" : "done",
      (): TurnOutcome => "failed",
    );
  }

  private async digestPairedDm(key: string, owner: string, eligible: () => Promise<boolean>) {
    const parent = (await this.harness.snapshot(MainMap, context))?.parents?.[key];
    if (!parent || parent.archived) return;
    const threads = (await this.harness.snapshot(ThreadMap, context))?.threads ?? {};
    const open = Object.entries(threads).filter(([, thread]) =>
      thread.parent?.id === parent.id && thread.digestedGeneration !== thread.generation,
    ).sort(([, a], [, b]) => (a.lastActivityAt ?? a.createdAt) - (b.lastActivityAt ?? b.createdAt));
    const busy = await this.harness.commit(async (tx) => {
      for (const id of [parent.id, ...open.map(([, thread]) => thread.conversationId)]) {
        if (await hasWork(tx, id)) return true;
      }
      return false;
    }, context);
    if (busy) return;

    for (const [id, child] of open) {
      const digested = await this.mutateConversation(child.conversationId, async () => {
        const thread = (await this.harness.snapshot(ThreadMap, context))?.threads[id];
        if (!thread || thread.digestedGeneration === thread.generation) return true;
        const conversation = await this.threadConversation(thread);
        if (!thread.closed && !await this.archiveThread(conversation, id, true)) return false;
        await this.finishThreadClose(id, { ...thread, closed: true }, conversation);
        return true;
      });
      if (!digested) return;
    }
    if (!await eligible()) return;
    const current = (await this.harness.snapshot(MainMap, context))?.parents?.[key];
    const conversation = await this.threadConversation({ conversationId: parent.id });
    const items = feedItems((await this.feed.read(conversation)).records);
    const title = firstLine(items.find(({ role }) => role === "user")?.text ?? "", 80) || "Direct message";
    const lastAnswer = items.filter(({ role }) => role === "assistant").at(-1)?.text ?? "";
    const id = `dm:${parent.id}:1`;
    const digest = threadDigest(id, title, firstLine(lastAnswer) || current?.lastThreadDigest || "no conclusion");
    const main = await this.openMain(owner);
    if (!await eligible()) return;
    // The note and archive commit together, even if the sender later links a different Main.
    const archived = await main.commit(async (tx) => {
      const stored = (await tx.doc(MainMap)).parents?.[key];
      if (stored?.id !== parent.id || stored.archived || await hasWork(tx, parent.id)) return false;
      const { threads } = await tx.doc(ThreadMap);
      if (Object.values(threads).some((child) => child.parent?.id === parent.id && child.digestedGeneration !== child.generation)) return false;
      await main.admit(tx, threadNote(`thread-note:${id}`, { threadKey: id, title: digest.title, note: digest.note, surface: parent.ingress.surface }));
      const memory = await tx.doc(MemoryDoc, "user:" + owner, null);
      memory.topics = putThreadDigest(memory.topics, digest);
      stored.archived = true;
      return true;
    }, context);
    if (archived) {
      const scope = this.sharedScopes.get(parent.id);
      if (scope) scope.parent = { ...scope.parent, archived: true };
      await this.options.afterThreadNote?.();
    }
  }

  async submitRoomThread(input: RoomThreadAdmission, room: RoomMembership, eligible: () => boolean): Promise<ChannelAdmission> {
    const key = surfaceThreadKey(input.route.ingress);
    const { threads } = await this.harness.snapshot(ThreadMap, context) ?? { threads: {} };
    const earlier = Object.values(threads).filter((thread) =>
      thread.roomId === room.roomId && thread.surfaceKey === key && thread.membershipGeneration !== room.generation);
    if (earlier.length && await this.harness.commit(async (tx) => {
      for (const thread of earlier) {
        if (await tx.submissionByRequest(thread.conversationId, input.requestId)) return true;
      }
      return false;
    }, context)) {
      return eligible() ? { status: "admitted", duplicate: true } : { status: "ignored" };
    }
    if (!eligible()) return { status: "ignored" };
    const conversation = await this.openSurfaceThread(room.ownerUserId, input.route.ingress, room);
    const admitted = await this.admit(conversation, input, eligible).catch((error: unknown) => {
      if (error !== CHANNEL_NO_LONGER_ELIGIBLE && !(error instanceof DurableAccessDenied)) throw error;
    });
    if (!admitted) return { status: "ignored" };
    if (admitted.duplicate) return { status: "admitted", duplicate: true };
    return { status: "admitted", duplicate: false, settled: this.observeTurn(this.attachSubmission(conversation, admitted.submission, room.ownerUserId, false)) };
  }

  async submitWebhook(input: WebhookInput, onCommitted?: () => void | Promise<void>): Promise<WebhookAdmission> {
    const key = `webhook:${encodeURIComponent(input.name)}:${encodeURIComponent(input.deliveryId ?? input.requestId)}`;
    const child = await this.admitChild({
      key, scope: input.team ? { teamParent: "hook:" + input.name } : { owner: input.owner },
      kind: "webhook", name: input.name, text: input.text, deliveryId: input.deliveryId, onCommitted,
    });
    if (!child) return { status: "admitted", duplicate: true };
    const settled = this.waitForChild(child.conversation, child.submission, input.owner ?? "").then(
      (result): TurnOutcome => result.meta.aborted ? "stopped" : "done",
      (): TurnOutcome => "failed",
    );
    return { status: "admitted", duplicate: child.duplicate, settled };
  }

  async runJobTick(input: JobTickInput, afterAdmission?: () => void): Promise<JobTickResult> {
    const key = `job:${input.jobId}:${input.tickTime}`;
    input.signal.throwIfAborted();
    input.onAdmitted?.(key);
    const admitted = await this.admitChild({
      key, scope: input.team ? { teamParent: "teamjob:" + input.jobId } : { owner: input.owner },
      kind: "job", name: input.jobName, text: input.prompt, signal: input.signal,
    });
    afterAdmission?.();
    if (!admitted) throw new Error("Durable tick belongs to another owner.");
    const { conversation, submission } = admitted;
    let aborting: Promise<void> | undefined;
    const abort = () => {
      aborting ??= abortWithoutFallback(conversation);
      void aborting.catch(() => { /* Settlement or shutdown owns the caller's result. */ });
    };
    input.signal.addEventListener("abort", abort, { once: true });
    if (input.signal.aborted) abort();
    try {
      const result = await this.waitForChild(conversation, submission, input.owner ?? "");
      input.signal.throwIfAborted();
      if (result.meta.aborted) throw new Error("Durable tick was stopped.");
      return { status: "done", result };
    } finally {
      input.signal.removeEventListener("abort", abort);
      await aborting?.catch(() => { /* The tick already reported its settlement. */ });
    }
  }

  private async admitChild({ key, scope, kind, name, text, deliveryId, signal, onCommitted }: ChildAdmission) {
    const { owner, teamParent } = scope;
    signal?.throwIfAborted();
    const identity = await this.harness.commit(async (tx) => {
      const map = await tx.doc(MainMap);
      map.children ??= {};
      const existing = map.children[key];
      if (existing && (existing.owner !== owner || existing.teamParent !== teamParent)) return;
      let parentId: ConversationId | undefined;
      if (teamParent !== undefined) {
        map.teamParents ??= {};
        const parent = map.teamParents[teamParent];
        parentId = parent?.id ?? (await tx.createConversation({ ownership: { kind: "ownerless" } })).id;
        map.teamParents[teamParent] = { id: parentId, kind, name };
      }
      const child = existing ?? (map.children[key] = {
        id: (await tx.createConversation({ ownership: { kind: "ownerless" } })).id, ...scope, kind, name,
        ...(teamParent !== undefined && { createdAt: Date.now() }),
      });
      return { id: child.id, parentId };
    }, context);
    if (!identity) return;
    const { id, parentId } = identity;
    this.registerChild(id, key, owner, teamParent, parentId);
    await this.registerProviderSession(id);
    const conversation = await this.harness.conversation(id, context);
    if (!conversation) throw new Error("Could not open Durable background conversation.");

    const { submissionId, duplicate } = await this.mutateConversation(id, async () => {
      const existing = await conversation.commit((tx) => tx.submissionByRequest(id, key), context);
      if (existing) return { submissionId: existing.id, duplicate: true };
      const { change, primary, fallback } = await this.configureFor(id);
      signal?.throwIfAborted();
      const seedKey = key + ":seed";
      if (!await conversation.commit((tx) => tx.submissionByRequest(id, seedKey), context)) {
        const parent = parentId === undefined ? await this.mainFor(owner!)
          : await this.harness.conversation(parentId, context);
        const transcript = parent ? handoffTranscript((await this.feed.read(parent)).records) : [];
        const memoryKey = parentId === undefined ? "user:" + owner : sharedMemoryKey(parentId);
        const memory = await this.harness.snapshot(MemoryDoc, memoryKey, context);
        const memoryText = memory && renderMemory(memory, COMPACTION_MEMORY_CHARS);
        const maxChars = this.handoffMaxChars(primary, fallback);
        const seed = buildHandoff({ transcript, memory: memoryText ? { text: memoryText } : undefined, maxChars }).text;
        // Durable accepts one submit per transaction. Persist the seed first and reuse it after a crash.
        await conversation.submit({
          type: "write", requestId: seedKey,
          entry: { kind: ChildSeedEntry.kind, model: [{ role: "user", timestamp: Date.now(), content: seed }] },
        }, context);
      }
      const timestamp = Date.now();
      const submissionId = await conversation.commit(async (tx) => {
        await configure(tx, id, change);
        await setModelPolicy(tx, id, primary, fallback);
        signal?.throwIfAborted();
        return conversation.admit(tx, {
          type: "input", requestId: key,
          content: kind === "webhook" ? `[from ${name.replace(/[\r\n[\]]/g, " ")} via webhook]\n${text}` : text,
          entry: { kind: ChildInputEntry.kind, data: { timestamp, surface: kind, name, ...(owner !== undefined && { owner }), text, ...(deliveryId !== undefined && { deliveryId }) } },
        });
      }, context);
      return { submissionId, duplicate: false };
    });
    await onCommitted?.();
    await this.options.afterInputCommit?.();
    const submission = await this.harness.submission(submissionId, context);
    if (!submission) throw new Error("Could not find the admitted Durable background input.");
    return { conversation, submission, duplicate };
  }

  private registerChild(id: ConversationId, key: string, owner?: string, teamParent?: string, parentId?: ConversationId) {
    this.childKeys.set(id, key);
    if (teamParent !== undefined && parentId !== undefined) {
      const scope = { key: teamParent, parentId };
      this.teamScopes.set(parentId, scope);
      this.teamScopes.set(id, scope);
    } else if (owner !== undefined) {
      this.owners.set(id, owner);
    }
  }

  private waitForChild(conversation: Conversation, submission: Submission, owner: string) {
    let result = this.settlingChildren.get(conversation.id);
    if (!result) {
      result = this.attachSubmission(conversation, submission, owner, false).then((wait) => wait())
        .finally(() => this.settlingChildren.delete(conversation.id));
      this.settlingChildren.set(conversation.id, result);
    }
    return result;
  }

  private async writeChildDigest(id: ConversationId, status: "done" | "unanswered" | "aborted", answer?: string) {
    const key = this.childKeys.get(id);
    if (!key || this.waitingDigests.has(key)) return;
    const child = (await this.harness.snapshot(MainMap, context))?.children?.[key];
    if (!child) return;
    const scope = this.teamScopes.get(id);
    const memoryKey = scope ? sharedMemoryKey(scope.parentId) : "user:" + child.owner;
    const registered = await this.harness.commit(async (tx) => {
      const memory = await tx.doc(MemoryDoc, memoryKey, null);
      // Recovery can see a later failure note, but the original range is final.
      if (memory.sources?.[id]) return;
      const last = await tx.latestEntryId(id);
      if (last !== undefined && recordMemorySource(memory, id, last, child.name)) return last;
    }, context);
    if (registered !== undefined) this.keeper.noteSource(memoryKey, id, registered);
    await this.options.afterChildSettlement?.();
    const parent = scope ? await this.harness.conversation(scope.parentId, context) : await this.openMain(child.owner!);
    if (!parent) throw new Error("Could not open Durable background parent.");
    const label = status === "done" ? "completed" : status === "aborted" ? "stopped" : "failed";
    const excerpt = answer ? oneLine(answer).slice(0, CHILD_DIGEST_CHARS) : "";
    const text = oneLine(child.name) + " " + label + (excerpt ? ": " + excerpt : ".");
    const writeIfIdle = () => parent.commit(async (tx) => {
      if (await tx.submissionByRequest(parent.id, key)) return true;
      // A Main write queued mid-run can enter the very next tool round.
      if (!scope && (await tx.doc(LiveDoc, parent.id)).run) return false;
      const timestamp = Date.now();
      await parent.admit(tx, {
        type: "write", requestId: key,
        entry: {
          kind: ChildDigestEntry.kind,
          data: { timestamp, text, excerpt, surface: child.kind, name: child.name, key, status },
          model: [{ role: "user", timestamp, content: text }],
        },
      });
      return true;
    }, context);
    if (await writeIfIdle() || this.waitingDigests.has(key)) return;
    // The scheduler can deliver the tick even while a Main turn is still running.
    // The persisted child settlement can reconstruct this pending digest after a restart.
    this.waitingDigests.add(key);
    void (async () => {
      do { await parent.waitForIdle(context); } while (!await writeIfIdle());
    })().catch((error: unknown) => {
      logError("Could not write Durable background digest", error, { agentId: this.agent.id });
    }).finally(() => this.waitingDigests.delete(key));
  }

  async createThread(owner: string, options: { messageId?: string; title?: string; dashboardId?: string }) {
    return this.createOwnedThread(owner, options);
  }

  async continueLegacySession(owner: string, legacy: { sessionId: string; title: string; archived: boolean; messages: FullHistoryMessage[] }) {
    const agent = getAgent(this.agent.id);
    if (!agent || !await this.mayReadFeed(owner, owner)) throw new ThreadError(404, "Agent not found");
    const memory = await this.harness.snapshot(MemoryDoc, "user:" + owner, context);
    const memoryText = memory && renderMemory(memory, COMPACTION_MEMORY_CHARS);
    const fallback = isPiSdk(agent.sdk) ? agent.fallback_model : undefined;
    const hint = isPiSdk(agent.sdk)
      ? "\n\nRead ids starting with legacy: using the legacy_history tool" + (legacy.archived ? " with includeArchived: true." : ".")
      : "";
    const maxChars = this.handoffMaxChars(
      primaryModel(agent),
      fallback && { provider: fallback.provider, modelId: fallback.model },
    ) - hint.length;
    const seed = buildHandoff({
      transcript: legacyTranscript(legacy.messages, { agentId: agent.id, sessionId: legacy.sessionId }),
      memory: memoryText ? { text: memoryText } : undefined,
      templates: await readToolLabels(),
      maxChars,
    }).text + hint;
    const first = legacy.messages.find(({ role }) => role === "user");
    const title = firstLine(legacy.title, 80) || (first && firstLine(messageText(first), 80)) || undefined;
    return this.createOwnedThread(owner, { title }, seed);
  }

  private handoffMaxChars(...refs: ({ provider?: string; modelId: string } | undefined)[]) {
    // At four characters per token, reserve at most a quarter of the smaller model ceiling for the handoff.
    return Math.min(...refs.flatMap((ref) => {
      const model = ref?.provider && this.models.getModel(ref.provider, ref.modelId);
      return model ? [compactionInputCeiling(model.contextWindow, model.maxTokens)] : [];
    }));
  }

  private async createOwnedThread(
    owner: string, options: { messageId?: string; title?: string; dashboardId?: string }, seed?: string,
  ) {
    if (!await this.mayReadFeed(owner, owner)) throw new ThreadError(404, "Agent not found");
    const id = randomUUID();
    const { title, dashboardId, messageId } = options;
    const main = messageId === undefined ? undefined : await this.mainFor(owner);
    const forkedAt = main && messageId !== undefined ? await this.feed.forkPoint(main, messageId) : undefined;
    if (messageId !== undefined && forkedAt === undefined) throw new ThreadError(404, "Message not found");
    const metadata = {
      owner, createdAt: Date.now(), generation: 1, closed: false,
      ...(title !== undefined && { title }),
      ...(dashboardId !== undefined && { dashboardId }),
      ...(forkedAt !== undefined && { forkedAt, forkedFrom: messageId! }),
    };
    let tabOrder = metadata.createdAt;
    const create: ConversationCreateOptions = {
      ownership: { kind: "ownerless" },
      init: async (tx, conversationId) => {
        if (seed === undefined) {
          const map = await tx.doc(ThreadMap);
          tabOrder = nextThreadOrder(map.threads, owner, metadata.createdAt);
          map.threads[id] = { ...metadata, conversationId, tabOrder };
        }
        if (main) {
          const parent = await tx.doc(ReviewDoc, main.id);
          const child = await tx.doc(ReviewDoc, conversationId);
          child.byTask = { ...parent.byTask };
        }
      },
    };
    const conversation = main && forkedAt !== undefined
      ? await main.fork(forkedAt, create, context)
      : await this.harness.createConversation(create, context);
    this.threadIds.set(conversation.id, id);
    this.owners.set(conversation.id, owner);
    await this.registerProviderSession(conversation.id);
    const thread = { ...metadata, conversationId: conversation.id };
    if (seed !== undefined) {
      // Publish the owner record only once the seed is committed, so first sends always see it.
      await conversation.commit(async (tx) => {
        await conversation.admit(tx, {
          type: "write", requestId: "thread-seed:" + id,
          entry: { kind: ThreadSeedEntry.kind, model: [{ role: "user", content: seed, timestamp: Date.now() }] },
        });
        const { threads } = await tx.doc(ThreadMap);
        tabOrder = nextThreadOrder(threads, owner, metadata.createdAt);
        threads[id] = { ...thread, tabOrder, seeded: true };
      }, context);
    }
    return this.describeThread(id, { ...thread, tabOrder });
  }

  private async requireThread(owner: string, id: string) {
    const map = await this.harness.snapshot(ThreadMap, context);
    const thread = map?.threads[id];
    if (!isPrivateThread(thread, owner) || !await this.mayReadFeed(owner, owner)) {
      throw new ThreadError(404, "Thread not found");
    }
    return thread;
  }

  private async reportConversationRef(conversationId: ConversationId) {
    if (this.mainIds.has(conversationId)) return "main";
    const room = this.rooms?.reportRef(conversationId);
    if (room) return room;
    const threadId = this.threadIds.get(conversationId);
    if (threadId === undefined) return;
    const thread = (await this.harness.snapshot(ThreadMap, context))?.threads[threadId];
    if (thread && !thread.roomId && !thread.parent) return threadRef(threadId);
  }

  private async openSurfaceThread(owner: string, ingress: ChannelIngress, room?: RoomMembership, parent?: SharedParentRef) {
    const key = surfaceThreadKey(ingress);
    const [id, conversationId] = await this.harness.commit(async (tx) => {
      const { threads } = await tx.doc(ThreadMap);
      const existing = findSurfaceThread(threads, owner, key, room, parent);
      if (existing) return [existing[0], existing[1].conversationId] as const;
      const id = randomUUID();
      const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
      const thread: ThreadRecord = {
        owner, conversationId: conversation.id, surfaceKey: key, createdAt: this.now(), generation: 1, closed: false,
        ...(room && { roomId: room.roomId, membershipGeneration: room.generation }),
        ...(parent && { parent }),
      };
      threads[id] = thread;
      return [id, conversation.id] as const;
    }, context);
    const conversation = await this.threadConversation({ conversationId });
    this.threadIds.set(conversation.id, id);
    if (room) await this.rooms?.registerThread(room.roomId, conversation.id, owner, room.generation);
    else {
      if (parent) this.sharedScopes.set(conversation.id, this.sharedScopes.get(parent.id)!);
      else this.owners.set(conversation.id, owner);
      await this.registerProviderSession(conversation.id);
    }
    return conversation;
  }

  private async threadConversation(thread: Pick<ThreadRecord, "conversationId">) {
    const conversation = await this.harness.conversation(thread.conversationId, context);
    if (!conversation) throw new ThreadError(404, "Thread not found");
    return conversation;
  }

  private async seedThread(conversation: Conversation, id: string, allowClosed: boolean) {
    await conversation.commit(async (tx) => {
      const thread = (await tx.doc(ThreadMap)).threads[id]!;
      if (thread.closed && !allowClosed) throw new ThreadError(409, "Thread is closed");
      if (thread.seeded) return;
      const seed = thread.roomId
        ? this.rooms?.handoff(thread.roomId)
        : renderMemory(await tx.doc(MemoryDoc, this.memoryKey(conversation.id)!, null), COMPACTION_MEMORY_CHARS);
      if (seed) await conversation.admit(tx, {
        type: "write",
        requestId: "thread-seed:" + id,
        entry: { kind: ThreadSeedEntry.kind, model: [{ role: "user", content: thread.roomId ? seed : "Agent memory\n" + seed, timestamp: Date.now() }] },
      });
      thread.seeded = true;
    }, context);
  }

  private sessionRef(id: ConversationId) {
    const room = this.rooms?.sessionRef(id);
    if (room !== undefined) return room;
    const shared = this.sharedScopes.get(id);
    if (shared) return shared.key;
    const childKey = this.childKeys.get(id);
    if (childKey !== undefined) return childKey;
    const team = this.teamScopes.get(id);
    if (team) return team.key;
    const threadId = this.threadIds.get(id);
    return threadId === undefined ? DURABLE_MAIN_SESSION_ID : threadRef(threadId);
  }

  private async threadsFor(owner: string) {
    const map = await this.harness.snapshot(ThreadMap, context);
    return Object.fromEntries(Object.entries(map?.threads ?? {}).filter(([, thread]) => isPrivateThread(thread, owner)));
  }

  private async describeThread(id: string, thread: ThreadRecord) {
    const conversation = await this.harness.conversation(thread.conversationId, context);
    const items = conversation ? feedItems((await this.feed.read(conversation)).records) : [];
    return describeThread(id, thread, items);
  }

  async threadTitles(owner: string): Promise<ReadonlyMap<string, string>> {
    const threads = await this.threadsFor(owner);
    return new Map(Object.entries(threads).flatMap(([id, thread]) =>
      thread.title ? [[threadRef(id), thread.title]] : []));
  }

  async listThreads(owner: string) {
    if (!await this.mayReadFeed(owner, owner)) throw new ThreadError(404, "Agent not found");
    const threads = await this.threadsFor(owner);
    const descriptions = await Promise.all(Object.entries(threads).map(([id, thread]) => this.describeThread(id, thread)));
    return descriptions.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  async reorderThreads(owner: string, ids: string[]) {
    if (!await this.mayReadFeed(owner, owner)) throw new ThreadError(404, "Agent not found");
    await this.harness.commit(async (tx) => {
      const { threads } = await tx.doc(ThreadMap);
      const ordered = [...new Set(ids)].flatMap((id) => {
        const thread = threads[id];
        return thread && isPrivateThread(thread, owner) && !thread.closed
          ? [thread] : [];
      });
      const slots = ordered.map(threadOrder).sort((a, b) => a - b);
      let previous = -Infinity;
      for (const [index, thread] of ordered.entries()) {
        previous = Math.max(slots[index]!, previous + 1);
        thread.tabOrder = previous;
      }
    }, context);
  }

  async closeThread(owner: string, id: string, generation: number) {
    if (id === DURABLE_MAIN_SESSION_ID || id === "main") throw new ThreadError(400, "Main cannot be closed");
    const record = await this.requireThread(owner, id);
    const conversation = await this.threadConversation(record);
    return this.mutateConversation(conversation.id, async () => {
      const thread = await this.requireThread(owner, id);
      if (thread.generation !== generation) throw new ThreadError(409, "Stale generation");
      if (!thread.closed) await this.archiveThread(conversation, id, false);
      return this.finishThreadClose(id, { ...thread, closed: true }, conversation, true);
    });
  }

  async renameThread(owner: string, id: string, title: string) {
    if (id === DURABLE_MAIN_SESSION_ID || id === "main") throw new ThreadError(400, "Main cannot be renamed");
    const clean = firstLine(title, 80);
    if (!clean) throw new ThreadError(400, "Thread title is required");
    const record = await this.requireThread(owner, id);
    const conversation = await this.threadConversation(record);
    return this.mutateConversation(conversation.id, async () => {
      await this.requireThread(owner, id);
      const stored = await conversation.commit(async (tx) => {
        const thread = (await tx.doc(ThreadMap)).threads[id];
        if (!thread || thread.deletedAt !== undefined) throw new ThreadError(404, "Thread not found");
        thread.title = clean;
        return { ...thread };
      }, context);
      if (this.listeners.has(owner) && await this.mayReadFeed(owner, owner)) {
        this.publish(owner, { type: "history_updated", agentId: this.agent.id, sessionId: threadRef(id) });
      }
      return this.describeThread(id, stored);
    });
  }

  async reopenThread(owner: string, id: string) {
    const record = await this.requireThread(owner, id);
    const conversation = await this.threadConversation(record);
    return this.mutateConversation(conversation.id, async () => {
      const thread = await this.requireThread(owner, id);
      if (!thread.closed) return this.describeThread(id, thread);
      const closed = await this.finishThreadClose(id, thread, conversation);
      const generation = thread.generation + 1;
      const lastActivityAt = thread.surfaceKey ? this.now() : closed.lastActivityAt;
      const order = await conversation.commit(async (tx) => {
        const { threads } = await tx.doc(ThreadMap);
        const stored = threads[id]!;
        stored.tabOrder = nextThreadOrder(threads, owner, this.now());
        stored.closed = false;
        stored.generation = generation;
        if (stored.surfaceKey) stored.lastActivityAt = lastActivityAt;
        return stored.tabOrder;
      }, context);
      this.nudgeActivity(conversation.id, owner);
      return { ...closed, closed: false, generation, lastActivityAt, order };
    });
  }

  async deleteThread(owner: string, id: string) {
    if (id === DURABLE_MAIN_SESSION_ID || id === "main") throw new ThreadError(400, "Main cannot be deleted");
    const conversation = await this.threadConversation(await this.requireThread(owner, id));
    await this.mutateConversation(conversation.id, async () => {
      const thread = await this.requireThread(owner, id);
      if (!thread.closed) throw new ThreadError(409, "Close the thread before deleting it");
      await this.deleteClosedThread(owner, id, conversation);
    });
  }

  private async deleteClosedThread(owner: string, id: string, conversation: Conversation) {
    const provider = await this.harness.snapshot(ProviderDoc, conversation.id, context);
    await conversation.commit(async (tx) => {
      (await tx.doc(ThreadMap)).threads[id]!.deletedAt = this.now();
    }, context);
    this.threadIds.delete(conversation.id);
    this.owners.delete(conversation.id);
    if (provider) this.providerConversations.delete(provider.sessionId);
    const main = await this.mainFor(owner);
    const listeners = main && this.feedListeners.get(main.id);
    if (main && listeners?.size) {
      const key = closeKey(id);
      for (const refresh of listeners) refresh(key);
    }
  }

  private async archiveThread(conversation: Conversation, id: string, onlyIfIdle: boolean) {
    const archived = await conversation.commit(async (tx) => {
      if ((await tx.doc(LiveDoc, conversation.id)).run) {
        if (onlyIfIdle) return false;
        throw new ThreadError(409, "Stop the thread before closing it");
      }
      if (onlyIfIdle && (await tx.doc(InboxDoc, conversation.id)).items.some(({ mode }) => mode !== "write")) return false;
      (await tx.doc(ThreadMap)).threads[id]!.closed = true;
      return true;
    }, context);
    if (archived) {
      const owner = this.owners.get(conversation.id);
      if (owner !== undefined) this.nudgeActivity(conversation.id, owner, true);
      await this.options.afterThreadArchive?.();
    }
    return archived;
  }

  private now() {
    return this.options.now?.() ?? Date.now();
  }

  private wakeThreadSweep() {
    this.threadSweep ??= this.sweepThreads().catch((error: unknown) => {
      logError("Could not scan Durable channel threads", error, { agentId: this.agent.id });
    }).finally(() => { this.threadSweep = undefined; });
  }

  private async sweepThreads() {
    const map = await this.harness.snapshot(ThreadMap, context);
    const now = this.now();
    for (const [id, candidate] of Object.entries(map?.threads ?? {})) {
      if (!surfaceThreadDue(candidate, now) || this.conversationMutations.has(candidate.conversationId)) continue;
      // A room thread close updates both stores. Channel input holds the ingress
      // fence while recovering a close, but the idle sweep enters on its own.
      const maintenance = candidate.roomId ? this.options.maintenance : undefined;
      const release = maintenance?.tryEnter();
      if (maintenance && !release) continue;
      try {
        await this.mutateConversation(candidate.conversationId, async () => {
          const thread = (await this.harness.snapshot(ThreadMap, context))?.threads[id];
          if (!thread || !surfaceThreadDue(thread, this.now())) return;
          const conversation = await this.threadConversation(thread);
          if (thread.closed || await this.archiveThread(conversation, id, true)) {
            await this.finishThreadClose(id, { ...thread, closed: true }, conversation);
          }
        });
      } catch (error) {
        logError("Could not close Durable channel thread", error, { agentId: this.agent.id, threadId: id });
      } finally {
        release?.();
      }
    }
    const links = (await this.harness.snapshot(ThreadMap, context))?.groupLinks ?? {};
    for (const [key, link] of Object.entries(links)) {
      try {
        await this.linkGroupDigest(link);
        await this.harness.commit(async (tx) => { delete (await tx.doc(ThreadMap)).groupLinks?.[key]; }, context);
      } catch (error) {
        logError("Could not link Durable group thread digest", error, { agentId: this.agent.id, threadId: link.threadId });
      }
    }
  }

  private async finishThreadClose(id: string, thread: ThreadRecord, conversation: Conversation, deleteIfUnused = false) {
    const { records } = await this.feed.read(conversation);
    const description = describeThread(id, thread, feedItems(records));
    const ownMessages = threadMessages(thread, feedItems(records.map(subagentReportAsUser)));
    // A thread closed before its first user turn leaves nothing behind: no close note, no Memory digest.
    if (!ownMessages.some(({ role }) => role === "user")) {
      if (deleteIfUnused) {
        await this.deleteClosedThread(thread.owner, id, conversation);
        return description;
      }
      await this.harness.commit(async (tx) => {
        const stored = (await tx.doc(ThreadMap)).threads[id];
        if (stored) stored.digestedGeneration = thread.generation;
      }, context);
      return description;
    }
    const answer = ownMessages.filter(({ role }) => role === "assistant").at(-1);
    const digest = threadDigest(id, description.title, firstLine(answer?.text ?? "") || "no conclusion");
    const key = thread.parent ? sharedMemoryKey(thread.parent.id) : thread.roomId ? "room:" + thread.roomId : "user:" + thread.owner;
    const commitDigest = async () => {
      const registered = await this.harness.commit(async (tx) => {
        const threads = await tx.doc(ThreadMap);
        const stored = threads.threads[id]!;
        if (stored.digestedGeneration === thread.generation) return;
        stored.digestedGeneration = thread.generation;
        const memory = await tx.doc(MemoryDoc, key, null);
        if (!thread.roomId) memory.topics = putThreadDigest(memory.topics, digest);
        if (thread.parent) {
          const parent = (await tx.doc(MainMap)).parents?.[thread.parent.key];
          if (parent?.id !== thread.parent.id) return;
          if (parent.kind === "dm") parent.lastThreadDigest = digest.note;
          if (parent.kind === "group") {
            threads.groupLinks ??= {};
            // A failed lookup may delay Main links without blocking the next thread turn.
            threads.groupLinks[`${id}:${thread.generation}`] = {
              ingress: { ...parent.ingress }, threadId: id, generation: thread.generation, title: digest.title, note: digest.note,
            };
          }
          return;
        }
        const last = await tx.latestEntryId(conversation.id);
        if (last !== undefined && recordMemorySource(memory, conversation.id, last, description.title, thread.forkedAt)) return last;
      }, context);
      if (registered !== undefined) this.keeper.noteSource(key, conversation.id, registered);
    };
    if (thread.roomId) {
      if (this.roomStore?.room(thread.roomId)) {
        await this.roomStore.appendFromAgent(thread.roomId, this.agent.id, `thread-note:${id}:${thread.generation}`,
          { id, name: "Thread digest" }, `[thread ${JSON.stringify(digest.title)} closed] ${digest.note}`, { kind: "digest" });
        await this.options.afterThreadNote?.();
      }
      await commitDigest();
      return description;
    }
    const target = thread.parent
      ? await this.threadConversation({ conversationId: thread.parent.id })
      : await this.openMain(thread.owner);
    const surface = thread.surfaceKey?.split(":")[1];
    await this.writeThreadNote(target, `thread-note:${id}:${thread.generation}`, {
      threadKey: id, title: digest.title, note: digest.note,
      ...(surface === "slack" || surface === "mattermost" ? { surface } : {}),
    });
    if (thread.digestedGeneration !== thread.generation) {
      await this.options.afterThreadNote?.();
      await commitDigest();
    }
    return description;
  }

  private async linkGroupDigest({ ingress, threadId, generation, title, note }: GroupDigestLink) {
    const participants = await this.channels?.listChannelParticipants({ agentId: this.agent.id, ingress });
    if (!participants) throw new Error("Group DM membership is unavailable");
    for (const owner of new Set(participants.map(({ owner }) => owner))) {
      if (!owner || !await this.mayReadFeed(owner, owner)) continue;
      const main = await this.openMain(owner);
      await this.writeThreadNote(main, `group-link:${threadId}:${generation}:${owner}`, { threadKey: threadId, title, note, surface: ingress.surface, group: true });
    }
  }

  private async writeThreadNote(target: Conversation, requestId: string, note: Omit<ThreadNoteData, "timestamp">) {
    await target.commit((tx) => target.admit(tx, threadNote(requestId, note)), context);
  }

  private async openMain(owner: string) {
    // Durable serializes commits on the Session line. The map and its ownerless
    // conversation are committed together before a separate admission.
    const id = await this.harness.commit(async (tx) => {
      const map = await tx.doc(MainMap);
      const key = `main:${owner}`;
      const existing = map.conversations[key] as ConversationId | undefined;
      if (existing !== undefined) return existing;
      const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
      map.conversations[key] = created.id;
      return created.id;
    }, context);
    this.owners.set(id, owner);
    this.mainIds.add(id);
    for (const opened of this.mainWaiters.get(owner) ?? []) opened(id);
    await this.registerProviderSession(id);
    await this.options.afterMainCommit?.();
    const conversation = await this.harness.conversation(id, context);
    if (!conversation) throw new Error("Could not open Durable Main.");
    return conversation;
  }

  private async admit(
    conversation: Conversation, source: Admission, eligible?: () => boolean | Promise<boolean>,
    onCommitted?: () => void | Promise<void>,
  ) {
    const admitted = await this.admitInput(conversation, source, eligible);
    // Right after the input is committed, so a failure later still leaves the producer pin.
    await onCommitted?.();
    await this.options.afterInputCommit?.();
    if (admitted.interruptRunId !== undefined) {
      const owner = requesterOwner(source) ?? "";
      await this.stopConversation(conversation, owner, eligible ?? (() => this.mayReadFeed(owner, owner)), {
        runId: admitted.interruptRunId, pendingInput: admitted.submission.id,
      });
    }
    return admitted;
  }

  private async admitInput(conversation: Conversation, source: Admission, eligible?: () => boolean | Promise<boolean>) {
    const { requestId, surface, text } = source;
    const name = source.surface === "web" ? source.sender.name : source.actor.name;
    const id = conversation.id;
    const findDuplicate = async () => {
      const existing = await conversation.commit((tx) => tx.submissionByRequest(id, requestId), context);
      if (!existing) return;
      if (eligible && !await eligible()) throw CHANNEL_NO_LONGER_ELIGIBLE;
      const submission = await this.harness.submission(existing.id, context);
      if (!submission) throw new Error("Could not find the admitted Durable input.");
      return { submission, duplicate: true, interruptRunId: undefined, inTurn: undefined };
    };
    const existing = await findDuplicate();
    if (existing) return existing;

    // An inbox item supersedes an onYield continuation in Durable, so a distinct
    // input waits out the review window (see waitForReviewWindow).
    const previous = this.admissions.get(id) ?? Promise.resolve();
    const admission = previous.then(async () => {
      const roomInput = "notBefore" in source ? source : undefined;
      const sharedInput = "delivery" in source && !("notBefore" in source) ? source : undefined;
      const sharedHistory = sharedInput?.history;
      const historyInput = roomInput ?? (sharedHistory && sharedInput);
      const cursorKey = roomInput
        ? JSON.stringify([roomInput.delivery.room.bindingId, roomInput.route.ingress.thread])
        : sharedHistory && JSON.stringify(["shared", id]);
      let missed: string | undefined;
      if (historyInput && cursorKey) {
        const existing = await findDuplicate();
        if (existing) return existing;
        const before = historyInput.message;
        const thread = historyInput.route.ingress.thread;
        const cursors = (await this.harness.snapshot(ThreadMap, context))?.channelCursors;
        const after = cursors?.[cursorKey] ?? (!thread ? sharedHistory?.first : undefined);
        const notBefore = roomInput?.notBefore ?? sharedHistory!.first.timestamp;
        if (!sharedHistory || before.timestamp > notBefore) {
          const result = roomInput ? await roomInput.readHistory(after) : await sharedHistory!.read(notBefore, after);
          const history = result && thread
            ? { ...result, messages: result.messages.filter(({ id }) => id !== thread) }
            : result;
          missed = channelHistoryContext(history, { notBefore, before, after });
        }
      }
      let attachments = source.attachments;
      if (source.surface === "web" && attachments?.length) {
        // A concurrent admission may already have saved this send while this one was waiting.
        const existing = await findDuplicate();
        if (existing) return existing;
        attachments = await normalizeInboundAttachments(attachments).catch(() => { throw new DurableAttachmentError(); });
      }
      const sandboxFiles = attachments?.length && getAgent(this.agent.id)?.sandbox?.enabled
        ? (await this.tools.authority(id)).principal.conversationFiles
        : undefined;
      const pathFor = sandboxFiles && (async (source: string) => {
        const filename = randomUUID() + path.extname(source).slice(0, 16);
        await fs.copyFile(source, path.join(sandboxFiles.hostPath, filename), fsConstants.COPYFILE_EXCL);
        return path.posix.join(sandboxFiles.runtimePath, filename);
      });
      const files = attachments?.map((file) => {
        const fileId = source.surface === "web" ? uploadFileId(file.path) : undefined;
        return { filename: getAttachmentFilename(file), mimeType: file.mimeType, ...(fileId && { fileId }) };
      });
      const images = await Promise.all((attachments ?? []).filter(isImageAttachment).map(async (file) => {
        const { path, mimeType } = source.surface === "web" ? file : await normalizeInboundAttachment(file);
        return { filename: getAttachmentFilename(file), path: pathFor ? await pathFor(path) : path, block: {
          type: "image" as const, mimeType, data: (await fs.readFile(path)).toString("base64"),
        } };
      }));
      const modelText = appendAttachmentContext(
        `[from ${name.replace(/[\r\n[\]]/g, " ")} via ${surface}]\n${text}`,
        [
          await buildDocumentAttachmentContext(attachments, { includeUnextractedPath: true, pathFor }),
          ...images.map((image) => `Image: ${image.filename}\nPath: ${image.path}`),
          source.surface === "web" ? "" : source.attachmentPreview,
        ].filter(Boolean).join("\n\n"),
      );
      const admit = (seenFailure: LiveState["runFailure"], configuration?: Awaited<ReturnType<DurableHost["configureFor"]>>) => this.mutateConversation(id, async () => {
        if (roomInput && eligible && !await eligible()) throw CHANNEL_NO_LONGER_ELIGIBLE;
        const threadId = this.threadIds.get(id);
        if (threadId !== undefined) {
          if (source.surface !== "web") {
            const thread = (await this.harness.snapshot(ThreadMap, context))?.threads[threadId];
            if (thread?.closed && thread.digestedGeneration !== thread.generation) {
              await this.finishThreadClose(threadId, thread, conversation);
            }
          }
          await this.seedThread(conversation, threadId, source.surface !== "web");
        }
        // Reviewed replies, fallback and close recovery can delay admission while the actor unlinks.
        if (eligible && !await eligible()) throw CHANNEL_NO_LONGER_ELIGIBLE;
        let releaseCommit: (() => void) | undefined;
        return conversation.commit(async (tx) => {
          const existing = await tx.submissionByRequest(conversation.id, requestId);
          if (existing) return { submissionId: existing.id, duplicate: true, interruptRunId: undefined, inTurn: undefined };
          // Checked inside the commit: a window can open after the wait in the loop below.
          if (this.review.reviewWindowOpen(id)) return REVIEW_WINDOW_OPEN;
          const live = await tx.doc(LiveDoc, id);
          if (live.run?.afterRun) return undefined;
          if (!live.run) {
            if (!configuration || live.runFailure?.taskId !== seenFailure?.taskId) return undefined;
            await configure(tx, id, configuration.change);
            await setModelPolicy(tx, id, configuration.primary, configuration.fallback);
          }
          const timestamp = Date.now();
          const threadMap = threadId === undefined && !historyInput ? undefined : await tx.doc(ThreadMap);
          const thread = threadId === undefined ? undefined : threadMap?.threads[threadId];
          if (thread?.closed) {
            if (source.surface === "web") throw new ThreadError(409, "Thread is closed");
            thread.closed = false;
            thread.generation++;
          }
          if (historyInput && cursorKey && threadMap) {
            if (roomInput && (this.rooms?.mayRun(id) !== true || (eligible && !await eligible()))) throw CHANNEL_NO_LONGER_ELIGIBLE;
            threadMap.channelCursors ??= {};
            const cursors = threadMap.channelCursors;
            if (!cursors[cursorKey] || cursors[cursorKey].timestamp < historyInput.message.timestamp) {
              cursors[cursorKey] = historyInput.message;
            }
          }
          const root = source.surface !== "web" && thread?.surfaceKey && thread.lastActivityAt === undefined
            ? oneLine(source.threadRoot ?? "").slice(0, 500)
            : "";
          if (thread?.surfaceKey) thread.lastActivityAt = this.now();
          const withRoot = root ? `Thread started from: ${root}\n\n${modelText}` : modelText;
          const inputText = missed ? `${withRoot}\n\n${missed}` : withRoot;
          const content = images.length ? [{ type: "text" as const, text: inputText }, ...images.map(({ block }) => block)] : inputText;
          const agent = getAgent(this.agent.id) ?? this.agent;
          const mode = resolveQueueMode(agent, { durable: true });
          const background = !isHumanInput(source);
          const interruptRunId = mode === "interrupt" && !background && live.run &&
            await inputsFromRequester(tx, id, live.run.inputs, source)
            ? await runIdFor(this.harness, conversation, live.run, tx)
            : undefined;
          let inTurn: InTurnMode | undefined;
          if (source.surface === "web" && !background && live.run) {
            inTurn = interruptRunId !== undefined ? "interrupt" : "queue";
            if (mode === "steer") {
              const runtime = agent.sdk && this.runtime.getAgentRuntimes().get(agent.sdk)?.runtime;
              if (isPiSdk(agent.sdk) || (runtime && runtime.capabilities.steering === true && runtime.steer &&
                (await tx.doc(InboxDoc, id)).items.length === 0 &&
                await inputsFromRequester(tx, id, live.run.inputs, source))) {
                inTurn = "steer";
              }
            }
          }
          const submissionId = await conversation.admit(tx, {
            type: "input",
            requestId,
            content,
            whenBusy: background || mode === "steer" ? "steer" : "followUp",
            onAbort: "keep",
            entry: {
              kind: InputEntry.kind,
              data: source.surface === "web"
                ? { timestamp, text, surface, sender: source.sender, route: { surface: "web", user: source.sender.id },
                  ...(files?.length && { attachments: files }), ...(source.subagent && { subagent: source.subagent }),
                  ...(source.extension && { extension: true }),
                  ...((inTurn === "steer" || inTurn === "interrupt") && { inTurn }) }
                : { timestamp, text, surface, ...(source.owner !== undefined && { owner: source.owner }), actor: source.actor, route: source.route, ...(files?.length && { attachments: files }) },
            },
          });
          if (roomInput) {
            await this.deliveries.enqueue(tx, id, submissionId, roomInput.delivery, timestamp);
            const { room, route: { ingress } } = roomInput.delivery;
            if ((eligible && !await eligible()) || !mayDeliverToRoom(this.agent.id, room, ingress, this.roomStore)) {
              throw CHANNEL_NO_LONGER_ELIGIBLE;
            }
            releaseCommit = this.roomStore?.holdChannelCommit(room.id);
          } else if (sharedInput) {
            const { delivery } = sharedInput;
            await this.deliveries.enqueue(tx, id, submissionId, {
              ...delivery,
              shared: { ...delivery.shared, ...(thread && threadId && { thread: { id: threadId, generation: thread.generation } }) },
            }, timestamp);
          } else if (source.surface !== "web" && source.owner !== undefined) {
            await this.deliveries.enqueue(tx, id, submissionId, source, timestamp);
          }
          return { submissionId, duplicate: false, interruptRunId, inTurn };
        }, context).finally(() => releaseCommit?.());
      });
      let admission;
      while (!admission) {
        if (this.review.reviewWindowOpen(id)) {
          await this.review.waitForReviewWindow(conversation, context);
          continue;
        }
        const live = await this.harness.snapshot(LiveDoc, id, context);
        if (live?.run?.afterRun) {
          await conversation.waitForIdle(context);
          continue;
        }
        const failedInput = live?.runFailure?.inputs[0];
        // Give settlement a chance to reserve fallback before replacing the failed turn with a new one.
        if (!live?.run && failedInput !== undefined) {
          const fallback = await reserveFallback(conversation, failedInput, this.threadIds.get(id));
          if (fallback !== undefined) {
            const submission = await this.harness.submission(fallback, context);
            await submission?.wait(context);
            continue;
          }
        }
        const configuration = live?.run ? undefined : await this.configureFor(id);
        const admitted = await admit(live?.runFailure, configuration);
        if (admitted === REVIEW_WINDOW_OPEN) await this.review.waitForReviewWindow(conversation, context);
        else admission = admitted;
      }
      const { submissionId, duplicate, interruptRunId, inTurn } = admission;
      const submission = await this.harness.submission(submissionId, context);
      if (!submission) throw new Error("Could not find the admitted Durable input.");
      if (!duplicate && source.surface === "web" && source.deviceTurnToken && (this.mainIds.has(id) || this.threadIds.has(id))) {
        this.deviceTurnTokens.set(id, source.deviceTurnToken);
      }
      return { submission, duplicate, interruptRunId, inTurn };
    });
    const tail = admission.then(() => undefined, () => { /* The sender receives the admission error. */ });
    this.admissions.set(id, tail);
    void tail.then(() => {
      if (this.admissions.get(id) === tail) this.admissions.delete(id);
    });
    return admission;
  }

  private mutateConversation<T>(id: ConversationId, operation: () => Promise<T>): Promise<T> {
    return inLane(this.conversationMutations, id, operation);
  }

  private async configureFor(id: ConversationId, storedRoomInstructions?: string | null) {
    const { agent, config, principal, roomProject, shared } = await this.tools.authority(id);
    if (agent.modelRouting?.enabled && !routingWarnings.has(agent.id)) {
      routingWarnings.add(agent.id);
      logWarn("modelRouting is ignored for Durable agents", { agentId: agent.id });
    }
    if (!isPiSdk(agent.sdk)) {
      const workspaceDir = resolveWorkspaceDir(agent.workspaceDir ?? agent.workspace);
      const firstRun = await ensureWorkspaceFiles(workspaceDir);
      const displayName = this.runtime.getAgentRuntimes().get(agent.sdk)?.runtime.displayName ?? agent.sdk;
      const contributions = await durablePromptContributions(agent, config, principal, this.runtime, shared);
      const prompt = await buildRuntimeSystemPrompt(agent, workspaceDir, displayName, undefined, firstRun, platformName(config.branding), {
        contributions, runtimePath: principal.conversationFiles.runtimePath,
      });
      const primary = { provider: agent.sdk, modelId: agent.model.model };
      const change: AgentChange = {
        model: primary,
        thinkingLevel: agent.reasoning ?? agent.thinkLevel ?? null,
        extensions: [this.review.extension, this.tools.gate, this.boundary],
        instructions: prompt.text + "\n\nUser messages carry a [from <name> via web] header.\n\n" + activityInstructions,
      };
      return { change, primary, fallback: undefined };
    }
    const { installed, summary } = await this.tools.extensions(id);
    const provider = agent.model.provider;
    if (!provider) throw new Error("Durable requires model.provider to be set.");
    const room = storedRoomInstructions === undefined ? await roomProject?.prompt() : undefined;
    const change: AgentChange = {
      model: { provider, modelId: agent.model.model },
      thinkingLevel: agent.reasoning ?? agent.thinkLevel ?? null,
      extensions: [
        this.review.extension, CodingTools, this.tools.gate, this.boundary,
        ...(principal.background ? [] : [this.memoryTools]),
        ...(principal.sessionId === DURABLE_MAIN_SESSION_ID ? [turnPlanTools] : []), ...installed,
        ...(this.options.fixture ? [this.options.fixture.extension] : []),
        ...(agent.codemode ? [this.codemode] : []),
        ...(agent.toolDeferral?.enabled !== false ? [toolSearch] : []),
      ],
      instructions: storedRoomInstructions ?? await durableInstructions(agent, config, principal, this.runtime, shared, summary, room),
    };
    const fallback = agent.fallback_model;
    return {
      change,
      primary: {
        provider, modelId: agent.model.model,
        ...(agent.model.source ? { source: agent.model.source } : {}),
        ...(agent.auth?.mode ? { mode: agent.auth.mode } : {}),
      },
      fallback: fallback && { provider: fallback.provider, modelId: fallback.model },
    };
  }

  private async configureQueuedRun(id: ConversationId) {
    const { change, primary, fallback } = await this.configureFor(id);
    await this.harness.commit(async (tx) => {
      await configure(tx, id, change);
      await setModelPolicy(tx, id, primary, fallback);
    }, context);
  }

  async pruneLoadedTools(firstKept: EntryId, api: Pick<HookApi, "conversationId" | "entries">, taskContext: Context) {
    const { conversationId } = api;
    const filter = (await this.harness.snapshot(AgentDoc, conversationId, taskContext))?.modelTools;
    if (!filter || Array.isArray(filter) || !filter.add?.length) return;

    const tail: EntryRecord[] = [];
    const query = { order: "ascending" as const, minEntryId: firstKept };
    let cursor: Cursor | undefined;
    do {
      const page = await api.entries(query, 100, cursor, taskContext);
      tail.push(...page.items);
      cursor = page.next;
    } while (cursor !== undefined);

    if (keptLoadedTools(filter.add, tail).length === filter.add.length) return;
    await this.harness.commit(async (tx) => {
      const state = await tx.doc(AgentDoc, conversationId);
      const current = state.modelTools;
      if (!current || Array.isArray(current) || !current.add?.length) return;
      const add = keptLoadedTools(current.add, tail);
      if (add.length !== current.add.length) state.modelTools = { ...current, add };
    }, taskContext);
  }

  private async continueKeptInputs(conversation: Conversation, user: string) {
    const id = conversation.id;
    const inbox = await this.harness.snapshot(InboxDoc, id, context);
    const next = inbox?.items.find(({ mode }) => mode !== "write");
    if (!next) return;
    const live = await this.harness.snapshot(LiveDoc, id, context);
    const failed = live?.runFailure;
    if (live?.run || (failed && failed.reason !== "aborted") || !(this.rooms?.mayRun(id) ?? this.sharedMayRun(id) ?? await this.mayReadFeed(user, user))) return;
    await this.configureQueuedRun(id);
    const threadId = this.threadIds.get(id);
    await conversation.commit(async (tx) => {
      if (threadId !== undefined && (await tx.doc(ThreadMap)).threads[threadId]?.closed) return;
      await continueStoppedRun(tx, conversation, next.id, failed);
    }, context);
  }

  private async registerProviderSession(id: ConversationId) {
    const provider = await this.harness.snapshot(ProviderDoc, id, context);
    if (provider) this.providerConversations.set(provider.sessionId, id);
  }

  private async resume() {
    const inspection = await this.harness.inspect(context);
    const map = await this.harness.snapshot(MainMap, context);
    const memoryKeys = new Set<string>();
    for (const [key, id] of Object.entries(map?.conversations ?? {})) {
      const owner = key.slice("main:".length);
      this.owners.set(id as ConversationId, owner);
      this.mainIds.add(id as ConversationId);
      memoryKeys.add("user:" + owner);
    }
    for (const [key, parent] of Object.entries(map?.teamParents ?? {})) {
      this.teamScopes.set(parent.id, { key, parentId: parent.id });
      memoryKeys.add(sharedMemoryKey(parent.id));
    }
    for (const [key, { id, owner, teamParent }] of Object.entries(map?.children ?? {})) {
      this.registerChild(id, key, owner, teamParent, teamParent === undefined ? undefined : map?.teamParents?.[teamParent]?.id);
      if (owner !== undefined) memoryKeys.add("user:" + owner);
    }
    for (const [key, parent] of Object.entries(map?.parents ?? {})) {
      this.sharedScopes.set(parent.id, { key, parent });
      if (!parent.archived) memoryKeys.add(sharedMemoryKey(parent.id));
    }
    const threads = await this.harness.snapshot(ThreadMap, context);
    for (const [threadId, { conversationId, owner, roomId, membershipGeneration, deletedAt, parent }] of Object.entries(threads?.threads ?? {})) {
      if (roomId) memoryKeys.add("room:" + roomId);
      if (deletedAt !== undefined) continue;
      if (parent) {
        const scope = this.sharedScopes.get(parent.id);
        if (!scope || scope.parent.archived) continue;
        this.sharedScopes.set(conversationId, scope);
      } else this.owners.set(conversationId, owner);
      this.threadIds.set(conversationId, threadId);
      if (roomId && membershipGeneration !== undefined) await this.rooms?.registerThread(roomId, conversationId, owner, membershipGeneration);
    }
    await this.rooms?.prepareRecovery(inspection);
    await this.keeper.resume(memoryKeys);
    const routes = [];
    const stopping: { conversation: Conversation; user: string }[] = [];
    const configured = new Set<ConversationId>();
    for (const record of inspection.submissions) {
      const threadId = this.threadIds.get(record.conversationId);
      const room = this.rooms?.mayRun(record.conversationId);
      if (room === false || (room && threadId === undefined)) continue;
      const shared = this.sharedMayRun(record.conversationId);
      const team = this.teamMayRun(record.conversationId);
      if (shared === false || team === false) continue;
      const user = this.owners.get(record.conversationId) ?? (shared || team ? "" : undefined);
      const child = this.childKeys.has(record.conversationId);
      if (user === undefined || (threadId !== undefined && threads?.threads[threadId]?.closed)) continue;
      const conversation = await this.harness.conversation(record.conversationId, context);
      if (!conversation || record.type === "write") continue;
      const id = record.type === "continue" ? await originalFallbackInput(this.harness, conversation, record.id) : record.id;
      if (id === undefined) continue;
      const submission = await this.harness.submission(id, context);
      if (!submission) continue;
      if (!configured.has(conversation.id)) {
        await this.registerProviderSession(conversation.id);
        const configuration = await this.configureFor(conversation.id).catch((error: unknown) => {
          if (!(error instanceof DurableAccessDenied)) throw error;
          // One ineligible owner cannot prevent the shared agent from opening.
          return undefined;
        });
        if (!configuration) continue;
        const current = await this.harness.snapshot(AgentDoc, conversation.id, context);
        await conversation.configure({ ...configuration.change, model: current?.model ?? configuration.change.model }, context);
        const run = (await this.harness.snapshot(LiveDoc, conversation.id, context))?.run;
        if (run) {
          const task = await this.harness.getTask(run.taskId, context);
          if (!child && task?.abortRequested && task.abortReason !== "restart") stopping.push({ conversation, user });
        } else if (!child) {
          await this.continueKeptInputs(conversation, user);
        }
        configured.add(conversation.id);
      }
      if (!child) routes.push(await this.attachSubmission(conversation, submission, user, !room && !shared));
    }
    this.harness.resume();
    this.rooms?.resume();
    for (const { conversation, user } of stopping) {
      void this.mutateConversation(conversation.id, async () => {
        await conversation.waitForIdle(context);
        await this.continueKeptInputs(conversation, user);
      }).catch(() => { /* The persisted inbox can be recovered on the next open. */ });
    }
    for (const wait of routes) void wait().catch(() => { /* Settlement already notified the owning subscribers. */ });
    void this.recoverChildDigests(map).catch((error: unknown) => {
      logError("Could not recover Durable background digests", error, { agentId: this.agent.id });
    });
  }

  private async recoverChildDigests(map: MainIdentityMap | undefined) {
    for (const [key, child] of Object.entries(map?.children ?? {})) {
      const parent = child.teamParent === undefined
        ? map?.conversations[`main:${child.owner}`] as ConversationId | undefined
        : map?.teamParents?.[child.teamParent]?.id;
      const record = await this.harness.commit(async (tx) => {
        if (parent !== undefined && await tx.submissionByRequest(parent, key)) return;
        return tx.submissionByRequest(child.id, key);
      }, context);
      if (!record) continue;
      const conversation = await this.harness.conversation(child.id, context);
      const submission = await this.harness.submission(record.id, context);
      if (!conversation || !submission) continue;
      void this.waitForChild(conversation, submission, child.owner ?? "").catch(() => { /* Failures are digested. */ });
    }
  }

  private async attachSubmission(
    conversation: Conversation, submission: Submission, user: string, notify: boolean,
    onEvent?: (event: StreamEvent) => void,
  ) {
    let streamed = "";
    let streamedTask: TaskId | undefined;
    let readThrough: EntryId | undefined;
    let replyChanged = false;
    const sessionId = this.sessionRef(conversation.id);
    const allowsChangedReply = sessionId === DURABLE_MAIN_SESSION_ID && onEvent !== undefined &&
      !isPiSdk(getAgent(this.agent.id)?.sdk);
    const watch = notify ? await conversation.watch(context) : undefined;
    let acceptingPartials = true;
    const emitText = (taskId: TaskId | undefined, text: string) => {
      if (streamedTask !== taskId) {
        streamedTask = taskId;
        streamed = "";
      }
      if (!text.startsWith(streamed)) return false;
      const delta = text.slice(streamed.length);
      if (delta) {
        onEvent?.({ type: "text", data: delta });
        streamed = text;
      }
      return true;
    };
    let running = false;
    let through: EntryId | null = null;
    const onView = async (view: ConversationView) => {
      const observed = observeFeed(view);
      const { live } = observed;
      const isRunning = Boolean(live?.run);
      if (isRunning !== running || (isRunning && observed.through !== through)) {
        running = isRunning;
        through = observed.through;
        this.nudgeActivity(conversation.id, user);
      }
      const turn = await this.activeTurn(conversation, observed);
      if (!turn || !acceptingPartials) return;
      if (sessionId === DURABLE_MAIN_SESSION_ID && onEvent && !replyChanged && live?.run?.inputs.includes(submission.id)) {
        const after = readThrough ?? (await submission.status(context)).entry;
        const { through } = observed;
        if (!acceptingPartials) return;
        readThrough = after;
        if (after !== undefined && through !== null && through > after) {
          const rounds = await this.feed.replyRounds(conversation, after, through);
          if (!acceptingPartials) return;
          for (const { taskId, text } of rounds) replyChanged ||= !emitText(taskId, text);
          readThrough = through;
        }
        if (!acceptingPartials) return;
        if (!replyChanged) emitText(live.run.taskId, turn.text);
      }
      if (this.listeners.has(user) && await this.mayReadFeed(user, user) && acceptingPartials) {
        this.publish(user, turn);
      }
    };
    if (watch) {
      await onView(watch.value);
      watch.start(async (call) => {
        if (call.kind === "value") await onView(call.value);
      });
    }
    return async () => {
      let answeredBy: TaskId | undefined;
      try {
        const { response, answerTask, inputEntry, answerEntry } = await this.settle(conversation, submission);
        answeredBy = answerTask;
        acceptingPartials = false;
        await watch?.stop();
        // A watch can coalesce commits or stop before it delivers the last change.
        // Finish any stored rounds before acknowledging the submission.
        if (response.meta.aborted) {
          onEvent?.({ type: "done", meta: response.meta });
          return response;
        }
        const after = readThrough ?? inputEntry;
        if (notify && onEvent && !replyChanged && after !== undefined && answerEntry !== undefined && after < answerEntry) {
          const rounds = await this.feed.replyRounds(conversation, after, answerEntry);
          for (const { taskId, text } of rounds) replyChanged ||= !emitText(taskId, text);
        }
        const text = response.payloads[0]?.text ?? "";
        if ((!replyChanged && emitText(answerTask, text)) || allowsChangedReply) {
          onEvent?.({ type: "done", meta: response.meta });
        } else {
          onEvent?.({ type: "error", message: "The reply changed while streaming." });
        }
        return response;
      } catch (error) {
        acceptingPartials = false;
        onEvent?.({ type: "error", message: error instanceof Error ? error.message : String(error) });
        throw error;
      } finally {
        await watch?.stop();
        this.options.wakeDelivery?.();
        if (notify) void this.publishSettlement(conversation, user, answeredBy).catch(() => { /* The harness may be closing. */ });
      }
    };
  }

  private nudgeActivity(conversationId: ConversationId, owner: string, closed = false) {
    const notify = this.options.onActivity;
    if (!notify || this.owners.get(conversationId) !== owner) return;
    void (async () => {
      const threadId = this.threadIds.get(conversationId);
      if (threadId !== undefined) {
        const thread = (await this.harness.snapshot(ThreadMap, context))?.threads[threadId];
        if (thread?.owner !== owner || thread.roomId || thread.parent || (thread.closed && !closed)) return;
      } else if (!this.mainIds.has(conversationId)) return;
      if (await this.mayReadFeed(owner, owner)) notify(owner);
    })().catch((error: unknown) => {
      logError("Could not publish Durable activity", error, { agentId: this.agent.id });
    });
  }

  private async publishSettlement(conversation: Conversation, user: string, answeredBy?: TaskId) {
    if (answeredBy !== undefined) {
      const run = (await this.harness.snapshot(LiveDoc, conversation.id, context))?.run;
      // The answer is available before after-run tasks release the live turn.
      if (run?.afterRun && run.taskId === answeredBy) await this.harness.waitForTask(answeredBy, context);
    }
    const threadId = this.threadIds.get(conversation.id);
    if (answeredBy !== undefined && threadId !== undefined) void this.titleThread(conversation, threadId);
    this.nudgeActivity(conversation.id, user);
    if (this.listeners.has(user) && await this.mayReadFeed(user, user)) {
      this.publish(user, { type: "history_updated", agentId: this.agent.id, sessionId: this.sessionRef(conversation.id) });
    }
  }

  private async titleThread(conversation: Conversation, id: string) {
    if (this.titlingThreads.has(id)) return;
    this.titlingThreads.add(id);
    const sessionId = threadRef(id);
    try {
      const thread = (await this.harness.snapshot(ThreadMap, context))?.threads[id];
      if (!thread || thread.deletedAt !== undefined || thread.title !== undefined) return;
      const messages = threadMessages(thread, feedItems((await this.feed.read(conversation)).records));
      const userText = messages.find(({ role }) => role === "user")?.text.trim();
      const assistantText = messages.reverse().find(({ role, text }) => role === "assistant" && text.trim())?.text.trim();
      if (!userText || !assistantText) return;

      const title = await generateSessionTitle({ agentId: this.agent.id, userId: thread.owner, sessionId, userText, assistantText });
      if (!title) return;
      await this.mutateConversation(conversation.id, async () => {
        const changed = await conversation.commit(async (tx) => {
          const stored = (await tx.doc(ThreadMap)).threads[id];
          if (!stored || stored.deletedAt !== undefined || stored.title !== undefined) return false;
          stored.title = title;
          return true;
        }, context);
        if (changed && this.listeners.has(thread.owner) && await this.mayReadFeed(thread.owner, thread.owner)) {
          this.publish(thread.owner, { type: "history_updated", agentId: this.agent.id, sessionId });
        }
      });
    } catch (error) {
      logWarn("Durable thread auto-title failed", { agentId: this.agent.id, sessionId, error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.titlingThreads.delete(id);
    }
  }

  private async effectiveSettlement(conversation: Conversation, original: Awaited<ReturnType<Submission["wait"]>>, wait: boolean) {
    if (original.status !== "unanswered" || original.type !== "input" || original.reason !== "model_error") return original;
    const fallback = await settleFallback(this.harness, conversation, original.id, this.agent.id, wait, this.threadIds.get(conversation.id));
    return fallback === "waiting" ? undefined : fallback ?? original;
  }

  private async publicAnswer(conversation: Conversation, id: EntryId) {
    const answer = await conversation.commit((tx) => tx.entry(id), context);
    const review = await this.harness.snapshot(ReviewDoc, conversation.id, context);
    const decision = answer?.byTaskId === undefined ? undefined : review?.byTask[answer.byTaskId];
    const assistant = answer?.model?.find((item) => item.role === "assistant");
    if (!assistant || (decision?.state !== "stream" &&
        !(decision?.state === "approved" && decision.digest === draftDigest(assistant.content)))) return;
    const text = assistant.content.flatMap((block) => block.type === "text" && block.text ? [settledActivityText(block.text)] : []).join("\n");
    return { task: answer?.byTaskId, text, timestamp: decision.answeredAt ?? assistant.timestamp };
  }

  private async settle(conversation: Conversation, submission: Submission): Promise<{
    response: RunAgentResult; answerTask?: TaskId; inputEntry?: EntryId; answerEntry?: EntryId;
  }> {
    const original = await submission.wait(context);
    const result = await this.effectiveSettlement(conversation, original, true) ?? original;
    if (result.status === "unanswered") {
      await this.writeChildDigest(conversation.id, result.reason === "aborted" ? "aborted" : "unanswered");
      if (result.reason === "aborted") {
        return { response: { payloads: [], meta: { durationMs: 0, sessionId: this.sessionRef(conversation.id), aborted: true } } };
      }
      throw new Error(await this.recordFailure(conversation, submission.id, result));
    }
    if (result.status !== "done" || result.type === "write" || original.entry === undefined) {
      throw new Error(`${platformName(loadConfig().branding)} could not complete the turn.`);
    }
    const input = await conversation.commit((tx) => tx.entry(original.entry!), context);
    const answer = await this.publicAnswer(conversation, result.answer);
    await this.writeChildDigest(conversation.id, "done", answer?.text ?? WITHHELD_REPLY);
    if (!answer) {
      await this.recordWithheld(conversation, submission.id, result.answer);
      throw new Error(WITHHELD_REPLY);
    }
    const { text } = answer;
    return {
      answerTask: answer.task,
      inputEntry: original.entry,
      answerEntry: result.answer,
      response: {
        payloads: text ? [{ text }] : [],
        meta: {
          durationMs: InputEntry.is(input) || ChildInputEntry.is(input) ? Math.max(0, answer.timestamp - input.data.timestamp) : 0,
          sessionId: this.sessionRef(conversation.id),
        },
      },
    };
  }

  /** Writes a failure note once per requestId; the feed shows it when `data.userMessage` or the kind has text. */
  private writeFailureNote(conversation: Conversation, requestId: string, phrase: string, data: FailureNoteData) {
    return conversation.commit(async (tx) => {
      if (await tx.submissionByRequest(conversation.id, requestId)) return false;
      await conversation.admit(tx, {
        type: "write",
        requestId,
        entry: {
          kind: FailureNoteEntry.kind,
          data,
          // A model-visible write would place kept room inputs at an idle
          // boundary and could start a turn without a mention.
          ...(this.rooms?.sessionRef(conversation.id) === undefined && {
            model: [{ role: "user", content: `[previous reply failed: ${phrase}]`, timestamp: Date.now() }],
          }),
        },
      });
      return true;
    }, context);
  }

  /** A withheld reply must not look like a crash: leave a notice in the thread, naming the reviewer when known. */
  private async recordWithheld(conversation: Conversation, submissionId: SubmissionId, answerId: EntryId) {
    const answer = await conversation.commit((tx) => tx.entry(answerId), context);
    const review = await this.harness.snapshot(ReviewDoc, conversation.id, context);
    const by = answer?.byTaskId === undefined ? undefined : review?.byTask[answer.byTaskId]?.by;
    await this.writeFailureNote(conversation, "withheld:" + submissionId, "reply withheld by review", {
      submissionId, kind: "generic",
      userMessage: "Reply withheld by review: reviewer " + (by ? by + " " : "") + "unavailable",
    });
  }

  private async recordFailure(conversation: Conversation, submissionId: SubmissionId, result: Extract<SettledSubmissionRecord, { status: "unanswered" }>) {
    const kind = result.reason === "no_model" ||
      (result.reason === "model_error" && typeof result.detail === "string" && result.detail.startsWith("Provider is not configured:"))
      ? "provider_not_configured"
      : durableFailureKind(result.detail);
    // These legacy notices describe input removal or admin notifications.
    const durableKind = kind === "safety_refusal" || kind === "quota" ? "generic" : kind;
    const accessError = result.reason === "model_error" &&
      typeof result.detail === "string" && isSafeModelAccessError(result.detail) ? result.detail : undefined;
    const providerDetail = result.reason === "model_error" && result.detail === IMAGE_DIMENSIONS_REJECTION
      ? IMAGE_DIMENSIONS_REJECTION : undefined;
    const userMessage = result.reason === "model_error" ? runtimeFailureMessage(result.detail) ?? providerDetail : undefined;
    const phrase = durableKind === "provider_not_configured" ? "model provider not configured" : "model error";
    const recorded = await this.writeFailureNote(conversation, "failed:" + submissionId, phrase, {
      submissionId, kind: durableKind, ...(accessError && { accessError }), ...(userMessage !== undefined && { userMessage }),
    });
    if (recorded) {
      logWarn("Durable turn failed", {
        agentId: this.agent.id, conversationId: conversation.id, submissionId,
        reason: result.reason, kind: durableKind, ...(providerDetail && { detail: providerDetail }),
      });
    }
    return userMessage ?? accessError ?? runFailureMessage(durableKind, this.agent.language ?? "en");
  }

  async subscribe(user: string, listener: (event: WsServerMessage) => void): Promise<() => void> {
    const listeners = this.listeners.get(user) ?? new Set();
    this.listeners.set(user, listeners);
    let updateSeen = false;
    const onUpdate = (event: WsServerMessage) => {
      if ((event.type === "active_turn" || event.type === "history_updated") && event.sessionId === DURABLE_MAIN_SESSION_ID) {
        updateSeen = true;
      }
      listener(event);
    };
    listeners.add(onUpdate);
    const unsubscribe = () => {
      listeners.delete(onUpdate);
      if (!listeners.size) this.listeners.delete(user);
    };
    try {
      const id = await this.mainId(user);
      const conversation = id === undefined ? undefined : await this.harness.conversation(id, context);
      if (conversation) {
        const watch = await conversation.watch(context);
        try {
          const turn = await this.activeTurn(conversation, observeFeed(watch.value));
          if (turn && await this.mayReadFeed(user, user) && !updateSeen) listener(turn);
        } finally {
          await watch.stop();
        }
      }
      return unsubscribe;
    } catch (error) {
      unsubscribe();
      throw error;
    }
  }

  private publish(user: string, event: WsServerMessage) {
    for (const listener of this.listeners.get(user) ?? []) listener(event);
  }

  private async activeTurn(
    conversation: Conversation,
    observed: ReturnType<typeof observeFeed>,
    projection?: Awaited<ReturnType<DurableFeed["read"]>>,
  ): Promise<WsActiveTurnSnapshot | null> {
    const { live } = observed;
    if (!live?.run) return null;
    const id = live.run.first;
    const first = id === undefined ? undefined : (await conversation.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, context)).items[0];
    const partial = live.generation?.message;
    const timestamp = InputEntry.is(first) ? first.data.timestamp : partial?.timestamp ?? Date.now();
    const projected = await this.feed.live(conversation, observed, projection, false);
    if (!projected) return null;
    const attachedViews = projected.toolCalls.flatMap(({ id, parentToolCallId, name, view, status }) =>
      parentToolCallId && view && status === "done" ? [{ id, parentToolCallId, name, view, content: "", isError: false }] : []);
    return {
      type: "active_turn", agentId: this.agent.id, sessionId: this.sessionRef(conversation.id),
      runId: projected.runId,
      userText: null, userTimestamp: timestamp, startedAt: timestamp,
      text: projected.text, thinking: projected.reasoning.join(""),
      toolCalls: projected.toolCalls.map(({ id, name, arguments: args, parentToolCallId, status, view }) => (
        { id, name, arguments: args, parentToolCallId, status, view }
      )),
      ...(attachedViews.length ? { toolResults: attachedViews } : {}),
    };
  }

  async mayReadFeed(owner: string, principal: string) {
    if (principal !== owner) return false;
    const agent = getAgent(this.agent.id);
    try {
      if (!await durableModeFor(principal === "local" ? undefined : principal, agent)) return false;
      await requireActorExecution(this.agent.id, loadConfig(), principal);
      return true;
    } catch {
      return false;
    }
  }

  private async mainFor(owner: string) {
    const id = await this.mainId(owner);
    return id === undefined ? undefined : this.harness.conversation(id, context);
  }

  async stop(principal: string, runId?: string, threadId?: string): Promise<DurableStopResult | { forbidden: true }> {
    const conversation = await this.feedConversation(principal, threadId);
    return this.stopConversation(conversation, principal, () => this.mayReadFeed(principal, principal), { runId });
  }

  stopRoom(roomId: string, userId: string, eligible: () => boolean, runId?: string, threadId?: string) {
    return this.rooms?.stop(roomId, userId, eligible, runId, threadId);
  }

  cancelRoomMention(roomId: string, agentId: string, messageId: string, userId: string, threadId?: string) {
    return this.rooms?.cancelMention(roomId, agentId, messageId, userId, threadId);
  }

  async stopChannel({ owner, route: { ingress } }: Extract<ChannelCommand, { owner: string }>, eligible: () => Promise<boolean>): Promise<ChannelCommandResult> {
    let conversation: Conversation | undefined;
    if (ingress.thread) {
      const map = await this.harness.snapshot(ThreadMap, context);
      const target = findSurfaceThread(map?.threads ?? {}, owner, surfaceThreadKey(ingress));
      if (target) conversation = await this.threadConversation(target[1]);
    } else {
      conversation = await this.mainFor(owner);
    }
    const result = await this.stopConversation(conversation, owner, eligible);
    return "forbidden" in result ? { status: "not_durable" } : result;
  }

  async stopSharedChannel(
    { kind, actor, route: { ingress } }: Extract<ChannelCommand, { kind: SharedParent["kind"] }>,
    eligible: () => Promise<boolean>,
  ): Promise<ChannelCommandResult> {
    const key = sharedParentKey(kind, actor, ingress);
    const parent = (await this.harness.snapshot(MainMap, context))?.parents?.[key];
    let conversation: Conversation | undefined;
    if (parent && !parent.archived) {
      if (ingress.thread) {
        const map = await this.harness.snapshot(ThreadMap, context);
        const child = findSurfaceThread(map?.threads ?? {}, "", surfaceThreadKey(ingress), undefined, { key, id: parent.id });
        if (child && !child[1].closed) conversation = await this.threadConversation(child[1]);
      } else conversation = await this.threadConversation({ conversationId: parent.id });
    }
    const live = conversation && await this.harness.snapshot(LiveDoc, conversation.id, context);
    if (!conversation || !live?.run) return { status: await eligible() ? "already_finished" : "not_durable" };
    const runId = await runIdFor(this.harness, conversation, live.run);
    const result = await this.stopConversation(conversation, "", eligible, { runId });
    return "forbidden" in result ? { status: "not_durable" } : result;
  }

  private async stopConversation(
    conversation: Conversation | undefined, principal: string, eligible: () => boolean | Promise<boolean>,
    { runId, pendingInput }: { runId?: string; pendingInput?: SubmissionId } = {},
  ): Promise<DurableStopResult | { forbidden: true }> {
    if (!conversation) return await eligible() ? { status: "already_finished" } : { forbidden: true };
    const id = conversation.id;
    return this.mutateConversation(id, async () => {
      if (!await eligible()) return { forbidden: true };
      const matches = await conversation.commit(async (tx) => {
        const { run } = await tx.doc(LiveDoc, id);
        if (!run || (pendingInput !== undefined && run.afterRun)) return false;
        if (runId !== undefined && runId !== await runIdFor(this.harness, conversation, run, tx)) return false;
        // A fallback can reuse the previous run's ID and already own the new input.
        return pendingInput === undefined || (await tx.submission(pendingInput))?.status === "queued";
      }, context);
      if (!matches) return { status: "already_finished" };
      await conversation.abort(context);
      await this.continueKeptInputs(conversation, principal);
      return { status: "stopped" };
    });
  }

  private async feedConversation(owner: string, threadId?: string) {
    return threadId === undefined ? this.mainFor(owner) : this.threadConversation(await this.requireThread(owner, threadId));
  }

  async readMemory(owner: string): Promise<AgentMemory | { forbidden: true }> {
    if (!await this.mayReadFeed(owner, owner)) return { forbidden: true };
    const [stored, main, threads] = await Promise.all([
      this.harness.snapshot(MemoryDoc, "user:" + owner, context),
      this.mainFor(owner),
      this.threadsFor(owner),
    ]);
    const projection = main && await this.feed.read(main);
    const messages = new Map(feedItems(projection?.records.map(subagentReportAsUser) ?? []).filter(isFeedMessage).map((row) => [row.id, row]));
    const { topics, plan } = stored ?? emptyMemory();
    const agent = getAgent(this.agent.id);
    const ref = agent && primaryModel(agent);
    const model = ref?.provider && this.models.getModel(ref.provider, ref.modelId);
    return {
      topics: topics.map(({ refs: ids, ...topic }) => {
        const refs = ids.flatMap((id) => {
          const message = messages.get(id);
          if (!message) return [];
          const { role, timestamp, text } = message;
          return [{
            id, role, timestamp, text: text.length > 240 ? text.slice(0, 239) + "…" : text,
            ...(message.role === "user" ? { sender: message.sender } : {}),
          }];
        });
        const threadId = topic.kind === "digest" && topic.id.startsWith("th_") ? topic.id.slice(3) : undefined;
        return {
          ...topic, refs,
          updatedAt: refs.length ? Math.max(...refs.map(({ timestamp }) => timestamp)) : null,
          ...(threadId !== undefined && Object.hasOwn(threads, threadId) ? { threadId } : {}),
        };
      }),
      plan,
      gauge: {
        inputTokens: projection?.contextUsage.inputTokens ?? 0,
        ceilingTokens: model ? compactionInputCeiling(model.contextWindow, model.maxTokens) : null,
      },
    };
  }

  async dropMemoryTopic(owner: string, id: string, title: string) {
    if (!await this.mayReadFeed(owner, owner)) return "forbidden" as const;
    return this.harness.commit(async (tx) => {
      const doc = await tx.doc(MemoryDoc, "user:" + owner, null);
      const topic = doc.topics.find((item) => item.id === id);
      if (topic?.title !== title) return "stale" as const;
      if (topic.kind !== "open") return "not_open" as const;
      editTopic(doc, { id, action: "drop" });
      return "dropped" as const;
    }, context);
  }

  /**
   * True when the owner's Main, private threads and channel threads hold no run or queued input,
   * and no reply of theirs waits for delivery. Webhook and job children are background work and do not count.
   */
  async quiescent(owner: string) {
    const threads = await Promise.all(Object.values(await this.threadsFor(owner)).map((thread) => this.threadConversation(thread)));
    const main = await this.mainFor(owner);
    const ids = [...(main ? [main.id] : []), ...threads.map(({ id }) => id)];
    const busy = await this.harness.commit(async (tx) => {
      for (const id of ids) if (await hasWork(tx, id)) return true;
      return false;
    }, context);
    return !busy && await this.deliveries.settledFor(owner);
  }

  private async conversationActivity(owner: string) {
    if (!await this.mayReadFeed(owner, owner)) return;
    const main = await this.mainFor(owner);
    const threads = Object.entries(await this.threadsFor(owner)).filter(([, thread]) => !thread.closed);
    const [mainActivity, threadActivities] = await Promise.all([
      this.feed.activity(main),
      Promise.all(threads.map(async ([id, thread]) => ({
        id, thread, activity: await this.feed.activity(await this.threadConversation(thread), thread.forkedAt),
      }))),
    ]);
    return { mainActivity, threadActivities };
  }

  async conversationReplies(owner: string) {
    const activity = await this.conversationActivity(owner);
    if (!activity) return;
    return {
      main: activity.mainActivity.lastResponseAt,
      threads: Object.fromEntries(activity.threadActivities.map(({ id, activity }) => [id, activity.lastResponseAt])),
    };
  }

  async activity(owner: string) {
    const conversations = await this.conversationActivity(owner);
    if (!conversations) return;
    const { mainActivity, threadActivities } = conversations;
    const workingThreads: string[] = [];
    let workingThread: string | undefined;
    let workingAt = -Infinity;
    let lastResponseAt = mainActivity.lastResponseAt;
    let lastResponseThread: string | null = null;
    let threadReply: { thread: string; text: string; at: number } | undefined;
    for (const { id, thread, activity } of threadActivities) {
      const name = thread.title ?? "New thread";
      const activityAt = thread.lastActivityAt ?? activity.lastMessageAt ?? thread.createdAt;
      if (activity.running) workingThreads.push(id);
      if (!mainActivity.running && activity.running && activityAt > workingAt) {
        workingThread = name;
        workingAt = activityAt;
      }
      if (activity.lastResponseAt > lastResponseAt) {
        lastResponseAt = activity.lastResponseAt;
        lastResponseThread = id;
      }
      if (activity.replyExcerpt !== undefined &&
          activity.lastResponseAt > (threadReply?.at ?? mainActivity.lastMessageAt ?? 0)) {
        threadReply = { thread: name, text: activity.replyExcerpt, at: activity.lastResponseAt };
      }
    }
    const lastMessageAt = threadReply?.at ?? mainActivity.lastMessageAt;
    return {
      running: mainActivity.running || workingThread !== undefined,
      working: { main: mainActivity.running, threads: workingThreads },
      lastResponseAt,
      lastResponseThread,
      replies: {
        main: mainActivity.replyDoneAt ?? 0,
        threads: Object.fromEntries(threadActivities.map(({ id, activity }) => [id, activity.replyDoneAt ?? 0])),
      },
      excerpt: mainActivity.excerpt,
      ...(mainActivity.ownExcerpt && { ownExcerpt: true as const }),
      ...(workingThread !== undefined && { workingThread }),
      ...(threadReply && { threadReply }),
      ...(lastMessageAt !== undefined && { lastMessageAt }),
    };
  }

  /** Read-only: recent team digests `owner` may read, oldest first, within `maxBytes` of `{"recentTeamOutcomes":[...]}`. */
  private async readTeamOutcomes(owner: string, since: number, maxBytes: number): Promise<TeamOutcomes | undefined> {
    if (!isExtensionLoaded("multiUser") || !durableAgentEligible(getAgent(this.agent.id))) return;
    if (!await userMayReadTeamRuns(this.agent.id, owner)) return;
    const map = await this.harness.snapshot(MainMap, context);
    const rows: TeamOutcomes["outcomes"] = [];
    for (const { id } of Object.values(map?.teamParents ?? {})) {
      const conversation = await this.harness.conversation(id, context);
      if (!conversation) continue;
      let cursor: Cursor | undefined;
      scan: do {
        const page = await conversation.entries({ order: "descending" }, 100, cursor, context);
        for (const entry of page.items) {
          if (!ChildDigestEntry.is(entry)) continue;
          if (entry.data.timestamp <= since) break scan;
          rows.push({
            sourceName: entry.data.name, text: entry.data.text, at: entry.data.timestamp,
          });
        }
        cursor = page.next;
      } while (cursor);
    }
    return packTeamOutcomes(rows, maxBytes);
  }

  async listTeamRuns() {
    const map = await this.harness.snapshot(MainMap, context);
    if (!map?.teamParents) return [];
    const { teamParents, children } = map;
    return this.harness.commit(async (tx) => {
      const byParent = new Map<string, { key: string; status: "running" | "completed" | "failed" | "stopped"; time: number }[]>(
        Object.keys(teamParents).map((key) => [key, []]),
      );
      const newest = Object.entries(children ?? {}).filter(([, child]) => child.teamParent !== undefined)
        .sort(([, a], [, b]) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || b.id - a.id);
      for (const [key, child] of newest) {
        const parentKey = child.teamParent!;
        const parent = teamParents[parentKey];
        const runs = byParent.get(parentKey);
        if (!parent || !runs || runs.length >= 20) continue;
        const input = await tx.submissionByRequest(child.id, key);
        if (!input) continue;
        const digest = await tx.submissionByRequest(parent.id, key);
        const entry = digest?.entry === undefined ? undefined : await tx.entry(digest.entry);
        // A model error can still recover through fallback before the digest is written.
        const settled = input.status === "done" || (input.status === "unanswered" && input.reason !== "model_error");
        const status = ChildDigestEntry.is(entry) ? entry.data.status
          : settled ? input.reason === "aborted" ? "aborted" : input.status
          : undefined;
        runs.push({
          key,
          status: status === "done" ? "completed" : status === "unanswered" ? "failed" : status === "aborted" ? "stopped" : "running",
          time: child.createdAt ?? 0,
        });
      }
      const parents = [];
      for (const [key, { id, kind, name }] of Object.entries(teamParents)) {
        const latest = await tx.latestEntryId(id);
        const digest = latest === undefined ? undefined : await tx.entry(latest);
        const runs = byParent.get(key)!;
        const lastActivityAt = Math.max(runs[0]?.time ?? 0, ChildDigestEntry.is(digest) ? digest.data.timestamp : 0) || null;
        parents.push({ key, kind, name, lastActivityAt, children: runs });
      }
      return parents.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
    }, context);
  }

  private async teamConversation(run: string) {
    const map = await this.harness.snapshot(MainMap, context);
    const parent = map?.teamParents?.[run];
    if (parent && Object.hasOwn(map?.teamParents ?? {}, run)) {
      return { conversation: await this.harness.conversation(parent.id, context), parent: true };
    }
    const child = map?.children?.[run];
    if (child?.teamParent !== undefined && map?.teamParents?.[child.teamParent]) {
      return { conversation: await this.harness.conversation(child.id, context), parent: false };
    }
  }

  async teamRunFeed(run: string, limit: number, selector?: FeedSelector) {
    const target = await this.teamConversation(run);
    if (target?.conversation) {
      return this.feed.window(target.conversation, limit, { selector, includePlan: false, includeRuns: target.parent });
    }
  }

  async teamRunDetail(run: string, id: string) {
    const target = await this.teamConversation(run);
    return this.readFeedDetail(target?.conversation, id);
  }

  private async ownedRun(owner: string, key: string) {
    const child = (await this.harness.snapshot(MainMap, context))?.children?.[key];
    if (child?.owner !== owner) throw new ThreadError(404, "Run not found");
    const conversation = await this.harness.conversation(child.id, context);
    if (!conversation) throw new ThreadError(404, "Run not found");
    return { child, conversation };
  }

  async feedWindow(owner: string, principal: string, limit: number, selector?: FeedSelector, threadId?: string, run?: string) {
    if (!await this.mayReadFeed(owner, principal)) return { forbidden: true as const };
    if (run !== undefined) {
      const { child, conversation } = await this.ownedRun(owner, run);
      const [window, first, original] = await Promise.all([
        this.feed.window(conversation, limit, { selector }),
        conversation.entries({ order: "ascending" }, 1, undefined, context),
        this.harness.commit((tx) => tx.submissionByRequest(child.id, run), context),
      ]);
      const entry = first.items[0];
      const startedAt = entry?.model?.[0]?.timestamp ?? (ChildInputEntry.is(entry) ? entry.data.timestamp : undefined);
      if (startedAt === undefined) throw new ThreadError(404, "Run not found");
      const result = original?.status === "unanswered" && original.reason === "model_error"
        ? await readFallbackStatus(this.harness, conversation, original.id) ?? original : original;
      const status = result?.status === "done" ? "done"
        : result?.status === "unanswered" ? result.reason === "aborted" ? "aborted" : "unanswered" : undefined;
      return { window: window && { ...window, run: { name: child.name, surface: child.kind, startedAt, status } } };
    }
    const conversation = await this.feedConversation(owner, threadId);
    return {
      window: conversation ? await this.feed.window(conversation, limit, { selector, includePlan: threadId === undefined, owner })
        : selector ? undefined : emptyFeedWindow,
    };
  }

  private async waitForMain(owner: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const waiters = this.mainWaiters.get(owner) ?? new Set();
    this.mainWaiters.set(owner, waiters);
    return new Promise<ConversationId>((resolve, reject) => {
      const cleanup = () => {
        signal.removeEventListener("abort", abort);
        if (waiters.delete(opened) && !waiters.size) this.mainWaiters.delete(owner);
      };
      const fail = (error: unknown) => { cleanup(); reject(error); };
      const abort = () => fail(signal.reason);
      const opened = (id: ConversationId) => { cleanup(); resolve(id); };
      waiters.add(opened);
      signal.addEventListener("abort", abort, { once: true });
      // Subscribe before reading again so a concurrent first send cannot be missed.
      void this.mainId(owner).then((id) => { if (id !== undefined) opened(id); }, fail);
    });
  }

  private refreshFeed(id: ConversationId) {
    for (const changed of this.feedListeners.get(id) ?? []) changed();
  }

  async watchFeed(
    owner: string, principal: string, limit: number, signal: AbortSignal,
    publish: (window: FeedWindow, snapshot: boolean, revokedCloseKey?: string) => void,
  ): Promise<"forbidden" | "unavailable"> {
    if (!await this.mayReadFeed(owner, principal)) return "forbidden";
    signal.throwIfAborted();
    let conversation = await this.mainFor(owner);
    if (!conversation) {
      publish(emptyFeedWindow, true);
      conversation = await this.harness.conversation(await this.waitForMain(owner, signal), context);
    }
    if (!conversation) return "unavailable";
    const main = conversation;
    const watch = await main.watch(withAbortSignal(signal, context));
    let latest: ConversationView | undefined = watch.value;
    let refresh = Promise.resolve();
    const read = async (value: ConversationView | undefined, snapshot: boolean, revokedCloseKey?: string) => {
      const window = await this.feed.window(main, limit, { observation: value && observeFeed(value), owner });
      if (window && !signal.aborted) publish(window, snapshot, revokedCloseKey);
    };
    const queueRead = (snapshot: boolean, revokedCloseKey?: string) => {
      const next = refresh.then(() => read(latest, snapshot, revokedCloseKey));
      refresh = next.catch(() => { /* The feed or harness may be closing. */ });
      return next;
    };
    const listeners = this.feedListeners.get(main.id) ?? new Set<(revokedCloseKey?: string) => void>();
    this.feedListeners.set(main.id, listeners);
    const changed = (revokedCloseKey?: string) => { void queueRead(false, revokedCloseKey).catch(() => undefined); };
    listeners.add(changed);
    try {
      await queueRead(true);
      watch.start(async (call) => {
        latest = call.kind === "value" ? call.value : undefined;
        await queueRead(call.kind === "failed");
      });
      await watch.closed;
      return "unavailable";
    } finally {
      listeners.delete(changed);
      if (!listeners.size) this.feedListeners.delete(main.id);
      await watch.stop();
    }
  }

  private async historyAudience(caller: ConversationId) {
    const room = this.rooms?.historyAudience(caller);
    if (room) return room;
    const team = this.teamScopes.get(caller);
    if (team) return this.teamMayRun(caller) ? [{
      ref: team.key, current: true, messageIds: durableHistoryIds,
      read: async () => this.historyFeed(await this.harness.conversation(team.parentId, context), true),
    }] : [];
    const shared = this.sharedScopes.get(caller);
    if (shared) return this.sharedMayRun(caller) ? [{
      ref: shared.key, current: true, messageIds: durableHistoryIds,
      read: async () => this.historyFeed(await this.harness.conversation(caller, context)),
    }] : [];
    const owner = this.owners.get(caller);
    if (owner === undefined || !await this.mayReadFeed(owner, owner)) return [];
    const main = await this.mainFor(owner);
    const threads = await this.threadsFor(owner);
    const audience: ReadableConversation[] = [{
      ref: DURABLE_MAIN_SESSION_ID,
      current: main?.id === caller,
      messageIds: durableHistoryIds,
      read: () => this.historyFeed(main),
    }];
    for (const [id, record] of Object.entries(threads)) {
      audience.push({
        ref: threadRef(id),
        current: record.conversationId === caller,
        messageIds: durableHistoryIds,
        thread: { id, record },
        read: async () => this.historyFeed(await this.threadConversation(record)),
      });
    }
    return audience;
  }

  private async historyFeed(conversation: Conversation | undefined, digests = false) {
    if (!conversation) return { items: [] };
    const { records } = await this.feed.read(conversation);
    return { items: feedItems(records.map(subagentReportAsUser), undefined, digests), detail: (id: string) => feedDetail(records, id) };
  }

  /** True when the running turn of this conversation includes an extension input or a subagent report. */
  private async runHasNonHumanInput(id: ConversationId): Promise<boolean> {
    const conversation = await this.harness.conversation(id, context);
    if (!conversation) return false;
    return conversation.commit(async (tx) => {
      const pending = new Set((await tx.doc(LiveDoc, id)).run?.inputs ?? []);
      for (const submissionId of pending) {
        const submission = await tx.submission(submissionId);
        if (submission?.type === "continue") {
          for (const original of await fallbackOriginalInputs(tx, id, submissionId)) pending.add(original);
          continue;
        }
        const entry = submission?.entry === undefined ? undefined : await tx.entry(InputEntry, submission.entry);
        if (entry && !isHumanInput(entry.data)) return true;
      }
      return false;
    }, context);
  }

  private async sessionHistory(caller: ConversationId, args: unknown) {
    return durableSessionHistory(args, await this.historyAudience(caller));
  }
  async feedSearch(owner: string, principal: string, query: string, limit: number, threadId?: string) {
    if (!await this.mayReadFeed(owner, principal)) return { forbidden: true as const };
    const conversation = await this.feedConversation(owner, threadId);
    return { hits: conversation && query.trim() ? feedSearch((await this.feed.read(conversation)).records, query, limit) : [] };
  }

  async feedDetail(owner: string, principal: string, id: string, threadId?: string, run?: string) {
    if (!await this.mayReadFeed(owner, principal)) return { forbidden: true as const };
    const conversation = run === undefined ? await this.feedConversation(owner, threadId) : (await this.ownedRun(owner, run)).conversation;
    return { detail: await this.readFeedDetail(conversation, id) };
  }

  private async readFeedDetail(conversation: Conversation | undefined, id: string) {
    const anchor = entryId(id);
    if (!conversation || anchor === undefined) return;
    const { records } = await this.feed.read(conversation, { id: anchor, limit: 1 });
    return feedDetail(records, id);
  }

  async history(user: string, view: HistoryViewMode, limit?: number, before?: string) {
    const id = await this.mainId(user);
    const conversation = id === undefined ? undefined : await this.harness.conversation(id, context);
    return this.projectHistory(conversation, DURABLE_MAIN_SESSION_ID, view, limit, before);
  }

  /**
   * Rollback read path: the owner's Durable Main or one private thread in the legacy history shape.
   * It never checks the live Durable setting, only that the chat is the owner's, and it never creates a conversation.
   */
  async readOnlyHistory(owner: string, sessionId: string, view: HistoryViewMode, limit?: number, before?: string) {
    let conversation: Conversation | undefined;
    if (sessionId === DURABLE_MAIN_SESSION_ID) {
      conversation = await this.mainFor(owner);
    } else if (sessionId.startsWith("thread:")) {
      const thread = (await this.threadsFor(owner))[sessionId.slice("thread:".length)];
      conversation = thread && await this.threadConversation(thread);
    }
    return this.projectHistory(conversation, sessionId, view, limit, before, false);
  }

  /** One read-only row for the owner's Main and one per private thread, for the old sidebar. Chats without messages are left out. */
  async readOnlyChats(owner: string) {
    const rows: ReadOnlyChat[] = [];
    const add = (sessionId: string, title: string, items: readonly FeedItem[], createdAt?: number) => {
      const messages = items.filter(isFeedMessage);
      const first = messages.find(({ role }) => role === "user");
      if (!messages.length) return;
      rows.push({
        sessionId, title, createdAt: createdAt ?? messages[0]!.timestamp, lastActivity: messages.at(-1)!.timestamp,
        messageCount: messages.length, firstUserMessage: first?.text ?? "",
      });
    };
    const main = await this.mainFor(owner);
    if (main) add(DURABLE_MAIN_SESSION_ID, "Durable chat (read-only)", feedItems((await this.feed.read(main)).records));
    for (const [id, thread] of Object.entries(await this.threadsFor(owner))) {
      const items = feedItems((await this.feed.read(await this.threadConversation(thread))).records);
      add(threadRef(id), `${describeThread(id, thread, items).title} (Durable thread, read-only)`, items, thread.createdAt);
    }
    return rows;
  }

  private async projectHistory(
    conversation: Conversation | undefined, sessionId: string, view: HistoryViewMode, limit?: number, before?: string, live = true,
  ) {
    if (!conversation) return { messages: [], view };
    const observed = await this.feed.observe(conversation);
    const projection = await this.feed.read(conversation, undefined, observed);
    const full = projection.records.flatMap((record) => "message" in record ? [record.message] : []);
    if (!full.length) return { messages: [], view };
    const activeTurn = await this.activeTurn(conversation, observed, projection);
    const messages: (FullHistoryMessage | SimpleHistoryMessage)[] = view === "full" ? full : full.flatMap((item) => {
      if (item.role !== "user" && item.role !== "assistant") return [];
      const content = messageText(item);
      return content ? [{
        role: item.role, content, timestamp: item.timestamp,
        ...(item.role === "assistant" && item.meta?.failure ? { meta: item.meta } : {}),
      }] : [];
    });
    let page;
    try {
      page = limit === undefined ? { messages, historyOffset: 0 } : historyPage(messages, limit, before);
    } catch {
      return { error: "Invalid history cursor" as const };
    }
    return {
      ...page,
      activeContextUsage: projection.contextUsage,
      sessionId,
      view,
      isStreaming: live && activeTurn !== null,
      activeTurn: live ? activeTurn : null,
    };
  }

  async close(): Promise<void> {
    clearInterval(this.threadSweepTimer);
    await this.rooms?.close();
    await this.threadSweep;
    this.keeper.close();
    try {
      await this.containerPool.close();
      await this.harness.close(context);
    } finally {
      this.review.close();
      await this.sandbox.close();
    }
  }
}

function sharedMemoryKey(parent: ConversationId) {
  return "shared:" + parent;
}

function userMemoryKey(owner: string | undefined) {
  return owner === undefined ? undefined : "user:" + owner;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Inbound uploads are stored as `<fileId>.<ext>`; only a UUID basename is a downloadable media id. */
function uploadFileId(filePath: string): string | undefined {
  const id = path.basename(filePath, path.extname(filePath));
  return UUID.test(id) ? id : undefined;
}
