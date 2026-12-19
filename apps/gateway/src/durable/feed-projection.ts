import { createHash } from "node:crypto";
import { AssistantEntry, CompactionEntry, ToolResultEntry, type EntryId, type EntryRecord, type LiveState, type TypedEntry } from "@earendil-works/pi-durable";
import {
  McpAppViewReferenceSchema, runFailureMessage, splitActivityText, type ContentBlock, type FeedDelivery, type FeedDetail, type FeedHit, type FeedItem, type FeedLive, type FeedPart, type FeedToolCall, type FullHistoryMessage,
  type McpAppViewReference, type ModelMeta, type RunFailureKind, type ToolCallBlock, type TurnPlan,
} from "@mage/shared";
import { storedModelAccessError } from "../desktop/model-auth.js";
import type { RuntimeLiveTools } from "./runtime.js";
import { draftDigest } from "./review.js";
import { TURN_PLAN, turnPlanSchema } from "./turn-plan.js";
import { oneLine } from "../history/condense.js";
import { ChildDigestEntry, ChildInputEntry, FailureNoteEntry, InputEntry, RoomInput, RUNTIME_API, RuntimeStoppedEntry, RuntimeToolsEntry, SessionRenewedEntry, ThreadNoteEntry, type ReviewDecision, isRuntimeText, type RuntimeRow, type RuntimeStoppedData, type RuntimeToolView, type StoredSubagentReport } from "./state.js";

type AssistantBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; redacted?: boolean; startedAt?: number; endedAt?: number }
  | { type: "toolCall"; id: string; name: string; arguments: unknown; parentToolCallId?: string; label?: string };
type StoredAssistant = Extract<NonNullable<EntryRecord["model"]>[number], { role: "assistant" }>;
type Usage = NonNullable<NonNullable<LiveState["generation"]>["message"]>["usage"];

type ToolDetails = {
  kind?: string;
  hidden?: boolean;
  view?: unknown;
  diff?: unknown;
  result?: ToolDetails;
  content?: unknown;
  fullOutputPath?: unknown;
  nested?: unknown;
  plan?: unknown;
};
type PublicResult = Extract<FullHistoryMessage, { role: "toolResult" }>;
type PublicToolCall = ToolCallBlock & { view?: McpAppViewReference; label?: string };
type PublicBlock = Exclude<ContentBlock, ToolCallBlock> | PublicToolCall;
type ToolResult = { message: PublicResult; startedAt?: number; nested: Array<{ call: PublicToolCall; message: PublicResult; startedAt?: number; endedAt?: number }> };
type PublicAssistant = Omit<Extract<FullHistoryMessage, { role: "assistant" }>, "content"> & { content: PublicBlock[] };
export type PublicRecord =
  | UserRecord
  | { kind: "failure"; id: string; message: PublicAssistant & { meta: { failure: NonNullable<ModelMeta["failure"]>; stopReason: "error" } } }
  | { kind: "assistant"; id: string; entryId: EntryId; messageTimestamp: number; message: PublicAssistant }
  | { kind: "seam"; item: Extract<FeedItem, { role: "seam" }> }
  | EventRecord
  | { kind: "result"; message: PublicResult; startedAt?: number; endedAt?: number; stopped?: true }
  | { kind: "plan"; entryId: EntryId; plan: TurnPlan };
type FailureRecord = Extract<PublicRecord, { kind: "failure" }>;
type UserRecord = { kind: "user"; id: string; sender: string; inTurn?: Extract<FeedItem, { role: "user" }>["inTurn"]; run?: string; attachments?: { filename: string; mimeType: string; fileId?: string }[]; surface: NonNullable<Extract<FeedItem, { role: "user" }>["surface"]>; message: Extract<FullHistoryMessage, { role: "user" }> };
// Some events also have a user-shaped record for model-facing consumers.
type EventRecord = { kind: "event"; item: Extract<FeedItem, { role: "event" }>; digest?: UserRecord; threadKey?: string; legacyThread?: string };

export function closeKey(thread: string) {
  return createHash("sha256").update("thread:" + thread).digest("base64url");
}

export function closedThreadEvent(entry: EntryRecord, legacyKey?: string): EventRecord | undefined {
  if (!ThreadNoteEntry.is(entry)) return;
  const base = { id: "m_" + entry.id, role: "event", kind: "thread-closed" } as const;
  if (entry.data) {
    const { timestamp, title, note, surface, group } = entry.data;
    const threadKey = entry.data.threadKey ?? entry.data.threadId;
    const key = threadKey ? closeKey(threadKey) : undefined;
    return { kind: "event", threadKey, item: { ...base, timestamp, title, text: note, surface, group, closeKey: key } };
  }
  const message = entry.model?.[0];
  if (message?.role !== "user" || typeof message.content !== "string") return;
  const match = /^\[(group DM )?thread ("(?:[^"\\]|\\.)*") closed\] ([\s\S]*)$/.exec(message.content);
  if (!match) return;
  try {
    const title: string = JSON.parse(match[2]);
    return { kind: "event", ...(legacyKey && { legacyThread: legacyKey }), item: {
      ...base, timestamp: message.timestamp, title, text: match[3], ...(match[1] && { group: true }),
      ...(legacyKey && { closeKey: closeKey(legacyKey) }),
    } };
  } catch {
    return;
  }
}

function backgroundEvent(entry: EntryRecord): EventRecord | undefined {
  if (!ChildDigestEntry.is(entry)) return;
  const { timestamp, name, surface, status, key, excerpt, text } = entry.data;
  const label = status === "done" ? "completed" : status === "aborted" ? "stopped" : "failed";
  const prefix = `${oneLine(name)} ${label}: `;
  return { kind: "event", item: {
    id: "m_" + entry.id, role: "event", kind: "background", timestamp, name, surface, status, run: key,
    text: excerpt ?? (text.startsWith(prefix) ? text.slice(prefix.length) : ""),
  }, digest: { kind: "user", id: "m_" + entry.id, sender: name, surface, run: key, message: {
    role: "user", timestamp, content: [{ type: "text", text }],
  } } };
}

function legacySubagentReport(text: string): StoredSubagentReport | undefined {
  const match = /^(?:Thread [^\r\n]+:\r?\n)?Subagent (.+) \(([^()\s]+)\) finished with status (\w+)\.(?:\r?\n((?:Error|Instruction):[\s\S]*?))?\r?\n[\t ]*\r?\n([\s\S]*)$/.exec(text);
  if (!match) return;
  const [, label, runId, status, header = "", rawOutput] = match;
  if (status !== "done" && status !== "error" && status !== "interrupted") return;
  const error = /^Error: ([\s\S]*?)(?=\r?\nInstruction: |$)/.exec(header)?.[1];
  const instruction = /(?:^|\r?\n)Instruction: ([\s\S]*)$/.exec(header)?.[1];
  const footer = [
    `Use the subagent tool with action "status" or "logs" and runId "${runId}".`,
    `See mage subagents status ${runId} or mage subagents logs ${runId}.`,
  ].find((hint) => rawOutput.endsWith(hint));
  const output = footer ? rawOutput.slice(0, -footer.length).replace(/\r?\n\r?\n$/, "") : rawOutput;
  return { label, runId, status, error, instruction, output };
}

function subagentEvent(entry: EntryRecord, digest: UserRecord): EventRecord | undefined {
  if (!InputEntry.is(entry) || !("sender" in entry.data)) return;
  const { sender, text, timestamp, subagent } = entry.data;
  const report = subagent ?? (sender.name.startsWith("Subagent ") ? legacySubagentReport(text) : undefined);
  if (!report) return;
  const { label, runId, attempt, status, error, instruction, output } = report;
  return { kind: "event", digest, item: {
    id: digest.id, role: "event", kind: "subagent", label, run: runId, status, timestamp,
    text: output.replace(/(?:^|\r?\n)[^\S\r\n]*DONE\s*$/i, ""),
    ...(attempt && { attempt }), ...(error && { error }), ...(instruction && { instruction }),
  } };
}

function failureRecord(id: EntryRecord["id"], timestamp: number, kind: RunFailureKind, text: string): FailureRecord {
  return { kind: "failure", id: "m_" + id, message: {
    role: "assistant", timestamp, content: [{ type: "text", text }],
    meta: { stopReason: "error", failure: { kind } },
  } };
}

export function feedBoundary(entry: EntryRecord) {
  // Thread notes can occur between rounds. They do not end the scan.
  return InputEntry.is(entry) || RoomInput.is(entry) || ChildDigestEntry.is(entry) || ChildInputEntry.is(entry)
    || (FailureNoteEntry.is(entry) && !!entry.model?.length);
}

export function activeDurableContextUsage(entries: readonly EntryRecord[]): { inputTokens: number; model?: string } {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (CompactionEntry.is(entry)) break;
    if (!AssistantEntry.is(entry)) continue;
    const messages = entry.model ?? [];
    for (let offset = messages.length - 1; offset >= 0; offset--) {
      const message = messages[offset]!;
      if (message.role !== "assistant" || !message.usage
        || message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "deferred") continue;
      const { input, cacheRead, cacheWrite } = message.usage;
      return { inputTokens: input + (cacheRead ?? 0) + (cacheWrite ?? 0), model: message.model };
    }
  }
  return { inputTokens: 0 };
}

export function compactionIndexLines(entry: EntryRecord) {
  const summary = entry.model?.[0];
  if (summary?.role !== "user") return [];
  const text = typeof summary.content === "string" ? summary.content : publicText(textBlocks(summary.content));
  return text.match(/^\[m_\d+\] .+$/gm) ?? [];
}

function toolView(value: unknown) {
  return McpAppViewReferenceSchema.safeParse(value).data;
}

function textBlocks(blocks: readonly unknown[]) {
  return blocks.flatMap((block) => {
    if (!block || typeof block !== "object" || !("type" in block) || block.type !== "text" ||
        !("text" in block) || typeof block.text !== "string") return [];
    return [{ type: "text" as const, text: block.text }];
  });
}

function toolText(output: readonly unknown[], details: ToolDetails | undefined, codemodeFailed: boolean) {
  const blocks = textBlocks(output);
  if (!codemodeFailed) return blocks;
  const failure = [{ type: "text" as const, text: "Script failed." }];
  const marker = "Script error:\n";
  // Truncation can erase the boundary between script output and diagnostics.
  if (!blocks[0]?.text.startsWith("Script failed\nWall time ") || details?.fullOutputPath ||
      !blocks.some(({ text }) => text.includes(marker))) return failure;
  const result: typeof blocks = [];
  for (const block of blocks) {
    const boundary = block.text.indexOf(marker);
    if (boundary < 0) {
      result.push(block);
      continue;
    }
    const text = block.text.slice(0, boundary).trimEnd();
    if (text) result.push({ type: "text", text });
    if (block.text.slice(boundary + marker.length).startsWith("Script timed out:")) {
      result.push({ type: "text", text: "Script timed out." });
    }
    break;
  }
  return result;
}

function publicUsage(usage: Usage) {
  return {
    input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
    cacheWrite1h: usage.cacheWrite1h, reasoning: usage.reasoning, totalTokens: usage.totalTokens,
    cost: {
      input: usage.cost.input, output: usage.cost.output, cacheRead: usage.cost.cacheRead,
      cacheWrite: usage.cost.cacheWrite, total: usage.cost.total, totalFromProvider: usage.cost.totalFromProvider,
    },
  };
}

function bindActivity<T extends AssistantBlock>(
  blocks: readonly T[],
  streaming = false,
  thinkingBoundary?: (index: number) => boolean,
) {
  let lastCall = blocks.length - 1;
  for (; lastCall >= 0; lastCall--) {
    const block = blocks[lastCall];
    if (block.type === "toolCall" && !block.parentToolCallId) break;
  }
  let labels: string[] = [];
  let inBatch = false;
  let holding = false;
  const bound = blocks.map((block, index) => {
    if (block.type === "toolCall" && block.parentToolCallId) return block;
    if (inBatch && (block.type !== "toolCall" || thinkingBoundary?.(index))) {
      labels = [];
      inBatch = false;
    }
    if (block.type === "toolCall") {
      inBatch = true;
      const label = labels.length > 1 ? labels.shift() : labels[0];
      return label ? { ...block, label } : block;
    }
    if (block.type === "thinking") return holding ? undefined : block;
    const toolFollows = index < lastCall;
    const parts = splitActivityText(block.text, { toolFollows, streaming: streaming && !toolFollows });
    const text = holding ? "" : parts.filter((part) => part.type === "text").map((part) => part.text).join("");
    labels.push(...parts.filter((part) => part.type === "activity").map((part) => part.text));
    if (streaming && !toolFollows && text !== block.text) holding = true;
    return text ? { ...block, text } : undefined;
  });
  return { bound, activity: streaming && !inBatch ? labels.at(-1) : undefined };
}

export function settledActivityText(text: string) {
  return splitActivityText(text, { toolFollows: false }).map((part) => part.text).join("");
}

function publicBlocks(
  blocks: readonly AssistantBlock[],
  showReply: boolean,
  projectCall: (call: PublicToolCall, index: number) => PublicToolCall | undefined,
  showTrace = showReply,
  streaming = false,
) {
  const { bound, activity } = bindActivity(blocks, streaming);
  const content = bound.flatMap<PublicBlock>((block, index) => {
    switch (block?.type) {
      case "text": return showReply ? [{ type: "text", text: block.text }] : [];
      case "thinking": return showTrace && !block.redacted ? [{
        type: "thinking", thinking: block.thinking,
        ...(typeof block.startedAt === "number" ? { startedAt: block.startedAt } : {}),
        ...(typeof block.endedAt === "number" ? { endedAt: block.endedAt } : {}),
      }] : [];
      case "toolCall": {
        const call = projectCall({ type: "toolCall", id: block.id, name: block.name, arguments: block.arguments, ...(block.label ? { label: block.label } : {}) }, index);
        return call ? [call] : [];
      }
      default: return [];
    }
  });
  return { content, activity };
}

function reviewerUnavailable(decision: ReviewDecision | undefined) {
  return decision?.by !== undefined || decision?.unavailable === true;
}

function projectStoredAssistant(
  message: StoredAssistant,
  decision: ReviewDecision | undefined,
  projectCall: (call: PublicToolCall) => PublicToolCall | undefined,
  { includeAborted = false } = {},
) {
  const aborted = message.stopReason === "aborted";
  if (reviewerUnavailable(decision) || message.stopReason === "error" || (aborted && !includeAborted)) return;
  const showReply = decision?.state === "stream" ||
    (decision?.state === "approved" && decision.digest === draftDigest(message.content));
  const blocks = aborted ? message.content.filter((block) =>
    (block.type === "text" && block.text.trim()) || (block.type === "thinking" && block.thinking.trim()) || block.type === "toolCall") : message.content;
  const { content } = publicBlocks(blocks, showReply, (call) =>
    !aborted && (showReply || message.stopReason === "toolUse") ? projectCall(call) : undefined);
  return { showReply, content };
}

export function projectReplyRounds(entries: readonly EntryRecord[], byTask: Readonly<Record<string, ReviewDecision>>) {
  return entries.flatMap((entry) => {
    const taskId = entry.byTaskId;
    if (taskId === undefined || !AssistantEntry.is(entry)) return [];
    return (entry.model ?? []).flatMap((message) => {
      if (message.role !== "assistant") return [];
      const reply = projectStoredAssistant(message, byTask[taskId], () => undefined);
      return reply?.showReply ? [{ taskId, text: publicText(reply.content) }] : [];
    });
  });
}

function runtimeBlock(row: RuntimeRow): Extract<PublicBlock, { type: "text" | "toolCall" }> {
  return isRuntimeText(row) ? { type: "text", text: row.text } : runtimeCall(row);
}

function runtimeCall({ id, name, arguments: args, view }: RuntimeToolView): PublicToolCall {
  return { type: "toolCall", id, name, arguments: args, view };
}

export function projectRecords(
  entries: readonly EntryRecord[],
  byTask: Readonly<Record<string, ReviewDecision>>,
  hiddenNames: ReadonlySet<string>,
  language: Parameters<typeof runFailureMessage>[1],
  legacyNotes?: ReadonlyMap<EntryId, string>,
): PublicRecord[] {
  const records: PublicRecord[] = [];
  let anchor: string | undefined;
  const notes: EventRecord[] = [];
  let runtimeTools: RuntimeRow[] | undefined;
  let stopped: TypedEntry<RuntimeStoppedData> | undefined;
  let pending: { entry: EntryRecord; results: Map<string, ToolResult | null>; plans: TurnPlan[]; interruptions: FailureRecord[]; runtimeTools?: RuntimeRow[]; stopped?: true } | undefined;
  const flush = () => {
    if (!pending) return;
    const { entry, results, plans, interruptions, stopped } = pending;
    const decision = entry.byTaskId === undefined ? undefined : byTask[entry.byTaskId];
    const invisible = decision?.hiddenTools ? new Set(decision.hiddenTools) : hiddenNames;
    for (const message of entry.model ?? []) {
      if (message.role !== "assistant") continue;
      const visible = new Set<string>();
      const projected = projectStoredAssistant(message, decision, (call) => {
        const result = results.get(call.id);
        if (result === null || invisible.has(call.name)) return;
        visible.add(call.id);
        return result?.message.view ? { ...call, view: result.message.view } : call;
      }, { includeAborted: true });
      if (!projected) continue;
      const runtimeTools = projected.showReply && message.api === RUNTIME_API &&
        (message.stopReason !== "aborted" || (stopped && decision?.state === "stream"))
        ? pending.runtimeTools ?? []
        : [];
      const content: PublicBlock[] = [];
      const { bound: boundRuntime } = bindActivity(runtimeTools.map(runtimeBlock), false,
        (index) => runtimeTools[index].afterThinking !== runtimeTools[index - 1]?.afterThinking);
      const placed = boundRuntime.flatMap((block, index) => {
        if (!block || (block.type === "toolCall" && invisible.has(block.name))) return [];
        const { afterThinking } = runtimeTools[index];
        if (afterThinking === undefined) {
          content.push(block);
          return [];
        }
        return [{ afterThinking, block }];
      });
      const emitAfter = (thinking: number) => {
        for (const row of placed) if (row.afterThinking === thinking) content.push(row.block);
      };
      const hasStoppedRows = stopped && (content.length > 0 || placed.length > 0);
      let thinking = 0;
      emitAfter(0);
      for (const block of projected.content) {
        if (stopped && runtimeTools.length && block.type === "text") continue;
        content.push(block);
        if (block.type === "thinking") emitAfter(++thinking);
        if (block.type !== "toolCall" || block.name !== "codemode") continue;
        for (const { call } of results.get(block.id)?.nested ?? []) if (!invisible.has(call.name)) content.push(call);
      }
      // Calls placed after thinking that is no longer public (redacted) still show, last.
      for (const tool of placed) if (tool.afterThinking > thinking) content.push(tool.block);
      if (!content.length) continue;
      records.push({ kind: "assistant", id: hasStoppedRows ? "m_" + entry.id : anchor ?? "m_" + entry.id, entryId: entry.id, messageTimestamp: message.timestamp, message: {
        role: "assistant", content, timestamp: decision?.answeredAt ?? message.timestamp,
        meta: { api: message.api, provider: message.provider, model: message.model, usage: publicUsage(message.usage), stopReason: message.stopReason },
      } });
      for (const row of runtimeTools) {
        if (isRuntimeText(row) || invisible.has(row.name)) continue;
        const { id, name, view, timestamp, endedAt, outputPreview, isError, interrupted } = row;
        records.push({ kind: "result", startedAt: timestamp, ...(interrupted ? { stopped: true } : {}), message: {
          role: "toolResult", toolCallId: id, toolName: name, view, isError: interrupted ?? isError ?? false, timestamp: endedAt ?? timestamp,
          content: outputPreview ? [{ type: "text", text: outputPreview }] : [],
        } });
      }
      for (const [id, result] of results) {
        if (!result || !visible.has(id)) continue;
        records.push({ kind: "result", message: result.message, ...(result.startedAt !== undefined ? { startedAt: result.startedAt } : {}) });
        for (const nested of result.nested) {
          if (!invisible.has(nested.call.name)) records.push({ kind: "result", message: nested.message, startedAt: nested.startedAt, endedAt: nested.endedAt });
        }
      }
      if (hasStoppedRows) anchor = undefined;
    }
    if (!reviewerUnavailable(decision)) {
      for (const plan of plans) records.push({ kind: "plan", entryId: entry.id, plan });
    }
    if (interruptions.length) {
      records.push(...interruptions);
      anchor = undefined;
    }
    records.push(...notes);
    notes.length = 0;
    pending = undefined;
  };
  const flushStopped = () => {
    if (!stopped) return;
    const { task, timestamp, provider, model, rows } = stopped.data;
    pending = {
      entry: { ...stopped, byTaskId: task, model: [{
        role: "assistant", content: [], api: RUNTIME_API, provider, model, timestamp, stopReason: "aborted",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      }] },
      results: new Map(), plans: [], interruptions: [], runtimeTools: rows, stopped: true,
    };
    stopped = undefined;
    flush();
  };
  for (const entry of entries) {
    const matchesStop = stopped !== undefined && AssistantEntry.is(entry) && entry.byTaskId === stopped.data.task &&
      entry.model?.some((message) => message.role === "assistant" && message.api === RUNTIME_API && message.stopReason === "aborted");
    if (!matchesStop) flushStopped();
    if (feedBoundary(entry) || FailureNoteEntry.is(entry) || CompactionEntry.is(entry)) runtimeTools = undefined;
    if (RuntimeStoppedEntry.is(entry)) {
      flush();
      stopped = entry;
      runtimeTools = undefined;
    } else if (RuntimeToolsEntry.is(entry)) {
      runtimeTools = entry.data;
    } else if (ThreadNoteEntry.is(entry)) {
      const note = closedThreadEvent(entry, legacyNotes?.get(entry.id));
      // Keep results with their tool round when a note arrives between them.
      if (note) (pending ? notes : records).push(note);
    } else if (ChildDigestEntry.is(entry)) {
      flush();
      anchor = undefined;
      const event = backgroundEvent(entry);
      if (event) records.push(event);
    } else if (InputEntry.is(entry) || ChildInputEntry.is(entry)) {
      flush();
      anchor = undefined;
      const { data } = entry;
      const sender = "name" in data ? data.name : "sender" in data ? data.sender.name : data.actor.name;
      const files = "attachments" in data && data.attachments?.length
        ? "Attachments: " + data.attachments.map(({ filename }) => filename).join(", ")
        : "";
      const attachments = "attachments" in data && data.attachments?.length ? data.attachments : undefined;
      const text = [data.text, files].filter(Boolean).join("\n\n");
      const inTurn = "inTurn" in data ? data.inTurn : undefined;
      const user: UserRecord = { kind: "user", id: "m_" + entry.id, sender, surface: data.surface ?? "web", ...(inTurn && { inTurn }), ...(attachments && { attachments }), message: {
        role: "user", timestamp: data.timestamp, content: [{ type: "text", text }],
      } };
      records.push(subagentEvent(entry, user) ?? user);
    } else if (RoomInput.is(entry)) {
      flush();
      anchor = undefined;
      const message = entry.model?.[0];
      if (message?.role === "user") {
        const text = entry.data.publicText ?? message.content;
        const content = typeof text === "string"
          ? [{ type: "text" as const, text }]
          : text.filter((block) => block.type === "text");
        records.push({ kind: "user", id: "m_" + entry.id, sender: "Room", surface: "web", message: { ...message, content } });
      }
    } else if (FailureNoteEntry.is(entry)) {
      flush();
      anchor = undefined;
      const note = entry.model?.[0];
      if (!note) continue;
      const { kind, accessError, userMessage } = entry.data;
      records.push(failureRecord(entry.id, note.timestamp, kind,
        userMessage ?? storedModelAccessError(accessError) ?? runFailureMessage(kind, language)));
    } else if (SessionRenewedEntry.is(entry)) {
      flush();
      anchor = undefined;
      records.push({ kind: "seam", item: {
        id: "m_" + entry.id, role: "seam", timestamp: entry.data.timestamp, text: "Context compacted",
        reason: "threshold", carried: { firstKept: "m_" + entry.data.firstKept, indexed: entry.data.indexed ?? 0 },
      } });
    } else if (CompactionEntry.is(entry) && entry.head !== undefined) {
      const summary = entry.model?.[0];
      if (summary?.role !== "user") continue;
      flush();
      anchor = undefined;
      records.push({ kind: "seam", item: {
        id: "m_" + entry.id, role: "seam", timestamp: summary.timestamp, text: "Context compacted",
        reason: entry.data.reason,
        carried: { firstKept: "m_" + entry.head, indexed: compactionIndexLines(entry).length },
      } });
    } else if (AssistantEntry.is(entry)) {
      if (entry.byTaskId !== undefined) {
        flush();
        anchor ??= "m_" + entry.id;
        pending = { entry, results: new Map(), plans: [], interruptions: [],
          runtimeTools: matchesStop ? stopped?.data.rows : runtimeTools, ...(matchesStop ? { stopped: true } : {}),
        };
        stopped = undefined;
      }
      runtimeTools = undefined;
    } else if (ToolResultEntry.is(entry) && pending) {
      for (const message of entry.model ?? []) {
        if (message.role !== "toolResult") continue;
        if (entry.data?.diagnostics?.some(({ code }) => code === "interrupted")) {
          pending.interruptions.push(failureRecord(entry.id, message.timestamp, "tool_interrupted",
            runFailureMessage("tool_interrupted", language)));
        }
        const details = message.details as ToolDetails | undefined;
        if (message.toolName === TURN_PLAN) {
          const plan = message.isError === false && turnPlanSchema.safeParse(details?.plan).data;
          if (plan) pending.plans.push(plan);
        }
        if (details?.hidden === true) {
          pending.results.set(message.toolCallId, null);
          continue;
        }
        // Existing feed rows use the original tool result kind.
        const wrapped = details?.kind === "yoplai.tool";
        const view = wrapped ? toolView(details.view) : undefined;
        const original = wrapped ? details.result : details;
        const diff = original?.diff;
        const { toolCallId, toolName, timestamp, isError, durationMs } = message;
        // Durable appends its diagnostics as the final model-facing text block.
        const output = entry.data?.diagnostics?.length ? message.content.slice(0, -1) : message.content;
        // The gateway wrapper encodes extension results as model-facing JSON.
        // The original text blocks are the public output for content envelopes.
        const shownOutput = wrapped && Array.isArray(original?.content) ? original.content : output;
        const nested: ToolResult["nested"] = [];
        if (wrapped && toolName === "codemode" && Array.isArray(details.nested)) {
          for (const item of details.nested) {
            const { id, name, view: rawView, isError, preview, startedAt, endedAt } = item ?? {};
            const view = toolView(rawView);
            if (typeof id !== "string" || typeof name !== "string" || hiddenNames.has(name)) continue;
            nested.push({
              call: { type: "toolCall", id, name, arguments: undefined, parentToolCallId: toolCallId, ...(view ? { view } : {}) },
              startedAt: typeof startedAt === "number" ? startedAt : undefined,
              endedAt: typeof endedAt === "number" ? endedAt : undefined,
              message: { role: "toolResult", toolCallId: id, parentToolCallId: toolCallId, toolName: name, ...(view ? { view } : {}), isError: isError === true, timestamp,
                content: isError !== true && typeof preview === "string" && preview ? [{ type: "text", text: preview }] : [],
              },
            });
          }
        }
        pending.results.set(toolCallId, {
          ...(typeof durationMs === "number" ? { startedAt: timestamp - durationMs } : {}),
          message: {
            role: "toolResult", toolCallId, toolName, timestamp, isError,
            content: toolText(shownOutput, original, toolName === "codemode" && isError),
            ...(view ? { view } : {}),
            ...(typeof diff === "string" ? { details: { diff } } : {}),
          },
          nested,
        });
      }
    }
  }
  flush();
  flushStopped();
  return records;
}

export function publicText(content: readonly ContentBlock[]) {
  return content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
}

/** Read background results as the digest messages that team parents and child handoffs expect. */
export function withDigests(records: readonly PublicRecord[]): PublicRecord[] {
  return records.map((record) => record.kind === "event" && record.digest ? record.digest : record);
}

/** Preserve the original user message in model-facing history. */
export function subagentReportAsUser(record: PublicRecord): PublicRecord {
  return record.kind === "event" && record.item.kind === "subagent" ? record.digest ?? record : record;
}

/** When each assembled answer got its last part: an answer item carries its first part's time. */
export const answerEndedAt = new WeakMap<FeedItem, number>();

export function feedItems(records: readonly PublicRecord[], deliveries?: ReadonlyMap<EntryId, FeedDelivery[]>, includeRuns = false): FeedItem[] {
  const items: FeedItem[] = [];
  let answer: Extract<FeedItem, { role: "assistant" }> | undefined;
  let plan: TurnPlan | undefined;
  for (const record of includeRuns ? withDigests(records) : records) {
    if (record.kind === "seam") {
      items.push(record.item);
      continue;
    }
    if (record.kind === "event") {
      items.push(record.item);
      if (record.item.kind === "background" || record.item.kind === "subagent") {
        answer = undefined;
        plan = undefined;
      }
      continue;
    }
    if (record.kind === "result") continue;
    if (record.kind === "plan") {
      plan = record.plan;
      if (answer) answer.plan = plan;
      continue;
    }
    const { id, message } = record;
    if (record.kind === "assistant") {
      const text = publicText(message.content);
      const count = message.content.filter((block) => block.type === "toolCall").length;
      const hasTrace = count > 0 || message.content.some((block) => block.type === "thinking");
      if (!text && !hasTrace) continue;
      if (answer?.id !== id) {
        // A compaction seam starts a new display item. The checklist follows the turn.
        if (answer) delete answer.plan;
        answer = { id, role: "assistant", timestamp: message.timestamp, text, toolCallCount: count, ...(plan ? { plan } : {}) };
        items.push(answer);
      } else {
        if (text) answer.text = answer.text ? answer.text + "\n" + text : text;
        answer.toolCallCount += count;
      }
      if (hasTrace) answer.hasTrace = true;
      // The last text block is the settled final reply; set only when narration precedes it.
      let finalReply: string | undefined;
      for (const block of message.content) if (block.type === "text") finalReply = block.text;
      if (finalReply !== undefined) answer.reply = finalReply;
      if (answer.reply === answer.text) delete answer.reply;
      if (record.message.meta?.stopReason === "aborted") answer.stopped = true;
      else delete answer.stopped;
      answerEndedAt.set(answer, message.timestamp);
      const answerDeliveries = deliveries?.get(record.entryId);
      if (answerDeliveries) answer.deliveries = [...(answer.deliveries ?? []), ...answerDeliveries];
      continue;
    }
    answer = undefined;
    plan = undefined;
    const base = { id, timestamp: message.timestamp, text: publicText(message.content) };
    items.push(record.kind === "user" ? { ...base, role: "user", sender: record.sender, surface: record.surface,
      ...(record.attachments && { attachments: record.attachments }),
      ...(record.inTurn && { inTurn: record.inTurn }),
      ...(includeRuns && record.run !== undefined && { run: record.run }) }
      : { ...base, role: "failure", kind: record.message.meta.failure.kind });
  }
  return items;
}

export function feedDetail(records: readonly PublicRecord[], id: string): FeedDetail | undefined {
  const item = feedItems(records).find((item) => item.id === id);
  if (item?.role !== "assistant") return;
  const { timestamp, text } = item;
  const trace = assistantTrace(records, id);
  const parts: FeedPart[] = [];
  let callIndex = 0;
  for (const record of records) {
    if (record.kind !== "assistant" || record.id !== id) continue;
    for (const block of record.message.content) {
      if (block.type === "thinking") parts.push(block);
      if (block.type === "text") parts.push({ type: "text", text: block.text, timestamp: record.messageTimestamp });
      if (block.type === "toolCall") parts.push({ type: "tool", call: trace.toolCalls[callIndex++]! });
    }
  }
  return { id, timestamp, text, ...trace, parts };
}

function assistantTrace(records: readonly PublicRecord[], id: string) {
  const toolCalls: FeedToolCall[] = [];
  const reasoning: string[] = [];
  const round = new Map<string, FeedToolCall>();
  for (const record of records) {
    if (record.kind === "assistant") {
      round.clear();
      if (record.id !== id) continue;
      for (const block of record.message.content) {
        if (block.type === "thinking") reasoning.push(block.thinking);
        if (block.type !== "toolCall") continue;
        const { id, name, arguments: args, parentToolCallId, view, label } = block;
        const tool: FeedToolCall = { id, name, arguments: args, parentToolCallId, view: parentToolCallId ? view : undefined, ...(label ? { label } : {}), status: "running", isError: false, ...(!parentToolCallId ? { startedAt: record.messageTimestamp } : {}) };
        round.set(tool.id, tool);
        toolCalls.push(tool);
      }
    } else if (record.kind === "result") {
      const result = record.message;
      const tool = round.get(result.toolCallId);
      if (!tool) continue;
      tool.status = result.isError ? "error" : "done";
      tool.isError = result.isError;
      if (record.startedAt !== undefined) tool.startedAt = record.startedAt;
      if (record.stopped) {
        tool.stopped = true;
        continue;
      }
      if (result.parentToolCallId) {
        if (record.endedAt !== undefined) tool.endedAt = record.endedAt;
        const text = publicText(result.content);
        if (text) tool.result = { text };
        continue;
      }
      tool.endedAt = result.timestamp;
      tool.result = {
        text: publicText(result.content),
        ...(result.details?.diff !== undefined ? { diff: result.details.diff } : {}),
        ...(result.view ? { view: result.view } : {}),
      };
    } else if (record.kind !== "seam" && record.kind !== "plan" &&
      !(record.kind === "event" && record.item.kind === "thread-closed")) {
      round.clear();
    }
  }
  return { reasoning, toolCalls };
}

export function projectRunRounds(records: readonly PublicRecord[]) {
  const items = [];
  for (let index = 0; index < records.length; index++) {
    const round = records[index];
    if (round.kind !== "assistant") continue;
    const start = index;
    while (index + 1 < records.length && records[index + 1].kind === "result") index++;
    const detail = assistantTrace(records.slice(start, index + 1), round.id);
    items.push({
      id: "m_" + round.entryId, role: "assistant" as const, timestamp: round.message.timestamp,
      text: publicText(round.message.content), toolCallCount: detail.toolCalls.length, ...detail,
    });
  }
  return items;
}

type FeedMessageItem = Extract<FeedItem, { role: "user" | "assistant" }>;

export function isFeedMessage(item: FeedItem): item is FeedMessageItem {
  return item.role === "user" || item.role === "assistant";
}

export function feedSearch(records: readonly PublicRecord[], query: string, limit: number): FeedHit[] {
  return searchFeedMessages(feedItems(records).filter(isFeedMessage), query, limit);
}

export function searchFeedMessages(items: readonly FeedMessageItem[], query: string, limit: number): FeedHit[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const hits: FeedHit[] = [];
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    const offset = item.text.toLowerCase().indexOf(needle);
    if (offset < 0) continue;
    const start = Math.max(0, offset - 50);
    const end = Math.min(item.text.length, start + 160);
    const snippet = (start ? "…" : "") + item.text.slice(start, end) + (end < item.text.length ? "…" : "");
    hits.push({ id: item.id, role: item.role, timestamp: item.timestamp, snippet });
    if (hits.length === limit) break;
  }
  return hits;
}

function liveProgress({ status, details }: { status: string; details?: unknown }) {
  return status !== "done" && details && typeof details === "object" &&
    "progress" in details && typeof details.progress === "string" ? { progress: details.progress } : {};
}

export function projectLive(
  live: LiveState,
  records: readonly PublicRecord[],
  byTask: Readonly<Record<string, ReviewDecision>>,
  hiddenNames: ReadonlySet<string>,
  viewFor: (id: string) => unknown,
  runtimeTools?: RuntimeLiveTools,
): FeedLive {
  const decision = live.run && byTask[live.run.taskId];
  const reviewAvailable = !reviewerUnavailable(decision);
  const showReply = reviewAvailable && decision?.state === "stream";
  const showTrace = showReply || (reviewAvailable && decision?.state === "held");
  const message = live.generation?.message;
  const content = message?.content ?? [];
  const toolCalls: FeedToolCall[] = [];
  let partialActivity: string | undefined;
  // Older observations may have partial CLI blocks without a registered runtime run.
  const { content: blocks, activity: pendingActivity } = publicBlocks(content, showReply, (call, index) => {
    if (!showTrace || hiddenNames.has(call.name) || decision?.hiddenTools?.includes(call.name)) return;
    if (message?.api !== RUNTIME_API) {
      // Pi generates the call's arguments before its stored slot becomes visible.
      if (call.label && !live.tools?.some(({ callId }) => callId === call.id)) partialActivity = call.label;
      return;
    }
    const running = runtimeTools ? runtimeTools.calls.has(call.id) : index === content.length - 1;
    const progress = running ? runtimeTools?.progress.get(call.id) : undefined;
    toolCalls.push({
      id: call.id, name: call.name, arguments: call.arguments,
      ...(call.label ? { label: call.label } : {}),
      ...(progress !== undefined ? { progress } : {}),
      status: running ? "running" : "done", isError: false,
    });
    return call;
  }, showTrace, true);
  if (showTrace && live.tools?.length) {
    const calls = new Map<string, PublicToolCall>();
    const results = new Map<string, Extract<PublicRecord, { kind: "result" }>>();
    let messageTimestamp: number | undefined;
    for (let index = records.length - 1; index >= 0; index--) {
      const record = records[index];
      if (record.kind === "plan" ||
        (record.kind === "event" && record.item.kind === "thread-closed")) continue;
      if (record.kind === "result") {
        results.set(record.message.toolCallId, record);
        continue;
      }
      if (record.kind === "failure" && record.message.meta.failure.kind === "tool_interrupted") continue;
      if (record.kind === "assistant") {
        messageTimestamp = record.messageTimestamp;
        for (const block of record.message.content) if (block.type === "toolCall") calls.set(block.id, block);
      }
      break;
    }
    const visible = new Set<string>();
    for (const slot of live.tools) {
      const call = calls.get(slot.callId);
      if (!call || (slot.status !== "done" && hiddenNames.has(slot.name))) continue;
      const result = slot.status === "done" ? results.get(slot.callId) : undefined;
      const isError = result?.message.isError ?? (slot.status === "done" && slot.entry === undefined);
      const status = slot.status === "done" ? (isError ? "error" : "done") : "running";
      const view = call.view ?? toolView(viewFor(call.id));
      const startedAt = result?.startedAt ?? messageTimestamp;
      toolCalls.push({
        id: call.id, name: call.name, arguments: call.arguments, status, isError,
        ...(call.label ? { label: call.label } : {}),
        ...(view ? { view } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...liveProgress(slot),
        ...(result ? { endedAt: result.message.timestamp } : {}),
      });
      visible.add(call.id);
    }
    for (const slot of live.nestedTools ?? []) {
      if (!visible.has(slot.parentCallId) || hiddenNames.has(slot.name)) continue;
      const view = toolView(viewFor(slot.callId));
      const isError = slot.summary?.isError ?? false;
      toolCalls.push({
        id: slot.callId, name: slot.name, parentToolCallId: slot.parentCallId, isError,
        status: slot.status === "done" ? (isError ? "error" : "done") : "running",
        ...liveProgress(slot),
        ...(view ? { view } : {}),
      });
      visible.add(slot.callId);
    }
  }
  // Partial blocks are in arrival order; native calls from live slots follow them.
  const byId = new Map(toolCalls.map((call) => [call.id, call]));
  const parts: FeedPart[] = [];
  const placed = new Set<string>();
  for (const block of blocks) {
    if (block.type === "thinking") parts.push(block);
    else if (block.type === "text") parts.push({ type: "text", text: block.text, timestamp: message?.timestamp ?? Date.now() });
    else if (block.type === "toolCall" && byId.has(block.id)) {
      parts.push({ type: "tool", call: byId.get(block.id)! });
      placed.add(block.id);
    }
  }
  for (const call of toolCalls) if (!placed.has(call.id)) parts.push({ type: "tool", call });
  const activity = pendingActivity ?? partialActivity;
  return {
    text: publicText(blocks),
    ...(showTrace && activity ? { activity } : {}),
    reasoning: blocks.flatMap((block) => block.type === "thinking" ? [block.thinking] : []),
    toolCalls,
    parts,
  };
}
