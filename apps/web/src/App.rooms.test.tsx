// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import App from "./App";
import { saveDurableMode } from "./api/durable-mode";
import { resetCapabilitiesForTests } from "./lib/capabilities";
import { setDetailLevel } from "./lib/detail-level";
import { setSidebarCollapsed } from "./lib/layout";

const authSession = vi.hoisted(() => ({ user: undefined as { id: string; name: string } | undefined }));
vi.mock("./auth/client", () => ({
  useSession: () => () => ({ isPending: false, data: authSession.user ? { user: authSession.user } : null }),
}));

let root: HTMLElement;
let dispose: (() => void) | undefined;
const path = "/api/rooms/orchard";
const room = { id: "orchard", name: "Orchard", role: "owner", ownerUserId: "local",
  owner: { id: "local", name: "You" }, people: [], shares: [], agents: [{ id: "pilot", name: "Pilot" }] };
const feed = { items: [], hasBefore: false, hasAfter: false, live: null, roomRuns: [], roomQueued: [] };

class Socket {
  static OPEN = 1;
  static CONNECTING = 0;
  static sockets: Socket[] = [];
  readyState = 0;
  requests: unknown[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor() {
    Socket.sockets.push(this);
    queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
  }
  send(data: string) { this.requests.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  frame(frame: object) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}

function routes(handler?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const custom = handler?.(url, init);
    if (custom) return custom;
    if (url === "/api/capabilities") return Response.json({ multiUser: false, extensions: {}, agents: [], version: 2 });
    if (url === "/api/me/durable-mode") return Response.json({ enabled: true });
    if (url === "/api/me/sidebar-order") return Response.json({ agentIds: [] });
    if (url === "/api/me/agent-activity") return Response.json({ agents: {} });
    if (url === "/api/relay/gateways") return Response.json({ gateways: [] });
    if (url === "/api/rooms") return Response.json({ items: [{ ...room, pinned: false, unread: false, working: false }] });
    if (url === path) return Response.json(room);
    if (url === path + "/threads") return Response.json({ items: [] });
    if (url.startsWith(path + "/feed?")) return Response.json(feed);
    return Response.json([]);
  }));
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  Socket.sockets = [];
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("scrollTo", vi.fn());
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} });
  history.replaceState({}, "", "/rooms/orchard");
  root = document.body.appendChild(document.createElement("div"));
});

afterEach(() => {
  dispose?.();
  authSession.user = undefined;
  root.remove();
  resetCapabilitiesForTests();
  vi.unstubAllGlobals();
});

it("waits for the Durable preference before redirecting an opted-out deep link", async () => {
  const preference = Promise.withResolvers<Response>();
  routes((url, init) => {
    if (url === "/api/me/durable-mode" && init?.method !== "PUT") return preference.promise;
  });
  history.replaceState({}, "", "/rooms/Mac-Studio/orchard");
  dispose = render(() => <App />, root);
  try {
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/me/durable-mode", expect.anything()));
    expect(location.pathname).toBe("/rooms/Mac-Studio/orchard");
    expect(fetch).not.toHaveBeenCalledWith(expect.stringMatching(/\/api\/rooms/), expect.anything());
    preference.resolve(Response.json({ enabled: false }));
    await waitFor(() => expect(location.pathname).toBe("/"));
  } finally {
    await saveDurableMode(true);
  }
});

it("opens the empty Durable room and starts a mention from its agent chip", async () => {
  routes((url) => {
    if (url === path + "/files") return Response.json({ items: [] });
    if (url === path + "/instructions" || url === path + "/notes") return Response.json({ text: "" });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  await page.findByRole("heading", { name: /Orchard/, level: 1 });
  expect(page.queryByRole("button", { name: "Share" })).toBeNull();
  const roomButton = page.getByRole("button", { name: "Room: agents and files" });
  expect(within(roomButton).queryByText("Y")).toBeNull();
  fireEvent.click(roomButton);
  expect(await page.findByRole("complementary", { name: "Room" })).toBeTruthy();
  expect(roomButton.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(roomButton);
  expect(page.queryByRole("complementary", { name: "Room" })).toBeNull();
  expect(document.activeElement).toBe(roomButton);
  expect(await page.findByRole("button", { name: "Write instructions" })).toBeTruthy();
  expect(page.getByRole("button", { name: "Add files" })).toBeTruthy();
  fireEvent.click(page.getByRole("button", { name: "@Pilot" }));
  const composer = page.getByRole<HTMLTextAreaElement>("combobox", { name: "Message" });
  expect(composer.value).toBe("@pilot ");
  fireEvent.input(composer, { target: { value: "@" } });
  await waitFor(() => expect(page.getByRole("option", { name: /Pilot/ })).toBeTruthy());
});

it("switches between Room and Instructions and notes and restores focus on close", async () => {
  routes((url) => {
    if (url === path + "/files") return Response.json({ items: [] });
    if (url === path + "/instructions") return Response.json({ text: "Read the orchard logs." });
    if (url === path + "/notes") return Response.json({ text: "" });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  await page.findByRole("heading", { name: /Orchard/, level: 1 });
  const faces = page.getByRole("button", { name: "Room: agents and files" });
  fireEvent.click(faces);
  const panel = within(await page.findByRole("complementary", { name: "Room" }));
  const instructions = page.getByRole("button", { name: "Instructions and notes" });
  expect(panel.getByRole("region", { name: "Agents" })).toBeTruthy();
  expect(panel.queryByRole("region", { name: "People" })).toBeNull();
  expect(panel.getByRole("region", { name: "Files" })).toBeTruthy();
  expect(panel.queryByRole("region", { name: "Instructions" })).toBeNull();
  expect(panel.queryByRole("region", { name: "Notes" })).toBeNull();
  fireEvent.click(instructions);
  const docs = within(await page.findByRole("complementary", { name: "Instructions and notes" }));
  expect(await docs.findByText("Read the orchard logs.")).toBeTruthy();
  expect(docs.queryByRole("region", { name: "Agents" })).toBeNull();
  expect(page.queryByRole("complementary", { name: "Room" })).toBeNull();
  expect(instructions.getAttribute("aria-pressed")).toBe("true");
  expect(faces.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(docs.getByRole("button", { name: "Edit instructions" }));
  fireEvent.input(docs.getByRole("textbox", { name: "Instructions" }), { target: { value: "Count the pear trees." } });
  fireEvent.click(faces);
  expect(page.queryByRole("textbox", { name: "Instructions" })).toBeNull();
  fireEvent.click(instructions);
  const reopened = within(await page.findByRole("complementary", { name: "Instructions and notes" }));
  expect(reopened.getByRole<HTMLTextAreaElement>("textbox", { name: "Instructions" }).value).toBe("Count the pear trees.");
  fireEvent.click(instructions);
  expect(page.queryByRole("complementary", { name: "Instructions and notes" })).toBeNull();
  expect(document.activeElement).toBe(instructions);
});

it("keeps the room toolbar interactive while its instructions are loading", async () => {
  const request = Promise.withResolvers<Response>();
  routes((url) => {
    if (url === path + "/files") return Response.json({ items: [] });
    if (url === path + "/instructions") return request.promise.then((response) => response.clone());
    if (url === path + "/notes") return Response.json({ text: "" });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  await page.findByRole("heading", { name: "Orchard", level: 1 });
  fireEvent.click(page.getByRole("button", { name: "Instructions and notes" }));
  const panel = within(await page.findByRole("complementary", { name: "Instructions and notes" }));
  expect(panel.getByText(/Loading instructions/)).toBeTruthy();
  const faces = page.getByRole("button", { name: "Room: agents and files" });
  fireEvent.click(faces);
  expect(faces.getAttribute("aria-pressed")).toBe("true");
  expect(page.queryByRole("complementary", { name: "Instructions and notes" })).toBeNull();
  request.resolve(Response.json({ text: "Read the orchard logs." }));
  fireEvent.click(page.getByRole("button", { name: "Instructions and notes" }));
  expect(await within(await page.findByRole("complementary", { name: "Instructions and notes" })).findByText("Read the orchard logs.")).toBeTruthy();
});

it.each(["owner", "read"] as const)("shows independent next steps to a room %s", async (role) => {
  const owner = { id: "gardener", name: "Ellis" };
  const member = { id: "member", name: "Casey" };
  authSession.user = role === "owner" ? owner : member;
  routes((url) => {
    if (url === "/api/capabilities") return Response.json({ multiUser: true, user: authSession.user, extensions: {}, agents: [], version: 2 });
    if (url === path) return Response.json({ ...room, role, ownerUserId: owner.id, owner, people: [owner, member] });
    if (url === path + "/files") return Response.json({ items: [] });
    if (url === path + "/recipients") return Response.json([]);
    if (url === path + "/instructions" || url === path + "/notes") return Response.json({ text: "" });
  });
  const inputClick = vi.spyOn(HTMLInputElement.prototype, "click");
  try {
    dispose = render(() => <App />, root);
    const page = within(root);
    const empty = await page.findByRole("heading", { name: "Orchard", level: 2 });
    const bar = within(page.getByRole("banner"));
    expect(empty).toBeTruthy();
    const roomFeed = within(page.getByLabelText("Room feed"));
    const add = roomFeed.getByRole("button", { name: "Add files", description: "Every person and agent in the room can read and change these." });
    expect(await page.findByRole("tab", { name: "Room" })).toBeTruthy();
    expect(page.getByRole("combobox", { name: "Message" })).toBeTruthy();
    if (role === "owner") {
      expect(roomFeed.getByRole("button", { name: "Write instructions", description: "Every agent in this room follows these." })).toBeTruthy();
      for (const share of [
        bar.getByRole("button", { name: "Share" }),
        roomFeed.getByRole("button", { name: "Share", description: "Only people added by you can open this room" }),
      ]) {
        fireEvent.click(share);
        const dialog = within(await within(document.body).findByRole("dialog"));
        expect(dialog.getByText("People with access")).toBeTruthy();
        fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
      }
    } else {
      expect(page.queryByRole("button", { name: "Write instructions" })).toBeNull();
      expect(page.queryByRole("button", { name: "Share" })).toBeNull();
    }
    fireEvent.click(add);
    expect(inputClick).toHaveBeenCalledOnce();
    const panel = within(await page.findByRole("complementary", { name: "Room" }));
    expect(await panel.findByRole("button", { name: "Upload" })).toBeTruthy();
  } finally { inputClick.mockRestore(); }
});

it("names the sender of a silent room reply and shows its time once", async () => {
  const timestamp = Date.parse("2026-09-10T12:34:00Z");
  routes((url) => {
    if (url.startsWith(path + "/feed?")) return Response.json({ ...feed, items: [
      { id: "r_8", role: "assistant", sender: "Pilot", timestamp, text: "NO_REPLY", toolCallCount: 0 },
    ] });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  const line = await page.findByText("Pilot chose not to reply anything.");
  const times = root.querySelectorAll('time[datetime="2026-09-10T12:34:00.000Z"]');
  expect(times).toHaveLength(1);
  expect(times[0]!.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(page.queryByRole("button", { name: "Copy reply" })).toBeNull();
});

it("opens a working agent's run from Room and goes back", async () => {
  const request = { id: "r_7", role: "user", sender: "Morgan", timestamp: Date.now(), text: "@pilot count pears" };
  routes((url) => {
    if (url === path + "/files") return Response.json({ items: [] });
    if (url.startsWith(path + "/feed?")) return Response.json({ ...feed, items: [request],
      roomRuns: [{ agentId: "pilot", messageId: "r_7", runId: "run-1", startedBy: { id: "local", name: "Morgan" } }],
    });
    if (url === path + "/feed/messages/r_7") return Response.json(request);
    if (url === path + "/agents/pilot/run") return Response.json({
      runId: "run-1", items: [], live: { text: "", reasoning: ["Counting the pears"], toolCalls: [] },
    });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  fireEvent.click(await page.findByRole("button", { name: "Room: agents and files" }));
  const roomPanel = within(await page.findByRole("complementary", { name: "Room" }));
  fireEvent.click(await roomPanel.findByRole("button", { name: "Pilot is working. Open the run" }));
  const run = within(await page.findByRole("complementary", { name: "Run" }));
  expect(await run.findByText("Counting the pears")).toBeTruthy();
  fireEvent.click(run.getByRole("button", { name: "Back to room" }));
  expect(await page.findByRole("complementary", { name: "Room" })).toBeTruthy();
});

it("tracks a mention through receipt, work, and reply and reads message sequence numbers", async () => {
  const request = { id: "r_7", role: "user", sender: "Morgan", senderId: "local", timestamp: Date.now(),
    text: "@pilot\n\n> Check the ledger\n\n```text\n@pilot\n```\n\n- Review with @pilot" };
  const writes: unknown[] = [];
  routes((url, init) => {
    if (url === path + "/read" && init?.method === "PUT") {
      writes.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true });
    }
    if (url === path + "/agents/pilot/run") return Response.json({
      runId: "run-1", items: [], live: { text: "", reasoning: ["Reading the ledger"], toolCalls: [] },
    });
    if (url === path + "/feed/messages/r_8") return Response.json({
      id: "r_8", role: "assistant", timestamp: request.timestamp, text: "Ledger traced to the last receipt.", reasoning: [], toolCalls: [],
    });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  await page.findByRole("heading", { name: /Orchard/, level: 1 });
  const expected = { type: "subscribeRoomFeed", roomId: "orchard", limit: 50 };
  const socket = () => Socket.sockets.find((socket) => socket.requests.some((request) => JSON.stringify(request) === JSON.stringify(expected)));
  await waitFor(() => expect(socket()).toBeTruthy());
  socket()!.frame({ ...feed, type: "feed_snapshot", roomId: "orchard", seq: 1,
    items: [{ ...request, mentions: [{ agentId: "pilot", state: "received" }] }] });
  const pill = await page.findByRole("button", { name: "@pilot, Received" });
  expect(within(pill).queryByRole("img")).toBeNull();
  expect(page.getAllByRole("button", { name: /@pilot/ })).toHaveLength(1);
  const row = pill.closest(".message.user");
  const quote = row?.querySelector("blockquote");
  expect(pill.closest("p")?.nextElementSibling).toBe(quote);
  expect(quote?.textContent?.trim()).toBe("Check the ledger");
  expect(row?.querySelector("pre code")?.textContent).toBe("@pilot\n");
  expect(row?.querySelector("li")?.textContent).toBe("Review with @pilot");
  pill.focus();
  expect(await page.findByText("Received · waiting to start")).toBeTruthy();
  expect(page.getByRole("button", { name: "Cancel request" })).toBeTruthy();
  expect(page.queryByRole("button", { name: "Open run" })).toBeNull();
  socket()!.frame({ ...feed, type: "feed_delta", roomId: "orchard", seq: 2,
    roomRuns: [{ agentId: "pilot", messageId: "r_7", runId: "run-1", startedBy: { id: "local", name: "Morgan" } }],
    upsert: [{ ...request, mentions: [{ agentId: "pilot", state: "working" }] }] });
  expect(await page.findByText("Reading the ledger")).toBeTruthy();
  expect(within(page.getByRole("button", { name: "@pilot, Working" })).getByRole("img", { name: "Nova" }).tagName).toBe("CANVAS");
  expect(page.getByRole("button", { name: "Stop" })).toBeTruthy();
  fireEvent.keyDown(page.getByRole("button", { name: "Open run" }), { key: "Escape" });
  expect(page.queryByRole("button", { name: "Stop" })).toBeNull();
  expect(document.activeElement).toBe(pill);
  fireEvent.pointerEnter(pill);
  fireEvent.click(page.getByRole("button", { name: "Open run" }));
  const trace = within(await page.findByRole("complementary", { name: "Run" }));
  expect(await trace.findByText(/^Working · \d+:\d\d$/)).toBeTruthy();
  socket()!.frame({ ...feed, type: "feed_delta", roomId: "orchard", seq: 3,
    upsert: [{ ...request, mentions: [{ agentId: "pilot", state: "replied", replyId: "r_8" }] },
      { id: "r_8", role: "assistant", sender: "Pilot", timestamp: Date.now(), text: "Ledger checked.", toolCallCount: 0 }] });
  expect(await page.findByRole("button", { name: "@pilot, Replied" })).toBe(pill);
  expect(within(pill).getByRole("img", { name: "Replied" })).toBeTruthy();
  expect(page.getByText("Ledger checked.")).toBeTruthy();
  expect(page.getAllByText("Pilot").length).toBeGreaterThan(0);
  expect(await page.findByText("Ledger traced to the last receipt.")).toBeTruthy();
  await waitFor(() => expect(writes).toEqual([{ seq: 7 }, { seq: 8 }]));
});

it("shows a CLI run's narration, reasoning and calls in arrival order and the final reply once", async () => {
  const request = { id: "r_7", role: "user", sender: "Morgan", senderId: "local", timestamp: Date.now(), text: "@pilot check the beds" };
  const call = (id: string, name: string, status: "running" | "done") => ({ id, name, arguments: {}, status, isError: false });
  const final = "Water bed two.";
  routes((url) => {
    if (url === path + "/agents/pilot/run") return Response.json({
      runId: "run-1", items: [], live: { text: "", reasoning: ["Soil may be dry."], toolCalls: [call("b", "probe_soil", "running"), call("a", "list_beds", "done")],
        parts: [
          { type: "text", text: "First I check the beds.", timestamp: 1 },
          { type: "tool", call: call("a", "list_beds", "done") },
          { type: "thinking", thinking: "Soil may be dry." },
          { type: "tool", call: call("b", "probe_soil", "running") },
        ] },
    });
    if (url === path + "/feed/messages/r_8") return Response.json({
      id: "r_8", role: "assistant", timestamp: request.timestamp, text: final, reasoning: ["Soil may be dry."],
      toolCalls: [call("a", "list_beds", "done"), call("b", "probe_soil", "done")],
      parts: [
        { type: "text", text: "First I check the beds.", timestamp: 1 },
        { type: "tool", call: call("a", "list_beds", "done") },
        { type: "thinking", thinking: "Soil may be dry." },
        { type: "tool", call: call("b", "probe_soil", "done") },
        { type: "text", text: final, timestamp: 2 },
      ],
    });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  await page.findByRole("heading", { name: /Orchard/, level: 1 });
  const expected = { type: "subscribeRoomFeed", roomId: "orchard", limit: 50 };
  const socket = () => Socket.sockets.find((socket) => socket.requests.some((request) => JSON.stringify(request) === JSON.stringify(expected)));
  await waitFor(() => expect(socket()).toBeTruthy());
  const run = { agentId: "pilot", messageId: "r_7", runId: "run-1", startedBy: { id: "local", name: "Morgan" } };
  socket()!.frame({ ...feed, type: "feed_snapshot", roomId: "orchard", seq: 1, roomRuns: [run],
    items: [{ ...request, mentions: [{ agentId: "pilot", state: "working" }] }] });
  const pill = await page.findByRole("button", { name: "@pilot, Working" });
  pill.focus();
  fireEvent.pointerEnter(pill);
  fireEvent.click(await page.findByRole("button", { name: "Open run" }));
  await page.findByRole("complementary", { name: "Run" });
  const steps = () => [...root.querySelectorAll(".room-trace > *")].map((node) => node.textContent!.trim());
  await waitFor(() => expect(steps().length).toBe(4));
  expect(steps().map((text) => text.replace(/\s+/g, " "))).toEqual(["First I check the beds.", "list_beds", "ReasoningSoil may be dry.", "probe_soil"]);
  socket()!.frame({ ...feed, type: "feed_delta", roomId: "orchard", seq: 2,
    upsert: [{ ...request, mentions: [{ agentId: "pilot", state: "replied", replyId: "r_8" }] },
      { id: "r_8", role: "assistant", sender: "Pilot", timestamp: Date.now(), text: final, toolCallCount: 2 }] });
  await waitFor(() => expect(steps()).toHaveLength(5));
  expect(steps().map((text) => text.replace(/\s+/g, " "))).toEqual(["First I check the beds.", "list_beds", "ReasoningSoil may be dry.", "probe_soil", final]);
  expect([...root.querySelectorAll(".room-trace *")].filter((node) => node.children.length === 0 && node.textContent === final)).toHaveLength(1);
});

it("keeps an instruction draft after a failed save and allows cancel and retry", async () => {
  let saved = "Read the orchard logs.";
  let reject = true;
  routes((url, init) => {
    if (url === path + "/instructions") {
      if (init?.method === "PUT") {
        if (reject) return Response.json({ error: "Could not save your edit." }, { status: 503 });
        saved = JSON.parse(String(init.body)).text;
      }
      return Response.json({ text: saved });
    }
    if (url === path + "/notes") return Response.json({ text: "- [Dec 1 · Ray] Picked the pears.\n- [2025-11-30] Watered the trees." });
    if (url === path + "/files") return Response.json({ items: [] });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  fireEvent.click(await page.findByRole("button", { name: "Write instructions" }));
  const panel = within(await page.findByRole("complementary", { name: "Instructions and notes" }));
  const instructions = within(await panel.findByRole("region", { name: "Instructions" }));
  const draft = await instructions.findByRole<HTMLTextAreaElement>("textbox", { name: "Instructions" });
  expect(draft.value).toBe("Read the orchard logs.");
  fireEvent.input(draft, { target: { value: "Count the pear trees." } });
  fireEvent.click(instructions.getByRole("button", { name: "Save" }));
  expect(await instructions.findByRole("alert")).toHaveProperty("textContent", "Could not save your edit.");
  expect(draft.value).toBe("Count the pear trees.");
  fireEvent.click(instructions.getByRole("button", { name: "Cancel" }));
  expect(instructions.getByText("Read the orchard logs.")).toBeTruthy();
  fireEvent.click(instructions.getByRole("button", { name: "Edit instructions" }));
  fireEvent.input(instructions.getByRole("textbox", { name: "Instructions" }), { target: { value: "Count the pear trees." } });
  reject = false;
  fireEvent.click(instructions.getByRole("button", { name: "Save" }));
  expect(await instructions.findByText("Count the pear trees.")).toBeTruthy();
  expect(panel.queryByRole("region", { name: "People" })).toBeNull();
  expect(panel.getByText("Picked the pears.")).toBeTruthy();
  expect(panel.getByText(/Ray ·/)).toBeTruthy();
  expect(panel.getByText("Watered the trees.")).toBeTruthy();
});

it("opens the finished trace of a replied mention even when the feed has no tool count", async () => {
  const timestamp = Date.now();
  const items = [
    { id: "r_7", role: "user", sender: "Morgan", timestamp, text: "@pilot check this", mentions: [{ agentId: "pilot", state: "replied", replyId: "r_8" }] },
    { id: "r_8", role: "assistant", sender: "Pilot", timestamp, text: "Ledger checked.", toolCallCount: 0 },
  ];
  routes((url) => {
    if (url.startsWith(path + "/feed?")) return Response.json({ ...feed, items });
    if (url === path + "/feed/messages/r_8") return Response.json({
      id: "r_8", timestamp, text: "Ledger checked.", reasoning: ["Counted the receipts."], toolCalls: [],
    });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  (await page.findByRole("button", { name: "@pilot, Replied" })).focus();
  fireEvent.click(await page.findByRole("button", { name: "Open run" }));
  const panel = within(await page.findByRole("complementary", { name: "Run" }));
  expect(await panel.findByText("Ledger checked.")).toBeTruthy();
  expect(fetch).toHaveBeenCalledWith(path + "/feed/messages/r_8", expect.anything());
});

it("opens the run that produced each agent reply from its View run button", async () => {
  const timestamp = Date.now();
  const items = [
    { id: "r_6", role: "user", sender: "Casey", senderId: "member", surface: "slack", timestamp, text: "The crates arrived." },
    { id: "r_7", role: "user", sender: "Morgan", senderId: "local", timestamp, text: "@pilot count pears, @scout count plums",
      mentions: [{ agentId: "pilot", state: "replied", replyId: "r_8" }, { agentId: "scout", state: "replied", replyId: "r_9" }] },
    { id: "r_8", role: "assistant", sender: "Pilot", timestamp, text: "Forty pears.", toolCallCount: 0 },
    { id: "r_9", role: "assistant", sender: "Scout", timestamp, text: "Nine plums.", toolCallCount: 0 },
  ];
  routes((url) => {
    if (url === path) return Response.json({ ...room, agents: [{ id: "pilot", name: "Pilot" }, { id: "scout", name: "Scout" }] });
    if (url.startsWith(path + "/feed?")) return Response.json({ ...feed, items });
    if (url === path + "/feed/messages/r_8") return Response.json({
      id: "r_8", timestamp, text: "Forty pears.", reasoning: ["Counted the pear crates."], toolCalls: [] });
    if (url === path + "/feed/messages/r_9") return Response.json({
      id: "r_9", timestamp, text: "Nine plums.", reasoning: ["Counted the plum baskets."], toolCalls: [] });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  await page.findByText("Forty pears.");
  const buttons = await page.findAllByRole("button", { name: "View run" });
  expect(buttons).toHaveLength(2);
  const roomFeed = within(page.getByLabelText("Room feed"));
  expect(roomFeed.getByText("(you)")).toBeTruthy();
  expect(roomFeed.getByText("slack")).toBeTruthy();
  expect(roomFeed.getAllByText("agent")).toHaveLength(2);
  const actions = page.getAllByRole("group", { name: "Message actions" });
  expect(within(actions[2]!).getAllByRole("button").map((button) => button.getAttribute("aria-label")))
    .toEqual(["Copy reply", "Reply to Pilot", "Reply in thread", "View run"]);
  expect(buttons[0]!.getAttribute("data-tip")).toBe("View run");
  expect(buttons[0]!.hasAttribute("title")).toBe(false);
  const reply = await page.findByRole("button", { name: "Reply to Pilot" });
  expect(reply.getAttribute("data-tip")).toBe("Reply to Pilot");
  expect(page.queryByRole("button", { name: "Reply to Morgan" })).toBeNull();
  fireEvent.click(reply);
  const draft = page.getByRole<HTMLTextAreaElement>("combobox", { name: "Message" });
  expect(draft.value).toBe("@pilot ");
  expect(document.activeElement).toBe(draft);
  fireEvent.click(buttons[1]!);
  const panel = within(await page.findByRole("complementary", { name: "Run" }));
  expect(await panel.findByText("Counted the plum baskets.")).toBeTruthy();
  expect(panel.queryByRole("button", { name: "Back to room" })).toBeNull();
  expect(panel.queryByText("Counted the pear crates.")).toBeNull();
  fireEvent.click(buttons[0]!);
  expect(await within(await page.findByRole("complementary", { name: "Run" })).findByText("Counted the pear crates.")).toBeTruthy();
});

it("shows View run on replies loaded earlier, and only on replies linked to a request", async () => {
  const timestamp = Date.now();
  const request = { id: "r_1", role: "user", sender: "Morgan", timestamp, text: "@pilot count pears",
    mentions: [{ agentId: "pilot", state: "replied", replyId: "r_2" }] };
  const earlier = [request, { id: "r_2", role: "assistant", sender: "Pilot", timestamp, text: "Forty pears.", toolCallCount: 0 }];
  const latest = [
    { id: "r_5", role: "user", sender: "Morgan", timestamp, text: "@pilot and the plums?", mentions: [{ agentId: "pilot", state: "ended" }] },
    { id: "r_6", role: "assistant", sender: "Pilot", timestamp, text: "Orphan answer.", toolCallCount: 0 },
  ];
  routes((url) => {
    if (!url.startsWith(path + "/feed?")) return;
    return Response.json(new URLSearchParams(url.split("?")[1]).has("before")
      ? { ...feed, items: earlier, hasAfter: true } : { ...feed, hasBefore: true, items: latest });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  await page.findByText("Orphan answer.");
  expect(page.queryByRole("button", { name: "View run" })).toBeNull();
  fireEvent.click(await page.findByRole("button", { name: "Load earlier messages" }));
  await page.findByText("Forty pears.");
  const run = await page.findByRole("button", { name: "View run" });
  const owner = run.closest(".feed-row")!;
  expect(owner.textContent).toContain("Forty pears.");
  expect(page.getAllByRole("button", { name: "View run" })).toHaveLength(1);
  for (const id of ["r_1", "r_5"]) {
    expect(within(root.querySelector<HTMLElement>(`[data-feed-message="${id}"]`)!).queryByRole("button", { name: "View run" })).toBeNull();
  }
});

it("offers Reply by sender only when no request identifies a removed agent", async () => {
  const timestamp = Date.now();
  routes((url) => {
    if (url === path) return Response.json({ ...room, agents: [{ id: "pilot", name: "Pilot" }] });
    if (url.startsWith(path + "/feed?")) return Response.json({ ...feed, items: [
      { id: "r_1", role: "user", sender: "Morgan", timestamp, text: "@retired check the receipts",
        mentions: [{ agentId: "retired", state: "replied", replyId: "r_2" }] },
      { id: "r_2", role: "assistant", sender: "Pilot", timestamp, text: "The old receipts are ready.", toolCallCount: 0 },
      { id: "r_3", role: "assistant", sender: "Pilot", timestamp, text: "The new receipts are ready.", toolCallCount: 0 },
    ] });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  expect(await page.findAllByRole("button", { name: "Copy reply" })).toHaveLength(2);
  const reply = await page.findByRole("button", { name: "Reply to Pilot" });
  expect(reply.closest("[data-feed-message]")?.textContent).toContain("The new receipts are ready.");
  fireEvent.click(reply);
  expect(page.getByRole<HTMLTextAreaElement>("combobox", { name: "Message" }).value).toBe("@pilot ");
});

it("reopens a linked room feed after a downgrade and returns to the sidebar when access is lost", async () => {
  const linked = "/api/relay/gateways/Mac%20Studio/api";
  const url = linked + path.slice(4);
  const remoteRef = "orchard@Mac Studio";
  let role: "write" | "read" | undefined = "write";
  routes((request) => {
    if (request === "/api/relay/gateways") return Response.json({ gateways: [{ name: "Mac Studio" }] });
    if (request === linked + "/capabilities") return Response.json({ multiUser: true, user: { id: "editor", name: "Morgan" } });
    if (request === linked + "/rooms") return Response.json({ items: role ? [{ ...room, id: remoteRef, role, pinned: false, unread: false, working: false }] : [] });
    if (request === url) return role ? Response.json({ ...room, id: remoteRef, role, ownerUserId: "owner", agents: [{ id: "pilot@Mac Studio", name: "Pilot" }],
      owner: { id: "owner", name: "Audrey" }, people: [{ id: "editor", name: "Morgan" }],
      shares: [{ kind: "user", id: "editor", mode: role }] }) : new Response(null, { status: 404 });
    if (request.startsWith(url + "/feed?")) return Response.json(feed);
    if (request === url + "/files") return Response.json({ items: [] });
    if (request === url + "/instructions" || request === url + "/notes") return Response.json({ text: "" });
    if (request === "/api/rooms") return Response.json({ items: [{ ...room, id: "garden", name: "Garden", pinned: true }] });
    if (request === "/api/rooms/garden") return Response.json({ ...room, id: "garden", name: "Garden" });
    if (request.startsWith("/api/rooms/garden/feed?")) return Response.json(feed);
  });
  history.replaceState({}, "", "/rooms/Mac%20Studio/orchard");
  dispose = render(() => <App />, root);
  const page = within(root);
  expect(await page.findByRole("heading", { name: /^Orchard\s*@Mac Studio$/, level: 1 })).toBeTruthy();
  fireEvent.click(page.getByRole("button", { name: "Room: people, agents and files" }));
  const panel = within(await page.findByRole("complementary", { name: "Room" }));
  expect(await panel.findByText("Can edit")).toBeTruthy();
  expect(panel.queryByRole("button", { name: "Share" })).toBeNull();
  const watches = () => Socket.sockets.filter((socket) => socket.requests.some((request) =>
    (request as { roomId?: string }).roomId === remoteRef));
  await waitFor(() => expect(watches()).toHaveLength(1));
  fireEvent.click(await page.findByRole("button", { name: "@Pilot" }));
  expect(page.getByRole<HTMLTextAreaElement>("combobox", { name: "Message" }).value).toBe("@pilot ");
  watches()[0]!.frame({ ...feed, type: "feed_snapshot", roomId: remoteRef, seq: 1,
    roomRuns: [{ agentId: "pilot@Mac Studio", messageId: "r_3", runId: "linked-run", startedBy: { id: "owner", name: "Audrey" } }],
    items: [{ id: "r_3", role: "user", sender: "Morgan", senderId: "editor", timestamp: Date.now(),
      text: "@pilot check this", mentions: [{ agentId: "pilot@Mac Studio", state: "working" }] }],
  });
  (await page.findByRole("button", { name: "@pilot, Working" })).focus();
  expect(await page.findByText("Only Audrey can stop it")).toBeTruthy();
  expect(page.queryByRole("button", { name: "Stop" })).toBeNull();

  role = "read";
  watches()[0]!.frame({ type: "feed_end", reason: "forbidden", roomId: remoteRef });
  await waitFor(() => expect(watches()).toHaveLength(2));
  expect(await panel.findByText("Can chat")).toBeTruthy();
  expect(panel.queryByRole("button", { name: "Add agent" })).toBeNull();
  expect(panel.queryByRole("button", { name: "Share" })).toBeNull();
  fireEvent.click(page.getByRole("button", { name: "Instructions and notes" }));
  const docs = within(await page.findByRole("complementary", { name: "Instructions and notes" }));
  expect(docs.getAllByText("View only")).toHaveLength(2);
  expect(docs.queryByRole("button", { name: /^Edit/ })).toBeNull();
  expect(location.pathname).toBe("/rooms/Mac%20Studio/orchard");
  role = undefined;
  watches()[1]!.frame({ type: "feed_end", reason: "forbidden", roomId: remoteRef });
  await waitFor(() => expect(location.pathname).toBe("/rooms/garden"));
  expect(await within(document.body).findByText("You no longer have access to this room.")).toBeTruthy();
});

it("keeps a mouse card open across its bridge and toggles it on touch", async () => {
  routes((url) => {
    if (url.startsWith(path + "/feed?")) return Response.json({ ...feed, items: [{
      id: "r_1", role: "user", sender: "Morgan", timestamp: Date.now(), text: "@pilot count pears",
      mentions: [{ agentId: "pilot", state: "received" }],
    }] });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  const pill = await page.findByRole("button", { name: "@pilot, Received" });
  vi.useFakeTimers();
  try {
    fireEvent.pointerEnter(pill);
    const card = page.getByRole("group", { name: "Pilot request" });
    fireEvent.pointerLeave(pill);
    vi.advanceTimersByTime(110);
    fireEvent.pointerEnter(card);
    vi.advanceTimersByTime(100);
    expect(page.getByRole("group", { name: "Pilot request" })).toBe(card);
    fireEvent.pointerLeave(card);
    vi.advanceTimersByTime(160);
    expect(page.queryByRole("group", { name: "Pilot request" })).toBeNull();
    function tap() {
      fireEvent(pill, Object.assign(new MouseEvent("pointerdown", { bubbles: true }), { pointerType: "touch" }));
      fireEvent.click(pill);
    }
    tap();
    expect(page.getByRole("group", { name: "Pilot request" })).toBeTruthy();
    tap();
    expect(page.queryByRole("group", { name: "Pilot request" })).toBeNull();
  } finally { vi.useRealTimers(); }
});

it("opens the last mention above its token and an earlier mention below", async () => {
  const timestamp = Date.now();
  routes((url) => {
    if (url.startsWith(path + "/feed?")) return Response.json({ ...feed, items: ["r_1", "r_2"].map((id) => ({
      id, role: "user", sender: "Morgan", timestamp, text: "@pilot count pears",
      mentions: [{ agentId: "pilot", state: "received" }],
    })) });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  const [earlier, last] = await page.findAllByRole("button", { name: "@pilot, Received" });
  const rect = new DOMRect(80, 260, 100, 24);
  earlier!.getBoundingClientRect = last!.getBoundingClientRect = () => rect;
  fireEvent.click(last!);
  const above = page.getByRole("group", { name: "Pilot request" });
  await waitFor(() => expect(Number.parseFloat(above.style.top)).toBeLessThan(rect.top));
  fireEvent.keyDown(last!, { key: "Escape" });
  expect(document.activeElement).toBe(last);
  fireEvent.click(earlier!);
  const below = page.getByRole("group", { name: "Pilot request" });
  await waitFor(() => expect(Number.parseFloat(below.style.top)).toBeGreaterThan(rect.bottom));
});

it("refreshes an older working mention without offering controls for the next run", async () => {
  const request = { id: "r_7", role: "user", sender: "Morgan", timestamp: Date.now(), text: "@pilot count pears" };
  const working = { ...request, mentions: [{ agentId: "pilot", state: "working" }] };
  const replied = { ...request, mentions: [{ agentId: "pilot", state: "replied", replyId: "r_8" }] };
  const starter = { id: "local", name: "Morgan" };
  const original = { agentId: "pilot", runId: "original", messageId: "r_3", startedBy: starter };
  routes((url) => {
    if (url.startsWith(path + "/feed?") && new URLSearchParams(url.split("?")[1]).get("around") === "r_7") {
      return Response.json({ ...feed, items: [working], roomRuns: [original] });
    }
    if (url === path + "/feed/messages/r_7") return Response.json({ ...replied, reasoning: [], toolCalls: [] });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  await page.findByRole("heading", { name: /Orchard/, level: 1 });
  const watch = () => Socket.sockets.find((socket) => socket.requests.some((request) =>
    (request as { roomId?: string }).roomId === "orchard"));
  await waitFor(() => expect(watch()).toBeTruthy());
  watch()!.frame({ ...feed, type: "feed_snapshot", roomId: "orchard", seq: 1,
    items: [working], roomRuns: [original] });
  (await page.findByRole("button", { name: "@pilot, Working" })).focus();
  expect(await page.findByRole("button", { name: "Stop" })).toBeTruthy();
  watch()!.frame({ ...feed, type: "feed_delta", roomId: "orchard", seq: 2, upsert: [],
    roomRuns: [{ agentId: "pilot", runId: "next", messageId: "r_10", startedBy: starter }] });
  expect(page.queryByRole("button", { name: "Stop" })).toBeNull();
  expect(await page.findByRole("button", { name: "@pilot, Replied" })).toBeTruthy();
  expect(page.queryByRole("button", { name: "Stop" })).toBeNull();
});

it("offers the starter's run when metadata arrives after a joined mention starts working", async () => {
  const request = { id: "r_7", role: "user", sender: "Morgan", timestamp: Date.now(), text: "@pilot count pears",
    mentions: [{ agentId: "pilot", state: "working" }] };
  const run = { agentId: "pilot", runId: "joined-run", messageId: "r_3", startedBy: { id: "local", name: "Morgan" } };
  routes((url) => {
    if (url.startsWith(path + "/feed?") && new URLSearchParams(url.split("?")[1]).get("around") === "r_7") {
      return Response.json({ ...feed, items: [request], roomRuns: [run] });
    }
    if (url === path + "/feed/messages/r_7") return Response.json({ ...request, reasoning: [], toolCalls: [] });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  await page.findByRole("heading", { name: /Orchard/, level: 1 });
  const watch = () => Socket.sockets.find((socket) => socket.requests.some((request) =>
    (request as { roomId?: string }).roomId === "orchard"));
  await waitFor(() => expect(watch()).toBeTruthy());
  watch()!.frame({ ...feed, type: "feed_snapshot", roomId: "orchard", seq: 1, items: [request] });
  (await page.findByRole("button", { name: "@pilot, Working" })).focus();
  expect(page.queryByRole("button", { name: "Stop" })).toBeNull();
  watch()!.frame({ ...feed, type: "feed_delta", roomId: "orchard", seq: 2, upsert: [], roomRuns: [run] });
  expect(await page.findByRole("button", { name: "Stop" })).toBeTruthy();
});

it("does not offer a later run when an older page arrives with a stale working row", async () => {
  const request = { id: "r_7", role: "user", sender: "Morgan", timestamp: Date.now(), text: "@pilot count pears" };
  const working = { ...request, mentions: [{ agentId: "pilot", state: "working" }] };
  const refreshed = Promise.withResolvers<Response>();
  routes((url) => {
    if (url === path + "/feed/messages/r_7") return refreshed.promise;
    if (url.startsWith(path + "/feed?")) {
      const cursor = new URLSearchParams(url.split("?")[1]);
      if (cursor.has("before")) return Response.json({ ...feed, items: [working], hasAfter: true });
      return Response.json({ ...feed, hasBefore: true,
        items: [{ ...request, id: "r_10", text: "Later request" }],
        roomRuns: [{ agentId: "pilot", runId: "next", messageId: "r_10", startedBy: { id: "local", name: "Morgan" } }],
      });
    }
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  try {
    fireEvent.click(await page.findByRole("button", { name: "Load earlier messages" }));
    (await page.findByRole("button", { name: "@pilot, Working" })).focus();
    expect(page.queryByRole("button", { name: "Open run" })).toBeNull();
    expect(page.queryByRole("button", { name: "Stop" })).toBeNull();
  } finally { refreshed.resolve(Response.json({ ...request, mentions: [{ agentId: "pilot", state: "ended" }] })); }
});

it("replaces the first-room hint and keeps the heading create button after pinning the room", async () => {
  let created = false;
  let pinned = false;
  routes((url, init) => {
    if (url === path + "/pin" && init?.method === "PUT") {
      pinned = true;
      return Response.json({ pinned });
    }
    if (url !== "/api/rooms") return;
    if (init?.method === "POST") {
      created = true;
      return Response.json(room, { status: 201 });
    }
    return Response.json({ items: created ? [{ ...room, pinned, unread: false, working: false }] : [] });
  });
  history.replaceState({}, "", "/");
  dispose = render(() => <App />, root);
  const sidebar = within(await within(root).findByRole("region", { name: "Your agents" }));
  (await sidebar.findByRole("button", { name: "Create a room" })).click();
  const dialog = within(await within(document.body).findByRole("dialog", { name: "New room" }));
  fireEvent.input(await dialog.findByLabelText("Name"), { target: { value: "Orchard" } });
  await vi.waitFor(() => expect(dialog.getByRole("button", { name: "Create room" }).hasAttribute("disabled")).toBe(false));
  expect(dialog.queryByRole("radiogroup", { name: "Where it lives" })).toBeNull();
  dialog.getByRole("button", { name: "Create room" }).click();

  expect(await sidebar.findByRole("link", { name: /#\s*Orchard/ })).toBeTruthy();
  expect(sidebar.getByRole("button", { name: "New room" })).toBeTruthy();
  expect(sidebar.queryByRole("button", { name: "Create a room" })).toBeNull();
  expect(sidebar.queryByText("No rooms yet.")).toBeNull();
  expect(location.pathname).toBe("/rooms/orchard");

  sidebar.getByLabelText("Orchard menu").click();
  (await within(document.body).findByRole("button", { name: "Pin to top" })).click();
  const shelf = within(await sidebar.findByRole("region", { name: "Pinned" }));
  expect(await shelf.findByRole("link", { name: /Orchard/ })).toBeTruthy();
  expect(sidebar.getByRole("button", { name: "New room" })).toBeTruthy();
  expect(sidebar.queryByText("No rooms yet.")).toBeNull();
});

it("copies the room link from More room actions", async () => {
  routes((url) => url === path + "/files" ? Response.json({ items: [] }) : undefined);
  const writeText = vi.fn(async () => {});
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    dispose = render(() => <App />, root);
    const page = within(root);
    await page.findByRole("heading", { name: "Orchard", level: 1 });
    fireEvent.click(page.getByRole("button", { name: "Room: agents and files" }));
    const panel = within(await page.findByRole("complementary", { name: "Room" }));
    fireEvent.click(panel.getByRole("button", { name: "More room actions" }));
    fireEvent.click(page.getByRole("menuitem", { name: "Copy link" }));
    expect(writeText).toHaveBeenCalledWith(location.origin + "/rooms/orchard");
  } finally {
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

it.each(["owner", "read"] as const)("confirms room exit from the panel for %s", async (role) => {
  const owner = { id: "gardener", name: "Ellis" };
  const member = { id: "member", name: "Casey" };
  const viewer = role === "owner" ? owner : member;
  authSession.user = viewer;
  const exitLabel = role === "owner" ? "Delete room" : "Leave room";
  const exitUrl = role === "owner" ? path : path + "/members/member";
  const deletes: string[] = [];
  routes((url, init) => {
    if (url === "/api/capabilities") return Response.json({ multiUser: true, user: viewer });
    if (url === exitUrl && init?.method === "DELETE") {
      deletes.push(url);
      return Response.json({ ok: true });
    }
    if (url === path) return Response.json({ ...room, role, ownerUserId: owner.id, owner, people: [owner, member],
      shares: [{ kind: "user", id: member.id, mode: "read" }],
    });
    if (url === path + "/files") return Response.json({ items: [] });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  fireEvent.click(await page.findByRole("button", { name: "Room: people, agents and files" }));
  const panel = within(await page.findByRole("complementary", { name: "Room" }));
  fireEvent.click(panel.getByRole("button", { name: exitLabel }));
  const dialog = within(await within(document.body).findByRole("alertdialog", { name: exitLabel + "?" }));
  expect(deletes).toEqual([]);
  fireEvent.click(dialog.getByRole("button", { name: exitLabel }));
  await waitFor(() => expect(deletes).toEqual([exitUrl]));
});

it("changes a member's role and removes their personal share from the Room panel", async () => {
  const owner = { id: "gardener", name: "Ellis" };
  const member = { id: "member", name: "Casey" };
  authSession.user = owner;
  let shares: unknown[] = [{ kind: "user", id: member.id, mode: "write" }];
  const writes: unknown[] = [];
  routes((url, init) => {
    if (url === "/api/capabilities") return Response.json({ multiUser: true, user: owner });
    if (url === path) return Response.json({ ...room, ownerUserId: owner.id, owner, people: [owner, ...(shares.length ? [member] : [])], shares });
    if (url === path + "/sharing" && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body));
      shares = body.shares;
      writes.push(body);
      return Response.json({ shares });
    }
    if (url === path + "/files") return Response.json({ items: [] });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  fireEvent.click(await page.findByRole("button", { name: "Room: people, agents and files" }));
  const panel = within(await page.findByRole("complementary", { name: "Room" }));
  fireEvent.click(panel.getByRole("button", { name: "Access for Casey" }));
  fireEvent.click(page.getByRole("menuitemradio", { name: "Can chat" }));
  await waitFor(() => expect(writes).toEqual([{ shares: [{ kind: "user", id: "member", mode: "read" }] }]));
  await panel.findByText("Can chat");
  fireEvent.click(panel.getByRole("button", { name: "Access for Casey" }));
  fireEvent.click(page.getByRole("menuitem", { name: "Remove" }));
  await waitFor(() => expect(writes[1]).toEqual({ shares: [] }));
  await waitFor(() => expect(panel.queryByText("Casey")).toBeNull());
});

it("appends and removes the room's layout slot from the room panel menu", async () => {
  let pinned = false;
  let order = ["pilot"];
  const writes: string[][] = [];
  routes((url, init) => {
    if (url === "/api/me/sidebar-order") {
      if (init?.method === "PUT") {
        order = JSON.parse(String(init.body)).pinned;
        writes.push(order);
      }
      return Response.json({ agentIds: ["pilot"], pinned: order });
    }
    if (url === path + "/pin") {
      pinned = init?.method === "PUT";
      return Response.json({ pinned });
    }
    if (url === path + "/files") return Response.json({ items: [] });
    if (url === path + "/instructions" || url === path + "/notes") return Response.json({ text: "" });
    if (url === "/api/rooms") return Response.json({ items: [{ ...room, pinned, unread: false, working: false }] });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  await page.findByRole("heading", { name: /Orchard/, level: 1 });
  fireEvent.click(page.getByRole("button", { name: "Room: agents and files" }));
  const panel = within(await page.findByRole("complementary", { name: "Room" }));
  const menu = panel.getByRole("button", { name: "More room actions" });
  menu.click();
  page.getByRole("menuitem", { name: "Pin room" }).click();
  await waitFor(() => expect(writes[0]).toEqual(["pilot", "room//orchard"]));
  const shelf = within(await page.findByRole("region", { name: "Pinned" }));
  expect(await shelf.findByRole("link", { name: /Orchard/ })).toBeTruthy();

  menu.click();
  page.getByRole("menuitem", { name: "Unpin room" }).click();
  await waitFor(() => expect(writes[1]).toEqual(["pilot"]));
  await waitFor(() => expect(page.queryByRole("region", { name: "Pinned" })).toBeNull());
});

it("unpins from a direct mobile room visit using the current gateway layout", async () => {
  const id = "mobile-room";
  const detail = { ...room, id, name: "Mobile Research", pinned: true };
  const writes: string[][] = [];
  let pinned = true;
  history.replaceState({}, "", "/rooms/" + id);
  window.matchMedia = vi.fn((media: string): MediaQueryList => ({
    media, matches: media === "(max-width: 768px)" || media === "(prefers-reduced-motion: reduce)", onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => true,
  }));
  routes((url, init) => {
    if (url === "/api/me/sidebar-order") {
      if (init?.method === "PUT") {
        const layout = JSON.parse(String(init.body));
        writes.push(layout.pinned);
        return Response.json(layout);
      }
      return Response.json({ agentIds: ["support", "pilot"], pinned: ["support", "room//mobile-room", "pilot"] });
    }
    const mobilePath = "/api/rooms/" + id;
    if (url === "/api/rooms") return Response.json({ items: [{ ...detail, pinned, unread: false, working: false }] });
    if (url === mobilePath) return Response.json(detail);
    if (url.startsWith(mobilePath + "/feed?")) return Response.json(feed);
    if (url === mobilePath + "/files") return Response.json({ items: [] });
    if (url === mobilePath + "/instructions" || url === mobilePath + "/notes") return Response.json({ text: "" });
    if (url === mobilePath + "/pin" && init?.method === "DELETE") {
      pinned = false;
      return Response.json({ pinned });
    }
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  try {
    await page.findByRole("heading", { name: /Mobile Research/, level: 1 });
    expect(page.queryByRole("region", { name: "Your agents" })).toBeNull();
    fireEvent.click(page.getByRole("button", { name: "Room: agents and files" }));
    const panel = within(await page.findByRole("complementary", { name: "Room" }));
    panel.getByRole("button", { name: "More room actions" }).click();
    (await panel.findByRole("menuitem", { name: "Unpin room" })).click();
    await waitFor(() => expect(writes).toEqual([["support", "pilot"]]));
    expect(pinned).toBe(false);
  } finally {
    dispose?.();
    dispose = undefined;
    setSidebarCollapsed(false);
  }
});

it("announces a room pin without unlocking layout edits when the layout cannot load", async () => {
  const id = "garden";
  const detail = { ...room, id, name: "Garden" };
  let pinned = false;
  let writes = 0;
  history.replaceState({}, "", "/rooms/" + id);
  routes((url, init) => {
    if (url === "/api/me/sidebar-order") {
      if (init?.method === "PUT") writes++;
      return new Response(null, { status: 503 });
    }
    const roomUrl = "/api/rooms/" + id;
    if (url === "/api/rooms") return Response.json({ items: [{ ...detail, pinned, unread: false, working: false }] });
    if (url === roomUrl) return Response.json(detail);
    if (url.startsWith(roomUrl + "/feed?")) return Response.json(feed);
    if (url === roomUrl + "/files") return Response.json({ items: [] });
    if (url === roomUrl + "/instructions" || url === roomUrl + "/notes") return Response.json({ text: "" });
    if (url === roomUrl + "/pin" && init?.method === "PUT") {
      pinned = true;
      return Response.json({ pinned });
    }
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  const sidebar = within(await page.findByRole("region", { name: "Your agents" }));
  await sidebar.findByText("Agent order could not be loaded.");
  await page.findByRole("heading", { name: /Garden/, level: 1 });
  fireEvent.click(page.getByRole("button", { name: "Room: agents and files" }));
  const panel = within(await page.findByRole("complementary", { name: "Room" }));
  panel.getByRole("button", { name: "More room actions" }).click();
  (await panel.findByRole("menuitem", { name: "Pin room" })).click();
  await waitFor(() => expect(sidebar.getByRole("status").textContent).toBe("Garden pinned to the top."));
  expect(writes).toBe(0);
  expect(sidebar.getByText("Agent order could not be loaded.")).toBeTruthy();
});

it("offers borrowed agents in both pickers and uses the raw mention in a room", async () => {
  const borrowed = { id: "iris@ridge", name: "Iris", borrowed: true };
  const writes: unknown[] = [];
  let created = false;
  routes((url, init) => {
    if (url === "/api/rooms/borrowable-agents") return Response.json({ items: [
      { id: borrowed.id, name: borrowed.name }, { id: "scout@ridge", name: "Scout" },
    ] });
    if (url === "/api/rooms") {
      if (init?.method === "POST") {
        writes.push(JSON.parse(String(init.body)));
        created = true;
        return Response.json(room, { status: 201 });
      }
      return Response.json({ items: created ? [{ ...room, pinned: false, unread: false, working: false }] : [] });
    }
    if (url === path) return Response.json({ ...room, agents: [borrowed] });
    if (url === path + "/instructions" || url === path + "/notes") return Response.json({ text: "" });
    if (url === path + "/files") return Response.json({ items: [] });
    if (url === path + "/agents" && init?.method === "POST") {
      writes.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true });
    }
  });
  history.replaceState({}, "", "/");
  dispose = render(() => <App />, root);
  const page = within(root);
  (await page.findByRole("button", { name: "Create a room" })).click();
  const dialog = within(await within(document.body).findByRole("dialog", { name: "New room" }));
  (await dialog.findByRole("checkbox", { name: /Iris.*ridge/ })).click();
  fireEvent.input(dialog.getByLabelText("Name"), { target: { value: "Orchard" } });
  dialog.getByRole("button", { name: "Create room" }).click();
  await page.findByRole("heading", { name: /Orchard/, level: 1 });
  expect(writes[0]).toEqual({ name: "Orchard", agentIds: ["iris@ridge"] });

  fireEvent.click(await page.findByRole("button", { name: "@iris" }));
  expect(page.getByRole<HTMLTextAreaElement>("combobox", { name: "Message" }).value).toBe("@iris ");
  const socket = await waitFor(() => {
    const socket = Socket.sockets.find((socket) => socket.requests.some((request) =>
      JSON.stringify(request).includes('"subscribeRoomFeed"')));
    expect(socket).toBeDefined();
    return socket!;
  });
  socket.frame({ ...feed, type: "feed_snapshot", roomId: "orchard", seq: 1, items: [{
    id: "r_1", role: "user", sender: "Morgan", senderId: "local", timestamp: Date.now(),
    text: "@iris check the draft", mentions: [{ agentId: borrowed.id, state: "received" }],
  }] });
  expect(await page.findByRole("button", { name: "@iris, Received" })).toBeTruthy();
  expect(page.getByText("check the draft", { exact: false })).toBeTruthy();

  page.getByRole("button", { name: "Room: agents and files" }).click();
  (await page.findByRole("button", { name: "Add agent" })).click();
  const picker = await page.findByRole("dialog", { name: "Add an agent" });
  (await within(picker).findByRole("button", { name: /Scout.*ridge/ })).click();
  await waitFor(() => expect(writes[1]).toEqual({ agentId: "scout@ridge" }));
});

it("keeps the question and the offline Stop error visible in a borrowed agent's run panel", async () => {
  const agentId = "iris@ridge";
  const request = { id: "r_7", role: "user", sender: "Morgan", senderId: "local", timestamp: Date.now(),
    text: "@iris check the draft", mentions: [{ agentId, state: "working" }] };
  const run = { agentId, messageId: request.id, runId: "run-1", startedBy: { id: "local", name: "Morgan" } };
  routes((url) => {
    if (url === path) return Response.json({ ...room, agents: [{ id: agentId, name: "Iris", borrowed: true }] });
    if (url.startsWith(path + "/feed?")) return Response.json({ ...feed, items: [request], roomRuns: [run] });
    if (url === path + "/feed/messages/r_7") return Response.json(request);
    if (url === path + "/agents/iris%40ridge/run") return Response.json({ runId: run.runId, items: [], live: null });
    if (url === path + "/agents/iris%40ridge/stop") return Response.json({ error: "Agent's gateway is offline" }, { status: 409 });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  (await page.findByRole("button", { name: /@iris, Working/ })).focus();
  fireEvent.click(await page.findByRole("button", { name: "Open run" }));
  const panel = within(await page.findByRole("complementary", { name: "Run" }));
  expect(await panel.findByText("check the draft", { exact: false })).toBeTruthy();
  fireEvent.click(await panel.findByRole("button", { name: "Stop" }));
  expect(await panel.findByRole("alert")).toHaveProperty("textContent", "Agent's gateway is offline");
});

it("can send room context while every borrowed agent is away", async () => {
  const posts: unknown[] = [];
  const request = { id: "r_1", role: "user", sender: "Morgan", timestamp: Date.now(), text: "@iris check the draft",
    mentions: [{ agentId: "iris@ridge", state: "replied", replyId: "r_2" }] };
  const answer = { id: "r_2", role: "assistant", timestamp: request.timestamp, text: "The draft is ready.", reasoning: [], toolCalls: [] };
  routes((url, init) => {
    if (url === path) return Response.json({ ...room, agents: [], hasAgents: true });
    if (url.startsWith(path + "/feed?")) return Response.json({ ...feed, items: [request] });
    if (url === path + "/feed/messages/r_1") return Response.json(request);
    if (url === path + "/feed/messages/r_2") return Response.json(answer);
    if (url === path + "/messages" && init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)));
      return Response.json({ id: "r_1", seq: 1, duplicate: false });
    }
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  const composer = await page.findByRole("combobox", { name: "Message" });
  fireEvent.input(composer, { target: { value: "@iris" } });
  expect(page.queryByRole("listbox", { name: "Agents in this room" })).toBeNull();
  fireEvent.input(composer, { target: { value: "@iris the east trees now have nine pears." } });
  page.getByRole("button", { name: /^Send$/ }).click();
  await waitFor(() => expect(posts).toEqual([
    { clientSendId: expect.any(String), message: "@iris the east trees now have nine pears." },
  ]));
  const mention = await page.findByRole("button", { name: "@iris, Replied" });
  expect(mention.textContent).toBe("@iris");
  mention.focus();
  fireEvent.click(await page.findByRole("button", { name: "Open run" }));
  const panel = within(await page.findByRole("complementary", { name: "Run" }));
  expect(await panel.findByText("check the draft", { exact: false })).toHaveProperty("textContent", expect.stringContaining("@iris check the draft"));
});

it("shows attached and agent-created files as cards and opens Room files", async () => {
  vi.stubGlobal("IntersectionObserver", VisibleFeedRows);
  const timestamp = Date.now();
  const attached = { id: "f1", name: "orchard.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 46080 };
  const first = { id: "f2", name: "notes.md", mimeType: "text/markdown", size: 200 };
  const second = { id: "f3", name: "summary.md", mimeType: "text/markdown", size: 300 };
  let listed = [attached];
  const answer = (id: string, text: string) => ({ id, text, role: "assistant", sender: "Pilot", timestamp, toolCallCount: 1 });
  const reply1 = answer("r_2", "I wrote the notes.");
  const reply2 = answer("r_3", "I wrote the summary.");
  routes((url) => {
    if (url.startsWith(path + "/feed?")) return Response.json({ ...feed, items: [{
      id: "r_1", role: "user", sender: "Morgan", timestamp, text: "See the orchard plan.\n\nAttachments: orchard.docx",
      attachments: [{ filename: attached.name, mimeType: attached.mimeType, fileId: attached.id }],
    }] });
    if (url === path + "/files") return Response.json({ items: listed });
    if (url === path + "/instructions" || url === path + "/notes") return Response.json({ text: "" });
    if (url === path + "/feed/messages/r_2" || url === path + "/feed/messages/r_3") {
      const [reply, file] = url.endsWith("r_2") ? [reply1, first] : [reply2, second];
      return Response.json({ ...reply, reasoning: [], toolCalls: [{
        id: "c1", name: "room_file_create", arguments: {}, status: "done", isError: false,
        result: { text: JSON.stringify({ id: file.id, name: file.name }) },
      }] });
    }
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  const card = await page.findByRole("button", { name: "orchard.docx, in room files" });
  expect(await within(card).findByText("Document · 45 KB")).toBeTruthy();
  expect(page.queryByText("Attachments: orchard.docx")).toBeNull();
  const socket = () => Socket.sockets.find(({ requests }) =>
    requests.some((frame) => (frame as { type?: string }).type === "subscribeRoomFeed"));
  await waitFor(() => expect(socket()).toBeTruthy());
  listed = [attached, first];
  socket()!.frame({ ...feed, type: "feed_delta", roomId: "orchard", seq: 1, upsert: [reply1] });
  await page.findByRole("button", { name: "notes.md, in room files" });
  listed = [attached, first, second];
  socket()!.frame({ ...feed, type: "feed_delta", roomId: "orchard", seq: 2, upsert: [reply2] });
  const output = await page.findByRole("button", { name: "summary.md, in room files" });
  fireEvent.click(page.getByRole("button", { name: "Room: agents and files" }));
  const panel = within(await page.findByRole("complementary", { name: "Room" }));
  expect(await panel.findByRole("button", { name: "summary.md" })).toBeTruthy();
  const filesHeading = panel.getByRole("heading", { name: "Files" });
  const scrollDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
  const scrollToFiles = vi.fn(function (this: HTMLElement) { return this.contains(filesHeading); });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollToFiles });
  try {
    fireEvent.click(output);
    await waitFor(() => expect(scrollToFiles).toHaveReturnedWith(true));
    scrollToFiles.mockClear();
    fireEvent.click(card);
    await waitFor(() => expect(scrollToFiles).toHaveReturnedWith(true));
  } finally {
    if (scrollDescriptor) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", scrollDescriptor);
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  }
});

it("previews a file from the room panel's Files list and returns to the panel on Escape", async () => {
  const created: Blob[] = [];
  URL.createObjectURL = (blob: Blob | MediaSource) => { created.push(blob as Blob); return "blob:room-file"; };
  URL.revokeObjectURL = () => {};
  routes((url) => {
    if (url === path + "/files") return Response.json({ items: [
      { id: "f1", name: "orchard.png", size: 4, mimeType: "image/png", createdAt: Date.now() },
      { id: "f2", name: "budget.xlsx", size: 2048, mimeType: "application/octet-stream", createdAt: Date.now() },
    ] });
    if (url === path + "/files/f1") return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-disposition": "attachment" } });
    if (url === path + "/instructions" || url === path + "/notes") return Response.json({ text: "" });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  await page.findByRole("heading", { name: /Orchard/, level: 1 });
  fireEvent.click(page.getByRole("button", { name: "Room: agents and files" }));
  const panel = within(await page.findByRole("complementary", { name: "Room" }));
  const screen = within(document.body);

  const open = await panel.findByRole("button", { name: "orchard.png" });
  open.focus();
  fireEvent.click(open);
  const dialog = within(await screen.findByRole("dialog", { name: "orchard.png" }));
  await waitFor(() => expect(document.querySelector(".viewer-image")?.getAttribute("src")).toBe("blob:room-file"));
  expect(created[0]!.type).toBe("image/png");
  expect(dialog.getByRole("link", { name: "Download" }).getAttribute("href")).toBe(path + "/files/f1");
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "orchard.png" })).toBeNull());
  expect(document.activeElement).toBe(open);

  fireEvent.click(panel.getByRole("button", { name: "budget.xlsx" }));
  const other = within(await screen.findByRole("dialog", { name: "budget.xlsx" }));
  expect(other.getByRole("link", { name: "Download" }).getAttribute("href")).toBe(path + "/files/f2");
  fireEvent.click(other.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog", { name: "budget.xlsx" })).toBeNull();
});

const roomActions = () => within(document.body);
// The room list is cached across tests, so every case uses its own room name: its menu only exists once fresh data arrived.
async function openRoomMenu(name: string, role: "owner" | "write" | "read", pinned = false) {
  const id = name.toLowerCase();
  const own = { ...room, id, name, role, pinned, unread: false, working: false };
  let gone = false;
  const calls: string[] = [];
  routes((url, init) => {
    if (url === `/api/rooms/${id}/archive`) { calls.push(init?.method ?? "GET"); gone = true; return Response.json({ ok: true, archived: true }); }
    if (url === `/api/rooms/${id}` && init?.method === "DELETE") { calls.push("DELETE room"); gone = true; return Response.json({ ok: true }); }
    if (url === "/api/rooms") return Response.json({ items: gone ? [] : [own] });
  });
  history.replaceState({}, "", "/");
  dispose = render(() => <App />, root);
  const sidebar = within(await within(root).findByRole("region", { name: "Your agents" }));
  (await sidebar.findByLabelText(name + " menu")).click();
  return { sidebar, calls };
}

it("offers Pin to top, Archive and Delete room to the owner of a room", async () => {
  await openRoomMenu("Grove", "owner");
  const menu = roomActions();
  const pin = await menu.findByRole("button", { name: "Pin to top" });
  expect(pin.querySelector("svg.lucide-pin")).toBeTruthy();
  expect(menu.getByRole("button", { name: "Archive" })).toBeTruthy();
  expect(menu.getByRole("button", { name: "Delete room…" })).toBeTruthy();
});

it("shows Unpin with the slashed thumbtack for a pinned room and only the pin item to a non-owner", async () => {
  await openRoomMenu("Meadow", "write", true);
  const menu = roomActions();
  const unpin = await menu.findByRole("button", { name: "Unpin" });
  expect(unpin.querySelector("svg.lucide-pin-off")).toBeTruthy();
  expect(menu.queryByRole("button", { name: "Archive" })).toBeNull();
  expect(menu.queryByRole("button", { name: "Delete room…" })).toBeNull();
});

it("archives a room from its menu at once and drops it from the sidebar", async () => {
  const { sidebar, calls } = await openRoomMenu("Vineyard", "owner");
  (await roomActions().findByRole("button", { name: "Archive" })).click();
  await waitFor(() => expect(sidebar.queryByRole("link", { name: /Vineyard/ })).toBeNull());
  expect(calls).toEqual(["PUT"]);
  expect(await roomActions().findByText("Room archived")).toBeTruthy();
});

it("deletes a room from its menu only after confirmation", async () => {
  const { sidebar, calls } = await openRoomMenu("Terrace", "owner");
  (await roomActions().findByRole("button", { name: "Delete room…" })).click();
  const dialog = within(await roomActions().findByRole("alertdialog", { name: "Delete room?" }));
  expect(calls).toEqual([]);
  dialog.getByRole("button", { name: "Cancel" }).click();
  await waitFor(() => expect(roomActions().queryByRole("alertdialog")).toBeNull());
  expect(calls).toEqual([]);
  expect(sidebar.getByRole("link", { name: /Terrace/ })).toBeTruthy();

  sidebar.getByLabelText("Terrace menu").click();
  (await roomActions().findByRole("button", { name: "Delete room…" })).click();
  within(await roomActions().findByRole("alertdialog", { name: "Delete room?" })).getByRole("button", { name: "Delete room" }).click();
  await waitFor(() => expect(sidebar.queryByRole("link", { name: /Terrace/ })).toBeNull());
  expect(calls).toEqual(["DELETE room"]);
});

function archivedRoomRoutes(role: "owner" | "read") {
  let archived = true;
  const detailReads = { count: 0 };
  routes((url, init) => {
    if (url === path + "/archive" && init?.method === "DELETE") { archived = false; return Response.json({ ok: true, archived }); }
    if (url === path) { detailReads.count += 1; return Response.json({ ...room, role, archived }); }
    if (url.startsWith(path + "/feed?")) return Response.json({ ...feed, items: [
      { id: "r_1", role: "assistant", sender: "Pilot", timestamp: Date.now(), text: "The orchard is ready.", toolCallCount: 0 },
    ] });
    // An archived room is absent from the sidebar list until it is restored.
    if (url === "/api/rooms") return Response.json({ items: archived ? [] : [{ ...room, role, archived, pinned: false, unread: false, working: false }] });
  });
  return detailReads;
}

it("replaces the composer of an archived room with a banner and lets the owner restore it", async () => {
  const reads = archivedRoomRoutes("owner");
  dispose = render(() => <App />, root);
  const page = within(root);
  expect(await page.findByText("This room is archived.")).toBeTruthy();
  expect(page.queryByRole("combobox", { name: "Message" })).toBeNull();
  expect(await page.findByRole("button", { name: "Copy reply" })).toBeTruthy();
  expect(page.queryByRole("button", { name: "Reply to Pilot" })).toBeNull();
  expect(page.queryByRole("alert")).toBeNull();
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(reads.count).toBe(1);

  fireEvent.click(page.getByRole("button", { name: "Restore" }));
  expect(await page.findByRole("combobox", { name: "Message" })).toBeTruthy();
  expect(await page.findByRole("button", { name: "Reply to Pilot" })).toBeTruthy();
  expect(page.queryByText("This room is archived.")).toBeNull();
  expect(await within(root).findByRole("link", { name: /Orchard/ })).toBeTruthy();
});

it("shows a member the archived banner without a restore action", async () => {
  archivedRoomRoutes("read");
  dispose = render(() => <App />, root);
  const page = within(root);
  expect(await page.findByText("This room is archived.")).toBeTruthy();
  expect(page.queryByRole("button", { name: "Restore" })).toBeNull();
  expect(page.queryByRole("combobox", { name: "Message" })).toBeNull();
});

it("turns the open room into an archived room when its owner archives it from the sidebar", async () => {
  let archived = false;
  routes((url, init) => {
    if (url === path + "/archive" && init?.method === "PUT") { archived = true; return Response.json({ ok: true, archived }); }
    if (url === path) return Response.json({ ...room, archived });
    if (url === "/api/rooms") return Response.json({ items: archived ? [] : [{ ...room, archived, pinned: false, unread: false, working: false }] });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  expect(await page.findByRole("combobox", { name: "Message" })).toBeTruthy();
  (await page.findByLabelText("Orchard menu")).click();
  (await within(document.body).findByRole("button", { name: "Archive" })).click();
  expect(await page.findByText("This room is archived.")).toBeTruthy();
  expect(page.queryByRole("combobox", { name: "Message" })).toBeNull();
  expect(page.queryByRole("alert")).toBeNull();
});

class VisibleFeedRows {
  constructor(private readonly callback: IntersectionObserverCallback) {}
  observe(target: Element) {
    queueMicrotask(() => this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
  }
  unobserve() {}
  disconnect() {}
}

it("shows a room tool result in Full and follows a live change to Simple", async () => {
  vi.stubGlobal("IntersectionObserver", VisibleFeedRows);
  const answer = { id: "r_8", role: "assistant", sender: "Pilot", timestamp: 1000, text: "Checked the orchard report.", toolCallCount: 1 };
  routes((url) => {
    if (url.startsWith(path + "/feed?")) return Response.json({ ...feed, items: [answer] });
    if (url === path + "/feed/messages/r_8") return Response.json({
      ...answer, reasoning: [], toolCalls: [{
        id: "report", name: "read_report", arguments: { name: "orchard" },
        status: "done", isError: false, result: { text: "Found 24 trees." },
      }],
    });
  });
  setDetailLevel("full");
  try {
    dispose = render(() => <App />, root);
    const page = within(root);
    expect(await page.findByText("Checked the orchard report.")).toBeTruthy();
    expect(page.queryByRole("button", { name: /^(Simple|Full)$/ })).toBeNull();
    fireEvent.click(await page.findByRole("button", { name: /Worked.*1 tool call/ }));
    fireEvent.click(page.getByRole("button", { name: "Called tools" }));
    fireEvent.click(page.getByRole("button", { name: /read.report/i }));
    expect(await page.findByText("Found 24 trees.")).toBeTruthy();
    setDetailLevel("simple");
    expect(page.queryByText("Found 24 trees.")).toBeNull();
  } finally {
    setDetailLevel("simple");
  }
});
