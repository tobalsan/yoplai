// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, getByRole, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import { Route, Router } from "@solidjs/router";

window.matchMedia = vi.fn().mockReturnValue({ matches: false });
const { AgentSidebar } = await import("./AgentSidebar");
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
const idle = { running: false, lastResponseAt: 0, excerpt: "", unread: false };
let entries: Record<string, typeof idle>;
let reads: { agentId: string; seenAt: number }[];
let fetches: number;
let continuous: boolean;
const disposers: (() => void)[] = [];
async function flush() { await vi.advanceTimersByTimeAsync(0); }
function mount() {
  const host = document.body.appendChild(document.createElement("div"));
  disposers.push(render(() => <Router><Route path="*" component={() => <>
    <AgentSidebar collapsed={() => false} />
    <TurnNotifier enabled={true} />
  </>} /></Router>, host));
  return host;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(responseAt + 6 * 60_000);
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  window.history.replaceState(null, "", "/agents");
  localStorage.clear();
  continuous = true;
  entries = {};
  reads = [];
  fetches = 0;
  Socket.instances = [];
  play.mockClear();
  setCapabilitiesForTests({ multiUser: true, user: { id: crypto.randomUUID() } });
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("Audio", class { play = play; });
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const path = String(input).split("?")[0];
    if (path.endsWith("/me/durable-mode")) return Response.json({ enabled: continuous });
    if (path.endsWith("/me/sidebar-order")) return Response.json({ agentIds: [] });
    if (path.endsWith("/top-extensions")) return Response.json({ extensions: [], mcp: [] });
    if (path.endsWith("/me/agent-activity")) {
      fetches++;
      return Response.json({ agents: entries });
    }
    if (path.endsWith("/me/agent-read") && init?.method === "PUT") {
      reads.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true });
    }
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
  resetCapabilitiesForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("shows activity for local and linked rows and marks a linked reply read when opened", async () => {
  entries = {
    local: { running: true, lastResponseAt: responseAt, excerpt: "Local answer", unread: true },
    "linked@studio": { running: true, lastResponseAt: responseAt, excerpt: "Linked answer", unread: true },
  };
  const view = mount();
  await flush();
  for (const name of ["Local", "Linked"]) {
    const row = within(getByRole(view, "link", { name: new RegExp(name + ".*" + name + " answer") }));
    expect(row.getByRole("img", { name: "Running" })).toBeTruthy();
    expect(row.getByRole("img", { name: "Unread messages" })).toBeTruthy();
    expect(row.getByText("6m")).toBeTruthy();
  }
  expect(getByRole(view, "link", { name: /Description fallback/ })).toBeTruthy();
  fireEvent.click(getByRole(view, "link", { name: /Linked answer/ }));
  await flush();
  expect(reads).toEqual([{ agentId: "linked@studio", seenAt: responseAt }]);
  const linked = within(getByRole(view, "link", { name: /Linked answer/ }));
  expect(linked.queryByRole("img", { name: "Unread messages" })).toBeNull();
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
  expect(getByRole(view, "img", { name: "Running" })).toBeTruthy();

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
  expect(within(view).queryByRole("img", { name: "Running" })).toBeNull();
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
  localStorage.setItem("yoplai:notify-sound", "off");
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
  entries = { "linked@studio": { ...idle, lastResponseAt: responseAt, unread: true } };
  mount();
  await flush();
  expect(reads).toEqual([]);
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await flush();
  expect(reads).toEqual([{ agentId: "linked@studio", seenAt: responseAt }]);
});
