import { AssistantEntry, CompactionEntry, ToolResultEntry, type ConversationId, type EntryId, type EntryRecord, type LiveState, type TaskId } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai-durable/providers/faux";
import type { FeedItem } from "@mage/shared";
import { expect, it } from "vitest";
import { feedDelta } from "./feed-delta.js";
import { answerEndedAt, feedBoundary, feedDetail, feedItems, feedSearch, projectLive, projectRecords, projectReplyRounds, projectRunRounds } from "./feed-projection.js";
import { ChildDigestEntry, FailureNoteEntry, InputEntry, RUNTIME_API, RuntimeStoppedEntry, RuntimeToolsEntry, SessionRenewedEntry, ThreadNoteEntry, type ReviewDecision } from "./state.js";

const conversationId = 1 as ConversationId;
const task = 8 as TaskId;

function entry(id: number, kind: string, fields: Pick<EntryRecord, "data" | "model"> = {}): EntryRecord {
  return { id: id as EntryId, conversationId, kind, ...fields, byTaskId: task };
}

type LiveMessage = NonNullable<NonNullable<LiveState["generation"]>["message"]>;
const redacted = { type: "thinking" as const, thinking: "Redacted reasoning.", redacted: true, startedAt: 171, endedAt: 188 };
const trace: LiveMessage["content"] = [
  { type: "thinking", thinking: "Check the wick." },
  redacted,
  { type: "toolCall", id: "plan", name: "turn_plan", arguments: { hidden: true } },
  { type: "toolCall", id: "bookkeeping", name: "hold_bookkeeping", arguments: { hidden: true } },
  { type: "toolCall", id: "wick", name: "check_wick", arguments: { lamp: 1 } },
];
const draft = { type: "text" as const, text: "Unreviewed narration." };
const call = { id: "wick", name: "check_wick", arguments: { lamp: 1 }, isError: false };
const noLiveTrace = { text: "", reasoning: [], toolCalls: [], parts: [] };

function liveGeneration(content = [...trace, draft], runtime = true): LiveState {
  const { api, provider, model, usage, stopReason, timestamp } = fauxAssistantMessage("");
  const message: LiveMessage = { role: "assistant", content, api: runtime ? RUNTIME_API : api, provider, model, usage, stopReason, timestamp };
  return { run: { taskId: task, inputs: [], turns: 0 }, generation: { attempt: 1, message } };
}

it.each([false, true])("streams a held CLI trace without draft text (later text: %s)", (laterText) => {
  const live = liveGeneration(laterText ? [...trace, draft] : trace);
  const result = projectLive(live, [], { [task]: { state: "held", hiddenTools: ["hold_bookkeeping"] } },
    new Set(["turn_plan"]), () => undefined);
  const tool = { ...call, status: laterText ? "done" : "running" };
  expect(result.toolCalls[0]).not.toHaveProperty("startedAt");
  expect(result.toolCalls[0]).not.toHaveProperty("endedAt");
  expect(result).toEqual({ text: "", reasoning: ["Check the wick."], toolCalls: [tool], parts: [
    { type: "thinking", thinking: "Check the wick." }, { type: "tool", call: tool },
  ] });
});

it("streams held Pi thinking and Durable tool slots but not uncommitted calls or draft text", () => {
  const decisions = { [task]: { state: "held" } } satisfies Record<string, ReviewDecision>;
  const round = entry(10, AssistantEntry.kind, { model: [fauxAssistantMessage([
    fauxToolCall("check_wick", { lamp: 1 }, { id: "wick" }),
  ], { stopReason: "toolUse", timestamp: 100 })] });
  const records = projectRecords([round], decisions, new Set(), "en");
  const live = liveGeneration([...trace, draft], false);
  live.tools = [{ callId: "wick", name: "check_wick", status: "running" }];
  const tool = { ...call, status: "running", startedAt: 100 };
  expect(projectLive(live, records, decisions, new Set(), () => undefined)).toEqual({
    text: "", reasoning: ["Check the wick."], toolCalls: [tool], parts: [
      { type: "thinking", thinking: "Check the wick." }, { type: "tool", call: tool },
    ],
  });
});

it.each([
  { duration: { durationMs: 40 }, start: 130 },
  { duration: {}, start: 100 },
])("preserves Pi tool timing in live chats and settled chat and room traces ($start)", ({ duration, start }) => {
  const decisions = { [task]: { state: "stream", answeredAt: 200 } } satisfies Record<string, ReviewDecision>;
  const round = entry(10, AssistantEntry.kind, { model: [fauxAssistantMessage([
    fauxToolCall("check_wick", { lamp: 1 }, { id: "wick" }),
    fauxToolCall("check_oil", {}, { id: "oil" }),
  ], { stopReason: "toolUse", timestamp: 100 })] });
  const result = entry(11, ToolResultEntry.kind, { model: [{
    role: "toolResult", toolCallId: "wick", toolName: "check_wick", timestamp: 170,
    isError: false, content: [], ...duration,
  }] });
  const records = projectRecords([round, result], decisions, new Set(), "en");
  const live = liveGeneration([], false);
  live.tools = [
    { callId: "wick", name: "check_wick", status: "done", entry: result.id },
    { callId: "oil", name: "check_oil", status: "running" },
  ];
  const expected = [
    { id: "wick", status: "done", startedAt: start, endedAt: 170 },
    { id: "oil", status: "running", startedAt: 100 },
  ];
  const streamed = projectLive(live, records, decisions, new Set(), () => undefined).toolCalls;
  const settled = feedDetail(records, "m_10")!.toolCalls;
  for (const calls of [streamed, settled, projectRunRounds(records)[0].toolCalls]) {
    expect(calls).toMatchObject(expected);
    expect(calls[1]).not.toHaveProperty("endedAt");
  }
});

it.each<ReviewDecision | undefined>([
  { state: "held", by: "fixture-reviewer" }, { state: "held", unavailable: true },
  { state: "rejected" }, { state: "stream", by: "fixture-reviewer" }, undefined,
])("keeps the generation private without an active review or streaming decision (%j)", (decision) => {
  expect(projectLive(liveGeneration(), [], decision ? { [task]: decision } : {}, new Set(), () => undefined))
    .toEqual(noLiveTrace);
});

it("keeps a streamed partial as a stopped reply", () => {
  const stopped = entry(11, AssistantEntry.kind, {
    model: [fauxAssistantMessage("The lantern is lit.", { stopReason: "aborted", timestamp: 110 })],
  });
  const records = projectRecords([stopped], { [task]: { state: "stream" } }, new Set(), "en");
  expect(records).toMatchObject([{
    kind: "assistant", id: "m_11",
    message: { content: [{ type: "text", text: "The lantern is lit." }], meta: { stopReason: "aborted" } },
  }]);
  expect(feedItems(records)).toEqual([
    { id: "m_11", role: "assistant", text: "The lantern is lit.", timestamp: 110, toolCallCount: 0, stopped: true },
  ]);
});

it("keeps stopped text and thinking without publishing tool activity from that round", () => {
  const runtimeTools = entry(10, RuntimeToolsEntry.kind, { data: [{
    id: "runtime-call", name: "open_lantern", arguments: {}, timestamp: 100,
    view: { server: "orchard", tool: "open_lantern", resourceUri: "ui://orchard/lantern" },
  }] });
  const stopped = entry(11, AssistantEntry.kind, {
    model: [{ ...fauxAssistantMessage([
      { type: "thinking", thinking: "Check the wick first." },
      { type: "text", text: "The lantern is lit." },
      fauxToolCall("check_wick", {}, { id: "unfinished-call" }),
    ], { stopReason: "aborted", timestamp: 110 }), api: RUNTIME_API }],
  });
  const records = projectRecords([runtimeTools, stopped], { [task]: { state: "stream" } }, new Set(), "en");
  expect(feedDetail(records, "m_11")).toEqual({
    id: "m_11", timestamp: 110, text: "The lantern is lit.", reasoning: ["Check the wick first."], toolCalls: [],
    parts: [
      { type: "thinking", thinking: "Check the wick first." },
      { type: "text", text: "The lantern is lit.", timestamp: 110 },
    ],
  });
});

it("projects stored runtime rows in order, keeping narration even when a tool name is hidden", () => {
  const rows = entry(10, RuntimeToolsEntry.kind, { data: [
    { type: "text", text: "Opening it.\n» Opening the lantern\n» Updating hidden bookkeeping\n", afterThinking: 0 },
    { id: "legacy", name: "open_lantern", arguments: {}, timestamp: 100, afterThinking: 0 },
    { id: "quiet", name: "hidden_tool", arguments: {}, timestamp: 101, afterThinking: 0 },
    { type: "text", text: "Checking the wick.\n» Inspecting the wick\n", afterThinking: 0 },
    { id: "wick", name: "check_wick", arguments: {}, timestamp: 102, endedAt: 107, outputPreview: "Wick trimmed.", afterThinking: 1 },
  ] });
  const answer = entry(11, AssistantEntry.kind, {
    model: [{ ...fauxAssistantMessage([
      { type: "thinking", thinking: "Is it lit?" },
      { type: "text", text: "Lit." },
    ], { timestamp: 110 }), api: RUNTIME_API }],
  });
  const records = projectRecords([rows, answer], { [task]: { state: "stream" } }, new Set(["hidden_tool"]), "en");
  const detail = feedDetail(records, "m_11")!;
  const expected = [
    { id: "legacy", label: "Opening the lantern", startedAt: 100, endedAt: 100, result: { text: "" } },
    { id: "wick", label: "Inspecting the wick", startedAt: 102, endedAt: 107, result: { text: "Wick trimmed." } },
  ];
  expect(detail.toolCalls).toMatchObject(expected);
  expect(projectRunRounds(records)[0].toolCalls).toMatchObject(expected);
  expect(detail.parts!.map((part) =>
    part.type === "tool" ? "tool:" + part.call.id : part.type === "text" ? "text:" + part.text : "thinking")).toEqual([
    "text:Opening it.\n", "tool:legacy", "text:Checking the wick.\n", "thinking", "tool:wick", "text:Lit.",
  ]);
});

it("closes a stored runtime batch at an afterThinking boundary", () => {
  const rows = entry(10, RuntimeToolsEntry.kind, { data: [
    { type: "text", text: "» Opening the lantern\n", afterThinking: 0 },
    { id: "a", name: "open_lantern", arguments: {}, timestamp: 100, afterThinking: 0 },
    { id: "b", name: "check_wick", arguments: {}, timestamp: 101, afterThinking: 1 },
  ] });
  const answer = entry(11, AssistantEntry.kind, {
    model: [{ ...fauxAssistantMessage([
      { type: "thinking", thinking: "Is it lit?" },
      { type: "text", text: "Lit." },
    ], { timestamp: 110 }), api: RUNTIME_API }],
  });
  const records = projectRecords([rows, answer], { [task]: { state: "stream" } }, new Set(), "en");
  const detail = feedDetail(records, "m_11")!;
  expect(detail.toolCalls.map(({ label }) => label)).toEqual(["Opening the lantern", undefined]);
  expect(detail.parts!.map((part) => part.type === "tool" ? "tool:" + part.call.id : part.type))
    .toEqual(["tool:a", "thinking", "tool:b", "text"]);
});

it("omits a stopped reply before any visible content streamed", () => {
  const stopped = entry(11, AssistantEntry.kind, {
    model: [fauxAssistantMessage("", { stopReason: "aborted" })],
  });
  const records = projectRecords([stopped], { [task]: { state: "stream" } }, new Set(), "en");
  expect(records).toEqual([]);
  expect(feedItems(records)).toEqual([]);
});

it("keeps a provider error's partial out of the feed before and after a retry", () => {
  const failed = entry(11, AssistantEntry.kind, {
    model: [fauxAssistantMessage("A broken draft.", { stopReason: "error", timestamp: 110 })],
  });
  const retried = entry(12, AssistantEntry.kind, {
    model: [fauxAssistantMessage("The lantern is lit.", { timestamp: 120 })],
  });
  const decisions = { [task]: { state: "stream" } } satisfies Record<string, ReviewDecision>;
  expect(projectRecords([failed], decisions, new Set(), "en")).toEqual([]);
  expect(feedItems(projectRecords([failed, retried], decisions, new Set(), "en"))).toEqual([
    { id: "m_11", role: "assistant", text: "The lantern is lit.", timestamp: 120, toolCallCount: 0 },
  ]);
});

it("keeps a stopped draft hidden while it is held for review", () => {
  const stopped = entry(11, AssistantEntry.kind, {
    model: [fauxAssistantMessage("A draft awaiting review.", { stopReason: "aborted" })],
  });
  expect(projectRecords([stopped], { [task]: { state: "held" } }, new Set(), "en")).toEqual([]);
});

it("offers only completed reply text for delivery after a stop and a provider error", () => {
  const rounds = [
    entry(11, AssistantEntry.kind, { model: [fauxAssistantMessage("A stopped draft.", { stopReason: "aborted" })] }),
    entry(12, AssistantEntry.kind, { model: [fauxAssistantMessage("A broken draft.", { stopReason: "error" })] }),
    entry(13, AssistantEntry.kind, { model: [fauxAssistantMessage("The lantern is lit.")] }),
  ];
  expect(projectReplyRounds(rounds, { [task]: { state: "stream" } })).toEqual([
    { taskId: task, text: "The lantern is lit." },
  ]);
});

it("clears the stopped marker when a later round continues the same answer", () => {
  const nextTask = 9 as TaskId;
  const stopped = entry(11, AssistantEntry.kind, {
    model: [fauxAssistantMessage("The lantern is lit.", { stopReason: "aborted", timestamp: 110 })],
  });
  const continued = { ...entry(12, AssistantEntry.kind, {
    model: [fauxAssistantMessage("The path is clear.", { timestamp: 120 })],
  }), byTaskId: nextTask };
  const records = projectRecords([stopped, continued], {
    [task]: { state: "stream" }, [nextTask]: { state: "stream" },
  }, new Set(), "en");
  expect(feedItems(records)).toEqual([
    { id: "m_11", role: "assistant", text: "The lantern is lit.\nThe path is clear.", reply: "The path is clear.", timestamp: 110, toolCallCount: 0 },
  ]);
});

it.each(["matching", "other task", "input"])("anchors stopped runtime rows at their own turn before %s", (following) => {
  const nextTask = 9 as TaskId;
  const stopped = { ...entry(10, RuntimeStoppedEntry.kind, { data: {
    task, timestamp: 100, provider: "fixture-cli", model: "fixture",
    rows: [
      { id: "running", name: "check_wick", arguments: {}, timestamp: 101, interrupted: true, afterThinking: 1 },
      { id: "hidden", name: "hidden_tool", arguments: {}, timestamp: 102, interrupted: true, afterThinking: 1 },
    ],
  } }), byTaskId: undefined };
  const partial = entry(11, AssistantEntry.kind, { model: [{
    ...fauxAssistantMessage([{ type: "thinking", thinking: "Is it lit?" }], { stopReason: "aborted", timestamp: 100 }),
    api: RUNTIME_API,
  }] });
  const next = { ...entry(13, AssistantEntry.kind, {
    model: [fauxAssistantMessage("The path is clear.", { timestamp: 120 })],
  }), byTaskId: nextTask };
  const input = entry(12, InputEntry.kind, { data: { text: "What is next?", timestamp: 115, sender: { name: "Casey" } } });
  const entries = [stopped, ...(following === "matching" ? [partial] : following === "input" ? [input] : []), next];
  const decisions = { [task]: { state: "stream", hiddenTools: ["hidden_tool"] }, [nextTask]: { state: "stream" } } satisfies Record<string, ReviewDecision>;
  const records = projectRecords(entries, decisions, new Set(), "en");
  const stoppedId = following === "matching" ? "m_11" : "m_10";
  expect(feedItems(records).filter(({ role }) => role === "assistant")).toMatchObject([
    { id: stoppedId, text: "", stopped: true, hasTrace: true, toolCallCount: 1 },
    { id: "m_13", text: "The path is clear.", toolCallCount: 0 },
  ]);
  const detail = feedDetail(records, stoppedId)!;
  expect(detail.toolCalls).toMatchObject([{ id: "running", status: "error", isError: true, stopped: true, startedAt: 101 }]);
  expect(detail.toolCalls[0]).not.toHaveProperty("endedAt");
  expect(detail.toolCalls[0]).not.toHaveProperty("result");
  if (following === "matching") expect(detail.parts?.[0]).toEqual({ type: "thinking", thinking: "Is it lit?" });
  expect(feedDetail(records, "m_13")?.toolCalls).toEqual([]);

  for (const decision of [undefined, { state: "held" }, { state: "rejected" }, { state: "stream", unavailable: true }] as const) {
    const hiddenDecisions = decision ? { ...decisions, [task]: decision } : { [nextTask]: decisions[nextTask] };
    const hidden = projectRecords(entries, hiddenDecisions, new Set(), "en");
    const items = feedItems(hidden).filter(({ role }) => role === "assistant");
    expect(items).toMatchObject([{ text: "The path is clear.", toolCallCount: 0 }]);
    expect(items[0]).not.toHaveProperty("stopped");
    expect(items[0]).not.toHaveProperty("hasTrace");
    expect(feedDetail(hidden, items[0].id)?.toolCalls).toEqual([]);
  }
});

it.each([false, true])("keeps the existing answer group when a stopped trace is entirely hidden (partial: %s)", (partial) => {
  const priorTask = 7 as TaskId;
  const nextTask = 9 as TaskId;
  const prior = { ...entry(9, AssistantEntry.kind, { model: [fauxAssistantMessage("First.", { timestamp: 90 })] }), byTaskId: priorTask };
  const stopped = entry(10, RuntimeStoppedEntry.kind, { data: {
    task, timestamp: 100, provider: "fixture-cli", model: "fixture",
    rows: [{ id: "private", name: "hidden_tool", arguments: {}, timestamp: 101, interrupted: true }],
  } });
  const aborted = entry(11, AssistantEntry.kind, { model: [{
    ...fauxAssistantMessage("", { stopReason: "aborted", timestamp: 100 }), api: RUNTIME_API,
  }] });
  const next = { ...entry(12, AssistantEntry.kind, { model: [fauxAssistantMessage("Next.")]}), byTaskId: nextTask };
  const records = projectRecords([prior, stopped, ...(partial ? [aborted] : []), next], {
    [priorTask]: { state: "stream" }, [task]: { state: "stream" }, [nextTask]: { state: "stream" },
  }, new Set(["hidden_tool"]), "en");
  expect(feedItems(records)).toEqual([
    { id: "m_9", role: "assistant", text: "First.\nNext.", reply: "Next.", timestamp: 90, toolCallCount: 0 },
  ]);
});

it("keeps a legacy view-only nested call without borrowed times and hides private children", () => {
  const view = { server: "orchard", tool: "view", recordId: "orchard-view", resourceUri: "ui://orchard/view" };
  const turn = entry(10, AssistantEntry.kind, { model: [fauxAssistantMessage([
    fauxToolCall("codemode", {}, { id: "script" }),
  ], { stopReason: "toolUse", timestamp: 100 })] });
  const result = entry(11, ToolResultEntry.kind, { model: [{
    role: "toolResult", toolCallId: "script", toolName: "codemode", isError: false, timestamp: 200, content: [],
    details: { kind: "yoplai.tool", nested: [
      { id: "script/legacy", name: "view", view },
      { id: "script/private", name: "private_tool", startedAt: 111, endedAt: 125, preview: "Private payload." },
    ] },
  }] });
  const records = projectRecords([turn, result], { [task]: { state: "stream", hiddenTools: ["private_tool"] } }, new Set(), "en");
  expect(feedItems(records)).toMatchObject([{ id: "m_10", hasTrace: true, toolCallCount: 2 }]);
  const detail = feedDetail(records, "m_10")!;
  expect(detail.toolCalls[1]).toMatchObject({ id: "script/legacy", parentToolCallId: "script", status: "done", view });
  expect(detail.toolCalls[1]).not.toHaveProperty("startedAt");
  expect(detail.toolCalls[1]).not.toHaveProperty("endedAt");
  expect(detail.toolCalls[1]).not.toHaveProperty("result");
  expect(JSON.stringify(records)).not.toMatch(/Private payload|script\/private/);
});

it("exposes a legacy thinking-only answer with no fabricated times or thought text in its summary", () => {
  const answer = entry(10, AssistantEntry.kind, {
    model: [fauxAssistantMessage([{ type: "thinking", thinking: "Is it lit?" }], { stopReason: "aborted", timestamp: 100 })],
  });
  const records = projectRecords([answer], { [task]: { state: "stream" } }, new Set(), "en");
  expect(feedItems(records)).toEqual([
    { id: "m_10", role: "assistant", text: "", timestamp: 100, stopped: true, hasTrace: true, toolCallCount: 0 },
  ]);
  expect(feedDetail(records, "m_10")?.parts).toEqual([{ type: "thinking", thinking: "Is it lit?" }]);
});

it("groups public rounds behind their first entry and ignores unknown entries and fields", () => {
  const input = entry(10, InputEntry.kind, {
    data: { text: "Check the orchard", timestamp: 100, sender: { name: "Casey", id: "private-fixture-id" }, secret: "unknown-fixture-field" },
  });
  const firstRound = entry(11, AssistantEntry.kind, {
    model: [fauxAssistantMessage([
      fauxToolCall("count_pears", {}, { id: "pear-call" }), fauxToolCall("turn_plan", {}, { id: "pear-plan" }),
    ], { stopReason: "toolUse", timestamp: 110 })],
  });
  const ignored = entry(12, "fixture.unknown", {
    data: { secret: "unknown-fixture-data" },
    model: [fauxAssistantMessage("unknown-fixture-text")],
  });
  const plan = { steps: [{ id: "count-pears", text: "Count the pears", status: "in_progress" }] };
  const result = entry(13, ToolResultEntry.kind, {
    model: [{
      role: "toolResult", toolCallId: "pear-call", toolName: "count_pears",
      timestamp: 115, isError: false, content: [{ type: "text", text: "Three pears." }],
      details: { diff: "+three", fixtureSecret: "unknown-fixture-details", content: [{ type: "text", text: "unknown-fixture-envelope" }] },
    }, {
      role: "toolResult", toolCallId: "pear-plan", toolName: "turn_plan",
      timestamp: 116, isError: false, content: [], details: { hidden: true, plan },
    }],
  });
  const finalRound = entry(17, AssistantEntry.kind, { model: [fauxAssistantMessage("Three pears are ripe.", { timestamp: 120 })] });
  const decisions: Record<string, ReviewDecision> = { [task]: { state: "stream" } };
  const project = (entries: EntryRecord[]) => projectRecords(entries, decisions, new Set(["turn_plan"]), "en");
  const early = project([input, firstRound, ignored]);
  expect(feedItems(early)).toEqual([
    { id: "m_10", role: "user", sender: "Casey", surface: "web", text: "Check the orchard", timestamp: 100 },
    { id: "m_11", role: "assistant", text: "", hasTrace: true, toolCallCount: 1, timestamp: 110 },
  ]);
  const note = entry(15, ThreadNoteEntry.kind, { data: { timestamp: 113, threadId: "orchard", title: "Orchard", note: "Check the gate.", surface: "slack" } });
  expect(feedBoundary(note)).toBe(false);
  const settled = project([input, firstRound, ignored, note, result, finalRound]);
  expect(feedItems(settled)[1]).toEqual({
    id: "m_11", role: "assistant", text: "Three pears are ripe.", hasTrace: true, toolCallCount: 1, timestamp: 110, plan,
  });
  expect(feedItems(settled).slice(2)).toMatchObject([
    { role: "event", kind: "thread-closed", title: "Orchard", text: "Check the gate.", surface: "slack" },
  ]);
  expect(feedDetail(settled, "m_11")).toMatchObject({
    toolCalls: [{ id: "pear-call", status: "done", result: { text: "Three pears.", diff: "+three" } }],
  });
  expect(JSON.stringify(settled)).not.toMatch(/unknown-fixture|private-fixture-id/);

  const compacted: EntryRecord = { ...entry(16, CompactionEntry.kind, {
    data: { reason: "threshold" },
    model: [{ role: "user", timestamp: 119, content: "Earlier orchard context." }],
  }), head: input.id };
  const withoutSeam = feedItems(project([input, firstRound, note, result]));
  const compactedRecords = project([input, firstRound, note, result, compacted, finalRound]);
  const withSeam = feedItems(compactedRecords);
  expect(withSeam.map(({ id }) => id)).toEqual(["m_10", "m_11", "m_15", "m_16", "m_17"]);
  expect(withSeam[1]).toMatchObject({ text: "", toolCallCount: 1, timestamp: 110 });
  expect(withSeam[1]).not.toHaveProperty("plan");
  expect(withSeam[4]).toMatchObject({ text: "Three pears are ripe.", toolCallCount: 0, timestamp: 120, plan });
  expect(answerEndedAt.get(withSeam[1]!)).toBe(110);
  expect(answerEndedAt.get(withSeam[4]!)).toBe(120);
  expect(feedDetail(compactedRecords, "m_11")?.toolCalls).toMatchObject([{ id: "pear-call", status: "done" }]);
  expect(feedDetail(compactedRecords, "m_17")?.parts).toEqual([{ type: "text", text: "Three pears are ripe.", timestamp: 120 }]);
  expect(feedDelta(withoutSeam, withSeam)).toEqual({ upsert: [withSeam[1], ...withSeam.slice(3)] });
});

it("projects stored event data and old model text without indexing the outcomes", () => {
  const legacyNote = (id: number, prefix: string) => entry(id, ThreadNoteEntry.kind, {
    model: [{ role: "user", timestamp: 100, content: `[${prefix} ${JSON.stringify('Gate "B"')} closed] Gate locked.` }],
  });
  const digest = { timestamp: 200, text: "Pear count completed: Three pears.", name: "Pear\ncount", key: "job:pear:1", surface: "job", status: "done" };
  const legacy = entry(3, ChildDigestEntry.kind, { data: digest });
  const typed = entry(4, ChildDigestEntry.kind, { data: {
    ...digest, surface: "webhook", key: "webhook:pear:2", status: "aborted", excerpt: "No count.",
  } });
  const records = projectRecords([legacyNote(1, "thread"), legacyNote(2, "group DM thread"), legacy, typed], {}, new Set(), "en");
  expect(feedItems(records)).toEqual([
    { id: "m_1", role: "event", kind: "thread-closed", timestamp: 100, title: 'Gate "B"', text: "Gate locked." },
    { id: "m_2", role: "event", kind: "thread-closed", timestamp: 100, title: 'Gate "B"', text: "Gate locked.", group: true },
    { id: "m_3", role: "event", kind: "background", timestamp: 200, name: "Pear\ncount", run: "job:pear:1", surface: "job", status: "done", text: "Three pears." },
    { id: "m_4", role: "event", kind: "background", timestamp: 200, name: "Pear\ncount", run: "webhook:pear:2", surface: "webhook", status: "aborted", text: "No count." },
  ]);
  expect(feedBoundary(legacy)).toBe(true);
  expect(feedSearch(records, "gate", 10)).toEqual([]);
  expect(feedSearch(records, "pears", 10)).toEqual([]);
});

it("shows saved legacy reports as events and leaves other subagent messages as user items", () => {
  const saved = [
    "Subagent Survey (sar_1) finished with status done.\n\nDONE is in this sentence.\n  DoNe  \n\nSee mage subagents status sar_1 or mage subagents logs sar_1.",
    "Thread orchard:\nSubagent Survey (sar_2) finished with status error.\nError: The gate jammed.\nTry the other gate.\nInstruction: Review the partial survey.\nUse the map.\n\nPartial report.\n\nSee mage subagents status sar_2 or mage subagents logs sar_2.",
    "Subagent Survey (sar_3) finished with status interrupted.\nInstruction: Retry later.\n\nDONE\n\nSee mage subagents status sar_3 or mage subagents logs sar_3.",
    "An ordinary message from Subagent Survey.",
  ];
  const records = projectRecords(saved.map((text, index) => entry(index + 50, InputEntry.kind, {
    data: { text, sender: { name: "Subagent Survey" }, timestamp: 100 },
  })), {}, new Set(), "en");
  expect(feedItems(records)).toEqual([
    { id: "m_50", role: "event", kind: "subagent", label: "Survey", run: "sar_1", status: "done", timestamp: 100, text: "DONE is in this sentence." },
    { id: "m_51", role: "event", kind: "subagent", label: "Survey", run: "sar_2", status: "error", timestamp: 100,
      error: "The gate jammed.\nTry the other gate.", instruction: "Review the partial survey.\nUse the map.", text: "Partial report." },
    { id: "m_52", role: "event", kind: "subagent", label: "Survey", run: "sar_3", status: "interrupted", timestamp: 100, instruction: "Retry later.", text: "" },
    { id: "m_53", role: "user", sender: "Subagent Survey", surface: "web", timestamp: 100, text: "An ordinary message from Subagent Survey." },
  ]);
  expect(feedSearch(records, "jammed", 10)).toEqual([]);
});

it("ends the answer and plan at a structured report and cleans output for every terminal status", () => {
  const plan = { steps: [{ id: "count", text: "Count the pears", status: "in_progress" }] };
  const prior = entry(60, AssistantEntry.kind, { model: [fauxAssistantMessage([
    { type: "text", text: "Counting now." }, fauxToolCall("turn_plan", {}, { id: "plan" }),
  ], { stopReason: "toolUse", timestamp: 60 })] });
  const result = entry(61, ToolResultEntry.kind, { model: [{
    role: "toolResult", toolCallId: "plan", toolName: "turn_plan", timestamp: 61, isError: false, content: [],
    details: { hidden: true, plan },
  }] });
  const report = (id: number, subagent: object) => entry(id, InputEntry.kind, { data: {
    text: "Original model input.", timestamp: id, sender: { name: "Subagent Survey" },
    subagent: { label: "Survey", runId: "sar_" + id, ...subagent },
  } });
  const after = entry(65, AssistantEntry.kind, { model: [fauxAssistantMessage("Counts received.", { timestamp: 65 })] });
  const records = projectRecords([prior, result,
    report(62, { status: "done", output: "DONE inside the report.\nDONE\nDONE\n" }),
    report(63, { status: "error", output: "  done  ", error: "Gate jammed.", instruction: "Check the gate." }),
    report(64, { status: "interrupted", output: "Eight pears so far." }), after,
  ], { [task]: { state: "stream" } }, new Set(["turn_plan"]), "en");
  expect(feedItems(records)).toEqual([
    { id: "m_60", role: "assistant", timestamp: 60, text: "Counting now.", toolCallCount: 0, plan },
    { id: "m_62", role: "event", kind: "subagent", label: "Survey", run: "sar_62", status: "done", timestamp: 62, text: "DONE inside the report.\nDONE" },
    { id: "m_63", role: "event", kind: "subagent", label: "Survey", run: "sar_63", status: "error", timestamp: 63,
      text: "", error: "Gate jammed.", instruction: "Check the gate." },
    { id: "m_64", role: "event", kind: "subagent", label: "Survey", run: "sar_64", status: "interrupted", timestamp: 64, text: "Eight pears so far." },
    { id: "m_65", role: "assistant", timestamp: 65, text: "Counts received.", toolCallCount: 0 },
  ]);
});

it("expresses a sliding window as a prefix drop and upserts, with gaps requiring a snapshot", () => {
  const user: FeedItem = { id: "m_10", role: "user", text: "Count pears", sender: "Casey", timestamp: 100 };
  const answer: FeedItem = { id: "m_11", role: "assistant", text: "", toolCallCount: 1, timestamp: 110 };
  const settled = { ...answer, text: "Three pears." };
  const nextUser: FeedItem = { id: "m_20", role: "user", text: "Count plums", sender: "Casey", timestamp: 200 };
  expect(feedDelta([user, answer], [settled, nextUser])).toEqual({
    dropBefore: "m_11", upsert: [settled, nextUser],
  });
  expect(feedDelta([user, answer], [user, nextUser])).toBeUndefined();
  expect(feedDelta([user, answer], [nextUser])).toEqual({ dropBefore: "m_20", upsert: [nextUser] });
});

it("keeps an invisible call private when Durable supplies a synthetic result without host details", () => {
  const answer = entry(20, AssistantEntry.kind, {
    model: [fauxAssistantMessage(fauxToolCall("internal_probe", { note: "orphaned-private-args" }, { id: "private-abort" }), { stopReason: "toolUse" })],
  });
  const syntheticResult = entry(21, ToolResultEntry.kind, {
    model: [{
      role: "toolResult", toolCallId: "private-abort", toolName: "internal_probe",
      timestamp: 200, isError: true, content: [{ type: "text", text: "orphaned-private-result" }],
    }],
  });
  const decisions: Record<string, ReviewDecision> = { [task]: { state: "stream" } };
  const records = projectRecords([answer, syntheticResult], decisions, new Set(["internal_probe"]), "en");
  expect(feedItems(records)).toEqual([]);
  expect(JSON.stringify(records)).not.toContain("orphaned-private");
});

it("remembers a synthetic result's hidden call when the current tool catalog has changed", () => {
  const answer = entry(25, AssistantEntry.kind, {
    model: [fauxAssistantMessage(fauxToolCall("internal_probe", {}, { id: "private-old-call" }), { stopReason: "toolUse" })],
  });
  const result = entry(26, ToolResultEntry.kind, {
    model: [{ role: "toolResult", toolCallId: "private-old-call", toolName: "internal_probe",
      timestamp: 200, isError: true, content: [{ type: "text", text: "private-old-result" }] }],
  });
  const decisions: Record<string, ReviewDecision> = { [task]: { state: "stream", hiddenTools: ["internal_probe"] } };
  expect(feedItems(projectRecords([answer, result], decisions, new Set(), "en"))).toEqual([]);
});

it("places one localized notice per interrupted result between the tool round and the reply", () => {
  const round = entry(31, AssistantEntry.kind, {
    model: [fauxAssistantMessage([
      fauxToolCall("record_seedlings", { bed: "basil" }, { id: "basil" }),
      fauxToolCall("internal_probe", { input: "private probe input" }, { id: "probe" }),
      fauxToolCall("count_seedlings", {}, { id: "count" }),
    ], { stopReason: "toolUse", timestamp: 310 })],
  });
  const interrupted = (id: number, toolCallId: string, toolName: string, text: string) => entry(id, ToolResultEntry.kind, {
    data: { diagnostics: [{ code: "interrupted", severity: "error", message: "Private interruption diagnostic." }] },
    model: [{
      role: "toolResult", toolCallId, toolName, timestamp: id * 10, isError: true,
      content: [{ type: "text", text }, { type: "text", text: "Private interruption diagnostic." }],
    }],
  });
  const completed = entry(34, ToolResultEntry.kind, {
    model: [{
      role: "toolResult", toolCallId: "count", toolName: "count_seedlings", timestamp: 340, isError: false,
      content: [{ type: "text", text: "Six seedlings." }],
    }],
  });
  const answer = entry(35, AssistantEntry.kind, { model: [fauxAssistantMessage("I’ll verify the record.", { timestamp: 350 })] });
  const records = projectRecords([
    round, interrupted(32, "basil", "record_seedlings", "Partial receipt."), interrupted(33, "probe", "internal_probe", "Private probe result."),
    completed, answer,
  ], { [task]: { state: "stream" } }, new Set(["internal_probe"]), "fr");

  expect(records.map(({ kind }) => kind)).toEqual(["assistant", "result", "result", "failure", "failure", "assistant"]);
  expect(feedItems(records)).toEqual([
    { id: "m_31", role: "assistant", text: "", timestamp: 310, hasTrace: true, toolCallCount: 2 },
    { id: "m_32", role: "failure", kind: "tool_interrupted", timestamp: 320, text: "Un outil a été interrompu par un redémarrage et a peut-être été exécuté en partie. Vérifiez ses effets." },
    { id: "m_33", role: "failure", kind: "tool_interrupted", timestamp: 330, text: "Un outil a été interrompu par un redémarrage et a peut-être été exécuté en partie. Vérifiez ses effets." },
    { id: "m_35", role: "assistant", text: "I’ll verify the record.", timestamp: 350, toolCallCount: 0 },
  ]);
  expect(feedDetail(records, "m_31")?.toolCalls).toMatchObject([
    { id: "basil", status: "error", result: { text: "Partial receipt." } },
    { id: "count", status: "done", result: { text: "Six seedlings." } },
  ]);
  expect(JSON.stringify(records)).not.toMatch(/Private|private probe/);
});

it("projects successful turn plans and drops a plan-only group at the next input", () => {
  const round = (id: number, name: string) => entry(id, AssistantEntry.kind, {
    model: [fauxAssistantMessage(fauxToolCall(name, {}, { id: "call-" + id }), { stopReason: "toolUse" })],
  });
  const plan = { steps: [{ id: "check", text: "Check the seeds", status: "pending" }] };
  const result = (id: number, toolName: string, isError: boolean, status = "pending") => entry(id, ToolResultEntry.kind, {
    model: [{
      role: "toolResult", toolCallId: "call-" + (id - 1), toolName, timestamp: id, isError, content: [],
      details: { hidden: true, plan: { steps: [{ id: "check", text: "Check the seeds", status }] } },
    }],
  });
  const input = entry(48, InputEntry.kind, { data: { text: "What time is it?", timestamp: 48, sender: { name: "Casey" } } });
  const answer = entry(49, AssistantEntry.kind, { model: [fauxAssistantMessage("It is noon.", { timestamp: 49 })] });
  const records = projectRecords([
    round(40, "other_tool"), result(41, "other_tool", false),
    round(42, "turn_plan"), result(43, "turn_plan", true),
    round(44, "turn_plan"), result(45, "turn_plan", false, "unknown"),
    round(46, "turn_plan"), result(47, "turn_plan", false),
    input, answer,
  ], { [task]: { state: "stream" } }, new Set(["turn_plan", "other_tool"]), "en");

  expect(records).toMatchObject([{ kind: "plan", plan }, { kind: "user" }, { kind: "assistant" }]);
  expect(feedItems(records)).toEqual([
    { id: "m_48", role: "user", sender: "Casey", surface: "web", text: "What time is it?", timestamp: 48 },
    { id: "m_49", role: "assistant", text: "It is noon.", timestamp: 49, toolCallCount: 0 },
  ]);
});

it("prefers a persisted user-facing failure message and keeps generic notices for old entries", () => {
  const records = projectRecords([
    entry(20, FailureNoteEntry.kind, {
      data: { submissionId: 10, kind: "generic" },
      model: [{ role: "user", timestamp: 200, content: "[previous reply failed: model error]" }],
    }),
    entry(21, FailureNoteEntry.kind, {
      data: { submissionId: 11, kind: "generic", userMessage: "Sign in to Orchard CLI." },
      model: [{ role: "user", timestamp: 210, content: "[previous reply failed: model error]" }],
    }),
  ], {}, new Set(), "en");
  expect(feedItems(records)).toMatchObject([
    { role: "failure", text: "Something went wrong, please try again." },
    { role: "failure", text: "Sign in to Orchard CLI." },
  ]);
});

it("returns ordered answer parts with each round's own timestamp and visible call results", () => {
  const round = (id: number, thinking: string, text: string, callId: string, timestamp: number) => entry(id, AssistantEntry.kind, {
    model: [fauxAssistantMessage([
      { type: "thinking", thinking }, { type: "text", text },
      fauxToolCall("check_bed", {}, { id: callId }),
      fauxToolCall("internal_probe", {}, { id: "hidden-" + callId }),
    ], { stopReason: "toolUse", timestamp })],
  });
  const records = projectRecords([
    round(70, "Look outside.", "I’ll check the garden.", "garden", 100),
    entry(71, ToolResultEntry.kind, { model: [{
      role: "toolResult", toolCallId: "garden", toolName: "check_bed", timestamp: 110,
      isError: false, content: [{ type: "text", text: "Two ripe tomatoes." }],
    }] }),
    round(72, "Look under the leaves.", "The first bed is ready.", "leaves", 200),
    round(73, "Check the last bed.", "The garden is ready.", "last", 300),
  ], { [task]: { state: "stream", answeredAt: 400 } }, new Set(["internal_probe"]), "en");

  expect(feedItems(records)).toEqual([{
    id: "m_70", role: "assistant", timestamp: 400,
    text: "I’ll check the garden.\nThe first bed is ready.\nThe garden is ready.", reply: "The garden is ready.", hasTrace: true, toolCallCount: 3,
  }]);
  expect(feedDetail(records, "m_70")).toMatchObject({
    reasoning: ["Look outside.", "Look under the leaves.", "Check the last bed."],
    toolCalls: [
      { id: "garden", status: "done", result: { text: "Two ripe tomatoes." } },
      { id: "leaves", status: "running" },
      { id: "last", status: "running" },
    ],
    parts: [
      { type: "thinking", thinking: "Look outside." },
      { type: "text", text: "I’ll check the garden.", timestamp: 100 },
      { type: "tool", call: { id: "garden", status: "done", result: { text: "Two ripe tomatoes." } } },
      { type: "thinking", thinking: "Look under the leaves." },
      { type: "text", text: "The first bed is ready.", timestamp: 200 },
      { type: "tool", call: { id: "leaves", status: "running" } },
      { type: "thinking", thinking: "Check the last bed." },
      { type: "text", text: "The garden is ready.", timestamp: 300 },
      { type: "tool", call: { id: "last", status: "running" } },
    ],
  });
  const roomRounds = projectRunRounds(records);
  expect(roomRounds).toHaveLength(3);
  expect(roomRounds[0]).toMatchObject({ text: "I’ll check the garden.", toolCalls: [{ id: "garden", status: "done" }] });
  expect(roomRounds[0]).not.toHaveProperty("parts");
});

it("lists every user attachment next to the unchanged text, with fileId only when stored", () => {
  const id = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";
  const input = entry(30, InputEntry.kind, { data: {
    timestamp: 300, sender: { id: "u", name: "Mina" }, surface: "web", route: { surface: "web", user: "u" }, text: "Look",
    attachments: [{ filename: "tile.png", mimeType: "image/png", fileId: id }, { filename: "notes.txt", mimeType: "text/plain" }],
  } });
  const items = feedItems(projectRecords([input], {}, new Set(), "en"));
  expect(items).toEqual([{
    id: "m_30", role: "user", sender: "Mina", surface: "web", timestamp: 300,
    text: "Look\n\nAttachments: tile.png, notes.txt",
    attachments: [{ filename: "tile.png", mimeType: "image/png", fileId: id }, { filename: "notes.txt", mimeType: "text/plain" }],
  }]);
});

it("shows a renewed CLI session as a threshold seam that starts at the first carried input", () => {
  const renewed = entry(12, SessionRenewedEntry.kind, { data: { firstKept: 9, timestamp: 120 } });
  expect(feedItems(projectRecords([renewed], {}, new Set(), "en"))).toEqual([{
    id: "m_12", role: "seam", timestamp: 120, text: "Context compacted", reason: "threshold",
    carried: { firstKept: "m_9", indexed: 0 },
  }]);
});

it("shows how many older requests a renewed CLI session indexed", () => {
  const renewed = entry(12, SessionRenewedEntry.kind, { data: { firstKept: 9, timestamp: 120, indexed: 7 } });
  expect(feedItems(projectRecords([renewed], {}, new Set(), "en"))).toMatchObject([{ role: "seam", carried: { firstKept: "m_9", indexed: 7 } }]);
});

it("keeps steer and interrupt decisions on user feed items", () => {
  const input = (id: number, text: string, inTurn?: "steer" | "interrupt") => entry(id, InputEntry.kind, { data: {
    timestamp: id, text, surface: "web", sender: { id: "local", name: "Local user" }, route: { surface: "web", user: "local" },
    ...(inTurn && { inTurn }),
  } });
  const items = feedItems(projectRecords([
    input(10, "Start"), input(11, "Change direction", "steer"), input(12, "Start over", "interrupt"),
  ], {}, new Set(), "en"));
  expect(items[0]).not.toHaveProperty("inTurn");
  expect(items.slice(1)).toMatchObject([
    { role: "user", text: "Change direction", inTurn: "steer" },
    { role: "user", text: "Start over", inTurn: "interrupt" },
  ]);
});

it("binds held runtime activity before hiding calls and prose", () => {
  const live = liveGeneration([
    { type: "text", text: "Private prose.\n» Adjusting the lamp…\n» Checking the wick.\n" },
    trace[3], trace[4],
    { type: "text", text: "» Recording the reading\nPrivate answer." },
  ]);
  const result = projectLive(live, [], { [task]: { state: "held", hiddenTools: ["hold_bookkeeping"] } },
    new Set(), () => undefined);
  expect(result.text).toBe("");
  expect(result.toolCalls).toMatchObject([{ id: "wick", label: "Checking the wick" }]);
  expect(result.activity).toBe("Recording the reading");
});

it("binds FIFO within a batch, repeats its last label and closes it at text or thinking", () => {
  const assistant = entry(41, AssistantEntry.kind, { model: [fauxAssistantMessage([
    { type: "text", text: "» Opening the shed.\n» Checking the lantern…\n" },
    fauxToolCall("open", {}, { id: "shed" }),
    fauxToolCall("check", {}, { id: "lantern" }),
    fauxToolCall("check", {}, { id: "spare" }),
    { type: "thinking", thinking: "» Thinking about the wick" },
    fauxToolCall("check", {}, { id: "unlabeled" }),
    { type: "text", text: "» Filling the lamp\n» Surplus label\n" },
    fauxToolCall("fill", {}, { id: "lamp" }),
    { type: "text", text: "The lantern is ready." },
    fauxToolCall("close", {}, { id: "closed" }),
    { type: "text", text: "» Ready for use.\nCarry it outside." },
  ], { stopReason: "toolUse" })] });
  const decisions = { [task]: { state: "stream" } } satisfies Record<string, ReviewDecision>;
  const records = projectRecords([assistant], decisions, new Set(), "en");
  const detail = feedDetail(records, "m_41")!;
  expect(detail.toolCalls.map(({ id, label }) => [id, label])).toEqual([
    ["shed", "Opening the shed"], ["lantern", "Checking the lantern"], ["spare", "Checking the lantern"],
    ["unlabeled", undefined], ["lamp", "Filling the lamp"], ["closed", undefined],
  ]);
  const text = "The lantern is ready.\nReady for use.\nCarry it outside.";
  expect(detail).toMatchObject({ text, reasoning: ["» Thinking about the wick"] });
  expect(feedItems(records)).toMatchObject([{ text, reply: "Ready for use.\nCarry it outside." }]);
  expect(feedSearch(records, "Carry it outside", 10)[0].snippet).not.toContain("»");
  expect(projectRunRounds(records)[0].text).toBe(text);
  expect(projectReplyRounds([assistant], decisions)).toEqual([{ taskId: task, text }]);
});


it("publishes progress from running nested slots and omits completed slot details", () => {
  const decisions = { [task]: { state: "stream" } } satisfies Record<string, ReviewDecision>;
  const round = entry(51, AssistantEntry.kind, { model: [fauxAssistantMessage([
    { type: "text", text: "» Inventorying the garden\n" },
    fauxToolCall("codemode", {}, { id: "inventory" }),
    fauxToolCall("measure", {}, { id: "measure" }),
  ], { stopReason: "toolUse" })] });
  const live = liveGeneration([], false);
  live.tools = [
    { callId: "inventory", name: "codemode", status: "running", details: { progress: "Checking the garden" } },
    { callId: "measure", name: "measure", status: "done", details: { progress: "Stale progress" } },
  ];
  live.nestedTools = [
    { callId: "inventory/count", parentCallId: "inventory", name: "count", arguments: {}, taskId: task, parentTaskId: task, status: "running", details: { progress: "Counting row two" } },
    { callId: "inventory/read", parentCallId: "inventory", name: "read", arguments: {}, taskId: task, parentTaskId: task, status: "done", details: { progress: "Stale progress" } },
  ];
  const records = projectRecords([round], decisions, new Set(), "en");
  const calls = projectLive(live, records, decisions, new Set(), () => undefined).toolCalls;
  expect(calls.map(({ id, label, progress }) => [id, label, progress])).toEqual([
    ["inventory", "Inventorying the garden", "Checking the garden"],
    ["measure", "Inventorying the garden", undefined],
    ["inventory/count", undefined, "Counting row two"],
    ["inventory/read", undefined, undefined],
  ]);
});

it("keeps activity visible while Pi is still streaming a visible call's arguments", () => {
  const decisions = { [task]: { state: "stream" } } satisfies Record<string, ReviewDecision>;
  const live = liveGeneration([
    { type: "text", text: "» Checking the wick\n" },
    trace[4],
  ], false);
  expect(projectLive(live, [], decisions, new Set(), () => undefined)).toMatchObject({
    text: "", toolCalls: [], activity: "Checking the wick",
  });
  expect(projectLive(live, [], decisions, new Set(["check_wick"]), () => undefined)).toEqual(noLiveTrace);
});
