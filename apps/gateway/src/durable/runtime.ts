import { assertCliRuntimeRun, readCliRuntimesMode } from "../agent-management/cli-runtimes.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import {
  createAssistantMessageEventStream, getCurrentSystemPrompt,
  type Api, type AssistantMessage, type AssistantMessageEventStream, type Model, type TranscriptContext,
} from "@earendil-works/pi-ai-durable";
import type { Models } from "@earendil-works/pi-ai-durable/models";
import { defineDoc, LiveDoc, type Conversation, type ConversationId, type EntryId, type Harness, type TaskId } from "@earendil-works/pi-durable";
import { getUserFacingErrorMessage, UserFacingError, type AgentConfig, type StreamEvent } from "@yoplai/shared";
import { resolveWorkspaceDir } from "../config/index.js";
import { getExtensionRuntime } from "../extensions/registry.js";
import { oneLine } from "../history/condense.js";
import { logWarn } from "../logging.js";
import { openRuntimeTools } from "../runtime-tools/server.js";
import { validateAgentRuntime } from "../sdk/runtime-features.js";
import { rememberRuntimeFailure } from "./runtime-failure.js";
import { FailureNoteEntry, RUNTIME_API, RuntimeToolsEntry, type RuntimeToolView } from "./state.js";
import type { createDurableTools } from "./tools.js";

const alreadyDispatched = "The runtime request was already dispatched.";
const context = BACKGROUND_CONTEXT;

const RuntimeDoc = defineDoc<{ dispatched?: EntryId; dispatchedTask?: TaskId; sessionMeta: Record<string, JsonValue> }>({
  kind: "yoplai.runtime",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ sessionMeta: {} }),
  checkpointWhen: (_state, _ops, { deltasSinceBase }) => deltasSinceBase >= 100,
});

export type RuntimeConversation = (sessionId: string | undefined) => Promise<
  Pick<Awaited<ReturnType<ReturnType<typeof createDurableTools>["authority"]>>, "agent" | "config" | "principal"> & {
    conversation: Conversation;
    harness: Harness;
    forkedAt?: EntryId;
    captureToolViews: boolean;
    env: Record<string, string | undefined>;
    tools: ReturnType<typeof createDurableTools>;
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

async function consumeInputs(conversation: Conversation, transcript: TranscriptContext, forkedAt?: EntryId) {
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
    const input: string[] = [];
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
        if (doc.dispatched === undefined || entry.id > doc.dispatched) doc.dispatched = entry.id;
      }
    }
    return input.join("\n\n");
  }, context);
}

type ToolArguments = Extract<AssistantMessage["content"][number], { type: "toolCall" }>["arguments"];
const ARGUMENT_LIMIT = 2_000;

/** Native arguments can carry whole files; the trace keeps the start of each string. */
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
    let cleanupRuntime: (() => void) | undefined;
    let length = false;
    const text = { type: "text" as const, text: "" };
    let textIndex: number | undefined;
    function append(type: "text" | "thinking", delta: string) {
      if (!delta) return;
      if (type === "text") {
        // Durable's feed joins separate text blocks with newlines.
        if (textIndex === undefined) {
          textIndex = message.content.length;
          message.content.push(text);
        }
        text.text += delta;
        stream.push({ type: "text_delta", contentIndex: textIndex, delta, partial: message });
        return;
      }
      const previous = message.content.at(-1);
      const contentIndex = previous?.type === "thinking" ? message.content.length - 1 : message.content.length;
      if (previous?.type === "thinking") previous.thinking += delta;
      else message.content.push({ type, thinking: delta });
      stream.push({ type: "thinking_delta", contentIndex, delta, partial: message });
    }
    function progressActivity(label: string) {
      const previous = message.content.at(-1);
      const newline = previous?.type === "thinking" && !previous.thinking.endsWith("\n") ? "\n" : "";
      append("thinking", newline + "Progress: " + oneLine(label).slice(0, 100) + "\n");
    }
    function dropLiveCalls() {
      message.content = message.content.filter((block) => block.type !== "toolCall");
    }
    try {
      const { agent, principal, config, conversation, harness, forkedAt, captureToolViews, tools, env } = await resolveConversation(options?.sessionId);
      const calls = new Map<string, RuntimeToolView>();
      const rows: RuntimeToolView[] = [];
      function onEvent(event: StreamEvent) {
        if (signal.aborted) return;
        switch (event.type) {
          case "text":
          case "thinking":
            append(event.type, event.data);
            break;
          case "tool_call": {
            const args = capStrings(copyJson(event.arguments ?? {}, { omitUndefinedProperties: true }));
            const afterThinking = message.content.filter((block) => block.type === "thinking").length;
            const row: RuntimeToolView = {
              id: event.id, name: event.name, arguments: args, timestamp: Date.now(), afterThinking,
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
            if (!row) break;
            row.isError = event.isError;
            if (captureToolViews && event.view && !event.isError && row.parentToolCallId === undefined) row.view = event.view;
            break;
          }
          case "progress":
            progressActivity(event.label);
            break;
        }
      }
      const input = await consumeInputs(conversation, transcript, forkedAt);
      signal.throwIfAborted();
      if (agent.sdk !== model.provider) throw new Error("Agent runtime selection changed during dispatch.");
      const entry = getExtensionRuntime().getAgentRuntimes().get(agent.sdk);
      const validation = validateAgentRuntime(agent, entry, config.extensions?.multiUser?.enabled === true, readCliRuntimesMode(config).mode !== "off");
      if (!entry || !validation.valid) throw new UserFacingError(validation.errors.join("\n"));
      await assertCliRuntimeRun(agent, principal, config);
      const { runtime } = entry;
      let handle: unknown;
      let hasHandle = false;
      const abort = async () => {
        if (!hasHandle) return;
        try {
          await runtime.abort?.(handle);
        } catch (error) {
          logWarn("Durable runtime abort failed", { agentId: agent.id, sdk: runtime.id, error });
        }
      };
      const bridge = openRuntimeTools(
        signal,
        () => tools.runtimeTools(conversation.id, (event) => onEvent({ type: "progress", ...event })),
        (event) => {
          const { phase, id, name, view } = event;
          if (phase === "call") {
            onEvent({ type: "tool_call", id, name, arguments: event.arguments, view });
          } else {
            const content = event.content.flatMap((block) =>
              block && typeof block === "object" && "type" in block && block.type === "text" &&
              "text" in block && typeof block.text === "string" ? [block.text] : [],
            ).join("\n");
            onEvent({ type: "tool_result", id, name, content, isError: event.isError, view });
          }
        },
      );
      signal.addEventListener("abort", abort, { once: true });
      cleanupRuntime = () => {
        bridge.close();
        signal.removeEventListener("abort", abort);
      };
      const result = await runtime.run({
        agentId: agent.id, agent, model: { ...agent.model, provider: agent.model.provider ?? model.provider }, message: input,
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
        },
        onEvent,
        onHistoryEvent(event) {
          if (event.type !== "meta") return;
          if (event.stopReason === "length" || event.stopReason === "max_tokens") length = true;
          if (event.usage) {
            const { input, output, cacheRead = 0, cacheWrite = 0, totalTokens, cost } = event.usage;
            message.usage = {
              input, output, cacheRead, cacheWrite, totalTokens,
              cost: { ...message.usage.cost, ...cost },
            };
          }
        },
      });
      cleanupRuntime();
      cleanupRuntime = undefined;
      if (signal.aborted || result.aborted) {
        message.stopReason = "aborted";
      } else {
        if (rows.length) {
          // Delivery and forks can only see entries through the assistant answer.
          await conversation.commit((tx) => {
            signal.throwIfAborted();
            return tx.appendEntry(conversation.id, { kind: RuntimeToolsEntry.kind, data: rows });
          }, context);
          signal.throwIfAborted();
        }
        message.stopReason = length ? "length" : "stop";
        dropLiveCalls();
        text.text = result.text;
        const at = message.content.indexOf(text);
        if (result.text && at < 0) message.content.push(text);
        if (!result.text && at >= 0) message.content.splice(at, 1);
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
      cleanupRuntime?.();
    }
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
