// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getByRole, queryByRole, within } from "@testing-library/dom";
import { ErrorBoundary } from "solid-js";
import { render } from "solid-js/web";
import { Route, Router } from "@solidjs/router";

Object.assign(window, { matchMedia: () => Object.assign(new EventTarget(), { matches: false }) });
const { LeftNavShell } = await import("./LeftNavShell");
const { setSidebarCollapsedPersistent } = await import("../lib/layout");
const { TurnNotifier } = await import("./TurnNotifier");
const { resetCapabilitiesForTests, setCapabilitiesForTests } = await import("../lib/capabilities");

class Socket {
  static OPEN = 1;
  static instances: Socket[] = [];
  readyState = 1;
  onmessage?: (event: { data: string }) => void;
  constructor() { Socket.instances.push(this); }
  send() {}
  close() { this.readyState = 3; }
  nudge(agentId: string) {
    this.onmessage?.({ data: JSON.stringify({ type: "agent_activity", agentId }) });
  }
}

const play = vi.fn(() => Promise.resolve());
const responseAt = Date.UTC(2026, 10, 29, 10);
const idle: { running: boolean; lastResponseAt: number; lastResponseThread?: string | null; excerpt: string; unread: boolean } =
  { running: false, lastResponseAt: 0, lastResponseThread: null, excerpt: "", unread: false };
let entries: Record<string, typeof idle & {
  workingThread?: string; threadReply?: { thread: string; text: string; at: number };
  lastMessageAt?: number; ownExcerpt?: true;
}>;
let reads: { agentId: string; seenAt: number }[];
let fetches: number;
let feedResponse: (thread: string | null) => Response;
let continuous: boolean;
let groups: { id: string; name: string; agentIds: string[] }[];
let pinned: string[];
const disposers: (() => void)[] = [];
async function flush() { await vi.advanceTimersByTimeAsync(0); }
function mount(collapsed = false) {
  setSidebarCollapsedPersistent(collapsed);
  const host = document.body.appendChild(document.createElement("div"));
  disposers.push(render(() => <Router><Route path="*" component={() => <>
    <LeftNavShell />
    <TurnNotifier enabled={true} />
  </>} /></Router>, host));
  return host;
}

async function mountChat(collapsed = false) {
  const { ChatView } = await import("./ChatView");
  setSidebarCollapsedPersistent(collapsed);
  const host = document.body.appendChild(document.createElement("div"));
  disposers.push(render(() => <Router root={(props) => <><LeftNavShell>{props.children}</LeftNavShell><TurnNotifier enabled={true} /></>}>
    <Route path="/" component={() => <h1>Home</h1>} />
    <Route path="/chat/:agentId" component={ChatView} />
  </Router>, host));
  return host;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(responseAt + 6 * 60_000);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  window.history.replaceState(null, "", "/");
  localStorage.clear();
  continuous = true;
  groups = [];
  pinned = [];
  entries = {};
  reads = [];
  fetches = 0;
  feedResponse = (thread) => {
    const agent = entries.local ?? entries["linked@studio"];
    const owns = agent && (agent.lastResponseThread ?? null) === thread;
    return Response.json({ items: owns ? [{ id: "reply", role: "assistant", text: "Done.", timestamp: agent.lastResponseAt, toolCallCount: 0 }] : [], hasBefore: false, hasAfter: false, live: null });
  };
  Socket.instances = [];
  play.mockClear();
  setCapabilitiesForTests({ multiUser: true, user: { id: crypto.randomUUID() } });
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("Audio", class { play = play; });
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const path = String(input).split("?")[0];
    if (path.endsWith("/me/durable-mode")) return Response.json({ enabled: continuous });
    if (path.endsWith("/me/sidebar-order")) return Response.json({ agentIds: [], pinned, groups });
    if (path.endsWith("/top-extensions")) return Response.json({ extensions: [], mcp: [] });
    if (path.endsWith("/me/agent-activity")) {
      fetches++;
      return Response.json({ agents: entries });
    }
    if (path.endsWith("/me/agent-read") && init?.method === "PUT") {
      reads.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true });
    }
    if (path.endsWith("/feed")) {
      const thread = new URL(String(input), "http://x").searchParams.get("thread");
      return feedResponse(thread);
    }
    if (path.endsWith("/threads") || path.endsWith("/device-links")) return Response.json([]);
    if (path.endsWith("/agents/local")) return Response.json({ id: "local", name: "Local", role: "Local role", durable: true });
    if (path.endsWith("/agents/linked%40studio")) return Response.json({ id: "linked@studio", name: "Linked", gateway: "studio", role: "Linked role", durable: true });
    if (path.endsWith("/agents")) return Response.json([
      { id: "local", name: "Local", role: "Local role", durable: true },
      { id: "linked@studio", name: "Linked", gateway: "studio", role: "Linked role" },
      { id: "new", name: "New", description: "Description fallback" },
    ]);
    return Response.json({ items: [] });
  }));
});
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  document.body.innerHTML = "";
  setSidebarCollapsedPersistent(false);
  resetCapabilitiesForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("summarizes a collapsed group and keeps the agent being read in view", async () => {
  window.history.replaceState(null, "", "/chat/local");
  groups = [{ id: "research", name: "Research", agentIds: ["local", "linked@studio", "new"] }];
  localStorage.setItem("mage:collapsed-agent-groups", '["research"]');
  entries = {
    local: idle,
    "linked@studio": { ...idle, unread: true, lastResponseAt: responseAt },
    new: { ...idle, running: true },
  };
  const view = mount();
  await flush();
  const group = within(getByRole(view, "region", { name: "Research" }));
  expect(group.getByRole("button", { name: /Research.*an agent is working.*1 with new messages/, expanded: false })).toBeTruthy();
  expect(group.getByRole("link", { name: /Local role/ })).toBeTruthy();
  expect(group.getAllByRole("link")).toHaveLength(1);
});

it("shows pinned members in their group's summary while keeping their links on the shelf", async () => {
  groups = [{ id: "research", name: "Research", agentIds: ["linked@studio", "new"] }];
  pinned = ["linked@studio", "new"];
  localStorage.setItem("mage:collapsed-agent-groups", '["research"]');
  entries = {
    "linked@studio": { ...idle, unread: true, lastResponseAt: responseAt },
    new: { ...idle, running: true },
  };
  const view = mount();
  await flush();
  const group = within(getByRole(view, "region", { name: "Research" }));
  const heading = group.getByRole("button", { name: /Research.*an agent is working.*1 with new messages/, expanded: false });
  expect(within(heading).getAllByAltText("")).toHaveLength(2);

  heading.click();
  expect(group.getByRole("button", { name: "Research", expanded: true })).toBeTruthy();
  expect(group.queryByText(/Empty\. Drag agents here/)).toBeNull();
  expect(group.queryByRole("link")).toBeNull();
  expect(getByRole(view, "link", { name: /New.*Working/ })).toBeTruthy();
});

it("badges working rows on the avatar without showing age or unread status", async () => {
  entries = {
    local: { running: true, lastResponseAt: responseAt, excerpt: "Local answer", unread: true },
    "linked@studio": { running: true, workingThread: "Orchard", lastResponseAt: responseAt, excerpt: "Linked answer", unread: true },
  };
  const view = mount();
  await flush();
  const local = getByRole(view, "link", { name: /^Local\s*Working…\s*, Working$/ });
  expect(within(local).getByText("Working…")).toBeTruthy();
  expect(within(local).queryByText("Local answer")).toBeNull();
  expect(within(local).queryByText("6m")).toBeNull();
  expect(local.querySelector(".durable-agent-avatar > .durable-agent-energy canvas")).not.toBeNull();
  expect(local.querySelector(".durable-agent-meta .durable-agent-energy, .durable-agent-dot")).toBeNull();
  const linked = getByRole(view, "link", { name: /^Linked\s*, on studio\s*Working in Orchard\s*, Working in Orchard$/ });
  expect(linked.querySelector(".durable-agent-avatar > .durable-agent-energy")).not.toBeNull();
  expect(within(view).queryByText(", New messages")).toBeNull();
  expect(within(view).queryByRole("img", { name: "Running" })).toBeNull();
  expect(getByRole(view, "link", { name: /Description fallback/ })).toBeTruthy();
});

it("badges a working pinned tile on its avatar and drops the badge when the run ends", async () => {
  pinned = ["local"];
  entries = { local: { ...idle, running: true, lastResponseAt: responseAt } };
  const view = mount();
  await flush();
  const tile = getByRole(view, "link", { name: /Local.*, Working/ });
  expect(tile.closest(".durable-pinned-tile")).not.toBeNull();
  expect(tile.querySelector(".durable-agent-avatar > .durable-agent-energy canvas")).not.toBeNull();
  expect(tile.querySelector(".durable-agent-meta .durable-agent-energy")).toBeNull();

  entries = { local: { ...idle, lastResponseAt: responseAt + 1 } };
  Socket.instances.at(-1)?.nudge("local");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(view.querySelector(".durable-agent-energy")).toBeNull();
});

it("holds the working subtitle until the finale releases unread and read rows", async () => {
  window.history.replaceState(null, "", "/chat/linked%40studio");
  entries = {
    local: { ...idle, running: true, workingThread: "Orchard" },
    "linked@studio": { ...idle, running: true },
  };
  const view = mount();
  await flush();
  const local = () => within(getByRole(view, "link", { name: /^Local/ }));
  const linked = () => within(getByRole(view, "link", { name: /^Linked/ }));
  entries = {
    local: { ...idle, lastResponseAt: responseAt, unread: true,
      threadReply: { thread: "Orchard", text: "Six apples.", at: responseAt } },
    "linked@studio": { ...idle, excerpt: "Ready.", lastResponseAt: responseAt, unread: true },
  };
  Socket.instances[0].nudge("local");
  await flush();
  await vi.advanceTimersByTimeAsync(25);
  window.dispatchEvent(new Event("focus"));
  await flush();
  await vi.advanceTimersByTimeAsync(205);
  expect(local().getByText("Working in")).toBeTruthy();
  expect(linked().getByText("Working…")).toBeTruthy();
  expect(local().queryByText(", New messages")).toBeNull();
  expect(local().queryByText("6m")).toBeNull();
  await vi.advanceTimersByTimeAsync(20);
  expect(local().getByText("Orchard:")).toBeTruthy();
  expect(local().getByText("Six apples.")).toBeTruthy();
  expect(local().getByText(", New messages")).toBeTruthy();
  expect(local().queryByText("6m")).toBeNull();
  expect(linked().getByText("Ready.")).toBeTruthy();
  expect(linked().getByText("6m")).toBeTruthy();
  expect(linked().queryByText(", New messages")).toBeNull();
});

it("waits for Nova to release unread when a group expands during the fade", async () => {
  groups = [{ id: "research", name: "Research", agentIds: ["local"] }];
  localStorage.setItem("mage:collapsed-agent-groups", '["research"]');
  entries = { local: { ...idle, running: true } };
  const view = mount();
  await flush();
  const group = within(getByRole(view, "region", { name: "Research" }));
  expect(group.queryByRole("link", { name: /^Local/ })).toBeNull();

  entries = { local: { ...idle, lastResponseAt: responseAt, excerpt: "Ready.", unread: true } };
  Socket.instances[0].nudge("local");
  await flush();
  group.getByRole("button", { name: /Research.*1 with new messages/, expanded: false }).click();
  const row = () => within(group.getByRole("link", { name: /^Local/ }));
  expect(row().getByText("Working…")).toBeTruthy();
  expect(row().queryByText(", New messages")).toBeNull();
  await vi.advanceTimersByTimeAsync(239);
  expect(row().getByText("Working…")).toBeTruthy();
  expect(row().queryByText(", New messages")).toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  expect(row().queryByText("Working…")).toBeNull();
  expect(row().getByText(", New messages")).toBeTruthy();
  expect(row().getByText("Ready.")).toBeTruthy();
});

it("announces each observed finish with the rail collapsed and flags unseen replies", async () => {
  window.history.replaceState(null, "", "/chat/linked%40studio");
  entries = { local: { ...idle, running: true }, "linked@studio": { ...idle, running: true }, new: { ...idle, running: true } };
  const view = mount(true);
  await flush();
  const nav = within(getByRole(view, "navigation", { name: "Primary" }));
  expect(nav.queryByRole("img", { name: "New messages" })).toBeNull();
  expect(within(view).queryByText(/finished\./)).toBeNull();

  entries = {
    local: { ...idle, lastResponseAt: responseAt, excerpt: "New reply.", unread: true },
    "linked@studio": { ...idle, lastResponseAt: responseAt, excerpt: "Visible reply.", unread: true },
    new: idle,
  };
  Socket.instances[0].nudge("local");
  await flush();
  const announcement = within(document.body).getAllByRole("status").find((node) => node.textContent?.includes("Local finished"));
  expect(announcement?.getAttribute("aria-live")).toBe("polite");
  expect(announcement?.textContent).toBe("Local finished. New message. Linked finished. New finished.");
  expect(nav.getByRole("img", { name: "New messages" })).toBeTruthy();

  entries.local = { ...entries.local, unread: false };
  await vi.advanceTimersByTimeAsync(250);
  Socket.instances[0].nudge("local");
  await flush();
  expect(nav.queryByRole("img", { name: "New messages" })).toBeNull();
});

it("refreshes immediately on a nudge and plays once after the whole agent stops in a hidden tab", async () => {
  const view = mount();
  entries = { local: idle };
  await flush();
  expect(play).not.toHaveBeenCalled();
  expect(Socket.instances).toHaveLength(1);
  const socket = Socket.instances[0];
  const initialFetches = fetches;
  entries = { local: { ...idle, running: true } };
  socket.nudge("local");
  expect(fetches).toBe(initialFetches + 1);
  await flush();
  expect(within(view).getByText("Working…")).toBeTruthy();

  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  entries = { local: { ...idle, running: true, lastResponseAt: responseAt } };
  for (let i = 0; i < 10; i++) socket.nudge("local");
  expect(fetches).toBe(initialFetches + 1);
  await vi.advanceTimersByTimeAsync(250);
  expect(fetches).toBe(initialFetches + 2);
  expect(play).not.toHaveBeenCalled();

  entries = { local: { ...idle, lastResponseAt: responseAt } };
  socket.nudge("local");
  await flush();
  await vi.advanceTimersByTimeAsync(150);
  expect(play).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(110);
  expect(within(view).queryByText("Working…")).toBeNull();
  socket.nudge("local");
  await vi.advanceTimersByTimeAsync(250);
  await vi.advanceTimersByTimeAsync(150);
  expect(play).toHaveBeenCalledTimes(1);
});

it("starts quietly, rings on an idle reply found by the poll, and ignores older replies and muted completions", async () => {
  entries = { "linked@studio": { ...idle, lastResponseAt: responseAt } };
  const view = mount();
  await flush();
  expect(play).not.toHaveBeenCalled();
  expect(getByRole(view, "link", { name: /Linked role/ })).toBeTruthy();
  entries = { "linked@studio": { ...idle, lastResponseAt: responseAt + 1000 } };
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.advanceTimersByTimeAsync(150);
  expect(play).toHaveBeenCalledTimes(1);
  entries = { "linked@studio": { ...idle, lastResponseAt: responseAt - 1000 } };
  Socket.instances[0].nudge("linked@studio");
  await flush();
  await vi.advanceTimersByTimeAsync(150);
  expect(play).toHaveBeenCalledTimes(1);
  entries = { "linked@studio": { ...idle, lastResponseAt: responseAt } };
  Socket.instances[0].nudge("linked@studio");
  await vi.advanceTimersByTimeAsync(250);
  await vi.advanceTimersByTimeAsync(150);
  expect(play).toHaveBeenCalledTimes(1);
  localStorage.setItem("mage:notify-sound", "off");
  entries = { "linked@studio": { ...idle, lastResponseAt: responseAt + 2000 } };
  Socket.instances[0].nudge("linked@studio");
  await flush();
  await vi.advanceTimersByTimeAsync(150);
  expect(play).toHaveBeenCalledTimes(1);
});

it("rings on settlement of an initially running turn without a reply and claims it only once across tabs", async () => {
  entries = { local: { ...idle, running: true } };
  mount();
  mount();
  await flush();
  expect(play).not.toHaveBeenCalled();
  entries = { local: idle };
  for (const socket of Socket.instances) socket.nudge("local");
  await flush();
  await vi.advanceTimersByTimeAsync(150);
  expect(play).toHaveBeenCalledTimes(1);
  entries = { local: { ...idle, running: true } };
  Socket.instances[0].nudge("local");
  await vi.advanceTimersByTimeAsync(250);
  entries = { local: idle };
  Socket.instances[0].nudge("local");
  await flush();
  await vi.advanceTimersByTimeAsync(150);
  expect(play).toHaveBeenCalledTimes(1);
});

it("makes no activity requests in classic mode even with a status socket", async () => {
  continuous = false;
  mount();
  await flush();
  Socket.instances[0].nudge("local");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetches).toBe(0);
  expect(reads).toEqual([]);
});

it("marks a thread's agent read when its tab becomes visible", async () => {
  window.history.replaceState(null, "", "/chat/linked%40studio?thread=orchard");
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  entries = { "linked@studio": { ...idle, lastResponseAt: responseAt, lastResponseThread: "orchard", unread: true } };
  await mountChat();
  await flush();
  expect(reads).toEqual([]);
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await flush();
  expect(reads).toEqual([{ agentId: "linked@studio", seenAt: responseAt }]);
});

async function navigate(url: string) {
  window.history.pushState(null, "", url);
  window.dispatchEvent(new PopStateEvent("popstate"));
  await vi.advanceTimersByTimeAsync(100);
}

it.each([
  ["Main", "/chat/local", "/chat/local?thread=orchard", "orchard"],
  ["a thread", "/chat/local?thread=orchard", "/chat/local", null],
])("with the drawer closed, %s open does not read a reply owned by the other conversation", async (_name, shown, other, owner) => {
  window.history.replaceState(null, "", shown);
  entries = { local: { ...idle, lastResponseAt: responseAt + 1_000, lastResponseThread: owner, unread: true } };
  await mountChat(true);
  await flush();
  expect(reads).toEqual([]);
  await navigate(other);
  expect(reads).toEqual([{ agentId: "local", seenAt: responseAt + 1_000 }]);
});

it("keeps the owning thread's reply unread until its feed delivers it, then reads once", async () => {
  window.history.replaceState(null, "", "/chat/local?thread=orchard");
  const at = responseAt + 1_000;
  entries = { local: { ...idle, lastResponseAt: at, lastResponseThread: "orchard", unread: true } };
  let attempt = 0;
  feedResponse = () => {
    attempt++;
    if (attempt === 1) return Response.json({ error: "down" }, { status: 503 });
    const items = attempt === 2 ? [{ id: "old", role: "assistant", text: "Earlier.", timestamp: at - 1, toolCallCount: 0 }]
      : [{ id: "reply", role: "assistant", text: "Done.", timestamp: at, toolCallCount: 0 }];
    return Response.json({ items, hasBefore: false, hasAfter: false, live: null });
  };
  const view = await mountChat();
  await flush();
  expect(getByRole(view, "alert").textContent).toBe("Could not load messages.");
  expect(reads).toEqual([]);
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(300);
  expect(attempt).toBe(2);
  expect(reads).toEqual([]);
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(300);
  expect(attempt).toBe(3);
  expect(reads).toEqual([{ agentId: "local", seenAt: at }]);
});

it("keeps a settled reply unread while the feed page is still live, then reads once", async () => {
  window.history.replaceState(null, "", "/chat/local?thread=orchard");
  const at = responseAt + 1_000;
  entries = { local: { ...idle, lastResponseAt: at, lastResponseThread: "orchard", unread: true } };
  let attempt = 0;
  feedResponse = () => {
    attempt++;
    if (attempt === 1) return Response.json({ items: [{ id: "reply", role: "assistant", text: "", timestamp: at, toolCallCount: 1 }], hasBefore: false, hasAfter: false, live: { text: "", reasoning: [], toolCalls: [], runId: "run" } });
    return Response.json({ items: [{ id: "reply", role: "assistant", text: "Done.", timestamp: at, toolCallCount: 1 }], hasBefore: false, hasAfter: false, live: null });
  };
  await mountChat();
  await flush();
  expect(attempt).toBe(1);
  expect(reads).toEqual([]);
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(300);
  expect(attempt).toBe(2);
  expect(reads).toEqual([{ agentId: "local", seenAt: at }]);
});

it("does not read the newest Main reply while a draft thread is open", async () => {
  window.history.replaceState(null, "", "/chat/local?thread=orchard");
  entries = { local: { ...idle, lastResponseAt: responseAt, lastResponseThread: null, unread: true } };
  const view = await mountChat();
  await flush();
  expect(reads).toEqual([]);
  getByRole(view, "button", { name: "New thread" }).click();
  await vi.advanceTimersByTimeAsync(100);
  expect(window.location.search).toBe("");
  expect(reads).toEqual([]);
});

it("does not read a reply from an older gateway that omits its owner", async () => {
  window.history.replaceState(null, "", "/chat/local");
  entries = { local: { ...idle, lastResponseAt: responseAt, lastResponseThread: undefined, unread: true } };
  await mountChat();
  await flush();
  expect(reads).toEqual([]);
});

it.each([
  ["Main", "/chat/local", "orchard", "/chat/local?thread=orchard"],
  ["a thread", "/chat/local?thread=orchard", null, "/chat/local"],
])("keeps the unread reply for %s's other conversation across real sidebar clicks away and back", async (_name, shown, owner, expected) => {
  window.history.replaceState(null, "", shown);
  entries = { local: { ...idle, lastResponseAt: responseAt + 1_000, lastResponseThread: owner, unread: true } };
  const originalFetch = globalThis.fetch;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).startsWith("/api/me/agent-focus?agentId=local")
      ? Response.json({ thread: reads.length ? null : owner })
      : originalFetch(input, init)));
  const view = await mountChat();
  await flush();
  expect(reads).toEqual([]);
  getByRole(view, "link", { name: /^New/ }).click();
  await flush();
  expect(window.location.pathname).toBe("/chat/new");
  const local = getByRole(view, "link", { name: /^Local.*New messages/ });
  local.click();
  await flush();
  expect(window.location.pathname + window.location.search).toBe(expected);
  expect(reads).toEqual([{ agentId: "local", seenAt: responseAt + 1_000 }]);
});

it("waits for focus before opening an unread agent in its thread", async () => {
  let finishLookup!: (response: Response) => void;
  const reply = new Promise<Response>((resolve) => { finishLookup = resolve; });
  const originalFetch = globalThis.fetch;
  const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
    input === "/api/me/agent-focus?agentId=local" ? reply : originalFetch(input, init));
  vi.stubGlobal("fetch", fetch);
  entries = { local: { ...idle, lastResponseAt: responseAt, lastResponseThread: "orchard #1", unread: true } };
  const view = await mountChat();
  await flush();

  getByRole(view, "link", { name: /^Local/ }).click();
  await flush();
  expect(fetch).toHaveBeenCalledWith("/api/me/agent-focus?agentId=local", expect.any(Object));
  expect(window.location.pathname).toBe("/");
  expect(reads).toEqual([]);

  finishLookup(Response.json({ thread: "orchard #1" }));
  await flush();
  expect(window.location.pathname + window.location.search).toBe("/chat/local?thread=orchard+%231");
  expect(reads).toEqual([{ agentId: "local", seenAt: responseAt }]);
});

it.each(["error", "timeout"])("opens Main when the focus lookup hits a %s", async (failure) => {
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    if (ms !== 2_000) return nativeTimeout(ms);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  const originalFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    if (input !== "/api/me/agent-focus?agentId=local") return originalFetch(input, init);
    if (failure === "error") return Promise.resolve(new Response(null, { status: 503 }));
    return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
  });
  const view = mount();
  await flush();

  getByRole(view, "link", { name: /^Local/ }).click();
  if (failure === "timeout") {
    await vi.advanceTimersByTimeAsync(1_999);
    expect(window.location.pathname).toBe("/");
    await vi.advanceTimersByTimeAsync(1);
  }
  await flush();
  expect(window.location.pathname + window.location.search).toBe("/chat/local");
});

it("lets modified and selected-agent clicks use their original links", async () => {
  window.history.replaceState(null, "", "/chat/local?thread=orchard");
  const view = mount();
  await flush();

  const other = getByRole(view, "link", { name: /^New/ });
  const modified = new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true });
  // Stop the test DOM's default navigation only after observing the real handlers.
  let modifiedPrevented = true;
  window.addEventListener("click", (event) => {
    modifiedPrevented = event.defaultPrevented;
    event.preventDefault();
  }, { once: true });
  other.dispatchEvent(modified);
  expect(modifiedPrevented).toBe(false);
  expect(other.getAttribute("href")).toBe("/chat/new");

  getByRole(view, "link", { name: /^Local/ }).click();
  await flush();
  expect(window.location.pathname + window.location.search).toBe("/chat/local");
  expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input).includes("/me/agent-focus"))).toBe(false);
});

it.each([
  { status: 200, thread: "orchard", destination: "/chat/linked%40studio?thread=orchard" },
  { status: 503, thread: null, destination: "/chat/linked%40studio" },
])("looks up linked focus and navigates to $destination on HTTP $status", async ({ status, thread, destination }) => {
  const focusUrl = "/api/me/agent-focus?agentId=linked%40studio";
  const originalFetch = globalThis.fetch;
  const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
    input === focusUrl ? Promise.resolve(Response.json({ thread }, { status })) : originalFetch(input, init));
  vi.stubGlobal("fetch", fetch);
  const view = mount();
  await flush();
  getByRole(view, "link", { name: /^Linked/ }).click();
  await flush();
  expect(window.location.pathname + window.location.search).toBe(destination);
  expect(fetch).toHaveBeenCalledWith(focusUrl, expect.any(Object));
});

it.each(["offline", "stalled", "waiting on a mode save"])("opens linked Main while %s and loads chat after retry", async (scenario) => {
  const { ChatView } = await import("./ChatView");
  const { saveDurableMode } = await import("../api/durable-mode");
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    if (ms > 2_000) return nativeTimeout(ms);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  let recover!: (response: Response) => void;
  const recovered = new Promise<Response>((resolve) => { recover = resolve; });
  let finishSave!: (response: Response) => void;
  const saving = new Promise<Response>((resolve) => { finishSave = resolve; });
  let retrying = false;
  const originalFetch = globalThis.fetch;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/me/agent-focus?agentId=linked%40studio") {
      if (scenario === "stalled") await new Promise((resolve) => setTimeout(resolve, 1_500));
      return Response.json({ thread: null });
    }
    if (url === "/api/me/durable-mode" && init?.method === "PUT") return saving;
    if (url === "/api/agents/linked%40studio") {
      if (retrying) return recovered;
      if (scenario !== "stalled") return Response.json({ error: "gateway_offline", gateway: "studio" }, { status: 502 });
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"id":'));
          init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
        },
      }), { headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/relay/device-links") return Response.json([]);
    return originalFetch(input, init);
  }));
  const view = document.body.appendChild(document.createElement("div"));
  disposers.push(render(() => <Router root={(props) => <LeftNavShell>
    <ErrorBoundary fallback={<p role="alert">Could not load this page.</p>}>{props.children}</ErrorBoundary>
  </LeftNavShell>}>
    <Route path="/" component={() => <h1>Home</h1>} />
    <Route path="/chat/:agentId" component={ChatView} />
  </Router>, view));
  await flush();

  const modeSave = scenario === "waiting on a mode save" ? saveDurableMode(false).catch(() => undefined) : undefined;
  getByRole(view, "link", { name: /^Linked/ }).click();
  if (scenario === "stalled") await vi.advanceTimersByTimeAsync(1_500);
  await flush();
  expect(window.location.pathname + window.location.search).toBe("/chat/linked%40studio");
  expect(queryByRole(view, "alert")).toBeNull();
  if (scenario !== "offline") {
    expect(queryByRole(view, "heading", { name: "Linked · Main" })).toBeNull();
    expect(queryByRole(view, "button", { name: "Retry connection" })).toBeNull();
    await vi.advanceTimersByTimeAsync(scenario === "stalled" ? 500 : 2_000);
  }

  expect(getByRole(view, "heading", { name: "Linked · Main" })).toBeTruthy();
  finishSave(new Response(null, { status: 503 }));
  await modeSave;
  retrying = true;
  getByRole(view, "button", { name: "Retry connection" }).click();
  await flush();
  expect(queryByRole(view, "heading", { name: "Linked · Main" })).toBeNull();
  expect(queryByRole(view, "button", { name: "Retry connection" })).toBeNull();
  recover(Response.json({ id: "linked@studio", name: "Linked", gateway: "studio" }));
  await flush();
  expect(getByRole(view, "region", { name: "Chat transcript" })).toBeTruthy();
});

it("waits for a pending focus save before looking up the same agent", async () => {
  const { saveAgentFocus } = await import("../api/agent-focus");
  let finishSave!: (response: Response) => void;
  const saved = new Promise<Response>((resolve) => { finishSave = resolve; });
  const originalFetch = globalThis.fetch;
  const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    if (input === "/api/me/agent-focus" && init?.method === "PUT") return saved;
    if (input === "/api/me/agent-focus?agentId=local") return Promise.resolve(Response.json({ thread: "orchard" }));
    return originalFetch(input, init);
  });
  vi.stubGlobal("fetch", fetch);
  const view = mount();
  await flush();

  saveAgentFocus("local", "orchard");
  await flush();
  getByRole(view, "link", { name: /^Local/ }).click();
  await flush();
  expect(window.location.pathname).toBe("/");
  expect(fetch).not.toHaveBeenCalledWith("/api/me/agent-focus?agentId=local", expect.any(Object));

  finishSave(Response.json({ ok: true }));
  await flush();
  expect(window.location.pathname + window.location.search).toBe("/chat/local?thread=orchard");
});
