import type { ComponentProps } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, getAllByText, getByRole, getByText, queryAllByRole, queryByRole, queryByText, waitFor, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import { MemoryRouter, Route } from "@solidjs/router";
import { RunViewer } from "./RunViewer";
import type { FeedDetail, FeedItem, FeedLive, FeedPart, FeedToolCall } from "@mage/shared/types";
import type { HistoryViewMode } from "../../api/types";
import { createFeedDetails, FeedTranscript, feedAppViewCalls } from "./FeedTranscript";
import { UserImageThumbnails } from "./UserImageThumbnails";
import { createFeedWindow } from "./feed-window";
import { createAppViews, viewKey } from "./appViews";
import { createChatSubagents } from "./chat-subagents";
import { fetchChatSubagents } from "../../api/subagents";

vi.mock("../../api/subagents", () => ({ fetchChatSubagents: vi.fn(async () => ({ items: [] })) }));

const started = Date.UTC(2026, 9, 1, 10, 0);
const later = Date.UTC(2026, 9, 1, 10, 3);
const finished = Date.UTC(2026, 9, 1, 10, 5);
const view = {
  server: "yoplai", tool: "send_file", resourceUri: "ui://yoplai/file-viewer", recordId: "orchard-file",
  file: { fileId: "orchard-map", filename: "orchard.png", mimeType: "image/png", size: 125 },
};
const scan: FeedToolCall = { id: "scan", name: "scan_orchard", status: "done", isError: false };
const file: FeedToolCall = { id: "map", name: "send_file", status: "done", isError: false, result: { text: "File sent", view } };
let root: HTMLDivElement;
let dispose: (() => void) | undefined;

beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private readonly callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      queueMicrotask(() => this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
    }
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => {
  dispose?.();
  root.remove();
  vi.unstubAllGlobals();
});

function mount(load: (id: string, signal: AbortSignal) => Promise<FeedDetail>, mode: HistoryViewMode, room = false,
  extra: Partial<ComponentProps<typeof FeedTranscript>> = {}, withSubagents = false) {
  let feed!: ReturnType<typeof createFeedWindow>;
  let appViews!: ReturnType<typeof createAppViews>;
  dispose = render(() => {
    feed = createFeedWindow(async () => ({ items: [], hasBefore: false, hasAfter: false, live: null }));
    const details = createFeedDetails(load, () => {});
    appViews = createAppViews(() => "orchard", () => feedAppViewCalls(feed, details));
    const subagents = withSubagents ? createChatSubagents("orchard", "main", () => {}) : undefined;
    return <FeedTranscript subagents={subagents} feed={feed} details={details} agentId="orchard" mode={mode} appViews={appViews}
      sessionId="orchard" sending={false} onUserMessage={async () => {}} showAssistantSender={room} {...extra} />;
  }, root);
  let seq = 0;
  return {
    frame(items: FeedItem[], live: FeedLive | null = null) {
      feed.onFrame({ type: "feed_snapshot", seq: ++seq, agentId: "orchard", hasBefore: false, items, live });
    },
    openMap: () => appViews.open(viewKey(view)),
    addPendingSend: feed.addPendingSend,
  };
}

function expectOrder(...elements: Element[]) {
  for (let index = 1; index < elements.length; index++) {
    expect(elements[index - 1].compareDocumentPosition(elements[index]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
}

it("keeps a subagent call in the activity group and shows its progress below it", async () => {
  const call: FeedToolCall = { id: "survey", name: "subagent", status: "running", isError: false,
    arguments: { action: "start", label: "Survey", prompt: "Check the orchard." } };
  vi.mocked(fetchChatSubagents).mockResolvedValueOnce({ items: [] });
  const chat = mount(async () => { throw new Error("no stored detail"); }, "simple", false, {}, true);
  chat.frame([], {
    runId: "turn", text: "", reasoning: [], toolCalls: [call], parts: [{ type: "tool", call }],
  });
  const row = getByRole(root, "button", { name: /Subagent Survey working/ });
  expectOrder(getByRole(root, "button", { name: /1 tool call/ }), row);
  fireEvent.click(row);
  expect(getByText(root, "Check the orchard.")).toBeTruthy();
  expect(getByText(root, "Started")).toBeTruthy();
  expect(queryByRole(root, "button", { name: "Stop subagent" })).toBeNull();
});

it.each([
  ["done", "finished in", "First harvest.", "Finished"],
  ["error", "failed after", "The fixture failed.", "Failed"],
  ["interrupted", "stopped after", undefined, "Stopped"],
] as const)("shows %s outcomes on a completed sync dispatch", async (status, verb, gist, lastStep) => {
  const call: FeedToolCall = { id: "survey", name: "subagent", status: "done", isError: status === "error",
    arguments: { action: "start", label: "Survey", prompt: "Check the orchard." } };
  const detail: FeedDetail = { id: "m_answer", timestamp: finished, text: "Survey closed.", reasoning: [],
    toolCalls: [call], parts: [{ type: "tool", call }] };
  vi.mocked(fetchChatSubagents).mockResolvedValueOnce({ items: [{
    id: "survey-run", toolCallId: call.id, label: "Survey", cwd: "/tmp", prompt: "Initial prompt.",
    status, mode: "sync", profile: "Researcher", cli: "codex", model: "fixture-model",
    startedAt: "2026-10-01T10:00:00.000Z", finishedAt: "2026-10-01T10:00:42.000Z",
    output: "**First harvest.** There were three trees.\n\nThe second paragraph.",
    lastError: status === "error" ? "The fixture failed." : undefined,
    updates: [
      { at: "2026-10-01T10:00:11.000Z", text: "Reading prices.md", kind: "tool" },
      { at: "2026-10-01T10:00:12.000Z", text: "Reading it again", kind: "text" },
    ],
  }] });
  const { frame } = mount(async () => detail, "simple", false, { agentName: "Orchard" }, true);
  frame([{ ...detail, role: "assistant", toolCallCount: 1 }]);
  const row = await waitFor(() => getByRole(root, "button", { name: new RegExp(`Survey ${verb} 0m 42s`) }));
  if (gist) expect(row.textContent).toContain(gist);
  fireEvent.click(row);
  expect(getByText(root, "Researcher · Codex · fixture-model · Orchard waited for the result")).toBeTruthy();
  expect(within(getByRole(root, "list")).getByText(lastStep)).toBeTruthy();
  expect(getByText(root, "Read prices.md")).toBeTruthy();
  expect(getByText(root, "Reading it again")).toBeTruthy();
  expect(queryByText(root, "The second paragraph.")).toBeNull();
  expect(!!queryByText(root, "First harvest. There were three trees.")).toBe(status === "done");
  expect(queryByRole(root, "button", { name: "Stop subagent" })).toBeNull();
});

it("keeps a plain activity group when the extension is disabled", async () => {
  const call: FeedToolCall = { id: "survey", name: "subagent", status: "running", isError: false,
    arguments: { action: "start", label: "Survey" } };
  vi.mocked(fetchChatSubagents).mockResolvedValueOnce(null);
  const { frame } = mount(async () => { throw new Error("no stored detail"); }, "simple", false, {}, true);
  frame([], { runId: "turn", text: "", reasoning: [], toolCalls: [call], parts: [{ type: "tool", call }] });
  await waitFor(() => expect(queryByRole(root, "button", { name: /Subagent Survey working/ })).toBeNull());
  expect(getByRole(root, "button", { name: /1 tool call/ })).toBeTruthy();
});

it.each(["simple", "full"] as const)("shows the stored trace, messages and file in order in %s view", async (mode) => {
  const detail: FeedDetail = {
    id: "m_2", timestamp: started, text: "I’ll look around.\nHere is the orchard map.\nThe orchard is ready.",
    reasoning: ["Where to start?"], toolCalls: [scan, file], parts: [
      { type: "thinking", thinking: "Where to start?" },
      { type: "text", text: "I’ll look around.", timestamp: started },
      { type: "tool", call: scan },
      { type: "text", text: "Here is the orchard map.", timestamp: later },
      { type: "tool", call: file },
      { type: "text", text: "The orchard is ready.", timestamp: finished },
    ],
  };
  const { frame, openMap } = mount(async () => detail, mode);
  frame([{ id: "m_2", role: "assistant", timestamp: started, text: detail.text, toolCallCount: 2 }]);
  await waitFor(() => getByRole(root, "button", { name: /tool call/ }));
  openMap();
  const first = getByText(root, "I’ll look around.");
  const second = getByText(root, "Here is the orchard map.");
  const last = getByText(root, "The orchard is ready.");
  expectOrder(getByRole(root, "button", { name: "Worked" }), first,
    getByRole(root, "button", { name: "Worked · 1 tool call" }), second,
    getByRole(root, "button", { name: /orchard\.png/ }), last);
  expect(queryByRole(root, "button", { name: "Thought" })).toBeNull();
  expect(Array.from(root.querySelectorAll("time"), (time) => time.dateTime)).toEqual([
    "2026-10-01T10:00:00.000Z", "2026-10-01T10:03:00.000Z", "2026-10-01T10:05:00.000Z",
  ]);
  expectOrder(last, getByRole(root, "button", { name: "Copy reply" }));
});

it("puts delivery, stop, time and actions beneath the final reply", () => {
  const branch = vi.fn();
  const { frame } = mount(async () => { throw new Error("no detail"); }, "simple", false, { onStartThread: branch });
  frame([{ id: "m_2", role: "assistant", sender: "Orchard", timestamp: started, text: "Forty pears.", toolCallCount: 0,
    stopped: true, deliveries: [{ surface: "slack", state: "sent" }] }]);
  const time = getByRole(root, "time");
  const thread = getByRole(root, "button", { name: "Start a thread from here" });
  expectOrder(getByText(root, "Forty pears."), getByText(root, "Stopped"), getByText(root, "slack · sent"), time,
    getByRole(root, "button", { name: "Copy reply" }), thread);
  expect(time.title).toMatch(/^Orchard · Thursday, October 1, 2026/);
  fireEvent.click(thread);
  expect(branch).toHaveBeenCalledWith("m_2");
});

it("labels only the stopped reply", () => {
  const { frame } = mount(async () => { throw new Error("no detail"); }, "simple");
  frame([
    { id: "m_1", role: "assistant", timestamp: started, text: "The lantern is lit.", toolCallCount: 0, stopped: true },
    { id: "m_2", role: "assistant", timestamp: later, text: "The path is clear.", toolCallCount: 0 },
  ]);
  expectOrder(getByText(root, "The lantern is lit."), getByText(root, "Stopped"), getByText(root, "The path is clear."));

  frame([{ id: "m_1", role: "assistant", timestamp: started, text: "NO_REPLY", toolCallCount: 0, stopped: true }]);
  expectOrder(getByText(root, "NO_REPLY"), getByText(root, "Stopped"));
});

it("puts Reply between Copy and the thread action, with View run last", async () => {
  const { frame } = mount(async () => { throw new Error("no detail"); }, "simple", true, {
    onStartThread: () => {}, threadLabel: "Reply in thread",
    assistantReplyAction: () => <button type="button">Reply to Pilot</button>,
    assistantActions: (item) => <button type="button" aria-label="View run">{item.id}</button>,
  });
  frame([{ id: "m_2", role: "assistant", sender: "Pilot", timestamp: started, text: "Forty pears.", toolCallCount: 0 }]);
  const run = await waitFor(() => getByRole(root, "button", { name: "View run" }));
  expect(run.closest(".feed-reply-actions")).toBe(getByRole(root, "button", { name: "Copy reply" }).closest(".feed-reply-actions"));
  const reply = getByRole(root, "button", { name: "Reply to Pilot" });
  const thread = getByRole(root, "button", { name: "Reply in thread" });
  expect(thread.getAttribute("data-tip")).toBe("Reply in thread");
  expect(thread.hasAttribute("title")).toBe(false);
  expectOrder(getByRole(root, "button", { name: "Copy reply" }), reply, thread, run);
});

it("opens one message's actions at a time on tap, closes them on a second tap, and ignores taps on buttons", async () => {
  const { frame } = mount(async () => { throw new Error("no detail"); }, "simple");
  frame([
    { id: "m_1", role: "assistant", timestamp: started, text: "Forty pears.", toolCallCount: 0 },
    { id: "m_2", role: "assistant", timestamp: later, text: "Nine plums.", toolCallCount: 0 },
  ]);
  await waitFor(() => getByText(root, "Nine plums."));
  const first = root.querySelector<HTMLElement>('[data-feed-message="m_1"]')!;
  const second = root.querySelector<HTMLElement>('[data-feed-message="m_2"]')!;
  const open = () => [...root.querySelectorAll("[data-feed-message]")].filter((row) => row.classList.contains("feed-row-actions-open"));
  expect(open()).toEqual([]);
  fireEvent.click(getByText(first, "Forty pears."));
  expect(open()).toEqual([first]);
  fireEvent.click(getByText(second, "Nine plums."));
  expect(open()).toEqual([second]);
  fireEvent.click(getByRole(second, "button", { name: "Copy reply" }));
  expect(open()).toEqual([second]);
  fireEvent.click(getByText(second, "Nine plums."));
  expect(open()).toEqual([]);
});

it("holds unordered live calls while detail loads and reconciles each call in stored order", async () => {
  const pending: ((detail: FeedDetail) => void)[] = [];
  const { frame, openMap } = mount(() => new Promise<FeedDetail>((resolve) => pending.push(resolve)), "full");
  const item = (text: string, toolCallCount: number): FeedItem => ({ id: "m_2", role: "assistant", timestamp: started, text, toolCallCount });
  const live = (toolCalls: FeedToolCall[], text = "", reasoning: string[] = []): FeedLive => ({ runId: "orchard", toolCalls, text, reasoning });
  const parent: FeedToolCall = { id: "parent", name: "plan_route", status: "running", isError: false };
  const sibling: FeedToolCall = { id: "sibling", name: "check_weather", status: "running", isError: false };
  const nested = { ...file, parentToolCallId: "parent" };
  const firstText = { type: "text" as const, text: "I’ll look around.", timestamp: started };
  const secondText = { type: "text" as const, text: "Here is the orchard map.", timestamp: later };
  const runningScan = { ...scan, status: "running" as const };
  const doneScan = { ...scan, result: { text: "The gate is clear." } };
  const firstDetail: FeedDetail = {
    id: "m_2", timestamp: started, text: firstText.text, reasoning: [], toolCalls: [runningScan],
    parts: [firstText, { type: "tool", call: runningScan }],
  };
  frame([item(firstText.text, 1)], live([doneScan]));
  await waitFor(() => expect(pending).toHaveLength(1));
  expect(getByText(root, firstText.text)).toBeTruthy();
  expect(queryByRole(root, "button", { name: /tool call/ })).toBeNull();
  pending.shift()!(firstDetail);
  const scanning = await waitFor(() => getByRole(root, "button", { name: "Working · 1 tool call" }));
  expectOrder(getByText(root, firstText.text), scanning);
  expect(queryAllByRole(root, "button", { name: /1 tool call/ })).toHaveLength(1);
  getByRole(root, "button", { name: "Calling tools" }).click();
  getByRole(root, "button", { name: /scan[ _]orchard/i }).click();
  expect(getByText(root, "The gate is clear.")).toBeTruthy();

  const text = "I’ll look around.\nHere is the orchard map.";
  frame([item(text, 4)], live([parent, sibling, nested], secondText.text));
  await waitFor(() => expect(pending).toHaveLength(1));
  const second = getByText(root, secondText.text);
  expectOrder(getByText(root, firstText.text), scanning, second);
  expect(queryByRole(root, "button", { name: /orchard\.png/ })).toBeNull();
  expect(queryAllByRole(root, "button", { name: /tool call/ })).toEqual([scanning]);

  const saved = [doneScan, parent, nested, sibling];
  pending.shift()!({ ...firstDetail, text, toolCalls: saved, parts: [
    firstText, { type: "tool", call: doneScan }, secondText,
    { type: "tool", call: parent }, { type: "tool", call: nested }, { type: "tool", call: sibling },
  ] });
  await waitFor(() => expect(queryAllByRole(root, "button", { name: /tool call/ })).toHaveLength(3));
  openMap();
  const groups = queryAllByRole(root, "button", { name: /tool call/ });
  const card = getByRole(root, "button", { name: /orchard\.png/ });
  expectOrder(getByText(root, firstText.text), groups[0], getByText(root, secondText.text), groups[1], card, groups[2]);
  expect(queryByText(root, "I’ll look around. Here is the orchard map.")).toBeNull();

  frame([item(text, 4)], live([], "Ready to hand this over.", ["Review the map."]));
  groups[2].click();
  expectOrder(card, getByRole(root, "button", { name: "Thought" }), getByText(root, "Ready to hand this over."));
});

it("places a live-only nested file after its stored parent and before the next top-level call", async () => {
  const parent: FeedToolCall = { id: "parent", name: "plan_route", status: "running", isError: false };
  const sibling: FeedToolCall = { id: "sibling", name: "check_weather", status: "running", isError: false };
  const detail: FeedDetail = {
    id: "m_2", timestamp: started, text: "Here is the orchard map.", reasoning: [], toolCalls: [parent, sibling],
    parts: [{ type: "text", text: "Here is the orchard map.", timestamp: started }, { type: "tool", call: parent }, { type: "tool", call: sibling }],
  };
  const { frame, openMap } = mount(async () => detail, "full");
  frame([{ id: "m_2", role: "assistant", timestamp: started, text: detail.text, toolCallCount: 2 }], {
    text: "", reasoning: [], toolCalls: [parent, sibling, { ...file, parentToolCallId: parent.id }],
  });
  await waitFor(() => getByRole(root, "button", { name: /Working.*tool call/ }));
  openMap();
  const card = getByRole(root, "button", { name: /orchard\.png/ });
  getByRole(root, "button", { name: "Worked · 1 tool call" }).click();
  getByRole(root, "button", { name: "Called tools" }).click();
  getByRole(root, "button", { name: "Calling tools" }).click();
  expectOrder(getByText(root, "Here is the orchard map."), getByRole(root, "button", { name: /plan[ _]route/i }),
    card, getByRole(root, "button", { name: /check[ _]weather/i }));
});

it("shows how long a settled Durable tool call worked", async () => {
  const call = { ...scan, startedAt: started, endedAt: started + 12_000, result: { text: "Orchard scanned." } };
  const detail: FeedDetail = {
    id: "m_2", text: "The orchard is ready.", timestamp: finished, reasoning: [], toolCalls: [call],
    parts: [{ type: "tool", call }],
  };
  const { frame } = mount(async () => detail, "simple");
  frame([{ id: "m_2", role: "assistant", timestamp: finished, text: detail.text, toolCallCount: 1 }]);
  await waitFor(() => getByRole(root, "button", { name: "Worked for 12s · 1 tool call" }));
});

it("uses the existing flat display for a Room answer with an empty parts list", async () => {
  const detail: FeedDetail = {
    id: "m_2", text: "The orchard is ready.", timestamp: started, reasoning: [], toolCalls: [scan], parts: [],
  };
  const { frame } = mount(async () => detail, "simple", true);
  frame([{ id: "m_2", role: "assistant", timestamp: started, text: detail.text, sender: "Surveyor", toolCallCount: 1 }]);
  const trace = await waitFor(() => getByRole(root, "button", { name: "Worked · 1 tool call" }));
  expectOrder(getByText(root, "Surveyor"), trace, getByText(root, "The orchard is ready."));
  expect(root.querySelector("time")?.dateTime).toBe("2026-10-01T10:00:00.000Z");
});

it("shows a file-bearing call as an ordinary tool in a read-only run bookmark", async () => {
  const detail: FeedDetail = {
    id: "m_2", timestamp: started, text: "Here is the orchard map.", reasoning: [], toolCalls: [file],
    parts: [{ type: "text", text: "Here is the orchard map.", timestamp: started }, { type: "tool", call: file }],
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(String(url).includes("/messages/") ? detail : {
    run: { name: "Orchard handoff", surface: "job", startedAt: started }, live: null, hasBefore: false, hasAfter: false,
    items: [{ id: "m_2", role: "assistant", timestamp: started, text: detail.text, toolCallCount: 1 }],
  })));
  dispose = render(() => <MemoryRouter>
    <Route path="/" component={() => <RunViewer agentId="orchard" run="job:orchard:1" />} />
  </MemoryRouter>, root);
  await waitFor(() => getByRole(root, "heading", { name: "Orchard handoff" }));
  const group = await waitFor(() => getByRole(root, "button", { name: "Worked · 1 tool call" }));
  group.click();
  getByRole(root, "button", { name: "Called tools" }).click();
  expectOrder(getByText(root, "Here is the orchard map."), getByText(root, "Called tool: Send file"));
  expect(queryByText(root, "Loading view…")).toBeNull();
});

it("continues a live answer and its checklist below a memory refresh", async () => {
  const plan: FeedLive["plan"] = { steps: [{ id: "finish", text: "Finish the orchard survey", status: "in_progress" }] };
  const previous: FeedItem = { id: "m_2", role: "assistant", timestamp: started, text: "The first row is clear.", toolCallCount: 0, plan };
  const seam: FeedItem = {
    id: "m_3", role: "seam", timestamp: later, text: "Context compacted", reason: "threshold", carried: { firstKept: "m_2", indexed: 0 },
  };
  const { frame } = mount(async () => { throw new Error("This answer has no visible tools"); }, "simple");
  frame([previous, seam], { text: "I’ll check the second row.", reasoning: [], toolCalls: [], plan });
  const divider = getByRole(root, "button", { name: /Memory refreshed/ });
  const next = getByText(root, "I’ll check the second row.");
  expectOrder(getByText(root, "The first row is clear."), divider, next, getByText(root, "Finish the orchard survey"));

  frame([{ ...previous, plan: undefined }, seam, {
    id: "m_4", role: "assistant", timestamp: finished, text: "The second row is clear.", toolCallCount: 0, plan,
  }]);
  expectOrder(getByText(root, "The first row is clear."), divider, getByText(root, "The second row is clear."), getByText(root, "Finish the orchard survey"));
});

it("keeps a visible live result while the next detail request is pending", async () => {
  const call = { ...scan, status: "running" as const };
  const detail: FeedDetail = {
    id: "m_2", timestamp: started, text: "I’ll look around.", reasoning: [], toolCalls: [call],
    parts: [{ type: "text", text: "I’ll look around.", timestamp: started }, { type: "tool", call }],
  };
  const pending: ((detail: FeedDetail) => void)[] = [];
  const { frame } = mount(() => new Promise<FeedDetail>((resolve) => pending.push(resolve)), "full");
  const saved: FeedItem = { id: "m_2", role: "assistant", timestamp: started, text: detail.text, toolCallCount: 1 };
  frame([saved], { text: "", reasoning: [], toolCalls: [{ ...scan, result: { text: "The gate is clear." } }] });
  await waitFor(() => expect(pending).toHaveLength(1));
  pending.shift()!(detail);
  await waitFor(() => getByRole(root, "button", { name: "Working · 1 tool call" }));
  getByRole(root, "button", { name: "Calling tools" }).click();
  getByRole(root, "button", { name: /scan[ _]orchard/i }).click();
  expect(getByText(root, "The gate is clear.")).toBeTruthy();

  frame([saved], { text: "", reasoning: [], toolCalls: [] });
  await waitFor(() => expect(pending).toHaveLength(1));
  expect(getByText(root, "The gate is clear.")).toBeTruthy();
  expect(queryAllByRole(root, "button", { name: /scan[ _]orchard/i })).toHaveLength(1);
});

it("does not append an older live partial after detail already contains newer messages", async () => {
  const detail: FeedDetail = {
    id: "m_2", timestamp: started, text: "I’ll look around.\nThe gate is clear.\nThe orchard is ready.",
    reasoning: [], toolCalls: [scan], parts: [
      { type: "text", text: "I’ll look around.", timestamp: started }, { type: "tool", call: scan },
      { type: "text", text: "The gate is clear.", timestamp: later },
      { type: "text", text: "The orchard is ready.", timestamp: finished },
    ],
  };
  const { frame } = mount(async () => detail, "simple");
  frame([{ id: "m_2", role: "assistant", timestamp: started, text: "I’ll look around.", toolCallCount: 1 }],
    { text: "The gate is clear.", reasoning: [], toolCalls: [] });
  const last = await waitFor(() => getByText(root, "The orchard is ready."));
  expectOrder(getByText(root, "I’ll look around."), getByText(root, "The gate is clear."), last);
});

const img = (filename: string, fileId?: string) => ({ filename, mimeType: "image/png", ...(fileId && { fileId }) });
const sent = (text: string, attachments: { filename: string; mimeType: string; fileId?: string }[]): FeedItem =>
  ({ id: "m_1", role: "user", sender: "Local user", timestamp: started, text, attachments });
const noLoad = async () => { throw new Error("no detail"); };

it("formats settled and pending user messages, keeping typed HTML and media as text", async () => {
  const markdown = [
    "> Check the orchard",
    "",
    "Use `pear`, *ripe*, and **fresh**.\nNext line.",
    "",
    "```text\ncollect pears\n```",
    "",
    "- Basket",
    "",
    "| Fruit | Count |\n| --- | --- |\n| Pear | 3 |",
    "",
    '<script>"orchard"</script>',
    "",
    '[<img>](https://example.invalid "A \\"small\\" orchard")',
    "![Tile](https://example.invalid/tile.png) [Map](/api/media/download/map.pdf)",
  ].join("\n");
  const { frame, addPendingSend } = mount(noLoad, "simple");
  frame([sent(markdown, []), { ...sent("ok", []), id: "m_2", timestamp: later }]);
  addPendingSend(markdown);

  const bubbles = await waitFor(() => {
    const rows = [...root.querySelectorAll<HTMLElement>(".message.user")];
    expect(rows).toHaveLength(3);
    return rows;
  });
  expect([...bubbles[1].querySelectorAll(".content > *")].map((element) => [element.tagName, element.textContent]))
    .toEqual([["P", "ok"]]);
  for (const bubble of [bubbles[0], bubbles[2]]) {
    expect(bubble.querySelector("blockquote p")?.textContent).toBe("Check the orchard");
    expect(bubble.querySelector("p code")?.textContent).toBe("pear");
    expect(bubble.querySelector("em")?.textContent).toBe("ripe");
    expect(bubble.querySelector("strong")?.textContent).toBe("fresh");
    expect(bubble.querySelector("p code")?.parentElement?.querySelector("br")).toBeTruthy();
    expect(bubble.querySelector("pre code")?.textContent).toBe("collect pears\n");
    expect(getByRole(bubble, "button", { name: "Copy code" })).toBeTruthy();
    expect(bubble.querySelector("ul li")?.textContent).toBe("Basket");
    expect(bubble.querySelector("tbody td")?.textContent).toBe("Pear");
    const link = getByRole(bubble, "link", { name: "<img>" });
    expect(link.getAttribute("title")).toBe('A "small" orchard');
    expect(bubble.querySelectorAll("a")).toHaveLength(1);
    expect(bubble.querySelector("script, img")).toBeNull();
    expect(bubble.textContent).toContain('<script>"orchard"</script>');
    expect(bubble.textContent).toContain("Tile Map");
  }
});

it("copies a formatted user message with the existing rich and plain clipboard formats", async () => {
  const write = vi.fn<(items: ClipboardItem[]) => Promise<void>>().mockResolvedValue(undefined);
  vi.stubGlobal("ClipboardItem", class {
    constructor(public data: Record<string, Blob>) {}
  });
  vi.stubGlobal("navigator", { ...navigator, clipboard: { write } });
  mount(noLoad, "simple", false, { showUserActions: true })
    .frame([sent("> **Orchard**\n\n[Map](/api/media/download/map.pdf)", [])]);
  fireEvent.click(await waitFor(() => getByRole(root, "button", { name: "Copy message" })));
  await waitFor(() => expect(write).toHaveBeenCalledOnce());
  const item = write.mock.calls[0][0][0] as unknown as { data: Record<string, Blob> };
  const read = (type: string) => new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(item.data[type]);
  });
  expect(await read("text/plain")).toBe("Orchard\n\nMap (/api/media/download/map.pdf)");
  expect(await read("text/html")).toContain("<p><a href=\"/api/media/download/map.pdf\">Map</a></p>");
  expect(await read("text/html")).toContain("<p><strong>Orchard</strong></p>");
});

it.each([
  ["a send with an empty message", "Attachments: tile.png"],
  ["the composer placeholder", "Attached file(s).\n\nAttachments: tile.png"],
])("shows an image-only send (%s) as a thumbnail without a bubble or file name", async (_name, text) => {
  mount(noLoad, "simple").frame([sent(text, [img("tile.png", "f1")])]);
  const button = await waitFor(() => getByRole(root, "button", { name: "Open tile.png" }));
  expect(button.querySelector("img")?.getAttribute("src")).toBe("/api/media/download/f1");
  const bubble = root.querySelector(".message.user")!;
  expect(bubble.classList.contains("image-only")).toBe(true);
  expect(bubble.querySelector(".content")).toBeNull();
  expect(getByRole(root, "time").title).toMatch(/^Local user · /);
  expect(root.textContent).not.toContain("tile.png");
  expect(root.textContent).not.toContain("Attached file(s).");
  expectOrder(button, bubble);
});

it("keeps typed text and lists non-image files under the thumbnails", async () => {
  mount(noLoad, "simple").frame([sent("Look at these\n\nAttachments: a.png, b.png, plan.pdf",
    [img("a.png", "f1"), img("b.png", "f2"), { filename: "plan.pdf", mimeType: "application/pdf", fileId: "f3" }])]);
  await waitFor(() => getByRole(root, "button", { name: "Open a.png" }));
  expect(queryAllByRole(root, "button", { name: /^Open / })).toHaveLength(2);
  expect(root.querySelector(".message.user")?.classList.contains("image-only")).toBe(false);
  expect([...root.querySelectorAll(".message.user .content p")].map((p) => p.textContent))
    .toEqual(["Look at these", "Attachments: plan.pdf"]);
});

it("drops only a thumbnail that fails to load and names that file in the text", async () => {
  mount(noLoad, "simple").frame([sent("Attachments: a.png, b.png", [img("a.png", "f1"), img("b.png", "f2")])]);
  const first = await waitFor(() => getByRole(root, "button", { name: "Open a.png" }));
  fireEvent.error(first.querySelector("img")!);
  await waitFor(() => expect(queryByRole(root, "button", { name: "Open a.png" })).toBeNull());
  expect(getByRole(root, "button", { name: "Open b.png" })).toBeTruthy();
  expect(root.querySelector(".message.user .content p")?.textContent).toBe("Attachments: a.png");
});

it("renders today's text when no attachment can be a thumbnail", async () => {
  mount(noLoad, "simple").frame([sent("Look\n\nAttachments: tile.png", [img("tile.png")])]);
  await waitFor(() => expect([...root.querySelectorAll(".message.user .content p")].map((p) => p.textContent))
    .toEqual(["Look", "Attachments: tile.png"]));
  expect(queryAllByRole(root, "button", { name: /^Open / })).toHaveLength(0);
});

it("opens the viewer on the clicked image with only this message's images", async () => {
  mount(noLoad, "simple").frame([sent("Attachments: a.png, b.png", [img("a.png", "f1"), img("b.png", "f2")])]);
  fireEvent.click(await waitFor(() => getByRole(root, "button", { name: "Open b.png" })));
  const dialog = await waitFor(() => getByRole(document.body, "dialog"));
  expect(dialog.textContent).toContain("b.png");
  expect(dialog.textContent).toContain("2 / 2");
});

it("keeps the open viewer steady when a thumbnail fails to load afterwards", async () => {
  mount(noLoad, "simple").frame([sent("Attachments: a.png, b.png", [img("a.png", "f1"), img("b.png", "f2")])]);
  const second = await waitFor(() => getByRole(root, "button", { name: "Open b.png" }));
  fireEvent.click(second);
  const dialog = await waitFor(() => getByRole(document.body, "dialog"));
  fireEvent.error(root.querySelector("img[alt='a.png']")!);
  await waitFor(() => expect(queryByRole(root, "button", { name: "Open a.png" })).toBeNull());
  expect(dialog.textContent).toContain("b.png");
  expect(dialog.textContent).toContain("2 / 2");
});

const narrate = (text: string): FeedPart => ({ type: "text", text, timestamp: started });
const runCalls = (status: "running" | "done" = "done"): FeedToolCall[] => [
  { id: "read", name: "read_tray", status, isError: false },
  { id: "water", name: "water_tray", status, isError: false },
];
const runParts = (calls: FeedToolCall[]): FeedPart[] => [
  narrate("Reading the trays."), { type: "tool", call: calls[0] },
  narrate("Now watering."), { type: "thinking", thinking: "Which tray?" }, { type: "tool", call: calls[1] },
  narrate("All watered."),
];
const liveRun = (parts: FeedPart[], calls: FeedToolCall[]): FeedLive => ({
  runId: "orchard", toolCalls: calls, reasoning: ["Which tray?"],
  text: "Reading the trays.\nNow watering.\nAll watered.", parts,
});

it("shows live narration between the activity groups it happened around, with no stored answer yet", async () => {
  const { frame } = mount(async () => { throw new Error("no detail"); }, "full");
  const calls = runCalls();
  frame([], liveRun(runParts(calls), calls));
  const first = await waitFor(() => getByText(root, "Reading the trays."));
  const groups = queryAllByRole(root, "button", { name: /tool call/ });
  expect(groups).toHaveLength(2);
  expectOrder(first, groups[0], getByText(root, "Now watering."), groups[1], getByText(root, "All watered."));
});

it("keeps the same narration order through live, settled-without-detail and settled-with-detail", async () => {
  const pending: ((detail: FeedDetail) => void)[] = [];
  const { frame } = mount(() => new Promise<FeedDetail>((resolve) => pending.push(resolve)), "full");
  const calls = runCalls();
  const parts = runParts(calls);
  const check = () => {
    expect(queryAllByRole(root, "button", { name: /tool call/ })).toHaveLength(2);
    expect(root.textContent!.match(/Reading the trays\./g)).toHaveLength(1);
    expect(root.textContent!.match(/Now watering\./g)).toHaveLength(1);
    expect(root.textContent!.match(/All watered\./g)).toHaveLength(1);
    const groups = queryAllByRole(root, "button", { name: /tool call/ });
    expectOrder(getByText(root, "Reading the trays."), groups[0], getByText(root, "Now watering."), groups[1], getByText(root, "All watered."));
  };
  const live = liveRun(parts, calls);
  frame([], live);
  await waitFor(check);
  const stored: FeedItem = { id: "m_2", role: "assistant", timestamp: started, text: "Reading the trays.\nNow watering.\nAll watered.", toolCallCount: 2 };
  frame([stored], null);
  await waitFor(() => expect(pending).toHaveLength(1));
  check();
  pending.shift()!({ id: "m_2", timestamp: started, text: stored.text, reasoning: ["Which tray?"], toolCalls: calls, parts });
  await waitFor(() => expect(root.querySelector(".feed-row")).toBeTruthy());
  await waitFor(check);
});

it("keeps narration visible and shows the silent notice for a NO_REPLY final part", async () => {
  const calls = runCalls().slice(0, 1);
  const parts: FeedPart[] = [narrate("Checking the tray."), { type: "tool", call: calls[0] }, narrate("NO_REPLY")];
  const text = "Checking the tray.\nNO_REPLY";
  const { frame } = mount(async () => ({ id: "m_2", timestamp: started, text, reasoning: [], toolCalls: calls, parts }), "full");
  frame([{ id: "m_2", role: "assistant", timestamp: started, text, toolCallCount: 1 }]);
  await waitFor(() => getByText(root, "Checking the tray."));
  expect(getByText(root, /chose not to reply anything/)).toBeTruthy();
  expect(queryByText(root, "NO_REPLY")).toBeNull();
});

it("keeps narration and the silent notice on reload while detail is still loading", async () => {
  const calls = runCalls().slice(0, 1);
  const pending: ((detail: FeedDetail) => void)[] = [];
  const parts: FeedPart[] = [narrate("Checking the tray."), { type: "tool", call: calls[0] }, narrate("NO_REPLY\n")];
  const text = "Checking the tray.\nNO_REPLY\n";
  const { frame } = mount(() => new Promise<FeedDetail>((resolve) => pending.push(resolve)), "full");
  frame([{ id: "m_2", role: "assistant", timestamp: started, text, reply: "NO_REPLY\n", toolCallCount: 1 }]);
  const check = () => {
    expect(getByText(root, "Checking the tray.")).toBeTruthy();
    expect(getByText(root, /chose not to reply anything/)).toBeTruthy();
    expect(queryByText(root, "NO_REPLY")).toBeNull();
  };
  await waitFor(check);
  pending.shift()!({ id: "m_2", timestamp: started, text, reasoning: [], toolCalls: calls, parts });
  await waitFor(check);
});

it("does not call a multiline final answer ending in NO_REPLY silent while detail is loading", async () => {
  const calls = runCalls().slice(0, 1);
  const { frame } = mount(() => new Promise<FeedDetail>(() => {}), "full");
  const reply = "To stay quiet, answer with\nNO_REPLY";
  frame([{ id: "m_2", role: "assistant", timestamp: started, text: "Checking the tray.\n" + reply, reply, toolCallCount: calls.length }]);
  await waitFor(() => getByText(root, "Checking the tray."));
  expect(queryByText(root, /chose not to reply anything/)).toBeNull();
  expect(root.textContent).toContain("To stay quiet, answer with");
});

it("shows the settled final reply, not the last live draft, while detail is still loading", async () => {
  const calls = runCalls().slice(0, 1);
  const live: FeedLive = {
    runId: "orchard", toolCalls: calls, reasoning: [], text: "Checking the tray.\nDraft",
    parts: [narrate("Checking the tray."), { type: "tool", call: calls[0] }, narrate("Draft")],
  };
  const { frame } = mount(() => new Promise<FeedDetail>(() => {}), "full");
  frame([], live);
  await waitFor(() => getByText(root, "Draft"));
  frame([{ id: "m_2", role: "assistant", timestamp: started, text: "Checking the tray.\nNO_REPLY", reply: "NO_REPLY", toolCallCount: 1 }], null);
  await waitFor(() => getByText(root, /chose not to reply anything/));
  expect(getByText(root, "Checking the tray.")).toBeTruthy();
  expect(queryByText(root, "Draft")).toBeNull();
});

it("shows a changed settled final reply in place of the live draft while detail is loading", async () => {
  const calls = runCalls().slice(0, 1);
  const live: FeedLive = {
    runId: "orchard", toolCalls: calls, reasoning: [], text: "Checking the tray.\nDraft",
    parts: [narrate("Checking the tray."), { type: "tool", call: calls[0] }, narrate("Draft")],
  };
  const { frame } = mount(() => new Promise<FeedDetail>(() => {}), "full");
  frame([], live);
  await waitFor(() => getByText(root, "Draft"));
  frame([{ id: "m_2", role: "assistant", timestamp: started, text: "Checking the tray.\nTray is fine.", reply: "Tray is fine.", toolCallCount: 1 }], null);
  await waitFor(() => getByText(root, "Tray is fine."));
  expect(queryByText(root, "Draft")).toBeNull();
});

it("puts the settled final reply after a trailing tool call, before and after detail arrives", async () => {
  const calls = runCalls().slice(0, 1);
  const parts: FeedPart[] = [narrate("Checking"), { type: "tool", call: calls[0] }];
  const live: FeedLive = { runId: "orchard", toolCalls: calls, reasoning: [], text: "Checking", parts };
  const pending: ((detail: FeedDetail) => void)[] = [];
  const { frame } = mount(() => new Promise<FeedDetail>((resolve) => pending.push(resolve)), "full");
  frame([], live);
  await waitFor(() => getByText(root, "Checking"));
  const text = "Checking\nDone";
  frame([{ id: "m_2", role: "assistant", timestamp: started, text, toolCallCount: 1 }], null);
  await waitFor(() => getByText(root, "Done"));
  const check = () => expectOrder(getByText(root, "Checking"), getByRole(root, "button", { name: /tool call/ }), getByText(root, "Done"));
  check();
  await waitFor(() => expect(pending).toHaveLength(1));
  pending.shift()!({ id: "m_2", timestamp: started, text, reasoning: [], toolCalls: calls, parts: [...parts, narrate("Done")] });
  await waitFor(() => expect(root.querySelector(".feed-row")).toBeTruthy());
  await waitFor(check);
  expect(root.textContent!.match(/Done/g)).toHaveLength(1);
});

it("shows only activity for an empty settled reply, while detail is pending and after it resolves", async () => {
  const calls = runCalls().slice(0, 1);
  const parts: FeedPart[] = [narrate("Checking"), { type: "tool", call: calls[0] }, { type: "thinking", thinking: "Hmm" }];
  const live: FeedLive = { runId: "orchard", toolCalls: calls, reasoning: ["Hmm"], text: "Checking", parts };
  const pending: ((detail: FeedDetail) => void)[] = [];
  const { frame } = mount(() => new Promise<FeedDetail>((resolve) => pending.push(resolve)), "full");
  frame([], live);
  await waitFor(() => getByText(root, "Checking"));
  frame([{ id: "m_2", role: "assistant", timestamp: started, text: "", toolCallCount: 1 }], null);
  await waitFor(() => expect(queryByText(root, "Checking")).toBeNull());
  await waitFor(() => expect(pending).toHaveLength(1));
  pending.shift()!({ id: "m_2", timestamp: started, text: "", reasoning: ["Hmm"], toolCalls: calls, parts: [{ type: "tool", call: calls[0] }, { type: "thinking", thinking: "Hmm" }] });
  await waitFor(() => expect(root.querySelector(".feed-row")).toBeTruthy());
  expect(queryByText(root, "Checking")).toBeNull();
});

it("shows Steering across the pending echo and Steered when the turn ends", () => {
  const { frame, addPendingSend } = mount(async () => { throw new Error("no detail"); }, "simple", false, { agentName: "Iris" });
  const first: FeedItem = { id: "m_1", role: "user", sender: "Local user", timestamp: started, text: "Check the orchard" };
  const followUp: FeedItem = { ...first, id: "m_2", timestamp: later, text: "Start with the pears", inTurn: "steer" };
  const live = { text: "", reasoning: [], toolCalls: [] };

  frame([first], live);
  addPendingSend("Start with the pears");
  const pending = getByText(root, "Steering");
  expect(pending.parentElement?.textContent).not.toContain("Local user");
  expect(pending.getAttribute("title")).toBe("Sent into Iris's current turn. Iris reads it before the next step.");
  expect(pending.querySelector(".lucide-corner-down-right")).toBeTruthy();

  frame([first, followUp, { id: "m_3", role: "seam", timestamp: later, text: "Context compacted", reason: "threshold", carried: { firstKept: "m_2", indexed: 0 } }], live);
  const placed = getByText(root, "Steering");
  expectOrder(getByText(root, "Start with the pears"), placed);
  expect(placed.parentElement?.textContent).toBe("Steering");
  frame([first, followUp]);
  expect(queryByText(root, "Steering")).toBeNull();
  expect(getByText(root, "Steered").getAttribute("title")).toBe(pending.getAttribute("title"));
});

it("shows a queue downgrade in the pending footer and removes it when placed", () => {
  const { frame, addPendingSend } = mount(async () => { throw new Error("no detail"); }, "simple", false, { agentName: "Iris" });
  frame([], { text: "", reasoning: [], toolCalls: [] });
  const pending = addPendingSend("Start over", "interrupt");
  const interrupting = getByText(root, "Interrupting");
  expect(interrupting.getAttribute("title")).toBe("Stopped Iris's current turn. It starts again from this message.");
  expect(interrupting.querySelector(".lucide-hand")).toBeTruthy();

  pending.setInTurn("queue");
  expect(queryByText(root, "Interrupting")).toBeNull();
  const queued = getByText(root, "Queued");
  expect(queued.querySelector(".lucide-clock")).toBeTruthy();
  expect(queued.getAttribute("title")).toBe("Iris answers this after finishing the current turn.");

  frame([{ id: "m_1", role: "user", sender: "Local user", timestamp: later, text: "Start over" }]);
  expect(queryByText(root, "Queued")).toBeNull();
  expect(getByText(root, "Start over")).toBeTruthy();
});

it.each([false, true])("only shows the stored interrupt label outside rooms (room: %s)", (room) => {
  const { frame } = mount(async () => { throw new Error("no detail"); }, "simple", room,
    room ? { userAvatar: () => <span>Avatar</span> } : {});
  frame([{ id: "m_1", role: "user", sender: "Local user", timestamp: later, text: "Start over", inTurn: "interrupt" }]);
  if (room) {
    expect(getByText(root, "Avatar")).toBeTruthy();
    expect(queryByText(root, "Interrupted the agent")).toBeNull();
  } else {
    const label = getByText(root, "Interrupted the agent");
    expect(label.querySelector(".lucide-hand")).toBeTruthy();
    expect(label.getAttribute("title")).toBe("Stopped the agent's current turn. It starts again from this message.");
  }
});

it("shows a room completion with a status and duration and no disclosure control", async () => {
  const chat = mount(async () => { throw new Error("no stored detail"); }, "simple", true);
  chat.frame([{
    id: "r_2", role: "event", kind: "subagent-completion", timestamp: 1000,
    label: "North tally", status: "error", durationMs: 12000, text: "Subagent North tally failed in 12 s.",
  }]);
  await waitFor(() => expect(getByRole(root, "img", { name: /failed/i })).toBeTruthy());
  expect(root.textContent).toContain("Subagent North tally failed");
  expect(root.textContent).toContain("0m 12s");
  expect(queryByRole(root, "button", { name: /north tally|copy run id/i })).toBeNull();
});

it("gives a custom user row the room thumbnails followed by its caption and document names", () => {
  const chat = mount(async () => { throw new Error("no stored detail"); }, "simple", true, {
    resolveUserAttachmentUrl: (image) => "/api/rooms/orchard/files/" + image.fileId,
    userContent: (_item, images) => <>
      <UserImageThumbnails images={images?.thumbs() ?? []} onError={(file) => images?.fail(file)}
        resolveUrl={images?.resolveUrl} />
      <p>{images?.text() ?? _item().text}</p>
    </>,
  });
  chat.frame([sent("Check the orchard.\n\nAttachments: tree.png, notes.md", [
    { fileId: "room-tree", filename: "tree.png", mimeType: "image/png" },
    { fileId: "room-notes", filename: "notes.md", mimeType: "text/markdown" },
  ])]);
  const image = getByRole(root, "img", { name: "tree.png" });
  expect(image.getAttribute("src")).toBe("/api/rooms/orchard/files/room-tree");
  expectOrder(image, getByText(root, "Check the orchard. Attachments: notes.md"));
  fireEvent.error(image);
  expect(getByText(root, "Check the orchard. Attachments: tree.png, notes.md")).toBeTruthy();
});

it.each([
  ["slack", "Slack"],
  ["discord", "Discord"],
  ["mattermost", "Mattermost"],
] as const)("attributes a %s DM above the message and leaves web messages unlabelled", (surface, name) => {
  const { frame } = mount(async () => { throw new Error("no detail"); }, "simple");
  frame([
    { id: "dm", role: "user", timestamp: started, sender: "Orchard keeper", text: "Check the pears.", surface },
    { id: "web", role: "user", timestamp: later, sender: "Orchard keeper", text: "Check the plums.", surface: "web" },
  ]);
  const source = getByText(root, `via ${name} · DM`);
  expectOrder(getByRole(root, "img", { name }), source);
  expectOrder(source, getByText(root, "Check the pears."));
  expect(getAllByText(root, /^via .* · DM$/)).toEqual([source]);
});

it("keeps the room sender head when a message arrives from Slack", () => {
  const { frame } = mount(async () => { throw new Error("no detail"); }, "simple", true, {
    userAvatar: () => <span>Avatar</span>,
  });
  frame([{ id: "dm", role: "user", timestamp: started, sender: "Orchard keeper", text: "Check the pears.", surface: "slack" }]);
  expectOrder(getByText(root, "Avatar"), getByText(root, "Orchard keeper"));
  expect(queryByText(root, "via Slack · DM")).toBeNull();
});

it.each([true, false])("places the sender in the time tooltip and respects thread availability (%s)", (canBranch) => {
  const branch = vi.fn();
  const { frame } = mount(async () => { throw new Error("no detail"); }, "simple", false, {
    showUserActions: true, onStartThread: canBranch ? branch : undefined,
  });
  frame([{ id: "dm", role: "user", timestamp: new Date(2026, 9, 1, 10).getTime(), sender: "Orchard keeper", text: "Check the pears." }]);
  const time = getByRole(root, "time");
  expect(time.title).toMatch(/^Orchard keeper · Thursday, October 1, 2026/);
  expect(queryByText(root, /Orchard keeper/)).toBeNull();
  const copy = getByRole(root, "button", { name: "Copy message" });
  expectOrder(getByText(root, "Check the pears."), time, copy);
  const thread = queryByRole(root, "button", { name: "Start a thread from here" });
  if (canBranch) {
    expectOrder(copy, thread!);
    fireEvent.click(thread!);
    expect(branch).toHaveBeenCalledWith("dm");
  } else {
    expect(thread).toBeNull();
  }
});
