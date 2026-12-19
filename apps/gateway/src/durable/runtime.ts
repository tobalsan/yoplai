import { addAbortListener } from "node:events";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { assertCliRuntimeRun, readCliRuntimesMode } from "../agent-management/cli-runtimes.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import {
  createAssistantMessageEventStream, getCurrentSystemPrompt,
  type Api, type AssistantMessage, type AssistantMessageEventStream, type Model, type TranscriptContext,
} from "@earendil-works/pi-ai-durable";
import type { Models } from "@earendil-works/pi-ai-durable/models";
import { defineDoc, InboxDoc, LiveDoc, type Conversation, type ConversationId, type EntryId, type Harness, type TaskId } from "@earendil-works/pi-durable";
import { getUserFacingErrorMessage, UserFacingError, type AgentConfig, type RuntimeImage, type RuntimeSteerImage, type StreamEvent } from "@mage/shared";
import { resolveWorkspaceDir } from "../config/index.js";
import { getExtensionRuntime } from "../extensions/registry.js";
import { oneLine } from "../history/condense.js";
import { logWarn } from "../logging.js";
import { openRuntimeTools } from "../runtime-tools/server.js";
import { validateAgentRuntime } from "../sdk/runtime-features.js";
import { inputsFromRequester, isHumanInput } from "./requester.js";
import { rememberRuntimeFailure } from "./runtime-failure.js";
import { INPUT_CEILING_TOKENS } from "./compaction.js";
import { FailureNoteEntry, InputEntry, isRuntimeText, ReviewDoc, RUNTIME_API, RuntimeStoppedEntry, RuntimeToolsEntry, SessionRenewedEntry, type RuntimeRow, type RuntimeTextView, type RuntimeToolView, type StoredInput } from "./state.js";
import type { createDurableTools } from "./tools.js";

const alreadyDispatched = "The runtime request was already dispatched.";
const context = BACKGROUND_CONTEXT;

/** The CLI session a Durable conversation is using: its runtime, first input and estimated size in tokens. */
type CliSession = { runtime: string; since: EntryId; tokens: number };

// Durable stores persist these identifiers across upgrades.
export const RuntimeDoc = defineDoc<{ dispatched?: EntryId; dispatchedTask?: TaskId; session?: CliSession; sessionMeta: Record<string, JsonValue> }>({
  kind: "yoplai.runtime",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ sessionMeta: {} }),
  checkpointWhen: (_state, _ops, { deltasSinceBase }) => deltasSinceBase >= 100,
});

export type RuntimeLiveTools = {
  task?: TaskId;
  calls: ReadonlyMap<string, RuntimeToolView>;
  progress: ReadonlyMap<string, string>;
};

export type RuntimeConversation = (sessionId: string | undefined) => Promise<
  Pick<Awaited<ReturnType<ReturnType<typeof createDurableTools>["authority"]>>, "agent" | "config" | "principal"> & {
    conversation: Conversation;
    harness: Harness;
    forkedAt?: EntryId;
    /** Main and personal threads carry their CLI session across renewals and runtime switches. */
    renewable: boolean;
    /** Whether a renewal leaves a notice in the conversation's own feed. Shared room feeds show none. */
    seam: boolean;
    /** Earlier conversation (Memory and messages before `before`) to open a new CLI session with. */
    handoff: (before: EntryId) => Promise<{ text: string; indexed: number }>;
    captureToolViews: boolean;
    onTraceClassified?: () => void;
    env: Record<string, string | undefined>;
    tools: ReturnType<typeof createDurableTools>;
    registerLiveTools: (state: RuntimeLiveTools) => { refresh(): void; close(): void };
  }
>;

export function runtimeModel(agent: AgentConfig, sdk: string): Model<Api> {
  const id = agent.model.model;
  return {
    id, name: id, api: RUNTIME_API, provider: sdk, baseUrl: "", reasoning: true,
    input: ["text", "image"], contextWindow: 32_000, maxTokens: 4_000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

export async function preventRuntimeReplay(harness: Harness, id: ConversationId) {
  // A recovered generation can see Pi settings if the agent switched SDKs while it was interrupted.
  const dispatchedTask = (await harness.snapshot(RuntimeDoc, id, context))?.dispatchedTask;
  if (dispatchedTask !== undefined && dispatchedTask === (await harness.snapshot(LiveDoc, id, context))?.run?.taskId) {
    throw new Error(alreadyDispatched);
  }
}

type Session = { runtime: string; promptTokens: number; seam: boolean };
const SEED_HEADER = "Earlier conversation follows, because this session is new. Bracketed ids can be opened with session_history read, around: <id>.";

async function consumeInputs(conversation: Conversation, transcript: TranscriptContext, forkedAt?: EntryId, session?: Session) {
  const messages = transcript.messages.filter((message) => message.role === "user");
  const { entries, contributions } = await conversation.context(context);
  return conversation.commit(async (tx) => {
    const doc = await tx.doc(RuntimeDoc, conversation.id);
    const task = (await tx.doc(LiveDoc, conversation.id)).run?.taskId;
    if (task !== undefined) {
      if (doc.dispatchedTask === task) throw new Error(alreadyDispatched);
      doc.dispatchedTask = task;
    }
    const boundary = Math.max(doc.dispatched ?? 0, forkedAt ?? 0);
    const firstDispatch = doc.dispatched === undefined;
    const previousTurn = entries.reduce((last, entry, index) => {
      const wasHandled = (firstDispatch && entry.kind === FailureNoteEntry.kind) ||
        entry.model?.some((message) => message.role === "assistant" && (firstDispatch || message.api !== RUNTIME_API));
      return wasHandled ? index : last;
    }, -1);
    let userIndex = 0;
    let first: EntryId | undefined;
    const input: string[] = [];
    const images: RuntimeImage[] = [];
    // Model-visible writes are queued while the generation is in flight.
    // Review can replace a message's text, so pair placed entries with the pinned request in user order.
    entries: for (const [index, entry] of entries.entries()) {
      for (const contribution of contributions[index]) {
        if (contribution.role !== "user") continue;
        const message = messages[userIndex++];
        if (!message) break entries;
        if (index <= previousTurn || entry.id <= boundary) continue;
        input.push(typeof message.content === "string" ? message.content :
          message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n"));
        if (typeof message.content !== "string") {
          for (const block of message.content) {
            if (block.type === "image") images.push({ type: block.type, mimeType: block.mimeType, data: block.data });
          }
        }
        if (doc.dispatched === undefined || entry.id > doc.dispatched) doc.dispatched = entry.id;
        first ??= entry.id;
      }
    }
    let seedBefore: EntryId | undefined;
    let renewedAt: EntryId | undefined;
    if (session && first !== undefined) {
      const fresh = { runtime: session.runtime, since: first, tokens: session.promptTokens };
      const answered = entries.some((entry) => entry.id < first! && entry.id > (forkedAt ?? 0) &&
        entry.model?.some((message) => message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted"));
      const prefix = JSON.stringify([session.runtime]).slice(0, -1) + ",";
      const handles = () => Object.keys(doc.sessionMeta).filter((key) => key.startsWith(prefix));
      const forget = () => { for (const key of handles()) delete doc.sessionMeta[key]; };
      const current = doc.session;
      if (!current) {
        if (!answered) doc.session = fresh;
        else if (handles().length) {
          doc.session = { ...fresh, tokens: 0 };
        } else {
          seedBefore = first;
          doc.session = fresh;
        }
      } else if (current.runtime !== session.runtime) {
        forget();
        seedBefore = first;
        doc.session = fresh;
      } else if (current.tokens >= INPUT_CEILING_TOKENS) {
        forget();
        seedBefore = first;
        doc.session = fresh;
        renewedAt = first;
      }
    }
    return { input: input.join("\n\n"), images, task, seedBefore, renewedAt: session?.seam ? renewedAt : undefined };
  }, context);
}

const STEERING_POLL_MS = 100;

function watchRuntimeInbox(
  conversation: Conversation, harness: Harness, task: TaskId, signal: AbortSignal,
  steer: (text: string, images?: RuntimeSteerImage[]) => Promise<"accepted" | "rejected">, count: (chars: number) => void,
) {
  const id = conversation.id;
  const closed = new AbortController();
  const stopped = AbortSignal.any([signal, closed.signal]);
  let awaitingAcceptance = false;
  let finished = false;
  let placing: Promise<boolean> | undefined;
  async function poll() {
    while (!stopped.aborted) {
      // InboxDoc keeps items in ascending ID order.
      const head = (await harness.snapshot(InboxDoc, id, context))?.items[0];
      if (head?.mode === "steer" && head.entry?.kind === InputEntry.kind) {
        const { entry, content } = head;
        const data = entry.data as StoredInput;
        if (isHumanInput(data) && (typeof content === "string" ||
            content.every((block) => block.type === "text" || block.type === "image"))) {
          const eligible = await conversation.commit(async (tx) => {
            const { run } = await tx.doc(LiveDoc, id);
            const inbox = await tx.doc(InboxDoc, id);
            return run?.taskId === task && !run.afterRun && inbox.items[0]?.id === head.id &&
              await inputsFromRequester(tx, id, run.inputs, data);
          }, context);
          if (stopped.aborted) return;
          if (eligible) {
            const text = typeof content === "string" ? content
              : content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
            const images = typeof content === "string" ? undefined
              : content.filter((block) => block.type === "image").map((block) => ({ ...block }));
            awaitingAcceptance = true;
            try {
              if (await steer(text, images?.length ? images : undefined) !== "accepted") return;
            } catch {
              return;
            } finally {
              awaitingAcceptance = false;
            }
            if (signal.aborted || finished) {
              logWarn("Durable runtime accepted a steer after the turn closed", { conversationId: id, submissionId: head.id });
              return;
            }
            count(text.length);
            placing = conversation.commit(async (tx) => {
              const { run } = await tx.doc(LiveDoc, id);
              const inbox = await tx.doc(InboxDoc, id);
              if (signal.aborted || run?.taskId !== task || run.afterRun || inbox.items[0]?.id !== head.id ||
                  (await tx.submission(head.id))?.status !== "queued") return false;
              const doc = await tx.doc(RuntimeDoc, id);
              signal.throwIfAborted();
              const placed = await tx.appendEntry(id, {
                ...entry, model: [{ role: "user", content, timestamp: Date.now() }],
              });
              signal.throwIfAborted();
              inbox.items.shift();
              tx.placeSubmission(head.id, placed.id);
              run.inputs.push(head.id);
              if (doc.dispatched === undefined || doc.dispatched < placed.id) doc.dispatched = placed.id;
              return true;
            }, context).catch(() => false);
            const placed = await placing;
            placing = undefined;
            if (!placed) {
              logWarn("Durable runtime could not place an accepted steer", { conversationId: id, submissionId: head.id });
              return;
            }
            continue;
          }
        }
      }
      await delay(STEERING_POLL_MS, undefined, { signal: stopped });
    }
  }
  void poll().catch(() => {
    if (!stopped.aborted) logWarn("Durable runtime inbox watch failed", { conversationId: id });
  });
  return async () => {
    closed.abort();
    // An acknowledgement and the answer can resolve in the same tick.
    // Drain those acknowledgements without waiting for a stalled hook.
    if (awaitingAcceptance && !signal.aborted) await setImmediate();
    finished = true;
    await placing;
  };
}

type ToolArguments = Extract<AssistantMessage["content"][number], { type: "toolCall" }>["arguments"];
const ARGUMENT_LIMIT = 2_000;
const TRACE_VISIBILITY_GRACE_MS = 500;

/** Native arguments can carry whole files; the trace keeps the start of each string. */
function capStrings(value: string): string;
function capStrings(value: JsonValue): JsonValue;
function capStrings(value: JsonValue): JsonValue {
  if (typeof value === "string") return value.length > ARGUMENT_LIMIT ? value.slice(0, ARGUMENT_LIMIT) + "…" : value;
  if (Array.isArray(value)) return value.map(capStrings);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, capStrings(item)]));
  return value;
}

export function streamRuntime(
  model: Model<Api>,
  transcript: TranscriptContext,
  options: Parameters<Models["streamSimple"]>[2],
  resolveConversation: RuntimeConversation,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const signal = options?.signal ?? new AbortController().signal;
  const message: AssistantMessage = {
    role: "assistant", api: RUNTIME_API, provider: model.provider, model: model.id, content: [],
    stopReason: "stop", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...model.cost, total: 0 } },
  };
  stream.push({ type: "start", partial: message });

  void (async () => {
    let saveStopped: (() => Promise<void>) | undefined;
    let cleanupRuntime: (() => void) | undefined;
    let closeSteering: ReturnType<typeof watchRuntimeInbox> | undefined;
    let runtimeRunning = false;
    let length = false;
    // What the CLI saw this turn, to size its session. A runtime-reported `usage` replaces the estimate.
    let seenChars = 0;
    let streamedChars = 0;
    let reportedTokens: number | undefined;
    const countedCalls = new Set<string>();
    const countedResults = new Set<string>();
    let sized: { conversation: Conversation; runtime: string } | undefined;
    const rows: RuntimeRow[] = [];
    // The narration row behind each streamed text block.
    const textRows = new Map<object, RuntimeTextView>();
    let splitBlock = false;
    let thought: { block: { type: "thinking"; thinking: string; startedAt: number; endedAt?: number }; at: number } | undefined;
    function closeThought() {
      if (!thought) return;
      thought.block.endedAt = thought.at;
      thought = undefined;
    }
    function append(type: "text" | "thinking", delta: string, at: number) {
      if (!delta) return;
      const previous = splitBlock ? undefined : message.content.at(-1);
      splitBlock = false;
      if (type === "text") {
        closeThought();
        // Even a dropped tool call separates narration from the next text block.
        const last = previous;
        const contentIndex = last?.type === "text" ? message.content.length - 1 : message.content.length;
        if (last?.type === "text") {
          last.text += delta;
          textRows.get(last)!.text += delta;
        } else {
          const block = { type: "text" as const, text: delta };
          const row: RuntimeTextView = { type: "text", text: delta, afterThinking: message.content.filter((item) => item.type === "thinking").length };
          message.content.push(block);
          textRows.set(block, row);
          rows.push(row);
        }
        stream.push({ type: "text_delta", contentIndex, delta, partial: message });
        return;
      }
      const contentIndex = previous?.type === "thinking" ? message.content.length - 1 : message.content.length;
      if (thought && previous === thought.block) {
        thought.block.thinking += delta;
        thought.at = at;
      } else {
        closeThought();
        const block = { type, thinking: delta, startedAt: at };
        thought = { block, at };
        message.content.push(block);
      }
      stream.push({ type: "thinking_delta", contentIndex, delta, partial: message });
    }
    function dropLiveCalls() {
      message.content = message.content.filter((block) => block.type !== "toolCall");
    }
    try {
      const { agent, principal, config, conversation, harness, forkedAt, renewable, seam, handoff, captureToolViews, tools, env, registerLiveTools, onTraceClassified } = await resolveConversation(options?.sessionId);
      const calls = new Map<string, RuntimeToolView>();
      const progress = new Map<string, string>();
      function countEvent(event: StreamEvent) {
        switch (event.type) {
          case "text": streamedChars += event.data.length; break;
          case "thinking": seenChars += event.data.length; break;
          case "tool_call":
            if (!countedCalls.has(event.id)) {
              countedCalls.add(event.id);
              seenChars += JSON.stringify(event.arguments ?? {}).length;
            }
            break;
          case "tool_result":
            if (!countedResults.has(event.id)) {
              countedResults.add(event.id);
              seenChars += event.content.length;
            }
            break;
        }
      }
      function onEvent(event: StreamEvent, at: number) {
        if (signal.aborted) return;
        switch (event.type) {
          case "text":
          case "thinking":
            append(event.type, event.data, at);
            break;
          case "tool_call": {
            closeThought();
            const args = capStrings(copyJson(event.arguments ?? {}, { omitUndefinedProperties: true }));
            const afterThinking = message.content.filter((block) => block.type === "thinking").length;
            const row: RuntimeToolView = {
              id: event.id, name: event.name, arguments: args, timestamp: at, afterThinking,
              ...(event.parentToolCallId !== undefined && { parentToolCallId: event.parentToolCallId }),
            };
            calls.set(event.id, row);
            rows.push(row);
            // Partial blocks show the call live. A runtime turn ends with `stop`, so Durable never runs them.
            const contentIndex = message.content.length;
            const toolCall = { type: "toolCall" as const, id: event.id, name: event.name, arguments: args as ToolArguments };
            message.content.push(toolCall);
            stream.push({ type: "toolcall_start", contentIndex, partial: message });
            stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
            break;
          }
          case "tool_result": {
            const row = calls.get(event.id);
            calls.delete(event.id);
            progress.delete(event.id);
            if (!row) break;
            row.isError = event.isError;
            row.endedAt = at;
            if (event.content) row.outputPreview = capStrings(event.content);
            if (captureToolViews && event.view && !event.isError && row.parentToolCallId === undefined) row.view = event.view;
            liveTools.refresh();
            break;
          }
          case "progress":
            break;
        }
      }
      const runtimeId = getExtensionRuntime().getAgentRuntimes().get(model.provider)?.runtime.id ?? model.provider;
      const consumed = await consumeInputs(conversation, transcript, forkedAt,
        renewable ? { runtime: runtimeId, promptTokens: Math.ceil(getCurrentSystemPrompt(transcript.messages).length / 4), seam } : undefined);
      if (renewable) sized = { conversation, runtime: runtimeId };
      signal.throwIfAborted();
      let input = consumed.input;
      if (consumed.seedBefore !== undefined) {
        const seed = await handoff(consumed.seedBefore);
        if (seed.text) input = `${SEED_HEADER}\n\n${seed.text}\n\n${input}`;
        // The seam records how many older requests the seed indexed, so it follows the seed.
        if (consumed.renewedAt !== undefined) {
          const firstKept = consumed.renewedAt;
          await conversation.commit((tx) => tx.appendEntry(conversation.id, {
            kind: SessionRenewedEntry.kind, data: { firstKept, timestamp: Date.now(), indexed: seed.indexed },
          }), context);
        }
      }
      seenChars += input.length;
      if (agent.sdk !== model.provider) throw new Error("Agent runtime selection changed during dispatch.");
      const entry = getExtensionRuntime().getAgentRuntimes().get(agent.sdk);
      const validation = validateAgentRuntime(agent, entry, config.extensions?.multiUser?.enabled === true, readCliRuntimesMode(config).mode !== "off");
      if (!entry || !validation.valid) throw new UserFacingError(validation.errors.join("\n"));
      await assertCliRuntimeRun(agent, principal, config);
      const { runtime } = entry;
      let handle: unknown;
      let hasHandle = false;
      const steer = runtime.capabilities.steering === true ? runtime.steer?.bind(runtime) : undefined;
      const abort = async () => {
        if (!hasHandle) return;
        try {
          await runtime.abort?.(handle);
        } catch (error) {
          logWarn("Durable runtime abort failed", { agentId: agent.id, sdk: runtime.id, error });
        }
      };
      let visibility: "pending" | "ready" | "unavailable" = "pending";
      let publishingClosed = false;
      async function recordVisibility(deadline: AbortSignal) {
        const hidden = await bridge.hiddenNames();
        deadline.throwIfAborted();
        if (hidden.length && consumed.task !== undefined) {
          const task = consumed.task;
          await conversation.commit(async (tx) => {
            const decision = (await tx.doc(ReviewDoc, conversation.id)).byTask[task];
            deadline.throwIfAborted();
            if (decision) decision.hiddenTools = [...new Set([...(decision.hiddenTools ?? []), ...hidden])];
          }, context);
        }
      }
      // Keep arrival order while classifying tools, but never let a stalled catalog hold up the reply.
      let queued: { event: StreamEvent; at: number }[] | undefined;
      let pendingEvents: Promise<void> | undefined;
      async function drain() {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(TRACE_VISIBILITY_GRACE_MS)]);
        let listener: Disposable | undefined;
        const expired = new Promise<false>((resolve) => { listener = addAbortListener(deadline, () => resolve(false)); });
        try {
          const ready = await Promise.race([recordVisibility(deadline).then(() => !deadline.aborted, () => false), expired]);
          visibility = ready ? "ready" : "unavailable";
          const events = queued;
          queued = undefined;
          for (const { event, at } of events ?? []) emitClassified(event, at);
          if (ready) onTraceClassified?.();
        } finally {
          listener?.[Symbol.dispose]();
        }
      }
      function isToolEvent(event: StreamEvent) {
        return event.type === "tool_call" || event.type === "tool_result";
      }
      function emitClassified(event: StreamEvent, at: number) {
        if (visibility === "unavailable" && isToolEvent(event)) {
          if (event.type === "tool_call") {
            closeThought();
            splitBlock = true;
          }
        } else onEvent(event, at);
      }
      function publish(event: StreamEvent) {
        if (publishingClosed || signal.aborted) return;
        const at = Date.now();
        countEvent(event);
        if (queued) { queued.push({ event, at }); return; }
        if (visibility !== "pending" || !isToolEvent(event)) { emitClassified(event, at); return; }
        queued = [{ event, at }];
        pendingEvents = drain();
        void pendingEvents.catch(() => { /* Event processing failures are handled after the runtime returns. */ });
      }
      const liveTools = registerLiveTools({ task: consumed.task, calls, progress });
      const stopLiveTools = addAbortListener(signal, liveTools.close);
      const bridge = openRuntimeTools(
        signal,
        () => tools.runtimeTools(conversation.id, (id, { label }) => {
          if (publishingClosed || signal.aborted || countedResults.has(id)) return;
          const text = [...oneLine(label)].slice(0, 100).join("");
          if (progress.get(id) === text) return;
          progress.set(id, text);
          if (calls.has(id)) liveTools.refresh();
        }),
        (event) => {
          const { phase, id, name, view } = event;
          if (phase === "call") {
            publish({ type: "tool_call", id, name, arguments: event.arguments, view });
          } else {
            const content = event.content.flatMap((block) =>
              block && typeof block === "object" && "type" in block && block.type === "text" &&
              "text" in block && typeof block.text === "string" ? [block.text] : [],
            ).join("\n");
            publish({ type: "tool_result", id, name, content, isError: event.isError, view });
          }
        },
      );
      signal.addEventListener("abort", abort, { once: true });
      const closeRuntime = () => {
        cleanupRuntime = undefined;
        publishingClosed = true;
        queued = undefined;
        stopLiveTools[Symbol.dispose]();
        liveTools.close();
        bridge.close();
        signal.removeEventListener("abort", abort);
      };
      cleanupRuntime = closeRuntime;
      saveStopped = async () => {
        publishingClosed = true;
        await pendingEvents;
        cleanupRuntime?.();
        if (!rows.length || consumed.task === undefined) return;
        const task = consumed.task;
        const kept = rows.map((row) => isRuntimeText(row) || row.endedAt !== undefined ? row : { ...row, interrupted: true as const });
        await conversation.commit((tx) => tx.appendEntry(conversation.id, {
          kind: RuntimeStoppedEntry.kind, data: { task, timestamp: message.timestamp, provider: model.provider, model: model.id, rows: kept },
        }), context);
      };
      runtimeRunning = true;
      const result = await runtime.run({
        agentId: agent.id, agent, model: { ...agent.model, provider: agent.model.provider ?? model.provider }, message: input,
        images: consumed.images.length ? consumed.images : undefined,
        sessionId: principal.sessionId, sessionOwnerId: principal.sessionOwnerId, userId: principal.userId,
        background: principal.background, thinkLevel: options?.reasoning, abortSignal: signal,
        workspaceDir: resolveWorkspaceDir(agent.workspaceDir ?? agent.workspace), env,
        host: {
          sessionMeta: {
            async read(key) {
              const state = await harness.snapshot(RuntimeDoc, conversation.id, context);
              return structuredClone(state?.sessionMeta[JSON.stringify([runtime.id, key])]);
            },
            async write(key, value) {
              await conversation.commit(async (tx) => {
                const state = await tx.doc(RuntimeDoc, conversation.id);
                const storageKey = JSON.stringify([runtime.id, key]);
                if (value === undefined) delete state.sessionMeta[storageKey];
                else state.sessionMeta[storageKey] = copyJson(value, { omitUndefinedProperties: true });
              }, context);
            },
          },
          async systemPrompt() {
            const base = getCurrentSystemPrompt(transcript.messages);
            const summary = await bridge.summary();
            return { text: summary ? `${base}\n\n${summary}` : base };
          },
          async normalizeAttachments(list) { return list; },
          mcp: bridge.mcp,
        },
        onSessionHandle(value) {
          handle = value;
          hasHandle = true;
          if (signal.aborted) void abort();
          else if (steer && consumed.task !== undefined && runtimeRunning && !closeSteering) {
            closeSteering = watchRuntimeInbox(conversation, harness, consumed.task, signal,
              (text, images) => steer(handle, text, images), (chars) => { seenChars += chars; });
          }
        },
        onEvent: publish,
        onHistoryEvent(event) {
          if (event.type !== "meta") return;
          if (event.stopReason === "length" || event.stopReason === "max_tokens") length = true;
          if (event.usage) {
            const { input, output, cacheRead = 0, cacheWrite = 0, totalTokens, cost } = event.usage;
            reportedTokens = input + cacheRead + cacheWrite;
            message.usage = {
              input, output, cacheRead, cacheWrite, totalTokens,
              cost: { ...message.usage.cost, ...cost },
            };
          }
        },
      });
      runtimeRunning = false;
      if (closeSteering) await closeSteering();
      closeSteering = undefined;
      publishingClosed = true;
      if (signal.aborted || result.aborted) {
        message.stopReason = "aborted";
      } else {
        await pendingEvents;
        closeRuntime();
        signal.throwIfAborted();
        // The final reply is the one stored text block; earlier narration becomes ordered rows.
        const last = message.content.at(-1);
        const trailing = !splitBlock && last?.type === "text" ? textRows.get(last) : undefined;
        dropLiveCalls();
        const kept = result.text ? rows.filter((row) => row !== trailing) : rows.filter((row) => !isRuntimeText(row));
        message.content = message.content.filter((block) => block.type !== "text");
        if (result.text) message.content.push({ type: "text", text: result.text });
        if (kept.length) {
          // Delivery and forks can only see entries through the assistant answer.
          await conversation.commit((tx) => {
            signal.throwIfAborted();
            return tx.appendEntry(conversation.id, { kind: RuntimeToolsEntry.kind, data: kept });
          }, context);
          signal.throwIfAborted();
        }
        message.stopReason = length ? "length" : "stop";
        streamedChars = Math.max(streamedChars, result.text.length);
      }
    } catch (error) {
      message.stopReason = signal.aborted ? "aborted" : "error";
      if (!signal.aborted) {
        const userMessage = getUserFacingErrorMessage(error);
        if (userMessage !== undefined) message.errorMessage = rememberRuntimeFailure(userMessage);
        else {
          logWarn("Durable runtime failed", { provider: model.provider, error: error instanceof Error ? error.message : String(error) });
          message.errorMessage = "The runtime request failed.";
        }
      }
    } finally {
      runtimeRunning = false;
      if (closeSteering) await closeSteering();
      try {
        if (signal.aborted || message.stopReason === "aborted") {
          message.stopReason = "aborted";
          await saveStopped?.();
        }
      } catch (error) {
        logWarn("Durable runtime stopped trace not recorded", { provider: model.provider, error: String(error) });
      } finally {
        cleanupRuntime?.();
      }
    }
    if (sized) {
      const { conversation, runtime } = sized;
      // The CLI context grew even when the turn was aborted or failed.
      const added = Math.ceil((seenChars + streamedChars) / 4);
      await conversation.commit(async (tx) => {
        const doc = await tx.doc(RuntimeDoc, conversation.id);
        if (doc.session?.runtime === runtime) doc.session.tokens = reportedTokens ?? doc.session.tokens + added;
      }, context).catch((error: unknown) => logWarn("Durable runtime session size not recorded", { error: String(error) }));
    }
    closeThought();
    dropLiveCalls();
    if (message.stopReason === "aborted" || message.stopReason === "error") {
      stream.push({ type: "error", reason: message.stopReason, error: message });
    } else {
      stream.push({ type: "done", reason: message.stopReason, message });
    }
    stream.end(message);
  })();
  return stream;
}
