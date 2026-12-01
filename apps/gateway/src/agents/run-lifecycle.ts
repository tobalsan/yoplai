import {
  getUserFacingErrorMessage,
  runFailureMessage,
  sanitizeForStorage,
  type ContainerDeliveryContext,
  type FileAttachment,
  type RunAgentParams,
  type StreamEvent,
  type RunFailureKind,
  type WebCompletion,
} from "@yoplai/shared";
import {
  bufferPendingMessage,
  clearSessionHandle,
  enqueuePendingUserMessage,
  getSessionHandle,
  getSession,
  isStreaming,
  popAllPendingUserMessages,
  popPendingMessages,
  setSessionCurrentTurn,
  setSessionHandle,
  setSessionStreaming,
  shiftPendingUserMessage,
  type ActiveSessionSdk,
  type PendingMessage,
} from "./sessions.js";
import {
  agentEventBus,
  type AgentHistoryEvent,
  type AgentStreamEvent,
} from "./events.js";
import type {
  HistoryEvent,
  SdkAdapter,
  SdkCapabilities,
} from "../sdk/types.js";
import { isRunSettledError } from "../sdk/run-settled.js";
import { logError } from "../logging.js";
import {
  backfillFromPiSession,
  appendRunFailureNotice,
  bufferHistoryEvent,
  createTurnBuffer,
  flushTurnBuffer,
  flushUserMessage,
  markHistoryEnd,
  type TurnBuffer,
} from "../history/store.js";

const QUEUE_WAIT_MS = 500;
const QUEUE_POLL_MS = 10;
const INTERRUPT_WAIT_MS = 2000;
const INTERRUPT_POLL_MS = 50;

type LifecycleContext = {
  agentId: string;
  sessionId: string;
  sessionKey?: string;
  userId?: string;
  requesterId?: string;
  deviceTurnToken?: string;
  turnId?: string;
  source?: string;
  language?: "en" | "fr";
  slackDelivery?: ContainerDeliveryContext["slack"];
  background?: boolean;
  trace?: AgentStreamEvent["trace"];
  onEvent?: (event: StreamEvent) => void;
};

type QueuePolicy = {
  queueMode?: "queue" | "interrupt";
  capabilities?: SdkCapabilities;
  adapter?: SdkAdapter;
  deferRouting?: boolean;
  message: string;
  sender?: RunAgentParams["sender"];
  params?: RunAgentParams;
  checkAccess?: () => void;
};

type QueueDecision =
  | { handled: false }
  | { handled: true; result: { text: string; queued: true; deferred: boolean } };

export class SessionRunLifecycle {
  private currentTurn: TurnBuffer | null = null;
  private completedTurns: TurnBuffer[] = [];
  private eagerUserFlushes: Promise<void>[] = [];
  // A timed-out adapter can still finish after the live session has been reused.
  private run?: { settled: Promise<void>; resolve: () => void };
  // Run-scoped: this lifecycle accepted the user message before the adapter
  // ran (see beginUserTurn). Survives turn_end events clearing currentTurn.
  private preAcceptedRun = false;
  // Armed before each adapter.run() invocation; consumed by the adapter's
  // initial user-echo event so the pre-accepted message is not duplicated.
  private initialEchoArmed = false;
  private noticeWritten = false;
  // Canonical history position before this run's user message.
  private historyMark: Awaited<ReturnType<typeof markHistoryEnd>> | null = null;

  constructor(private readonly context: LifecycleContext) {}

  isStreaming(): boolean {
    return isStreaming(this.context.agentId, this.context.sessionId);
  }

  private ownsLiveState(): boolean {
    return !this.run || getSession(this.context.agentId, this.context.sessionId)?.settled === this.run.settled;
  }

  private publishTurn(turn: TurnBuffer | null): void {
    if (this.ownsLiveState()) setSessionCurrentTurn(this.context.agentId, this.context.sessionId, turn);
  }

  clearRunHandle(): void {
    if (this.ownsLiveState()) clearSessionHandle(this.context.agentId, this.context.sessionId);
  }

  setTraceMetadata(metadata: Record<string, unknown>): void {
    const trace = this.context.trace;
    this.context.trace = {
      ...trace,
      metadata: { ...trace?.metadata, ...metadata },
    };
  }

  emit(event: StreamEvent) {
    const sanitizedEvent = sanitizeForStorage(event);
    this.context.onEvent?.(sanitizedEvent);
    if (!this.ownsLiveState()) return;
    agentEventBus.emitStreamEvent({
      ...sanitizedEvent,
      agentId: this.context.agentId,
      sessionId: this.context.sessionId,
      sessionKey: this.context.sessionKey,
      source: this.context.source,
      trace: this.context.trace,
    } as AgentStreamEvent);
  }

  /**
   * Acknowledge a message queued behind an active run. The queued text is
   * traced as a user input of the session's active trace, while the ack
   * itself is untraced so it neither creates an input-less trace nor closes
   * the active run's trace (traces are keyed by agent+session).
   */
  emitQueuedAck(message: string, text: string, deferred = false): void {
    if (message.trim()) {
      agentEventBus.emitHistoryEvent({
        ...sanitizeForStorage({
          type: "user",
          text: message,
          timestamp: Date.now(),
        } as HistoryEvent),
        agentId: this.context.agentId,
        sessionId: this.context.sessionId,
        sessionKey: this.context.sessionKey,
        source: this.context.source,
        trace: this.context.trace,
      } as AgentHistoryEvent);
    }
    const trace = { ...this.context.trace, enabled: false };
    for (const event of [
      { type: "text", data: text },
      { type: "done", meta: { durationMs: 0, queued: true } },
    ] as StreamEvent[]) {
      if (!deferred || event.type !== "done") this.context.onEvent?.(event);
      agentEventBus.emitStreamEvent({
        ...event,
        agentId: this.context.agentId,
        sessionId: this.context.sessionId,
        sessionKey: this.context.sessionKey,
        source: this.context.source,
        trace,
      } as AgentStreamEvent);
    }
  }

  async abortActiveRun(
    adapter?: SdkAdapter,
    capabilities?: SdkCapabilities,
  ): Promise<boolean> {
    const { agentId, sessionId } = this.context;
    const session = getSession(agentId, sessionId);
    const controller = session?.abortController;
    if (!session?.isStreaming || !controller) return false;
    adapter = session.runSdk?.adapter ?? adapter;
    capabilities = session.runSdk?.capabilities ?? capabilities;
    const settled = session.settled;
    const stillStreaming = () => {
      const current = getSession(agentId, sessionId);
      return current === session && current.settled === settled && current.isStreaming;
    };

    if (capabilities?.interrupt && adapter?.abort) {
      const handle = getSessionHandle(agentId, sessionId);
      if (handle !== undefined) void this.requestAdapterAbort(adapter, handle);
    }
    controller.abort();

    await this.waitForStreamingEnd(stillStreaming);
    if (stillStreaming()) {
      this.forceClearActiveRun();
    }
    return true;
  }

  async handleJoin(policy: QueuePolicy): Promise<QueueDecision> {
    if (!this.isStreaming()) return { handled: false };

    const active = getSession(this.context.agentId, this.context.sessionId);
    const adapter = active?.runSdk?.adapter ?? policy.adapter;
    const capabilities = active?.runSdk?.capabilities ?? policy.capabilities;
    const differentTurn = active?.deviceTurnToken !== this.context.deviceTurnToken || active?.turnId !== this.context.turnId;
    const differentRequester = active?.requesterId !== this.context.requesterId;
    if (policy.queueMode === "queue" || differentRequester) {
      let deliveredToCurrentRun = false;
      if (
        capabilities?.queueWhileStreaming &&
        !policy.deferRouting &&
        adapter?.queueMessage &&
        !differentRequester &&
        !differentTurn
      ) {
        const ownerId = active?.storageOwnerId;
        const settled = active?.settled;
        const stillActive = () => {
          const current = getSession(this.context.agentId, this.context.sessionId);
          return current === active && current?.isStreaming === true && current.settled === settled;
        };
        const stillOwned = () => {
          policy.checkAccess?.();
          return getSession(this.context.agentId, this.context.sessionId)?.storageOwnerId === ownerId;
        };
        const existingHandle = await this.waitForSessionHandle(stillActive);
        if (!stillOwned() || !stillActive()) return { handled: false };
        enqueuePendingUserMessage(this.context.agentId, this.context.sessionId, policy.message, Date.now());
        if (existingHandle !== undefined) {
          try {
            await adapter.queueMessage(
              existingHandle,
              policy.message,
              this.buildDeliveryContext()
            );
            deliveredToCurrentRun = true;
          } catch (error) {
            // The run settled while we still advertised it as streaming.
            // Re-buffer so the next run picks the message up instead of
            // writing it into a runtime nothing is polling.
            if (!isRunSettledError(error)) throw error;
          }
          if (!stillOwned()) return { handled: false };
          if (!deliveredToCurrentRun && !stillActive()) return { handled: false };
        }
      }

      if (!deliveredToCurrentRun) {
        bufferPendingMessage(
          this.context.agentId,
          this.context.sessionId,
          policy.message,
          policy.sender,
          policy.params
        );
      }

      const text = deliveredToCurrentRun
        ? "Message queued into current run"
        : "Message queued for next run";
      return { handled: true, result: { text, queued: true, deferred: !deliveredToCurrentRun } };
    }

    if (policy.queueMode === "interrupt") {
      await this.abortActiveRun(policy.adapter, policy.capabilities);
    }

    return { handled: false };
  }

  beginRun(runSdk?: ActiveSessionSdk): AbortController {
    const abortController = new AbortController();
    setSessionStreaming(
      this.context.agentId,
      this.context.sessionId,
      true,
      abortController,
      this.context.background,
      { ownerId: this.context.userId ?? null }
    );
    const session = getSession(this.context.agentId, this.context.sessionId);
    if (session) {
      session.runSdk = runSdk;
      session.requesterId = this.context.requesterId;
      session.deviceTurnToken = this.context.deviceTurnToken;
      session.turnId = this.context.turnId;
      session.bufferedTurns = this.completedTurns;
      let resolve!: () => void;
      const settled = new Promise<void>((done) => { resolve = done; });
      this.run = { settled, resolve };
      session.settled = settled;
      session.resolveSettled = resolve;
    }
    return abortController;
  }

  acceptSessionHandle(
    handle: unknown,
    adapter: SdkAdapter,
    capabilities: SdkCapabilities
  ) {
    if (!this.ownsLiveState()) return;
    setSessionHandle(this.context.agentId, this.context.sessionId, handle);
    if (capabilities.queueWhileStreaming && adapter.queueMessage) {
      const queueMessage = adapter.queueMessage.bind(adapter);
      const buffered = popPendingMessages(
        this.context.agentId,
        this.context.sessionId
      );
      for (const pending of buffered) {
        const requesterId = pending.params?.requesterId ?? pending.params?.userId;
        if (requesterId !== this.context.requesterId || pending.params?.deviceTurnToken !== this.context.deviceTurnToken || pending.params?.turnId !== this.context.turnId) {
          bufferPendingMessage(this.context.agentId, this.context.sessionId, pending.message, pending.sender, pending.params);
          continue;
        }
        void this.deliverBufferedMessage(queueMessage, handle, pending);
      }
    }
  }

  private async requestAdapterAbort(adapter: SdkAdapter, handle: unknown): Promise<void> {
    try {
      await adapter.abort?.(handle);
    } catch (error) {
      logError("[agent] runtime abort hook failed", error, { agentId: this.context.agentId, sessionId: this.context.sessionId });
    }
  }

  private async deliverBufferedMessage(
    queueMessage: NonNullable<SdkAdapter["queueMessage"]>,
    handle: unknown,
    pending: PendingMessage,
  ): Promise<void> {
    try {
      await queueMessage(handle, pending.message, this.buildDeliveryContext());
    } catch (error) {
      const { agentId, sessionId, language } = this.context;
      logError("[agent] buffered message delivery failed", error, { agentId, sessionId });
      const userMessage = getUserFacingErrorMessage(error) ?? runFailureMessage("generic", language ?? "en");
      try {
        pending.params?.onEvent?.(sanitizeForStorage({ type: "error", kind: "generic", message: userMessage, userMessage }));
        await pending.params?.onDeferredResult?.({ error });
      } catch (notificationError) {
        logError("[agent] buffered message failure notification failed", notificationError, { agentId, sessionId });
      }
    }
  }

  private buildDeliveryContext(): ContainerDeliveryContext {
    return {
      source: this.context.source,
      slack: this.context.slackDelivery,
    };
  }

  acceptHistoryEvent(event: HistoryEvent): void {
    const sanitizedEvent = sanitizeForStorage(event);
    if (this.ownsLiveState()) {
      agentEventBus.emitHistoryEvent({
        ...sanitizedEvent,
        agentId: this.context.agentId,
        sessionId: this.context.sessionId,
        sessionKey: this.context.sessionKey,
        source: this.context.source,
        trace: this.context.trace,
      } as AgentHistoryEvent);
    }

    if (sanitizedEvent.type === "user") {
      this.startTurnWithUser(sanitizedEvent);
      return;
    }
    if (sanitizedEvent.type === "turn_end") {
      this.finishCurrentTurn();
      return;
    }
    const buffer = this.ensureCurrentTurn();
    bufferHistoryEvent(buffer, sanitizedEvent);
  }

  async flushTurns(answeredTurnId?: string) {
    await Promise.all(this.eagerUserFlushes);
    this.eagerUserFlushes = [];

    const buffers = this.currentTurn ? [...this.completedTurns, this.currentTurn] : this.completedTurns;
    const answered = answeredTurnId ? [...buffers].reverse().find((buffer) => buffer.assistantContent.length
      ? buffer.assistantContent.some((block) => block.type === "text" && block.text.trim())
      : buffer.assistantText.trim()) : undefined;
    for (const buffer of buffers) {
      await flushTurnBuffer(
        this.context.agentId,
        this.context.sessionId,
        buffer,
        this.context.userId,
        buffer === answered ? answeredTurnId : undefined
      );
    }
    this.completedTurns.length = 0;
    if (this.currentTurn) {
      this.currentTurn = null;
      this.publishTurn(null);
    }

    if (!this.ownsLiveState()) return;
    const pendingUsers = popAllPendingUserMessages(
      this.context.agentId,
      this.context.sessionId
    );
    for (const pending of pendingUsers) {
      const buffer = createTurnBuffer();
      bufferHistoryEvent(buffer, {
        type: "user",
        text: pending.text,
        timestamp: pending.timestamp,
      });
      await flushTurnBuffer(
        this.context.agentId,
        this.context.sessionId,
        buffer,
        this.context.userId
      );
    }
  }

  /**
   * Persist the run's failure notice. A safety refusal drops the whole run
   * from canonical history first, so the refused content cannot come back.
   */
  async writeFailureNotice(notice: { kind: RunFailureKind; text: string }): Promise<void> {
    if (this.noticeWritten) return;
    if (notice.kind === "safety_refusal") await this.discardRunHistory();
    else await this.flushTurns();
    await appendRunFailureNotice(
      this.context.agentId,
      this.context.sessionId,
      notice,
      this.context.userId
    );
    this.noticeWritten = true;
  }

  finishRun(completion?: WebCompletion) {
    if (!this.ownsLiveState()) {
      this.run?.resolve();
      return;
    }
    clearSessionHandle(this.context.agentId, this.context.sessionId);
    setSessionCurrentTurn(this.context.agentId, this.context.sessionId, null);
    setSessionStreaming(this.context.agentId, this.context.sessionId, false, undefined, false, { completion });
    const session = getSession(this.context.agentId, this.context.sessionId);
    if (session) session.bufferedTurns = undefined;
    session?.resolveSettled?.();
    if (session) session.resolveSettled = undefined;
  }

  drainPendingMessages(): PendingMessage[] {
    return this.ownsLiveState() ? popPendingMessages(this.context.agentId, this.context.sessionId) : [];
  }

  /**
   * Accept the user message into the current turn and persist it to
   * canonical history BEFORE the adapter runs, so a run that fails before
   * the model starts (model resolution, auth, etc.) still leaves the
   * message on disk. Callers must await; a rejection should abort the run
   * before the model is invoked.
   */
  async beginUserTurn(
    text: string,
    timestamp: number,
    attachments?: FileAttachment[]
  ): Promise<void> {
    const sanitized = sanitizeForStorage<Extract<HistoryEvent, { type: "user" }>>({
      type: "user",
      text,
      attachments,
      timestamp,
    });
    if (this.currentTurn) {
      // A turn is already streaming: keep queue semantics as today.
      if (this.ownsLiveState()) {
        enqueuePendingUserMessage(this.context.agentId, this.context.sessionId, sanitized.text, sanitized.timestamp);
      }
      return;
    }
    const buffer = createTurnBuffer();
    bufferHistoryEvent(buffer, sanitized);
    this.currentTurn = buffer;
    this.publishTurn(buffer);
    this.preAcceptedRun = true;
    this.initialEchoArmed = true;
    // Preserve legacy Pi-only sessions: backfill self-skips when canonical
    // history already exists, so this is a no-op after the first append.
    await backfillFromPiSession(
      this.context.agentId,
      this.context.sessionId,
      this.context.userId
    );
    this.historyMark = await markHistoryEnd(
      this.context.agentId,
      this.context.sessionId,
      this.context.userId
    );
    await flushUserMessage(
      this.context.agentId,
      this.context.sessionId,
      buffer,
      this.context.userId
    );
  }

  /**
   * Re-arm the initial user-echo suppression before each adapter.run()
   * invocation (the adapter re-emits its initial user event on every
   * invocation, e.g. thinking-level fallback retries).
   */
  rearmInitialEcho(): void {
    this.initialEchoArmed = this.preAcceptedRun;
  }

  private async discardRunHistory(): Promise<void> {
    await Promise.all(this.eagerUserFlushes);
    this.eagerUserFlushes = [];
    this.completedTurns.length = 0;
    this.currentTurn = null;
    this.publishTurn(null);
    // Follow-ups steered into this run are part of it.
    if (this.ownsLiveState()) popAllPendingUserMessages(this.context.agentId, this.context.sessionId);
    await this.historyMark?.rollback();
  }

  private startTurnWithUser(event: Extract<HistoryEvent, { type: "user" }>) {
    if (this.initialEchoArmed) {
      // Echo of the message pre-accepted in beginUserTurn: already on disk.
      this.initialEchoArmed = false;
      return;
    }
    const buffer = createTurnBuffer();
    bufferHistoryEvent(buffer, event);
    if (!this.currentTurn) {
      this.currentTurn = buffer;
      this.publishTurn(buffer);
      this.eagerUserFlushes.push(
        flushUserMessage(
          this.context.agentId,
          this.context.sessionId,
          buffer,
          this.context.userId
        )
      );
    } else if (this.ownsLiveState()) {
      enqueuePendingUserMessage(
        this.context.agentId,
        this.context.sessionId,
        event.text,
        event.timestamp
      );
    }
  }

  private ensureCurrentTurn(): TurnBuffer {
    if (!this.currentTurn) {
      const pendingUser = this.ownsLiveState()
        ? shiftPendingUserMessage(this.context.agentId, this.context.sessionId)
        : undefined;
      this.currentTurn = createTurnBuffer();
      if (pendingUser) {
        bufferHistoryEvent(this.currentTurn, {
          type: "user",
          text: pendingUser.text,
          timestamp: pendingUser.timestamp,
        });
        this.eagerUserFlushes.push(
          flushUserMessage(
            this.context.agentId,
            this.context.sessionId,
            this.currentTurn,
            this.context.userId
          )
        );
      }
      this.publishTurn(this.currentTurn);
    }
    return this.currentTurn;
  }

  private finishCurrentTurn() {
    if (this.currentTurn) {
      this.completedTurns.push(this.currentTurn);
      this.currentTurn = null;
      this.publishTurn(null);
    }
  }

  private forceClearActiveRun() {
    clearSessionHandle(this.context.agentId, this.context.sessionId);
    setSessionStreaming(this.context.agentId, this.context.sessionId, false);
  }

  private async waitForSessionHandle(stillActive: () => boolean): Promise<unknown | undefined> {
    const deadline = Date.now() + QUEUE_WAIT_MS;
    while (stillActive() && Date.now() < deadline) {
      const handle = getSessionHandle(
        this.context.agentId,
        this.context.sessionId
      );
      if (handle !== undefined) return handle;
      await new Promise((resolve) => setTimeout(resolve, QUEUE_POLL_MS));
    }
    return undefined;
  }

  private async waitForStreamingEnd(stillStreaming: () => boolean): Promise<void> {
    const deadline = Date.now() + INTERRUPT_WAIT_MS;
    while (Date.now() < deadline && stillStreaming()) {
      await new Promise((resolve) => setTimeout(resolve, INTERRUPT_POLL_MS));
    }
  }
}
