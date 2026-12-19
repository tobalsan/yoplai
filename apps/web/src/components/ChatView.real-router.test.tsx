// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, getByRole, queryByRole, waitFor } from "@testing-library/dom";
import { Route, Router, useLocation } from "@solidjs/router";
import { delegateEvents, render } from "solid-js/web";
import { ChatView } from "./ChatView";
import { ToolbarOnlyShell } from "./ChatView.test-shell";
import type { SubscriptionCallbacks } from "../api/realtime";
import type { StreamCallbacks } from "../api/chat";
import { resetCapabilitiesForTests, setCapabilitiesForTests } from "../lib/capabilities";

const api = vi.hoisted(() => ({
  fetchAgent: vi.fn(),
  fetchAgentSuggestions: vi.fn(),
  fetchAgentSessions: vi.fn(),
  fetchSimpleHistory: vi.fn(),
  fetchFullHistory: vi.fn(),
  getSessionKey: vi.fn(),
  startNewChat: vi.fn(),
  streamMessage: vi.fn(),
  subscribeToSession: vi.fn(),
  subscribeToRealtime: vi.fn(),
}));
vi.mock("../api", () => api);
vi.mock("../api/main-agent", () => ({
  fetchMainAgentPreference: vi.fn().mockResolvedValue({ mainAgentId: null, accessible: false, pickerDismissedAt: null }),
}));

const agentId = "pom@ams";
const freshKey = "fresh-key";
const mountedViews = new Set<() => void>();
let subscription: SubscriptionCallbacks;
let readRouteState: () => unknown;
let sessionKey: string;
let routeAtNewKey: { pathname: string; search: string };
const answer = vi.fn();
const settingsRequests: URL[] = [];

function mountChat() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const ChatRoute = () => {
    const location = useLocation();
    readRouteState = () => location.state;
    return <ToolbarOnlyShell><ChatView /></ToolbarOnlyShell>;
  };
  const stop = render(() => <Router><Route path="/chat/:agentId/:view?" component={ChatRoute} /></Router>, container);
  const dispose = () => {
    mountedViews.delete(dispose);
    stop();
    container.remove();
  };
  mountedViews.add(dispose);
  return { container, dispose };
}

const json = (body: unknown) => new Response(JSON.stringify(body), {
  status: 200,
  headers: { "content-type": "application/json" },
});

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  sessionKey = "main";
  settingsRequests.length = 0;
  subscription = {};
  delegateEvents(["click", "input", "keydown"]);
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  setCapabilitiesForTests({ multiUser: false });
  api.fetchAgent.mockResolvedValue({
    id: agentId, name: "Pom (remote)", gateway: "ams",
    model: { provider: "openai", model: "gpt-5" }, queueMode: "queue",
  });
  api.fetchAgentSuggestions.mockResolvedValue([]);
  api.fetchAgentSessions.mockResolvedValue({ items: [] });
  const history = { messages: [], sessionId: "history-ask", isStreaming: false, activeTurn: null };
  api.fetchSimpleHistory.mockResolvedValue(history);
  api.fetchFullHistory.mockResolvedValue(history);
  api.getSessionKey.mockImplementation(() => sessionKey);
  api.startNewChat.mockImplementation(() => {
    routeAtNewKey = { pathname: window.location.pathname, search: window.location.search };
    sessionKey = freshKey;
  });
  api.streamMessage.mockImplementation(() => () => {});
  answer.mockReturnValue(true);
  api.subscribeToSession.mockImplementation((_id, _key, callbacks) => {
    subscription = callbacks;
    return Object.assign(() => {}, { send: answer });
  });
  api.subscribeToRealtime.mockImplementation(() => () => {});
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), window.location.origin);
    if (url.pathname === "/api/relay/device-links") return json([{ name: "ams", connected: true }]);
    if (url.pathname === "/api/relay/agent-settings") return json({ fullBackground: false });
    if (url.pathname === "/api/relay/device-settings") {
      settingsRequests.push(url);
      const full = url.searchParams.get("chat") === "key:main";
      return json({ workspaceFolder: null, full, mode: full ? "full" : "ask" });
    }
    return json({});
  }));
});

afterEach(() => {
  mountedViews.forEach((dispose) => dispose());
  document.body.innerHTML = "";
  resetCapabilitiesForTests();
  vi.unstubAllGlobals();
});

describe("ChatView remote reset with the installed router", () => {
  it.each([
    { name: "only session", path: "/chat/pom%40ams", extra: "", hash: "" },
    { name: "only session before a hash", path: "/chat/pom%40ams", extra: "", hash: "#keep-hash" },
    { name: "a remaining query and full view", path: "/chat/pom%40ams/full", extra: "&keep=value", hash: "#keep-hash" },
  ])("keeps the chat and its approval after reset and remount with $name", async ({ path, extra, hash }) => {
    const state = { backTo: "/agents" };
    window.history.replaceState(state, "", `${path}?session=history-ask${extra}${hash}`);
    const historyLength = window.history.length;
    const first = mountChat();
    await waitFor(() => expect(queryByRole(first.container, "button", { name: "Access to this Mac" })).not.toBeNull());
    getByRole(first.container, "button", { name: "Access to this Mac" }).click();
    await waitFor(() => expect(getByRole(first.container, "radio", { name: "Ask every time", checked: true })).toBeTruthy());
    getByRole(first.container, "button", { name: "Close panel" }).click();
    expect(settingsRequests.some(url => url.searchParams.get("chat") === "session:history-ask")).toBe(true);
    let pathAtSend: string | undefined;
    let searchAtSend: string | undefined;
    api.streamMessage.mockImplementation(() => {
      pathAtSend = window.location.pathname;
      searchAtSend = window.location.search;
      return () => {};
    });
    const text = "/reset synthetic command";
    fireEvent.input(getByRole(first.container, "textbox"), { target: { value: text } });
    fireEvent.click(getByRole(first.container, "button", { name: "Send message" }));
    await waitFor(() => expect(api.streamMessage).toHaveBeenCalledOnce());
    const sent = api.streamMessage.mock.calls[0];
    expect(pathAtSend).toBe(path);
    expect(sent[0]).toBe(agentId);
    expect(sent[1]).toBe(text);
    expect(sent[2]).toBe(freshKey);
    expect(sent[7]?.sessionId).toBeUndefined();
    expect(searchAtSend).toBe(extra ? "?keep=value" : "");
    expect(routeAtNewKey).toEqual({ pathname: path, search: extra ? "?keep=value" : "" });
    expect(api.startNewChat).toHaveBeenCalledOnce();
    expect(api.startNewChat).toHaveBeenCalledWith(agentId);
    const assertRoute = () => {
      expect(window.location.pathname).toBe(path);
      expect(window.location.search).toBe(extra ? "?keep=value" : "");
      expect(window.location.hash).toBe(hash);
      expect(readRouteState()).toMatchObject(state);
      expect(window.history.length).toBe(historyLength);
    };
    assertRoute();
    const pending = {
      type: "device_approval_request" as const,
      approvalId: "reset-pending", gateway: "ams", agentId, chat: `key:${freshKey}`,
      toolCallId: "call-1", tool: "device_bash", cwd: "/Users/demo", arguments: { command: "ls -la" },
    };
    const messageAnswer = vi.fn().mockReturnValue(true);
    const callbacks = sent[6] as StreamCallbacks;
    callbacks.onSessionReset?.("remote-reset-session");
    assertRoute();
    callbacks.onDeviceApprovalRequest?.(pending, messageAnswer);
    await waitFor(() => expect(queryByRole(first.container, "button", { name: "Allow" })).not.toBeNull());
    expect(api.fetchAgent).toHaveBeenCalledOnce();
    first.dispose();

    const second = mountChat();
    await waitFor(() => expect(queryByRole(second.container, "button", { name: "Access to this Mac" })).not.toBeNull());
    getByRole(second.container, "button", { name: "Access to this Mac" }).click();
    await waitFor(() => expect(getByRole(second.container, "radio", { name: "Ask every time", checked: true })).toBeTruthy());
    assertRoute();
    expect(api.getSessionKey()).toBe(freshKey);
    expect(api.subscribeToSession.mock.calls.at(-1)?.slice(0, 2)).toEqual([agentId, freshKey]);
    expect(api.subscribeToSession.mock.calls.at(-1)?.[3]).toBeUndefined();
    expect(settingsRequests.at(-1)?.searchParams.get("agentId")).toBe(agentId);
    expect(settingsRequests.at(-1)?.searchParams.get("chat")).toBe(`key:${freshKey}`);
    subscription.onDeviceApprovalRequest?.(pending);
    await waitFor(() => expect(queryByRole(second.container, "button", { name: "Allow" })).not.toBeNull());
    expect(second.container.textContent).toContain("ls -la");
    fireEvent.click(getByRole(second.container, "button", { name: "Allow" }));
    expect(answer).toHaveBeenCalledWith({ type: "device_approval_answer", approvalId: "reset-pending", approve: true });
    expect(messageAnswer).not.toHaveBeenCalled();
    subscription.onDeviceApprovalResolved?.({
      type: "device_approval_resolved", approvalId: "reset-pending", agentId,
      chat: `key:${freshKey}`, outcome: "approved",
    });
    await waitFor(() => expect(queryByRole(second.container, "button", { name: "Allow" })).toBeNull());
    second.dispose();
  });
});

it("loads independent permissions when the router opens a different chat", async () => {
  window.history.replaceState({}, "", "/chat/pom%40ams");
  const { container } = mountChat();
  await waitFor(() => expect(getByRole(container, "button", { name: "Access to this Mac, Full access" })).toBeTruthy());
  getByRole(container, "button", { name: "Access to this Mac, Full access" }).click();
  expect(getByRole(container, "radio", { name: "Full access", checked: true })).toBeTruthy();

  window.history.pushState({}, "", "/chat/pom%40ams?session=history-ask");
  window.dispatchEvent(new PopStateEvent("popstate"));
  await waitFor(() => expect(getByRole(container, "button", { name: "Access to this Mac" })).toBeTruthy());
  if (!queryByRole(container, "radiogroup", { name: "Access to this Mac" })) {
    getByRole(container, "button", { name: "Access to this Mac" }).click();
  }
  await waitFor(() => expect(getByRole(container, "radio", { name: "Ask every time", checked: true })).toBeTruthy());
  expect(settingsRequests.at(-1)?.searchParams.get("chat")).toBe("session:history-ask");
});

it("opens an old Full link in the saved mode and reloads chat history when another tab changes it", async () => {
  const path = "/chat/pom%40ams/full?session=history-ask#keep-hash";
  window.history.replaceState({}, "", path);
  const historyLength = window.history.length;
  api.fetchFullHistory.mockResolvedValue({
    messages: [{ role: "assistant", timestamp: 1, content: [{ type: "text", text: "NO_REPLY" }] }],
    sessionId: "history-ask", isStreaming: false, activeTurn: null,
  });
  const { container } = mountChat();
  await waitFor(() => expect(api.fetchFullHistory).toHaveBeenCalled());
  await waitFor(() => expect(queryByRole(container, "button", { name: "Access to this Mac" })).toBeTruthy());
  expect(container.textContent).not.toContain("NO_REPLY");
  expect(queryByRole(container, "button", { name: /^(Simple|Full)$/ })).toBeNull();
  expect(localStorage.getItem("mage:detail-level")).toBeNull();
  expect(window.location.href.endsWith(path)).toBe(true);

  const historyRequests = api.fetchFullHistory.mock.calls.length;
  localStorage.setItem("mage:detail-level", "full");
  window.dispatchEvent(new StorageEvent("storage", { key: "mage:detail-level", newValue: "full" }));
  await waitFor(() => expect(container.textContent).toContain("NO_REPLY"));
  expect(api.fetchFullHistory.mock.calls.length).toBeGreaterThan(historyRequests);
  expect(window.location.href.endsWith(path)).toBe(true);
  expect(window.history.length).toBe(historyLength);
  localStorage.removeItem("mage:detail-level");
  window.dispatchEvent(new StorageEvent("storage", { key: null }));
});

it("guards router navigation until Settings edits are discarded or saved", async () => {
  const path = "/chat/pom%40ams";
  window.history.replaceState({}, "", path);
  const existingFetch = globalThis.fetch;
  let finishSave!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { finishSave = resolve; });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/agents/pom%40ams/settings")) {
      if (init?.method === "PATCH") return pending;
      return json({ name: "Fixture", canEditAgent: true, skills: { global: [], agent: [], user: [] } });
    }
    if (String(input).endsWith("/agent-management/models")) return json({ models: [] });
    return existingFetch(input, init);
  });
  const { container } = mountChat();
  await waitFor(() => getByRole(container, "button", { name: "Settings" })).then((button) => button.click());
  const panel = getByRole(container, "region", { name: "Settings" });
  const name = await waitFor(() => getByRole<HTMLInputElement>(panel, "textbox", { name: "Name" }));
  const back = getByRole(container, "link", { name: "Go back" });
  fireEvent.input(name, { target: { value: "Draft name" } });
  back.click();
  const confirm = () => getByRole(document.body, "alertdialog", { name: "Discard unsaved changes?" });
  getByRole(confirm(), "button", { name: "Keep editing" }).click();
  expect(window.location.pathname).toBe(path);
  expect(name.value).toBe("Draft name");

  getByRole(panel, "button", { name: "Save" }).click();
  const saving = getByRole<HTMLButtonElement>(panel, "button", { name: "Saving…" });
  expect(saving.disabled).toBe(true);
  back.click();
  expect(window.location.pathname).toBe(path);
  expect(queryByRole(document.body, "alertdialog")).toBeNull();
  expect(name.value).toBe("Draft name");
  finishSave(json({ ok: true }));
  await waitFor(() => expect(getByRole<HTMLButtonElement>(panel, "button", { name: "Save" }).disabled).toBe(true));

  fireEvent.input(name, { target: { value: "Discard this draft" } });
  back.click();
  getByRole(confirm(), "button", { name: "Discard" }).click();
  await waitFor(() => expect(window.location.pathname).toBe("/agents"));
  expect(queryByRole(container, "region", { name: "Settings" })).toBeNull();
});
