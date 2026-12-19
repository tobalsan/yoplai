// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, getByRole, getByText, queryAllByRole, queryAllByText, queryByRole, queryByText, queryByTitle, within } from "@testing-library/dom";
import { createSignal } from "solid-js";
import { delegateEvents, render } from "solid-js/web";
import { ChatView, ThinkingLine } from "./ChatView";
import { ToolbarOnlyShell } from "./ChatView.test-shell";
import { TurnNotifier } from "./TurnNotifier";
import { setImpersonationStatus } from "./ImpersonationBanner";
import type { SubscriptionCallbacks } from "../api/realtime";
import { streamMessage as streamOnSocket, type StreamCallbacks } from "../api/chat";
import { saveDurableMode } from "../api/durable-mode";
import { PageNavigationContext } from "../api/core";
import { setDetailLevel } from "../lib/detail-level";
import { startAgentActivity } from "../lib/agent-activity";
import type { FullHistoryMessage } from "../api/types";
import type { FeedDetail, FeedItem, FeedWindow, McpAppFile, WsFeedMessage } from "@mage/shared/types";
import type { WsDeviceApprovalRequest, WsSubagentChangedEvent } from "@mage/shared";
import { ToastHost } from "../lib/toast";
import { formatFeedDay } from "./chat/FeedTranscript";
import { defaultAvatarSources, defaultAvatarUrl } from "../lib/default-avatar.fixture";
import {
  resetCapabilitiesForTests,
  setCapabilitiesForTests,
} from "../lib/capabilities";

const { loadMcpAppViewMock, loadMcpAppDataMock, relayMcpAppRequestMock } = vi.hoisted(() => ({ loadMcpAppViewMock: vi.fn(), loadMcpAppDataMock: vi.fn(), relayMcpAppRequestMock: vi.fn() }));
function clickNewChat(container: HTMLElement) {
  getByRole(container, "button", { name: "More" }).click();
  getByRole(container, "menuitem", { name: "New chat" }).click();
}

vi.mock("../api/mcp-apps", () => ({
  loadMcpAppView: loadMcpAppViewMock,
  loadMcpAppData: loadMcpAppDataMock,
  relayMcpAppRequest: relayMcpAppRequestMock,
  logMcpAppEvent: vi.fn().mockResolvedValue(undefined),
  openMcpAppFile: vi.fn(),
}));
const navigateMock = vi.fn();
const setSearchParamsMock = vi.fn();
const [routeVersion, setRouteVersion] = createSignal(0);
const [routeAgentVersion, setRouteAgentVersion] = createSignal(0);
const { archiveAgentSessionMock } = vi.hoisted(() => ({ archiveAgentSessionMock: vi.fn() }));

const {
  fetchAgentMock,
  fetchAgentSuggestionsMock,
  fetchSimpleHistoryMock,
  fetchFullHistoryMock,
  fetchAgentStatusesMock,
  fetchCapabilitiesMock,
  fetchAgentSessionsMock,
  getSessionKeyMock,
  startNewChatMock,
  postAbortMock,
  postCompactMock,
  streamMessageMock,
  subscribeToSessionMock,
  subscribeToRealtimeMock,
  uploadFilesMock,
  fetchChatProjectMock,
  fetchMainAgentPreferenceMock,
  fetchMainAgentOptionsMock,
  routeState,
} = vi.hoisted(() => ({
  fetchMainAgentPreferenceMock: vi.fn(),
  fetchMainAgentOptionsMock: vi.fn(),
  fetchAgentMock: vi.fn(),
  fetchAgentSuggestionsMock: vi.fn(),
  fetchSimpleHistoryMock: vi.fn(),
  fetchFullHistoryMock: vi.fn(),
  fetchAgentStatusesMock: vi.fn(),
  fetchCapabilitiesMock: vi.fn(),
  fetchAgentSessionsMock: vi.fn(),
  getSessionKeyMock: vi.fn(),
  startNewChatMock: vi.fn(),
  postAbortMock: vi.fn(),
  postCompactMock: vi.fn(),
  streamMessageMock: vi.fn(),
  subscribeToSessionMock: vi.fn(),
  subscribeToRealtimeMock: vi.fn(),
  uploadFilesMock: vi.fn(),
  fetchChatProjectMock: vi.fn(),
  routeState: {
    agentId: "agent-1",
    state: null as unknown,
    view: undefined as string | undefined,
    session: undefined as string | undefined,
    thread: undefined as string | undefined,
    project: undefined as string | undefined,
    dashboard: undefined as string | undefined,
    new: undefined as string | undefined,
  },
}));

vi.mock("@solidjs/router", () => ({
  A: (props: Record<string, unknown>) => <a {...props} />,
  useNavigate: () => navigateMock,
  useBeforeLeave: () => undefined,
  useLocation: () => ({
    get state() { return routeState.state; },
    get pathname() { return `/chat/${encodeURIComponent(routeState.agentId)}${routeState.view ? `/${routeState.view}` : ""}`; },
    get search() {
      const query = new URLSearchParams();
      for (const key of ["session", "thread", "project", "dashboard", "new"] as const) {
        if (routeState[key]) query.set(key, routeState[key]);
      }
      return query.size ? `?${query}` : "";
    },
    get hash() { return window.location.hash; },
  }),
  useParams: () => ({ get agentId() { routeAgentVersion(); return routeState.agentId; }, get view() { routeVersion(); return routeState.view; } }),
  useSearchParams: () => [
    {
      get project() { return routeState.project; },
      get dashboard() { routeVersion(); return routeState.dashboard; },
      get new() { routeVersion(); return routeState.new; },
      get thread() { routeVersion(); return routeState.thread; },
      get run() { routeVersion(); return new URLSearchParams(window.location.search).get("run") ?? undefined; },
      get session() {
        routeVersion();
        return routeState.session;
      },
    },
    setSearchParamsMock,
  ],
}));

vi.mock("../api", async () => ({
  archiveAgentSession: archiveAgentSessionMock,
  fetchAgent: fetchAgentMock,
  fetchAgentSuggestions: fetchAgentSuggestionsMock,
  fetchSimpleHistory: fetchSimpleHistoryMock,
  fetchFullHistory: fetchFullHistoryMock,
  fetchAgentStatuses: fetchAgentStatusesMock,
  fetchCapabilities: fetchCapabilitiesMock,
  fetchAgentSessions: fetchAgentSessionsMock,
  getSessionKey: getSessionKeyMock,
  startNewChat: startNewChatMock,
  postAbort: postAbortMock,
  postDurableStop: (await vi.importActual<typeof import("../api/chat")>("../api/chat")).postDurableStop,
  postCompact: postCompactMock,
  streamMessage: streamMessageMock,
  subscribeToSession: subscribeToSessionMock,
  subscribeToRealtime: subscribeToRealtimeMock,
  uploadFiles: uploadFilesMock,
}));

vi.mock("../api/main-agent", () => ({
  fetchMainAgentPreference: fetchMainAgentPreferenceMock,
  fetchMainAgentOptions: fetchMainAgentOptionsMock,
  saveMainAgentPreference: vi.fn(),
}));


vi.mock("../api/chat-projects", () => ({
  fetchChatProject: fetchChatProjectMock,
}));

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

class NotificationSocket {
  static OPEN = 1;
  static instances: NotificationSocket[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor() { NotificationSocket.instances.push(this); }
  send() {}
  close() { this.readyState = 3; this.onclose?.(); }
  complete(id: string, endedAt: number, sessionId = "session-main") {
    this.onmessage?.({ data: JSON.stringify({
      type: "status", agentId: "agent-1", sessionId,
      status: "idle", sessionStatus: "idle", completion: { id, endedAt },
    }) });
  }
}

function mountNotifications() {
  NotificationSocket.instances = [];
  localStorage.setItem("mage:chat-read-init:local", "1");
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.stubGlobal("WebSocket", NotificationSocket);
  vi.stubGlobal("Audio", class { volume = 0; play() { return Promise.resolve(); } });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ items: [
    { agentId: "agent-1", agentName: "Agent", sessionId: "session-main", sessionKey: "main", lastActivity: 1 },
    { agentId: "agent-1", agentName: "Agent", sessionId: "session-other", sessionKey: "main", lastActivity: 1 },
  ] }), { status: 200, headers: { "content-type": "application/json" } })));
  const container = document.createElement("div");
  document.body.appendChild(container);
  const dispose = render(() => <TurnNotifier enabled={true} />, container);
  return () => { dispose(); visibility.mockRestore(); focus.mockRestore(); };
}
async function waitFor(assertion: () => void) {
  let lastError: unknown;
  for (let i = 0; i < 20; i += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await tick();
    }
  }
  throw lastError;
}

function createFileDragEvent(
  type: "dragenter" | "dragover" | "drop",
  files: File[]
) {
  const event = new Event(type, {
    bubbles: true,
    cancelable: true,
  }) as DragEvent;
  Object.defineProperty(event, "dataTransfer", {
    value: { files, types: ["Files"], dropEffect: "none" },
  });
  return event;
}

function installFeedSocket() {
  const sockets: FeedSocket[] = [];
  class FeedSocket {
    static OPEN = 1;
    readyState = 1;
    sent: unknown[] = [];
    onmessage?: (event: { data: string }) => void;
    onopen?: () => void;
    onclose?: () => void;
    constructor() {
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(raw: string) { this.sent.push(JSON.parse(raw)); }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
    frame(frame: WsFeedMessage | WsDeviceApprovalRequest | WsSubagentChangedEvent) {
      this.onmessage?.({ data: JSON.stringify(frame) });
    }
  }
  vi.stubGlobal("WebSocket", FeedSocket);
  return () => sockets.at(-1)!;
}

function observeFeedRows() {
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private readonly callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      queueMicrotask(() => this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
    }
    unobserve() {}
    disconnect() {}
  });
}

function feedMessage(number: number): FeedItem {
  return { id: `m_${number}`, role: "user", text: `Orchard request ${number}`, sender: "Avery", timestamp: number };
}

function feedWindow(items: FeedItem[], hasBefore = false, hasAfter = false): FeedWindow {
  return { items, hasBefore, hasAfter, live: null };
}

function moveToMessage(id: string) {
  history.replaceState({}, "", `#m=${id}`);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

const mountedViews = new Set<() => void>();

function renderView(navigating?: () => boolean) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const stop = render(() => <PageNavigationContext.Provider value={navigating}>
    <ToolbarOnlyShell><ChatView /></ToolbarOnlyShell>
  </PageNavigationContext.Provider>, container);
  const dispose = () => { mountedViews.delete(dispose); stop(); };
  mountedViews.add(dispose);
  return { container, dispose };
}

async function openAgentSettingsHref(container: HTMLElement): Promise<string | null | undefined> {
  await waitFor(() => expect(queryByRole(container, "button", { name: "More" })).not.toBeNull());
  queryByRole(container, "button", { name: "More" })!.click();
  await waitFor(() => expect(queryByRole(container, "menuitem", { name: "Edit agent" })).not.toBeNull());
  return queryByRole(container, "menuitem", { name: "Edit agent" })?.getAttribute("href");
}

describe("ChatView abort handling", () => {
  let seededDurableMode = false;
  async function seedDurableMode(enabled: boolean) {
    const previousFetch = fetch;
    vi.stubGlobal("fetch", async () => Response.json({ enabled }));
    try {
      await saveDurableMode(enabled);
      seededDurableMode = enabled;
    } finally {
      vi.stubGlobal("fetch", previousFetch);
    }
  }

  async function renderDurableView() {
    await seedDurableMode(true);
    const fetchFixture = fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/threads") ? Response.json([]) : fetchFixture(input, init),
    );
    return renderView();
  }

  beforeEach(() => {
    setDetailLevel("simple");
    localStorage.clear();
    sessionStorage.clear();
    delegateEvents(["click", "input", "keydown"]);
    Element.prototype.scrollIntoView = vi.fn();
      vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    URL.createObjectURL = vi.fn(() => "blob:preview");
    URL.revokeObjectURL = vi.fn();

    loadMcpAppViewMock.mockResolvedValue({
      available: true, sandboxUrl: "https://apps.test/sandbox", appsOrigin: "https://apps.test",
      server: "fixture", toolName: "draw", args: { title: "Sketch" },
      result: { content: [{ type: "text", text: "Drawn" }] }, csp: {}, prefersBorder: true,
    });
    fetchAgentMock.mockResolvedValue({
      id: "agent-1",
      name: "Agent",
      model: { provider: "openai", model: "gpt-5" },
      queueMode: "queue",
    });
    fetchAgentSuggestionsMock.mockResolvedValue([]);
    fetchSimpleHistoryMock.mockResolvedValue({
      messages: [],
      sessionId: "session-main",
      isStreaming: false,
      activeTurn: null,
    });
    fetchFullHistoryMock.mockResolvedValue({
      messages: [],
      sessionId: "session-main",
      isStreaming: false,
      activeTurn: null,
    });
    fetchAgentStatusesMock.mockResolvedValue({
      statuses: { "agent-1": "idle" },
    });
    fetchCapabilitiesMock.mockResolvedValue({
      version: 2,
      extensions: {},
      agents: ["agent-1"],
      multiUser: false,
    });
    setCapabilitiesForTests({ multiUser: false });
    getSessionKeyMock.mockReturnValue("main");
    startNewChatMock.mockImplementation(() => { getSessionKeyMock.mockReturnValue("fresh-key"); });
    postAbortMock.mockResolvedValue(undefined);
    postCompactMock.mockResolvedValue(undefined);
    streamMessageMock.mockImplementation(() => () => {});
    subscribeToSessionMock.mockImplementation(() => () => {});
    subscribeToRealtimeMock.mockImplementation(() => () => {});
    installFeedSocket();
    uploadFilesMock.mockResolvedValue([]);
    archiveAgentSessionMock.mockResolvedValue(undefined);
    routeState.view = undefined;
    routeState.state = null;
    routeState.agentId = "agent-1";
    routeState.session = undefined;
    routeState.thread = undefined;
    routeState.project = undefined;
    routeState.dashboard = undefined;
    routeState.new = undefined;
    setSearchParamsMock.mockImplementation((changes) => { Object.assign(routeState, changes); setRouteVersion((value) => value + 1); });
    navigateMock.mockImplementation((target: string, options?: { replace?: boolean }) => {
      if (!options?.replace) return;
      const url = new URL(target, "http://localhost");
      for (const key of ["session", "project", "dashboard", "new"] as const) {
        routeState[key] = url.searchParams.get(key) ?? undefined;
      }
      setRouteVersion((value) => value + 1);
    });
    fetchMainAgentPreferenceMock.mockResolvedValue({ mainAgentId: null, accessible: false, pickerDismissedAt: null });
    fetchMainAgentOptionsMock.mockResolvedValue({ preference: null, agents: [{ id: "agent-1", name: "Agent" }, { id: "agent-2", name: "Other" }] });
    setRouteVersion(0);
    setRouteAgentVersion(0);
  });

  afterEach(async () => {
    mountedViews.forEach((dispose) => dispose());
    setImpersonationStatus(null);
    document.body.innerHTML = "";
    history.replaceState({}, "", "/");
    resetCapabilitiesForTests();
    if (seededDurableMode) await seedDurableMode(false);
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("toggles Settings beside the conversation and keeps the composer usable", async () => {
    const { container } = renderView();
    const composer = getByRole(container, "textbox");
    const toggle = await within(container).findByRole("button", { name: "Settings" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    toggle.click();
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(getByRole(container, "region", { name: "Settings" })).toBeTruthy();
    composer.focus();
    expect(document.activeElement).toBe(composer);
    fireEvent.input(composer, { target: { value: "A draft message" } });
    toggle.click();
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(queryByRole(container, "region", { name: "Settings" })).toBeNull();
    expect((composer as HTMLTextAreaElement).value).toBe("A draft message");
  });

  it("offers personal skills in read-only settings and guards a new chat before creating it", async () => {
    vi.stubGlobal("fetch", vi.fn(async (path: string) => path.endsWith("/settings")
      ? Response.json({
          name: "Agent", description: "Keeps draft notes.", role: "Legacy Copy Editor",
          canEditAgent: false, hasCustomAvatar: false,
          skills: { global: [], agent: [], user: [{ id: "writing", name: "Writing preferences", description: "", enabled: false }] },
        })
      : Response.json({})));
    const { container } = renderView();
    (await within(container).findByRole("button", { name: "Settings" })).click();
    await waitFor(() => expect(queryByRole(container, "region", { name: "Settings" })).not.toBeNull());
    const settings = getByRole(container, "region", { name: "Settings" });
    await waitFor(() => expect(queryByRole(settings, "switch", { name: "Writing preferences" })).not.toBeNull());
    expect(queryByRole(settings, "heading", { name: "Agent" })).not.toBeNull();
    expect(queryByText(settings, "Keeps draft notes.")).not.toBeNull();
    expect(queryByText(settings, "Legacy Copy Editor")).not.toBeNull();
    expect(queryByRole(settings, "textbox", { name: "Instructions" })).toBeNull();
    expect(queryByRole(settings, "switch", { name: "Use a fallback model" })).toBeNull();
    expect(queryByRole(settings, "button", { name: /^Fallback model:/ })).toBeNull();
    expect((getByRole(settings, "button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    getByRole(settings, "switch", { name: "Writing preferences" }).click();
    getByRole(container, "button", { name: "More" }).click();
    getByRole(container, "menuitem", { name: "New chat" }).click();
    expect(startNewChatMock).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(getByRole(document.body, "button", { name: "Keep editing" })));
    getByRole(document.body, "button", { name: "Keep editing" }).click();
    expect(startNewChatMock).not.toHaveBeenCalled();
    expect(getByRole(settings, "switch", { name: "Writing preferences" }).getAttribute("aria-checked")).toBe("true");
    clickNewChat(container);
    getByRole(getByRole(document.body, "alertdialog", { name: "Discard unsaved changes?" }), "button", { name: "Discard" }).click();
    expect(startNewChatMock).toHaveBeenCalledOnce();
    expect(queryByRole(container, "region", { name: "Settings" })).toBeNull();
  });

  // ALG-776 Testing Decisions, approved in Thinh's Groom GO, cover this sidebar seam.
  it.each([undefined, true])("sends an avatar upload with gateway ribbon support %s", async (ribbonAvatars) => {
    routeState.agentId = "agent-1@east";
    fetchAgentMock.mockResolvedValue({ id: routeState.agentId, name: "Agent", gateway: "east" });
    const fetchSettings = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/relay/device-links") return Response.json([]);
      if (path.endsWith("/settings") && init?.method === "PATCH") return Response.json({ ok: true });
      if (path.endsWith("/settings")) return Response.json({
        name: "Agent", canEditAgent: true, ribbonAvatars, hasCustomAvatar: false,
        skills: { global: [], agent: [], user: [] },
      });
      return Response.json({ models: [] });
    });
    vi.stubGlobal("fetch", fetchSettings);
    const { container } = renderView();
    (await within(container).findByRole("button", { name: "Settings" })).click();
    const settings = await within(container).findByRole("region", { name: "Settings" });
    const picker = await within(settings).findByLabelText("Avatar image");
    const file = new File(["fixture"], "face.png", { type: "image/png" });
    if (ribbonAvatars) {
      const avatar = getByRole(settings, "button", { name: "Customize avatar" });
      avatar.dispatchEvent(createFileDragEvent("drop", [file]));
      expect(queryByRole(container, "button", { name: /Remove face.png/ })).toBeNull();
    } else {
      fireEvent.change(picker, { target: { files: [file] } });
    }
    getByRole(settings, "button", { name: "Save" }).click();
    const patch = () => fetchSettings.mock.calls.find(([path, init]) => path.endsWith("/settings") && init?.method === "PATCH");
    await waitFor(() => expect(patch()).toBeDefined());
    expect(patch()?.[0]).toBe("/api/relay/gateways/east/api/agents/agent-1%40east/settings");
    const body = patch()?.[1]?.body as FormData;
    expect(JSON.parse(String(body.get("fields")))).toEqual({ avatar: ribbonAvatars ? null : 1 });
    expect(body.get("image")).toBe(file);
  });

  it("guards a checked fallback without a model as an unsaved edit", async () => {
    const fetchSettings = vi.fn(async (path: string, _init?: RequestInit) => {
      if (path.endsWith("/settings")) return Response.json({
        name: "Agent", canEditAgent: true, hasCustomAvatar: false, fallbackModel: null,
        skills: { global: [], agent: [], user: [] },
      });
      return Response.json({ models: [] });
    });
    vi.stubGlobal("fetch", fetchSettings);
    const { container } = renderView();
    (await within(container).findByRole("button", { name: "Settings" })).click();
    await waitFor(() => expect(queryByRole(container, "region", { name: "Settings" })).not.toBeNull());
    const settings = getByRole(container, "region", { name: "Settings" });
    const fallbackSwitch = () => getByRole(settings, "switch", { name: "Use a fallback model" }) as HTMLInputElement;
    const save = () => getByRole(settings, "button", { name: "Save" }) as HTMLButtonElement;
    const discard = () => getByRole(settings, "button", { name: "Discard" }) as HTMLButtonElement;
    await waitFor(() => expect(fallbackSwitch().getAttribute("aria-checked")).toBe("false"));
    expect(queryByRole(settings, "button", { name: /^Fallback model:/ })).toBeNull();
    fallbackSwitch().click();
    const picker = getByRole(settings, "button", { name: "Fallback model: Select a model" });
    expect(picker.textContent?.trim()).toBe("Select a model");
    expect(save().disabled).toBe(true);
    expect(discard().disabled).toBe(false);
    discard().click();
    const prompt = getByRole(document.body, "alertdialog", { name: "Discard unsaved changes?" });
    const keep = getByRole(prompt, "button", { name: "Keep editing" });
    fireEvent.keyDown(keep, { key: ".", ctrlKey: true });
    expect(queryAllByRole(document.body, "alertdialog", { name: "Discard unsaved changes?" })).toEqual([prompt]);
    keep.click();
    fallbackSwitch().click();
    expect(queryByRole(settings, "button", { name: /^Fallback model:/ })).toBeNull();
    expect(discard().disabled).toBe(true);
    expect(fetchSettings.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
  });

  it("saves a selected fallback and clears it when unchecked", async () => {
    let fallbackModel: { provider: string; model: string } | null = null;
    const fetchSettings = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/settings") && init?.method === "PATCH") {
        const patch = JSON.parse(String(init.body));
        if ("fallbackModel" in patch) fallbackModel = patch.fallbackModel;
        return Response.json({ ok: true });
      }
      if (path.endsWith("/settings")) return Response.json({
        name: "Agent", canEditAgent: true, hasCustomAvatar: false, fallbackModel,
        model: { provider: "fictional-provider", model: "fictional-model" },
        skills: { global: [], agent: [], user: [] },
      });
      if (path.endsWith("/models")) return Response.json({ models: [
        { provider: "fictional-provider", model: "fictional-model", name: "Example Model", source: "owned", credentialType: "api_key", ready: true },
        { provider: "fictional-provider", model: "fictional-backup", name: "Backup Model", source: "owned", credentialType: "api_key", ready: true },
      ] });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchSettings);
    const { container } = renderView();
    const panel = () => getByRole(container, "region", { name: "Settings" });
    const fallbackSwitch = () => getByRole(panel(), "switch", { name: "Use a fallback model" }) as HTMLInputElement;
    const open = async () => (await within(container).findByRole("button", { name: "Settings" })).click();
    const save = () => getByRole(panel(), "button", { name: "Save" }).click();
    const patches = () => fetchSettings.mock.calls
      .filter(([url, init]) => url.endsWith("/settings") && init?.method === "PATCH")
      .map(([, init]) => JSON.parse(String(init?.body)));
    await open();
    await waitFor(() => expect(fallbackSwitch().getAttribute("aria-checked")).toBe("false"));
    fallbackSwitch().click();
    const picker = getByRole(panel(), "button", { name: /^Fallback model:/ }) as HTMLButtonElement;
    await waitFor(() => expect(picker.disabled).toBe(false));
    picker.click();
    fireEvent.input(getByRole(panel(), "combobox", { name: "Search models" }), { target: { value: "backup" } });
    getByRole(panel(), "option", { name: /Backup Model/ }).click();
    save();
    await waitFor(() => expect(patches()).toEqual([{ fallbackModel: { provider: "fictional-provider", model: "fictional-backup" } }]));
    await within(panel()).findByRole("button", { name: "Save" });
    await waitFor(() => expect(fallbackSwitch().getAttribute("aria-checked")).toBe("true"));
    await waitFor(() => expect(getByRole(panel(), "button", { name: /^Fallback model: Backup Model/ })).toBeTruthy());
    fallbackSwitch().click();
    save();
    await waitFor(() => expect(patches()).toEqual([
      { fallbackModel: { provider: "fictional-provider", model: "fictional-backup" } },
      { fallbackModel: null },
    ]));
  });

  it("shows no status mark beside an idle agent", async () => {
    const { container } = renderView();
    await waitFor(() => expect(container.querySelector(".agent-name")?.textContent).toBe("Agent"));
    expect(container.querySelector(".status-dot, .agent-energy")).toBeNull();
    expect(queryByRole(container, "img", { name: "Online" })).toBeNull();
    expect(container.querySelector(".agent-avatar-wrap")?.textContent).not.toContain("is working");
  });

  it("shows the linked gateway beside the name and keeps the role in the name tooltip", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Agent", gateway: "Mac-Studio", role: "Release engineer" });
    const { container } = renderView();
    const identity = await within(container).findByRole("group", { name: "Agent @Mac-Studio" });
    expect(within(identity).getByText("Agent").title).toBe("Release engineer");
    expect(within(identity).getByText("@Mac-Studio").title).toBe("Runs on Mac-Studio (linked gateway)");
    expect(queryByText(container, "Release engineer")).toBeNull();
  });

  it("includes the full gateway in the linked identity's accessible name", async () => {
    const name = "Alexandria Montgomery, Release Engineering";
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name, gateway: "Mac-Studio" });
    const { container } = renderView();
    await waitFor(() => expect(getByRole(container, "group", { name: name + " @Mac-Studio" })).toBeTruthy());
  });

  it("shows the role in the chat header when the agent also has a description", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Agent", role: "Graphics designer", description: "Creates accessible product graphics." });
    const { container } = renderView();
    await waitFor(() => expect(queryByText(container, "Graphics designer")).not.toBeNull());
    expect(queryByText(container, "Creates accessible product graphics.")).toBeNull();
  });

  it("finishes saving personal skills before refreshing the changed agent", async () => {
    let reply!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { reply = resolve; });
    const fetchSettings = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/user-skills")) return pending;
      if (path.endsWith("/settings") && init?.method === "PATCH") return Response.json({ ok: true });
      if (path.endsWith("/settings")) return Response.json({
        name: "Agent", role: "Copy editor", description: "Keeps draft notes.", instructions: "Keep drafts short.",
        canEditAgent: true, hasCustomAvatar: false,
        model: { provider: "openai", model: "gpt-5" },
        skills: { global: [], agent: [], user: [{ id: "writing", name: "Writing preferences", description: "", enabled: false }] },
      });
      if (path.endsWith("/models")) return Response.json({ models: [] });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchSettings);
    const { container } = renderView();
    (await within(container).findByRole("button", { name: "Settings" })).click();
    await waitFor(() => expect(queryByRole(container, "region", { name: "Settings" })).not.toBeNull());
    const settings = getByRole(container, "region", { name: "Settings" });
    await waitFor(() => expect(queryByRole(settings, "switch", { name: "Writing preferences" })).not.toBeNull());
    const role = getByRole<HTMLInputElement>(settings, "textbox", { name: "Role" });
    expect(role.value).toBe("Copy editor");
    expect(queryByRole(settings, "textbox", { name: "Description" })).not.toBeNull();
    expect(queryByRole(settings, "textbox", { name: "Instructions" })).not.toBeNull();
    fireEvent.input(role, { target: { value: "  Draft Companion  " } });
    const detailReads = fetchAgentMock.mock.calls.length;
    fetchAgentMock.mockRejectedValueOnce(new Error("Detail temporarily offline"));
    getByRole(settings, "switch", { name: "Writing preferences" }).click();
    getByRole(settings, "button", { name: "Save" }).click();
    await waitFor(() => expect(fetchSettings.mock.calls.some(([path]) => path.endsWith("/user-skills"))).toBe(true));
    const [, patch] = fetchSettings.mock.calls.find(([path, init]) => path.endsWith("/settings") && init?.method === "PATCH") ?? [];
    expect(patch?.body).toBe('{"role":"  Draft Companion  "}');
    expect(fetchAgentMock).toHaveBeenCalledTimes(detailReads);
    getByRole(settings, "button", { name: "Close panel" }).click();
    clickNewChat(container);
    expect(queryByRole(document.body, "alertdialog")).toBeNull();
    expect(startNewChatMock).not.toHaveBeenCalled();
    reply(Response.json({ ok: true }));
    await waitFor(() => expect(fetchAgentMock).toHaveBeenCalledTimes(detailReads + 1));
    expect(getByRole(container, "region", { name: "Settings" })).toBe(settings);
    expect(role.value).toBe("Draft Companion");
    expect(getByRole<HTMLButtonElement>(settings, "button", { name: "Save" }).disabled).toBe(true);
    expect(getByRole(container, "button", { name: "Settings" })).toBeTruthy();
  });

  it("starts fresh before opening a dashboard and keeps it through the first message and session resolution", async () => {
    routeState.dashboard = "garden";
    routeState.new = "1";
    fetchSimpleHistoryMock.mockResolvedValue({ messages: [], isStreaming: false, activeTurn: null });
    fetchFullHistoryMock.mockResolvedValue({ messages: [], isStreaming: false, activeTurn: null });
    const view = await startFullStream();
    try {
      expect(startNewChatMock).toHaveBeenCalledOnce();
      expect(queryByTitle(view.container, "Dashboard dashboard")).not.toBeNull();
      expect(streamMessageMock.mock.calls.at(-1)?.[2]).toBe("fresh-key");
      fetchFullHistoryMock.mockResolvedValue({ sessionId: "first-session", messages: [], isStreaming: false, activeTurn: null });
      const marker = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard" };
      loadMcpAppDataMock.mockResolvedValue({ args: {}, result: { content: [], structuredContent: { id: "garden", title: "Garden overview" } } });
      view.callbacks()?.onToolCall?.("first-dashboard", "dashboard_update", {}, undefined, marker);
      view.callbacks()?.onToolResult?.("first-dashboard", "dashboard_update", "Updated", false, undefined, undefined, { ...marker, recordId: "record-1", key: "garden" });
      view.onText("Garden is ready.");
      await waitFor(() => expect(queryByTitle(view.container, "Garden overview dashboard")).not.toBeNull());
      const panel = queryByRole(view.container, "complementary")!;
      expect(queryByTitle(panel, "Garden overview dashboard")?.getAttribute("src")).toBe("/d/garden");
      expect(loadMcpAppDataMock).toHaveBeenCalledWith("agent-1", "first-session", "first-dashboard", expect.any(AbortSignal));
      expect(view.container.textContent).toContain("Garden is ready.");
    } finally { view.dispose(); }
  });

  it("draws an upward arrow on the Send message button", () => {
    const view = renderView();
    try {
      const send = getByRole(view.container, "button", { name: "Send message" });
      const paths = Array.from(send.querySelectorAll("svg path"), (path) => path.getAttribute("d"));
      expect(paths).toEqual(expect.arrayContaining(["m5 12 7-7 7 7", "M12 19V5"]));
    } finally { view.dispose(); }
  });

  async function annotateLinkedDashboard() {
    routeState.session = "origin-session";
    routeState.dashboard = "garden";
    const view = renderView();
    await waitFor(() => expect(queryByTitle(view.container, "Dashboard dashboard")).not.toBeNull());
    const frame = queryByTitle(view.container, "Dashboard dashboard") as HTMLIFrameElement;
    const toFrame: unknown[] = [];
    vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation((message: unknown) => { toFrame.push(message); });
    const fromFrame = (data: Record<string, unknown>) =>
      window.dispatchEvent(new MessageEvent("message", { data: { channel: "yoplai-annotate", ...data }, source: frame.contentWindow }));
    const announce = (page: Record<string, unknown> = {}) =>
      fromFrame({ type: "ready", id: "garden", slug: "garden.html", agentId: "agent-1", title: "Garden overview", params: { bed: "north" }, ...page });
    announce();
    queryByRole(view.container, "button", { name: "Annotate" })!.click();
    const note = (id: string, hint: Record<string, string>, note: string) =>
      fromFrame({ type: "note", id, selector: "", tag: "", text: "", heading: "", ancestor: "", ...hint, note });
    const chips = () => queryAllByRole(view.container, "listitem").filter((item) => item.closest('[aria-label="Dashboard notes"]')).map((item) => item.textContent);
    const send = () => queryByRole(view.container, "button", { name: "Send message" }) as HTMLButtonElement;
    return { ...view, toFrame, announce, note, chips, send };
  }

  it("sends staged dashboard notes as one chat message carrying the page and element context, then clears them", async () => {
    const view = await annotateLinkedDashboard();
    try {
      await waitFor(() => expect(view.send().disabled).toBe(true));
      view.note("n1", { selector: "section#beds > p.bed", tag: "p", text: "Tomatoes 12", heading: "Beds", ancestor: "section#beds" }, "Show kilos");
      view.note("n2", { selector: "a#go", tag: "a", text: "Seed catalog", heading: "Beds", ancestor: "section#beds" }, "Link to the spring catalog");
      view.note("n3", { selector: "h2", tag: "h2", text: "Beds" }, "Rename to Plots");
      await waitFor(() => expect(view.chips()).toHaveLength(3));
      expect(view.chips()[0]).toContain("Tomatoes 12");
      expect(view.chips()[0]).toContain("Show kilos");
      expect(view.send().disabled).toBe(false);
      queryByRole(view.container, "button", { name: "Remove note 3" })!.click();
      expect(view.chips()).toHaveLength(2);
      expect(view.toFrame).toContainEqual({ channel: "yoplai-annotate", type: "remove", id: "n3" });
      const input = queryByRole(view.container, "textbox") as HTMLTextAreaElement;
      input.value = "Keep the colors.";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      view.send().click();
      await waitFor(() => expect(streamMessageMock).toHaveBeenCalledOnce());
      expect(streamMessageMock.mock.calls[0][1]).toBe([
        'Dashboard annotations for "Garden overview" (page: garden.html, id: garden, params: {"bed":"north"}).',
        "Edit this dashboard as the notes below ask, then publish with dashboard_update.",
        "",
        '1. <section#beds > p.bed> "Tomatoes 12" (under "Beds") - Show kilos',
        '2. <a#go> "Seed catalog" (under "Beds"; in <section#beds>) - Link to the spring catalog',
        "",
        "Keep the colors.",
      ].join("\n"));
      await waitFor(() => expect(view.chips()).toEqual([]));
      expect(view.toFrame.slice(-2)).toEqual([
        { channel: "yoplai-annotate", type: "remove", id: "n1" },
        { channel: "yoplai-annotate", type: "remove", id: "n2" },
      ]);
    } finally { view.dispose(); }
  });

  it("keeps notes attributed to the page and parameters shown when they were made, grouped per page at send", async () => {
    const view = await annotateLinkedDashboard();
    try {
      view.note("n1", { selector: "p", tag: "p", text: "North bed" }, "Add watering days");
      view.announce({ id: "orchard", slug: "orchard.html", title: "Orchard", params: {} });
      view.note("n2", { selector: "td:nth-of-type(2)", tag: "td", text: "Apples" }, "Sort by harvest");
      view.announce({ params: { bed: "south" } });
      view.note("n3", { selector: "p", tag: "p", text: "South bed" }, "Hide when empty");
      view.announce();
      view.note("n4", { selector: "h1", tag: "h1", text: "Garden" }, "Shorter title");
      await waitFor(() => expect(view.chips()).toHaveLength(4));
      view.send().click();
      await waitFor(() => expect(streamMessageMock).toHaveBeenCalledOnce());
      expect(streamMessageMock.mock.calls[0][1]).toBe([
        'Dashboard annotations for "Garden overview" (page: garden.html, id: garden, params: {"bed":"north"}).',
        "Edit this dashboard as the notes below ask, then publish with dashboard_update.",
        "",
        '1. <p> "North bed" - Add watering days',
        '2. <h1> "Garden" - Shorter title',
        "",
        'Dashboard annotations for "Orchard" (page: orchard.html, id: orchard).',
        "Edit this dashboard as the notes below ask, then publish with dashboard_update.",
        "",
        '3. <td:nth-of-type(2)> "Apples" - Sort by harvest',
        "",
        'Dashboard annotations for "Garden overview" (page: garden.html, id: garden, params: {"bed":"south"}).',
        "Edit this dashboard as the notes below ask, then publish with dashboard_update.",
        "",
        '4. <p> "South bed" - Hide when empty',
      ].join("\n"));
    } finally { view.dispose(); }
  });

  it("keeps notes added while an earlier send is still uploading, for the next message", async () => {
    const view = await annotateLinkedDashboard();
    try {
      let finishUpload!: (files: unknown[]) => void;
      uploadFilesMock.mockImplementationOnce(() => new Promise((resolve) => { finishUpload = resolve; }));
      view.note("n1", { selector: "p", tag: "p", text: "North bed" }, "Add watering days");
      await waitFor(() => expect(view.chips()).toHaveLength(1));
      view.container.querySelector("textarea")!.dispatchEvent(createFileDragEvent("drop", [new File(["plan"], "plan.txt", { type: "text/plain" })]));
      view.send().click();
      await waitFor(() => expect(uploadFilesMock).toHaveBeenCalledTimes(1));
      view.note("n2", { selector: "h1", tag: "h1", text: "Garden" }, "Shorter title");
      await waitFor(() => expect(view.chips()).toHaveLength(2));
      finishUpload([]);
      await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(1));
      expect(streamMessageMock.mock.calls[0][1]).toContain("Add watering days");
      expect(streamMessageMock.mock.calls[0][1]).not.toContain("Shorter title");
      await waitFor(() => expect(view.chips()).toHaveLength(1));
      expect(view.chips()[0]).toContain("Shorter title");
      expect(view.toFrame).toContainEqual({ channel: "yoplai-annotate", type: "remove", id: "n1" });
      expect(view.toFrame).not.toContainEqual({ channel: "yoplai-annotate", type: "remove", id: "n2" });
    } finally { view.dispose(); }
  });

  it("drops staged dashboard notes when the user switches to another chat", async () => {
    const view = await annotateLinkedDashboard();
    try {
      view.note("n1", { selector: "p", tag: "p", text: "North bed" }, "Add watering days");
      await waitFor(() => expect(view.chips()).toHaveLength(1));
      routeState.session = "other-session";
      setRouteVersion((value) => value + 1);
      await waitFor(() => expect(view.chips()).toEqual([]));
    } finally { view.dispose(); }
  });

  it("opens a linked dashboard once, preserving the requested session", async () => {
    routeState.session = "origin-session";
    routeState.dashboard = "garden";
    routeState.new = "1";
    const { container, dispose } = renderView();
    try {
      await waitFor(() => expect(setSearchParamsMock).toHaveBeenCalledOnce());
      await waitFor(() => expect(queryByTitle(container, "Dashboard dashboard")).not.toBeNull());
      const panel = queryByRole(container, "complementary")!;
      expect(queryByTitle(panel, "Dashboard dashboard")?.getAttribute("src")).toBe("/d/garden");
      expect(startNewChatMock).not.toHaveBeenCalled();
      expect(setSearchParamsMock).toHaveBeenCalledOnce();
      expect(setSearchParamsMock).toHaveBeenCalledWith({ dashboard: undefined, new: undefined }, { replace: true });
      expect(routeState.session).toBe("origin-session");
      queryByRole(panel, "button", { name: "Collapse" })!.click();
      setRouteVersion((value) => value + 1);
      expect(queryByRole(container, "complementary")).toBeNull();
    } finally { dispose(); }
  });

  it("toggles Reply sound from More and follows other tabs", async () => {
    const view = renderView();
    await waitFor(() => expect(queryByRole(view.container, "button", { name: "More" })).not.toBeNull());
    expect(view.container.querySelector(".notification-sound-btn, .status-dot")).toBeNull();
    queryByRole(view.container, "button", { name: "More" })!.click();
    const item = () => queryByRole(view.container, "menuitemcheckbox", { name: "Reply sound" });
    await waitFor(() => expect(item()?.getAttribute("aria-checked")).toBe("true"));
    fireEvent.pointerOver(getByRole(view.container, "menuitemcheckbox", { name: "Reply sound" }), { pointerType: "mouse" });
    expect(getByRole(document.body, "tooltip").textContent).toContain("A sound plays when an agent finishes a reply.");

    item()!.click();
    expect(localStorage.getItem("mage:notify-sound")).toBe("off");
    expect(item()?.getAttribute("aria-checked")).toBe("false");

    localStorage.setItem("mage:notify-sound", "on");
    window.dispatchEvent(new StorageEvent("storage", { key: "mage:notify-sound", newValue: "on" }));
    expect(item()?.getAttribute("aria-checked")).toBe("true");
    view.dispose();
  });

  it("shows the sidebar's Nova on the toolbar avatar while the agent works", async () => {
    let agents: Record<string, unknown> = { "agent-1": { running: true, lastResponseAt: 1, excerpt: "", unread: false } };
    await seedDurableMode(true);
    const fetchFixture = fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/me/agent-activity")) return Response.json({ agents });
      if (url.endsWith("/threads")) return Response.json([]);
      return fetchFixture(input, init);
    });
    const activity = startAgentActivity(() => {});
    try {
      await activity.refresh();
      const { container } = renderView();
      const avatar = () => container.querySelector(".agent-avatar-wrap");
      await waitFor(() => expect(avatar()?.querySelector(".agent-energy canvas")).not.toBeNull());
      expect(avatar()?.querySelector(".agent-energy")?.getAttribute("aria-hidden")).toBe("true");
      expect(avatar()?.textContent).toContain("Agent is working");

      agents = { "agent-1": { running: false, lastResponseAt: 2, excerpt: "", unread: false } };
      await activity.refresh();
      expect(avatar()?.textContent).not.toContain("is working");
      expect(avatar()?.querySelector(".agent-energy")).not.toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 260));
      expect(avatar()?.querySelector(".agent-energy")).toBeNull();
    } finally {
      agents = {};
      await activity.refresh();
      activity.stop();
    }
  });

  it.each([false, true])("uses chat streaming for the Nova only outside Durable mode (Durable: %s)", async (durable) => {
    await seedDurableMode(durable);
    fetchSimpleHistoryMock.mockResolvedValue({ messages: [], sessionId: "session-main", isStreaming: true,
      activeTurn: { userText: "Question", userTimestamp: 1, startedAt: 2, text: "", thinking: "", toolCalls: [] } });
    fetchFullHistoryMock.mockResolvedValue({ messages: [], sessionId: "session-main", isStreaming: true,
      activeTurn: { userText: "Question", userTimestamp: 1, startedAt: 2, text: "", thinking: "", toolCalls: [] } });
    const { container } = renderView();
    await waitFor(() => expect(getByRole(container, "button", { name: "Stop agent" })).toBeTruthy());
    expect(queryByText(container, "Agent is working") !== null).toBe(!durable);
  });

  it("reads its resolved chat without a session URL and stops reading on navigation", async () => {
    const disposeNotifier = mountNotifications();
    const view = renderView();
    await tick();
    const socket = NotificationSocket.instances[0];
    socket.complete("viewed-answer-1", 101);
    expect(localStorage.getItem("mage:chat-read:local:agent-1:session-main")).toBe("viewed-answer-1");

    fetchFullHistoryMock.mockImplementationOnce(() => new Promise(() => {}));
    routeState.session = "session-other";
    setRouteVersion((value) => value + 1);
    socket.complete("viewed-answer-2", 102);
    expect(localStorage.getItem("mage:chat-read:local:agent-1:session-main")).toBe("viewed-answer-1");
    view.dispose();
    disposeNotifier();
  });

  it("reads the first answer after sending from a blank chat without a persisted session", async () => {
    fetchFullHistoryMock.mockResolvedValueOnce({ messages: [] });
    let finish: (() => void) | undefined;
    streamMessageMock.mockImplementation((_agent, _message, _key, onText, onDone) => {
      finish = () => { onText("First answer"); onDone(); };
      return () => {};
    });
    const disposeNotifier = mountNotifications();
    const view = renderView();
    await tick();
    const input = view.container.querySelector("textarea")!;
    input.value = "First question";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    view.container.querySelector<HTMLButtonElement>(".send-btn")!.click();
    finish!();
    await tick();
    NotificationSocket.instances[0].complete("first-answer", 2001);
    expect(localStorage.getItem("mage:chat-read:local:agent-1:session-main")).toBe("first-answer");
    view.dispose();
    disposeNotifier();
  });

  it("keeps a reset session viewed while its history is loading", async () => {
    let reset: ((sessionId: string) => void) | undefined;
    streamMessageMock.mockImplementation((_agent, _message, _key, _onText, _onDone, _onError, callbacks) => {
      reset = callbacks.onSessionReset;
      return () => {};
    });
    const disposeNotifier = mountNotifications();
    const view = renderView();
    await tick();
    fetchFullHistoryMock.mockImplementationOnce(() => new Promise(() => {}));
    const input = view.container.querySelector("textarea")!;
    input.value = "/new";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    view.container.querySelector<HTMLButtonElement>(".send-btn")!.click();
    reset!("session-other");
    routeState.session = "session-other";
    setRouteVersion((value) => value + 1);
    NotificationSocket.instances[0].complete("reset-answer", 3001, "session-other");
    expect(localStorage.getItem("mage:chat-read:local:agent-1:session-other")).toBe("reset-answer");
    view.dispose();
    disposeNotifier();
  });

  it.each(["simple", "full"])("copies all eligible turn text in %s view with rich feedback", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    const write = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    class Item {
      constructor(public data: Record<string, Blob>) {}
    }
    vi.stubGlobal("ClipboardItem", Item);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { write, writeText } });
    fetchFullHistoryMock.mockResolvedValue({ messages: [
      { role: "user", timestamp: 1, content: [{ type: "text", text: "Question" }] },
      { role: "assistant", timestamp: 2, content: [
        { type: "text", text: "## Before" },
        { type: "thinking", thinking: "private thinking" },
        { type: "toolCall", id: "tool-1", name: "tool-secret", arguments: {} },
      ] },
      { role: "toolResult", timestamp: 3, toolCallId: "tool-1", toolName: "tool-secret", content: [{ type: "text", text: "private result" }] },
      { role: "assistant", timestamp: 4, content: [{ type: "text", text: "**After**" }] },
    ] });
    const { container, dispose } = renderView();
    const buttons = () => queryAllByRole(container, "button", { name: "Copy reply" });
    await waitFor(() => expect(buttons()).toHaveLength(1));
    buttons()[0].click();
    await waitFor(() => expect(container.textContent).toContain("Copied"));
    const item = write.mock.calls[0][0][0] as Item;
    const read = (blob: Blob) => new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(blob);
    });
    expect(await read(item.data["text/plain"])).toBe("Before\n\nAfter");
    const html = await read(item.data["text/html"]);
    expect(html).toContain("<h2>Before</h2>");
    expect(html).toContain("<strong>After</strong>");
    expect(html).not.toContain("private");
    expect(html).not.toContain("tool-secret");
    expect(writeText).not.toHaveBeenCalled();
    dispose();
    vi.unstubAllGlobals();
  });

  it("falls back to clean text when rich clipboard APIs are absent", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("ClipboardItem", undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    fetchFullHistoryMock.mockResolvedValue({ messages: [
      { role: "user", timestamp: 1, content: [{ type: "text", text: "Question" }] },
      { role: "assistant", timestamp: 2, content: [{ type: "text", text: "**Answer**" }] },
    ] });
    const { container, dispose } = renderView();
    const button = () => queryByRole(container, "button", { name: "Copy reply" });
    await waitFor(() => expect(button()).not.toBeNull());
    button()!.click();
    await waitFor(() => expect(container.textContent).toContain("Copied"));
    expect(writeText).toHaveBeenCalledWith("Answer");
    dispose();
  });

  it.each(["rich rejects", "both reject"])("reports clipboard outcome when %s", async (outcome) => {
    const write = vi.fn().mockRejectedValue(new Error("blocked"));
    const writeText = outcome === "both reject" ? vi.fn().mockRejectedValue(new Error("blocked")) : vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("ClipboardItem", class { constructor(public data: Record<string, Blob>) {} });
    vi.stubGlobal("navigator", { ...navigator, clipboard: { write, writeText } });
    fetchFullHistoryMock.mockResolvedValue({ messages: [
      { role: "user", timestamp: 1, content: [{ type: "text", text: "Question" }] },
      { role: "assistant", timestamp: 2, content: [{ type: "text", text: "**Answer**" }] },
    ] });
    const { container, dispose } = renderView();
    const button = () => queryByRole(container, "button", { name: "Copy reply" });
    await waitFor(() => expect(button()).not.toBeNull());
    button()!.click();
    await waitFor(() => expect(button()!.textContent).toContain(outcome === "both reject" ? "Copy failed" : "Copied"));
    expect(write).toHaveBeenCalledOnce();
    expect(writeText).toHaveBeenCalledWith("Answer");
    dispose();
  });

  it.each(["simple", "full"])("hides copying of the active %s turn even with a pending user", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    fetchFullHistoryMock.mockResolvedValue({ messages: [
      { role: "user", timestamp: 1, content: [{ type: "text", text: "Question" }] },
      { role: "assistant", timestamp: 2, content: [{ type: "text", text: "Partial reply" }] },
      { role: "user", timestamp: 5, content: [{ type: "text", text: "Pending question" }] },
    ], isStreaming: true, activeTurn: { userText: "Question", userTimestamp: 1, startedAt: 2, text: "more", thinking: "", toolCalls: [] } });
    const { container, dispose } = renderView();
    await waitFor(() => expect(container.textContent).toContain("Partial reply"));
    expect(queryAllByRole(container, "button", { name: "Copy reply" })).toHaveLength(0);
    dispose();
  });

  it.each(["simple", "full"])("does not copy an incomplete first history turn in %s view", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    fetchFullHistoryMock.mockResolvedValue({ messages: [
      { role: "assistant", timestamp: 2, content: [{ type: "text", text: "Incomplete earlier turn" }] },
      { role: "user", timestamp: 3, content: [{ type: "text", text: "New question" }] },
      { role: "assistant", timestamp: 4, content: [{ type: "text", text: "Complete answer" }] },
    ], nextCursor: "earlier", historyOffset: 100 });
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("ClipboardItem", undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const { container, dispose } = renderView();
    const buttons = () => queryAllByRole(container, "button", { name: "Copy reply" });
    await waitFor(() => expect(buttons()).toHaveLength(1));
    buttons()[0].click();
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Complete answer"));
    dispose();
  });

  it.each(["simple", "full"])("copies exact code in %s view after streamed HTML is replaced", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    let callbacks: SubscriptionCallbacks = {};
    subscribeToSessionMock.mockImplementation((_id, _key, next) => { callbacks = next; return () => {}; });
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const { container, dispose } = renderView();
    await tick(); await tick();
    callbacks.onText?.("```sh\n  echo '**raw**'\n\t\n");
    await tick();
    callbacks.onText?.("\n```");
    const button = () => queryByRole(container, "button", { name: "Copy code" });
    await waitFor(() => expect(button()).not.toBeNull());
    button()!.click();
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("  echo '**raw**'\n\t\n\n"));
    expect(button()!.textContent).toContain("Copied");
    dispose();
  });

  it("keeps chat usable while a clipboard write hangs", async () => {
    const write = vi.fn(() => new Promise<void>(() => {}));
    vi.stubGlobal("ClipboardItem", class { constructor(public data: Record<string, Blob>) {} });
    vi.stubGlobal("navigator", { ...navigator, clipboard: { write, writeText: vi.fn() } });
    fetchFullHistoryMock.mockResolvedValue({ messages: [
      { role: "user", timestamp: 1, content: [{ type: "text", text: "Question" }] },
      { role: "assistant", timestamp: 2, content: [{ type: "text", text: "Answer" }] },
    ] });
    const { container, dispose } = renderView();
    await waitFor(() => expect(queryByRole(container, "button", { name: "Copy reply" })).not.toBeNull());
    queryByRole(container, "button", { name: "Copy reply" })!.click();
    const input = queryByRole(container, "textbox") as HTMLTextAreaElement;
    input.value = "Next question";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    queryByRole(container, "button", { name: "Send message" })!.click();
    await waitFor(() => expect(streamMessageMock).toHaveBeenCalledWith("agent-1", "Next question", "main", expect.any(Function), expect.any(Function), expect.any(Function), expect.any(Object), expect.any(Object)));
    expect(write).toHaveBeenCalledOnce();
    dispose();
  });

  it.each(["simple", "full"])("does not offer copying a failed %s turn while history reload is delayed", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    let onError: ((text: string) => void) | undefined;
    streamMessageMock.mockImplementation((_id, _message, _key, _onText, _onDone, callback) => {
      onError = callback;
      return () => {};
    });
    const { container, dispose } = renderView();
    await tick(); await tick();
    const input = queryByRole(container, "textbox") as HTMLTextAreaElement;
    input.value = "Question";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    queryByRole(container, "button", { name: "Send message" })!.click();
    await waitFor(() => expect(onError).toBeDefined());
    fetchFullHistoryMock.mockImplementation(() => new Promise(() => {}));
    onError!("The AI service is temporarily unavailable.");
    await waitFor(() => expect(container.textContent).toContain("The AI service is temporarily unavailable."));
    expect(queryByRole(container, "button", { name: "Copy reply" })).toBeNull();
    dispose();
  });

  it("opens one settings menu with a default-agent picker and the agent settings link, and closes on Escape or outside click", async () => {
    const { container, dispose } = renderView();
    await waitFor(() => expect(queryByRole(container, "button", { name: "More" })).not.toBeNull());
    const button = queryByRole(container, "button", { name: "More" })!;
    button.click();
    expect(queryByRole(container, "menu")).not.toBeNull();
    expect(queryByRole(container, "menuitem", { name: "Set as default agent" })).not.toBeNull();
    expect(queryByRole(container, "menuitem", { name: "Edit agent" })?.getAttribute("href")).toBe("/agents/agent-1/edit");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(queryByRole(container, "menu")).toBeNull();
    button.click();
    fireEvent.mouseDown(document.body);
    expect(queryByRole(container, "menu")).toBeNull();
    dispose();
  });

  it("marks a remote agent in the header and links its settings with one encoding", async () => {
    routeState.agentId = "pom%40ams";
    fetchAgentMock.mockResolvedValue({ id: "pom@ams", name: "Pom (remote)", gateway: "ams", model: { provider: "openai", model: "gpt-5" }, queueMode: "queue" });
    const { container, dispose } = renderView();
    await waitFor(() => expect(queryByRole(container, "button", { name: "More" })).not.toBeNull());
    expect(container.textContent).toContain("@ams");
    expect(await openAgentSettingsHref(container)).toBe("/agents/pom%40ams/edit");
    dispose();
  });

  it("sends the decoded agent id from the route /chat/pom%40ams", async () => {
    routeState.agentId = "pom%40ams";
    fetchAgentMock.mockResolvedValue({ id: "pom@ams", name: "Pom (remote)", gateway: "ams", model: { provider: "openai", model: "gpt-5" }, queueMode: "queue" });
    const { container, dispose } = renderView();
    await waitFor(() => expect(container.textContent).toContain("@ams"));
    const input = queryByRole(container, "textbox") as HTMLTextAreaElement;
    input.value = "Hello";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    queryByRole(container, "button", { name: "Send message" })!.click();
    await waitFor(() => expect(streamMessageMock).toHaveBeenCalled());
    expect(streamMessageMock.mock.calls[0][0]).toBe("pom@ams");
    dispose();
  });

  it("shows the same header and settings link for /chat/pom%40ams and /chat/pom@ams", async () => {
    fetchAgentMock.mockResolvedValue({ id: "pom@ams", name: "Pom (remote)", gateway: "ams", model: { provider: "openai", model: "gpt-5" }, queueMode: "queue" });
    const seen: Array<{ text: string; href: string | null | undefined }> = [];
    for (const routeId of ["pom%40ams", "pom@ams"]) {
      routeState.agentId = routeId;
      const { container, dispose } = renderView();
      await waitFor(() => expect(queryByRole(container, "button", { name: "More" })).not.toBeNull());
      seen.push({
        text: container.textContent?.includes("@ams") ? "marked" : "unmarked",
        href: await openAgentSettingsHref(container),
      });
      dispose();
    }
    expect(seen[0]).toEqual(seen[1]);
    expect(seen[0].href).toBe("/agents/pom%40ams/edit");
  });

  describe("device access of a remote agent", () => {
    type RelayState = {
      links: Array<{ name: string; connected: boolean }>;
      settings: { workspaceFolder: string | null; full: boolean; mode: string };
      fullBackground: boolean;
      putError?: string;
      getFails?: boolean;
      linksFail?: boolean;
      hold?: Promise<void>;
      staleGet?: { promise: Promise<void>; settings: { workspaceFolder: string | null; full: boolean; mode: string } };
      calls: Array<{ method: string; url: string; body: unknown }>;
    };
    const relay: RelayState = { links: [], settings: { workspaceFolder: null, full: false, mode: "ask" }, fullBackground: false, calls: [] };
    const send = vi.fn();
    let subscription: SubscriptionCallbacks = {};

    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    function stubRelay() {
      relay.links = [{ name: "ams", connected: true }];
      relay.settings = { workspaceFolder: null, full: false, mode: "ask" };
      relay.fullBackground = false;
      relay.putError = undefined;
      relay.getFails = false;
      relay.linksFail = false;
      relay.hold = undefined;
      relay.staleGet = undefined;
      relay.calls = [];
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        if (url.endsWith("/threads")) return json([]);
        if (!url.includes("/api/relay/")) return json({});
        relay.calls.push({ method, url, body });
        if (url.includes("device-links")) return relay.linksFail ? json({ error: "down" }, 500) : json(relay.links);
        if (url.includes("agent-settings")) {
          if (method === "PUT") relay.fullBackground = body.fullBackground;
          return json({ fullBackground: relay.fullBackground });
        }
        if (method === "GET" && relay.getFails) return json({ error: "down" }, 500);
        if (method === "PUT") {
          if (relay.putError) {
            const response = json({ error: relay.putError }, 400);
            if (relay.hold) await relay.hold;
            return response;
          }
          if ("workspaceFolder" in body) relay.settings.workspaceFolder = body.workspaceFolder;
          if ("full" in body) relay.settings.full = body.full;
          relay.settings.mode = relay.settings.full ? "full" : relay.settings.workspaceFolder ? "workspace" : "ask";
          const answer = json({ ...relay.settings });
          if ("workspaceFolder" in body && relay.hold) await relay.hold;
          return answer;
        }
        if (relay.staleGet) {
          const { promise, settings } = relay.staleGet;
          relay.staleGet = undefined;
          const answer = json(settings);
          await promise;
          return answer;
        }
        return json(relay.settings);
      }));
    }
    async function renderRemote(agentName = "Pom (remote)", durable?: true) {
      routeState.agentId = "pom@ams";
      fetchAgentMock.mockResolvedValue({ id: "pom@ams", name: agentName, gateway: "ams", durable, model: { provider: "openai", model: "gpt-5" }, queueMode: "queue" });
      subscribeToSessionMock.mockImplementation((_id, _key, next) => { subscription = next; return Object.assign(() => {}, { send }); });
      const view = renderView();
      await waitFor(() => expect(queryByRole(view.container, "button", { name: "More" })).not.toBeNull());
      await tick(); await tick();
      return view;
    }
    const request = (approvalId: string, chat: string, tool = "device_bash", args: unknown = { command: "ls -la" }, toolCallId = "call-1", cwd = "/Users/demo/platform") => ({
      type: "device_approval_request" as const, approvalId, gateway: "ams", agentId: "pom@ams", chat, toolCallId, tool, cwd, arguments: args,
    });

    beforeEach(() => { send.mockReset(); send.mockReturnValue(true); stubRelay(); });

    it.each(["/reset write a synthetic file", "/reset"])("uses a fresh Ask key for %s from an Ask history view", async (text) => {
      routeState.session = "history-ask";
      const fetchRelay = globalThis.fetch;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("chat=key%3Amain")) return json({ workspaceFolder: null, full: true, mode: "full" });
        return fetchRelay(input, init);
      }));
      const { container, dispose } = await renderRemote();
      await waitFor(() => expect(queryByRole(container, "button", { name: "Access to this Mac" })).not.toBeNull());
      expect(relay.calls.some(call => call.url.includes("chat=session%3Ahistory-ask"))).toBe(true);
      const textarea = queryByRole(container, "textbox") as HTMLTextAreaElement;
      textarea.value = text;
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      await tick();
      queryByRole(container, "button", { name: "Send message" })!.click();
      await waitFor(() => expect(streamMessageMock).toHaveBeenCalled());
      const sent = streamMessageMock.mock.calls.at(-1)!;
      expect(sent[1]).toBe(text);
      expect(sent[2]).toBe("fresh-key");
      expect(sent[7]?.sessionId).toBeUndefined();
      await waitFor(() => expect(subscribeToSessionMock.mock.calls.at(-1)?.[1]).toBe("fresh-key"));
      expect(subscribeToSessionMock.mock.calls.at(-1)?.[3]).toBeUndefined();
      await waitFor(() => expect(relay.calls.some(call => call.url.includes("chat=key%3Afresh-key"))).toBe(true));
      await waitFor(() => expect(queryByRole(container, "button", { name: "Access to this Mac" })).not.toBeNull());
      dispose();
    });

    async function sendReset(container: HTMLElement, text: string, count = 1) {
      const textarea = queryByRole(container, "textbox") as HTMLTextAreaElement;
      fireEvent.input(textarea, { target: { value: text } });
      await tick();
      fireEvent.keyDown(textarea, { key: "Enter" });
      await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(count));
      return streamMessageMock.mock.calls.at(-1)!;
    }

    it.each([
      ["/reset run the synthetic command", false],
      ["/new run the synthetic command", true],
    ] as const)("restores a pending approval after remount for %s from history", async (text, approve) => {
      routeState.session = "history-ask";
      routeState.project = "project-1";
      routeState.view = "full";
      routeState.state = { backTo: "/agents" };
      const first = await renderRemote();
      const messageAnswer = vi.fn().mockReturnValue(true);
      let sessionAtSend: string | undefined;
      streamMessageMock.mockImplementation(() => {
        sessionAtSend = routeState.session;
        return () => {};
      });
      const sent = await sendReset(first.container, text);
      expect(sent[2]).toBe("fresh-key");
      expect(sent[7]?.sessionId).toBeUndefined();
      const pending = request("reset-pending", "key:fresh-key");
      sent[6].onDeviceApprovalRequest(pending, messageAnswer);
      sent[3]("The command waits for approval.");
      await waitFor(() => expect(queryByRole(first.container, "button", { name: "Allow" })).not.toBeNull());
      expect(first.container.textContent).toContain("The command waits for approval.");
      first.dispose();

      const second = await renderRemote();
      expect(getSessionKeyMock()).toBe("fresh-key");
      expect(subscribeToSessionMock.mock.calls.at(-1)?.slice(0, 2)).toEqual(["pom@ams", "fresh-key"]);
      expect(subscribeToSessionMock.mock.calls.at(-1)?.[3]).toBeUndefined();
      expect(sessionAtSend).toBeUndefined();
      expect(navigateMock).toHaveBeenCalledOnce();
      expect(navigateMock).toHaveBeenCalledWith(
        "/chat/pom%40ams/full?project=project-1", { replace: true, state: routeState.state },
      );
      expect(routeState.project).toBe("project-1");
      expect(routeState.view).toBe("full");
      subscription.onDeviceApprovalRequest?.(pending);
      await waitFor(() => expect(queryByRole(second.container, "button", { name: "Allow" })).not.toBeNull());
      expect(queryByText(second.container, "ls -la")).not.toBeNull();
      queryByRole(second.container, "button", { name: approve ? "Allow" : "Refuse" })!.click();
      expect(send).toHaveBeenCalledWith({ type: "device_approval_answer", approvalId: "reset-pending", approve });
      expect(messageAnswer).not.toHaveBeenCalled();
      subscription.onDeviceApprovalResolved?.({ type: "device_approval_resolved", approvalId: "reset-pending", agentId: "pom@ams", chat: "key:fresh-key", outcome: approve ? "approved" : "refused" });
      await waitFor(() => expect(queryByRole(second.container, "button", { name: "Allow" })).toBeNull());
      second.dispose();
    });

    it.each(["/reset", "/new"])("keeps the fresh key route after an empty %s and its reset event", async (text) => {
      routeState.session = "history-ask";
      const first = await renderRemote();
      const sent = await sendReset(first.container, text);
      sent[6].onSessionReset("remote-empty-reset");
      sent[3]("The reset is complete.");
      sent[4]();
      await tick();
      expect(routeState.session).toBeUndefined();
      expect(navigateMock).toHaveBeenCalledOnce();
      expect(navigateMock).toHaveBeenCalledWith("/chat/pom%40ams", { replace: true, state: routeState.state });
      expect(first.container.textContent).toContain("The reset is complete.");
      expect(subscribeToSessionMock.mock.calls.at(-1)?.[1]).toBe("fresh-key");
      expect(subscribeToSessionMock.mock.calls.at(-1)?.[3]).toBeUndefined();
      first.dispose();
      const second = await renderRemote();
      expect(subscribeToSessionMock.mock.calls.at(-1)?.[1]).toBe("fresh-key");
      expect(subscribeToSessionMock.mock.calls.at(-1)?.[3]).toBeUndefined();
      expect(startNewChatMock).toHaveBeenCalledOnce();
      second.dispose();
    });

    it("uses separate keys for consecutive resets and hides the old approval", async () => {
      routeState.session = "history-ask";
      let resetCount = 0;
      startNewChatMock.mockImplementation(() => { getSessionKeyMock.mockReturnValue(`reset-${++resetCount}`); });
      const view = await renderRemote();
      const first = await sendReset(view.container, "/reset first command");
      const oldAnswer = vi.fn().mockReturnValue(true);
      first[6].onDeviceApprovalRequest(request("first", "key:reset-1"), oldAnswer);
      await waitFor(() => expect(queryByRole(view.container, "button", { name: "Allow" })).not.toBeNull());
      const second = await sendReset(view.container, "/reset second command", 2);
      expect(first[2]).toBe("reset-1");
      expect(second[2]).toBe("reset-2");
      expect(second[7]?.sessionId).toBeUndefined();
      expect(routeState.session).toBeUndefined();
      first[3]("Text from the old reset.");
      first[6].onDeviceApprovalRequest(request("stale", "key:reset-1"), oldAnswer);
      subscription.onDeviceApprovalRequest?.(request("second", "key:reset-2", "device_bash", { command: "echo second" }));
      await waitFor(() => expect(queryAllByRole(view.container, "button", { name: "Allow" })).toHaveLength(1));
      expect(queryByText(view.container, "ls -la")).toBeNull();
      expect(view.container.textContent).not.toContain("Text from the old reset.");
      expect(queryByText(view.container, "echo second")).not.toBeNull();
      queryByRole(view.container, "button", { name: "Refuse" })!.click();
      expect(send).toHaveBeenCalledWith({ type: "device_approval_answer", approvalId: "second", approve: false });
      expect(oldAnswer).not.toHaveBeenCalled();
      view.dispose();
    });

    it("uses another history identity after a reset and ignores the old stream", async () => {
      routeState.session = "history-ask";
      const view = await renderRemote();
      const sent = await sendReset(view.container, "/reset first command");
      sent[6].onDeviceApprovalRequest(request("reset", "key:fresh-key"), () => true);
      await waitFor(() => expect(queryByRole(view.container, "button", { name: "Allow" })).not.toBeNull());
      routeState.session = "another-history";
      setRouteVersion(value => value + 1);
      await waitFor(() => expect(subscribeToSessionMock.mock.calls.at(-1)?.[3]).toBe("another-history"));
      sent[3]("Text from the old reset.");
      sent[6].onSessionReset("stale-reset-event");
      subscription.onDeviceApprovalRequest?.(request("stale", "key:fresh-key"));
      subscription.onDeviceApprovalRequest?.(request("history", "session:another-history", "device_bash", { command: "echo history" }));
      await waitFor(() => expect(queryAllByRole(view.container, "button", { name: "Allow" })).toHaveLength(1));
      expect(queryByText(view.container, "ls -la")).toBeNull();
      expect(view.container.textContent).not.toContain("Text from the old reset.");
      expect(queryByText(view.container, "echo history")).not.toBeNull();
      expect(routeState.session).toBe("another-history");
      queryByRole(view.container, "button", { name: "Allow" })!.click();
      expect(send).toHaveBeenCalledWith({ type: "device_approval_answer", approvalId: "history", approve: true });
      view.dispose();
    });

    it("shows a card for a request of the open chat and none for another chat", async () => {
      const { container, dispose } = await renderRemote();
      subscription.onDeviceApprovalRequest?.(request("a1", "key:other"));
      await tick();
      expect(queryByText(container, "ls -la")).toBeNull();
      subscription.onDeviceApprovalRequest?.(request("a2", "key:main"));
      await waitFor(() => expect(queryByRole(container, "group", { name: "Pom (remote) wants to run a command on this Mac" })).not.toBeNull());
      const card = getByRole(container, "group", { name: "Pom (remote) wants to run a command on this Mac" });
      expect(queryByText(card, "ls -la")).not.toBeNull();
      expect(card.textContent).toContain("in /Users/demo/platform");
      dispose();
    });

    it.each(["desktop", "phone"])("opens device access from an approval card on %s", async (viewport) => {
      vi.stubGlobal("matchMedia", (query: string) => Object.assign(new EventTarget(), {
        matches: viewport === "phone" && query === "(max-width: 768px)",
      }));
      const { container, dispose } = await renderRemote();
      subscription.onDeviceApprovalRequest?.(request("a1", "key:main"));
      await waitFor(() => expect(queryByRole(container, "button", { name: "Allow" })).not.toBeNull());
      expect(queryByRole(container, "radiogroup", { name: "Access to this Mac" })).toBeNull();
      getByRole(container, "button", { name: "Change access" }).click();
      await waitFor(() => expect(queryByRole(container, "radiogroup", { name: "Access to this Mac" })).not.toBeNull());
      if (viewport === "phone") expect(getByRole(container, "tab", { name: "Access to this Mac", selected: true })).toBeTruthy();
      dispose();
    });

    it("shows and answers a linked Main send's approval again after reconnect with a rotated key", async () => {
      const account = { multiUser: true, user: { id: "linked-main-approval" } };
      setCapabilitiesForTests(account);
      fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: ["pom@ams"], ...account });
      getSessionKeyMock.mockReturnValue("fresh-key");
      const latestSocket = installFeedSocket();
      streamMessageMock.mockImplementation(streamOnSocket);
      const relayFetch = fetch;
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/me/durable-mode")) return Response.json({ enabled: true });
        if (url.includes("/feed?")) return Response.json(feedWindow([feedMessage(1)]));
        if (url.endsWith("/threads")) return Response.json([]);
        return relayFetch(input, init);
      });
      const { container } = await renderRemote("Pom", true);
      await waitFor(() => expect(queryByText(container, "Orchard request 1")).not.toBeNull());
      const composer = getByRole(container, "textbox") as HTMLTextAreaElement;
      composer.value = "Get the working directory";
      fireEvent.input(composer);
      getByRole(container, "button", { name: "Send message" }).click();
      await waitFor(() => expect(streamMessageMock).toHaveBeenCalledOnce());
      const sender = latestSocket();
      const sendFrame = expect.objectContaining({
        type: "send", agentId: "pom@ams", message: "Get the working directory",
        sessionKey: "fresh-key", sessionId: "durable-main",
      });
      await waitFor(() => expect(sender.sent).toContainEqual(sendFrame));
      const mainSubscription = subscribeToSessionMock.mock.calls.at(-1);
      expect(mainSubscription?.slice(3, 5)).toEqual(["durable-main", true]);
      expect(mainSubscription?.[5]).toBeUndefined();

      const approval = request("main-approval", "session:durable-main", "device_bash", { command: "pwd" });
      sender.frame(approval);
      await waitFor(() => expect(queryByText(container, "pwd")).not.toBeNull());
      sender.close();
      await waitFor(() => expect(latestSocket().sent).toContainEqual(sendFrame));
      subscription.onDisconnected?.();
      subscription.onConnected?.();
      expect(queryByText(container, "pwd")).toBeNull();
      subscription.onDeviceApprovalRequest?.(approval);
      getByRole(container, "button", { name: "Allow" }).click();
      expect(send).toHaveBeenCalledWith({ type: "device_approval_answer", approvalId: "main-approval", approve: true });
    });

    it("shows the path and the content of a file write as text", async () => {
      const { container, dispose } = await renderRemote();
      subscription.onDeviceApprovalRequest?.(request("a1", "key:main", "device_write", { path: "/tmp/a.txt", content: "<img src=x onerror=alert(1)>" }));
      await waitFor(() => expect(queryByText(container, "Pom (remote) wants to write a file on this Mac")).not.toBeNull());
      expect(queryByText(container, "/tmp/a.txt")).not.toBeNull();
      expect(queryByText(container, "<img src=x onerror=alert(1)>")).not.toBeNull();
      expect(queryByRole(getByRole(container, "group", { name: "Pom (remote) wants to write a file on this Mac" }), "img")).toBeNull();
      dispose();
    });

    it("shows the escaped path and no working folder for a read approval", async () => {
      const { container, dispose } = await renderRemote();
      subscription.onDeviceApprovalRequest?.(request("a1", "key:main", "device_read", { path: "/tmp/\u202Eread.txt" }));
      const title = "Pom (remote) wants to read a file on this Mac";
      await waitFor(() => expect(queryByRole(container, "group", { name: title })).not.toBeNull());
      const card = getByRole(container, "group", { name: title });
      expect(queryByText(card, "/tmp/\\u202Eread.txt")).not.toBeNull();
      expect(card.textContent).not.toContain("/Users/demo/platform");
      dispose();
    });

    it("shows the card in the simple view and in the full view", async () => {
      for (const mode of ["simple", "full"]) {
        setDetailLevel(mode === "full" ? "full" : "simple");
        const { container, dispose } = await renderRemote();
        subscription.onDeviceApprovalRequest?.(request("a1", "key:main"));
        await waitFor(() => expect(queryByRole(container, "button", { name: "Allow" })).not.toBeNull());
        dispose();
      }
    });

    it("sends Allow and Refuse on the subscription socket and disables the buttons", async () => {
      const { container, dispose } = await renderRemote();
      subscription.onDeviceApprovalRequest?.(request("a1", "key:main"));
      subscription.onDeviceApprovalRequest?.(request("a2", "key:main", "device_read", { path: "/tmp/b" }));
      await waitFor(() => expect(queryAllByRole(container, "button", { name: "Allow" })).toHaveLength(2));
      queryAllByRole(container, "button", { name: "Allow" })[0].click();
      queryAllByRole(container, "button", { name: "Refuse" })[1].click();
      expect(send).toHaveBeenNthCalledWith(1, { type: "device_approval_answer", approvalId: "a1", approve: true });
      expect(send).toHaveBeenNthCalledWith(2, { type: "device_approval_answer", approvalId: "a2", approve: false });
      await waitFor(() => expect((queryAllByRole(container, "button", { name: "Allow" })[0] as HTMLButtonElement).disabled).toBe(true));
      dispose();
    });

    describe("a request on the socket of a message", () => {
      type MessageCallbacks = {
        onDeviceApprovalRequest?: (request: WsDeviceApprovalRequest, answer: (id: string, approve: boolean) => boolean) => void;
        onDeviceApprovalResolved?: (resolved: unknown) => void;
        onDeviceApprovalClosed?: () => void;
      };
      async function sendFirstMessageOfNewChat() {
        let callbacks: MessageCallbacks = {};
        const messageSocketSend = vi.fn().mockReturnValue(true);
        streamMessageMock.mockImplementation((_a, _m, _k, _t, _d, _e, next) => { callbacks = next; return () => {}; });
        const view = await renderRemote();
        const keysSubscribed = () => subscribeToSessionMock.mock.calls.map((call) => call[1]);
        expect(keysSubscribed()).toEqual(["main"]);
        clickNewChat(view.container);
        await tick();
        const textarea = view.container.querySelector("textarea") as HTMLTextAreaElement;
        textarea.value = "list the files";
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
        await tick();
        queryByRole(view.container, "button", { name: "Send message" })!.click();
        await waitFor(() => expect(streamMessageMock).toHaveBeenCalled());
        expect(streamMessageMock.mock.calls.at(-1)?.[2]).toBe("fresh-key");
        return { ...view, callbacks: () => callbacks, messageSocketSend, keysSubscribed };
      }

      it("shows the card of the first message after New chat and answers on the socket of the message", async () => {
        const { container, dispose, callbacks, messageSocketSend } = await sendFirstMessageOfNewChat();
        callbacks().onDeviceApprovalRequest?.(request("a1", "key:fresh-key"), messageSocketSend);
        await waitFor(() => expect(queryByRole(container, "button", { name: "Allow" })).not.toBeNull());
        expect(queryByText(container, "ls -la")).not.toBeNull();
        queryByRole(container, "button", { name: "Allow" })!.click();
        expect(messageSocketSend).toHaveBeenCalledWith("a1", true);
        expect(send).not.toHaveBeenCalled();
        await waitFor(() => expect((queryByRole(container, "button", { name: "Allow" }) as HTMLButtonElement).disabled).toBe(true));
        dispose();
      });

      it("uses the subscription after the message socket ends", async () => {
        const { container, dispose, callbacks, messageSocketSend } = await sendFirstMessageOfNewChat();
        callbacks().onDeviceApprovalRequest?.(request("a1", "key:fresh-key"), messageSocketSend);
        callbacks().onDeviceApprovalClosed?.();
        await waitFor(() => expect(queryByRole(container, "button", { name: "Allow" })).not.toBeNull());
        queryByRole(container, "button", { name: "Allow" })!.click();
        expect(messageSocketSend).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledWith({ type: "device_approval_answer", approvalId: "a1", approve: true });
        dispose();
      });

      it("removes old answer functions when the chat changes", async () => {
        const { container, dispose, callbacks, messageSocketSend } = await sendFirstMessageOfNewChat();
        callbacks().onDeviceApprovalRequest?.(request("a1", "key:fresh-key"), messageSocketSend);
        clickNewChat(container);
        await tick();
        subscription.onDeviceApprovalRequest?.(request("a1", "key:fresh-key"));
        await waitFor(() => expect(queryByRole(container, "button", { name: "Allow" })).not.toBeNull());
        queryByRole(container, "button", { name: "Allow" })!.click();
        expect(messageSocketSend).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledWith({ type: "device_approval_answer", approvalId: "a1", approve: true });
        dispose();
      });

      it("subscribes again with the key of the new chat", async () => {
        const { keysSubscribed, dispose } = await sendFirstMessageOfNewChat();
        expect(keysSubscribed()).toContain("fresh-key");
        dispose();
      });

      it("shows no card for a request of another chat", async () => {
        const { container, dispose, callbacks, messageSocketSend } = await sendFirstMessageOfNewChat();
        callbacks().onDeviceApprovalRequest?.(request("a1", "key:main"), messageSocketSend);
        await tick();
        expect(queryByRole(container, "button", { name: "Allow" })).toBeNull();
        dispose();
      });

      it("shows one card for a request that arrives on two sockets", async () => {
        const { container, dispose, callbacks, messageSocketSend } = await sendFirstMessageOfNewChat();
        callbacks().onDeviceApprovalRequest?.(request("a1", "key:fresh-key"), messageSocketSend);
        subscription.onDeviceApprovalRequest?.(request("a1", "key:fresh-key"));
        await waitFor(() => expect(queryAllByRole(container, "button", { name: "Allow" })).toHaveLength(1));
        dispose();
      });
    });

    it("shows one waiting status until all approval cards resolve, including a timeout", async () => {
      const { container, dispose } = await renderRemote();
      subscription.onDeviceApprovalRequest?.(request("a1", "key:main"));
      subscription.onDeviceApprovalRequest?.(request("a2", "key:main"));
      await waitFor(() => expect(queryAllByRole(container, "button", { name: "Allow" })).toHaveLength(2));
      const waiting = () => queryAllByRole(container, "status").filter((status) => status.textContent === "Waiting for your OK…");
      expect(waiting()).toHaveLength(1);
      subscription.onDeviceApprovalResolved?.({ type: "device_approval_resolved", approvalId: "a1", agentId: "pom@ams", chat: "key:main", outcome: "approved" });
      await waitFor(() => expect(queryAllByRole(container, "button", { name: "Allow" })).toHaveLength(1));
      const remaining = getByRole(container, "button", { name: "Allow" }) as HTMLButtonElement;
      remaining.click();
      await waitFor(() => expect((getByRole(container, "button", { name: "Allow" }) as HTMLButtonElement).disabled).toBe(true));
      expect(waiting()).toHaveLength(1);
      expect(queryByText(container, "A device call got no answer in time.")).toBeNull();
      subscription.onDeviceApprovalResolved?.({ type: "device_approval_resolved", approvalId: "a2", agentId: "pom@ams", chat: "key:main", outcome: "timeout" });
      await waitFor(() => expect(queryByText(container, "A device call got no answer in time.")).not.toBeNull());
      expect(queryAllByRole(container, "button", { name: "Allow" })).toHaveLength(0);
      expect(waiting()).toHaveLength(0);
      dispose();
    });

    it("shows a lone surrogate as an escape", async () => {
      const { container, dispose } = await renderRemote();
      subscription.onDeviceApprovalRequest?.(request("a1", "key:main", "device_bash", { command: "a\uD800b" }));
      await waitFor(() => expect(queryByText(container, "a\\uD800b")).not.toBeNull());
      dispose();
    });

    it("shows each hidden character of the command, working folder and agent name as an escape", async () => {
      const { container, dispose } = await renderRemote("Pom\u202E(remote)");
      subscription.onDeviceApprovalRequest?.(request("a1", "key:main", "device_bash", { command: "echo ok\u202Eevil\u200B\u0007\rend" }, "call-1", "/Users/demo/\u200B\\platform"));
      await waitFor(() => expect(queryByText(container, "echo ok\\u202Eevil\\u200B\\u0007\\u000Dend")).not.toBeNull());
      const card = getByRole(container, "group", { name: "Pom\\u202E(remote) wants to run a command on this Mac" });
      expect(queryByText(card, "/Users/demo/\\u200B\\\\platform")).not.toBeNull();
      expect(card.textContent).not.toMatch(/[\u202E\u200B\r]/);
      expect(card.textContent?.includes(String.fromCharCode(7))).toBe(false);
      dispose();
    });

    it("shows each invisible character and each backslash as an escape", async () => {
      const { container, dispose } = await renderRemote();
      const command = "a\uFE0Fb\u{E0100}c\u{E0061}d\u034Fe\u2061f\u202Eg\\u202E";
      subscription.onDeviceApprovalRequest?.(request("a1", "key:main", "device_bash", { command }));
      await waitFor(() => expect(queryByText(container, "a\\uFE0Fb\\u{E0100}c\\u{E0061}d\\u034Fe\\u2061f\\u202Eg\\\\u202E")).not.toBeNull());
      dispose();
    });

    it("shows the full text of a long command with no warning, also when the command contains the text of a cut mark", async () => {
      const command = Array.from({ length: 400 }, (_, i) => `echo line-${i}`).join("\n") + "\nrm -rf /tmp/x… (cut)";
      const { container, dispose } = await renderRemote();
      subscription.onDeviceApprovalRequest?.(request("a1", "key:main", "device_bash", { command }));
      await waitFor(() => expect(queryByText(container, command, { normalizer: (value) => value })).not.toBeNull());
      expect(queryByText(container, "This command is longer than the card shows. If you approve, the full command runs.")).toBeNull();
      expect(queryByText(container, "This card does not show all of the text. The call uses the full text.")).toBeNull();
      dispose();
    });

    it("shows all of a long file text and warns only when a value is cut, and shows the detail of an edit", async () => {
      const { container, dispose } = await renderRemote();
      const content = Array.from({ length: 30 }, (_, i) => `line-${i}`).join("\n");
      subscription.onDeviceApprovalRequest?.(request("a1", "key:main", "device_write", { path: "/tmp/a", content }));
      await waitFor(() => expect(queryByText(container, content, { normalizer: (value) => value })).not.toBeNull());
      expect(queryByText(container, "This text is long. Scroll the box to read all of it before you approve.")).toBeNull();
      expect(queryByText(container, "This card does not show all of the text. The call uses the full text.")).toBeNull();
      subscription.onDeviceApprovalRequest?.(request("a2", "key:main", "device_edit", { path: "/tmp/b", edits: [{ oldText: "foo", newText: "bar… (cut)" }] }));
      await waitFor(() => expect(queryByText(container, "Pom (remote) wants to edit a file on this Mac")).not.toBeNull());
      expect(container.textContent).toContain('"oldText": "foo"');
      expect(container.textContent).toContain('"newText": "bar… (cut)"');
      expect(queryByText(container, "This card does not show all of the text. The call uses the full text.")).not.toBeNull();
      dispose();
    });

    it("shows a pending approval again after a new subscription and none that ended while the socket was down", async () => {
      const { container, dispose } = await renderRemote();
      subscription.onDeviceApprovalRequest?.(request("a1", "key:main"));
      subscription.onDeviceApprovalRequest?.(request("a2", "key:main", "device_read", { path: "/tmp/b" }));
      await waitFor(() => expect(queryAllByRole(container, "button", { name: "Allow" })).toHaveLength(2));
      subscription.onDisconnected?.();
      await waitFor(() => expect(queryAllByText(container, "The connection is lost. You cannot answer until it returns.")).toHaveLength(2));
      for (const button of queryAllByRole(container, "button", { name: "Allow" })) expect((button as HTMLButtonElement).disabled).toBe(true);
      subscription.onConnected?.();
      subscription.onDeviceApprovalRequest?.(request("a1", "key:main"));
      await waitFor(() => expect(queryAllByRole(container, "button", { name: "Allow" })).toHaveLength(1));
      expect((queryByRole(container, "button", { name: "Allow" }) as HTMLButtonElement).disabled).toBe(false);
      expect(queryByText(container, "The connection is lost. You cannot answer until it returns.")).toBeNull();
      dispose();
    });

    it("asks for a new connection after a drop for a remote agent and not for a local agent", async () => {
      const { dispose } = await renderRemote();
      expect(subscribeToSessionMock.mock.calls.at(-1)?.[4]).toBe(true);
      dispose();
      subscribeToSessionMock.mockClear();
      routeState.agentId = "agent-1";
      const local = renderView();
      await waitFor(() => expect(subscribeToSessionMock).toHaveBeenCalled());
      expect(subscribeToSessionMock.mock.calls.at(-1)?.[4]).toBeFalsy();
      local.dispose();
    });

    it("shows the mode Full when the first answer of the route is Full", async () => {
      relay.settings = { workspaceFolder: null, full: true, mode: "full" };
      fetchAgentMock.mockResolvedValue({ id: "pom@ams", name: "Pom (remote)", gateway: "ams", model: { provider: "openai", model: "gpt-5" }, queueMode: "queue" });
      routeState.agentId = "pom@ams";
      subscribeToSessionMock.mockImplementation((_id, _key, next) => { subscription = next; return Object.assign(() => {}, { send }); });
      const { container, dispose } = renderView();
      await waitFor(() => expect(queryByRole(container, "button", { name: "Access to this Mac, Full access" })).not.toBeNull());
      getByRole(container, "button", { name: "Access to this Mac, Full access" }).click();
      expect(getByRole(container, "radio", { name: "Full access", checked: true })).toBeTruthy();
      dispose();
    });

    it("shows no mode and an error with a retry when the settings do not load", async () => {
      relay.getFails = true;
      const { container, dispose } = await renderRemote();
      await waitFor(() => expect(queryByRole(container, "button", { name: "Access to this Mac, needs attention" })).not.toBeNull());
      queryByRole(container, "button", { name: "Access to this Mac, needs attention" })!.click();
      expect(queryByRole(container, "radio", { checked: true })).toBeNull();
      expect(getByRole(container, "alert").textContent).toBe("The access settings did not load.");
      relay.getFails = false;
      relay.settings = { workspaceFolder: null, full: true, mode: "full" };
      queryByRole(container, "button", { name: "Try again" })!.click();
      await waitFor(() => expect(queryByRole(container, "button", { name: "Access to this Mac, Full access" })).not.toBeNull());
      dispose();
    });

    it("shows an unknown state when the page cannot read the device link", async () => {
      relay.linksFail = true;
      const { container, dispose } = await renderRemote();
      await waitFor(() => expect(queryByRole(container, "button", { name: "Access to this Mac, needs attention" })).not.toBeNull());
      dispose();
    });

    it("follows a mode change of another tab on focus, on panel open, and on a new approval request", async () => {
      const { container, dispose } = await renderRemote();
      await waitFor(() => expect(queryByRole(container, "button", { name: "Access to this Mac" })).not.toBeNull());
      relay.settings = { workspaceFolder: null, full: true, mode: "full" };
      window.dispatchEvent(new Event("focus"));
      await waitFor(() => expect(queryByRole(container, "button", { name: "Access to this Mac, Full access" })).not.toBeNull());
      relay.settings = { workspaceFolder: "/work", full: false, mode: "workspace" };
      queryByRole(container, "button", { name: "Access to this Mac, Full access" })!.click();
      await waitFor(() => expect(queryByRole(container, "radio", { name: "Trust one folder", checked: true })).not.toBeNull());
      relay.settings = { workspaceFolder: null, full: false, mode: "ask" };
      subscription.onDeviceApprovalRequest?.(request("a1", "key:main"));
      await waitFor(() => expect(getByRole(container, "radio", { name: "Ask every time", checked: true })).toBeTruthy());
      dispose();
    });

    it("ignores the late answer of an older write", async () => {
      let release!: () => void;
      relay.hold = new Promise<void>((resolve) => { release = resolve; });
      const { container, dispose } = await renderRemote();
      await waitFor(() => expect(queryByRole(container, "button", { name: "Access to this Mac" })).not.toBeNull());
      queryByRole(container, "button", { name: "Access to this Mac" })!.click();
      getByRole(container, "radio", { name: "Trust one folder" }).click();
      const input = getByRole(container, "textbox", { name: "Trusted folder" }) as HTMLInputElement;
      input.value = "/work";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      queryByRole(container, "button", { name: "Save" })!.click();
      await tick();
      getByRole(container, "radio", { name: "Full access" }).click();
      await waitFor(() => expect(queryByRole(container, "button", { name: "Access to this Mac, Full access" })).not.toBeNull());
      release();
      await tick(); await tick();
      expect(queryByRole(container, "button", { name: "Access to this Mac, Full access" })).not.toBeNull();
      dispose();
    });

    it("keeps the result of a write when a read that started during the write answers late with an older mode", async () => {
      let releaseWrite!: () => void;
      let releaseRead!: () => void;
      relay.hold = new Promise<void>((resolve) => { releaseWrite = resolve; });
      const { container, dispose } = await renderRemote();
      await waitFor(() => expect(queryByRole(container, "button", { name: "Access to this Mac" })).not.toBeNull());
      queryByRole(container, "button", { name: "Access to this Mac" })!.click();
      getByRole(container, "radio", { name: "Trust one folder" }).click();
      const input = getByRole(container, "textbox", { name: "Trusted folder" }) as HTMLInputElement;
      input.value = "/work";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      queryByRole(container, "button", { name: "Save" })!.click();
      await tick();
      relay.staleGet = { promise: new Promise<void>((resolve) => { releaseRead = resolve; }), settings: { workspaceFolder: null, full: false, mode: "ask" } };
      window.dispatchEvent(new Event("focus"));
      await tick();
      releaseWrite();
      await waitFor(() => expect(queryByRole(container, "radio", { name: "Trust one folder", checked: true })).not.toBeNull());
      releaseRead();
      await tick(); await tick();
      expect(queryByRole(container, "radio", { name: "Trust one folder", checked: true })).not.toBeNull();
      dispose();
    });

    it("shows an unknown mode and a retry when a refresh on focus fails", async () => {
      const { container, dispose } = await renderRemote();
      await waitFor(() => expect(queryByRole(container, "button", { name: "Access to this Mac" })).not.toBeNull());
      relay.getFails = true;
      window.dispatchEvent(new Event("focus"));
      await waitFor(() => expect(queryByRole(container, "button", { name: "Access to this Mac, needs attention" })).not.toBeNull());
      queryByRole(container, "button", { name: "Access to this Mac, needs attention" })!.click();
      expect(queryByRole(container, "radio", { checked: true })).toBeNull();
      expect(getByRole(container, "alert").textContent).toBe("The access settings did not load.");
      relay.getFails = false;
      relay.settings = { workspaceFolder: null, full: true, mode: "full" };
      queryByRole(container, "button", { name: "Try again" })!.click();
      await waitFor(() => expect(queryByRole(container, "button", { name: "Access to this Mac, Full access" })).not.toBeNull());
      dispose();
    });

    it("closes the panel on Escape and on a second toolbar click", async () => {
      const { container, dispose } = await renderRemote();
      await waitFor(() => expect(queryByRole(container, "button", { name: "Access to this Mac" })).not.toBeNull());
      queryByRole(container, "button", { name: "Access to this Mac" })!.click();
      expect(queryByRole(container, "radiogroup", { name: "Access to this Mac" })).not.toBeNull();
      fireEvent.keyDown(getByRole(container, "region", { name: "Access to this Mac" }), { key: "Escape" });
      expect(queryByRole(container, "radiogroup", { name: "Access to this Mac" })).toBeNull();
      queryByRole(container, "button", { name: "Access to this Mac" })!.click();
      getByRole(container, "button", { name: "Access to this Mac", pressed: true }).click();
      expect(queryByRole(container, "radiogroup", { name: "Access to this Mac" })).toBeNull();
      dispose();
    });

    it("shows no device control and sends no relay request for a local agent", async () => {
      const { container, dispose } = renderView();
      await waitFor(() => expect(queryByRole(container, "button", { name: "More" })).not.toBeNull());
      await tick(); await tick();
      expect(queryByRole(container, "button", { name: "Access to this Mac" })).toBeNull();
      expect(relay.calls).toEqual([]);
      dispose();
    });

    it("changes modes and removes a saved folder without changing Full access", async () => {
      const { container, dispose } = await renderRemote();
      getByRole(container, "button", { name: "Access to this Mac" }).click();
      const radio = (name: string) => getByRole(container, "radio", { name });
      const selected = (name: string) => getByRole(container, "radio", { name, checked: true });
      const writes = () => relay.calls.filter((call) => call.method === "PUT").map((call) => call.body);
      await waitFor(() => expect(selected("Ask every time")).toBeTruthy());
      radio("Trust one folder").click();
      expect(selected("Trust one folder")).toBeTruthy();
      expect(writes()).toEqual([]);
      const field = getByRole(container, "textbox", { name: "Trusted folder" });
      expect(document.activeElement).toBe(field);
      fireEvent.input(field, { target: { value: " /Users/alex/code/example " } });
      fireEvent.keyDown(field, { key: "Enter" });
      await waitFor(() => expect(writes()).toEqual([{ workspaceFolder: "/Users/alex/code/example", full: false }]));
      radio("Full access").click();
      await waitFor(() => expect(selected("Full access")).toBeTruthy());
      radio("Trust one folder").click();
      await waitFor(() => expect((getByRole(container, "textbox", { name: "Trusted folder" }) as HTMLInputElement).value).toBe("/Users/alex/code/example"));
      radio("Full access").click();
      await waitFor(() => expect(getByText(container, "Commands start in")).toBeTruthy());
      getByRole(container, "button", { name: "Remove folder" }).click();
      await waitFor(() => expect(queryByRole(container, "button", { name: "Remove folder" })).toBeNull());
      expect(selected("Full access")).toBeTruthy();
      expect(getByRole(container, "button", { name: "Access to this Mac, Full access" })).toBeTruthy();
      expect(writes()).toEqual([
        { workspaceFolder: "/Users/alex/code/example", full: false },
        { full: true },
        { full: false },
        { full: true },
        { workspaceFolder: null },
      ]);
      radio("Ask every time").click();
      await waitFor(() => expect(selected("Ask every time")).toBeTruthy());
      expect(writes().at(-1)).toEqual({ workspaceFolder: null, full: false });
      dispose();
    });

    it("chooses Full with Space after arrow keys move focus without saving", async () => {
      const { container, dispose } = await renderRemote();
      queryByRole(container, "button", { name: "Access to this Mac" })!.click();
      const ask = getByRole(container, "radio", { name: "Ask every time", checked: true });
      ask.focus();
      fireEvent.keyDown(ask, { key: "ArrowUp" });
      const full = getByRole(container, "radio", { name: "Full access", checked: false });
      expect(document.activeElement).toBe(full);
      expect(relay.calls.filter((call) => call.method === "PUT")).toEqual([]);
      fireEvent.keyDown(full, { key: " " });
      await waitFor(() => expect(getByRole(container, "button", { name: "Access to this Mac, Full access" })).toBeTruthy());
      expect(relay.calls.find((call) => call.method === "PUT" && call.url.includes("device-settings"))?.body).toEqual({ full: true });
      dispose();
    });

    it("keeps the previous chat's Full access out of an unsent thread draft", async () => {
      await seedDurableMode(true);
      relay.settings = { workspaceFolder: null, full: true, mode: "full" };
      const { container, dispose } = await renderRemote("Pom", true);
      getByRole(container, "button", { name: "Access to this Mac, Full access" }).click();
      expect(getByRole(container, "radio", { name: "Full access", checked: true })).toBeTruthy();
      getByRole(container, "button", { name: "New thread" }).click();
      if (!queryByRole(container, "region", { name: "Access to this Mac" })) {
        getByRole(container, "button", { name: "Access to this Mac" }).click();
      }
      expect(getByText(container, "This new thread starts at Ask every time. Send its first message to change its access.")).toBeTruthy();
      expect(queryByRole(container, "radio")).toBeNull();
      expect(queryByRole(container, "button", { name: "Access to this Mac, Full access" })).toBeNull();
      expect(getByRole(container, "switch", { name: "Pom's scheduled jobs get full access" })).toBeTruthy();
      expect(relay.calls.filter((call) => call.method === "PUT")).toEqual([]);
      dispose();
    });

    it("shows the error of the route in the panel", async () => {
      relay.putError = "workspaceFolder must be an absolute path to a directory that exists";
      const { container, dispose } = await renderRemote();
      queryByRole(container, "button", { name: "Access to this Mac" })!.click();
      getByRole(container, "radio", { name: "Trust one folder" }).click();
      const input = getByRole(container, "textbox", { name: "Trusted folder" }) as HTMLInputElement;
      input.value = "/nope";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      queryByRole(container, "button", { name: "Save" })!.click();
      await waitFor(() => expect(queryByRole(container, "alert")?.textContent).toContain("must be an absolute path"));
      expect(getByRole(container, "radio", { name: "Ask every time", checked: true })).toBeTruthy();
      dispose();
    });

    it("shows a rejected folder save even after a refresh started during the write", async () => {
      const { container, dispose } = await renderRemote();
      const held = Promise.withResolvers<void>();
      relay.hold = held.promise;
      relay.putError = "workspaceFolder must be an absolute path to a directory that exists";
      getByRole(container, "button", { name: "Access to this Mac" }).click();
      getByRole(container, "radio", { name: "Trust one folder" }).click();
      const field = getByRole(container, "textbox", { name: "Trusted folder" });
      fireEvent.input(field, { target: { value: "/Users/alex/code/missing" } });
      fireEvent.keyDown(field, { key: "Enter" });
      expect(relay.calls.some((call) => call.method === "PUT")).toBe(true);
      window.dispatchEvent(new Event("focus"));
      await tick();
      held.resolve();
      await waitFor(() => expect(getByRole(container, "alert").textContent).toBe(relay.putError));
      expect(getByRole(container, "radio", { name: "Ask every time", checked: true })).toBeTruthy();
      dispose();
    });

    it("shows a working device control before the first message of a new chat, and keeps Full after it", async () => {
      let finish = () => {};
      streamMessageMock.mockImplementation((_a, _m, _k, onText, onDone) => { finish = () => { onText("Done"); onDone(); }; return () => {}; });
      const view = await renderRemote();
      clickNewChat(view.container);
      await waitFor(() => expect(relay.calls.some((call) => call.url.includes("chat=key%3Afresh-key"))).toBe(true));
      await waitFor(() => expect(queryByRole(view.container, "button", { name: "Access to this Mac" })).not.toBeNull());
      queryByRole(view.container, "button", { name: "Access to this Mac" })!.click();
      await waitFor(() => expect(getByRole(view.container, "radio", { name: "Ask every time", checked: true })).toBeTruthy());
      getByRole(view.container, "radio", { name: "Full access" }).click();
      await waitFor(() => expect(queryByRole(view.container, "button", { name: "Access to this Mac, Full access" })).not.toBeNull());
      getByRole(view.container, "button", { name: "Close panel" }).click();
      await tick();
      const input = queryByRole(view.container, "textbox") as HTMLTextAreaElement;
      input.value = "Run ls";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      queryByRole(view.container, "button", { name: "Send message" })!.click();
      await waitFor(() => expect(streamMessageMock).toHaveBeenCalled());
      finish();
      await tick(); await tick();
      expect(queryByRole(view.container, "button", { name: "Access to this Mac, Full access" })).not.toBeNull();
      const writes = relay.calls.filter((call) => call.method === "PUT" && call.url.includes("device-settings"));
      expect(writes.map((call) => call.url.includes("chat=key%3Afresh-key"))).toEqual([true]);
      view.dispose();
    });

    it("shows the card of a new chat for its own chat name and none for the chat that it replaced", async () => {
      const view = await renderRemote();
      clickNewChat(view.container);
      await tick();
      subscription.onDeviceApprovalRequest?.(request("old", "key:main", "device_bash", { command: "old-command" }));
      subscription.onDeviceApprovalRequest?.(request("new", "key:fresh-key", "device_bash", { command: "new-command" }));
      await waitFor(() => expect(queryByText(view.container, "new-command")).not.toBeNull());
      expect(queryByText(view.container, "old-command")).toBeNull();
      view.dispose();
    });

    it("shows Device: offline when the link is not connected", async () => {
      relay.links = [{ name: "ams", connected: false }];
      const { container, dispose } = await renderRemote();
      await waitFor(() => expect(queryByRole(container, "button", { name: "Access to this Mac, needs attention" })).not.toBeNull());
      queryByRole(container, "button", { name: "Access to this Mac, needs attention" })!.click();
      expect(getByText(container, "Offline")).toBeTruthy();
      expect(getByText(container, "Pom (remote) can't reach this Mac now. Your choice applies when it reconnects.")).toBeTruthy();
      dispose();
    });

    it("reads and writes the scheduled jobs setting of the agent", async () => {
      relay.fullBackground = true;
      const { container, dispose } = await renderRemote();
      queryByRole(container, "button", { name: "Access to this Mac" })!.click();
      const name = "Pom (remote)'s scheduled jobs get full access";
      await waitFor(() => expect(getByRole(container, "switch", { name, checked: true })).toBeTruthy());
      queryByRole(container, "switch", { name })!.click();
      await waitFor(() => expect(relay.calls.find((call) => call.method === "PUT" && call.url.includes("agent-settings"))?.body).toEqual({ fullBackground: false }));
      expect(relay.calls.some((call) => call.url.includes("agent-settings?agentId=pom%40ams"))).toBe(true);
      dispose();
    });
  });

  it("keeps /edit at the end of the settings link for an id with # or ?", async () => {
    routeState.agentId = "a%23b%3Fc%40ams";
    fetchAgentMock.mockResolvedValue({ id: "a#b?c@ams", name: "Odd", gateway: "ams", model: { provider: "openai", model: "gpt-5" }, queueMode: "queue" });
    const { container, dispose } = renderView();
    await waitFor(() => expect(queryByRole(container, "button", { name: "More" })).not.toBeNull());
    const href = (await openAgentSettingsHref(container))!;
    expect(new URL(href, "http://localhost").pathname).toBe("/agents/a%23b%3Fc%40ams/edit");
    dispose();
  });

  it("renders a chat at a route with a malformed escape", async () => {
    routeState.agentId = "%E0%A4%A";
    const { container, dispose } = renderView();
    await waitFor(() => expect(queryByRole(container, "textbox")).not.toBeNull());
    dispose();
  });

  it("keeps the payload and settings link of a local agent", async () => {
    routeState.agentId = "pom";
    fetchAgentMock.mockResolvedValue({ id: "pom", name: "Pom", model: { provider: "openai", model: "gpt-5" }, queueMode: "queue" });
    const { container, dispose } = renderView();
    await waitFor(() => expect(queryByRole(container, "button", { name: "More" })).not.toBeNull());
    expect(await openAgentSettingsHref(container)).toBe("/agents/pom/edit");
    const input = queryByRole(container, "textbox") as HTMLTextAreaElement;
    input.value = "Hello";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    queryByRole(container, "button", { name: "Send message" })!.click();
    await waitFor(() => expect(streamMessageMock).toHaveBeenCalled());
    expect(streamMessageMock.mock.calls[0][0]).toBe("pom");
    dispose();
  });


  it("links the chat settings menu of a remote agent to its qualified route", async () => {
    routeState.agentId = "pom%40ams";
    fetchAgentMock.mockResolvedValue({ id: "pom@ams", name: "Pom (remote)", gateway: "ams", model: { provider: "openai", model: "gpt-5" }, queueMode: "queue" });
    const { container, dispose } = renderView();
    await waitFor(() => expect(queryByRole(container, "button", { name: "More" })).not.toBeNull());
    queryByRole(container, "button", { name: "More" })!.click();
    await waitFor(() => expect(queryByRole(container, "menuitem", { name: "Edit agent" })?.getAttribute("href")).toBe("/agents/pom%40ams/edit"));
    dispose();
  });

  it("opens the existing default-agent picker from the menu", async () => {
    const { container, dispose } = renderView();
    queryByRole(container, "button", { name: "More" })!.click();
    queryByRole(container, "menuitem", { name: "Set as default agent" })!.click();
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    dispose();
  });

  it("hides the current default agent action in the menu", async () => {
    fetchMainAgentPreferenceMock.mockResolvedValue({ mainAgentId: "agent-1", accessible: true, pickerDismissedAt: null });
    const { container, dispose } = renderView();
    await tick();
    queryByRole(container, "button", { name: "More" })!.click();
    expect(queryByRole(container, "menuitem", { name: "Set as default agent" })).toBeNull();
    dispose();
  });

  it("copies a share link, copies it again and revokes it from the menu", async () => {
    fetchCapabilitiesMock.mockResolvedValue({ multiUser: true, extensions: {}, agents: ["agent-1"] });
    setCapabilitiesForTests({ multiUser: true });
    let shared = false;
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") shared = true;
      if (init?.method === "DELETE") shared = false;
      return new Response(JSON.stringify(shared ? { shared: true, token: "shared-token" } : { shared: false }));
    }));
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { container, dispose } = renderView();
    await tick();
    queryByRole(container, "button", { name: "More" })!.click();
    await waitFor(() => expect((queryByRole(container, "menuitem", { name: "Share link" }) as HTMLButtonElement)?.disabled).toBe(false));
    queryByRole(container, "menuitem", { name: "Share link" })!.click();
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("http://localhost:3000/shared/shared-token"));
    queryByRole(container, "button", { name: "More" })!.click();
    await waitFor(() => expect((queryByRole(container, "menuitem", { name: "Revoke link" }) as HTMLButtonElement)?.disabled).toBe(false));
    queryByRole(container, "menuitem", { name: "Copy link" })!.click();
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    queryByRole(container, "button", { name: "More" })!.click();
    await waitFor(() => expect((queryByRole(container, "menuitem", { name: "Revoke link" }) as HTMLButtonElement)?.disabled).toBe(false));
    queryByRole(container, "menuitem", { name: "Revoke link" })!.click();
    await waitFor(() => expect(queryByRole(container, "menu")).toBeNull());
    queryByRole(container, "button", { name: "More" })!.click();
    await waitFor(() => expect(queryByRole(container, "menuitem", { name: "Share link" })).not.toBeNull());
    dispose();
  });

  it("keeps chatting usable while a share request hangs and then times out", async () => {
    fetchCapabilitiesMock.mockResolvedValue({ multiUser: true, extensions: {}, agents: ["agent-1"] });
    setCapabilitiesForTests({ multiUser: true });
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
      return new Response(JSON.stringify({ shared: false }));
    }));
    const { container, dispose } = renderView();
    const toasts = document.createElement("div");
    document.body.appendChild(toasts);
    const disposeToasts = render(() => <ToastHost />, toasts);
    await tick();
    queryByRole(container, "button", { name: "More" })!.click();
    await waitFor(() => expect((queryByRole(container, "menuitem", { name: "Share link" }) as HTMLButtonElement)?.disabled).toBe(false));
    vi.useFakeTimers();
    try {
      queryByRole(container, "menuitem", { name: "Share link" })!.click();
      expect(queryByRole(container, "menuitem", { name: "Edit agent" })).not.toBeNull();
      const composer = queryByRole(container, "textbox") as HTMLTextAreaElement;
      composer.value = "A new request during sharing";
      fireEvent.input(composer);
      expect((queryByRole(container, "button", { name: "Send message" }) as HTMLButtonElement).disabled).toBe(false);
      queryByRole(container, "button", { name: "Send message" })!.click();
      expect(queryByText(container, "A new request during sharing")).not.toBeNull();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(toasts.textContent).toContain("Sharing took too long. Try again.");
      expect((queryByRole(container, "menuitem", { name: "Share link" }) as HTMLButtonElement).disabled).toBe(false);
    } finally {
      vi.useRealTimers();
      disposeToasts();
      dispose();
    }
  });

  it.each(["full", "simple"] as const)("nests history tool calls once, collapsed in %s mode", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    fetchFullHistoryMock.mockResolvedValue({ messages: [
      { role: "assistant", timestamp: 1, content: [
        { type: "toolCall", id: "code-1", name: "codemode", arguments: {} },
        { type: "toolCall", id: "code-1/1", parentToolCallId: "code-1", name: "scheduler_list_jobs", arguments: {} },
        { type: "toolCall", id: "ordinary", name: "ordinary_tool", arguments: {} },
      ] },
      { role: "toolResult", toolCallId: "code-1/1", parentToolCallId: "code-1", toolName: "scheduler_list_jobs", content: [{ type: "text", text: "child result" }], timestamp: 2 },
    ] });
    const { container, dispose } = renderView();
    await waitFor(() => expect(container.querySelector(".activity-group-header")).not.toBeNull());
    (container.querySelector(".activity-group-header") as HTMLButtonElement).click();
    (container.querySelector("button.activity-line") as HTMLButtonElement).click();
    const group = container.querySelector<HTMLDetailsElement>(".nested-tool-calls");
    expect(group).not.toBeNull();
    expect(group!.open).toBe(false);
    expect(group!.parentElement!.querySelector('[title="codemode"]')).not.toBeNull();
    expect(group!.querySelector('[title="ordinary_tool"]')).toBeNull();
    expect(container.querySelectorAll('[title="scheduler_list_jobs"]')).toHaveLength(1);
    group!.open = true;
    (group!.querySelector(".tool-header") as HTMLButtonElement).click();
    expect(group!.textContent).toContain("child result");
    dispose();
  });

  it.each([
    ["full", "live"], ["simple", "live"], ["full", "reconnect"], ["simple", "reconnect"],
  ] as const)("nests %s %s child calls with inspectable results", async (mode, source) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    let callbacks: SubscriptionCallbacks = {};
    subscribeToSessionMock.mockImplementation((_id, _key, next) => {
      callbacks = next;
      return () => {};
    });
    const { container, dispose } = renderView();
    await tick();
    await tick();
    if (source === "live") {
      callbacks.onToolCall?.("code-1", "codemode", {});
      callbacks.onToolCall?.("code-1/1", "scheduler_list_jobs", {}, "code-1");
      callbacks.onToolCall?.("code-1/1", "scheduler_list_jobs", {}, "code-1");
    } else {
      callbacks.onActiveTurn?.({ userText: null, userTimestamp: 1, startedAt: 1, thinking: "", text: "", toolCalls: [
        { id: "code-1", name: "codemode", arguments: {}, status: "running" },
        { id: "code-1/1", name: "scheduler_list_jobs", arguments: {}, parentToolCallId: "code-1", status: "done" },
      ] });
    }
    callbacks.onToolResult?.("code-1/1", "scheduler_list_jobs", "live child result", false, undefined, "code-1");
    await waitFor(() => expect(container.querySelector("button.activity-line")).not.toBeNull());
    (container.querySelector("button.activity-line") as HTMLButtonElement).click();
    const group = container.querySelector<HTMLDetailsElement>(".nested-tool-calls");
    expect(group).not.toBeNull();
    expect(group!.open).toBe(false);
    expect(group!.parentElement!.querySelector('[title="codemode"]')).not.toBeNull();
    expect(container.querySelectorAll('[title="scheduler_list_jobs"]')).toHaveLength(1);
    group!.open = true;
    (group!.querySelector(".tool-header") as HTMLButtonElement).click();
    expect(group!.textContent).toContain("live child result");
    dispose();
  });

  it.each([
    ["full", "reconnect"], ["simple", "reconnect"], ["full", "refresh"], ["simple", "refresh"],
  ] as const)("keeps completed %s child results on %s without another result event", async (mode, source) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    let callbacks: SubscriptionCallbacks = {};
    subscribeToSessionMock.mockImplementation((_id, _key, next) => {
      callbacks = next;
      return () => {};
    });
    const { container, dispose } = renderView();
    await tick();
    await tick();
    if (source === "refresh") {
      callbacks.onToolCall?.("code-1", "codemode", {});
      callbacks.onToolCall?.("code-1/1", "scheduler_list_jobs", {}, "code-1");
      callbacks.onToolResult?.("code-1/1", "scheduler_list_jobs", "completed child result", false, undefined, "code-1");
    }
    callbacks.onActiveTurn?.({ userText: null, userTimestamp: 1, startedAt: 1, thinking: "", text: "", toolCalls: [
      { id: "code-1", name: "codemode", arguments: {}, status: "running" },
      { id: "code-1/1", name: "scheduler_list_jobs", arguments: {}, parentToolCallId: "code-1", status: "done" },
    ], ...(source === "reconnect" ? { toolResults: [
      { id: "code-1/1", name: "scheduler_list_jobs", content: "completed child result", isError: false, parentToolCallId: "code-1" },
    ] } : {}) });
    (container.querySelector("button.activity-line") as HTMLButtonElement).click();
    const group = container.querySelector<HTMLDetailsElement>(".nested-tool-calls");
    expect(group).not.toBeNull();
    expect(group!.open).toBe(false);
    group!.open = true;
    (group!.querySelector(".tool-header") as HTMLButtonElement).click();
    expect(group!.textContent).toContain("completed child result");
    expect(container.querySelectorAll('[title="scheduler_list_jobs"]')).toHaveLength(1);
    dispose();
  });

  it("resets a subscribed failed turn and renders its persisted notice once", async () => {
    let subscription: { onText?: (text: string) => void; onError?: (text: string) => void; onHistoryUpdated?: () => void } = {};
    subscribeToSessionMock.mockImplementation((_agentId, _key, callbacks) => {
      subscription = callbacks;
      return () => {};
    });
    const { container, dispose } = renderView();
    await tick();
    subscription.onText?.("partial output");
    await tick();
    const text = "Le service IA est temporairement saturé. Merci de réessayer dans quelques minutes.";
    fetchFullHistoryMock.mockResolvedValue({
      messages: [{ role: "assistant", content: [{ type: "text", text }], timestamp: Date.now(), meta: { failure: { kind: "rate_limit" } } }],
      sessionId: "session-main", isStreaming: false, activeTurn: null,
    });
    subscription.onError?.("provider secret request-id");
    subscription.onHistoryUpdated?.();
    await waitFor(() => expect(container.textContent).toContain(text));
    expect(container.querySelectorAll(".system-message")).toHaveLength(1);
    expect(container.textContent).not.toContain("provider secret");
    expect(container.querySelector(".message.streaming")).toBeNull();
    dispose();
  });

  function pasteFiles(target: HTMLElement, files: File[]) {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { files, getData: () => "" } });
    target.dispatchEvent(event);
    return event;
  }

  it("attaches an image pasted in the composer", async () => {
    const { container, dispose } = renderView();
    await tick();
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    const event = pasteFiles(textarea, [new File(["png"], "image.png", { type: "image/png" })]);
    await tick();
    expect(event.defaultPrevented).toBe(true);
    expect(container.textContent).toContain("image.png");
    dispose();
  });

  it("rejects a pasted image over the upload limit with a clear error", async () => {
    const { container, dispose } = renderView();
    await tick();
    const big = new File(["png"], "image.png", { type: "image/png" });
    Object.defineProperty(big, "size", { value: 30 * 1024 * 1024 });
    pasteFiles(container.querySelector("textarea") as HTMLTextAreaElement, [big]);
    await tick();
    expect(container.textContent).toContain("image.png is too large (30.0 MB). The limit is 25 MB.");
    expect(container.querySelector("img.attachment-thumb")).toBeNull();
    dispose();
  });

  it("keeps the default paste for text", async () => {
    const { container, dispose } = renderView();
    await tick();
    const event = pasteFiles(container.querySelector("textarea") as HTMLTextAreaElement, []);
    expect(event.defaultPrevented).toBe(false);
    dispose();
  });

  it("reconciles a direct stream notice with persisted history without duplicates", async () => {
    let onError: ((text: string) => void) | undefined;
    streamMessageMock.mockImplementation((_agentId, _message, _key, _onText, _onDone, callback) => {
      onError = callback;
      return () => {};
    });
    const { container, dispose } = renderView();
    await tick();
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    textarea.value = "hello";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    (container.querySelector(".send-btn") as HTMLButtonElement).click();
    await tick();
    const text = "The AI service is temporarily rate-limited. Please try again in a few minutes.";
    fetchFullHistoryMock.mockResolvedValue({
      messages: [{ role: "assistant", content: [{ type: "text", text }], timestamp: Date.now(), meta: { failure: { kind: "rate_limit" } } }],
      sessionId: "session-main", isStreaming: false, activeTurn: null,
    });
    onError?.(text);
    await waitFor(() => expect(container.querySelector(".system-message")).not.toBeNull());
    expect(container.textContent?.split(text)).toHaveLength(2);
    expect(container.textContent).not.toContain("Error:");
    dispose();
  });

  it.each([false, true])("omits per-chat effort for an OAuth agent (Durable: %s)", async (durable) => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", authMode: "oauth", durable });
    const legacyHistory = { messages: [], sessionId: "session-main", isStreaming: false, activeTurn: null, thinkingLevel: "low" };
    fetchSimpleHistoryMock.mockResolvedValue(legacyHistory);
    fetchFullHistoryMock.mockResolvedValue(legacyHistory);
    const { container } = durable ? await renderDurableView() : renderView();
    await waitFor(() => expect(getByRole(container, "group", { name: "Orchard" })).toBeTruthy());
    expect(queryByRole(container, "combobox", { name: "Thinking level" })).toBeNull();
    expect(queryByRole(container, "button", { name: "More chat controls" })).toBeNull();

    fireEvent.input(getByRole(container, "textbox"), { target: { value: "/think high" } });
    const send = container.querySelector<HTMLButtonElement>(".send-btn")!;
    await waitFor(() => expect(send.disabled).toBe(false));
    send.click();
    await waitFor(() => expect(streamMessageMock).toHaveBeenCalledOnce());
    expect(streamMessageMock.mock.calls[0][1]).toBe("/think high");
    expect(streamMessageMock.mock.calls[0][7]).not.toHaveProperty("thinkLevel");
  });

  it("restores a refused Main draft and uploads the same file on retry", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const file = new File(["Orchard notes"], "orchard.txt", { type: "text/plain" });
    uploadFilesMock.mockResolvedValue([{ path: "/media/upload.txt", filename: file.name, mimeType: file.type }]);
    const { container, dispose } = await renderDurableView();
    try {
      await tick();
      const composer = getByRole(container, "textbox") as HTMLTextAreaElement;
      const send = () => container.querySelector<HTMLButtonElement>(".send-btn")!.click();
      const pendingFile = () => queryByRole(container, "button", { name: "Remove orchard.txt" });
      fireEvent.input(composer, { target: { value: "  Check the orchard.  " } });
      composer.dispatchEvent(createFileDragEvent("drop", [file]));
      expect(pendingFile()).not.toBeNull();
      send();
      await waitFor(() => expect(streamMessageMock).toHaveBeenCalledOnce());
      expect(composer.value).toBe("");
      expect(pendingFile()).toBeNull();

      const reason = "Attachment is missing or outside the inbound media directory.";
      streamMessageMock.mock.calls[0][5](reason, "send_rejected");
      expect(composer.value).toBe("  Check the orchard.  ");
      expect(pendingFile()).not.toBeNull();
      expect(container.querySelector(".upload-error")?.textContent).toBe(reason);

      send();
      await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(2));
      expect(uploadFilesMock).toHaveBeenNthCalledWith(2, [file], "agent-1");
      streamMessageMock.mock.calls[1][4]();
      expect(composer.value).toBe("");
      expect(pendingFile()).toBeNull();
    } finally {
      dispose();
    }
  });

  it.each([
    { reason: "Forbidden", code: "send_rejected", nextText: "Next draft", restored: true },
    { reason: "The provider failed after admission.", code: undefined, nextText: "", restored: false },
  ])("keeps the right composer state when Main reports $reason", async ({ reason, code, nextText, restored }) => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const file = new File(["Orchard inventory"], "inventory.txt", { type: "text/plain" });
    uploadFilesMock.mockResolvedValue([{ path: "/media/inventory.txt", filename: file.name, mimeType: file.type }]);
    const { container, dispose } = await renderDurableView();
    try {
      await tick();
      const composer = getByRole(container, "textbox") as HTMLTextAreaElement;
      const pendingFile = () => queryByRole(container, "button", { name: "Remove inventory.txt" });
      composer.dispatchEvent(createFileDragEvent("drop", [file]));
      container.querySelector<HTMLButtonElement>(".send-btn")!.click();
      await waitFor(() => expect(streamMessageMock).toHaveBeenCalledOnce());
      expect(streamMessageMock.mock.calls[0][1]).toBe("Attached file(s).");
      expect(queryByText(container, "Attached file(s).")).not.toBeNull();
      expect(pendingFile()).toBeNull();

      if (nextText) fireEvent.input(composer, { target: { value: nextText } });
      streamMessageMock.mock.calls[0][5](reason, code);
      expect(queryByText(container, "Attached file(s).")).toBeNull();
      expect(queryByRole(container, "status", { name: "Working" })).toBeNull();
      expect(composer.value).toBe(nextText);
      expect(!!pendingFile()).toBe(restored);
      expect(container.querySelector(".upload-error")?.textContent).toBe(reason);
    } finally {
      dispose();
    }
  });

  it("restores a refused Main attachment after a newer send in interrupt mode", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true, queueMode: "interrupt" });
    const file = new File(["Orchard notes"], "concurrent.txt", { type: "text/plain" });
    uploadFilesMock.mockResolvedValue([{ path: "/media/concurrent.txt", filename: file.name, mimeType: file.type }]);
    let rejectFirstSend: (() => void) | undefined;
    streamMessageMock.mockImplementationOnce((_id, _message, _key, _onText, _onDone, onError) => {
      rejectFirstSend = () => onError("Forbidden", "send_rejected");
      return () => { rejectFirstSend = undefined; };
    });
    const { container, dispose } = await renderDurableView();
    try {
      await tick();
      const composer = getByRole(container, "textbox") as HTMLTextAreaElement;
      fireEvent.input(composer, { target: { value: "First send" } });
      composer.dispatchEvent(createFileDragEvent("drop", [file]));
      fireEvent.keyDown(composer, { key: "Enter" });
      await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(1));
      fireEvent.input(composer, { target: { value: "Second send" } });
      fireEvent.keyDown(composer, { key: "Enter" });
      await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(2));

      expect(queryByText(container, "First send")).not.toBeNull();
      expect(queryByText(container, "Second send")).not.toBeNull();
      rejectFirstSend?.();
      expect(queryByText(container, "First send")).toBeNull();
      expect(queryByText(container, "Second send")).not.toBeNull();
      expect(composer.value).toBe("First send");
      expect(queryByRole(container, "button", { name: "Remove concurrent.txt" })).not.toBeNull();
      expect(container.querySelector(".upload-error")?.textContent).toBe("Forbidden");
    } finally {
      dispose();
    }
  });

  it("reconciles overlapping identical Main sends when the accepted send echoes first", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const socket = installFeedSocket();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(feedWindow([feedMessage(1)]))));
    const { container } = await renderDurableView();
    await waitFor(() => expect(queryByText(container, "Orchard request 1")).not.toBeNull());
    const composer = getByRole(container, "textbox") as HTMLTextAreaElement;
    const send = () => {
      fireEvent.input(composer, { target: { value: "Check the orchard." } });
      fireEvent.keyDown(composer, { key: "Enter" });
    };
    send();
    await waitFor(() => expect(composer.value).toBe(""));
    send();
    await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(2));
    socket().frame({
      type: "feed_snapshot", agentId: "agent-1", seq: 1, hasBefore: false,
      items: [feedMessage(1), { ...feedMessage(2), text: "Check the orchard." }], live: null,
    });
    expect(queryAllByText(container, "Check the orchard.")).toHaveLength(2);
    streamMessageMock.mock.calls[0][5]("First send was rejected.", "send_rejected");
    expect(queryAllByText(container, "Check the orchard.")).toHaveLength(1);
    expect(composer.value).toBe("Check the orchard.");
  });

  it("keeps a failed Durable Main turn visible after the chat reloads history", async () => {
    fetchFullHistoryMock.mockResolvedValue({ messages: [], sessionId: "durable-main" });
    const { container, dispose } = renderView();
    try {
      await tick();
      const composer = queryByRole(container, "textbox") as HTMLTextAreaElement;
      composer.value = "Check the greenhouse";
      composer.dispatchEvent(new Event("input", { bubbles: true }));
      (container.querySelector(".send-btn") as HTMLButtonElement).click();
      await waitFor(() => expect(streamMessageMock).toHaveBeenCalledOnce());

      const text = "The model provider is not configured for this agent.";
      fetchFullHistoryMock.mockResolvedValue({
        sessionId: "durable-main", isStreaming: false, activeTurn: null,
        messages: [
          { role: "user", content: [{ type: "text", text: "Check the greenhouse" }], timestamp: 1 },
          { role: "assistant", content: [{ type: "text", text }], timestamp: 2, meta: { stopReason: "error", failure: { kind: "provider_not_configured" } } },
        ],
      });
      streamMessageMock.mock.calls[0][5](text);
      expect(container.textContent).toContain(text);
      await tick();
      expect(container.textContent).toContain("Check the greenhouse");
      expect(queryAllByText(container, text)).toHaveLength(1);
      expect(container.querySelector(".system-message")?.textContent).toContain(text);
    } finally {
      dispose();
    }
  });

  it.each(["simple", "full"] as const)("shows the recovered tool warning between the tool activity and the next reply in %s view", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    const warning = "A tool was interrupted by a restart and may have partly run. Check its effects.";
    fetchFullHistoryMock.mockResolvedValue({
      sessionId: "durable-main", isStreaming: false, activeTurn: null,
      messages: [
        { role: "user", content: [{ type: "text", text: "Record the basil seedlings." }], timestamp: 1 },
        { role: "assistant", content: [{ type: "toolCall", id: "basil", name: "record_seedlings", arguments: { bed: "basil" } }], timestamp: 2 },
        { role: "toolResult", toolCallId: "basil", toolName: "record_seedlings", isError: true, content: [], timestamp: 3 },
        { role: "assistant", content: [{ type: "text", text: warning }], timestamp: 3, meta: { stopReason: "error", failure: { kind: "tool_interrupted" } } },
        { role: "assistant", content: [{ type: "text", text: "The greenhouse is accounted for." }], timestamp: 4 },
      ],
    });
    const { container, dispose } = renderView();
    try {
      const notices = () => queryAllByRole(container, "status").filter((notice) => notice.textContent?.includes(warning));
      await waitFor(() => expect(notices()).toHaveLength(1));
      expect(notices()[0].textContent).not.toContain("unknown");
      expect(queryAllByText(container, warning)).toHaveLength(1);
      expect(container.textContent).toMatch(/Record the basil seedlings\.[\s\S]*Check its effects\.[\s\S]*The greenhouse is accounted for\./);
    } finally {
      dispose();
    }
  });

  it("passes the project query to the first run", async () => {
    routeState.project = "project-1";
    const { container, dispose } = renderView();
    await tick();
    await tick();
    const textarea = container.querySelector("textarea")!;
    textarea.value = "Hello project";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    const button = container.querySelector<HTMLButtonElement>(".send-btn")!;
    await waitFor(() => expect(button.disabled).toBe(false));
    button.click();
    await tick();
    expect(streamMessageMock.mock.calls[0]?.[7]).toMatchObject({ projectId: "project-1" });
    dispose();
  });

  it("prefills the composer when a starting suggestion is clicked", async () => {
    fetchAgentSuggestionsMock.mockResolvedValue([
      { title: "Plan work", prompt: "Plan this work" },
    ]);
    const { container, dispose } = renderView();

    await waitFor(() =>
      expect(container.querySelector(".suggestion-card")).not.toBeNull()
    );
    (container.querySelector(".suggestion-card") as HTMLButtonElement).click();

    expect(
      (container.querySelector("textarea") as HTMLTextAreaElement).value
    ).toBe("Plan this work");
    expect(streamMessageMock).not.toHaveBeenCalled();
    dispose();
  });

  it("does not render generic progress text during a stream", async () => {
    let onProgress: ((progress: { label: string }) => void) | undefined;
    streamMessageMock.mockImplementation((...args: unknown[]) => {
      onProgress = (args[6] as { onProgress?: typeof onProgress }).onProgress;
      return () => {};
    });
    const { container, dispose } = renderView();
    await tick();
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    textarea.value = "hello";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    (container.querySelector(".send-btn") as HTMLButtonElement).click();
    await tick();
    onProgress?.({ label: "Progress updated." });
    await tick();
    expect(container.textContent).not.toContain("Progress updated.");
    dispose();
  });

  it("shows the hero with a one-liner and a note when no suggestions exist", async () => {
    fetchAgentSuggestionsMock.mockResolvedValue([]);
    const { container, dispose } = renderView();

    await waitFor(() =>
      expect(container.querySelector(".chat-view")?.classList).toContain(
        "hero-mode"
      )
    );
    expect(container.querySelector(".hero-avatar")).not.toBeNull();
    expect(
      container.querySelector(".hero-no-suggestions")?.textContent
    ).toContain("No prompt suggestions");
    expect(container.querySelector(".suggestion-card")).toBeNull();
    dispose();
  });

  it("shows the default avatar of an agent with no avatar in both the header and the hero", async () => {
    fetchAgentSuggestionsMock.mockResolvedValue([]);
    const { container, dispose } = renderView();
    await waitFor(() => expect(queryByRole(container, "button", { name: "More" })).not.toBeNull());
    // The header and the hero each show one image of the same agent.
    await waitFor(() => expect(defaultAvatarSources(container)).toEqual([defaultAvatarUrl("agent-1"), defaultAvatarUrl("agent-1")]));
    dispose();
  });

  it("keeps the empty-chat avatar out while a saved linked thread loads its messages", async () => {
    await seedDurableMode(true);
    const linkedId = "cedar@desk";
    const pending = Promise.withResolvers<Response>();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.startsWith("/api/agents/cedar%40desk/feed?")) return pending.promise;
      if (path.endsWith("/threads")) return Response.json([{ id: "glaze", title: "Glaze", closed: false, generation: 1 }]);
      if (path.endsWith("/relay/device-links")) return Response.json([]);
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);
    fetchAgentMock.mockImplementation(async (id: string) => id === linkedId
      ? { id, name: "Cedar", avatar: "/cedar.webp", gateway: "desk", durable: true }
      : { id, name: "Agent", avatar: "/agent.webp" });

    const { container } = renderView();
    const transcript = () => getByRole(container, "region", { name: "Chat transcript" });
    await waitFor(() => expect(queryByRole(transcript(), "img", { name: "Agent" })).not.toBeNull());
    routeState.thread = "glaze";
    setRouteVersion((version) => version + 1);
    routeState.agentId = linkedId;
    setRouteAgentVersion((version) => version + 1);

    await waitFor(() => expect(getByRole(container, "tab", { name: "Glaze" }).getAttribute("aria-selected")).toBe("true"));
    expect(queryByRole(transcript(), "img", { name: "Cedar" })).toBeNull();
    pending.resolve(Response.json(feedWindow([feedMessage(1)])));
    await waitFor(() => expect(queryByText(transcript(), "Orchard request 1")).not.toBeNull());
    expect(queryByRole(transcript(), "img", { name: "Cedar" })).toBeNull();
  });

  it("refreshes suggestions for a new session with the same agent", async () => {
    fetchAgentSuggestionsMock
      .mockResolvedValueOnce([{ title: "First", prompt: "First prompt" }])
      .mockResolvedValueOnce([{ title: "Updated", prompt: "Updated prompt" }])
      .mockImplementation(async () => { console.log("DBG callN"); return []; });
    const { container, dispose } = renderView();

    await waitFor(() => expect(container.textContent).toContain("First"));
    routeState.session = "new-session";
    setRouteVersion((version) => version + 1);

    await waitFor(() => expect(container.textContent).toContain("Updated"));
    expect(fetchAgentSuggestionsMock).toHaveBeenCalledTimes(2);
    dispose();
  });

  it("keeps a direct stream scoped when switching conversations", async () => {
    let onText: ((chunk: string) => void) | undefined;
    let onDone: (() => void) | undefined;
    let onError: ((error: string) => void) | undefined;
    let callbacks:
      | {
          onThinking?: (chunk: string) => void;
          onToolCall?: (id: string, name: string, args: unknown) => void;
        }
      | undefined;
    const detach = vi.fn();
    const sessionSubscriptions = new Map<
      string | undefined,
      { onText?: (chunk: string) => void; onHistoryUpdated?: () => void }
    >();
    let sessionALoads = 0;

    routeState.session = "session-a";
    fetchFullHistoryMock.mockImplementation(
      async (_agentId: string, _key: string, sessionId?: string) => {
        if (sessionId === "session-b") {
          return {
            messages: [
              {
                role: "assistant" as const,
                content: [{ type: "text" as const, text: "B history" }],
                timestamp: 20,
              },
            ],
            sessionId,
            isStreaming: false,
            activeTurn: null,
          };
        }
        sessionALoads += 1;
        if (sessionALoads > 2) {
          return {
            messages: [
              {
                role: "assistant" as const,
                content: [{ type: "text" as const, text: "A final reply" }],
                timestamp: 30,
              },
            ],
            sessionId: "session-a",
            isStreaming: false,
            activeTurn: null,
          };
        }
        return {
          messages: [],
          sessionId: "session-a",
          isStreaming: sessionALoads > 1,
          activeTurn:
            sessionALoads > 1
              ? {
                  userText: "hello A",
                  userTimestamp: 10,
                  startedAt: 11,
                  thinking: "rehydrated thinking",
                  text: "rehydrated A",
                  toolCalls: [],
                }
              : null,
        };
      }
    );
    streamMessageMock.mockImplementation(
      (
        _agentId: string,
        _message: string,
        _sessionKey: string,
        nextOnText: (chunk: string) => void,
        nextOnDone: () => void,
        nextOnError: (error: string) => void,
        nextCallbacks?: typeof callbacks
      ) => {
        onText = nextOnText;
        onDone = nextOnDone;
        onError = nextOnError;
        callbacks = nextCallbacks;
        return detach;
      }
    );
    subscribeToSessionMock.mockImplementation(
      (
        _agentId: string,
        _key: string,
        subscriptionCallbacks,
        sessionId?: string
      ) => {
        sessionSubscriptions.set(sessionId, subscriptionCallbacks);
        return vi.fn();
      }
    );

    const { container, dispose } = renderView();
    await waitFor(() =>
      expect(container.querySelector("textarea")).not.toBeNull()
    );
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    textarea.value = "hello A";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    (container.querySelector(".send-btn") as HTMLButtonElement).click();
    await tick();
    onText?.("A live text");
    await waitFor(() => expect(container.textContent).toContain("A live text"));

    routeState.session = "session-b";
    setRouteVersion((version) => version + 1);
    await waitFor(() => expect(container.textContent).toContain("B history"));
    expect(detach).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain("A live text");

    onText?.("foreign text");
    callbacks?.onThinking?.("foreign thinking");
    callbacks?.onToolCall?.("tool-a", "foreign-tool", {});
    onError?.("foreign error");
    onDone?.();
    sessionSubscriptions.get("session-a")?.onText?.("foreign subscription");
    sessionSubscriptions.get("session-a")?.onHistoryUpdated?.();
    await tick();
    expect(container.textContent).toContain("B history");
    expect(container.textContent).not.toContain("foreign");

    routeState.session = "session-a";
    setRouteVersion((version) => version + 1);
    await waitFor(() =>
      expect(container.textContent).toContain("rehydrated A")
    );
    expect(container.textContent).not.toContain("B history");

    sessionSubscriptions.get("session-a")?.onHistoryUpdated?.();
    await waitFor(() => expect(container.textContent).toContain("A final reply"));
    routeState.session = "session-b";
    setRouteVersion((version) => version + 1);
    await waitFor(() => expect(container.textContent).toContain("B history"));
    expect(container.textContent).not.toContain("A final reply");
    dispose();
  });

  it("renders thinking traces in simple history", async () => {
    fetchFullHistoryMock.mockResolvedValue({
      messages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "private chain summary" },
            { type: "text", text: "final answer" },
          ],
          timestamp: 123,
        },
      ],
      isStreaming: false,
      activeTurn: null,
    });

    const { container, dispose } = renderView();
    await tick();
    await tick();

    expect(container.textContent).toContain("Worked");
    expect(container.textContent).toContain("final answer");

    const groupToggle = container.querySelector(".activity-group-header");
    if (!(groupToggle instanceof HTMLButtonElement))
      throw new Error("Expected activity group toggle");
    groupToggle.click();
    await tick();
    const thinkingToggle = container.querySelector("button.activity-line");
    if (!(thinkingToggle instanceof HTMLButtonElement))
      throw new Error("Expected thinking toggle");
    thinkingToggle.click();
    await tick();

    expect(container.textContent).toContain("private chain summary");

    dispose();
  });

  it("groups full-history activity across assistant and tool-result messages", async () => {
    setDetailLevel("full");
    fetchFullHistoryMock.mockResolvedValue({
      messages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "first thought" },
            { type: "toolCall", id: "tool-a", name: "bash", arguments: {} },
          ],
          timestamp: 100,
        },
        {
          role: "toolResult",
          toolCallId: "tool-a",
          toolName: "bash",
          content: [{ type: "text", text: "A result" }],
          isError: false,
          timestamp: 110,
        },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "second thought" },
            { type: "toolCall", id: "tool-b", name: "read", arguments: {} },
            { type: "text", text: "answer" },
          ],
          timestamp: 120,
        },
        {
          role: "user",
          content: [{ type: "text", text: "next turn" }],
          timestamp: 130,
        },
      ],
      isStreaming: false,
      activeTurn: null,
    });

    const { container, dispose } = renderView();
    await waitFor(() => expect(container.textContent).toContain("next turn"));

    expect(container.querySelectorAll(".activity-group")).toHaveLength(1);
    expect(
      container.querySelector(".activity-group-header")?.textContent
    ).toContain("2 tool calls");
    expect((container.textContent ?? "").indexOf("2 tool calls")).toBeLessThan(
      (container.textContent ?? "").indexOf("answer")
    );
    expect((container.textContent ?? "").indexOf("answer")).toBeLessThan(
      (container.textContent ?? "").indexOf("next turn")
    );
    dispose();
  });

  describe("tool run sections", () => {
    const history = (calls: { name: string; arguments: unknown }[]) => ({
      messages: [
        {
          role: "assistant",
          content: [
            ...calls.map((c, i) => ({
              type: "toolCall",
              id: `t${i}`,
              name: c.name,
              arguments: c.arguments,
            })),
            { type: "text", text: "done" },
          ],
          timestamp: 100,
        },
        ...calls.map((c, i) => ({
          role: "toolResult",
          toolCallId: `t${i}`,
          toolName: c.name,
          content: [{ type: "text", text: `out-${i}` }],
          isError: false,
          timestamp: 110,
        })),
      ],
      isStreaming: false,
      activeTurn: null,
    });
    const open = async (
      calls: { name: string; arguments: unknown }[],
      view: "simple" | "full" = "simple"
    ) => {
      setDetailLevel(view === "full" ? "full" : "simple");
      fetchFullHistoryMock.mockResolvedValue(history(calls));
      const r = renderView();
      await waitFor(() => expect(r.container.textContent).toContain("done"));
      return r;
    };
    const click = async (el: Element | null) => {
      if (!(el instanceof HTMLButtonElement)) throw new Error("no button");
      el.click();
      await tick();
    };

    it.each([
      [[{ name: "bash", arguments: { command: "ls" } }], "Ran commands"],
      [[{ name: "read", arguments: {} }], "Called tools"],
      [
        [
          { name: "bash", arguments: { command: "ls" } },
          { name: "read", arguments: {} },
        ],
        "Ran commands, called tools",
      ],
    ])("labels section %#", async (calls, label) => {
      const { container, dispose } = await open(calls);
      await click(container.querySelector(".activity-group-header"));
      const line = container.querySelector("button.activity-line");
      expect(line?.textContent).toBe(label);
      expect(container.querySelector(".activity-tool-run")).toBeNull();
      dispose();
    });

    it("expands to show calls with command in code", async () => {
      const { container, dispose } = await open([
        { name: "bash", arguments: { command: "ls -la" } },
      ]);
      await click(container.querySelector(".activity-group-header"));
      await click(container.querySelector("button.activity-line"));
      const code = container.querySelector(".activity-tool-run code");
      expect(code?.textContent).toBe("ls -la");
      expect(container.querySelector(".activity-tool-run")?.textContent).toContain(
        "Ran ls -la"
      );
      dispose();
    });

    it("renders full-view bash output in a code block", async () => {
      const { container, dispose } = await open(
        [{ name: "bash", arguments: { command: "ls" } }],
        "full"
      );
      await click(container.querySelector(".activity-group-header"));
      await click(container.querySelector("button.activity-line"));
      await click(container.querySelector(".tool-header"));
      const block = container.querySelector("pre.tool-terminal");
      expect(block?.textContent).toContain("$ ls");
      expect(block?.textContent).toContain("out-0");
      dispose();
    });
  });

  it("hides the context ring without usage data", async () => {
    const { container } = renderView();
    await tick();
    await tick();
    expect(queryByRole(container, "button", { name: /tokens, \d+%/ })).toBeNull();
  });

  it.each(["simple", "full"])("shows measured zero context usage in %s view", async (view) => {
    setDetailLevel(view === "full" ? "full" : "simple");
    fetchFullHistoryMock.mockResolvedValue({
      messages: [],
      activeContextUsage: { inputTokens: 0, model: "gpt-5.2" },
      isStreaming: false,
      activeTurn: null,
    });
    const { container } = renderView();
    await waitFor(() => expect(getByRole(container, "button", { name: "0 / 128,000 tokens, 0%" })).toBeTruthy());
  });

  it("shows cached input tokens in full model metadata", async () => {
    setDetailLevel("full");
    fetchFullHistoryMock.mockResolvedValue({
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "answer" }],
          timestamp: 123,
          meta: {
            model: "gpt-5",
            usage: {
              input: 1023,
              output: 8,
              cacheRead: 3456,
              cacheWrite: 0,
              totalTokens: 4487,
            },
          },
        },
      ],
      isStreaming: false,
      activeTurn: null,
    });

    const { container, dispose } = renderView();
    await tick();
    await tick();

    expect(container.querySelector(".model-meta")?.textContent).toContain(
      "1023+3456 cache→8 tok"
    );

    dispose();
  });

  it("shows raw NO_REPLY in full view", async () => {
    setDetailLevel("full");
    fetchFullHistoryMock.mockResolvedValue({
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "**NO_REPLY**" }],
          timestamp: 123,
        },
      ],
      isStreaming: false,
      activeTurn: null,
    });

    const { container, dispose } = renderView();
    await tick();
    await tick();

    expect(container.textContent).toContain("NO_REPLY");

    dispose();
  });

  it("hides a no-reply assistant turn in simple view", async () => {
    setDetailLevel("simple");
    fetchFullHistoryMock.mockResolvedValue({
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "**NO_REPLY**" }],
          timestamp: 123,
        },
      ],
      isStreaming: false,
      activeTurn: null,
    });

    const { container, dispose } = renderView();
    await tick();
    await tick();

    expect(container.querySelector(".message.assistant")).toBeNull();
    expect(container.textContent).not.toContain("NO_REPLY");

    dispose();
  });

  it("keeps Simple with a saved Full preference for members", async () => {
    setDetailLevel("full");
    const nonAdmin = { multiUser: true, user: { id: "user-1", role: "user" } };
    fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: ["agent-1"], ...nonAdmin });
    setCapabilitiesForTests(nonAdmin);
    fetchFullHistoryMock.mockResolvedValue({
      messages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "simple trace" },
            { type: "text", text: "simple answer" },
          ],
          timestamp: 123,
        },
      ],
      isStreaming: false,
      activeTurn: null,
    });

    const { container, dispose } = renderView();
    await tick();
    await tick();

    expect(queryByRole(container, "button", { name: /^(Simple|Full)$/ })).toBeNull();
    expect(container.textContent).toContain("simple answer");
    expect(container.querySelector(".full-message")).toBeNull();

    dispose();
  });

  it("keeps streamed assistant text visible after Stop aborts the run", async () => {
    let onText: ((chunk: string) => void) | undefined;
    let onDone: (() => void) | undefined;
    const cleanupSpy = vi.fn();
    streamMessageMock.mockImplementation(
      (
        _agentId: string,
        _message: string,
        _sessionKey: string,
        nextOnText: (chunk: string) => void,
        nextOnDone: () => void
      ) => {
        onText = nextOnText;
        onDone = nextOnDone;
        return cleanupSpy;
      }
    );

    const { container, dispose } = renderView();
    await tick();
    await tick();

    const textarea = container.querySelector("textarea");
    if (!(textarea instanceof HTMLTextAreaElement)) {
      throw new Error("Expected chat textarea");
    }
    textarea.value = "hello";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();

    const sendBtn = container.querySelector(".send-btn");
    if (!(sendBtn instanceof HTMLButtonElement)) {
      throw new Error("Expected send button");
    }
    await waitFor(() => expect(sendBtn.disabled).toBe(false));
    sendBtn.click();
    await tick();

    onText?.("partial answer");
    await tick();

    const stopBtn = container.querySelector(".stop-btn");
    if (!(stopBtn instanceof HTMLButtonElement)) {
      throw new Error("Expected stop button");
    }
    stopBtn.click();
    await tick();

    expect(postAbortMock).toHaveBeenCalledWith("agent-1", "main");
    expect(cleanupSpy).not.toHaveBeenCalled();

    onDone?.();
    await tick();

    expect(container.textContent).toContain("partial answer");
    expect(container.textContent).toContain("Interrupted");

    dispose();
  });

  it.each([true, false])("offers Webhooks in classic chat only when enabled (%s)", async (enabled) => {
    const caps = { version: 2, agents: ["agent-1"], multiUser: false, extensions: { webhooks: enabled } };
    setCapabilitiesForTests(caps);
    fetchCapabilitiesMock.mockResolvedValue(caps);
    const hook = {
      name: "triage", enabled: false, pendingApproval: true, credentialMode: "team",
      url: "https://studio-mac.example.test/hooks/agent-1/triage",
    };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/agents/agent-1/webhooks") return Response.json([hook]);
      if (path === "/api/agents/agent-1/webhooks/triage" && init?.method === "PATCH") {
        return Response.json({ ...hook, enabled: true, pendingApproval: false });
      }
      return Response.json([]);
    }));

    const { container, dispose } = renderView(() => false);
    try {
      await waitFor(() => getByRole(container, "button", { name: /Extensions/ }));
      if (!enabled) {
        expect(queryByRole(container, "button", { name: /^Webhooks/ })).toBeNull();
        return;
      }
      const button = await within(container).findByRole("button", { name: "Webhooks, needs attention" });
      button.click();
      const panel = getByRole(container, "region", { name: "Webhooks" });
      expect(button.getAttribute("aria-pressed")).toBe("true");
      const toggle = await within(panel).findByRole("switch", { name: "Enable triage webhook" });
      getByRole(panel, "button", { name: "More actions for triage" }).click();
      fireEvent.keyDown(getByRole(panel, "menuitem", { name: "Delete…" }), { key: "Escape" });
      expect(queryByRole(panel, "menu")).toBeNull();
      expect(button.getAttribute("aria-pressed")).toBe("true");

      toggle.click();
      await waitFor(() => getByRole(container, "button", { name: "Webhooks" }));
      getByRole(panel, "button", { name: "Add webhook" }).click();
      const form = getByRole(document.body, "dialog", { name: "Add webhook" });
      fireEvent.input(getByRole(form, "textbox", { name: "Name" }), { target: { value: "draft" } });
      fireEvent.keyDown(getByRole(form, "textbox", { name: "Name" }), { key: ".", metaKey: true });
      const discard = getByRole(document.body, "alertdialog", { name: "Discard unsaved changes?" });
      getByRole(discard, "button", { name: "Keep editing" }).click();
      expect((getByRole(form, "textbox", { name: "Name" }) as HTMLInputElement).value).toBe("draft");
      getByRole(form, "button", { name: "Cancel" }).click();

      button.click();
      expect(queryByRole(container, "region", { name: "Webhooks" })).toBeNull();
    } finally {
      dispose();
    }
  });

  it("refreshes Webhooks after a Durable run, including the open list", async () => {
    await seedDurableMode(true);
    const caps = { version: 2, agents: ["agent-1"], multiUser: false, extensions: { webhooks: true } };
    setCapabilitiesForTests(caps);
    fetchCapabilitiesMock.mockResolvedValue(caps);
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Cedar", durable: true });
    const waiting = (name: string) => ({
      name, enabled: false, pendingApproval: true, credentialMode: "team",
      url: `https://studio-mac.example.test/hooks/agent-1/${name}`,
    });
    let items: ReturnType<typeof waiting>[] = [];
    let running = false;
    let reads = 0;
    let holdRead = false;
    let finishRead: (() => void) | undefined;
    let finishWrite: (() => void) | undefined;
    let holdWrite = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/me/agent-activity") {
        return Response.json({ agents: { "agent-1": { running, lastResponseAt: 1, excerpt: "", unread: false } } });
      }
      if (path === "/api/agents/agent-1/webhooks") {
        reads++;
        const response = Response.json(items);
        if (!holdRead) return response;
        holdRead = false;
        return new Promise<Response>((resolve) => { finishRead = () => resolve(response); });
      }
      if (path.startsWith("/api/agents/agent-1/webhooks/") && init?.method === "PATCH") {
        const name = path.split("/").at(-1)!;
        const updated = { ...waiting(name), enabled: true, pendingApproval: false };
        const apply = () => {
          items = items.map((item) => item.name === name ? updated : item);
          return Response.json(updated);
        };
        if (holdWrite) return new Promise<Response>((resolve) => { finishWrite = () => resolve(apply()); });
        return apply();
      }
      if (path.includes("/feed?")) return Response.json(feedWindow([feedMessage(1)]));
      return Response.json([]);
    }));

    const activity = startAgentActivity(() => {});
    const { container, dispose } = renderView(() => false);
    try {
      await waitFor(() => expect(reads).toBe(1));
      running = true;
      await activity.refresh();
      await waitFor(() => expect(getByText(container, "Cedar is working")).toBeTruthy());
      items = [waiting("triage")];
      running = false;
      await activity.refresh();
      const button = await within(container).findByRole("button", { name: "Webhooks, needs attention" });
      expect(reads).toBe(2);

      button.click();
      const panel = getByRole(container, "region", { name: "Webhooks" });
      await within(panel).findByRole("button", { name: "triage" });
      expect(reads).toBe(3);
      getByRole(panel, "button", { name: "Add webhook" }).click();
      const form = getByRole(document.body, "dialog", { name: "Add webhook" });
      const name = getByRole(form, "textbox", { name: "Name" }) as HTMLInputElement;
      fireEvent.input(name, { target: { value: "draft" } });

      running = true;
      await activity.refresh();
      await waitFor(() => expect(getByText(container, "Cedar is working")).toBeTruthy());
      items = [...items, waiting("report")];
      running = false;
      await activity.refresh();
      await within(panel).findByRole("button", { name: "report" });
      expect(reads).toBe(4);
      expect(name.value).toBe("draft");
      expect(name.isConnected).toBe(true);
      getByRole(form, "button", { name: "Cancel" }).click();

      // The GET captures its list before the user approves an unrelated webhook.
      running = true;
      await activity.refresh();
      await waitFor(() => expect(getByText(container, "Cedar is working")).toBeTruthy());
      items = [...items, waiting("ledger")];
      holdRead = true;
      running = false;
      await activity.refresh();
      await waitFor(() => expect(finishRead).toBeTypeOf("function"));
      getByRole(panel, "switch", { name: "Enable triage webhook" }).click();
      await within(panel).findByRole("textbox", { name: "Webhook URL for triage" });
      finishRead!();
      await within(panel).findByRole("button", { name: "ledger" });
      expect(getByRole(panel, "switch", { name: "Enable triage webhook" }).getAttribute("aria-checked")).toBe("true");

      for (const name of ["report", "ledger"]) {
        getByRole(panel, "switch", { name: `Enable ${name} webhook` }).click();
        await within(panel).findByRole("textbox", { name: `Webhook URL for ${name}` });
      }
      const clearButton = getByRole(container, "button", { name: "Webhooks" });
      running = true;
      await activity.refresh();
      await waitFor(() => expect(getByText(container, "Cedar is working")).toBeTruthy());
      finishRead = undefined;
      holdRead = true;
      items = [...items, waiting("digest")];
      running = false;
      await activity.refresh();
      await waitFor(() => expect(finishRead).toBeTypeOf("function"));
      clearButton.click();
      expect(queryByRole(container, "region", { name: "Webhooks" })).toBeNull();
      finishRead!();
      const attentionButton = await within(container).findByRole("button", { name: "Webhooks, needs attention" });

      attentionButton.click();
      const reopened = getByRole(container, "region", { name: "Webhooks" });
      holdWrite = true;
      (await within(reopened).findByRole("switch", { name: "Enable digest webhook" })).click();
      await waitFor(() => expect(finishWrite).toBeTypeOf("function"));
      attentionButton.click();
      finishWrite!();
      await within(container).findByRole("button", { name: "Webhooks" });
      expect(queryByRole(container, "region", { name: "Webhooks" })).toBeNull();
    } finally {
      dispose();
      activity.stop();
    }
  });

  it("opens and closes Jobs in a classic chat with the scheduler enabled", async () => {
    const caps = { version: 2, agents: ["agent-1"], multiUser: false, extensions: { scheduler: true } };
    setCapabilitiesForTests(caps);
    fetchCapabilitiesMock.mockResolvedValue(caps);
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith("/api/schedules?agent=")) return Response.json([{
        id: "bank", name: "Bank sync", schedule: { cron: "0 7 * * 1,4" }, payload: {},
        state: { lastStatus: "error", nextRunAtMs: Date.now() + 86_400_000 },
      }]);
      return Response.json({});
    }));
    const { container, dispose } = renderView();
    try {
      const jobs = await within(container).findByRole("button", { name: /^Jobs/ });
      jobs.click();
      const panel = getByRole(container, "region", { name: "Jobs" });
      await within(panel).findByText("Bank sync");
      expect(jobs.getAttribute("aria-pressed")).toBe("true");
      expect(getByText(panel, "1 job")).toBeTruthy();
      expect(getByText(panel, "Bank sync")).toBeTruthy();
      expect(getByText(panel, /Monday and Thursday at .* · next /)).toBeTruthy();
      expect(getByRole(panel, "button", { name: "Run Bank sync now" })).toBeTruthy();
      fireEvent.click(getByRole(panel, "button", { name: "New job" }));
      fireEvent.input(within(panel).getByLabelText("Prompt"), { target: { value: "Prepare a brief" } });
      fireEvent.click(getByRole(panel, "button", { name: "Close panel" }));
      const discard = await within(document.body).findByRole("alertdialog", { name: "Discard unsaved changes?" });
      fireEvent.click(getByRole(discard, "button", { name: "Keep editing" }));
      expect(within(panel).getByLabelText<HTMLTextAreaElement>("Prompt").value).toBe("Prepare a brief");
      fireEvent.click(getByRole(panel, "button", { name: "Cancel" }));
      await waitFor(() => expect(document.activeElement).toBe(within(panel).getByRole("button", { name: "New job" })));
      jobs.click();
      expect(queryByRole(container, "region", { name: "Jobs" })).toBeNull();
      expect(getByRole(container, "button", { name: "Jobs, needs attention" })).toBeTruthy();
    } finally {
      dispose();
    }
  });

  it("creates and runs a job through the linked gateway from agent chat", async () => {
    const agentId = "ledger@desk";
    const prefix = "/api/relay/gateways/desk/api";
    const job = { id: "brief", name: "Sample brief", schedule: { cron: "0 9 * * *" }, payload: {} };
    routeState.agentId = agentId;
    fetchAgentMock.mockResolvedValue({ id: agentId, name: "Ledger", gateway: "desk" });
    let exists = false;
    const fetchFixture = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === prefix + "/capabilities") {
        return Response.json({ version: 2, agents: ["ledger"], multiUser: false, extensions: { scheduler: true } });
      }
      if (url === "/api/relay/device-links") return Response.json([]);
      if (url === prefix + "/schedules" && init?.method === "POST") {
        exists = true;
        return Response.json(job, { status: 201 });
      }
      if (url === prefix + "/schedules/ledger%40desk/brief/run" && init?.method === "POST") {
        return Response.json({ status: "accepted" }, { status: 202 });
      }
      if (url === prefix + "/schedules?agent=ledger%40desk") return Response.json(exists ? [job] : []);
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchFixture);
    const { container, dispose } = renderView();
    try {
      fireEvent.click(await within(container).findByRole("button", { name: "Jobs" }));
      const panel = within(getByRole(container, "region", { name: "Jobs" }));
      fireEvent.click(panel.getByRole("button", { name: "New job" }));
      fireEvent.input(panel.getByLabelText("Name"), { target: { value: "Sample brief" } });
      fireEvent.input(panel.getByLabelText("Prompt"), { target: { value: "Summarize updates" } });
      fireEvent.click(panel.getByRole("button", { name: "Create job" }));
      fireEvent.click(await panel.findByRole("button", { name: "Run Sample brief now" }));
      await panel.findByText("Started Sample brief.");
      const posts = fetchFixture.mock.calls.filter(([, init]) => init?.method === "POST");
      expect(posts.map(([path]) => path)).toEqual([
        prefix + "/schedules", prefix + "/schedules/ledger%40desk/brief/run",
      ]);
      expect(JSON.parse(String(posts[0]?.[1]?.body)).agentId).toBe(agentId);
    } finally {
      dispose();
    }
  });

  it("settles a Durable job event after the ledger has caught up with the scheduler", async () => {
    const caps = { version: 2, agents: ["agent-1"], multiUser: false, extensions: { scheduler: true }, enableCronMonitoring: true };
    setCapabilitiesForTests(caps);
    fetchCapabilitiesMock.mockResolvedValue(caps);
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Ledger", durable: true });
    const socket = installFeedSocket();
    const seen: string[] = [];
    let phase = "before";
    const startedAt = "2025-12-01T07:00:00Z";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/schedules?agent=")) {
        seen.push("jobs:" + phase);
        return Response.json([{ id: "bank", name: "Bank sync", schedule: { cron: "0 7 * * 1,4" }, payload: {},
          state: phase === "running" ? { runningForMs: 200 } : phase === "quiet" ? { lastStatus: "ok" } : {} }]);
      }
      if (url === "/api/schedules/agent-1/bank/runs") {
        seen.push("runs:" + phase);
        return Response.json({ runs: phase === "before" ? [] : [{
          id: "run", startedAt, status: phase === "saved" || phase === "quiet" ? "error" : "running", error: "Bank unavailable",
        }] });
      }
      if (url.includes("/feed?")) return Response.json(feedWindow([feedMessage(1)]));
      return Response.json({});
    }));
    const { container, dispose } = await renderDurableView();
    try {
      await waitFor(() => expect(seen).toContain("runs:before"));
      expect(getByRole(container, "button", { name: "Jobs" })).toBeTruthy();
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      phase = "running";
      socket().frame({ type: "feed_snapshot", agentId: "agent-1", seq: 1, hasBefore: false, live: null, items: [{
        id: "digest", role: "event", kind: "background", surface: "job", name: "Bank sync",
        text: "Sample bank check", timestamp: 1, status: "done", run: "job:bank:one",
      }] });
      await waitFor(() => expect(seen).toContain("runs:running"));
      phase = "gap";
      await vi.advanceTimersByTimeAsync(2_000);
      expect(seen).toContain("runs:gap");
      expect(queryByRole(container, "button", { name: "Jobs, needs attention" })).toBeNull();
      phase = "saved";
      await vi.advanceTimersByTimeAsync(2_000);
      const button = getByRole(container, "button", { name: "Jobs, needs attention" });
      expect(queryByRole(container, "region", { name: "Jobs" })).toBeNull();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(seen.filter((read) => read === "runs:saved")).toHaveLength(1);
      button.click();
      await waitFor(() => expect(queryByText(container, "Bank unavailable")).toBeTruthy());
      // The scheduler remembers a later quiet success that has no saved run.
      phase = "quiet";
      socket().frame({ type: "feed_delta", agentId: "agent-1", seq: 2, hasBefore: false, live: null, upsert: [{
        id: "quiet", role: "event", kind: "background", surface: "job", name: "Bank sync",
        text: "Sample bank check", timestamp: 2, status: "done", run: "job:bank:two",
      }] });
      await waitFor(() => expect(queryByRole(container, "button", { name: "Jobs" })).toBeTruthy());
      expect(queryByText(container, "Bank unavailable")).toBeTruthy();
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it.each([
    { agentId: "cedar", gateway: undefined, enabled: true, durable: true, shell: true, phone: false },
    { agentId: "cedar@desk", gateway: "desk", enabled: true, durable: true, shell: true, phone: false },
    { agentId: "cedar@desk", gateway: "desk", enabled: false, durable: true, shell: false, phone: false },
    { agentId: "cedar@desk", gateway: "desk", enabled: true, durable: undefined, shell: false, phone: false },
    { agentId: "cedar@desk", gateway: "desk", enabled: true, durable: true, shell: true, phone: true },
    { agentId: "cedar", gateway: undefined, enabled: false, durable: true, shell: false, phone: true },
  ])(
    "shows the expected shell for $agentId (device enabled=$enabled, agent durable=$durable, phone=$phone)",
    async ({ agentId, gateway, enabled, durable, shell, phone }) => {
      if (phone) {
        vi.stubGlobal("matchMedia", (query: string) => Object.assign(new EventTarget(), {
          matches: query === "(max-width: 768px)",
        }));
      }
      const account = { multiUser: true, user: { id: `shell-${agentId}-${enabled}-${durable}` } };
      setCapabilitiesForTests(account);
      fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: [agentId], ...account });
      routeState.agentId = agentId;
      fetchAgentMock.mockResolvedValue({ id: agentId, name: "Cedar", durable, gateway });
      let historyText = "Legacy transcript.";
      fetchFullHistoryMock.mockImplementation(async () => ({
        messages: [{ role: "assistant", content: [{ type: "text", text: historyText }], timestamp: 1 }],
        sessionId: "durable-main",
      }));
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path.includes("/api/artifacts?")) return Response.json({
          items: [{
            kind: "file", id: "capture", recordId: "capture", agentId, sessionId: "thread:glaze",
            toolCallId: "old-report", title: "Lighthouse report", filename: "report.csv", fileId: "deleted",
            mimeType: "text/csv", size: 3072, createdAt: 1, threadTitle: "Glaze", entryId: "entry#old",
          }],
          total: 1, agentTotal: 1, nextCursor: null,
        });
        if (path.endsWith("/media/download/deleted")) return new Response(null, { status: 404 });
        if (path.endsWith("/me/durable-mode")) return Response.json({ enabled });
        if (path.includes("/feed?")) return Response.json(feedWindow([feedMessage(1)]));
        if (path.endsWith("/extensions")) return Response.json({ extensions: [{ id: "atlas", displayName: "Atlas", enabled: true, oauth: { provider: "atlas", scopes: [] } }] });
        if (path.endsWith("/top-extensions")) return Response.json({ extensions: [], mcp: [], system: { extensions: [], mcp: [] } });
        if (path.endsWith("/memory")) return Response.json({ topics: [], plan: { goals: [], nextSteps: [], updatedAt: null }, gauge: { inputTokens: 0, ceilingTokens: null } });
        if (path.endsWith("/threads")) return Response.json([{ id: "glaze", title: "Glaze", closed: false, generation: 1, lastActivityAt: 2 }]);
        if (path.endsWith("/relay/device-links")) return Response.json([{ name: "desk", connected: true }]);
        if (path.includes("/relay/device-settings?")) return Response.json({ workspaceFolder: null, full: false, mode: "ask" });
        return Response.json({});
      });
      vi.stubGlobal("fetch", fetchMock);
      const { container, dispose } = renderView();
      try {
        await waitFor(() => expect(queryByText(container, shell ? "Orchard request 1" : "Legacy transcript.")).not.toBeNull());
        if (shell) await waitFor(() => expect(queryByRole(container, "tab", { name: /^Glaze/ })).not.toBeNull());
        expect(!!queryByRole(container, "tab", { name: "Main" })).toBe(shell);
        expect(!!queryByRole(container, "button", { name: "Access to this Mac" })).toBe(!!gateway && !phone);
        expect(!!queryByRole(container, "button", { name: "Memory" })).toBe(shell && !phone);
        expect(!!queryByRole(container, "button", { name: "Artifacts" })).toBe(shell && !phone);
        expect(queryByRole(container, "button", { name: /^Jobs/ })).toBeNull();
        const label = phone ? "Agent tools, needs attention" : "Extensions, needs attention";
        await waitFor(() => expect(queryByRole(container, "button", { name: label })).toBeTruthy());
        const expectedCatalog = gateway
          ? `/api/relay/gateways/${gateway}/api/agents/${encodeURIComponent(agentId)}/extensions`
          : `/api/agents/${encodeURIComponent(agentId)}/extensions`;
        expect(fetchMock).toHaveBeenCalledWith(expectedCatalog, expect.anything());
        const extensions = getByRole(container, "button", { name: label });
        expect(extensions.getAttribute("aria-pressed")).toBe("false");
        extensions.click();
        if (phone) getByRole(container, "tab", { name: "Extensions" }).click();
        expect(getByRole(container, "region", { name: "Extensions" })).toBeTruthy();
        expect(extensions.getAttribute("aria-pressed")).toBe("true");
        extensions.click();
        expect(queryByRole(container, "region", { name: "Extensions" })).toBeNull();
        const more = getByRole(container, "button", { name: "More" });
        more.click();
        expect(!!queryByRole(container, "menuitem", { name: "New chat" })).toBe(!shell);
        more.click();
        if (phone && shell) {
          const tools = extensions;
          tools.click();
          expect(tools.getAttribute("aria-pressed")).toBe("true");
          getByRole(container, "tab", { name: /Extensions/ }).click();
          expect(getByRole(container, "tab", { name: /Extensions/, selected: true })).toBeTruthy();
          getByRole(container, "tab", { name: "Artifacts" }).click();
          expect(getByRole(container, "tab", { name: "Artifacts", selected: true })).toBeTruthy();
          expect(getByRole(container, "region", { name: "Artifacts" })).toBeTruthy();
          getByRole(container, "tab", { name: "Memory" }).click();
          expect(getByRole(container, "tab", { name: "Memory", selected: true })).toBeTruthy();
          tools.click();
          expect(tools.getAttribute("aria-pressed")).toBe("false");
          expect(queryByRole(container, "button", { name: "Settings" })).toBeNull();
          expect(queryByRole(container, "button", { name: "Access to this Mac" })).toBeNull();
          more.click();
          const device = await within(getByRole(container, "menu")).findByRole("menuitemcheckbox", { name: "Access to this Mac" });
          device.click();
          expect(getByRole(container, "radiogroup", { name: "Access to this Mac" })).toBeTruthy();
          expect(getByRole(container, "tab", { name: "Access to this Mac", selected: true })).toBeTruthy();
          getByRole(container, "tab", { name: "Memory" }).click();
          getByRole(container, "tab", { name: "Access to this Mac" }).click();
          getByRole(container, "button", { name: "Close panel" }).click();
          more.click();
          getByRole(container, "menuitemcheckbox", { name: "Memory" }).click();
          expect(getByRole(container, "region", { name: "Memory" })).toBeTruthy();
          getByRole(container, "button", { name: "Close panel" }).click();
          expect(queryByRole(container, "region", { name: "Memory" })).toBeNull();
          more.click();
          getByRole(container, "menuitem", { name: "Agent settings" }).click();
          expect(getByRole(container, "tab", { name: "Settings", selected: true })).toBeTruthy();
          getByRole(container, "tab", { name: "Memory" }).click();
          getByRole(container, "tab", { name: "Settings" }).click();
          expect(getByRole(container, "region", { name: "Settings" })).toBeTruthy();
          getByRole(container, "button", { name: "Close panel" }).click();
          expect(document.activeElement).toBe(more);
        }
        if (shell && !phone) {
          const artifacts = getByRole(container, "button", { name: "Artifacts" });
          artifacts.click();
          expect(artifacts.getAttribute("aria-pressed")).toBe("true");
          await waitFor(() => expect(getByRole(container, "heading", { name: "Cedar's artifacts" })).toBeTruthy());
          const search = await within(container).findByRole("searchbox", { name: "Search Cedar's artifacts" });
          fireEvent.input(search, { target: { value: "Lighthouse" } });
          (await within(container).findByRole("button", { name: "Open Lighthouse report" })).click();
          await waitFor(() => expect(document.activeElement).toBe(getByRole(container, "tab", { name: "Lighthouse report", selected: true })));
          getByRole(container, "tab", { name: "Artifacts" }).click();
          expect(getByRole<HTMLInputElement>(container, "searchbox", { name: "Search Cedar's artifacts" }).value).toBe("Lighthouse");
          getByRole(container, "button", { name: "Close panel" }).click();
          expect(artifacts.getAttribute("aria-pressed")).toBe("false");
          await waitFor(() => expect(getByText(container, "This file is no longer available")).toBeTruthy());
          artifacts.click();
          expect(artifacts.getAttribute("aria-pressed")).toBe("true");
          artifacts.click();
          expect(artifacts.getAttribute("aria-pressed")).toBe("false");
          getByRole(container, "button", { name: "Show in Cedar's chat" }).click();
          expect(navigateMock).toHaveBeenCalledWith(
            `/chat/${encodeURIComponent(agentId)}?thread=glaze#m=entry%23old`,
            expect.objectContaining({ scroll: false }),
          );
        }
        if (shell) {
          expect(fetchMock).toHaveBeenCalledWith(`/api/agents/${encodeURIComponent(agentId)}/feed?limit=50`, expect.anything());
        } else if (gateway) {
          const callbacks = subscribeToSessionMock.mock.calls.at(-1)?.[2] as SubscriptionCallbacks;
          historyText = "Remote Main settled.";
          callbacks.onHistoryUpdated?.("thread:side");
          expect(queryByText(container, "Remote Main settled.")).toBeNull();
          callbacks.onHistoryUpdated?.("durable-main");
          await waitFor(() => expect(queryByText(container, "Remote Main settled.")).not.toBeNull());
          expect(fetchMock.mock.calls.some(([path]) => String(path).includes("/feed?"))).toBe(false);
        }
      } finally {
        dispose();
      }
    },
  );

  it("can send and stop in linked Main when the device flag arrives during classic history", async () => {
    const agentId = "cedar@desk";
    const account = { multiUser: true, user: { id: "linked-cold-open" } };
    setCapabilitiesForTests(account);
    fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: [agentId], ...account });
    routeState.agentId = agentId;
    fetchAgentMock.mockResolvedValue({ id: agentId, name: "Cedar", durable: true, gateway: "desk" });
    const flag = Promise.withResolvers<Response>();
    const history = Promise.withResolvers<{ messages: FullHistoryMessage[]; sessionId: string }>();
    fetchFullHistoryMock.mockReturnValue(history.promise);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith("/me/durable-mode")) {
        return init?.method === "PUT" ? Response.json({ enabled: false }) : flag.promise;
      }
      if (path.endsWith("/threads")) return Response.json([]);
      if (path.endsWith("/stop")) return Response.json({ status: "stopped" });
      if (path.endsWith("/relay/device-links")) return Response.json([]);
      return Response.json(feedWindow([feedMessage(1)]));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { container } = renderView();
    await waitFor(() => expect(fetchFullHistoryMock).toHaveBeenCalledWith(agentId, "main", undefined, { limit: 100 }));
    expect(queryByRole(container, "tab", { name: "Main" })).toBeNull();
    flag.resolve(Response.json({ enabled: true }));
    await waitFor(() => expect(queryByText(container, "Orchard request 1")).not.toBeNull());
    history.resolve({
      sessionId: "classic-main",
      messages: [{ role: "assistant", content: [{ type: "text", text: "Stale classic reply" }], timestamp: 1 }],
    });
    await tick();
    expect(queryByText(container, "Stale classic reply")).toBeNull();
    const composer = getByRole(container, "textbox") as HTMLTextAreaElement;
    composer.value = "Check the nursery";
    fireEvent.input(composer);
    getByRole(container, "button", { name: "Send message" }).click();
    await waitFor(() => expect(streamMessageMock).toHaveBeenCalledOnce());
    const send = streamMessageMock.mock.calls[0];
    expect(send.slice(0, 2)).toEqual([agentId, "Check the nursery"]);
    expect(send.at(-1)).toMatchObject({ retryOnDisconnect: true });
    expect(queryAllByText(container, "Check the nursery")).toHaveLength(1);
    expect(queryByRole(container, "status", { name: "Working" })).not.toBeNull();
    composer.value = "/stop";
    fireEvent.input(composer);
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/agents/cedar%40desk/stop", expect.objectContaining({ method: "POST" })));
    expect(postAbortMock).not.toHaveBeenCalled();
    // Keep the current agent detail while the new gateway flag is being reconciled.
    fetchAgentMock.mockReturnValue(new Promise(() => {}));
    await saveDurableMode(false);
    await waitFor(() => expect(queryByText(container, "Stale classic reply")).not.toBeNull());
    expect(queryByRole(container, "tab", { name: "Main" })).toBeNull();
  });

  it.each(["NO_REPLY", "*NO_REPLY*", "**NO_REPLY**", "`NO_REPLY`", "NO_REPLY."])(
    "shows a quiet Durable reply for the settled token %s",
    async (text) => {
      const account = { multiUser: true, user: { id: "silent-reply-test" } };
      setCapabilitiesForTests(account);
      fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: ["agent-1"], ...account });
      fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
      const answer: FeedItem = { id: "m_2", role: "assistant", text, timestamp: 2, toolCallCount: 0 };
      const realReply: FeedItem = {
        ...answer, id: "m_3", timestamp: 3, text: "I will not send NO_REPLY here",
      };
      vi.stubGlobal("fetch", vi.fn(async () => Response.json(feedWindow([answer, realReply]))));
      const { container } = await renderDurableView();

      await waitFor(() => expect(queryByText(container, "Orchard chose not to reply anything.")).not.toBeNull());
      const line = getByText(container, "Orchard chose not to reply anything.");
      expect(line.getAttribute("title")).toBe("The agent decided this message needed no answer.");
      expect(line.querySelector("time")?.getAttribute("datetime")).toBe("1970-01-01T00:00:00.002Z");
      expect(queryByText(container, /^NO_REPLY\.?$/)).toBeNull();
      const silentRow = within(line.closest<HTMLElement>("[data-feed-message]")!);
      const realRow = within(getByText(container, "I will not send NO_REPLY here").closest<HTMLElement>("[data-feed-message]")!);
      for (const name of ["Copy reply", "Start a thread from here"]) {
        expect(silentRow.queryByRole("button", { name })).toBeNull();
        expect(realRow.getByRole("button", { name })).toBeTruthy();
      }
      expect(realRow.queryByRole("button", { name: "View run" })).toBeNull();
    },
  );

  it("keeps the raw Durable token while a run is active or interrupted", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const socket = installFeedSocket();
    const answer: FeedItem = { id: "m_2", role: "assistant", text: "NO_REPLY", timestamp: 2, toolCallCount: 0 };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      ...feedWindow([feedMessage(1), answer]),
      live: { runId: "pear-run", text: "", reasoning: [], toolCalls: [] },
    })));
    const { container } = await renderDurableView();

    await waitFor(() => expect(queryByText(container, "NO_REPLY")).not.toBeNull());
    expect(queryByText(container, "Orchard chose not to reply anything.")).toBeNull();
    socket().frame({ type: "feed_end", agentId: "agent-1", reason: "unavailable" });
    await waitFor(() => expect(queryByRole(container, "alert")).not.toBeNull());
    expect(queryByText(container, "NO_REPLY")).not.toBeNull();
    expect(queryByText(container, "Orchard chose not to reply anything.")).toBeNull();
  });

  it("forks a Main message and shows the agent's attention note", async () => {
    const account = { multiUser: true, user: { id: "shell-fork-test" } };
    setCapabilitiesForTests(account);
    fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: ["agent-1"], ...account });
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const answer: FeedItem = {
      id: "m_2", role: "assistant", text: "Check the north shed.", timestamp: 2, toolCallCount: 0,
      plan: { steps: [
        { id: "keys", text: "Collect the keys", status: "completed" },
        { id: "shed", text: "Inspect the shed", status: "attention", note: "Confirm that the gate is open." },
        { id: "count", text: "Count the trays", status: "pending" },
      ] },
    };
    const created = { id: "north", title: "North shed", closed: false, generation: 1, lastActivityAt: 2 };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/me/durable-mode")) return Response.json({ enabled: true });
      if (url.endsWith("/threads")) return Response.json(init?.method === "POST" ? created : []);
      return Response.json(feedWindow([feedMessage(1), answer]));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { container, dispose } = renderView();
    try {
      await waitFor(() => expect(queryAllByRole(container, "button", { name: "Start a thread from here" })).toHaveLength(2));
      expect(queryByRole(container, "button", { name: "Copy message" })).not.toBeNull();
      expect(queryByRole(container, "button", { name: "Copy reply" })).not.toBeNull();
      expect(queryByText(container, "Plan for this task")).not.toBeNull();
      expect(queryByText(container, "1 of 3 done")).not.toBeNull();
      expect(queryByRole(container, "img", { name: "Needs attention" })).not.toBeNull();
      expect(queryByText(container, "Confirm that the gate is open.")).not.toBeNull();

      queryAllByRole(container, "button", { name: "Start a thread from here" })[1]!.click();
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/agents/agent-1/threads", expect.objectContaining({
        method: "POST", body: '{"messageId":"m_2"}',
      })));
      await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/chat/agent-1?thread=north", { scroll: false }));
    } finally {
      dispose();
    }
  });

  it("keeps an already-running thread isolated and sends to the selected thread", async () => {
    const account = { multiUser: true, user: { id: "shell-thread-test" } };
    setCapabilitiesForTests(account);
    fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: ["agent-1"], ...account });
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    routeState.thread = "glaze";
    const thread = { id: "glaze", title: "Glaze", closed: false, generation: 1, lastActivityAt: 2 };
    const threadPath = "/api/agents/agent-1/feed?limit=50&thread=glaze";
    let answer = "Testing the glaze.";
    let live = true;
    let failNextRead = false;
    let threadMessage: FeedItem | undefined;
    const sendIds: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/me/durable-mode")) return Response.json({ enabled: true });
      if (url.endsWith("/threads")) return Response.json([thread]);
      if (url.endsWith("/messages") && init?.method === "POST") {
        sendIds.push(JSON.parse(String(init.body)).clientSendId);
        return sendIds.length === 1
          ? Response.json({ error: "Could not send. Try again." }, { status: 503 })
          : Response.json({});
      }
      if (url === threadPath && failNextRead) {
        failNextRead = false;
        return new Response(null, { status: 503 });
      }
      if (url === threadPath) return Response.json({
        ...feedWindow(threadMessage ? [threadMessage] : live ? [] : [
          { id: "m_9", role: "assistant", text: answer, timestamp: 9, toolCallCount: 0 },
        ]),
        live: live ? { runId: "glaze-run", text: answer, reasoning: [], toolCalls: [] } : null,
      });
      return Response.json(feedWindow([feedMessage(1)]));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { container, dispose } = renderView();
    try {
      await waitFor(() => expect(queryByRole(container, "tab", { name: "Glaze" })?.getAttribute("aria-selected")).toBe("true"));
      await waitFor(() => expect(queryByText(container, "Testing the glaze.")).not.toBeNull());
      const calls = () => fetchMock.mock.calls.filter(([url]) => url === threadPath).length;
      const initial = calls();
      const subscription = subscribeToSessionMock.mock.calls.at(-1)!;
      const callbacks = subscription[2] as SubscriptionCallbacks;
      expect(subscription.slice(3)).toEqual(["durable-main", true, "session:thread:glaze"]);
      callbacks.onHistoryUpdated?.("durable-main");
      expect(calls()).toBe(initial);
      expect(queryByText(container, "Testing the glaze.")).not.toBeNull();
      answer = "The glaze is ready.";
      live = false;
      failNextRead = true;
      callbacks.onHistoryUpdated?.();
      await vi.waitFor(() => expect(queryByText(container, "The glaze is ready.")).not.toBeNull());
      expect(queryByRole(container, "button", { name: "Start a thread from here" })).toBeNull();

      const composer = getByRole(container, "textbox") as HTMLTextAreaElement;
      composer.value = "Try a second coat.";
      fireEvent.input(composer);
      fireEvent.keyDown(composer, { key: "Enter" });
      expect(queryByText(container, "Try a second coat.")).not.toBeNull();
      expect(queryByRole(container, "status", { name: "Working" })).not.toBeNull();
      await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => {
        if (url !== "/api/agents/agent-1/messages" || !init?.body) return false;
        expect(JSON.parse(String(init.body))).toMatchObject({
          sessionId: "thread:glaze", message: "Try a second coat.", clientSendId: expect.any(String),
        });
        return true;
      })).toBe(true));
      await waitFor(() => expect(composer.value).toBe("Try a second coat."));
      expect(queryByText(container, "Try a second coat.")).toBeNull();
      expect(queryByRole(container, "status", { name: "Working" })).toBeNull();
      expect(queryByText(container, "Could not send. Try again.")).not.toBeNull();
      fireEvent.keyDown(composer, { key: "Enter" });
      await waitFor(() => expect(sendIds).toHaveLength(2));
      expect(sendIds[1]).toBe(sendIds[0]);
      expect(queryByText(container, "Try a second coat.")).not.toBeNull();
      threadMessage = { ...feedMessage(10), text: "Try a second coat." };
      live = true;
      answer = "Applying a second coat.";
      callbacks.onHistoryUpdated?.("thread:glaze");
      await waitFor(() => expect(queryByText(container, "Applying a second coat.")).not.toBeNull());
      expect(queryAllByText(container, "Try a second coat.")).toHaveLength(1);
      expect(queryByRole(container, "status", { name: "Working" })).toBeNull();
      expect(streamMessageMock).not.toHaveBeenCalled();
      expect(queryByRole(container, "tab", { name: "Main" })).not.toBeNull();
    } finally {
      dispose();
      routeState.thread = undefined;
    }
  });

  it("keeps Stop visible from admission until the thread feed reports settlement", async () => {
    const read = vi.fn<() => Response | Promise<Response>>(() => Response.json(feedWindow([])));
    const { container, post, composer } = await renderAttachmentThread(read);
    await waitFor(() => expect(read).toHaveBeenCalled());
    let releaseRead!: (response: Response) => void;
    const delayed = new Promise<Response>((resolve) => { releaseRead = resolve; });
    read.mockReturnValueOnce(delayed);
    const calls = read.mock.calls.length;
    post.mockReturnValueOnce(Response.json({ status: "accepted", submissionId: 1 }, { status: 202 }));

    const text = "Check the kiln.";
    fireEvent.input(composer, { target: { value: text } });
    fireEvent.click(getByRole(container, "button", { name: "Send message" }));
    expect(getByRole(container, "button", { name: "Stop agent" })).toBeDefined();
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(calls));
    expect(queryByRole(container, "button", { name: "Stop agent" })).not.toBeNull();

    const sent = { ...feedMessage(1), text };
    const live = { runId: "firing", text: "Checking the kiln.", reasoning: [], toolCalls: [] };
    read.mockImplementation(() => Response.json({ ...feedWindow([sent]), live }));
    releaseRead(Response.json({ ...feedWindow([sent]), live }));
    await waitFor(() => expect(queryByText(container, live.text)).not.toBeNull());
    expect(queryByRole(container, "button", { name: "Stop agent" })).not.toBeNull();

    const reply = { id: "m_2", role: "assistant" as const, text: "The kiln is cool.", timestamp: 2, toolCallCount: 0 };
    read.mockReturnValueOnce(Response.json(feedWindow([sent, reply])));
    const callbacks = subscribeToSessionMock.mock.calls.at(-1)![2] as SubscriptionCallbacks;
    callbacks.onHistoryUpdated?.("thread:glaze");
    await waitFor(() => expect(queryByText(container, reply.text)).not.toBeNull());
    expect(queryByRole(container, "button", { name: "Stop agent" })).toBeNull();
  });

  it.each([
    { admission: {}, label: undefined },
    { admission: { inTurn: "queue" }, label: "Queued" },
  ])("corrects a private thread prediction from its 202 response ($label)", async ({ admission, label }) => {
    const live = { runId: "firing", text: "Checking the kiln.", reasoning: [], toolCalls: [] };
    const { container, post, composer } = await renderAttachmentThread(() => Response.json({ ...feedWindow([]), live }));
    await waitFor(() => expect(queryByText(container, live.text)).not.toBeNull());
    post.mockReturnValueOnce(Response.json({ status: "accepted", submissionId: 1, ...admission }, { status: 202 }));

    fireEvent.input(composer, { target: { value: "Try a second coat." } });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(queryByText(container, "Steering")).not.toBeNull();
    await waitFor(() => expect(queryByText(container, "Steering")).toBeNull());
    expect(queryByText(container, "Try a second coat.")).not.toBeNull();
    if (label) expect(queryByText(container, label)).not.toBeNull();
    else expect(queryByText(container, "Queued")).toBeNull();
  });

  it("sends a draft through the thread while the agent is running", async () => {
    const live = { runId: "firing", text: "Checking the kiln.", reasoning: [], toolCalls: [] };
    const { container, post, composer } = await renderAttachmentThread(() => Response.json({ ...feedWindow([]), live }));
    await waitFor(() => expect(getByRole(container, "button", { name: "Stop agent" })).toBeTruthy());
    expect(queryByRole(container, "button", { name: "Send message" })).toBeNull();

    fireEvent.input(composer, { target: { value: "Try a second coat." } });
    expect(getByRole(container, "button", { name: "Stop agent" })).toBeTruthy();
    expect(getByText(container, "Orchard reads this before its next step")).toBeTruthy();
    fireEvent.click(getByRole(container, "button", { name: "Send message" }));
    await waitFor(() => expect(post).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ sessionId: "thread:glaze", message: "Try a second coat." }),
    ));
  });

  it.each([
    { mode: "steer", durable: true, hint: "Agent reads this before its next step", placeholder: "Add to what Agent is doing…" },
    { mode: "queue", durable: true, hint: "Sends when Agent is done", placeholder: "Message Agent…" },
    { mode: "interrupt", durable: false, hint: "Stops Agent and sends this", placeholder: "Message Agent…" },
    { mode: undefined, durable: false, hint: "Sends when Agent is done", placeholder: "Message Agent…" },
  ] as const)("shows the busy Send hint for $mode (Durable: $durable)", async ({ mode, durable, hint, placeholder }) => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Agent", durable, queueMode: mode });
    const view = await startFullStream();
    try {
      const field = getByRole(view.container, "textbox") as HTMLTextAreaElement;
      await waitFor(() => expect(getByRole(view.container, "button", { name: "Stop agent" })).toBeTruthy());
      expect(field.placeholder).toBe(placeholder);
      expect(queryByText(view.container, hint)).toBeNull();
      expect(getByRole(view.container, "button", { name: "Attach files" }).hasAttribute("disabled")).toBe(true);
      fireEvent.input(field, { target: { value: "Try a second coat." } });
      expect(getByText(view.container, hint)).toBeTruthy();
      view.onDone();
      await waitFor(() => expect(queryByRole(view.container, "button", { name: "Stop agent" })).toBeNull());
      expect(queryByText(view.container, hint)).toBeNull();
    } finally { view.dispose(); }
  });

  async function renderAttachmentThread(
    readFeed: () => Response | Promise<Response> = () => Response.json(feedWindow([])),
    threadListError?: () => boolean,
  ) {
    await seedDurableMode(true);
    fetchAgentMock.mockImplementation(async (id: string) => ({ id, name: "Orchard", durable: true }));
    routeState.thread = "glaze";
    navigateMock.mockImplementation((path: string) => {
      routeState.thread = new URL(path, "http://localhost").searchParams.get("thread") ?? undefined;
      setRouteVersion((version) => version + 1);
    });
    const threads = [
      { id: "glaze", title: "Glaze", closed: false, generation: 1, lastActivityAt: 2 },
      { id: "kiln", title: "Kiln", closed: false, generation: 1, lastActivityAt: 1 },
    ];
    const post = vi.fn((_url: string, _body: Record<string, unknown>) =>
      Response.json({ status: "accepted", submissionId: 1 }, { status: 202 }));
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/me/durable-mode")) return Response.json({ enabled: true });
      if (url.endsWith("/threads")) return threadListError?.() ? new Response(null, { status: 502 }) : Response.json(threads);
      if (url.endsWith("/messages") && init?.method === "POST") return post(url, JSON.parse(String(init.body)));
      if (url.includes("/subagents?")) return Response.json({ error: "extension_disabled" }, { status: 404 });
      return readFeed();
    });
    const { container } = renderView();
    await waitFor(() => expect(getByRole(container, "tab", { name: "Glaze" }).getAttribute("aria-selected")).toBe("true"));
    return { container, post, composer: getByRole(container, "textbox") as HTMLTextAreaElement };
  }

  it.each([
    { agentId: "agent-1", gateway: undefined },
    { agentId: "agent-1@studio", gateway: "studio" },
  ])("saves the visible thread and Main for $agentId as the user switches tabs", async ({ agentId, gateway }) => {
    await seedDurableMode(true);
    fetchAgentMock.mockImplementation(async (id: string) => ({ id, name: "Orchard", durable: true, gateway }));
    routeState.agentId = agentId;
    routeState.thread = "glaze";
    navigateMock.mockImplementation((path: string) => {
      routeState.thread = new URL(path, "http://localhost").searchParams.get("thread") ?? undefined;
      setRouteVersion((version) => version + 1);
    });
    const focus: unknown[] = [];
    let finishFirstSave!: () => void;
    const firstSave = new Promise<void>((resolve) => { finishFirstSave = resolve; });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/relay/device-links") return Response.json([]);
      if (url.endsWith("/threads")) return Response.json([
        { id: "glaze", title: "Glaze", closed: false, generation: 1, lastActivityAt: 2 },
      ]);
      if (url === "/api/me/agent-focus" && init?.method === "PUT") {
        focus.push(JSON.parse(String(init.body)));
        if (focus.length === 1) await firstSave;
        return Response.json({ ok: true });
      }
      return Response.json(feedWindow([]));
    });
    const { container } = renderView();
    await waitFor(() => expect(getByRole(container, "tab", { name: "Glaze" }).getAttribute("aria-selected")).toBe("true"));
    expect(focus).toEqual([]);

    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(focus).toEqual([{ agentId, thread: "glaze" }]));

    getByRole(container, "tab", { name: "Main" }).click();
    await waitFor(() => expect(getByRole(container, "tab", { name: "Main" }).getAttribute("aria-selected")).toBe("true"));
    expect(focus).toEqual([{ agentId, thread: "glaze" }]);
    finishFirstSave();
    await waitFor(() => expect(focus).toEqual([{ agentId, thread: "glaze" }, { agentId, thread: null }]));

    setImpersonationStatus({ active: true, admin: { id: "admin" }, target: { id: "viewer", name: "Viewer", email: null } });
    getByRole(container, "tab", { name: "Glaze" }).click();
    await waitFor(() => expect(getByRole(container, "tab", { name: "Glaze" }).getAttribute("aria-selected")).toBe("true"));
    expect(focus).toHaveLength(2);
    visibility.mockRestore();
  });

  it.each([
    { agentId: "agent-1", gateway: undefined },
    { agentId: "agent-1@studio", gateway: "studio" },
  ])("isolates a draft and retries its first send with attachments for $agentId", async ({ agentId, gateway }) => {
    await seedDurableMode(true);
    fetchAgentMock.mockResolvedValue({ id: agentId, name: "Orchard", durable: true, gateway });
    routeState.agentId = agentId;
    navigateMock.mockImplementation((path: string) => {
      routeState.thread = new URL(path, "http://localhost").searchParams.get("thread") ?? undefined;
      setRouteVersion((version) => version + 1);
    });
    const socket = installFeedSocket();
    const base = "/api/agents/" + encodeURIComponent(agentId);
    const newThread = { id: "glaze", title: "Matte glaze", closed: false, generation: 1, createdAt: 1, order: 1, lastActivityAt: 1 };
    const focus: unknown[] = [];
    const calls: string[] = [];
    const submitted: Record<string, unknown>[] = [];
    const attachments = [{ path: "/media/inbound/tile.png", filename: "tile.png", mimeType: "image/png" }];
    uploadFilesMock.mockResolvedValue(attachments);
    let creates = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/relay/device-links") return Response.json([]);
      if (url === "/api/me/agent-focus" && init?.method === "PUT") {
        focus.push(JSON.parse(String(init.body)));
        return Response.json({});
      }
      if (url === base + "/threads") {
        if (init?.method !== "POST") return Response.json(creates === 2 ? [newThread] : []);
        calls.push("create");
        if (++creates === 1) return Response.json({ error: "Creation unavailable" }, { status: 503 });
        return Response.json(newThread, { status: 201 });
      }
      if (url === base + "/messages" && init?.method === "POST") {
        calls.push("send");
        submitted.push(JSON.parse(String(init.body)));
        return submitted.length === 1
          ? Response.json({ error: "Send unavailable" }, { status: 503 })
          : Response.json({ status: "accepted", submissionId: 2 }, { status: 202 });
      }
      return Response.json(feedWindow([feedMessage(1)]));
    });
    const { container } = renderView();
    const composer = getByRole(container, "textbox") as HTMLTextAreaElement;
    const tab = (name: string) => getByRole(container, "tab", { name });
    const button = (name: string) => getByRole(container, "button", { name });
    await waitFor(() => expect(tab("Main")).toBeTruthy());
    await waitFor(() => expect(focus).toEqual([{ agentId, thread: null }]));
    socket().frame({ type: "feed_snapshot", agentId, seq: 1, hasBefore: false, live: null, items: [feedMessage(1)] });
    await waitFor(() => expect(queryByText(container, "Orchard request 1")).not.toBeNull());
    fireEvent.input(composer, { target: { value: "Unsaved Main text" } });
    pasteFiles(composer, [new File(["main"], "main.png", { type: "image/png" })]);
    button("New thread").click();
    expect(tab("Draft").getAttribute("aria-selected")).toBe("true");
    expect(composer.value).toBe("");
    expect(queryByRole(container, "button", { name: "Remove main.png" })).toBeNull();
    expect(queryByText(container, "Orchard request 1")).toBeNull();
    const mainSocket = socket();
    await waitFor(() => expect(mainSocket.readyState).toBe(3));
    expect(navigateMock).not.toHaveBeenCalled();

    fireEvent.input(composer, { target: { value: "/stop" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    fireEvent.input(composer, { target: { value: "/compact" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(calls).toEqual([]);
    expect(streamMessageMock).not.toHaveBeenCalled();

    const message = "Check this glaze.";
    fireEvent.input(composer, { target: { value: message } });
    pasteFiles(composer, [new File(["tile"], "tile.png", { type: "image/png" })]);
    button("Send message").click();
    await waitFor(() => expect(queryByText(container, "Creation unavailable")).not.toBeNull());
    expect(tab("Draft").getAttribute("aria-selected")).toBe("true");
    expect(composer.value).toBe(message);
    expect(button("Remove tile.png")).toBeTruthy();
    expect(focus).toEqual([{ agentId, thread: null }]);

    button("Send message").click();
    await waitFor(() => expect(queryByText(container, "Send unavailable")).not.toBeNull());
    expect(tab("Matte glaze").getAttribute("aria-selected")).toBe("true");
    expect(queryByRole(container, "tab", { name: "Draft" })).toBeNull();
    expect(composer.value).toBe(message);
    expect(button("Remove tile.png")).toBeTruthy();
    await waitFor(() => expect(focus).toEqual([{ agentId, thread: null }, { agentId, thread: "glaze" }]));
    button("Send message").click();
    await waitFor(() => expect(calls).toEqual(["create", "create", "send", "send"]));
    expect(submitted).toEqual([
      { sessionId: "thread:glaze", message, attachments, clientSendId: expect.any(String) },
      { sessionId: "thread:glaze", message, attachments, clientSendId: submitted[0]?.clientSendId },
    ]);
    tab("Main").click();
    expect(composer.value).toBe("Unsaved Main text");
    expect(button("Remove main.png")).toBeTruthy();
  });

  it("clears an offline notice only when the reopened thread can read its feed", async () => {
    const recovered = { id: "m_2", role: "assistant" as const, text: "The firing is complete.", timestamp: 2, toolCallCount: 0 };
    const read = vi.fn<() => Response | Promise<Response>>(() => Response.json(feedWindow([])));
    let offline = false;
    const { container, post, composer } = await renderAttachmentThread(read, () => offline);
    await waitFor(() => expect(read).toHaveBeenCalled());

    const callbacks = subscribeToSessionMock.mock.calls.at(-1)![2] as SubscriptionCallbacks;
    let finishOldRead!: (response: Response) => void;
    const oldRead = new Promise<Response>((resolve) => { finishOldRead = resolve; });
    read.mockImplementation(() => Response.json({ error: "gateway_offline" }, { status: 502 }));
    read.mockReturnValueOnce(oldRead);
    const callsBeforeOutage = read.mock.calls.length;
    callbacks.onHistoryUpdated?.();
    await vi.waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(callsBeforeOutage));

    post.mockReturnValueOnce(Response.json({ error: "gateway_offline" }, { status: 502 }));
    fireEvent.input(composer, { target: { value: "Finish the firing." } });
    fireEvent.click(getByRole(container, "button", { name: "Send message" }));
    await waitFor(() => expect(queryByText(container, "gateway_offline")).not.toBeNull());

    const callsBeforeReconnect = read.mock.calls.length;
    offline = true;
    callbacks.onDisconnected?.();
    callbacks.onConnected?.();
    callbacks.onHistoryUpdated?.();
    const oldItem = { ...feedMessage(1), text: "Saved before the outage." };
    finishOldRead(Response.json(feedWindow([oldItem])));
    await waitFor(() => expect(queryByText(container, oldItem.text)).not.toBeNull());
    expect(queryByText(container, "gateway_offline")).not.toBeNull();
    await vi.waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(callsBeforeReconnect));
    expect(queryByText(container, "gateway_offline")).not.toBeNull();
    await waitFor(() => expect(queryByText(container, "Could not load threads.")).not.toBeNull());

    offline = false;
    read.mockImplementation(() => Response.json(feedWindow([recovered])));
    callbacks.onHistoryUpdated?.();
    await vi.waitFor(() => expect(queryByText(container, recovered.text)).not.toBeNull());
    expect(queryByText(container, "gateway_offline")).toBeNull();
    expect(queryByText(container, "Could not load threads.")).toBeNull();
  });

  it("ignores an upload failure from a discarded draft", async () => {
    const { container, composer } = await renderAttachmentThread();
    const button = (name: string) => getByRole(container, "button", { name });
    let failUpload!: (error: Error) => void;
    uploadFilesMock.mockImplementationOnce(() => new Promise((_, reject) => { failUpload = reject; }));
    button("New thread").click();
    pasteFiles(composer, [new File(["tile"], "tile.png", { type: "image/png" })]);
    button("Send message").click();
    await waitFor(() => expect(queryByText(container, "Uploading…")).not.toBeNull());
    button("Close draft").click();
    button("New thread").click();
    expect(button("Attach files").hasAttribute("disabled")).toBe(false);
    failUpload(new Error("Upload unavailable"));
    await tick();
    expect(queryByText(container, "Upload unavailable")).toBeNull();
    expect(queryByRole(container, "button", { name: "Remove tile.png" })).toBeNull();
  });

  it("keeps a timeout after a successful feed read and clears it on a thread switch", async () => {
    const { container, post, composer } = await renderAttachmentThread();
    post.mockReturnValueOnce(Response.json({ error: "remote_timeout" }, { status: 504 }));
    fireEvent.input(composer, { target: { value: "Check the kiln." } });
    fireEvent.click(getByRole(container, "button", { name: "Send message" }));
    await waitFor(() => expect(queryByText(container, "remote_timeout")).not.toBeNull());
    expect(composer.value).toBe("Check the kiln.");
    fireEvent.click(getByRole(container, "tab", { name: "Kiln" }));
    expect(queryByText(container, "remote_timeout")).toBeNull();
    fireEvent.click(getByRole(container, "tab", { name: "Glaze" }));
    expect(queryByText(container, "remote_timeout")).toBeNull();
  });

  it("attaches files by picker, drop and paste and sends a file-only thread message", async () => {
    const { container, post, composer } = await renderAttachmentThread();
    const attachments = [
      { path: "/media/inbound/plan.txt", filename: "plan.txt", mimeType: "text/plain" },
      { path: "/media/inbound/glaze.pdf", filename: "glaze.pdf", mimeType: "application/pdf" },
      { path: "/media/inbound/tile.png", filename: "tile.png", mimeType: "image/png" },
    ];
    uploadFilesMock.mockResolvedValue(attachments);
    const attach = getByRole(container, "button", { name: "Attach files" });
    const picker = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const openPicker = vi.spyOn(picker, "click");
    fireEvent.click(attach);
    expect(openPicker).toHaveBeenCalledOnce();
    fireEvent.change(picker, { target: { files: [new File(["plan"], "plan.txt", { type: "text/plain" })] } });
    composer.dispatchEvent(createFileDragEvent("drop", [new File(["pdf"], "glaze.pdf", { type: "application/pdf" })]));
    pasteFiles(composer, [new File(["tile"], "tile.png", { type: "image/png" })]);
    for (const { filename } of attachments) {
      expect(getByRole(container, "button", { name: `Remove ${filename}` })).toBeDefined();
    }

    fireEvent.click(getByRole(container, "button", { name: "Send message" }));
    await waitFor(() => expect(post).toHaveBeenCalledWith("/api/agents/agent-1/messages", {
      sessionId: "thread:glaze", clientSendId: expect.any(String), message: "Attached file(s).", attachments,
    }));
    expect(post).toHaveBeenCalledOnce();
    expect(uploadFilesMock).toHaveBeenCalledWith([
      expect.objectContaining({ name: "plan.txt" }),
      expect.objectContaining({ name: "glaze.pdf" }),
      expect.objectContaining({ name: "tile.png" }),
    ], "agent-1");
    expect(queryByText(container, "Attached file(s).")).not.toBeNull();
    expect(queryAllByRole(container, "button", { name: /^Remove / })).toHaveLength(0);
    expect(streamMessageMock).not.toHaveBeenCalled();
  });

  it("restores a failed thread draft and reuses the send ID only for the same files", async () => {
    const { container, post, composer } = await renderAttachmentThread();
    const attachments = [{ path: "/media/inbound/tile.png", filename: "tile.png", mimeType: "image/png" }];
    uploadFilesMock.mockResolvedValue(attachments);
    post.mockImplementationOnce(() => Response.json({ error: "Try again." }, { status: 503 }));
    post.mockImplementationOnce(() => Response.json({ error: "Still unavailable." }, { status: 503 }));
    const file = new File(["tile"], "tile.png", { type: "image/png", lastModified: 1000 });
    pasteFiles(composer, [file]);
    const message = "  Check this tile.  ";
    fireEvent.input(composer, { target: { value: message } });
    fireEvent.click(getByRole(container, "button", { name: "Send message" }));

    await waitFor(() => expect(queryByText(container, "Try again.")).not.toBeNull());
    expect(composer.value).toBe(message);
    expect(queryByRole(container, "button", { name: "Remove tile.png" })).not.toBeNull();
    expect(queryByText(container, "Check this tile.")).toBeNull();

    fireEvent.click(getByRole(container, "button", { name: "Send message" }));
    await waitFor(() => expect(queryByText(container, "Still unavailable.")).not.toBeNull());
    expect(post.mock.calls[0]).toEqual(["/api/agents/agent-1/messages", {
      sessionId: "thread:glaze", clientSendId: expect.any(String), message: "Check this tile.", attachments,
    }]);
    expect(post.mock.calls[1]).toEqual(post.mock.calls[0]);
    expect(uploadFilesMock).toHaveBeenNthCalledWith(2, [file], "agent-1");

    fireEvent.click(getByRole(container, "button", { name: "Remove tile.png" }));
    pasteFiles(composer, [new File(["tile"], "tile.png", { type: "image/png", lastModified: 2000 })]);
    fireEvent.click(getByRole(container, "button", { name: "Send message" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
    expect(post.mock.calls[2][1]).toMatchObject({ clientSendId: expect.any(String), message: "Check this tile.", attachments });
    expect(post.mock.calls[2][1].clientSendId).not.toBe(post.mock.calls[1][1].clientSendId);
    expect(streamMessageMock).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps one visible thread message on retry after a lost response (attachment: %s)", async (withFile) => {
    const items: FeedItem[] = [];
    const { container, post, composer } = await renderAttachmentThread(() => Response.json(feedWindow(items)));
    const text = "Check this tile.";
    const savedMessage = withFile ? text + "\n\nAttachments: tile.png" : text;
    uploadFilesMock.mockResolvedValue([{ path: "/media/inbound/tile.png", filename: "tile.png", mimeType: "image/png" }]);
    post.mockImplementationOnce(() => {
      items.push({ id: "m_1", timestamp: 1, role: "user", sender: "Member", text: savedMessage });
      return Response.json({ error: "Response lost." }, { status: 503 });
    });
    if (withFile) pasteFiles(composer, [new File(["tile"], "tile.png", { type: "image/png" })]);
    fireEvent.input(composer, { target: { value: text } });
    fireEvent.click(getByRole(container, "button", { name: "Send message" }));
    await waitFor(() => expect(queryByText(container, "Response lost.")).not.toBeNull());
    await waitFor(() => expect(queryByText(container, /Check this tile\./)).not.toBeNull());
    if (withFile) expect(getByRole(container, "button", { name: "Remove tile.png" })).toBeDefined();

    fireEvent.click(getByRole(container, "button", { name: "Send message" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][1].clientSendId).toBe(post.mock.calls[0][1].clientSendId);
    await waitFor(() => expect(getByRole(container, "button", { name: "Attach files" }).hasAttribute("disabled")).toBe(false));
    expect(queryAllByText(container, /Check this tile\./)).toHaveLength(1);
  });

  it.each(["resolves", "rejects"] as const)("keeps a thread upload in its original conversation when it %s after a switch", async (outcome) => {
    const { container, post, composer } = await renderAttachmentThread();
    const attachments = [{ path: "/media/inbound/tile.png", filename: "tile.png", mimeType: "image/png" }];
    let finish!: () => void;
    uploadFilesMock.mockImplementationOnce(() => new Promise<typeof attachments>((resolve, reject) => {
      finish = () => outcome === "resolves" ? resolve(attachments) : reject(new Error("Upload unavailable"));
    }));
    pasteFiles(composer, [new File(["tile"], "tile.png", { type: "image/png" })]);
    fireEvent.input(composer, { target: { value: "Check this tile." } });
    fireEvent.click(getByRole(container, "button", { name: "Send message" }));
    await waitFor(() => expect(queryByText(container, "Uploading…")).not.toBeNull());

    fireEvent.click(getByRole(container, "tab", { name: /^Kiln/ }));
    expect(getByRole(container, "tab", { name: "Kiln" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.input(composer, { target: { value: "Draft for Kiln" } });
    finish();
    await waitFor(() => expect(getByRole(container, "button", { name: "Attach files" }).hasAttribute("disabled")).toBe(false));
    expect(composer.value).toBe("Draft for Kiln");
    expect(queryByText(container, "Check this tile.")).toBeNull();
    expect(queryByText(container, "Upload unavailable")).toBeNull();
    expect(queryByRole(container, "button", { name: "Remove tile.png" })).toBeNull();
    if (outcome === "resolves") {
      await waitFor(() => expect(post).toHaveBeenCalledWith("/api/agents/agent-1/messages", {
        sessionId: "thread:glaze", message: "Check this tile.", clientSendId: expect.any(String), attachments,
      }));
    } else {
      expect(post).not.toHaveBeenCalled();
    }
  });

  it("clears the thread attachment error when the tab, agent or session changes", async () => {
    const { container, composer } = await renderAttachmentThread();
    const oversized = new File([new ArrayBuffer(26 * 1024 * 1024)], "oversized.png", { type: "image/png" });
    pasteFiles(composer, [oversized]);
    const limit = "oversized.png is too large (26.0 MB). The limit is 25 MB.";
    expect(queryByText(container, limit)).not.toBeNull();
    expect(queryByRole(container, "button", { name: "Remove oversized.png" })).toBeNull();
    fireEvent.click(getByRole(container, "tab", { name: "Main" }));
    expect(getByRole(container, "tab", { name: "Main" }).getAttribute("aria-selected")).toBe("true");
    expect(queryByText(container, limit)).toBeNull();

    const unsupported = new File(["sample"], "sample.exe", { type: "application/octet-stream" });
    const error = "Unsupported file type: sample.exe";
    const dropUnsupported = async () => {
      await waitFor(() => expect(getByRole(container, "button", { name: "Attach files" }).hasAttribute("disabled")).toBe(false));
      getByRole(container, "textbox").dispatchEvent(createFileDragEvent("drop", [unsupported]));
    };
    await dropUnsupported();
    expect(queryByText(container, error)).not.toBeNull();
    routeState.agentId = "agent-2";
    setRouteAgentVersion((version) => version + 1);
    expect(queryByText(container, error)).toBeNull();

    await dropUnsupported();
    expect(queryByText(container, error)).not.toBeNull();
    routeState.session = "earlier-session";
    setRouteVersion((version) => version + 1);
    expect(queryByText(container, error)).toBeNull();
  });

  it("clears an attachment error when starting a new chat at the same URL", async () => {
    const { container } = renderView();
    await waitFor(() => expect(getByRole(container, "button", { name: "Attach files" }).hasAttribute("disabled")).toBe(false));
    const unsupported = new File(["sample"], "sample.exe", { type: "application/octet-stream" });
    getByRole(container, "textbox").dispatchEvent(createFileDragEvent("drop", [unsupported]));
    const error = "Unsupported file type: sample.exe";
    expect(queryByText(container, error)).not.toBeNull();

    clickNewChat(container);
    expect(navigateMock).toHaveBeenCalledWith("/chat/agent-1");
    expect(queryByText(container, error)).toBeNull();
  });

  it.each([
    { tab: "thread", thread: "glaze", sessionPath: "thread%3Aglaze" },
    { tab: "Main", thread: undefined, sessionPath: "durable-main" },
  ])("loads MCP app views in the $tab tab and side panel under the same session", async ({ thread, sessionPath }) => {
    enableAppViews();
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    routeState.thread = thread;
    const { loadMcpAppView } = await vi.importActual<typeof import("../api/mcp-apps")>("../api/mcp-apps");
    loadMcpAppViewMock.mockImplementation(loadMcpAppView);
    const view = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html", recordId: "drawing-record" };
    const feed: FeedWindow = {
      ...feedWindow([feedMessage(1)]),
      live: {
        runId: "drawing-run", text: "Drawing the orchard", reasoning: [],
        toolCalls: [{ id: "garden-drawing", name: "fixture_draw", status: "done", isError: false, result: { text: "Drawn", view } }],
      },
    };
    const endpoint = `/api/agents/agent-1/sessions/${sessionPath}/mcp-apps/garden-drawing/view`;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === endpoint) return Response.json({
        available: true, sandboxUrl: "https://apps.test/sandbox", appsOrigin: "https://apps.test",
        server: "fixture", toolName: "draw", args: {}, result: { content: [] }, csp: {}, prefersBorder: true,
      });
      if (url.includes("/mcp-apps/")) return new Response(null, { status: 404 });
      return Response.json(url.includes("/feed?") ? feed : {});
    });
    vi.stubGlobal("fetch", fetchMock);
    const { container } = await renderDurableView();
    const appRequests = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/mcp-apps/"));
    await waitFor(() => expect(appRequests()).toEqual([endpoint]));
    await waitFor(() => expect(queryByTitle(container, "fixture MCP App")).not.toBeNull());
    await expandApp(container, queryByTitle(container, "fixture MCP App") as HTMLIFrameElement);
    expect(appRequests()).toEqual([endpoint, endpoint]);
  });

  it.each([true, false])("shows closed threads and background runs as quiet rows under day labels (reopen ok: %s)", async (reopens) => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Pear agent", durable: true });
    const day = (offset: number, hour: number) => {
      const date = new Date();
      date.setDate(date.getDate() + offset);
      date.setHours(hour, 0, 0, 0);
      return date.getTime();
    };
    const tail: FeedWindow = {
      items: [
        { id: "m_1", role: "user", sender: "Avery", text: "Count the pears", timestamp: day(-1, 9) },
        { id: "m_2", role: "assistant", text: "Four pears", timestamp: day(-1, 9) + 1000, toolCallCount: 0 },
        { id: "m_3", role: "event", kind: "thread-closed", title: "Pear audit", threadId: "t1", text: "Two crates were bruised", timestamp: day(0, 8) },
        { id: "m_4", role: "event", kind: "background", name: "Morning count", surface: "job", status: "done", run: "job:count/1", text: "Sent 12 pears", timestamp: day(0, 9) },
        { id: "m_5", role: "event", kind: "background", name: "Night count", surface: "job", status: "unanswered", run: "job:count/2", text: "", timestamp: day(0, 10) },
      ],
      hasBefore: false, hasAfter: false, live: null,
    };
    const thread = { id: "t1", title: "Pear audit", closed: false, createdAt: day(-1, 9), lastActivityAt: day(0, 11) };
    let reopened = false;
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes("/reopen")) {
        if (!reopens) return Response.json({ error: "nope" }, { status: 500 });
        reopened = true;
        return Response.json(thread);
      }
      // Reopen only shows for threads the live list holds as closed.
      if (String(url).endsWith("/threads")) return Response.json([{ ...thread, closed: !reopened }]);
      return Response.json(String(url).includes("/feed?") ? tail : {});
    });
    await seedDurableMode(true);
    vi.stubGlobal("fetch", fetchMock);
    const { container } = await renderView();
    await waitFor(() => expect(queryByText(container, "Pear audit")).not.toBeNull());
    expect([...container.querySelectorAll(".feed-day")].map((row) => row.textContent)).toEqual(["Yesterday", "Today"]);
    const [closed, done, failed] = [...container.querySelectorAll<HTMLElement>(".feed-event")];
    expect(closed.querySelector(".feed-event-text")?.textContent).toBe("Thread Pear audit closed: Two crates were bruised");
    expect(done.querySelector(".feed-event-text")?.textContent).toBe("Morning count: Sent 12 pears");
    expect(done.querySelector("a")?.getAttribute("href")).toBe("/chat/agent-1?run=job%3Acount%2F1");
    expect(failed.classList.contains("warn")).toBe(true);
    expect(failed.querySelector(".feed-event-text")?.textContent).toBe("Night count failed");
    expect(container.querySelectorAll(".message.user")).toHaveLength(1);
    await waitFor(() => expect(queryByText(closed, "Reopen")).not.toBeNull());
    const reopen = queryByText(closed, "Reopen") as HTMLButtonElement;
    fireEvent.click(reopen);
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/threads/t1/reopen"))).toBe(true));
    if (reopens) {
      await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/chat/agent-1?thread=t1", { scroll: false }));
      await waitFor(() => expect(queryByRole(container, "tab", { name: /Pear audit/ })).not.toBeNull());
    } else {
      await waitFor(() => expect(reopen.disabled).toBe(false));
      expect(navigateMock).not.toHaveBeenCalledWith(expect.stringContaining("thread=t1"), expect.anything());
      expect(getByRole(container, "tab", { name: /Main/ }).getAttribute("aria-selected")).toBe("true");
    }
    expect(done.querySelector("time")?.getAttribute("title")).toContain(String(new Date(day(0, 9)).getFullYear()));
  });

  it("discloses subagent reports with accessible statuses, markdown, and run ID copy feedback", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const items: FeedItem[] = [
      { id: "m_1", role: "assistant", text: "I asked for a count.", timestamp: 1, toolCallCount: 0 },
      { id: "m_2", role: "event", kind: "subagent", label: "Survey", run: "sar_survey", status: "done", timestamp: 2,
        text: "See **[report.md](/path)**.\n\nThree pears are ready." },
      { id: "m_3", role: "event", kind: "subagent", label: "Gate", run: "sar_gate", status: "error", timestamp: 3,
        error: "The gate jammed.", text: "A partial report.", instruction: "Check the other gate." },
      { id: "m_4", role: "event", kind: "subagent", label: "Count", run: "sar_count", status: "interrupted", timestamp: 4, text: "Counted two pears." },
    ];
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      ...feedWindow(items), live: { runId: "receiving", text: "Reading the reports.", reasoning: [], toolCalls: [] },
    })));
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Clipboard denied"));
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const { container } = await renderDurableView();
    await waitFor(() => expect(queryByRole(container, "button", { name: /Subagent Survey finished/ })).not.toBeNull());
    const done = getByRole(container, "button", { name: /Subagent Survey finished/ });
    const failed = getByRole(container, "button", { name: /Subagent Gate failed/ });
    const stopped = getByRole(container, "button", { name: /Subagent Count stopped/ });
    expect(container.querySelector(".message.user")).toBeNull();
    for (const [row, name] of [[done, "Done"], [failed, "Failed"], [stopped, "Stopped"]] as const) {
      expect(row.getAttribute("aria-expanded")).toBe("false");
      expect(getByRole(row, "img", { name })).toBeTruthy();
    }
    expect(done.textContent).toContain(" · See report.md.");
    expect(failed.textContent).toContain(" · The gate jammed.");
    expect(queryByRole(container, "link", { name: "report.md" })).toBeNull();
    expect(stopped.compareDocumentPosition(getByText(container, "Reading the reports.")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(done);
    expect(done.getAttribute("aria-expanded")).toBe("true");
    expect(done.textContent).not.toContain("See report.md.");
    expect(getByRole(container, "link", { name: "report.md" }).getAttribute("href")).toBe("/path");
    expect(failed.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(failed);
    const error = getByText(container, "The gate jammed.");
    const body = getByText(container, "A partial report.");
    const instruction = getByText(container, "Check the other gate.");
    expect(error.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(body.compareDocumentPosition(instruction) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(failed);
    expect(queryByText(container, "Check the other gate.")).toBeNull();

    vi.useFakeTimers();
    try {
      const copy = getByRole(container, "button", { name: "Copy run ID" });
      expect(copy.getAttribute("title")).toBe("sar_survey");
      for (const label of ["Copied", "Copy failed"]) {
        fireEvent.click(copy);
        await vi.advanceTimersByTimeAsync(0);
        const status = getByRole(copy, "status");
        expect(status.textContent).toBe(label);
        await vi.advanceTimersByTimeAsync(1999);
        expect(status.textContent).toBe(label);
        await vi.advanceTimersByTimeAsync(1);
        expect(status.textContent).toBe("Copy run ID");
      }
      expect(writeText.mock.calls).toEqual([["sar_survey"], ["sar_survey"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps day labels right for pending sends, live answers and a tab left open past midnight", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const socket = installFeedSocket();
    const yesterday = Date.now() - 86_400_000;
    const old = { ...feedMessage(1), timestamp: yesterday };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(feedWindow([old]))));
    const { container } = await renderDurableView();
    await waitFor(() => expect(queryByText(container, "Orchard request 1")).not.toBeNull());
    const labels = () => [...container.querySelectorAll(".feed-day")].map((row) => row.textContent);
    expect(labels()).toEqual(["Yesterday"]);

    const composer = getByRole(container, "textbox");
    fireEvent.input(composer, { target: { value: "Weigh these pears" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(labels()).toEqual(["Yesterday", "Today"]);

    const sent = { ...feedMessage(2), text: "Weigh these pears", timestamp: Date.now() };
    socket().frame({ type: "feed_snapshot", agentId: "agent-1", seq: 1, hasBefore: false, items: [old, sent], live: null });
    socket().frame({
      type: "feed_delta", agentId: "agent-1", seq: 2, hasBefore: false, upsert: [],
      live: { runId: "pears", text: "Weighing", reasoning: [], toolCalls: [] },
    });
    expect(labels()).toEqual(["Yesterday", "Today"]);

    const realNow = Date.now;
    const tomorrow = realNow() + 86_400_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => tomorrow);
    try {
      document.dispatchEvent(new Event("visibilitychange"));
      const weekday = new Intl.DateTimeFormat(undefined, { weekday: "long" }).format(yesterday);
      expect(labels()).toEqual([weekday, "Yesterday", "Today"]);
    } finally {
      clock.mockRestore();
    }
  });

  it("opens Durable Main on feed rows and excludes the legacy compaction summary", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Pear agent", durable: true });
    fetchFullHistoryMock.mockResolvedValue({
      messages: [{ role: "system", content: [{ type: "text", text: "[COMPACTED CONTEXT SUMMARY] Private notes" }], timestamp: 1 }],
      sessionId: "durable-main",
    });
    const tail: FeedWindow = {
      items: [
        { id: "m_1", role: "user", sender: "Avery", surface: "slack", text: "Count the pears", timestamp: 10 },
        { id: "m_8", role: "seam", text: "Context compacted", timestamp: 19, reason: "threshold", carried: { firstKept: "m_1", indexed: 2 } },
        { id: "m_3", role: "assistant", text: "Four pears", timestamp: 20, toolCallCount: 0 },
      ],
      hasBefore: false, hasAfter: false, live: null,
    };
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => Response.json(String(url).includes("/feed?") ? tail : {}));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = await renderDurableView();
    await waitFor(() => expect(queryByText(container, "Four pears")).not.toBeNull());
    expect(fetchMock).toHaveBeenCalledWith("/api/agents/agent-1/feed?limit=50", expect.anything());
    expect(fetchFullHistoryMock).not.toHaveBeenCalled();
    expect(queryByText(container, "Private notes")).toBeNull();
    const seam = getByRole(container, "button", { name: /Memory refreshed/ });
    const divider = seam.closest<HTMLElement>(".feed-refresh")!;
    expect(container.querySelector(`#${seam.getAttribute("aria-describedby")}`)?.textContent).toContain("2 older requests indexed");
    const isOpen = () => divider.classList.contains("open");
    const pointer = (type: string, pointerType: string) => {
      const event = new MouseEvent(type);
      Object.defineProperty(event, "pointerType", { value: pointerType });
      divider.dispatchEvent(event);
    };
    seam.focus();
    expect(isOpen()).toBe(true);
    fireEvent.keyDown(seam, { key: "Escape" });
    expect(isOpen()).toBe(false);
    fireEvent.click(seam);
    expect(isOpen()).toBe(true);
    fireEvent.click(seam);
    expect(isOpen()).toBe(false);
    seam.blur();
    pointer("pointerenter", "mouse");
    expect(isOpen()).toBe(true);
    pointer("pointerleave", "mouse");
    expect(isOpen()).toBe(false);
    pointer("pointerenter", "touch");
    expect(isOpen()).toBe(false);
    // A tap focuses, then clicks: it opens once instead of opening and closing.
    pointer("pointerleave", "mouse");
    const tap = new MouseEvent("pointerdown", { bubbles: true });
    Object.defineProperty(tap, "pointerType", { value: "touch" });
    seam.dispatchEvent(tap);
    seam.focus();
    fireEvent.click(seam);
    expect(isOpen()).toBe(true);
    seam.blur();
    expect(isOpen()).toBe(false);
    // A mouse click after hovering keeps the tooltip open instead of toggling it shut.
    pointer("pointerenter", "mouse");
    const press = new MouseEvent("pointerdown", { bubbles: true });
    Object.defineProperty(press, "pointerType", { value: "mouse" });
    seam.dispatchEvent(press);
    fireEvent.click(seam);
    expect(isOpen()).toBe(true);
    expect(queryByText(container, "Context compacted")).toBeNull();
    expect(seam.compareDocumentPosition(queryByText(container, "Four pears")!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it.each(["reconnect", "404"] as const)("removes Reopen without leaving Main: %s", async (mode) => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const row: FeedItem = { id: "m_2", role: "event", kind: "thread-closed", timestamp: 2,
      title: "Gate", text: "The gate is locked.", threadId: "gate", closeKey: "gate-close" };
    const latest: FeedItem = { id: "m_3", role: "assistant", timestamp: 3, text: "Ready.", toolCallCount: 0 };
    const closed = { id: "gate", title: "Gate", closed: true, preview: "", createdAt: 1, lastActivityAt: 2, generation: 1 };
    let deleted = false;
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).endsWith("/threads/gate/reopen")) return Response.json({ error: "Thread not found" }, { status: 404 });
      if (String(url).includes("/feed?")) return Response.json(feedWindow([row, latest]));
      return Response.json(String(url).endsWith("/threads") ? deleted ? [] : [closed] : {});
    });
    vi.stubGlobal("fetch", fetchMock);
    const socket = installFeedSocket();
    await seedDurableMode(true);
    const { container } = renderView();
    await waitFor(() => expect(queryByRole(container, "button", { name: "Reopen" })).not.toBeNull());
    const route = "/api/agents/agent-1/threads/gate/reopen";
    if (mode === "404") {
      getByRole(container, "button", { name: "Reopen" }).click();
      await waitFor(() => expect(queryByText(container, "Thread not found")).not.toBeNull());
      expect(fetchMock).toHaveBeenCalledWith(route, expect.objectContaining({ method: "POST" }));
    } else {
      const first = socket();
      first.close();
      deleted = true;
      await vi.waitFor(() => expect(socket()).not.toBe(first), { timeout: 2_500 });
      socket().frame({ type: "feed_snapshot", agentId: "agent-1", seq: 1, items: [latest], hasBefore: true, live: null });
      await waitFor(() => expect(queryByRole(container, "button", { name: "Reopen" })).toBeNull());
      expect(fetchMock.mock.calls.some(([url]) => url === route)).toBe(false);
    }
    expect(queryByRole(container, "button", { name: "Reopen" })).toBeNull();
    expect(queryByText(container, "The gate is locked.", { exact: false })).not.toBeNull();
    expect(routeState.thread).toBeUndefined();
  });

  it("opens a run bookmark with a read-only transcript and tool detail", async () => {
    history.replaceState(null, "", "/chat/agent-1?run=job%3Aorchard%3A1");
    const detail: FeedDetail = {
      id: "m_2", timestamp: 2, text: "Three pears.", reasoning: [],
      toolCalls: [
        { id: "inventory", name: "inventory", status: "done", isError: false },
        { id: "count", parentToolCallId: "inventory", name: "count_pears", status: "done", isError: false, result: { text: "Three tagged pears in bin 4" } },
      ],
    };
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes("/feed/messages/")) return Response.json(detail);
      if (String(url).includes("/feed?")) return Response.json({
        ...feedWindow([
          { id: "m_1", role: "user", sender: "Orchard inventory", text: "Count pears.", timestamp: 1 },
          { id: "m_2", role: "assistant", text: "Three pears.", timestamp: 2, toolCallCount: 2 },
        ]),
        run: { name: "Orchard inventory", surface: "job", startedAt: 1, status: "done" },
      });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);
    observeFeedRows();
    const { container } = renderView();
    await waitFor(() => expect(queryByText(container, "Three pears.")).not.toBeNull());
    expect(queryByText(container, /Scheduled run.*read-only/)).not.toBeNull();
    expect(getByRole(container, "link", { name: "Back to Main" }).getAttribute("href")).toBe("/chat/agent-1");
    expect(queryByRole(container, "textbox")).toBeNull();
    expect(queryByRole(container, "button", { name: "Send" })).toBeNull();
    expect(queryByRole(container, "button", { name: "Start a thread from here" })).toBeNull();
    expect(queryByRole(container, "button", { name: "Copy reply" })).not.toBeNull();
    expect(subscribeToRealtimeMock).not.toHaveBeenCalled();
    await waitFor(() => expect(queryByRole(container, "button", { name: /Worked.*2 tool calls/ })).not.toBeNull());
    expect(fetchMock).toHaveBeenCalledWith("/api/agents/agent-1/feed/messages/m_2?run=job%3Aorchard%3A1", expect.anything());
    fireEvent.click(getByRole(container, "button", { name: /Worked.*2 tool calls/ }));
    fireEvent.click(getByRole(container, "button", { name: "Called tools" }));
    fireEvent.click(getByText(container, "1 nested tool call"));
    fireEvent.click(getByRole(container, "button", { name: /count[ _]pears/i }));
    expect(getByText(container, "Three tagged pears in bin 4")).not.toBeNull();
  });

  it.each([
    ["bare Main route", ""],
    ["explicit durable-main selector", "?session=durable-main"],
  ])("keeps the Main draft and attachment through a run visit from the %s and releases the file when the chat route ends", async (_name, search) => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const run = { name: "Orchard inventory", surface: "job", startedAt: 1, status: "done" };
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).endsWith("/threads")) return Response.json([]);
      if (String(url).includes("/feed?")) {
        return Response.json(window.location.search.includes("run=") ? { ...feedWindow([]), run } : feedWindow([]));
      }
      return Response.json({});
    }));
    await seedDurableMode(true);
    routeState.session = search ? "durable-main" : undefined;
    history.replaceState(null, "", `/chat/agent-1${search}`);
    const { container, dispose } = renderView();
    try {
      await tick();
      const textbox = () => getByRole(container, "textbox") as HTMLTextAreaElement;
      fireEvent.input(textbox(), { target: { value: "Remember the pears" } });
      textbox().dispatchEvent(createFileDragEvent("drop", [new File(["x"], "pears.png", { type: "image/png" })]));
      expect(queryByRole(container, "button", { name: "Remove pears.png" })).not.toBeNull();

      routeState.session = undefined;
      history.replaceState(null, "", "/chat/agent-1?run=job%3Aorchard%3A1");
      setRouteVersion((value) => value + 1);
      await waitFor(() => expect(queryByRole(container, "link", { name: "Back to Main" })).not.toBeNull());
      expect(URL.revokeObjectURL).not.toHaveBeenCalled();

      history.replaceState(null, "", "/chat/agent-1");
      setRouteVersion((value) => value + 1);
      await waitFor(() => expect(queryByRole(container, "textbox")).not.toBeNull());
      expect(textbox().value).toBe("Remember the pears");
      expect(queryByRole(container, "button", { name: "Remove pears.png" })).not.toBeNull();
      expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview");
  });

  it("releases an unsent Draft tab composer when the Draft is gone after a run visit", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const run = { name: "Orchard inventory", surface: "job", startedAt: 1, status: "done" };
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).endsWith("/threads")) return Response.json([]);
      if (String(url).includes("/feed?")) {
        return Response.json(window.location.search.includes("run=") ? { ...feedWindow([]), run } : feedWindow([]));
      }
      return Response.json({});
    }));
    await seedDurableMode(true);
    routeState.session = undefined;
    history.replaceState(null, "", "/chat/agent-1");
    const { container, dispose } = renderView();
    try {
      await tick();
      const button = (name: string) => getByRole(container, "button", { name });
      const textbox = () => getByRole(container, "textbox") as HTMLTextAreaElement;
      button("New thread").click();
      fireEvent.input(textbox(), { target: { value: "Unsent draft" } });
      textbox().dispatchEvent(createFileDragEvent("drop", [new File(["x"], "draft.png", { type: "image/png" })]));
      expect(queryByRole(container, "button", { name: "Remove draft.png" })).not.toBeNull();
      fireEvent.click(getByRole(container, "tab", { name: "Main" }));
      expect(queryByRole(container, "tab", { name: "Draft", selected: false })).not.toBeNull();
      expect(URL.revokeObjectURL).not.toHaveBeenCalled();

      history.replaceState(null, "", "/chat/agent-1?run=job%3Aorchard%3A1");
      setRouteVersion((value) => value + 1);
      await waitFor(() => expect(queryByRole(container, "link", { name: "Back to Main" })).not.toBeNull());
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview");
      history.replaceState(null, "", "/chat/agent-1");
      setRouteVersion((value) => value + 1);
      await waitFor(() => expect(queryByRole(container, "textbox")).not.toBeNull());
      button("New thread").click();
      expect(textbox().value).toBe("");
      expect(queryByRole(container, "button", { name: "Remove draft.png" })).toBeNull();
    } finally {
      dispose();
    }
  });

  it("keeps a second Draft composer when the first Draft's thread creation finishes after a run visit", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const run = { name: "Orchard inventory", surface: "job", startedAt: 1, status: "done" };
    const newThread = { id: "glaze", title: "Glaze", closed: false, generation: 1, createdAt: 1, order: 1, lastActivityAt: 1 };
    let finishCreate!: (response: Response) => void;
    const posts: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const path = String(url);
      if (path.endsWith("/threads")) {
        if (init?.method !== "POST") return Response.json([]);
        return new Promise<Response>((resolve) => { finishCreate = resolve; });
      }
      if (path.endsWith("/messages") && init?.method === "POST") {
        posts.push(path);
        return Response.json({ status: "accepted", submissionId: 1 }, { status: 202 });
      }
      if (path.includes("/feed?")) {
        return Response.json(window.location.search.includes("run=") ? { ...feedWindow([]), run } : feedWindow([]));
      }
      return Response.json({});
    }));
    await seedDurableMode(true);
    routeState.session = undefined;
    history.replaceState(null, "", "/chat/agent-1");
    const { container, dispose } = renderView();
    try {
      await tick();
      const button = (name: string) => getByRole(container, "button", { name });
      const tab = (name: string) => getByRole(container, "tab", { name });
      const textbox = () => getByRole(container, "textbox") as HTMLTextAreaElement;
      const visit = async (search: string) => {
        history.replaceState(null, "", "/chat/agent-1" + search);
        setRouteVersion((value) => value + 1);
        await tick();
      };
      button("New thread").click();
      fireEvent.input(textbox(), { target: { value: "First message" } });
      button("Send message").click();
      await waitFor(() => expect(finishCreate).toBeTypeOf("function"));
      fireEvent.click(tab("Main"));
      await visit("?run=job%3Aorchard%3A1");
      await waitFor(() => expect(queryByRole(container, "link", { name: "Back to Main" })).not.toBeNull());
      await visit("");
      await waitFor(() => expect(queryByRole(container, "textbox")).not.toBeNull());
      button("New thread").click();
      fireEvent.input(textbox(), { target: { value: "Second draft" } });
      textbox().dispatchEvent(createFileDragEvent("drop", [new File(["x"], "second.png", { type: "image/png" })]));
      expect(queryByRole(container, "button", { name: "Remove second.png" })).not.toBeNull();

      finishCreate(Response.json(newThread, { status: 201 }));
      await waitFor(() => expect(posts).toHaveLength(1));
      await tick();
      fireEvent.click(tab("Main"));
      fireEvent.click(tab("Draft"));
      expect(textbox().value).toBe("Second draft");
      expect(queryByRole(container, "button", { name: "Remove second.png" })).not.toBeNull();
    } finally {
      dispose();
    }
  });

  it("does not carry a non-Durable draft and attachment into another agent after a run visit", async () => {
    fetchAgentMock.mockImplementation(async (id: string) => ({ id, name: id, durable: id === "agent-b" }));
    const run = { name: "Orchard inventory", surface: "job", startedAt: 1, status: "done" };
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes("/feed?")) {
        return Response.json(window.location.search.includes("run=") ? { ...feedWindow([]), run } : feedWindow([]));
      }
      return Response.json({});
    }));
    const { container } = renderView();
    const go = async (agentId: string, search = "") => {
      routeState.agentId = agentId;
      history.replaceState(null, "", `/chat/${agentId}${search}`);
      setRouteAgentVersion((value) => value + 1);
      setRouteVersion((value) => value + 1);
      await tick();
    };
    const textbox = () => getByRole(container, "textbox") as HTMLTextAreaElement;
    await waitFor(() => expect(queryByRole(container, "textbox")).not.toBeNull());
    fireEvent.input(textbox(), { target: { value: "Only for A" } });
    await tick();
    pasteFiles(textbox(), [new File(["x"], "a.png", { type: "image/png" })]);
    await waitFor(() => expect(queryByRole(container, "button", { name: "Remove a.png" })).not.toBeNull());

    await go("agent-b", "?run=job%3Aorchard%3A1");
    await waitFor(() => expect(queryByRole(container, "link", { name: "Back to Main" })).not.toBeNull());
    await go("agent-c");
    await waitFor(() => expect(queryByRole(container, "textbox")).not.toBeNull());
    expect(textbox().value).toBe("");
    expect(queryByRole(container, "button", { name: "Remove a.png" })).toBeNull();
  });

  it("rejects a run page without run metadata from an older linked gateway", async () => {
    history.replaceState(null, "", "/chat/agent-1?run=job%3Aorchard%3A1");
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes("/feed?")) return Response.json(feedWindow([
        { id: "m_1", role: "assistant", text: "Main answer.", timestamp: 1, toolCallCount: 1 },
      ]));
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);
    observeFeedRows();
    const { container } = renderView();
    await waitFor(() => expect(queryByRole(container, "alert")).not.toBeNull());
    expect(queryByText(container, "Main answer.")).toBeNull();
    expect(queryByText(container, "Run, read-only")).not.toBeNull();
    expect(queryByRole(container, "link", { name: "Back to Main" })).not.toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/feed/messages/"))).toBe(false);
  });

  it.each(["missing", "timeout"])("keeps Back to Main available when the run read fails: %s", async (failure) => {
    history.replaceState(null, "", "/chat/agent-1?run=unknown");
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    try {
      vi.stubGlobal("fetch", vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        if (failure === "missing") return new Response(null, { status: 404 });
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        });
      }));
      const { container } = renderView();
      expect(queryByRole(container, "link", { name: "Back to Main" })).not.toBeNull();
      if (failure === "timeout") {
        await waitFor(() => expect(timeout).toHaveBeenCalledWith(15_000));
        deadline.abort(new DOMException("Timeout", "TimeoutError"));
      }
      await waitFor(() => expect(queryByRole(container, "alert")).not.toBeNull());
      expect(queryByRole(container, "textbox")).toBeNull();
      expect(queryByRole(container, "link", { name: "Back to Main" })).not.toBeNull();
    } finally {
      timeout.mockRestore();
    }
  });

  it.each([
    { agentId: "agent-1", routeId: "agent-1" },
    { agentId: "agent-1@desk", routeId: "agent-1%40desk" },
  ])("opens a local legacy bookmark read-only before continuing ($agentId)", async ({ agentId, routeId }) => {
    let resolveAgent!: (value: { id: string; name: string; durable: true }) => void;
    fetchAgentMock.mockImplementation(() => new Promise((resolve) => { resolveAgent = resolve; }));
    setCapabilitiesForTests({ agents: [agentId] });
    routeState.agentId = routeId;
    routeState.session = "tile#plan%23";
    history.replaceState(null, "", `/chat/${routeId}?session=tile%23plan%2523#legacy-message=3`);
    const viewer = `/api/agents/${routeId}/legacy-sessions/tile%23plan%2523`;
    let finishContinue!: (value: Response) => void;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input === viewer) return Response.json({
        agentId, sessionId: "tile#plan%23", title: "Tile samples", archived: true,
        messages: [
          { role: "system", content: [{ type: "text", text: "Internal note" }], timestamp: 1 },
          { role: "user", content: [{ type: "text", text: "Check the tile stock." }], timestamp: 2 },
          { role: "toolResult", content: [{ type: "text", text: "Shelf checked." }], timestamp: 3, toolCallId: "stock", toolName: "count" },
          { role: "assistant", content: [{ type: "text", text: "Blue tiles are in stock." }], timestamp: 4 },
          { role: "user", content: [{ type: "text", text: "Set them aside." }], timestamp: 4 },
        ],
      });
      if (input === viewer + "/continue" && init?.method === "POST") {
        return new Promise<Response>((resolve) => { finishContinue = resolve; });
      }
      return Response.json({});
    });
    const scrolled: string[] = [];
    vi.mocked(Element.prototype.scrollIntoView).mockImplementation(function (this: Element) {
      scrolled.push(this.textContent ?? "");
    });
    vi.stubGlobal("fetch", fetchMock);
    const { container } = renderView();
    await tick();
    expect(subscribeToRealtimeMock).not.toHaveBeenCalled();
    expect(subscribeToSessionMock).not.toHaveBeenCalled();
    resolveAgent({ id: agentId, name: "Orchard", durable: true });
    await waitFor(() => expect(queryByText(container, "Older chat, read-only")).not.toBeNull());
    expect(queryByRole(container, "heading", { name: "Tile samples" })).not.toBeNull();
    expect(queryByRole(container, "textbox")).toBeNull();
    expect(queryByRole(container, "button", { name: "Send" })).toBeNull();
    expect(streamMessageMock).not.toHaveBeenCalled();
    expect(fetchFullHistoryMock).not.toHaveBeenCalled();
    expect(fetchSimpleHistoryMock).not.toHaveBeenCalled();
    expect(subscribeToRealtimeMock).not.toHaveBeenCalled();
    expect(subscribeToSessionMock).not.toHaveBeenCalled();
    expect(queryByText(container, "Check the tile stock.")).not.toBeNull();
    const answer = queryByText(container, "Blue tiles are in stock.");
    expect(answer?.closest(".legacy-message-highlight")).not.toBeNull();
    expect(queryByText(container, "Set them aside.")?.closest(".legacy-message-highlight")).toBeNull();
    await vi.waitFor(() => expect(scrolled).toEqual([expect.stringContaining("Blue tiles are in stock.")]));

    const button = getByRole(container, "button", { name: "Continue" }) as HTMLButtonElement;
    button.click();
    expect(button.disabled).toBe(true);
    button.click();
    expect(fetchMock.mock.calls.filter(([url]) => url === viewer + "/continue")).toHaveLength(1);
    finishContinue(new Response(null, { status: 503 }));
    await waitFor(() => expect(queryByRole(container, "alert")?.textContent).toContain("Could not continue"));
    expect(queryByText(container, "Blue tiles are in stock.")).not.toBeNull();
    expect(button.disabled).toBe(false);
    expect(navigateMock).not.toHaveBeenCalled();

    button.click();
    finishContinue(Response.json({ id: "new private#thread" }, { status: 201 }));
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith(`/chat/${routeId}?thread=new%20private%23thread`));
  });

  it("opens a linked Durable message, pages in both directions, and falls back on a missing hash", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const selector = new URL(String(input), "http://localhost").searchParams;
      if (selector.has("around")) {
        return selector.get("around") === "m_3"
          ? Response.json(feedWindow([feedMessage(3), feedMessage(4)], true, true))
          : new Response(null, { status: 404 });
      }
      if (selector.has("before")) return Response.json(feedWindow([feedMessage(2)], false, true));
      if (selector.has("after")) return Response.json(feedWindow([feedMessage(5)]));
      return Response.json(feedWindow([feedMessage(5)]));
    });
    const socket = installFeedSocket();
    vi.stubGlobal("fetch", fetchMock);
    moveToMessage("m_3");
    const { container } = await renderDurableView();
    await waitFor(() => expect(queryByText(container, "Orchard request 3")).not.toBeNull());
    const messages = container.querySelector<HTMLDivElement>(".messages")!;
    await waitFor(() => expect(queryByText(container, "Orchard request 3")?.closest(".feed-flash")).not.toBeNull());
    expect(queryByRole(container, "button", { name: "Jump to latest" })).not.toBeNull();
    fireEvent.wheel(messages, { deltaY: -100 });
    await waitFor(() => expect(queryByText(container, "Orchard request 2")).not.toBeNull());
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("before=m_3"))).toBe(true);
    fireEvent.wheel(messages, { deltaY: 100 });
    await waitFor(() => expect(queryByText(container, "Orchard request 5")).not.toBeNull());
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("after=m_4"))).toBe(true);
    expect(queryByRole(container, "button", { name: "Jump to latest" })).toBeNull();

    socket().frame({
      type: "feed_snapshot", agentId: "agent-1", seq: 1, hasBefore: true, live: null, items: [feedMessage(5)],
    });
    moveToMessage("m_404");
    await waitFor(() => expect(queryByText(container, "Message not found.")).not.toBeNull());
    expect(queryByText(container, "Orchard request 5")).not.toBeNull();
    expect(queryByText(container, "Orchard request 3")).toBeNull();
  });

  it.each(["main", "thread:seedlings"])("updates subagent progress from the %s subscription and while it is quiet", async (conversation) => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const thread = conversation.startsWith("thread:");
    if (thread) routeState.thread = "seedlings";
    const startedAt = new Date(Date.now() - 42_000).toISOString();
    const run = { id: "survey", label: "Survey", status: "running", mode: "async", toolCallId: "survey-call",
      profile: "Researcher", cli: "codex", model: "fixture-model", startedAt, prompt: "Check trees." };
    let latest = "Checking the trees";
    let stopped = false;
    const firstLog = "Working notes from the orchard.";
    const nextLog = "Found the final tray.";
    let finishLog!: (response: Response) => void;
    const pendingLog = new Promise<Response>((resolve) => { finishLog = resolve; });
    const requestedCursors: string[] = [];
    const call = { id: run.toolCallId, name: "subagent", status: "done", isError: false,
      arguments: { action: "start", label: run.label, prompt: "Compare the seedlings.", mode: "async" } } as const;
    const answer = { id: "m_answer", role: "assistant", text: "Survey dispatched.", timestamp: 2, toolCallCount: 1 } as const;
    const socket = installFeedSocket();
    const event = { type: "subagent_changed", agentId: "agent-1", runId: run.id, status: "running" } as const;
    const emit = () => {
      if (thread) {
        const callbacks = subscribeToSessionMock.mock.calls.at(-1)?.[2] as SubscriptionCallbacks;
        callbacks.onSubagentChanged?.(event);
      } else socket().frame(event);
    };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.endsWith("/agents/agent-1/settings")) return Response.json({
        name: "Orchard", canEditAgent: true, skills: { global: [], agent: [], user: [] },
      });
      if (url.pathname.endsWith("/agent-management/models")) return Response.json({ models: [] });
      if (url.pathname.endsWith("/memory")) return Response.json({
        topics: [], plan: { goals: [], nextSteps: [], updatedAt: null },
        gauge: { inputTokens: 0, ceilingTokens: null },
      });
      if (url.pathname.endsWith("/subagents")) {
        expect(url.searchParams.get("conversation")).toBe(conversation);
        return Response.json({ items: [{ ...run, updates: [{ text: latest, at: startedAt, kind: "text" }],
          ...(stopped && { status: "interrupted", finishedAt: new Date().toISOString() }) }] });
      }
      if (url.pathname.endsWith("/survey/logs")) {
        requestedCursors.push(url.searchParams.get("since") ?? "");
        if (requestedCursors.length === 1) return pendingLog;
        return Response.json({ events: [{ type: "assistant", text: nextLog }], cursor: 35 });
      }
      if (url.pathname.endsWith("/survey/interrupt") && init?.method === "POST") {
        stopped = true;
        return Response.json({ ...run, status: "interrupted" });
      }
      if (url.pathname.endsWith("/messages/m_answer")) return Response.json({
        ...answer, reasoning: [], toolCalls: [call], parts: [{ type: "tool", call }],
      });
      return Response.json(feedWindow([answer]));
    }));
    observeFeedRows();
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const clipboard = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: clipboard } });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { container } = await renderDurableView();
      await waitFor(() => expect(queryByRole(container, "button", { name: /Subagent Survey working.*Checking the trees/ })).not.toBeNull());
      latest = "Counting sample trays";
      emit();
      await waitFor(() => expect(queryByRole(container, "button", { name: /Subagent Survey working.*Counting sample trays/ })).not.toBeNull());
      latest = "Comparing plots";
      await vi.advanceTimersByTimeAsync(5000);
      await waitFor(() => expect(queryByRole(container, "button", { name: /Subagent Survey working.*Comparing plots/ })).not.toBeNull());
      const show = getByRole(container, "button", { name: "Show" });
      expect(getByRole(container, "button", { name: /Subagent Survey working.*0:4[2-9]$/ })).toBeTruthy();
      fireEvent.click(show);
      const expanded = getByRole(container, "button", { name: /Subagent Survey working/, expanded: true });
      fireEvent.click(expanded);
      expect(queryByText(container, "Compare the seedlings.")).toBeNull();
      fireEvent.click(show);
      expect(getByRole(container, "button", { name: /Subagent Survey working/, expanded: true })).toBeTruthy();
      expect(getByText(container, "Researcher · Codex · fixture-model · Runs in the background, reports back here")).toBeTruthy();
      expect(getByText(container, "Compare the seedlings.")).toBeTruthy();
      expect(getByText(container, "Comparing plots…")).toBeTruthy();
      fireEvent.click(getByRole(container, "button", { name: "Copy run ID" }));
      expect(clipboard).toHaveBeenCalledWith("survey");
      const memory = getByRole(container, "button", { name: "Memory" });
      if (!thread) {
        const toggle = getByRole(container, "button", { name: "Settings" });
        toggle.click();
        const panel = getByRole(container, "region", { name: "Settings" });
        const name = await within(panel).findByRole<HTMLInputElement>("textbox", { name: "Name" });
        fireEvent.input(name, { target: { value: "Draft orchard" } });
        for (const attempt of [
          () => memory.click(),
          () => getByRole(panel, "button", { name: "Close panel" }).click(),
          () => toggle.click(),
          () => fireEvent.keyDown(name, { key: "Escape" }),
          () => fireEvent.keyDown(name, { key: ".", ctrlKey: true }),
          () => getByRole(container, "button", { name: "View log" }).click(),
        ]) {
          attempt();
          const prompt = getByRole(document.body, "alertdialog", { name: "Discard unsaved changes?" });
          getByRole(prompt, "button", { name: "Keep editing" }).click();
          expect(name.value).toBe("Draft orchard");
          expect(toggle.getAttribute("aria-pressed")).toBe("true");
          expect(queryByRole(container, "complementary", { name: "Subagent log" })).toBeNull();
        }
        memory.click();
        getByRole(getByRole(document.body, "alertdialog", { name: "Discard unsaved changes?" }), "button", { name: "Discard" }).click();
      } else memory.click();
      expect(getByRole(container, "region", { name: "Memory" })).toBeTruthy();
      fireEvent.click(getByRole(container, "button", { name: "View log" }));
      expect(queryByRole(container, "region", { name: "Memory" })).toBeNull();
      expect(getByRole(getByRole(container, "complementary", { name: "Subagent log" }), "heading", { name: "Survey · Log" })).toBeTruthy();
      expect(memory.getAttribute("aria-pressed")).toBe("false");
      await waitFor(() => expect(queryByText(container, "Loading log…")).not.toBeNull());
      emit();
      emit();
      await tick();
      expect(requestedCursors).toEqual(["0"]);
      finishLog(Response.json({ events: [{ type: "assistant", text: firstLog }], cursor: 15 }));
      await waitFor(() => expect(queryByText(container, nextLog)).not.toBeNull());
      expect(getByText(container, firstLog)).toBeTruthy();
      expect(requestedCursors).toEqual(["0", "15"]);
      fireEvent.click(getByRole(container, "button", { name: "Close log" }));
      expect(queryByRole(container, "complementary", { name: "Subagent log" })).toBeNull();
      fireEvent.click(getByRole(container, "button", { name: "Stop subagent" }));
      await waitFor(() => expect(queryByRole(container, "button", { name: /Subagent Survey stopped after/ })).not.toBeNull());
      expect(queryByRole(container, "button", { name: "Show" })).toBeNull();
      expect(queryByRole(container, "button", { name: "Stop subagent" })).toBeNull();
    } finally {
      vi.useRealTimers();
      canvas.mockRestore();
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("jumps to latest when only an older subagent report is present, then flashes the matching attempt", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const attempt = new Date(2026, 11, 1, 20, 1).toISOString();
    const run = { id: "run-survey", label: "Survey", status: "done", mode: "async", toolCallId: "resume-survey",
      startedAt: attempt, finishedAt: new Date(2026, 11, 1, 20, 2, 12).toISOString(),
      prompt: "Check trees.", output: "The map is ready. The notes are filed." };
    const call = { id: run.toolCallId, name: "subagent", status: "done", isError: false,
      arguments: { action: "resume", runId: run.id, prompt: "Check the trees again." } } as const;
    const answer = { id: "m_answer", role: "assistant", text: "Survey resumed.", timestamp: 2, toolCallCount: 1 } as const;
    const older = { id: "m_older", role: "event", kind: "subagent", run: run.id, status: "done",
      label: run.label, attempt: "2026-12-01T09:00:00.000Z", timestamp: 3, text: "The earlier survey is done." } as const;
    const matching = { ...older, id: "m_matching", attempt, timestamp: 5, text: "The new survey is done." };
    const items: FeedItem[] = [answer, older, feedMessage(4)];
    const socket = installFeedSocket();
    const read = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.endsWith("/subagents")) return Response.json({ items: [run] });
      if (url.pathname.endsWith("/messages/m_answer")) return Response.json({
        ...answer, reasoning: [], toolCalls: [call], parts: [{ type: "tool", call }],
      });
      if (url.searchParams.has("around")) return Response.json(feedWindow([answer, older], false, true));
      return Response.json(feedWindow(items));
    });
    vi.stubGlobal("fetch", read);
    observeFeedRows();
    moveToMessage(answer.id);
    const { container } = await renderDurableView();
    await waitFor(() => expect(socket()).toBeDefined());
    socket().frame({ type: "feed_snapshot", agentId: "agent-1", seq: 1, hasBefore: false, items, live: null });
    await waitFor(() => expect(queryByRole(container, "button", { name: "See report" })).not.toBeNull());
    const finished = getByRole(container, "button", { name: /Subagent Survey finished in 1m 12s.*The map is ready.*8:02\s*pm/i });
    fireEvent.click(finished);
    expect(getByRole(container, "button", { name: /Subagent Survey finished.*The map is ready/, expanded: true })).toBeTruthy();
    expect(getByText(container, "The map is ready. The notes are filed.")).toBeTruthy();
    getByRole(container, "button", { name: "See report" }).click();
    await waitFor(() => expect(queryByText(container, "Orchard request 4")).not.toBeNull());
    expect(container.querySelector('[data-feed-message="m_older"]')?.classList.contains("feed-flash")).toBe(false);

    socket().frame({ type: "feed_snapshot", agentId: "agent-1", seq: 2, hasBefore: false, items: [...items, matching], live: null });
    await waitFor(() => expect(container.querySelector('[data-feed-message="m_matching"]')).not.toBeNull());
    getByRole(container, "button", { name: "See report" }).click();
    await waitFor(() => expect(container.querySelector('[data-feed-message="m_matching"].feed-flash')).not.toBeNull());
    expect(container.querySelector('[data-feed-message="m_older"].feed-flash')).toBeNull();
  });

  it("counts 51 observed arrivals while detached and jumps to the live tail without refetching", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const socket = installFeedSocket();
    const read = vi.fn(async () => Response.json(feedWindow([feedMessage(3)], true, true)));
    vi.stubGlobal("fetch", read);
    moveToMessage("m_3");
    const { container } = await renderDurableView();
    await waitFor(() => expect(queryByRole(container, "button", { name: "Jump to latest" })).not.toBeNull());
    socket().frame({
      type: "feed_snapshot", agentId: "agent-1", seq: 1, hasBefore: true, live: null, items: [feedMessage(50)],
    });
    expect(queryByRole(container, "button", { name: "Jump to latest" })).not.toBeNull();
    for (let index = 51; index <= 101; index++) {
      socket().frame({
        type: "feed_delta", agentId: "agent-1", seq: index - 49, hasBefore: true, live: null,
        upsert: [feedMessage(index)], dropBefore: `m_${Math.max(50, index - 49)}`,
      });
    }
    expect(queryByText(container, "Orchard request 101")).toBeNull();
    const beforeJump = read.mock.calls.length;
    getByRole(container, "button", { name: /Jump to latest.*51 new messages/ }).click();
    await waitFor(() => expect(queryByText(container, "Orchard request 101")).not.toBeNull());
    expect(read.mock.calls).toHaveLength(beforeJump);
    expect(queryByRole(container, "button", { name: /Jump to latest/ })).toBeNull();
  });

  it("sends once from an older window and follows only the feed for the live reply", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const socket = installFeedSocket();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(feedWindow([feedMessage(3)], true, true))));
    moveToMessage("m_3");
    const { container } = await renderDurableView();
    await waitFor(() => expect(queryByRole(container, "button", { name: "Jump to latest" })).not.toBeNull());
    socket().frame({
      type: "feed_snapshot", agentId: "agent-1", seq: 1, hasBefore: true, live: null, items: [feedMessage(50)],
    });
    const composer = getByRole(container, "textbox");
    fireEvent.input(composer, { target: { value: "Weigh the pears" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(streamMessageMock).toHaveBeenCalledOnce());
    expect(streamMessageMock.mock.calls[0][1]).toBe("Weigh the pears");
    expect(queryByText(container, "Orchard request 3")).toBeNull();
    expect(queryByText(container, "Orchard request 50")).not.toBeNull();
    expect(queryByRole(container, "button", { name: /Jump to latest/ })).toBeNull();

    streamMessageMock.mock.calls[0][3]("Private compatibility bubble");
    socket().frame({
      type: "feed_delta", agentId: "agent-1", seq: 2, hasBefore: true, upsert: [],
      live: { runId: "pear-run", text: "Weighing pears", reasoning: [], toolCalls: [] },
    });
    expect(queryByText(container, "Private compatibility bubble")).toBeNull();
    expect(queryAllByText(container, "Weighing pears")).toHaveLength(1);
  });

  it.each([
    { text: "The pears are ripe.", reasoning: [], toolCalls: [] },
    { text: "", reasoning: ["Check their weight."], toolCalls: [] },
    { text: "", reasoning: [], toolCalls: [{ id: "weigh", name: "weigh_pears", status: "running" as const, isError: false }] },
  ])("shows a Main send before the feed and replaces the dots with live content (%#)", async (live) => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const socket = installFeedSocket();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(feedWindow([feedMessage(1)]))));
    const { container } = await renderDurableView();
    await waitFor(() => expect(queryByText(container, "Orchard request 1")).not.toBeNull());

    const composer = getByRole(container, "textbox");
    fireEvent.input(composer, { target: { value: "Weigh these pears" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(queryByText(container, "Weigh these pears")).not.toBeNull();
    expect(queryByRole(container, "status", { name: "Working" })).not.toBeNull();

    socket().frame({
      type: "feed_snapshot", agentId: "agent-1", seq: 1, hasBefore: false,
      items: [feedMessage(1), { ...feedMessage(2), text: "Weigh these pears" }], live: null,
    });
    expect(queryAllByText(container, "Weigh these pears")).toHaveLength(1);
    expect(queryByRole(container, "status", { name: "Working" })).not.toBeNull();
    socket().frame({
      type: "feed_delta", agentId: "agent-1", seq: 2, hasBefore: false, upsert: [],
      live: { runId: "pears", ...live },
    });
    expect(queryByRole(container, "status", { name: "Working" })).toBeNull();
    if (live.text) expect(queryByText(container, live.text)).not.toBeNull();
    else expect(queryByRole(container, "button", { name: /^Working/ })).not.toBeNull();
  });

  it("shows a tool once live and loads its settled result even when the reply text is unchanged", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    setDetailLevel("full");
    const socket = installFeedSocket();
    const tool = { id: "pear-tool", name: "weigh_pears", status: "running" as const, isError: false };
    const answer: FeedItem = { id: "m_2", role: "assistant", text: "Weighing pears", timestamp: 2, toolCallCount: 1 };
    const live = { runId: "pear-run", text: "", reasoning: [], toolCalls: [tool] };
    let settled = false;
    let detailsRead = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).endsWith("/messages/m_2")) {
        return Response.json({ ...feedWindow([feedMessage(1), answer]), live });
      }
      detailsRead++;
      return Response.json({
        id: "m_2", timestamp: 2, text: "Weighing pears", reasoning: [],
        toolCalls: [settled ? { ...tool, status: "done", result: { text: "Pears weigh six kilograms" } } : tool],
      });
    }));
    observeFeedRows();
    const { container } = await renderDurableView();
    await waitFor(() => expect(detailsRead).toBe(1));
    await tick();
    expect(queryAllByRole(container, "button", { name: /tool call/ })).toHaveLength(1);
    settled = true;
    socket().frame({
      type: "feed_snapshot", agentId: "agent-1", seq: 1, items: [feedMessage(1), answer], hasBefore: false, live: null,
    });
    await waitFor(() => expect(detailsRead).toBe(2));
    getByRole(container, "button", { name: "Worked · 1 tool call" }).click();
    getByRole(container, "button", { name: "Called tools" }).click();
    getByRole(container, "button", { name: /weigh[ _]pears/i }).click();
    await waitFor(() => expect(queryByText(container, "Pears weigh six kilograms")).not.toBeNull());
  });

  it("keeps one expanded Main trace across tool rounds and the first stored answer", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    setDetailLevel("full");
    const socket = installFeedSocket();
    const user = feedMessage(1);
    const first = { id: "weigh", name: "weigh_pears", status: "running" as const, isError: false };
    const second = { id: "pack", name: "pack_pears", status: "running" as const, isError: false };
    const answer: FeedItem = { id: "m_2", role: "assistant", text: "", timestamp: 2, toolCallCount: 1 };
    const detail = { id: "m_2", timestamp: 2, text: "", reasoning: ["Check the weight first."] };
    let releaseSecond!: (detail: FeedDetail) => void;
    const secondDetail = new Promise<FeedDetail>((resolve) => { releaseSecond = resolve; });
    const readAnswer = vi.fn()
      .mockResolvedValueOnce(Response.json({ ...detail, toolCalls: [first] }))
      .mockImplementation(async () => Response.json(await secondDetail));
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).endsWith("/messages/m_2")
      ? readAnswer()
      : Response.json(feedWindow([user]))));
    observeFeedRows();
    const { container } = await renderDurableView();
    await waitFor(() => expect(queryByText(container, "Orchard request 1")).not.toBeNull());
    const live = { runId: "pear-run", text: "", reasoning: [], toolCalls: [] };
    const frame = (seq: number, items: FeedItem[], activity: FeedWindow["live"]) => socket().frame({
      type: "feed_snapshot", agentId: "agent-1", seq, hasBefore: false, items, live: activity,
    });
    frame(1, [user], { ...live, reasoning: ["Check the weight first."] });
    const trace = getByRole(container, "button", { name: "Working" });

    // Event rows can land mid-turn, before and after the stored answer; neither may split it.
    const before: FeedItem = { id: "m_e1", role: "event", kind: "thread-closed", title: "Crate check", text: "", timestamp: 2 };
    const after: FeedItem = { id: "m_e2", role: "event", kind: "thread-closed", title: "Label check", text: "", timestamp: 3 };
    frame(2, [user, before, answer], { ...live, toolCalls: [first] });
    await waitFor(() => expect(readAnswer).toHaveBeenCalled());
    expect(getByRole(container, "button", { name: "Working · 1 tool call" })).toBe(trace);
    trace.click();
    frame(3, [user, before, answer], live);
    expect(queryByRole(container, "button", { name: "Calling tools" })).toBeNull();
    expect(getByRole(container, "button", { name: "Working · 1 tool call" })).toBe(trace);
    trace.click();
    getByRole(container, "button", { name: "Calling tools" }).click();
    expect(queryByRole(container, "button", { name: /weigh[ _]pears/i })).not.toBeNull();

    frame(4, [user, before, { ...answer, toolCallCount: 2 }, after], { ...live, toolCalls: [second] });
    const expectRunningTrace = () => {
      expect(queryAllByRole(container, "button", { name: /^Working|^Worked/ })).toEqual([trace]);
      expect(getByRole(container, "button", { name: "Working · 2 tool calls" })).toBe(trace);
      expect(queryByRole(container, "button", { name: /weigh[ _]pears/i })).not.toBeNull();
      expect(queryByRole(container, "button", { name: /pack[ _]pears/i })).not.toBeNull();
      expect(queryByRole(container, "status", { name: "Working" })).toBeNull();
    };
    expectRunningTrace();
    releaseSecond({
      ...detail,
      toolCalls: [{ ...first, status: "done", result: { text: "Six kilograms" } }, second],
    });
    getByRole(container, "button", { name: /weigh[ _]pears/i }).click();
    await waitFor(() => expect(queryByText(container, "Six kilograms")).not.toBeNull());
    expectRunningTrace();

    frame(5, [user, before, { ...answer, text: "NO_REPLY", toolCallCount: 2 }, after], null);
    const settled = getByRole(container, "button", { name: "Worked · 2 tool calls" });
    expect(settled).toBe(trace);
    const silentReply = getByText(container, "Orchard chose not to reply anything.");
    expect(settled.compareDocumentPosition(silentReply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(queryByText(container, "NO_REPLY")).toBeNull();
    expect(getByText(container, "Label check").compareDocumentPosition(silentReply)).toBe(Node.DOCUMENT_POSITION_PRECEDING);
  });

  it("uses the persisted tool list for the settled trace after showing nested live activity", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const socket = installFeedSocket();
    const call = { id: "parent", name: "orchard_execute", status: "running" as const, isError: false };
    const child = { id: "child", name: "read", parentToolCallId: "parent", status: "done" as const, isError: false };
    const answer: FeedItem = { id: "m_2", role: "assistant", text: "", timestamp: 2, toolCallCount: 1 };
    const user = feedMessage(1);
    let finish!: () => void;
    const settled = new Promise<void>((resolve) => { finish = resolve; });
    let running = true;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).endsWith("/messages/m_2")) return Response.json(feedWindow([user]));
      if (running) return Response.json({ id: "m_2", timestamp: 2, text: "", reasoning: [], toolCalls: [call] });
      await settled;
      return Response.json({ id: "m_2", timestamp: 2, text: "Orchard checked.", reasoning: [],
        toolCalls: [{ ...call, status: "done" }],
      });
    }));
    observeFeedRows();
    const { container } = await renderDurableView();
    await waitFor(() => expect(queryByText(container, "Orchard request 1")).not.toBeNull());
    socket().frame({
      type: "feed_snapshot", agentId: "agent-1", seq: 1, hasBefore: false, items: [user, answer],
      live: { runId: "orchard", text: "", reasoning: [], toolCalls: [call, child] },
    });
    await waitFor(() => expect(queryByRole(container, "button", { name: "Working · 2 tool calls" })).not.toBeNull());
    const trace = getByRole(container, "button", { name: "Working · 2 tool calls" });
    running = false;
    socket().frame({
      type: "feed_delta", agentId: "agent-1", seq: 2, hasBefore: false, live: null,
      upsert: [{ ...answer, text: "Orchard checked." }],
    });
    finish();
    await waitFor(() => expect(queryByRole(container, "button", { name: "Worked · 1 tool call" })).toBe(trace));
  });

  it("renders one turn checklist through plan-only, streaming and settled frames", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const socket = installFeedSocket();
    const answer: Extract<FeedItem, { role: "assistant" }> = {
      id: "m_2", role: "assistant", timestamp: 2, text: "", toolCallCount: 1,
      plan: {
        explanation: "Orchard work",
        steps: [
          { id: "pick", text: "Pick the pears", status: "completed" },
          { id: "weigh", text: "Weigh the pears", status: "in_progress" },
          { id: "pack", text: "Pack the pears", status: "pending" },
        ],
      },
    };
    const live = { runId: "pear-run", text: "", reasoning: [], toolCalls: [], plan: answer.plan };
    const user = feedMessage(1);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...feedWindow([user, answer]), live })));
    const { container } = await renderDurableView();
    const checklists = () => queryAllByRole(container, "list", { name: "Turn plan" });
    await waitFor(() => expect(checklists()).toHaveLength(1));
    const checklist = checklists()[0]!;
    const names = () => ["Completed", "In progress", "Pending"].map((name) =>
      queryByRole(checklist, "img", { name })?.parentElement?.textContent);
    expect(names()).toEqual(["Pick the pears", "Weigh the pears", "Pack the pears"]);
    expect(queryByText(container, "Orchard work")).not.toBeNull();

    const plan = { steps: [{ id: "weigh", text: "Weighed the pears", status: "completed" as const }] };
    const revised = { ...answer, plan };
    socket().frame({
      type: "feed_snapshot", agentId: "agent-1", seq: 1, hasBefore: false, items: [user, revised],
      live: { ...live, text: "The pears weighed", plan },
    });
    expect(checklists()).toEqual([checklist]);
    expect(queryByText(checklist, "Weighed the pears")).not.toBeNull();
    expect(queryByText(checklist, "Pick the pears")).toBeNull();

    socket().frame({
      type: "feed_delta", agentId: "agent-1", seq: 2, hasBefore: false, live: null,
      upsert: [{ ...revised, text: "The pears weighed six kilograms." }],
    });
    expect(checklists()).toHaveLength(1);
    expect(queryByText(checklists()[0]!, "Weighed the pears")).not.toBeNull();
    expect(queryByText(container, "The pears weighed six kilograms.")).not.toBeNull();
  });

  it("stops a step the agent left in progress once the turn ends", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const socket = installFeedSocket();
    const plan = { steps: [
      { id: "pick", text: "Pick the pears", status: "completed" as const },
      { id: "pack", text: "Pack the pears", status: "in_progress" as const },
    ] };
    const answer: Extract<FeedItem, { role: "assistant" }> = { id: "m_2", role: "assistant", timestamp: 2, text: "", toolCallCount: 1, plan };
    const user = feedMessage(1);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      ...feedWindow([user, answer]), live: { runId: "pear-run", text: "", reasoning: [], toolCalls: [], plan },
    })));
    const { container } = await renderDurableView();
    await waitFor(() => expect(queryByRole(container, "img", { name: "In progress" })).not.toBeNull());
    socket().frame({
      type: "feed_delta", agentId: "agent-1", seq: 2, hasBefore: false, live: null,
      upsert: [{ ...answer, text: "Packed." }],
    });
    await waitFor(() => expect(queryByRole(container, "img", { name: "In progress" })).toBeNull());
    const stopped = getByRole(container, "img", { name: "Not finished" });
    expect(stopped.getAttribute("data-status")).toBe("stopped");
    expect(stopped.parentElement?.textContent).toBe("Pack the pears");
    expect(queryByText(container, "1 of 2 done")).not.toBeNull();
  });

  it("keeps only the live plan in progress when the feed is lost mid-run", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const socket = installFeedSocket();
    const earlier = { steps: [{ id: "pick", text: "Pick the pears", status: "in_progress" as const }] };
    const plan = { steps: [{ id: "pack", text: "Pack the pears", status: "in_progress" as const }] };
    const settled: Extract<FeedItem, { role: "assistant" }> = { id: "m_2", role: "assistant", timestamp: 2, text: "Picked.", toolCallCount: 1, plan: earlier };
    // The running answer has no stored plan yet: it only lives in live.plan.
    const answer: Extract<FeedItem, { role: "assistant" }> = { id: "m_4", role: "assistant", timestamp: 4, text: "", toolCallCount: 1 };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      ...feedWindow([feedMessage(1), settled, feedMessage(3), answer]),
      live: { runId: "pear-run", text: "", reasoning: [], toolCalls: [], plan },
    })));
    const { container } = await renderDurableView();
    const stateOf = (text: string) => queryByText(container, text)?.parentElement?.parentElement
      ?.querySelector(".feed-plan-box")?.getAttribute("aria-label");
    await waitFor(() => expect(stateOf("Pack the pears")).toBe("In progress"));
    expect(stateOf("Pick the pears")).toBe("Not finished");
    socket().frame({ type: "feed_end", agentId: "agent-1", reason: "unavailable" });
    await waitFor(() => expect(queryByRole(container, "alert")).not.toBeNull());
    expect(stateOf("Pack the pears")).toBe("In progress");
    expect(stateOf("Pick the pears")).toBe("Not finished");
  });

  it("keeps a plan shown before any stored answer when the feed is lost", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const socket = installFeedSocket();
    const plan = { steps: [{ id: "pack", text: "Pack the pears", status: "in_progress" as const }] };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      ...feedWindow([feedMessage(1)]),
      live: { runId: "pear-run", text: "", reasoning: [], toolCalls: [], plan },
    })));
    const { container } = await renderDurableView();
    await waitFor(() => expect(queryByRole(container, "img", { name: "In progress" })).not.toBeNull());
    socket().frame({ type: "feed_end", agentId: "agent-1", reason: "unavailable" });
    await waitFor(() => expect(queryByRole(container, "alert")).not.toBeNull());
    expect(queryByText(container, "Pack the pears")).not.toBeNull();
    expect(queryByRole(container, "img", { name: "In progress" })).not.toBeNull();
  });

  it("settles a plan from the stored answer after a failed page read", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const socket = installFeedSocket();
    const plan = { steps: [{ id: "pack", text: "Pack the pears", status: "in_progress" as const }] };
    const answer: Extract<FeedItem, { role: "assistant" }> = { id: "m_2", role: "assistant", timestamp: 2, text: "", toolCallCount: 1, plan };
    let failPages = false;
    vi.stubGlobal("fetch", vi.fn(async () => {
      if (failPages) return new Response("nope", { status: 500 });
      return Response.json({ ...feedWindow([feedMessage(1), answer]), hasBefore: true,
        live: { runId: "pear-run", text: "", reasoning: [], toolCalls: [], plan } });
    }));
    const { container } = await renderDurableView();
    await waitFor(() => expect(queryByRole(container, "img", { name: "In progress" })).not.toBeNull());
    failPages = true;
    const messages = container.querySelector<HTMLDivElement>(".messages")!;
    messages.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, bubbles: true }));
    await waitFor(() => expect(queryByRole(container, "alert")).not.toBeNull());
    socket().frame({
      type: "feed_delta", agentId: "agent-1", seq: 2, hasBefore: true, live: null,
      upsert: [{ ...answer, text: "Packed." }],
    });
    await waitFor(() => expect(queryByRole(container, "img", { name: "In progress" })).toBeNull());
    expect(queryByRole(container, "img", { name: "Not finished" })).not.toBeNull();
  });

  it("restores the saved Durable app tab when its visible reply detail arrives", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    installFeedSocket();
    observeFeedRows();
    const measure = measureChatSpace();
    const key = "orchard\nui://orchard/inventory";
    const storage = "mage.chat-panel-tabs.v1:agent-1:durable-main";
    sessionStorage.setItem(storage, JSON.stringify({ tabs: [{ key }], active: key }));
    const answer: FeedItem = { id: "m_2", role: "assistant", text: "Inventory chart", timestamp: 2, toolCallCount: 1 };
    let releaseDetail!: (value: Response) => void;
    const detail = new Promise<Response>((resolve) => { releaseDetail = resolve; });
    const read = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith("/messages/m_2")
      ? detail : Response.json(feedWindow([answer])));
    vi.stubGlobal("fetch", read);
    const { container } = await renderDurableView();
    try {
      await waitFor(() => expect(read.mock.calls.some(([url]) => String(url).endsWith("/messages/m_2"))).toBe(true));
      expect(sessionStorage.getItem(storage)).toContain("inventory");
      releaseDetail(Response.json({
        id: "m_2", timestamp: 2, text: "Inventory chart", reasoning: [],
        toolCalls: [{
          id: "orchard-chart", name: "inventory_report", status: "done", isError: false,
          result: { text: "Chart ready", view: { server: "orchard", tool: "inventory_report", resourceUri: "ui://orchard/inventory", recordId: "chart-record", title: "Inventory chart" } },
        }],
      }));
      await waitFor(() => expect(queryByRole(container, "tabpanel", { name: "Inventory chart" })).not.toBeNull());
    } finally {
      measure.mockRestore();
    }
  });

  it("preserves the visible answer offset when a snapshot inserts a seam ahead of it", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const socket = installFeedSocket();
    const answer: FeedItem = { id: "m_2", role: "assistant", text: "Four pears", timestamp: 2, toolCallCount: 0 };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(feedWindow([feedMessage(1), answer, feedMessage(3)]))));
    const { container } = await renderDurableView();
    await waitFor(() => expect(queryByText(container, "Four pears")).not.toBeNull());
    await new Promise(requestAnimationFrame);
    const messages = container.querySelector<HTMLDivElement>(".messages")!;
    Object.defineProperties(messages, {
      clientHeight: { value: 100 },
      scrollHeight: { get: () => messages.querySelectorAll("[data-feed-message]").length * 100 },
    });
    const measure = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === messages) return new DOMRect(0, 0, 500, 100);
      const index = Array.from(messages.querySelectorAll("[data-feed-message]")).indexOf(this);
      return new DOMRect(0, index * 100 - messages.scrollTop, 500, 100);
    });
    try {
      messages.scrollTop = 120;
      fireEvent.scroll(messages);
      const seam: FeedItem = {
        id: "m_9", role: "seam", timestamp: 3, text: "Context compacted",
        reason: "overflow", carried: { firstKept: "m_1", indexed: 1 },
      };
      socket().frame({
        type: "feed_snapshot", agentId: "agent-1", seq: 1, hasBefore: true, live: null,
        items: [seam, answer, feedMessage(3)],
      });
      await waitFor(() => expect(messages.scrollTop).toBe(220));
      expect(queryByText(container, "Orchard request 1")).not.toBeNull();
      const row = container.querySelector<HTMLElement>(".feed-refresh")!;
      expect(row.textContent).toContain("1 older request indexed");
      expect(row.compareDocumentPosition(queryByText(container, "Four pears")!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    } finally {
      measure.mockRestore();
    }
  });

  it("keeps a pinned feed at the bottom when embedded views grow after the first scroll", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    installFeedSocket();
    const observed = new Map<Element, () => void>();
    vi.stubGlobal("ResizeObserver", class {
      private readonly targets = new Set<Element>();
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) {
        this.targets.add(target);
        observed.set(target, () => this.callback([{ target } as ResizeObserverEntry], this as unknown as ResizeObserver));
      }
      disconnect() {
        for (const target of this.targets) observed.delete(target);
        this.targets.clear();
      }
    });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(feedWindow([feedMessage(1), feedMessage(2), feedMessage(3)]))));
    const { container } = await renderDurableView();
    await waitFor(() => expect(queryByText(container, "Orchard request 3")).not.toBeNull());
    await new Promise(requestAnimationFrame);
    const messages = container.querySelector<HTMLDivElement>(".messages")!;
    const row = getByText(messages, "Orchard request 3").closest("[data-feed-message]")!;
    const grow = () => observed.get(row)?.();
    let contentHeight = 300;
    Object.defineProperties(messages, {
      clientHeight: { value: 100 },
      scrollHeight: { get: () => contentHeight },
    });
    messages.scrollTop = 200;
    fireEvent.scroll(messages);

    contentHeight = 700;
    grow();
    expect(messages.scrollTop).toBe(700);
    fireEvent.scroll(messages);

    fireEvent.wheel(messages, { deltaY: -400 });
    messages.scrollTop = 200;
    fireEvent.scroll(messages);
    contentHeight = 900;
    grow();
    expect(messages.scrollTop).toBe(200);
  });

  it("stays pinned when a layout clamp scroll lands before the queued bottom scroll", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const socket = installFeedSocket();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(feedWindow([feedMessage(1), feedMessage(2), feedMessage(3)]))));
    const { container } = await renderDurableView();
    await waitFor(() => expect(queryByText(container, "Orchard request 3")).not.toBeNull());
    await new Promise(requestAnimationFrame);
    const messages = container.querySelector<HTMLDivElement>(".messages")!;
    Object.defineProperties(messages, {
      clientHeight: { value: 100 },
      scrollHeight: { get: () => messages.querySelectorAll("[data-feed-message]").length * 100 },
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    messages.scrollTop = 200;
    fireEvent.scroll(messages);

    socket().frame({
      type: "feed_snapshot", agentId: "agent-1", seq: 1, hasBefore: false, live: null,
      items: [feedMessage(1), feedMessage(2), feedMessage(3), feedMessage(4)],
    });
    await waitFor(() => expect(queryByText(container, "Orchard request 4")).not.toBeNull());
    messages.scrollTop = 0;
    fireEvent.scroll(messages);
    await new Promise(requestAnimationFrame);
    expect(messages.scrollTop).toBe(400);
  });

  it.each(["observed", "early", "typed", "failed"] as const)("sends a %s Durable Main stop to the stop route", async (kind) => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Agent", durable: true, model: { provider: "openai", model: "gpt-5" } });
    fetchFullHistoryMock.mockResolvedValue({ messages: [], sessionId: "durable-main", isStreaming: false, activeTurn: null });
    let completeStop!: (response: Response) => void;
    const stopRequest = new Promise<Response>((resolve) => { completeStop = resolve; });
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => String(url).endsWith("/stop") ? stopRequest : Response.json({ items: [], hasBefore: false, hasAfter: false, live: null }));
    vi.stubGlobal("fetch", fetchMock);
    const { container, dispose } = await renderDurableView();
    const toasts = document.createElement("div");
    document.body.appendChild(toasts);
    const disposeToasts = render(() => <ToastHost />, toasts);
    try {
      const composer = getByRole(container, "textbox") as HTMLTextAreaElement;
      await waitFor(() => expect(composer.disabled).toBe(false));
      composer.value = "Check the nursery";
      fireEvent.input(composer);
      const sendButton = getByRole(container, "button", { name: "Send message" }) as HTMLButtonElement;
      await waitFor(() => expect(sendButton.disabled).toBe(false));
      sendButton.click();
      await waitFor(() => expect(streamMessageMock).toHaveBeenCalledOnce());
      if (kind !== "early") {
        const callbacks = subscribeToSessionMock.mock.calls.at(-1)?.[2] as SubscriptionCallbacks;
        callbacks.onActiveTurn?.({
          runId: "garden-run", userText: null, userTimestamp: 10, startedAt: 10,
          text: "Checking", thinking: "", toolCalls: [],
        }, "durable-main");
      }
      await waitFor(() => expect(queryByRole(container, "button", { name: "Stop agent" })).not.toBeNull());
      const stopButton = getByRole(container, "button", { name: "Stop agent" }) as HTMLButtonElement;
      if (kind === "typed") {
        composer.value = "/stop";
        fireEvent.input(composer);
        fireEvent.keyDown(composer, { key: "Enter" });
      } else {
        stopButton.click();
      }
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/agents/agent-1/stop", expect.objectContaining({
        method: "POST", body: kind === "early" || kind === "typed" ? "{}" : '{"runId":"garden-run"}',
      })));
      expect(stopButton.disabled).toBe(true);
      expect(postAbortMock).not.toHaveBeenCalled();
      expect(streamMessageMock).toHaveBeenCalledOnce();
      if (kind === "failed") {
        completeStop(new Response("", { status: 503 }));
        await waitFor(() => expect(container.textContent).toContain("Failed to stop run"));
      } else {
        completeStop(new Response('{"status":"already_finished"}'));
        await waitFor(() => expect(toasts.textContent).toContain("Run already finished."));
      }
      expect(stopButton.disabled).toBe(false);
    } finally {
      (toasts.querySelector('[data-testid="toast-close"]') as HTMLButtonElement | null)?.click();
      disposeToasts();
      toasts.remove();
      dispose();
    }
  });

  it("shows one shared Durable Main answer when multiple steered sends settle", async () => {
    fetchAgentMock.mockResolvedValue({
      id: "agent-1", name: "Agent", durable: true, queueMode: "queue", model: { provider: "openai", model: "gpt-5" },
    });
    fetchFullHistoryMock.mockResolvedValue({ messages: [], sessionId: "durable-main" });
    const socket = installFeedSocket();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ items: [], hasBefore: false, hasAfter: false, live: null })));
    const { container, dispose } = await renderDurableView();
    try {
      const composer = getByRole(container, "textbox") as HTMLTextAreaElement;
      for (const [index, text] of ["Inspect the nursery", "Include the basil", "Add the mint"].entries()) {
        composer.value = text;
        fireEvent.input(composer);
        if (index === 0) await waitFor(() => expect((getByRole(container, "button", { name: "Send message" }) as HTMLButtonElement).disabled).toBe(false));
        fireEvent.keyDown(composer, { key: "Enter" });
        await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(index + 1));
      }
      const reply = "Basil and mint are ready.";
      socket().frame({
        type: "feed_snapshot", agentId: "agent-1", seq: 1, hasBefore: false, live: null,
        items: [{ id: "m_4", role: "assistant", text: reply, timestamp: 4, toolCallCount: 0 }],
      });
      for (const call of streamMessageMock.mock.calls.slice(1)) {
        call[3](reply);
        call[4]();
      }
      expect(queryAllByText(container, reply).length).toBeLessThanOrEqual(1);
      await waitFor(() => expect(queryAllByText(container, reply)).toHaveLength(1));
    } finally {
      dispose();
    }
  });

  it("clears Stop when the feed settles before the send socket reports done", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true });
    const socket = installFeedSocket();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(feedWindow([]))));
    const { container } = await renderDurableView();
    const composer = getByRole(container, "textbox");
    fireEvent.input(composer, { target: { value: "Weigh the pears" } });
    await waitFor(() => expect((getByRole(container, "button", { name: "Send message" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(streamMessageMock).toHaveBeenCalledOnce());

    const callbacks = subscribeToSessionMock.mock.calls.at(-1)?.[2] as SubscriptionCallbacks;
    callbacks.onActiveTurn?.({
      runId: "pear-run", userText: null, userTimestamp: 10, startedAt: 10,
      text: "Weighing", thinking: "", toolCalls: [],
    }, "durable-main");
    socket().frame({
      type: "feed_snapshot", agentId: "agent-1", seq: 1, items: [], hasBefore: false,
      live: { runId: "pear-run", text: "Weighing", reasoning: [], toolCalls: [] },
    });
    socket().frame({
      type: "feed_delta", agentId: "agent-1", seq: 2, upsert: [], hasBefore: false, live: null,
    });
    callbacks.onHistoryUpdated?.();
    streamMessageMock.mock.calls[0][4]();
    await waitFor(() => expect(queryByRole(container, "button", { name: "Stop agent" })).toBeNull());
  });

  it("keeps Stop bound to a kept run shown before the aborted send settles", async () => {
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Agent", durable: true, model: { provider: "openai", model: "gpt-5" } });
    fetchFullHistoryMock.mockResolvedValue({ messages: [], sessionId: "durable-main" });
    const fetchMock = vi.fn(async (url: RequestInfo | URL) =>
      String(url).endsWith("/stop") ? Response.json({ status: "stopped" }) :
        Response.json({ items: [], hasBefore: false, hasAfter: false, live: null }));
    vi.stubGlobal("fetch", fetchMock);
    const socket = installFeedSocket();
    const { container, dispose } = await renderDurableView();
    try {
      const composer = getByRole(container, "textbox") as HTMLTextAreaElement;
      composer.value = "Check the nursery";
      fireEvent.input(composer);
      const sendButton = getByRole(container, "button", { name: "Send message" }) as HTMLButtonElement;
      await waitFor(() => expect(sendButton.disabled).toBe(false));
      sendButton.click();
      await waitFor(() => expect(streamMessageMock).toHaveBeenCalledOnce());
      const callbacks = subscribeToSessionMock.mock.calls.at(-1)?.[2] as SubscriptionCallbacks;
      const keptTurn = {
        runId: "kept-run", userText: null, userTimestamp: 10, startedAt: 10,
        text: "Checking the follow-up", thinking: "", toolCalls: [],
      };
      socket().frame({
        type: "feed_snapshot", agentId: "agent-1", seq: 1, items: [], hasBefore: false,
        live: { runId: keptTurn.runId, text: keptTurn.text, reasoning: [], toolCalls: [] },
      });
      streamMessageMock.mock.calls[0][4]({ aborted: true });
      callbacks.onHistoryUpdated?.();
      getByRole(container, "button", { name: "Stop agent" }).click();
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/agents/agent-1/stop", expect.objectContaining({
        body: '{"runId":"kept-run"}',
      })));
    } finally {
      dispose();
    }
  });

  it.each([undefined, "full"])("shows every summary collapsed in %s mode after reopen", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    fetchFullHistoryMock.mockResolvedValue({
      messages: [
        { role: "user", content: [{ type: "text", text: "original conversation" }], timestamp: 1 },
        { role: "system", content: [{ type: "text", text: "[COMPACTED CONTEXT SUMMARY]\nFirst complete summary\nSecond line" }], timestamp: 2 },
        { role: "system", content: [{ type: "text", text: "[COMPACTED CONTEXT SUMMARY]\nLater summary" }], timestamp: 3 },
      ],
      activeContextUsage: { inputTokens: 0 },
    });
    let view = renderView();
    await waitFor(() => expect(view.container.querySelectorAll("details summary").length).toBe(2));
    expect(view.container.textContent).toContain("original conversation");
    const disclosures = view.container.querySelectorAll(".compaction-summary details");
    expect([...disclosures].every((element) => !element.hasAttribute("open"))).toBe(true);
    expect(disclosures[0].querySelector("summary")?.tagName).toBe("SUMMARY");
    disclosures[0].setAttribute("open", "");
    expect(disclosures[0].textContent).toContain("First complete summary");
    expect(disclosures[0].textContent).toContain("Second line");
    view.dispose();
    view.container.remove();
    view = renderView();
    await waitFor(() => expect(view.container.querySelectorAll(".compaction-summary details").length).toBe(2));
    expect(view.container.querySelector(".compaction-summary details")?.hasAttribute("open")).toBe(false);
    view.dispose();
  });

  it("loads earlier history in bounded pages and keeps chronological duplicates", async () => {
    fetchFullHistoryMock.mockResolvedValueOnce({
      messages: [{ role: "assistant", content: [{ type: "text", text: "recent message" }], timestamp: 5 }],
      nextCursor: "before-recent",
      activeContextUsage: { inputTokens: 0 },
    }).mockResolvedValueOnce({
      messages: [
        { role: "user", content: [{ type: "text", text: "earliest message" }], timestamp: 1 },
        { role: "user", content: [{ type: "text", text: "earliest message" }], timestamp: 1 },
      ],
    });
    const { container, dispose } = renderView();
    await waitFor(() => expect(container.querySelector(".load-earlier")).not.toBeNull());
    (container.querySelector(".load-earlier") as HTMLButtonElement).click();
    await waitFor(() => expect(container.querySelectorAll(".message.user").length).toBe(2));
    expect(fetchFullHistoryMock).toHaveBeenCalledWith("agent-1", "main", undefined, { limit: 100, before: "before-recent" });
    expect(container.querySelector(".load-earlier")).toBeNull();
    expect(container.textContent?.indexOf("earliest message")).toBeLessThan(container.textContent?.indexOf("recent message") ?? 0);
    dispose();
  });

  it("prepends a deferred earlier page while live text continues", async () => {
    let resolveEarlier: ((page: { messages: FullHistoryMessage[]; historyOffset: number }) => void) | undefined;
    let appendText: StreamCallbacks["onText"] | undefined;
    fetchFullHistoryMock
      .mockResolvedValueOnce({
        messages: [{ role: "user", content: [{ type: "text", text: "Recent question" }], timestamp: 100 }],
        sessionId: "session-main", nextCursor: "before-recent", historyOffset: 100,
      })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveEarlier = resolve; }));
    streamMessageMock.mockImplementation((_agent, _text, _key, onText) => {
      appendText = onText;
      return vi.fn();
    });
    const { container, dispose } = renderView();
    await waitFor(() => expect(container.querySelector(".load-earlier")).not.toBeNull());
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    textarea.value = "Current question";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    container.querySelector<HTMLButtonElement>(".send-btn")!.click();
    appendText!("Live answer");
    container.querySelector<HTMLButtonElement>(".load-earlier")!.click();
    appendText!(" during fetch");
    expect(container.textContent).toContain("Live answer during fetch");
    resolveEarlier!({
      messages: [{ role: "user", content: [{ type: "text", text: "Earlier question" }], timestamp: 1 }],
      historyOffset: 99,
    });
    await waitFor(() => expect(container.textContent).toContain("Earlier question"));
    appendText!(" and after prepend");
    expect(container.textContent).toContain("Live answer during fetch and after prepend");
    expect(Array.from(container.querySelectorAll(".message.user .content"), (node) => node.textContent?.trim())).toEqual([
      "Earlier question", "Recent question", "Current question",
    ]);
    expect(queryByRole(container, "button", { name: "Stop agent" })).not.toBeNull();
    dispose();
  });

  it("drops a deferred earlier page and old live chunks after switching sessions", async () => {
    let resolveEarlier: ((page: { messages: FullHistoryMessage[] }) => void) | undefined;
    let appendText: StreamCallbacks["onText"] | undefined;
    fetchFullHistoryMock
      .mockResolvedValueOnce({
        messages: [{ role: "user", content: [{ type: "text", text: "Old session question" }], timestamp: 100 }],
        sessionId: "session-main", nextCursor: "before-old", historyOffset: 100,
      })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveEarlier = resolve; }))
      .mockResolvedValue({
        messages: [{ role: "user", content: [{ type: "text", text: "Other session question" }], timestamp: 200 }],
        sessionId: "other-session", nextCursor: "before-old",
      });
    streamMessageMock.mockImplementation((_agent, _text, _key, onText) => {
      appendText = onText;
      return vi.fn();
    });
    const { container, dispose } = renderView();
    await waitFor(() => expect(container.querySelector(".load-earlier")).not.toBeNull());
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    textarea.value = "Old stream request";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    container.querySelector<HTMLButtonElement>(".send-btn")!.click();
    appendText!("Old live answer");
    container.querySelector<HTMLButtonElement>(".load-earlier")!.click();
    routeState.session = "other-session";
    setRouteVersion((version) => version + 1);
    await waitFor(() => expect(container.textContent).toContain("Other session question"));
    resolveEarlier!({
      messages: [{ role: "user", content: [{ type: "text", text: "Stale earlier question" }], timestamp: 1 }],
    });
    appendText!("Stale later chunk");
    await tick();
    expect(container.textContent).toContain("Other session question");
    expect(container.textContent).not.toContain("Stale earlier question");
    expect(container.textContent).not.toContain("Old live answer");
    expect(container.textContent).not.toContain("Stale later chunk");
    dispose();
  });

  it("retries failed earlier-page loads without losing the visible tail", async () => {
    const recent = { role: "user", content: [{ type: "text", text: "visible tail" }], timestamp: 5 };
    fetchFullHistoryMock.mockResolvedValueOnce({ messages: [recent], nextCursor: "older", historyOffset: 1 })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ messages: [{ role: "user", content: [{ type: "text", text: "oldest" }], timestamp: 1 }], historyOffset: 0 });
    const { container, dispose } = renderView();
    await waitFor(() => expect(container.querySelector(".load-earlier")).not.toBeNull());
    (container.querySelector(".load-earlier") as HTMLButtonElement).click();
    await waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("Please retry"));
    expect(container.textContent).toContain("visible tail");
    (container.querySelector(".load-earlier") as HTMLButtonElement).click();
    await waitFor(() => expect(container.textContent).toContain("oldest"));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    dispose();
  });

  it("ignores archived high usage when active context has been compacted", async () => {
    fetchFullHistoryMock.mockResolvedValue({
      messages: [{ role: "assistant", content: [{ type: "text", text: "archived response" }], timestamp: 1, meta: { model: "gpt-5", usage: { input: 390000 } } }],
      activeContextUsage: { inputTokens: 0, model: "gpt-5" },
    });
    const { container, dispose } = renderView();
    await waitFor(() => expect(getByRole(container, "button", { name: "0 / 200,000 tokens, 0%" })).toBeTruthy());
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    textarea.value = "new turn";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await tick();
    expect(postCompactMock).not.toHaveBeenCalled();
    dispose();
  });

  it.each([undefined, "full"])("runs manual compaction with a persisted summary in %s view", async (view) => {
    setDetailLevel(view === "full" ? "full" : "simple");
    fetchFullHistoryMock.mockResolvedValue({
      messages: [
        { role: "assistant", content: [
          { type: "thinking", thinking: "archived reasoning" },
          { type: "text", text: "archived answer" },
          { type: "text", text: "another archived block" },
        ], timestamp: 1 },
        { role: "system", content: [{ type: "text", text: "[COMPACTED CONTEXT SUMMARY]\nEarlier summary" }], timestamp: 2 },
        { role: "system", content: [{ type: "text", text: "[COMPACTED CONTEXT SUMMARY]\nLatest summary" }], timestamp: 3 },
        { role: "assistant", content: [{ type: "thinking", thinking: "retained reasoning" }], timestamp: 4 },
      ],
      sessionId: "session-main",
      isStreaming: false,
      activeTurn: null,
    });
    const { container, dispose } = renderView();
    await tick();
    await tick();

    const textarea = container.querySelector("textarea");
    if (!(textarea instanceof HTMLTextAreaElement)) {
      throw new Error("Expected chat textarea");
    }
    textarea.value = "/compact";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();

    const sendBtn = container.querySelector(".send-btn");
    if (!(sendBtn instanceof HTMLButtonElement)) {
      throw new Error("Expected send button");
    }
    await waitFor(() => expect(sendBtn.disabled).toBe(false));
    sendBtn.click();
    await tick();
    await tick();

    expect(postCompactMock).toHaveBeenCalledWith("agent-1", "main", undefined);
    expect(streamMessageMock).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Context compacted.");
    expect(container.querySelectorAll(".compact-status")).toHaveLength(1);
    const latestSummary = container.querySelectorAll(".compaction-summary")[1];
    expect(latestSummary.textContent).toContain("Latest summary");
    expect(
      latestSummary.compareDocumentPosition(container.querySelector(".compact-status")!) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    // Later messages flow below the status instead of above it.
    await new Promise((resolve) => setTimeout(resolve, 2));
    textarea.value = "after compact";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    await waitFor(() => expect(sendBtn.disabled).toBe(false));
    sendBtn.click();
    await tick();

    const status = container.querySelector(".compact-status");
    expect(container.querySelectorAll(".compact-status")).toHaveLength(1);
    const userMessages = container.querySelectorAll(".message.user");
    const lastUser = userMessages[userMessages.length - 1];
    expect(lastUser?.textContent).toContain("after compact");
    expect(
      status!.compareDocumentPosition(lastUser!) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    dispose();
  });

  it("submits one compaction while the request is pending and allows retry after failure", async () => {
    let rejectCompact: (error: Error) => void = () => undefined;
    postCompactMock.mockImplementation(
      () =>
        new Promise<void>((_, reject) => {
          rejectCompact = reject;
        })
    );
    const { container, dispose } = renderView();
    await tick();
    await tick();

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    const sendBtn = container.querySelector(".send-btn") as HTMLButtonElement;
    textarea.value = "/compact";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    sendBtn.click();
    sendBtn.click();

    expect(postCompactMock).toHaveBeenCalledTimes(1);
    expect(sendBtn.disabled).toBe(true);
    expect(container.textContent).toContain("Compacting context...");

    rejectCompact(new Error("Compaction timed out. Try again."));
    await waitFor(() =>
      expect(container.textContent).toContain(
        "Compaction timed out. Try again."
      )
    );
    expect(container.textContent).toContain("Compaction timed out. Try again.");

    textarea.value = "/compact";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await waitFor(() => expect(sendBtn.disabled).toBe(false));
    sendBtn.click();
    await waitFor(() => expect(postCompactMock).toHaveBeenCalledTimes(2));
    dispose();
  });

  it("compacts different sessions independently", async () => {
    postCompactMock.mockImplementation(() => new Promise<void>(() => {}));
    const { container, dispose } = renderView();
    await tick();
    await tick();

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    const sendBtn = container.querySelector(".send-btn") as HTMLButtonElement;
    textarea.value = "/compact";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    sendBtn.click();

    routeState.session = "past-session";
    setRouteVersion((version) => version + 1);
    await tick();
    await tick();

    textarea.value = "/compact";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await waitFor(() => expect(sendBtn.disabled).toBe(false));
    sendBtn.click();

    expect(postCompactMock).toHaveBeenCalledTimes(2);
    expect(postCompactMock).toHaveBeenLastCalledWith(
      "agent-1",
      "main",
      "past-session"
    );

    routeState.session = undefined;
    setRouteVersion((version) => version + 1);
    await tick();
    await tick();

    textarea.value = "/compact";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    expect(container.textContent).toContain("Compacting context...");
    expect(sendBtn.disabled).toBe(true);
    sendBtn.click();
    expect(postCompactMock).toHaveBeenCalledTimes(2);
    dispose();
  });

  it("compacts explicit past session when present", async () => {
    routeState.session = "past-session";
    const { container, dispose } = renderView();
    await tick();
    await tick();

    const textarea = container.querySelector("textarea");
    if (!(textarea instanceof HTMLTextAreaElement))
      throw new Error("Expected chat textarea");
    textarea.value = "/compact";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();

    const sendBtn = container.querySelector(".send-btn");
    if (!(sendBtn instanceof HTMLButtonElement))
      throw new Error("Expected send button");
    await waitFor(() => expect(sendBtn.disabled).toBe(false));
    sendBtn.click();
    await tick();

    expect(postCompactMock).toHaveBeenCalledWith(
      "agent-1",
      "main",
      "past-session"
    );

    dispose();
  });

  it("auto-compacts before sending at eighty percent context usage", async () => {
    fetchFullHistoryMock
      .mockResolvedValueOnce({
        messages: [
          {
            role: "assistant",
            content: [{ type: "text", text: "large context" }],
            timestamp: 123,
            meta: {
              model: "gpt-5",
              usage: { input: 320000, output: 1, totalTokens: 320001 },
            },
          },
        ],
        isStreaming: false,
        activeTurn: null,
      })
      .mockResolvedValue({
        messages: [
          {
            role: "system",
            content: [
              {
                type: "text",
                text: "[COMPACTED CONTEXT SUMMARY]\nsummary",
              },
            ],
            timestamp: 124,
          },
        ],
        isStreaming: false,
        activeTurn: null,
      });

    const { container, dispose } = renderView();
    await tick();
    await tick();

    const textarea = container.querySelector("textarea");
    if (!(textarea instanceof HTMLTextAreaElement)) {
      throw new Error("Expected chat textarea");
    }
    textarea.value = "hello";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();

    const sendBtn = container.querySelector(".send-btn");
    if (!(sendBtn instanceof HTMLButtonElement)) {
      throw new Error("Expected send button");
    }
    await waitFor(() => expect(sendBtn.disabled).toBe(false));
    sendBtn.click();
    await tick();
    await tick();

    expect(postCompactMock).toHaveBeenCalledWith("agent-1", "main", undefined);
    expect(streamMessageMock).toHaveBeenCalledWith(
      "agent-1",
      "hello",
      "main",
      expect.any(Function),
      expect.any(Function),
      expect.any(Function),
      expect.any(Object),
      expect.any(Object)
    );
    await waitFor(() =>
      expect(queryByRole(container, "button", { name: /tokens, \d+%/ })).toBeNull()
    );
    expect(container.textContent).toContain("Context compacted.");

    dispose();
  });

  it("does not auto-compact reset commands above eighty percent context usage", async () => {
    fetchFullHistoryMock.mockResolvedValue({
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "large context" }],
          timestamp: 123,
          meta: {
            model: "gpt-5",
            usage: { input: 320000, output: 1, totalTokens: 320001 },
          },
        },
      ],
      isStreaming: false,
      activeTurn: null,
    });

    const { container, dispose } = renderView();
    await tick();
    await tick();

    const textarea = container.querySelector("textarea");
    if (!(textarea instanceof HTMLTextAreaElement)) {
      throw new Error("Expected chat textarea");
    }
    textarea.value = "/new";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();

    const sendBtn = container.querySelector(".send-btn");
    if (!(sendBtn instanceof HTMLButtonElement)) {
      throw new Error("Expected send button");
    }
    await waitFor(() => expect(sendBtn.disabled).toBe(false));
    sendBtn.click();
    await tick();

    expect(postCompactMock).not.toHaveBeenCalled();
    expect(streamMessageMock).toHaveBeenCalledWith(
      "agent-1",
      "/new",
      "main",
      expect.any(Function),
      expect.any(Function),
      expect.any(Function),
      expect.any(Object),
      expect.any(Object)
    );

    dispose();
  });

  it("shows the restored toast before beginning the pending upload", async () => {
    routeState.session = "archived-session";
    fetchAgentSessionsMock
      .mockResolvedValueOnce({ items: [{ agentId: "agent-1", sessionId: "archived-session", archived: 1 }] })
      .mockResolvedValue({ items: [] });
    let finishRestore: (() => void) | undefined;
    archiveAgentSessionMock.mockImplementationOnce(() => new Promise<void>((resolve) => { finishRestore = resolve; }));
    const toasts = document.createElement("div");
    document.body.appendChild(toasts);
    const disposeToasts = render(() => <ToastHost />, toasts);
    const toastAtUpload: string[] = [];
    uploadFilesMock.mockImplementationOnce(async () => {
      toastAtUpload.push(toasts.textContent ?? "");
      return [{ path: "/media/restored.md", filename: "restore.md", mimeType: "text/markdown" }];
    });
    const { container, dispose } = renderView();
    await waitFor(() => expect(container.querySelector(".archived-banner")).not.toBeNull());
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    textarea.value = "Send after restore";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.dispatchEvent(createFileDragEvent("drop", [
      new File(["Restored attachment"], "restore.md", { type: "text/markdown" }),
    ]));
    container.querySelector<HTMLButtonElement>(".send-btn")!.click();
    await waitFor(() => expect(archiveAgentSessionMock).toHaveBeenCalledWith("agent-1", "archived-session", false));
    expect(uploadFilesMock).not.toHaveBeenCalled();
    finishRestore!();
    await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(1));
    expect(toastAtUpload).toHaveLength(1);
    expect(toastAtUpload[0]).toContain("Chat restored");
    expect(toasts.textContent).toContain("Chat restored");
    expect(textarea.value).toBe("");
    toasts.querySelector<HTMLButtonElement>('[data-testid="toast-close"]')!.click();
    dispose();
    disposeToasts();
  });

  it("shows a failed restore notice and keeps the unsent draft and attachment", async () => {
    routeState.session = "archived-session";
    fetchAgentSessionsMock.mockResolvedValue({ items: [
      { agentId: "agent-1", sessionId: "archived-session", archived: 1 },
    ] });
    archiveAgentSessionMock.mockRejectedValueOnce(new Error("Restore denied"));
    const { container, dispose } = renderView();
    await waitFor(() => expect(container.querySelector(".archived-banner")).not.toBeNull());
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    textarea.value = "Keep this archived draft";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.dispatchEvent(createFileDragEvent("drop", [
      new File(["Not uploaded"], "restore-failure.md", { type: "text/markdown" }),
    ]));
    container.querySelector<HTMLButtonElement>(".send-btn")!.click();
    await waitFor(() => expect(container.querySelector(".messages")?.textContent).toContain("Error: Restore denied"));
    expect(textarea.value).toBe("Keep this archived draft");
    expect(queryByRole(container, "button", { name: "Remove restore-failure.md" })).not.toBeNull();
    expect(container.querySelector(".messages")?.textContent).not.toContain("Keep this archived draft");
    expect(container.querySelector(".archived-banner")).not.toBeNull();
    expect(uploadFilesMock).not.toHaveBeenCalled();
    expect(streamMessageMock).not.toHaveBeenCalled();
    dispose();
  });

  it("keeps the draft and pending file when upload fails without sending", async () => {
    uploadFilesMock.mockRejectedValueOnce(new Error("Upload unavailable"));
    const { container, dispose } = renderView();
    await tick();
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    textarea.value = "Keep this draft";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.dispatchEvent(createFileDragEvent("drop", [
      new File(["Attachment contents"], "upload-failure.md", { type: "text/markdown" }),
    ]));
    await waitFor(() => expect(queryByRole(container, "button", { name: "Remove upload-failure.md" })).not.toBeNull());
    container.querySelector<HTMLButtonElement>(".send-btn")!.click();
    await waitFor(() => expect(container.querySelector(".upload-error")?.textContent).toBe("Upload unavailable"));
    expect(textarea.value).toBe("Keep this draft");
    expect(queryByRole(container, "button", { name: "Remove upload-failure.md" })).not.toBeNull();
    expect(container.querySelector(".messages")?.textContent).not.toContain("Keep this draft");
    expect(streamMessageMock).not.toHaveBeenCalled();
    expect(queryByRole(container, "button", { name: "Send message" })?.hasAttribute("disabled")).toBe(false);
    dispose();
  });

  it("clears pending files and navigates when a queued stream resets its session", async () => {
    const streams: Array<{
      onText: StreamCallbacks["onText"];
      onDone: StreamCallbacks["onDone"];
      callbacks: Partial<StreamCallbacks>;
    }> = [];
    streamMessageMock.mockImplementation((_agent, _text, _key, onText, onDone, _onError, callbacks) => {
      streams.push({ onText, onDone, callbacks });
      return vi.fn();
    });
    const { container, dispose } = renderView();
    await tick();
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    textarea.value = "First request";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    container.querySelector<HTMLButtonElement>(".send-btn")!.click();
    await waitFor(() => expect(streams).toHaveLength(1));
    streams[0].onText("First reply");
    textarea.value = "Queued request";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await waitFor(() => expect(streams).toHaveLength(2));
    streams[0].onDone();
    await waitFor(() => expect(container.querySelector<HTMLButtonElement>(".attach-btn")!.disabled).toBe(false));
    textarea.dispatchEvent(createFileDragEvent("drop", [
      new File(["For the next turn"], "after-queue.md", { type: "text/markdown" }),
    ]));
    await waitFor(() => expect(queryByRole(container, "button", { name: "Remove after-queue.md" })).not.toBeNull());

    streams[1].callbacks.onSessionReset!("fresh-queued-session");
    expect(navigateMock).toHaveBeenCalledWith("/chat/agent-1?session=fresh-queued-session");
    expect(queryByRole(container, "button", { name: "Remove after-queue.md" })).toBeNull();
    expect(container.textContent).not.toContain("First request");
    expect(container.textContent).not.toContain("Queued request");
    streams[1].onText("Fresh queued reply");
    streams[1].onDone();
    await waitFor(() => expect(container.textContent).toContain("Fresh queued reply"));
    dispose();
  });

  it("clears a file staged during auto-compaction when the direct stream resets its session", async () => {
    let finishCompaction: (() => void) | undefined;
    let resetSession: StreamCallbacks["onSessionReset"];
    fetchFullHistoryMock
      .mockResolvedValueOnce({
        messages: [{ role: "assistant", content: [{ type: "text", text: "Previous reply" }], timestamp: 1 }],
        sessionId: "session-main",
        activeContextUsage: { inputTokens: 102400, model: "gpt-5.2" },
        isStreaming: false,
        activeTurn: null,
      })
      .mockResolvedValue({
        messages: [{ role: "assistant", content: [{ type: "text", text: "Previous reply" }], timestamp: 1 }],
        sessionId: "session-main",
        activeContextUsage: { inputTokens: 0, model: "gpt-5" },
        isStreaming: false,
        activeTurn: null,
      });
    postCompactMock.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishCompaction = resolve;
    }));
    streamMessageMock.mockImplementation((_agent, _text, _key, _onText, _onDone, _onError, callbacks: Partial<StreamCallbacks>) => {
      resetSession = callbacks.onSessionReset;
      return vi.fn();
    });

    const { container, dispose } = renderView();
    await waitFor(() => expect(getByRole(container, "button", { name: "102,400 / 128,000 tokens, 80%" })).toBeTruthy());
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    textarea.value = "Continue the conversation";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    container.querySelector<HTMLButtonElement>(".send-btn")!.click();
    await waitFor(() => expect(container.textContent).toContain("Compacting context..."));
    expect(container.querySelector<HTMLButtonElement>(".attach-btn")!.disabled).toBe(false);
    textarea.dispatchEvent(createFileDragEvent("drop", [
      new File(["Keep for the next message"], "next-message.md", { type: "text/markdown" }),
    ]));
    await waitFor(() => expect(queryByRole(container, "button", { name: "Remove next-message.md" })).not.toBeNull());

    finishCompaction!();
    await waitFor(() => expect(queryByRole(container, "button", { name: "Stop agent" })).not.toBeNull());
    expect(uploadFilesMock).not.toHaveBeenCalled();
    expect(queryByRole(container, "button", { name: "Remove next-message.md" })).not.toBeNull();
    expect(container.textContent).toContain("Continue the conversation");

    resetSession!("fresh-direct-session");
    expect(navigateMock).toHaveBeenCalledWith("/chat/agent-1?session=fresh-direct-session");
    expect(queryByRole(container, "button", { name: "Remove next-message.md" })).toBeNull();
    expect(container.textContent).not.toContain("Continue the conversation");
    expect(container.textContent).not.toContain("Previous reply");
    dispose();
  });

  it("sends /new through session key and navigates when viewing past session", async () => {
    routeState.session = "past-session";
    let resetHandler: ((sessionId: string) => void) | undefined;
    let onText: ((chunk: string) => void) | undefined;
    let onDone: (() => void) | undefined;
    streamMessageMock.mockImplementation(
      (
        _agentId: string,
        _message: string,
        _sessionKey: string,
        nextOnText: (chunk: string) => void,
        nextOnDone: () => void,
        _onError: (error: string) => void,
        callbacks?: { onSessionReset?: (sessionId: string) => void }
      ) => {
        onText = nextOnText;
        onDone = nextOnDone;
        resetHandler = callbacks?.onSessionReset;
        return vi.fn();
      }
    );

    const { container, dispose } = renderView();
    await tick();
    await tick();

    const textarea = container.querySelector("textarea");
    if (!(textarea instanceof HTMLTextAreaElement))
      throw new Error("Expected chat textarea");
    textarea.value = "/new";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();

    const sendBtn = container.querySelector(".send-btn");
    if (!(sendBtn instanceof HTMLButtonElement))
      throw new Error("Expected send button");
    await waitFor(() => expect(sendBtn.disabled).toBe(false));
    sendBtn.click();
    await tick();

    const options = streamMessageMock.mock.calls[0]?.[7];
    expect(options).not.toHaveProperty("sessionId");

    resetHandler?.("fresh-session");
    expect(navigateMock).toHaveBeenCalledWith(
      "/chat/agent-1?session=fresh-session"
    );
    routeState.session = "fresh-session";
    setRouteVersion((version) => version + 1);
    await tick();
    onText?.("Started a fresh session");
    onDone?.();
    await tick();
    expect(container.textContent).toContain("Started a fresh session");

    dispose();
  });

  it("refreshes context usage after a local turn without reloading visible history", async () => {
    let onText: ((chunk: string) => void) | undefined;
    let onDone: (() => void) | undefined;
    let subscriptionCallbacks:
      | {
          onHistoryUpdated?: () => void;
        }
      | undefined;

    fetchFullHistoryMock
      .mockResolvedValueOnce({
        messages: [],
        isStreaming: false,
        activeTurn: null,
      })
      .mockResolvedValueOnce({
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "hello" }],
            timestamp: 1,
          },
          {
            role: "assistant",
            content: [{ type: "text", text: "answer" }],
            timestamp: 2,
            meta: {
              model: "gpt-5.2",
              usage: { input: 102400, output: 1, totalTokens: 102401 },
            },
          },
        ],
        isStreaming: false,
        activeTurn: null,
      });
    subscribeToSessionMock.mockImplementation(
      (_agentId: string, _sessionKey: string, callbacksArg) => {
        subscriptionCallbacks = callbacksArg;
        return vi.fn();
      }
    );
    streamMessageMock.mockImplementation(
      (
        _agentId: string,
        _message: string,
        _sessionKey: string,
        nextOnText: (chunk: string) => void,
        nextOnDone: () => void
      ) => {
        onText = nextOnText;
        onDone = nextOnDone;
        return vi.fn();
      }
    );

    const { container, dispose } = renderView();
    await tick();
    await tick();

    const textarea = container.querySelector("textarea");
    if (!(textarea instanceof HTMLTextAreaElement)) {
      throw new Error("Expected chat textarea");
    }
    textarea.value = "hello";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();

    const sendBtn = container.querySelector(".send-btn");
    if (!(sendBtn instanceof HTMLButtonElement)) {
      throw new Error("Expected send button");
    }
    await waitFor(() => expect(sendBtn.disabled).toBe(false));
    sendBtn.click();
    await tick();

    onText?.("answer");
    onDone?.();
    subscriptionCallbacks?.onHistoryUpdated?.();
    await waitFor(() =>
      expect(getByRole(container, "button", { name: "102,400 / 128,000 tokens, 80%" })).toBeTruthy()
    );

    dispose();
  });

  it("loads a silent turn from history after a live full-view completion", async () => {
    setDetailLevel("full");
    let onDone: (() => void) | undefined;
    let onThinking: ((chunk: string) => void) | undefined;
    fetchFullHistoryMock
      .mockResolvedValueOnce({
        messages: [],
        isStreaming: false,
        activeTurn: null,
      })
      .mockResolvedValueOnce({
        messages: [
          {
            role: "assistant",
            content: [{ type: "text", text: "NO_REPLY" }],
            timestamp: 2,
          },
        ],
        isStreaming: false,
        activeTurn: null,
      });
    streamMessageMock.mockImplementation(
      (_agentId, _message, _sessionKey, _onText, nextOnDone, _onError, callbacks) => {
        onDone = nextOnDone;
        onThinking = callbacks?.onThinking;
        return vi.fn();
      }
    );

    const { container, dispose } = renderView();
    await tick();
    await tick();
    const textarea = container.querySelector("textarea");
    const sendBtn = container.querySelector(".send-btn");
    if (!(textarea instanceof HTMLTextAreaElement) || !(sendBtn instanceof HTMLButtonElement)) {
      throw new Error("Expected chat controls");
    }
    textarea.value = "don't reply";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await waitFor(() => expect(sendBtn.disabled).toBe(false));
    sendBtn.click();
    await tick();

    onThinking?.("User asked for silence.");
    onDone?.();
    await waitFor(() => expect(container.textContent).toContain("NO_REPLY"));
    dispose();
  });

  it("preserves thinking duration when a live stream completes", async () => {
    let onDone: (() => void) | undefined;
    let onThinking: ((chunk: string) => void) | undefined;
    streamMessageMock.mockImplementation(
      (
        _agentId: string,
        _message: string,
        _sessionKey: string,
        _onText: (chunk: string) => void,
        nextOnDone: () => void,
        _onError: (error: string) => void,
        callbacks?: { onThinking?: (chunk: string) => void }
      ) => {
        onDone = nextOnDone;
        onThinking = callbacks?.onThinking;
        return vi.fn();
      }
    );

    const { container, dispose } = renderView();
    await tick();
    await tick();
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    textarea.value = "hello";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    const sendBtn = container.querySelector(".send-btn") as HTMLButtonElement;
    await waitFor(() => expect(sendBtn.disabled).toBe(false));
    sendBtn.click();
    await tick();

    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    onThinking?.("working through problem");
    await tick();
    expect(
      container.querySelector(".activity-group-header")?.textContent
    ).toContain("Working");
    now.mockReturnValue(7_000);
    onDone?.();
    await tick();
    now.mockRestore();

    expect(
      container.querySelector(".activity-group-header")?.textContent
    ).toContain("Worked for 6s");
    dispose();
  });

  it("renders full-mode stream blocks chronologically", async () => {
    let onText: ((chunk: string) => void) | undefined;
    let onDone: (() => void) | undefined;
    let callbacks:
      | {
          onToolCall?: (id: string, name: string, args: unknown) => void;
          onToolResult?: (
            id: string,
            name: string,
            content: string,
            isError: boolean
          ) => void;
        }
      | undefined;
    let subscriptionCallbacks:
      | {
          onDone?: () => void;
          onHistoryUpdated?: () => void;
        }
      | undefined;
    subscribeToSessionMock.mockImplementation(
      (_agentId: string, _sessionKey: string, callbacksArg) => {
        subscriptionCallbacks = callbacksArg;
        return vi.fn();
      }
    );
    streamMessageMock.mockImplementation(
      (
        _agentId: string,
        _message: string,
        _sessionKey: string,
        nextOnText: (chunk: string) => void,
        nextOnDone: () => void,
        _onError: (error: string) => void,
        nextCallbacks?: typeof callbacks
      ) => {
        onText = nextOnText;
        onDone = nextOnDone;
        callbacks = nextCallbacks;
        return vi.fn();
      }
    );

    setDetailLevel("full");
    const { container, dispose } = renderView();
    await tick();
    await tick();

    const textarea = container.querySelector("textarea");
    if (!(textarea instanceof HTMLTextAreaElement)) {
      throw new Error("Expected chat textarea");
    }
    textarea.value = "hello";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();

    const sendBtn = container.querySelector(".send-btn");
    if (!(sendBtn instanceof HTMLButtonElement)) {
      throw new Error("Expected send button");
    }
    await waitFor(() => expect(sendBtn.disabled).toBe(false));
    sendBtn.click();
    await tick();

    const fetchesBeforeDone = fetchFullHistoryMock.mock.calls.length;
    onText?.("First text.");
    callbacks?.onToolCall?.("tool-1", "bash", { command: "date" });
    callbacks?.onToolResult?.("tool-1", "bash", "tool output", false);
    onText?.(" Last text.");
    await waitFor(() =>
      expect(container.textContent).toContain("Ran commands")
    );
    (
      container.querySelector("button.activity-line") as HTMLButtonElement
    ).click();
    await waitFor(() => expect(container.querySelector(".tool-header")).toBeTruthy());
    const toolToggle = container.querySelector(".tool-header");
    if (!(toolToggle instanceof HTMLButtonElement))
      throw new Error("Expected tool toggle");
    toolToggle.click();
    await waitFor(() => {
      const text = container.textContent ?? "";
      expect(text).toContain("First text.");
      expect(text).toContain("Ran date");
      expect(text).toContain("tool output");
      expect(text).toContain("Last text.");
    });

    const liveText = container.textContent ?? "";
    expect(liveText.indexOf("First text.")).toBeLessThan(
      liveText.indexOf("Ran date")
    );
    expect(liveText.indexOf("tool output")).toBeLessThan(
      liveText.indexOf("Last text.")
    );

    onDone?.();
    await tick();

    const finalText = container.textContent ?? "";
    expect(finalText.indexOf("First text.")).toBeLessThan(
      finalText.indexOf("1 tool call")
    );
    expect(finalText.indexOf("1 tool call")).toBeLessThan(
      finalText.indexOf("Last text.")
    );
    expect(finalText).not.toContain("tool output");
    expect(fetchFullHistoryMock.mock.calls.length).toBe(fetchesBeforeDone);
    subscriptionCallbacks?.onDone?.();
    await tick();
    expect(container.textContent).toContain("1 tool call");
    subscriptionCallbacks?.onHistoryUpdated?.();
    await tick();
    expect(fetchFullHistoryMock.mock.calls.length).toBe(fetchesBeforeDone + 1);

    dispose();
  });

  it("adds pending files when dropped on the chat history", async () => {
    const { container, dispose } = renderView();
    await tick();
    await tick();

    const history = container.querySelector(".messages");
    if (!(history instanceof HTMLDivElement)) {
      throw new Error("Expected messages container");
    }

    history.dispatchEvent(
      createFileDragEvent("drop", [
        new File(["image"], "history-drop.png", { type: "image/png" }),
      ])
    );
    await tick();
    await tick();

    expect(container.querySelector(".attachment-name")?.textContent).toContain(
      "history-drop.png"
    );

    dispose();
  });

  it("adds pending files when dropped on the text input", async () => {
    const { container, dispose } = renderView();
    await tick();
    await tick();

    const textarea = container.querySelector("textarea");
    if (!(textarea instanceof HTMLTextAreaElement)) {
      throw new Error("Expected chat textarea");
    }

    textarea.dispatchEvent(
      createFileDragEvent("drop", [
        new File(["doc"], "notes.md", { type: "text/markdown" }),
      ])
    );
    await tick();
    await tick();

    expect(container.querySelector(".attachment-name")?.textContent).toContain(
      "notes.md"
    );

    dispose();
  });

  it("adds pending files when dropped on the attach button", async () => {
    const { container, dispose } = renderView();
    await tick();
    await tick();

    const attachButton = container.querySelector(".attach-btn");
    if (!(attachButton instanceof HTMLButtonElement)) {
      throw new Error("Expected attach button");
    }

    attachButton.dispatchEvent(
      createFileDragEvent("drop", [
        new File(["sheet"], "budget.csv", { type: "text/csv" }),
      ])
    );
    await tick();
    await tick();

    expect(container.querySelector(".attachment-name")?.textContent).toContain(
      "budget.csv"
    );

    dispose();
  });

  it("shows drag feedback for the composer while a file is over the input", async () => {
    const { container, dispose } = renderView();
    await tick();
    await tick();

    const textarea = container.querySelector("textarea");
    if (!(textarea instanceof HTMLTextAreaElement)) throw new Error("Expected chat composer");

    const file = new File(["image"], "composer.png", { type: "image/png" });
    textarea.dispatchEvent(createFileDragEvent("dragenter", [file]));
    textarea.dispatchEvent(createFileDragEvent("dragover", [file]));
    await tick();

    expect(getByText(container, "Drop files into the chat.")).toBeTruthy();

    dispose();
  });

  async function startFullStream() {
    let callbacks: Partial<StreamCallbacks> | undefined;
    let onText: ((chunk: string) => void) | undefined;
    let onDone: (() => void) | undefined;
    streamMessageMock.mockImplementation(
      (
        _agentId: string,
        _message: string,
        _sessionKey: string,
        nextOnText: (chunk: string) => void,
        nextOnDone: () => void,
        _onError: (error: string) => void,
        nextCallbacks?: typeof callbacks
      ) => {
        onText = nextOnText;
        onDone = nextOnDone;
        callbacks = nextCallbacks;
        return vi.fn();
      }
    );
    const view = renderView();
    await tick();
    await tick();
    const textarea = view.container.querySelector(
      "textarea"
    ) as HTMLTextAreaElement;
    textarea.value = "hello";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    const sendBtn = view.container.querySelector(
      ".send-btn"
    ) as HTMLButtonElement;
    await waitFor(() => expect(sendBtn.disabled).toBe(false));
    sendBtn.click();
    await tick();
    return {
      ...view,
      onText: (c: string) => onText?.(c),
      onDone: () => onDone?.(),
      callbacks: () => callbacks,
    };
  }

  function enableAppViews() {
    setCapabilitiesForTests({ apps: { available: true } });
    fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: [], apps: { available: true } });
    loadMcpAppDataMock.mockResolvedValue({ args: { shape: "box" }, result: { content: [{ type: "text", text: "Box added" }] } });
  }

  function appMessage(frame: HTMLIFrameElement, message: unknown) {
    window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, origin: "https://apps.test", data: message }));
  }

  function initializeApp(frame: HTMLIFrameElement) {
    appMessage(frame, { jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready" });
    appMessage(frame, { jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    appMessage(frame, { jsonrpc: "2.0", method: "ui/notifications/initialized" });
  }

  function sendViewFile(callbacks: Partial<StreamCallbacks> | undefined, id: string, file: McpAppFile) {
    const marker = { server: "yoplai", tool: "send_file", resourceUri: "ui://yoplai/file-viewer" };
    callbacks?.onToolCall?.(id, "send_file", { path: file.filename }, undefined, marker);
    callbacks?.onFileOutput?.(file);
    callbacks?.onToolResult?.(id, "send_file", "File sent to user", false, undefined, undefined, { ...marker, recordId: `record-${id}`, file });
  }

  function measureChatSpace(viewportWidth = 1280, rowWidth = 1000) {
    vi.stubGlobal("innerWidth", viewportWidth);
    const measure = HTMLElement.prototype.getBoundingClientRect;
    return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("chat-view") ? { width: rowWidth, right: rowWidth } as DOMRect : measure.call(this);
    });
  }

  function seedPanelHistory() {
    const dashboard = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard", key: "garden", title: "Garden overview", recordId: "garden-record" };
    const file = { server: "yoplai", tool: "send_file", resourceUri: "ui://yoplai/file-viewer", recordId: "notes-record", file: { fileId: "notes-file", filename: "notes.md", mimeType: "text/markdown", size: 42 } };
    fetchFullHistoryMock.mockResolvedValue({ sessionId: "session-main", messages: [
      { role: "assistant", timestamp: 1, content: [
        { type: "toolCall", id: "garden-call", name: "dashboard_create", arguments: {} },
        { type: "toolCall", id: "notes-call", name: "send_file", arguments: {} },
      ] },
      { role: "toolResult", timestamp: 2, toolCallId: "garden-call", toolName: "dashboard_create", content: [{ type: "text", text: "Created garden" }], view: dashboard },
      { role: "toolResult", timestamp: 3, toolCallId: "notes-call", toolName: "send_file", content: [{ type: "text", text: "Sent notes" }], view: file },
    ] });
    loadMcpAppDataMock.mockResolvedValue({ args: {}, result: { content: [], structuredContent: { id: "garden", title: "Garden overview" } } });
    sessionStorage.setItem("mage.chat-panel-tabs.v1:agent-1:session-main", JSON.stringify({
      tabs: [{ key: "yoplai\nui://yoplai/file-viewer\nnotes.md" }, { key: "yoplai\nui://yoplai/dashboard\ngarden" }],
      active: "yoplai\nui://yoplai/file-viewer\nnotes.md",
    }));
  }

  it("restores saved dashboard and file tabs after history with saved order and selection", async () => {
    const measure = measureChatSpace();
    enableAppViews();
    seedPanelHistory();
    const view = renderView();
    try {
      await waitFor(() => expect(queryAllByRole(view.container, "tab").map((tab) => tab.getAttribute("aria-label"))).toEqual(["notes.md", "Garden overview"]));
      expect(queryByRole(view.container, "tab", { name: "notes.md" })?.getAttribute("aria-selected")).toBe("true");
      expect(queryByTitle(queryByRole(view.container, "complementary")!, "Garden overview dashboard")).not.toBeNull();
    } finally { view.dispose(); measure.mockRestore(); }
  });

  it("does not restore again on reconnect or a simple/full history reload", async () => {
    const measure = measureChatSpace();
    enableAppViews();
    seedPanelHistory();
    const view = renderView();
    try {
      await waitFor(() => expect(queryAllByRole(view.container, "tab")).toHaveLength(2));
      queryByRole(view.container, "button", { name: "Close notes.md" })!.click();
      sessionStorage.setItem("mage.chat-panel-tabs.v1:agent-1:session-main", JSON.stringify({ tabs: [{ key: "yoplai\nui://yoplai/file-viewer\nnotes.md" }] }));
      const reconnect = subscribeToRealtimeMock.mock.calls.map(([options]) => options).find((options) => options.onReconnect)!.onReconnect;
      const before = fetchFullHistoryMock.mock.calls.length;
      reconnect();
      await waitFor(() => expect(fetchFullHistoryMock.mock.calls.length).toBeGreaterThan(before));
      await tick();
      expect(queryAllByRole(view.container, "tab")).toHaveLength(0);
      expect(queryByRole(view.container, "tabpanel", { name: "Garden overview" })).not.toBeNull();
      setDetailLevel("full");
      await tick();
      await tick();
      expect(queryByRole(view.container, "tabpanel", { name: "Garden overview" })).not.toBeNull();
      expect(queryByRole(view.container, "tab", { name: "notes.md" })).toBeNull();
    } finally { view.dispose(); measure.mockRestore(); }
  });

  it.each([[768, 1000], [1280, 725]])("skips restoration without erasing saved tabs when the layout cannot split (%i/%i)", async (viewport, row) => {
    const measure = measureChatSpace(viewport, row);
    enableAppViews();
    seedPanelHistory();
    const saved = sessionStorage.getItem("mage.chat-panel-tabs.v1:agent-1:session-main");
    const view = renderView();
    try {
      await waitFor(() => expect(queryByTitle(view.container, "Garden overview dashboard")).not.toBeNull());
      expect(queryByRole(view.container, "complementary")).toBeNull();
      expect(sessionStorage.getItem("mage.chat-panel-tabs.v1:agent-1:session-main")).toBe(saved);
    } finally { view.dispose(); measure.mockRestore(); }
  });

  it("restores dashboards while apps capability is unresolved", async () => {
    const measure = measureChatSpace();
    seedPanelHistory();
    fetchCapabilitiesMock.mockReturnValue(new Promise(() => {}));
    sessionStorage.setItem("mage.chat-panel-tabs.v1:agent-1:session-main", JSON.stringify({ tabs: [{ key: "yoplai\nui://yoplai/dashboard\ngarden" }] }));
    const view = renderView();
    try {
      await waitFor(() => expect(queryByRole(view.container, "tabpanel", { name: "Garden overview" })).not.toBeNull());
      expect(queryByTitle(queryByRole(view.container, "complementary")!, "Garden overview dashboard")).not.toBeNull();
    } finally { view.dispose(); measure.mockRestore(); }
  });

  it("preserves both sessions' saved tabs without restoring during chat switches", async () => {
    const measure = measureChatSpace();
    enableAppViews();
    seedPanelHistory();
    const savedOther = JSON.stringify({ tabs: [{ key: "yoplai\nui://yoplai/dashboard\nweather", frame: { id: "weather", title: "Weather" } }] });
    sessionStorage.setItem("mage.chat-panel-tabs.v1:agent-1:other-session", savedOther);
    const view = renderView();
    try {
      await waitFor(() => expect(queryAllByRole(view.container, "tab")).toHaveLength(2));
      const savedMain = sessionStorage.getItem("mage.chat-panel-tabs.v1:agent-1:session-main");
      routeState.session = "other-session";
      setRouteVersion((version) => version + 1);
      await tick();
      await tick();
      expect(queryByRole(view.container, "complementary")).toBeNull();
      expect(sessionStorage.getItem("mage.chat-panel-tabs.v1:agent-1:other-session")).toBe(savedOther);
      expect(sessionStorage.getItem("mage.chat-panel-tabs.v1:agent-1:session-main")).toBe(savedMain);
      routeState.session = undefined;
      setRouteVersion((version) => version + 1);
      await tick();
      await tick();
      expect(queryByRole(view.container, "complementary")).toBeNull();
      view.dispose();
      const remount = renderView();
      try { await waitFor(() => expect(queryAllByRole(remount.container, "tab")).toHaveLength(2)); }
      finally { remount.dispose(); }
    } finally { view.dispose(); measure.mockRestore(); }
  });

  it.each([700, 1280])("keeps saved and reconnect dashboards inline, with live opening only on a wide viewport (%i)", async (viewport) => {
    const measure = measureChatSpace(viewport);
    let subscription: SubscriptionCallbacks = {};
    subscribeToSessionMock.mockImplementation((_agent, _key, callbacks) => { subscription = callbacks; return () => {}; });
    const marker = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard" };
    const reference = { ...marker, recordId: "saved-record", key: "garden" };
    fetchFullHistoryMock.mockResolvedValue({ sessionId: "session-main", messages: [
      { role: "assistant", timestamp: 1, content: [{ type: "toolCall", id: "saved-dashboard", name: "dashboard_create", arguments: {}, viewCall: true, view: marker }] },
      { role: "toolResult", timestamp: 2, toolCallId: "saved-dashboard", toolName: "dashboard_create", content: [{ type: "text", text: "Created" }], view: reference },
    ] });
    loadMcpAppDataMock.mockImplementation(async (_agent, _session, id) => ({ args: {}, result: { content: [], structuredContent: { id: "garden", title: id } } }));
    const view = renderView();
    try {
      await waitFor(() => expect(queryByTitle(view.container, "saved-dashboard dashboard")).not.toBeNull());
      expect(queryByRole(view.container, "complementary")).toBeNull();
      subscription.onActiveTurn?.({ userText: "Update", userTimestamp: 3, startedAt: 3, thinking: "", text: "",
        toolCalls: [{ id: "reconnect-dashboard", name: "dashboard_update", arguments: {}, status: "done", view: marker }],
        toolResults: [{ id: "reconnect-dashboard", name: "dashboard_update", content: "Updated", isError: false, view: { ...reference, recordId: "reconnect-record" } }],
      });
      await waitFor(() => expect(queryByTitle(view.container, "reconnect-dashboard dashboard")).not.toBeNull());
      expect(queryByRole(view.container, "complementary")).toBeNull();
      subscription.onToolCall?.("live-dashboard", "dashboard_update", {}, undefined, marker);
      subscription.onToolResult?.("live-dashboard", "dashboard_update", "Updated", false, undefined, undefined, { ...reference, recordId: "live-record" });
      await waitFor(() => expect(queryByTitle(view.container, "live-dashboard dashboard")).not.toBeNull());
      expect(!!queryByRole(view.container, "complementary")).toBe(viewport > 768);
    } finally { view.dispose(); measure.mockRestore(); }
  });

  it("opens a live dashboard result that arrives before the agent resolves as one tab of its gateway", async () => {
    const measure = measureChatSpace();
    routeState.agentId = "pom%40east";
    routeState.session = "explicit-session";
    let resolveAgent: ((agent: unknown) => void) | undefined;
    fetchAgentMock.mockImplementation(() => new Promise((resolve) => { resolveAgent = resolve; }));
    let subscription: SubscriptionCallbacks = {};
    subscribeToSessionMock.mockImplementation((_agent, _key, callbacks) => { subscription = callbacks; return () => {}; });
    const marker = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard", key: "garden" };
    fetchFullHistoryMock.mockResolvedValue({ sessionId: "explicit-session", isStreaming: false, activeTurn: null, messages: [
      { role: "assistant", timestamp: 1, content: [{ type: "toolCall", id: "first", name: "dashboard_update", arguments: {}, viewCall: true, view: marker }] },
      { role: "toolResult", timestamp: 2, toolCallId: "first", toolName: "dashboard_update", content: [{ type: "text", text: "Updated" }], view: { ...marker, recordId: "first-record" } },
    ] });
    loadMcpAppDataMock.mockImplementation(async (_agent, _session, id) => ({ args: {}, result: { content: [], structuredContent: { id: "garden", title: id } } }));
    const view = renderView();
    try {
      await waitFor(() => expect(fetchAgentMock).toHaveBeenCalled());
      await waitFor(() => expect(subscribeToSessionMock).toHaveBeenCalled());
      subscription.onToolCall?.("first", "dashboard_update", {}, undefined, marker);
      subscription.onToolResult?.("first", "dashboard_update", "Updated", false, undefined, undefined, { ...marker, recordId: "first-record" });
      await tick();
      expect(queryByRole(view.container, "complementary")).toBeNull();
      resolveAgent!({ id: "pom@east", name: "Pom (east)", gateway: "east", model: { provider: "openai", model: "gpt-5" }, queueMode: "queue" });
      await waitFor(() => expect(queryByRole(view.container, "complementary")).not.toBeNull());
      subscription.onToolCall?.("second", "dashboard_update", {}, undefined, marker);
      subscription.onToolResult?.("second", "dashboard_update", "Updated", false, undefined, undefined, { ...marker, recordId: "second-record" });
      await waitFor(() => expect(queryByRole(view.container, "complementary")!.querySelector("strong")?.textContent).toBe("second"));
      const panels = queryAllByRole(view.container, "tabpanel", { hidden: true });
      expect(panels).toHaveLength(1);
      expect(decodeURIComponent(panels[0].id)).toContain("east\ngarden");
    } finally { view.dispose(); measure.mockRestore(); }
  });

  it("opens every distinct live dashboard received before the agent resolves, in order, with the last received selected, repeats reusing a tab", async () => {
    const measure = measureChatSpace();
    routeState.agentId = "pom%40east";
    routeState.session = "explicit-session";
    let resolveAgent: ((agent: unknown) => void) | undefined;
    fetchAgentMock.mockImplementation(() => new Promise((resolve) => { resolveAgent = resolve; }));
    let subscription: SubscriptionCallbacks = {};
    subscribeToSessionMock.mockImplementation((_agent, _key, callbacks) => { subscription = callbacks; return () => {}; });
    const marker = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard" };
    fetchFullHistoryMock.mockResolvedValue({ sessionId: "explicit-session", isStreaming: false, activeTurn: null, messages: ["garden", "weather", "garden"].flatMap((id, index) => [
      { role: "assistant", timestamp: index * 2 + 1, content: [{ type: "toolCall", id: `result-${index}`, name: "dashboard_update", arguments: {}, viewCall: true, view: marker }] },
      { role: "toolResult", timestamp: index * 2 + 2, toolCallId: `result-${index}`, toolName: "dashboard_update", content: [{ type: "text", text: "Updated" }], view: { ...marker, key: id, recordId: `result-${index}-record` } },
    ]) });
    loadMcpAppDataMock.mockImplementation(async (_agent, _session, id) => ({ args: {}, result: { content: [], structuredContent: { id, title: id } } }));
    const view = renderView();
    try {
      await waitFor(() => expect(subscribeToSessionMock).toHaveBeenCalled());
      let n = 0;
      for (const id of ["garden", "weather", "garden"]) {
        const call = `result-${n++}`;
        subscription.onToolCall?.(call, "dashboard_update", {}, undefined, marker);
        subscription.onToolResult?.(call, "dashboard_update", "Updated", false, undefined, undefined, { ...marker, key: id, recordId: `${call}-record` });
      }
      await tick();
      expect(queryByRole(view.container, "complementary")).toBeNull();
      resolveAgent!({ id: "pom@east", name: "Pom (east)", gateway: "east", model: { provider: "openai", model: "gpt-5" }, queueMode: "queue" });
      await waitFor(() => expect(queryAllByRole(view.container, "tab")).toHaveLength(2));
      const tabs = queryAllByRole(view.container, "tab");
      expect(tabs.map((tab) => decodeURIComponent(tab.id).split("-tab-")[1])).toEqual(["yoplai\nui://yoplai/dashboard\neast\ngarden", "yoplai\nui://yoplai/dashboard\neast\nweather"]);
      expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["true", "false"]);
    } finally { view.dispose(); measure.mockRestore(); }
  });

  it("opens a live dashboard whose run finished before the agent resolved once history restores it", async () => {
    const measure = measureChatSpace();
    routeState.agentId = "pom%40east";
    routeState.session = "explicit-session";
    let resolveAgent: ((agent: unknown) => void) | undefined;
    fetchAgentMock.mockImplementation(() => new Promise((resolve) => { resolveAgent = resolve; }));
    let resolveHistory: ((history: unknown) => void) | undefined;
    fetchFullHistoryMock.mockImplementation(() => new Promise((resolve) => { resolveHistory = resolve; }));
    let subscription: SubscriptionCallbacks = {};
    subscribeToSessionMock.mockImplementation((_agent, _key, callbacks) => { subscription = callbacks; return () => {}; });
    loadMcpAppDataMock.mockImplementation(async (_agent, _session, id) => ({ args: {}, result: { content: [], structuredContent: { id: "garden", title: id } } }));
    const marker = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard" };
    const reference = { ...marker, key: "garden", recordId: "done-record" };
    const view = renderView();
    try {
      await waitFor(() => expect(subscribeToSessionMock).toHaveBeenCalled());
      subscription.onToolCall?.("done", "dashboard_update", {}, undefined, marker);
      subscription.onToolResult?.("done", "dashboard_update", "Updated", false, undefined, undefined, reference);
      subscription.onDone?.();
      await tick();
      resolveAgent!({ id: "pom@east", name: "Pom (east)", gateway: "east", model: { provider: "openai", model: "gpt-5" }, queueMode: "queue" });
      await tick();
      await tick();
      expect(queryByRole(view.container, "complementary")).toBeNull();
      await waitFor(() => expect(resolveHistory).toBeDefined());
      resolveHistory!({ sessionId: "explicit-session", isStreaming: false, activeTurn: null, messages: [
        { role: "assistant", timestamp: 1, content: [{ type: "toolCall", id: "done", name: "dashboard_update", arguments: {}, viewCall: true, view: marker }] },
        { role: "toolResult", timestamp: 2, toolCallId: "done", toolName: "dashboard_update", content: [{ type: "text", text: "Updated" }], view: reference },
      ] });
      await waitFor(() => expect(queryByRole(view.container, "complementary")).not.toBeNull());
      const panels = queryAllByRole(view.container, "tabpanel", { hidden: true });
      expect(panels).toHaveLength(1);
      expect(decodeURIComponent(panels[0].id)).toContain("east\ngarden");
    } finally { view.dispose(); measure.mockRestore(); }
  });

  it("opens live dashboards received while the agent and history load in arrival order, with the newest selected", async () => {
    const measure = measureChatSpace();
    routeState.agentId = "pom%40east";
    routeState.session = "explicit-session";
    let resolveAgent: ((agent: unknown) => void) | undefined;
    fetchAgentMock.mockImplementation(() => new Promise((resolve) => { resolveAgent = resolve; }));
    let resolveHistory: ((history: unknown) => void) | undefined;
    fetchFullHistoryMock.mockImplementation(() => new Promise((resolve) => { resolveHistory = resolve; }));
    let subscription: SubscriptionCallbacks = {};
    subscribeToSessionMock.mockImplementation((_agent, _key, callbacks) => { subscription = callbacks; return () => {}; });
    loadMcpAppDataMock.mockImplementation(async (_agent, _session, id) => ({ args: {}, result: { content: [], structuredContent: { id, title: id } } }));
    const marker = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard" };
    const view = renderView();
    try {
      await waitFor(() => expect(subscribeToSessionMock).toHaveBeenCalled());
      subscription.onToolCall?.("garden-call", "dashboard_update", {}, undefined, marker);
      subscription.onToolResult?.("garden-call", "dashboard_update", "Updated", false, undefined, undefined, { ...marker, key: "garden", recordId: "garden-record" });
      subscription.onDone?.();
      await tick();
      subscription.onToolCall?.("weather-call", "dashboard_update", {}, undefined, marker);
      subscription.onToolResult?.("weather-call", "dashboard_update", "Updated", false, undefined, undefined, { ...marker, key: "weather", recordId: "weather-record" });
      await tick();
      resolveAgent!({ id: "pom@east", name: "Pom (east)", gateway: "east", model: { provider: "openai", model: "gpt-5" }, queueMode: "queue" });
      await tick();
      await tick();
      expect(queryByRole(view.container, "complementary")).toBeNull();
      await waitFor(() => expect(resolveHistory).toBeDefined());
      resolveHistory!({ sessionId: "explicit-session", isStreaming: false, activeTurn: null, messages: ["garden", "weather"].flatMap((id, index) => [
        { role: "assistant", timestamp: index * 2 + 1, content: [{ type: "toolCall", id: `${id}-call`, name: "dashboard_update", arguments: {}, viewCall: true, view: marker }] },
        { role: "toolResult", timestamp: index * 2 + 2, toolCallId: `${id}-call`, toolName: "dashboard_update", content: [{ type: "text", text: "Updated" }], view: { ...marker, key: id, recordId: `${id}-record` } },
      ]) });
      await waitFor(() => expect(queryAllByRole(view.container, "tab")).toHaveLength(2));
      const tabs = queryAllByRole(view.container, "tab");
      expect(tabs.map((tab) => decodeURIComponent(tab.id).split("-tab-")[1])).toEqual(["yoplai\nui://yoplai/dashboard\neast\ngarden", "yoplai\nui://yoplai/dashboard\neast\nweather"]);
      expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["false", "true"]);
    } finally { view.dispose(); measure.mockRestore(); }
  });

  // The first history request can return a snapshot taken before a live result: the conversation loses the
  // result until the run ends and the history is read again.
  function staleHistoryRun(pendingAgent?: Promise<unknown>) {
    const measure = measureChatSpace();
    routeState.agentId = "pom%40east";
    routeState.session = "explicit-session";
    const agent = { id: "pom@east", name: "Pom (east)", gateway: "east", model: { provider: "openai", model: "gpt-5" }, queueMode: "queue" };
    fetchAgentMock.mockImplementation(async () => pendingAgent ?? agent);
    const histories: ((history: unknown) => void)[] = [];
    fetchFullHistoryMock.mockImplementation(() => new Promise((resolve) => { histories.push(resolve); }));
    let subscription: SubscriptionCallbacks = {};
    subscribeToSessionMock.mockImplementation((_agent, _key, callbacks) => { subscription = callbacks; return () => {}; });
    loadMcpAppDataMock.mockImplementation(async (_agent, _session, id) => ({ args: {}, result: { content: [], structuredContent: { id, title: id } } }));
    const marker = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard" };
    const view = renderView();
    return {
      view,
      agent,
      histories,
      // The run as the gateway holds it once these results arrived: an active turn, or the saved history when it is over.
      current(ids: string[], finished: boolean) {
        return finished ? this.persisted(ids) : { ...this.active, activeTurn: { ...this.active.activeTurn,
          toolCalls: ids.map((id) => ({ id: `${id}-call`, name: "dashboard_update", arguments: {}, status: "done", view: marker })),
          toolResults: ids.map((id) => ({ id: `${id}-call`, name: "dashboard_update", content: "Updated", isError: false, view: { ...marker, key: id, recordId: `${id}-record` } })) } };
      },
      idle: { sessionId: "explicit-session", isStreaming: false, activeTurn: null, messages: [] },
      active: { sessionId: "explicit-session", isStreaming: true, messages: [],
        activeTurn: { userText: "Update", userTimestamp: 1, startedAt: 1, thinking: "", text: "", toolCalls: [], toolResults: [] } },
      persisted: (ids: string[]) => ({ sessionId: "explicit-session", isStreaming: false, activeTurn: null, messages: ids.flatMap((id, index) => [
        { role: "assistant", timestamp: index * 2 + 1, content: [{ type: "toolCall", id: `${id}-call`, name: "dashboard_update", arguments: {}, viewCall: true, view: marker }] },
        { role: "toolResult", timestamp: index * 2 + 2, toolCallId: `${id}-call`, toolName: "dashboard_update", content: [{ type: "text", text: "Updated" }], view: { ...marker, key: id, recordId: `${id}-record` } },
      ]) }),
      async result(id: string) {
        subscription.onToolCall?.(`${id}-call`, "dashboard_update", {}, undefined, marker);
        subscription.onToolResult?.(`${id}-call`, "dashboard_update", "Updated", false, undefined, undefined, { ...marker, key: id, recordId: `${id}-record` });
        await tick();
      },
      async done() { subscription.onDone?.(); await tick(); },
      async historyUpdated() { subscription.onHistoryUpdated?.(); await tick(); },
      async started() {
        await waitFor(() => expect(subscribeToSessionMock).toHaveBeenCalled());
        await waitFor(() => expect(histories).toHaveLength(1));
        await waitFor(() => expect(view.container.textContent).toContain("Pom (east)"));
      },
      end() { view.dispose(); measure.mockRestore(); },
    };
  }

  it.each([
    ["an idle snapshot", "idle", false],
    ["an active snapshot without the call", "active", false],
    ["an idle snapshot that returns after the run finished", "idle", true],
  ] as const)("opens a live dashboard once the history holds it, after %s taken before its result dropped it", async (_name, snapshot, doneFirst) => {
    const run = staleHistoryRun();
    try {
      await run.started();
      await run.result("garden");
      if (doneFirst) await run.done();
      run.histories[0](run[snapshot]);
      await tick();
      if (!doneFirst) await run.done();
      await run.historyUpdated();
      expect(run.histories).toHaveLength(2);
      // The fresh history shows the persisted result again: its data is read once more.
      const loads = () => loadMcpAppDataMock.mock.calls.filter((call) => call[2] === "garden-call").length;
      const before = loads();
      run.histories[1](run.persisted(["garden"]));
      await waitFor(() => expect(loads()).toBeGreaterThan(before));
      await waitFor(() => expect(queryByRole(run.view.container, "complementary")).not.toBeNull());
      const panels = queryAllByRole(run.view.container, "tabpanel", { hidden: true });
      expect(panels).toHaveLength(1);
      expect(decodeURIComponent(panels[0].id)).toContain("east\ngarden");
    } finally { run.end(); }
  });

  it("keeps arrival order when a history snapshot drops the first of two live dashboards", async () => {
    const run = staleHistoryRun();
    try {
      await run.started();
      await run.result("garden");
      run.histories[0](run.idle);
      await tick();
      await run.result("weather");
      await run.done();
      await run.historyUpdated();
      expect(run.histories).toHaveLength(2);
      run.histories[1](run.persisted(["garden", "weather"]));
      await waitFor(() => expect(queryAllByRole(run.view.container, "tab")).toHaveLength(2));
      const tabs = queryAllByRole(run.view.container, "tab");
      expect(tabs.map((tab) => decodeURIComponent(tab.id).split("-tab-")[1])).toEqual(["yoplai\nui://yoplai/dashboard\neast\ngarden", "yoplai\nui://yoplai/dashboard\neast\nweather"]);
      expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["false", "true"]);
    } finally { run.end(); }
  });

  it("opens a later live dashboard when the fresh history leaves the first one out of its page", async () => {
    const run = staleHistoryRun();
    try {
      await run.started();
      await run.result("garden");
      run.histories[0](run.idle);
      await tick();
      await run.result("weather");
      await run.done();
      await run.historyUpdated();
      await waitFor(() => expect(run.histories).toHaveLength(2));
      run.histories[1](run.persisted(["weather"]));
      await waitFor(() => expect(queryByRole(run.view.container, "complementary")).not.toBeNull());
      const panels = queryAllByRole(run.view.container, "tabpanel", { hidden: true });
      expect(panels).toHaveLength(1);
      expect(decodeURIComponent(panels[0].id)).toContain("east\nweather");
    } finally { run.end(); }
  });

  it.each(["idle", "active"] as const)("keeps the fresh transcript and no Stop button when a superseded first history response returns %s", async (snapshot) => {
    const run = staleHistoryRun();
    try {
      await run.started();
      await run.result("garden");
      await run.done();
      await run.historyUpdated();
      await waitFor(() => expect(run.histories).toHaveLength(2));
      const fresh = run.persisted(["garden"]);
      run.histories[1]({ ...fresh, messages: [...fresh.messages, { role: "assistant", timestamp: 9, content: [{ type: "text", text: "Garden dashboard is ready" }] }] });
      await waitFor(() => expect(run.view.container.textContent).toContain("Garden dashboard is ready"));
      run.histories[0](run[snapshot]);
      await tick();
      await tick();
      expect(run.view.container.textContent).toContain("Garden dashboard is ready");
      expect(queryByRole(run.view.container, "button", { name: "Stop agent" })).toBeNull();
    } finally { run.end(); }
  });

  // Every order of: agent resolved (A), first history response (H0), garden result (G), weather result (W), run done (D),
  // history_updated (U) and the response to its history request (H1). The first history request starts once the agent
  // resolves. Its response is a stale snapshot (idle, or active without the calls) or holds what arrived before it.
  const liveOrders: [string, "idle" | "active" | "current"][] = [];
  for (const run of [["G", "D", "U", "H1"], ["G", "W", "D", "U", "H1"], ["G", "D", "W", "U", "H1"]]) {
    for (let a = 0; a <= run.length; a++) for (let h = a + 1; h <= run.length + 1; h++) {
      const order = [...run];
      order.splice(a, 0, "A");
      order.splice(h, 0, "H0");
      for (const snapshot of ["idle", "active", "current"] as const) liveOrders.push([order.join(" "), snapshot]);
    }
  }

  it.each(liveOrders)("opens live dashboards in arrival order with the last one selected (%s, %s first history)", async (order, snapshot) => {
    let resolveAgent: ((agent: unknown) => void) | undefined;
    const run = staleHistoryRun(new Promise((resolve) => { resolveAgent = resolve; }));
    const events = order.split(" ");
    const views = events.includes("W") ? ["garden", "weather"] : ["garden"];
    // A history_updated that precedes the agent sends its history request before the first load does.
    const refetch = events.indexOf("U") < events.indexOf("A") ? 0 : 1;
    const seen: string[] = [];
    let finished = false;
    try {
      await waitFor(() => expect(subscribeToSessionMock).toHaveBeenCalled());
      for (const event of events) {
        if (event === "A") { resolveAgent!(run.agent); await tick(); }
        else if (event === "G" || event === "W") { seen.push(views[seen.length]); await run.result(seen[seen.length - 1]); }
        else if (event === "D") { finished = true; await run.done(); }
        else if (event === "U") await run.historyUpdated();
        else {
          const request = event === "H1" ? refetch : 1 - refetch;
          await waitFor(() => expect(run.histories.length).toBeGreaterThan(request));
          // A first load that starts after history_updated is taken after every result, so it holds them.
          run.histories[request](event === "H1" ? run.persisted(views) : snapshot === "current" || refetch === 0 ? run.current(seen, finished) : run[snapshot]);
          await tick();
        }
      }
      if (views.length === 1) {
        await waitFor(() => expect(queryByRole(run.view.container, "complementary")).not.toBeNull());
        const panels = queryAllByRole(run.view.container, "tabpanel", { hidden: true });
        expect(panels).toHaveLength(1);
        expect(decodeURIComponent(panels[0].id)).toContain("east\ngarden");
      } else {
        await waitFor(() => expect(queryAllByRole(run.view.container, "tab")).toHaveLength(2));
        const tabs = queryAllByRole(run.view.container, "tab");
        expect(tabs.map((tab) => decodeURIComponent(tab.id).split("-tab-")[1])).toEqual(["yoplai\nui://yoplai/dashboard\neast\ngarden", "yoplai\nui://yoplai/dashboard\neast\nweather"]);
        expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["false", "true"]);
      }
    } finally { run.end(); }
  });

  it.each(["failure", "timeout"])("keeps chat progressing and the last dashboard visible after a data %s", async (failure) => {
    const measure = measureChatSpace();
    loadMcpAppDataMock.mockResolvedValue({ args: {}, result: { content: [], structuredContent: { id: "garden", title: "Garden overview" } } });
    const view = await startFullStream();
    const marker = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard" };
    let finish: ((data: unknown) => void) | undefined;
    try {
      view.callbacks()?.onToolCall?.("created-dashboard", "dashboard_create", {}, undefined, marker);
      view.callbacks()?.onToolResult?.("created-dashboard", "dashboard_create", "Created", false, undefined, undefined, { ...marker, recordId: "created-record", key: "garden" });
      await waitFor(() => expect(queryByTitle(view.container, "Garden overview dashboard")).not.toBeNull());
      const frame = queryByTitle(view.container, "Garden overview dashboard");
      if (failure === "timeout") {
        vi.useFakeTimers();
        loadMcpAppDataMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      } else loadMcpAppDataMock.mockRejectedValueOnce(new Error("offline"));
      view.callbacks()?.onToolCall?.("updated-dashboard", "dashboard_update", {}, undefined, marker);
      view.callbacks()?.onToolResult?.("updated-dashboard", "dashboard_update", "Updated", false, undefined, undefined, { ...marker, recordId: "updated-record", key: "garden" });
      view.onText("Chat keeps going.");
      if (failure === "timeout") await vi.advanceTimersByTimeAsync(10000);
      else await tick();
      expect(queryByText(view.container, "Dashboard update unavailable")).not.toBeNull();
      expect(queryByTitle(view.container, "Garden overview dashboard")).toBe(frame);
      expect(view.container.textContent).toContain("Chat keeps going.");
      finish?.({ args: {}, result: { content: [], structuredContent: { id: "garden", title: "Too late" } } });
      if (failure === "timeout") await vi.advanceTimersByTimeAsync(0);
      expect(queryByTitle(view.container, "Too late dashboard")).toBeNull();
    } finally { vi.useRealTimers(); view.dispose(); measure.mockRestore(); }
  });

  it("keeps the panel's call after collapse, even when the next update fails", async () => {
    const measure = measureChatSpace(700);
    let subscription: SubscriptionCallbacks = {};
    subscribeToSessionMock.mockImplementation((_agent, _key, callbacks) => { subscription = callbacks; return () => {}; });
    const marker = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard" };
    const reference = { ...marker, recordId: "saved-record", key: "garden" };
    fetchFullHistoryMock.mockResolvedValue({ sessionId: "session-main", messages: [
      { role: "assistant", timestamp: 1, content: [{ type: "toolCall", id: "v1", name: "dashboard_create", arguments: {}, viewCall: true, view: marker }] },
      { role: "toolResult", timestamp: 2, toolCallId: "v1", toolName: "dashboard_create", content: [{ type: "text", text: "Created" }], view: reference },
    ] });
    loadMcpAppDataMock.mockImplementation(async (_agent, _session, id) => {
      if (id === "v3") throw new Error("offline");
      return { args: {}, result: { content: [], structuredContent: { id: "garden", title: id } } };
    });
    const view = renderView();
    try {
      await waitFor(() => expect(queryByTitle(view.container, "v1 dashboard")).not.toBeNull());
      queryByRole(view.container, "button", { name: "Expand" })!.click();
      await waitFor(() => expect(queryByRole(view.container, "complementary")).not.toBeNull());
      const panel = queryByRole(view.container, "complementary")!;
      subscription.onToolCall?.("v2", "dashboard_update", {}, undefined, marker);
      subscription.onToolResult?.("v2", "dashboard_update", "Updated", false, undefined, undefined, { ...reference, recordId: "v2-record" });
      await waitFor(() => expect(queryByTitle(panel, "v2 dashboard")).not.toBeNull());
      loadMcpAppDataMock.mockClear();
      queryByRole(panel, "button", { name: "Collapse" })!.click();
      await waitFor(() => expect(queryByTitle(view.container, "v2 dashboard")).not.toBeNull());
      expect(loadMcpAppDataMock.mock.calls.map((call) => call[2])).not.toContain("v1");
      subscription.onToolCall?.("v3", "dashboard_update", {}, undefined, marker);
      subscription.onToolResult?.("v3", "dashboard_update", "Updated", false, undefined, undefined, { ...reference, recordId: "v3-record" });
      await waitFor(() => expect(queryByText(view.container, "Dashboard update unavailable")).not.toBeNull());
      expect(queryByTitle(view.container, "v2 dashboard")).not.toBeNull();
    } finally { view.dispose(); measure.mockRestore(); }
  });

  it("expands the last good dashboard when the latest update failed", async () => {
    const measure = measureChatSpace(700);
    let subscription: SubscriptionCallbacks = {};
    subscribeToSessionMock.mockImplementation((_agent, _key, callbacks) => { subscription = callbacks; return () => {}; });
    const marker = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard" };
    const reference = { ...marker, recordId: "saved-record", key: "garden" };
    fetchFullHistoryMock.mockResolvedValue({ sessionId: "session-main", messages: [
      { role: "assistant", timestamp: 1, content: [{ type: "toolCall", id: "v1", name: "dashboard_create", arguments: {}, viewCall: true, view: marker }] },
      { role: "toolResult", timestamp: 2, toolCallId: "v1", toolName: "dashboard_create", content: [{ type: "text", text: "Created" }], view: reference },
    ] });
    loadMcpAppDataMock.mockImplementation(async (_agent, _session, id) => {
      if (id === "v2") throw new Error("offline");
      return { args: {}, result: { content: [], structuredContent: { id: "garden", title: id } } };
    });
    const view = renderView();
    try {
      await waitFor(() => expect(queryByTitle(view.container, "v1 dashboard")).not.toBeNull());
      subscription.onToolCall?.("v2", "dashboard_update", {}, undefined, marker);
      subscription.onToolResult?.("v2", "dashboard_update", "Updated", false, undefined, undefined, { ...reference, recordId: "v2-record" });
      await waitFor(() => expect(queryByText(view.container, "Dashboard update unavailable")).not.toBeNull());
      queryByRole(view.container, "button", { name: "Expand" })!.click();
      await waitFor(() => expect(queryByRole(view.container, "complementary")).not.toBeNull());
      await waitFor(() => expect(queryByTitle(queryByRole(view.container, "complementary")!, "v1 dashboard")).not.toBeNull());
    } finally { view.dispose(); measure.mockRestore(); }
  });

  it.each([false, undefined])("auto-opens a live dashboard with appsAvailable %s, then reloads its updated record", async (available) => {
    if (available === undefined) {
      resetCapabilitiesForTests();
      fetchCapabilitiesMock.mockImplementation(() => new Promise(() => {}));
    } else {
      setCapabilitiesForTests({ apps: { available } });
      fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: [], apps: { available } });
    }
    const measure = measureChatSpace();
    fetchSimpleHistoryMock.mockResolvedValue({ messages: [], isStreaming: false, activeTurn: null });
    fetchFullHistoryMock.mockResolvedValue({ messages: [], isStreaming: false, activeTurn: null });
    loadMcpAppDataMock.mockResolvedValue({ args: {}, result: { content: [], structuredContent: { id: "garden", title: "Garden overview" } } });
    const view = await startFullStream();
    fetchFullHistoryMock.mockResolvedValue({ sessionId: "first-session", messages: [], isStreaming: false, activeTurn: null });
    const marker = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard" };
    try {
      view.callbacks()?.onToolCall?.("created-dashboard", "dashboard_create", {}, undefined, marker);
      view.callbacks()?.onToolResult?.("created-dashboard", "dashboard_create", "Created", false, undefined, undefined, { ...marker, recordId: "created-record", key: "garden" });
      await waitFor(() => expect(queryByRole(view.container, "complementary")).not.toBeNull());
      const panel = queryByRole(view.container, "complementary")!;
      await waitFor(() => expect(queryByTitle(panel, "Garden overview dashboard")).not.toBeNull());
      const frame = queryByTitle(panel, "Garden overview dashboard") as HTMLIFrameElement;
      expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
      expect(queryByRole(view.container, "button", { name: "Dashboard · shown in the side panel" })).not.toBeNull();
      frame.src = "/d/garden?old=1";
      loadMcpAppDataMock.mockResolvedValue({ args: {}, result: { content: [], structuredContent: { id: "garden", title: "Garden revised" } } });
      view.callbacks()?.onToolCall?.("updated-dashboard", "dashboard_update", {}, undefined, marker);
      view.callbacks()?.onToolResult?.("updated-dashboard", "dashboard_update", "Updated", false, undefined, undefined, { ...marker, recordId: "updated-record", key: "garden" });
      await waitFor(() => expect(queryByTitle(panel, "Garden revised dashboard")).toBe(frame));
      expect(frame.getAttribute("src")).toBe("/d/garden");
    } finally { view.dispose(); measure.mockRestore(); }
  });

  // ALG-708 Testing Decisions + Groom GO f321c105 approve ChatView's public
  // stream/DOM seam: catches live opening/reuse, misses browser sandbox networking.
  it("resolves a fresh chat before loading its first result-only extension frame", async () => {
    const measure = measureChatSpace();
    fetchFullHistoryMock.mockResolvedValue({ messages: [], isStreaming: false, activeTurn: null });
    loadMcpAppDataMock.mockResolvedValue({ args: {}, result: { content: [], structuredContent: {
      extensionId: "questionnaire", url: "/x/questionnaire/form-one", title: "Project choices", key: "form-one",
    } } });
    const view = await startFullStream();
    let resolveSession: ((value: { messages: never[]; sessionId: string }) => void) | undefined;
    fetchFullHistoryMock.mockImplementationOnce(() => new Promise((resolve) => { resolveSession = resolve; }));
    try {
      view.callbacks()?.onToolCall?.("fresh-interview", "interview_ask", {});
      view.callbacks()?.onToolResult?.("fresh-interview", "interview_ask", "Form ready", false, undefined, undefined, {
        server: "yoplai", tool: "extension-frame", resourceUri: "ui://yoplai/extension-frame", recordId: "fresh-form-record", key: "questionnaire:form-one", title: "Project choices",
      });
      await tick();
      expect(loadMcpAppDataMock).not.toHaveBeenCalled();
      expect(resolveSession).toBeTypeOf("function");
      resolveSession!({ messages: [], sessionId: "fresh-interview-session" });
      await waitFor(() => expect(queryByTitle(view.container, "Project choices view")).not.toBeNull());
      expect(loadMcpAppDataMock).toHaveBeenCalledWith("agent-1", "fresh-interview-session", "fresh-interview", expect.any(AbortSignal));
      expect(queryByTitle(queryByRole(view.container, "complementary")!, "Project choices view")).not.toBeNull();
    } finally { view.dispose(); measure.mockRestore(); }
  });

  it("keeps a fresh chat progressing if its extension frame session lookup hangs", async () => {
    const measure = measureChatSpace();
    fetchFullHistoryMock.mockResolvedValue({ messages: [], isStreaming: false, activeTurn: null });
    const view = await startFullStream();
    let lookupSignal: AbortSignal | undefined;
    fetchFullHistoryMock.mockImplementationOnce((_agent, _key, _id, _page, signal) => {
      lookupSignal = signal;
      return new Promise(() => {});
    });
    vi.useFakeTimers();
    try {
      view.callbacks()?.onToolCall?.("unresolved-interview", "interview_ask", {});
      view.callbacks()?.onToolResult?.("unresolved-interview", "interview_ask", "Form ready", false, undefined, undefined, {
        server: "yoplai", tool: "extension-frame", resourceUri: "ui://yoplai/extension-frame", recordId: "unresolved-form-record", key: "questionnaire:form-one", title: "Project choices",
      });
      view.onText("Chat continues while its session resolves.");
      await vi.advanceTimersByTimeAsync(15_000);
      expect(loadMcpAppDataMock).not.toHaveBeenCalled();
      expect(view.container.querySelector("iframe")).toBeNull();
      expect(view.container.textContent).toContain("View unavailable");
      expect(view.container.textContent).toContain("Chat continues while its session resolves.");
      expect(lookupSignal?.aborted).toBe(true);
    } finally { vi.useRealTimers(); view.dispose(); measure.mockRestore(); }
  });

  it("opens an extension frame from result metadata and reuses its key", async () => {
    const measure = measureChatSpace();
    loadMcpAppDataMock.mockResolvedValue({ args: {}, result: { content: [], structuredContent: {
      extensionId: "questionnaire", url: "/x/questionnaire/form-one", title: "Project choices", key: "form-one",
    } } });
    const { container, dispose, callbacks } = await startFullStream();
    const marker = { server: "yoplai", tool: "extension-frame", resourceUri: "ui://yoplai/extension-frame" };
    try {
      callbacks()?.onToolCall?.("interview-one", "interview_ask", {});
      callbacks()?.onToolResult?.("interview-one", "interview_ask", "Form ready", false, undefined, undefined, { ...marker, recordId: "form-record", key: "questionnaire:form-one", title: "Project choices" });
      await waitFor(() => expect(queryByRole(container, "complementary")).not.toBeNull());
      const panel = queryByRole(container, "complementary")!;
      await waitFor(() => expect(queryByTitle(panel, "Project choices view")).not.toBeNull());
      const frame = queryByTitle(panel, "Project choices view") as HTMLIFrameElement;
      expect(frame.getAttribute("src")).toBe("/x/questionnaire/form-one");
      expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
      callbacks()?.onToolCall?.("interview-two", "interview_ask", {});
      callbacks()?.onToolResult?.("interview-two", "interview_ask", "Form ready again", false, undefined, undefined, { ...marker, recordId: "form-record-two", key: "questionnaire:form-one", title: "Project choices" });
      await tick();
      expect(queryByTitle(panel, "Project choices view")).toBe(frame);
      expect(panel.querySelectorAll("iframe")).toHaveLength(1);
    } finally { dispose(); measure.mockRestore(); }
  });

  it.each(["simple", "full"])("replays a result-only extension frame inline in %s history without opening the panel", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    const measure = measureChatSpace();
    const marker = { server: "yoplai", tool: "extension-frame", resourceUri: "ui://yoplai/extension-frame" };
    fetchFullHistoryMock.mockResolvedValue({ sessionId: "session-main", messages: [
      { role: "assistant", timestamp: 1, content: [{ type: "toolCall", id: "saved-interview", name: "interview_ask", arguments: {}, viewCall: false }] },
      { role: "toolResult", timestamp: 2, toolCallId: "saved-interview", toolName: "interview_ask", content: [{ type: "text", text: "Form ready" }], view: { ...marker, recordId: "saved-record", key: "questionnaire:form-one", title: "Project choices" } },
    ] });
    loadMcpAppDataMock.mockResolvedValue({ args: {}, result: { content: [], structuredContent: { extensionId: "questionnaire", url: "/x/questionnaire/form-one", title: "Project choices", key: "form-one" } } });
    const { container, dispose } = renderView();
    try {
      await waitFor(() => expect(queryByTitle(container, "Project choices view")).not.toBeNull());
      expect(queryByRole(container, "complementary")).toBeNull();
    } finally { dispose(); measure.mockRestore(); }
  });

  it.each(["https://foreign.example.test/form", "/x/another/form", "/x/questionnaire/../another/form"])("refuses an extension frame whose captured data points outside its pages: %s", async (url) => {
    const measure = measureChatSpace();
    loadMcpAppDataMock.mockResolvedValue({ args: {}, result: { content: [], structuredContent: { extensionId: "questionnaire", url, title: "Project choices", key: "form-one" } } });
    const view = await startFullStream();
    try {
      view.callbacks()?.onToolCall?.("unsafe-interview", "interview_ask", {});
      view.callbacks()?.onToolResult?.("unsafe-interview", "interview_ask", "Form ready", false, undefined, undefined, { server: "yoplai", tool: "extension-frame", resourceUri: "ui://yoplai/extension-frame", recordId: "unsafe-record", key: "questionnaire:form-one" });
      await waitFor(() => expect(queryByText(view.container, "View unavailable")).not.toBeNull());
      expect(view.container.querySelector("iframe")).toBeNull();
    } finally { view.dispose(); measure.mockRestore(); }
  });

  it("keeps chat progressing when an extension frame's data request hangs", async () => {
    const measure = measureChatSpace();
    loadMcpAppDataMock.mockImplementation(() => new Promise(() => {}));
    const view = await startFullStream();
    try {
      vi.useFakeTimers();
      view.callbacks()?.onToolCall?.("hanging-interview", "interview_ask", {});
      view.callbacks()?.onToolResult?.("hanging-interview", "interview_ask", "Form ready", false, undefined, undefined, { server: "yoplai", tool: "extension-frame", resourceUri: "ui://yoplai/extension-frame", recordId: "hanging-record", key: "questionnaire:form-one" });
      view.onText("Chat continues while the form loads.");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(queryByText(view.container, "View unavailable")).not.toBeNull();
      expect(view.container.textContent).toContain("Chat continues while the form loads.");
    } finally { vi.useRealTimers(); view.dispose(); measure.mockRestore(); }
  });

  it("labels the compact dashboard card and focuses its panel", async () => {
    const measure = measureChatSpace();
    loadMcpAppDataMock.mockResolvedValue({ args: {}, result: { content: [], structuredContent: { id: "garden", title: "Garden overview" } } });
    const { container, dispose, callbacks } = await startFullStream();
    try {
      const marker = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard" };
      callbacks()?.onToolCall?.("live-dashboard", "dashboard_create", {}, undefined, marker);
      callbacks()?.onToolResult?.("live-dashboard", "dashboard_create", "Dashboard created", false, undefined, undefined, { ...marker, recordId: "dashboard-record", key: "garden" });
      await waitFor(() => expect(queryByRole(container, "complementary", { name: "App view" })).not.toBeNull());
      const panel = queryByRole(container, "complementary", { name: "App view" })!;
      await waitFor(() => expect(queryByTitle(panel, "Garden overview dashboard")).not.toBeNull());
      const card = queryByRole(container, "button", { name: "Dashboard · shown in the side panel" });
      expect(card).not.toBeNull();
      expect(card!.querySelector(".lucide-columns-2")).not.toBeNull();
      card!.click();
      expect(document.activeElement).toBe(panel);
      queryByRole(panel, "button", { name: "Collapse" })!.click();
      await waitFor(() => expect(queryByRole(container, "complementary")).toBeNull());
      expect(queryByTitle(container, "Garden overview dashboard")).not.toBeNull();
    } finally { dispose(); measure.mockRestore(); }
  });

  it.each([
    [1280, 1000, true],
    [769, 726, true],
    [768, 1000, false],
    [1280, 725, false],
    [700, 1000, false],
  ] as const)("opens live dashboards only when the split fits (%i, %i => %s)", async (viewport, row, opens) => {
    const measure = measureChatSpace(viewport, row);
    loadMcpAppDataMock.mockResolvedValue({ args: {}, result: { content: [], structuredContent: { id: "garden", title: "Garden overview" } } });
    const { container, dispose, callbacks } = await startFullStream();
    try {
      const marker = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard" };
      callbacks()?.onToolCall?.("guarded", "dashboard_create", {}, undefined, marker);
      callbacks()?.onToolResult?.("guarded", "dashboard_create", "Dashboard created", false, undefined, undefined, { ...marker, recordId: "guarded-record", key: "garden" });
      await waitFor(() => expect(queryByTitle(container, "Garden overview dashboard")).not.toBeNull());
      expect(!!queryByRole(container, "complementary")).toBe(opens);
    } finally { dispose(); measure.mockRestore(); }
  });

  it("opens the side panel for an HTML file sent in a live direct stream", async () => {
    enableAppViews();
    const measure = measureChatSpace();
    const { container, dispose, callbacks } = await startFullStream();
    try {
      sendViewFile(callbacks(), "live-report", { fileId: "live-html", filename: "report.html", mimeType: "text/html", size: 64, title: "Live report" });
      await waitFor(() => expect(queryByRole(container, "complementary", { name: "App view" })).not.toBeNull());
      const panel = queryByRole(container, "complementary", { name: "App view" })!;
      await waitFor(() => expect(queryByTitle(panel, "Live report file view")).not.toBeNull());
      expect(queryByRole(panel, "link", { name: "Download" })?.getAttribute("href")).toBe("/api/media/download/live-html");
    } finally { dispose(); measure.mockRestore(); }
  });

  it("shows the file icon on the compact panel button and focuses its panel", async () => {
    enableAppViews();
    const existingFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/agents/agent-1/settings")) return Promise.resolve(Response.json({
        name: "Fixture", canEditAgent: true, skills: { global: [], agent: [], user: [] },
      }));
      if (String(input).endsWith("/agent-management/models")) return Promise.resolve(Response.json({ models: [] }));
      return existingFetch(input, init);
    });
    const measure = measureChatSpace();
    const { container, dispose, callbacks } = await startFullStream();
    try {
      sendViewFile(callbacks(), "panel-report", { fileId: "panel-pdf", filename: "report.pdf", mimeType: "application/pdf", size: 64, title: "Live report" });
      await waitFor(() => expect(queryByRole(container, "complementary", { name: "App view" })).not.toBeNull());
      const panel = queryByRole(container, "complementary", { name: "App view" })!;
      const card = queryByRole(container, "button", { name: "Live report · shown in the side panel" });
      expect(card).not.toBeNull();
      expect(card!.textContent).toContain("PDF");
      card!.click();
      expect(document.activeElement).toBe(panel);
      getByRole(container, "button", { name: "Settings" }).click();
      const settings = getByRole(container, "region", { name: "Settings" });
      const name = await within(settings).findByRole<HTMLInputElement>("textbox", { name: "Name" });
      fireEvent.input(name, { target: { value: "Draft agent" } });
      const open = getByRole(container, "button", { name: "Live report · open in a side panel tab" });
      open.click();
      const prompt = () => getByRole(document.body, "alertdialog", { name: "Discard unsaved changes?" });
      getByRole(prompt(), "button", { name: "Keep editing" }).click();
      expect(name.value).toBe("Draft agent");
      open.click();
      getByRole(prompt(), "button", { name: "Discard" }).click();
      expect(queryByRole(container, "region", { name: "Settings" })).toBeNull();
      expect(document.activeElement).toBe(panel);
    } finally { dispose(); measure.mockRestore(); }
  });

  it.each([
    ["notes.md", "text/markdown", 1280, 1000, true],
    ["report.pdf", "application/octet-stream", 1280, 1000, true],
    ["report.htm", "application/octet-stream", 1280, 1000, true],
    ["picture.png", "image/png", 1280, 1000, false],
    ["notes.txt", "text/plain", 1280, 1000, false],
    ["data.json", "application/json", 1280, 1000, false],
    ["report.html", "application/zip", 1280, 1000, false],
    ["report.html", "text/html", 769, 726, true],
    ["report.html", "text/html", 768, 1000, false],
    ["report.html", "text/html", 1280, 725, false],
    ["report.html", "text/html", 700, 1000, false],
  ] as const)("auto-opens live %s (%s), viewport %i, row %i: %s", async (filename, mimeType, viewport, row, opens) => {
    enableAppViews();
    const measure = measureChatSpace(viewport, row);
    const { container, dispose, callbacks } = await startFullStream();
    try {
      sendViewFile(callbacks(), "live-file", { fileId: "file", filename, mimeType, size: 64, title: "Sent file" });
      await waitFor(() => expect(queryByTitle(container, "Sent file file view")).not.toBeNull());
      expect(!!queryByRole(container, "complementary", { name: "App view" })).toBe(opens);
    } finally { dispose(); measure.mockRestore(); }
  });

  it("auto-opens a live subscription document while external app results stay inline", async () => {
    enableAppViews();
    const measure = measureChatSpace();
    let subscription: SubscriptionCallbacks = {};
    subscribeToSessionMock.mockImplementation((_agent, _key, callbacks) => { subscription = callbacks; return () => {}; });
    const { container, dispose } = renderView();
    try {
      await tick();
      await tick();
      const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/drawing.html" };
      subscription.onToolCall?.("external-view", "fixture_draw", {}, undefined, marker);
      subscription.onToolResult?.("external-view", "fixture_draw", "Drawn", false, undefined, undefined, { ...marker, recordId: "external-record", file: { fileId: "external", filename: "external.html", mimeType: "text/html", size: 64 } });
      await waitFor(() => expect(queryByTitle(container, "external.html file view")).not.toBeNull());
      expect(queryByRole(container, "complementary")).toBeNull();
      sendViewFile(subscription, "sub-report", { fileId: "subscription-html", filename: "report.html", mimeType: "text/html", size: 64 });
      await waitFor(() => expect(queryByRole(container, "complementary")).not.toBeNull());
      expect(queryByRole(queryByRole(container, "complementary")!, "link", { name: "Download" })?.getAttribute("href")).toBe("/api/media/download/subscription-html");
    } finally { dispose(); measure.mockRestore(); }
  });

  it("keeps historical and reconnect documents inline on a wide screen", async () => {
    enableAppViews();
    const measure = measureChatSpace();
    let subscription: SubscriptionCallbacks = {};
    subscribeToSessionMock.mockImplementation((_agent, _key, callbacks) => { subscription = callbacks; return () => {}; });
    const marker = { server: "yoplai", tool: "send_file", resourceUri: "ui://yoplai/file-viewer" };
    const file = { fileId: "saved-html", filename: "saved.html", mimeType: "text/html", size: 64, title: "Saved report" };
    fetchFullHistoryMock.mockResolvedValue({ sessionId: "session-main", messages: [
      { role: "assistant", timestamp: 1, content: [{ type: "toolCall", id: "saved-call", name: "send_file", arguments: {}, viewCall: true, view: marker }] },
      { role: "toolResult", timestamp: 2, toolCallId: "saved-call", toolName: "send_file", content: [{ type: "text", text: "File sent to user" }], view: { ...marker, recordId: "saved-record", file } },
    ] });
    const { container, dispose } = renderView();
    try {
      await waitFor(() => expect(queryByTitle(container, "Saved report file view")).not.toBeNull());
      expect(queryByRole(container, "complementary")).toBeNull();
      subscription.onActiveTurn?.({
        userText: "Report", userTimestamp: 3, startedAt: 3, thinking: "", text: "",
        toolCalls: [{ id: "reconnect-call", name: "send_file", arguments: {}, status: "done", view: marker }],
        toolResults: [{ id: "reconnect-call", name: "send_file", content: "File sent to user", isError: false, view: { ...marker, recordId: "reconnect-record", file: { ...file, fileId: "reconnected", filename: "reconnected.html", title: "Reconnected report" } } }],
      });
      await waitFor(() => expect(queryByTitle(container, "Reconnected report file view")).not.toBeNull());
      expect(queryByRole(container, "complementary")).toBeNull();
    } finally { dispose(); measure.mockRestore(); }
  });

  it("keeps live documents in tabs and collapses only the active tab", async () => {
    enableAppViews();
    const measure = measureChatSpace();
    const { container, dispose, callbacks } = await startFullStream();
    try {
      sendViewFile(callbacks(), "first-doc", { fileId: "report", filename: "report.html", mimeType: "text/html", size: 64, title: "Report" });
      await waitFor(() => expect(queryByTitle(queryByRole(container, "complementary")!, "Report file view")).not.toBeNull());
      const first = queryByTitle(container, "Report file view") as HTMLIFrameElement;
      expect(queryByRole(container, "tablist")).toBeNull();
      sendViewFile(callbacks(), "second-doc", { fileId: "plan", filename: "plan.md", mimeType: "text/markdown", size: 64, title: "Plan" });
      await waitFor(() => expect(queryByTitle(queryByRole(container, "complementary")!, "Plan file view")).not.toBeNull());
      const panel = queryByRole(container, "complementary")!;
      expect(first.isConnected).toBe(true);
      expect(queryAllByRole(panel, "tab").map((tab) => tab.getAttribute("title"))).toEqual(["Report", "Plan"]);
      expect(queryByRole(panel, "tab", { name: "Plan" })?.getAttribute("aria-selected")).toBe("true");
      const second = queryByTitle(queryByRole(container, "complementary")!, "Plan file view") as HTMLIFrameElement;
      queryByRole(panel, "tab", { name: "Report" })!.click();
      expect(queryByTitle(panel, "Report file view")).toBe(first);
      expect(second.isConnected).toBe(true);
      queryByRole(panel, "tab", { name: "Plan" })!.click();
      initializeApp(second);
      queryByRole(queryByRole(container, "complementary")!, "button", { name: "Collapse" })!.click();
      appMessage(second, { jsonrpc: "2.0", id: "mage-resource-teardown", result: {} });
      await waitFor(() => expect(second.isConnected).toBe(false));
      expect(queryByRole(container, "complementary")).toBe(panel);
      expect(queryByTitle(panel, "Report file view")).toBe(first);
      expect(queryByRole(panel, "tablist")).toBeNull();
      sendViewFile(callbacks(), "revised-doc", { fileId: "revised-plan", filename: "plan.md", mimeType: "text/markdown", size: 128, title: "Revised plan" });
      // The reopened panel starts at the last shown version, then updates to the revision once connected.
      await waitFor(() => expect(queryByTitle(queryByRole(container, "complementary")!, "Plan file view")).not.toBeNull());
      initializeApp(queryByTitle(queryByRole(container, "complementary")!, "Plan file view") as HTMLIFrameElement);
      await waitFor(() => expect(queryByTitle(queryByRole(container, "complementary")!, "Revised plan file view")).not.toBeNull());
      expect(queryByRole(queryByRole(container, "complementary")!, "link", { name: "Download" })?.getAttribute("href")).toBe("/api/media/download/revised-plan");
    } finally { dispose(); measure.mockRestore(); }
  });

  it("keeps the first view loaded when a second tab opens and bootstraps it again if its sandbox restarts", async () => {
    enableAppViews();
    loadMcpAppViewMock.mockImplementation(async (_agent, _session, callId) => ({
      available: true, sandboxUrl: "https://apps.test/sandbox", appsOrigin: "https://apps.test", server: "yoplai",
      toolName: "send_file", args: { path: `${callId}.file` }, result: { content: [{ type: "text", text: `${callId} sent` }] }, csp: {}, prefersBorder: false,
    }));
    const measure = measureChatSpace();
    const { container, dispose, callbacks } = await startFullStream();
    try {
      sendViewFile(callbacks(), "spec-doc", { fileId: "spec", filename: "spec.md", mimeType: "text/markdown", size: 64, title: "Spec" });
      await waitFor(() => expect(queryByTitle(queryByRole(container, "complementary")!, "Spec file view")).not.toBeNull());
      const spec = queryByTitle(container, "Spec file view") as HTMLIFrameElement;
      initializeApp(spec);
      const specDocument = spec.contentWindow;
      sendViewFile(callbacks(), "flow-doc", { fileId: "flow", filename: "flow.html", mimeType: "text/html", size: 64, title: "Flow" });
      const panel = queryByRole(container, "complementary")!;
      await waitFor(() => expect(queryByTitle(panel, "Flow file view")).not.toBeNull());
      queryByRole(panel, "tab", { name: "Spec" })!.click();
      expect(queryByTitle(panel, "Spec file view")).toBe(spec);
      // A moved iframe gets a new document, which is what blanked the first view in the browser.
      expect(spec.contentWindow === specDocument).toBe(true);
      const post = vi.spyOn(spec.contentWindow!, "postMessage");
      appMessage(spec, { jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready" });
      appMessage(spec, { jsonrpc: "2.0", id: 2, method: "ui/initialize", params: {} });
      appMessage(spec, { jsonrpc: "2.0", method: "ui/notifications/initialized" });
      expect(post.mock.calls.map(([message]) => message.method ?? `reply ${message.id}`)).toEqual([
        "ui/notifications/sandbox-resource-ready", "reply 2", "ui/notifications/tool-input", "ui/notifications/tool-result",
      ]);
      expect(post.mock.calls.slice(2).map(([message]) => message.params)).toEqual([
        { arguments: { path: "spec-doc.file" } },
        { content: [{ type: "text", text: "spec-doc sent" }] },
      ]);
      expect(queryByText(panel, "View unavailable")).toBeNull();
    } finally { dispose(); measure.mockRestore(); }
  });

  it("navigates and reorders panel tabs with the keyboard without replacing their frames", async () => {
    enableAppViews();
    const measure = measureChatSpace();
    const { container, dispose, callbacks } = await startFullStream();
    try {
      sendViewFile(callbacks(), "cedar", { fileId: "cedar", filename: "cedar.html", mimeType: "text/html", size: 64, title: "Cedar map" });
      await waitFor(() => expect(queryByTitle(queryByRole(container, "complementary")!, "Cedar map file view")).not.toBeNull());
      sendViewFile(callbacks(), "finch", { fileId: "finch", filename: "finch.md", mimeType: "text/markdown", size: 64, title: "Finch notes" });
      const panel = queryByRole(container, "complementary")!;
      await waitFor(() => expect(queryByTitle(panel, "Finch notes file view")).not.toBeNull());
      const cedar = queryByTitle(panel, "Cedar map file view");
      const finch = queryByTitle(panel, "Finch notes file view");
      const finchTab = queryByRole(panel, "tab", { name: "Finch notes" })!;
      finchTab.focus();
      fireEvent.keyDown(finchTab, { key: "ArrowLeft" });
      expect(queryByRole(panel, "tab", { name: "Cedar map" })?.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(queryByRole(panel, "tab", { name: "Cedar map" }));
      fireEvent.keyDown(document.activeElement!, { key: "End" });
      expect(document.activeElement).toBe(finchTab);
      fireEvent.keyDown(finchTab, { key: "ArrowLeft", ctrlKey: true, shiftKey: true });
      await tick();
      expect(queryAllByRole(panel, "tab").map((tab) => tab.getAttribute("title"))).toEqual(["Finch notes", "Cedar map"]);
      expect(finchTab.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(finchTab);
      expect(queryByTitle(panel, "Cedar map file view")).toBe(cedar);
      expect(queryByTitle(panel, "Finch notes file view")).toBe(finch);
      queryByRole(panel, "button", { name: "Close Finch notes" })!.click();
      expect(finch?.isConnected).toBe(false);
      expect(queryByTitle(panel, "Cedar map file view")).toBe(cedar);
      expect(queryByRole(panel, "tablist")).toBeNull();
    } finally { dispose(); measure.mockRestore(); }
  });

  it("drags a tab to a new position while keeping both panel frames mounted", async () => {
    enableAppViews();
    const measure = measureChatSpace();
    const { container, dispose, callbacks } = await startFullStream();
    try {
      sendViewFile(callbacks(), "map", { fileId: "map", filename: "map.html", mimeType: "text/html", size: 64, title: "Cedar map" });
      await waitFor(() => expect(queryByTitle(queryByRole(container, "complementary")!, "Cedar map file view")).not.toBeNull());
      sendViewFile(callbacks(), "notes", { fileId: "notes", filename: "notes.md", mimeType: "text/markdown", size: 64, title: "Finch notes" });
      const panel = queryByRole(container, "complementary")!;
      await waitFor(() => expect(queryByTitle(panel, "Finch notes file view")).not.toBeNull());
      const cedar = queryByTitle(panel, "Cedar map file view");
      const finch = queryByTitle(panel, "Finch notes file view");
      const source = queryByRole(panel, "tab", { name: "Finch notes" })!;
      const target = queryByRole(panel, "tab", { name: "Cedar map" })!;
      vi.spyOn(target, "getBoundingClientRect").mockReturnValue({ left: 100, width: 100 } as DOMRect);
      const transfer = new Map<string, string>();
      const dataTransfer = { effectAllowed: "", dropEffect: "", setData: (type: string, value: string) => transfer.set(type, value), getData: (type: string) => transfer.get(type) ?? "" };
      const dragAt = (type: string, element: HTMLElement, clientX: number) => {
        const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX });
        Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
        fireEvent(element, event);
      };
      fireEvent.dragStart(source, { dataTransfer });
      dragAt("dragover", target, 110);
      dragAt("drop", target, 110);
      fireEvent.dragEnd(source, { dataTransfer });
      expect(queryAllByRole(panel, "tab").map((tab) => tab.getAttribute("title"))).toEqual(["Finch notes", "Cedar map"]);
      expect(source.getAttribute("aria-selected")).toBe("true");
      expect(queryByTitle(panel, "Cedar map file view")).toBe(cedar);
      expect(queryByTitle(panel, "Finch notes file view")).toBe(finch);
      fireEvent.dragStart(source, { dataTransfer });
      dragAt("dragover", target, 190);
      dragAt("drop", target, 190);
      fireEvent.dragEnd(source, { dataTransfer });
      expect(queryAllByRole(panel, "tab").map((tab) => tab.getAttribute("title"))).toEqual(["Cedar map", "Finch notes"]);
      expect(queryByTitle(panel, "Cedar map file view")).toBe(cedar);
      expect(queryByTitle(panel, "Finch notes file view")).toBe(finch);
    } finally { dispose(); measure.mockRestore(); }
  });

  it("delivers an update to its inactive tab and hides only that tab's delivered file card", async () => {
    enableAppViews();
    const measure = measureChatSpace();
    const { container, dispose, callbacks } = await startFullStream();
    try {
      sendViewFile(callbacks(), "copper-v1", { fileId: "copper-v1", filename: "copper.html", mimeType: "text/html", size: 64, title: "Copper notes" });
      await waitFor(() => expect(queryByTitle(queryByRole(container, "complementary")!, "Copper notes file view")).not.toBeNull());
      const panel = queryByRole(container, "complementary")!;
      const copper = queryByTitle(panel, "Copper notes file view") as HTMLIFrameElement;
      initializeApp(copper);
      sendViewFile(callbacks(), "cedar-v1", { fileId: "cedar-v1", filename: "cedar.md", mimeType: "text/markdown", size: 64, title: "Cedar brief" });
      await waitFor(() => expect(queryByTitle(panel, "Cedar brief file view")).not.toBeNull());
      const cedar = queryByTitle(panel, "Cedar brief file view") as HTMLIFrameElement;
      initializeApp(cedar);
      expect(queryByText(container, "copper.html", { exact: true })).toBeNull();
      expect(queryByText(container, "cedar.md", { exact: true })).toBeNull();
      let finish!: (data: { args: object; result: { content: never[] } }) => void;
      loadMcpAppDataMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      sendViewFile(callbacks(), "copper-v2", { fileId: "copper-v2", filename: "copper.html", mimeType: "text/html", size: 128, title: "Copper revision" });
      queryByRole(panel, "tab", { name: "Cedar brief" })!.click();
      await waitFor(() => expect(finish).toBeTypeOf("function"));
      finish({ args: {}, result: { content: [] } });
      await waitFor(() => expect(queryByTitle(panel, "Copper revision file view")).toBe(copper));
      expect(queryByRole(panel, "tab", { name: "Cedar brief" })?.getAttribute("aria-selected")).toBe("true");
      expect(queryByTitle(panel, "Cedar brief file view")).toBe(cedar);
      expect(queryByRole(container, "button", { name: "Copper revision · open in a side panel tab" })).not.toBeNull();
      expect(queryByText(container, "cedar.md", { exact: true })).toBeNull();
      expect(queryAllByRole(container, "link", { name: "Download", hidden: true }).filter((link) => link.getAttribute("href") === "/api/media/download/copper-v2")).toHaveLength(1);
      initializeApp(copper);
      queryByRole(panel, "button", { name: "Close Copper revision" })!.click();
      expect(copper.isConnected).toBe(false);
      initializeApp(cedar);
      queryByRole(queryByRole(panel, "tabpanel")!, "button", { name: "Collapse" })!.click();
      appMessage(cedar, { jsonrpc: "2.0", id: "mage-resource-teardown", result: {} });
      await waitFor(() => expect(queryByRole(container, "complementary")).toBeNull());
    } finally { dispose(); measure.mockRestore(); }
  });

  it.each(["failed", "hung"])("keeps an inactive tab's last good version after a %s update while another tab and chat progress", async (outcome) => {
    enableAppViews();
    const measure = measureChatSpace();
    const { container, dispose, callbacks, onText } = await startFullStream();
    try {
      sendViewFile(callbacks(), "stable", { fileId: "stable", filename: "copper.html", mimeType: "text/html", size: 64, title: "Copper notes" });
      await waitFor(() => expect(queryByTitle(queryByRole(container, "complementary")!, "Copper notes file view")).not.toBeNull());
      const panel = queryByRole(container, "complementary")!;
      const copper = queryByTitle(panel, "Copper notes file view") as HTMLIFrameElement;
      initializeApp(copper);
      sendViewFile(callbacks(), "other", { fileId: "other", filename: "cedar.md", mimeType: "text/markdown", size: 64, title: "Cedar brief" });
      await waitFor(() => expect(queryByTitle(panel, "Cedar brief file view")).not.toBeNull());
      const cedar = queryByTitle(panel, "Cedar brief file view") as HTMLIFrameElement;
      initializeApp(cedar);
      if (outcome === "failed") loadMcpAppDataMock.mockRejectedValueOnce(new Error("offline"));
      else loadMcpAppDataMock.mockImplementationOnce(() => new Promise(() => {}));
      vi.useFakeTimers();
      sendViewFile(callbacks(), "blocked", { fileId: "blocked", filename: "copper.html", mimeType: "text/html", size: 128, title: "Copper revision" });
      queryByRole(panel, "tab", { name: "Cedar brief" })!.click();
      onText("The garden plan is still progressing");
      await vi.advanceTimersByTimeAsync(32001);
      expect(queryByTitle(panel, "Copper notes file view")).toBe(copper);
      expect(queryByTitle(panel, "Copper revision file view")).toBeNull();
      expect(queryByTitle(panel, "Cedar brief file view")).toBe(cedar);
      expect(queryByRole(panel, "tab", { name: "Cedar brief" })?.getAttribute("aria-selected")).toBe("true");
      expect(queryByText(container, "The garden plan is still progressing")).not.toBeNull();
      expect(queryAllByRole(panel, "link", { name: "Download", hidden: true }).map((link) => link.getAttribute("href"))).toEqual(["/api/media/download/stable", "/api/media/download/other"]);
    } finally { dispose(); vi.useRealTimers(); measure.mockRestore(); }
  });

  // ALG-600's rendered host/chat seam approved in Linear comment
  // 9de9b656-b0db-413c-8e8f-6707c6aece4d; transport is the external adapter.
  async function openMessageApp(contextTokens = 0) {
    enableAppViews();
    fetchFullHistoryMock.mockResolvedValue({ sessionId: "session-main", messages: [
      { role: "assistant", timestamp: 1, meta: { model: "gpt-5", usage: { input: contextTokens } }, content: [
        { type: "toolCall", id: "message-app", name: "fixture_draw", arguments: {} },
      ] },
      { role: "toolResult", timestamp: 2, toolCallId: "message-app", toolName: "fixture_draw", content: [{ type: "text", text: "Saved drawing" }],
        view: { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html", recordId: "message-record" } },
    ] });
    const view = renderView();
    await waitFor(() => expect(view.container.querySelector("iframe")).not.toBeNull());
    const frame = view.container.querySelector("iframe")!;
    initializeApp(frame);
    const replies = vi.spyOn(frame.contentWindow!, "postMessage");
    const send = (text: string, id = "view-message") => {
      appMessage(frame, { jsonrpc: "2.0", id, method: "ui/message", params: { role: "user", content: [{ type: "text", text }] } });
    };
    return { ...view, frame, replies, send };
  }

  it("sends an MCP App message as a visible normal user message", async () => {
    const { container, replies, send } = await openMessageApp();
    send("Build the selected rectangle");
    await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(1));
    expect(streamMessageMock.mock.calls[0].slice(0, 3)).toEqual(["agent-1", "Build the selected rectangle", "main"]);
    expect(container.querySelector(".message.user")?.textContent).toContain("Build the selected rectangle");
    await waitFor(() => expect(replies).toHaveBeenCalledWith({ jsonrpc: "2.0", id: "view-message", result: {} }, "https://apps.test"));
  });

  it.each(["   ", "x".repeat(4001)])("refuses an empty or oversized MCP App message (%#)", async (text) => {
    const { replies, send } = await openMessageApp();
    send(text);
    await waitFor(() => expect(replies).toHaveBeenCalledWith(expect.objectContaining({ id: "view-message", error: expect.objectContaining({ code: -32000 }) }), "https://apps.test"));
    expect(streamMessageMock).not.toHaveBeenCalled();
  });

  it("reserves MCP App rate slots synchronously and allows another after two seconds", async () => {
    let now = 1000000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const { replies, send } = await openMessageApp();
      send("First selection", "first");
      send("Parallel selection", "parallel");
      await waitFor(() => expect(replies).toHaveBeenCalledWith(expect.objectContaining({ id: "parallel", error: expect.objectContaining({ code: -32000 }) }), "https://apps.test"));
      expect(streamMessageMock).toHaveBeenCalledTimes(1);
      now += 1999;
      send("Too fast", "fast");
      await waitFor(() => expect(replies).toHaveBeenCalledWith(expect.objectContaining({ id: "fast", error: expect.objectContaining({ code: -32000 }) }), "https://apps.test"));
      now += 1;
      send("Next selection", "next");
      await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(2));
    } finally { clock.mockRestore(); }
  });

  it("limits an MCP App to ten messages in ten minutes and then expires slots", async () => {
    let now = 1000000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const { replies, send } = await openMessageApp();
      for (let i = 0; i < 10; i++) {
        send(`Selection ${i}`, `allowed-${i}`);
        await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(i + 1));
        now += 2000;
      }
      send("Eleventh selection", "eleventh");
      await waitFor(() => expect(replies).toHaveBeenCalledWith(expect.objectContaining({ id: "eleventh", error: expect.objectContaining({ code: -32000 }) }), "https://apps.test"));
      expect(streamMessageMock).toHaveBeenCalledTimes(10);
      now = 1600000;
      send("Expired window", "expired");
      await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(11));
    } finally { clock.mockRestore(); }
  });

  it("keeps rate reservations across panel remounts and drops them on session change", async () => {
    const { container, frame, send } = await openMessageApp();
    send("Initial selection");
    await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(1));
    const panel = await expandApp(container, frame);
    initializeApp(panel);
    const replies = vi.spyOn(panel.contentWindow!, "postMessage");
    appMessage(panel, { jsonrpc: "2.0", id: "remounted", method: "ui/message", params: { role: "user", content: [{ type: "text", text: "Too soon after expand" }] } });
    await waitFor(() => expect(replies).toHaveBeenCalledWith(expect.objectContaining({ id: "remounted", error: expect.objectContaining({ code: -32000 }) }), "https://apps.test"));
    routeState.session = "session-next";
    setRouteVersion((version) => version + 1);
    await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
    await waitFor(() => expect(container.querySelector("iframe")).not.toBe(panel));
    const next = container.querySelector("iframe")!;
    initializeApp(next);
    appMessage(next, { jsonrpc: "2.0", id: "new-session", method: "ui/message", params: { role: "user", content: [{ type: "text", text: "New session selection" }] } });
    await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(2));
  });

  it("refuses slash commands from an MCP App without resetting the session", async () => {
    routeState.session = "session-main";
    const { replies, send } = await openMessageApp();
    send("  /reset  ");
    await waitFor(() => expect(replies).toHaveBeenCalledWith(expect.objectContaining({ id: "view-message", error: expect.objectContaining({ code: -32000 }) }), "https://apps.test"));
    expect(streamMessageMock).not.toHaveBeenCalled();
    expect(startNewChatMock).not.toHaveBeenCalled();
    expect(routeState.session).toBe("session-main");
  });

  it("refuses MCP App messages during impersonation", async () => {
    const { replies, send } = await openMessageApp();
    setImpersonationStatus({ active: true, admin: { id: "admin" }, target: { id: "viewer", name: "Viewer", email: null } });
    send("Impersonated selection");
    await waitFor(() => expect(replies).toHaveBeenCalledWith(expect.objectContaining({ id: "view-message", error: expect.objectContaining({ code: -32000 }) }), "https://apps.test"));
    expect(streamMessageMock).not.toHaveBeenCalled();
  });

  it("refuses MCP App messages while a composer upload is pending", async () => {
    const { container, replies, send } = await openMessageApp();
    let finishUpload!: (files: unknown[]) => void;
    uploadFilesMock.mockImplementationOnce(() => new Promise((resolve) => { finishUpload = resolve; }));
    container.querySelector("textarea")!.dispatchEvent(createFileDragEvent("drop", [new File(["draw"], "drawing.txt", { type: "text/plain" })]));
    container.querySelector<HTMLButtonElement>(".send-btn")!.click();
    await waitFor(() => expect(uploadFilesMock).toHaveBeenCalledTimes(1));
    send("Selection during upload");
    await waitFor(() => expect(replies).toHaveBeenCalledWith(expect.objectContaining({ id: "view-message", error: expect.objectContaining({ code: -32000 }) }), "https://apps.test"));
    expect(streamMessageMock).not.toHaveBeenCalled();
    finishUpload([]);
    await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(1));
  });

  it.each(["queue", "interrupt", "steer"])("handles an MCP App message during classic %s streaming without interrupting", async (queueMode) => {
    const durable = queueMode === "steer";
    if (durable) {
      routeState.agentId = "agent-1@east";
      routeState.session = "session-main";
      await seedDurableMode(true);
    }
    fetchAgentMock.mockResolvedValue({
      id: routeState.agentId, name: "Agent", queueMode, durable, ...(durable && { gateway: "east" }),
    });
    const cleanup = vi.fn();
    streamMessageMock.mockReturnValue(cleanup);
    const { container, replies, send } = await openMessageApp();
    const input = container.querySelector("textarea")!;
    input.value = "Current turn";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    container.querySelector<HTMLButtonElement>(".send-btn")!.click();
    await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(1));
    send("Selected object");
    if (queueMode !== "interrupt") {
      await waitFor(() => expect(replies).toHaveBeenCalledWith({ jsonrpc: "2.0", id: "view-message", result: {} }, "https://apps.test"));
      expect(streamMessageMock).toHaveBeenCalledTimes(2);
    } else {
      await waitFor(() => expect(replies).toHaveBeenCalledWith(expect.objectContaining({ id: "view-message", error: expect.objectContaining({ code: -32000 }) }), "https://apps.test"));
      expect(streamMessageMock).toHaveBeenCalledTimes(1);
    }
    expect(cleanup).not.toHaveBeenCalled();
    expect(postAbortMock).not.toHaveBeenCalled();
  });

  it("sends composer and view follow-ups during a Durable steer turn", async () => {
    enableAppViews();
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Orchard", durable: true, queueMode: "steer" });
    const view = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html", recordId: "drawing-record" };
    const feed: FeedWindow = {
      ...feedWindow([feedMessage(1)]),
      live: {
        runId: "drawing-run", text: "Drawing the orchard", reasoning: [],
        toolCalls: [{ id: "garden-drawing", name: "fixture_draw", status: "done", isError: false, result: { text: "Drawn", view } }],
      },
    };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) =>
      Response.json(String(input).includes("/feed?") ? feed : {}),
    ));
    const cleanup = vi.fn();
    streamMessageMock.mockReturnValue(cleanup);
    const { container } = await renderDurableView();
    await waitFor(() => expect(queryByTitle(container, "fixture MCP App")).not.toBeNull());
    const frame = queryByTitle(container, "fixture MCP App") as HTMLIFrameElement;
    initializeApp(frame);
    const replies = vi.spyOn(frame.contentWindow!, "postMessage");
    const composer = getByRole(container, "textbox");
    fireEvent.input(composer, { target: { value: "Count the trees" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(1));
    expect(queryByRole(container, "button", { name: "Stop agent" })).not.toBeNull();

    appMessage(frame, { jsonrpc: "2.0", id: "follow-up", method: "ui/message", params: {
      role: "user", content: [{ type: "text", text: "Select the pears" }],
    } });
    await waitFor(() => expect(replies).toHaveBeenCalledWith(
      { jsonrpc: "2.0", id: "follow-up", result: {} }, "https://apps.test",
    ));
    expect(streamMessageMock.mock.calls.map((call) => call[1])).toEqual(["Count the trees", "Select the pears"]);
    expect(cleanup).not.toHaveBeenCalled();
    expect(postAbortMock).not.toHaveBeenCalled();
  });

  it("refuses an MCP App message while the composer prepares an archived send", async () => {
    routeState.session = "session-main";
    fetchAgentSessionsMock.mockResolvedValue({ items: [{ agentId: "agent-1", sessionId: "session-main", archived: 1 }] });
    let restored!: () => void;
    archiveAgentSessionMock.mockImplementationOnce(() => new Promise<void>((resolve) => { restored = resolve; }));
    const { container, replies, send } = await openMessageApp();
    const input = container.querySelector("textarea")!;
    input.value = "Composer restoring";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    container.querySelector<HTMLButtonElement>(".send-btn")!.click();
    await waitFor(() => expect(archiveAgentSessionMock).toHaveBeenCalledTimes(1));
    send("View while preparing");
    await waitFor(() => expect(replies).toHaveBeenCalledWith(expect.objectContaining({ id: "view-message", error: expect.objectContaining({ code: -32000 }) }), "https://apps.test"));
    expect(archiveAgentSessionMock).toHaveBeenCalledTimes(1);
    restored();
    await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(1));
    expect(streamMessageMock.mock.calls[0][1]).toBe("Composer restoring");
  });

  it("refuses panel messages while history is loading", async () => {
    const { container, frame } = await openMessageApp();
    const panel = await expandApp(container, frame);
    initializeApp(panel);
    const replies = vi.spyOn(panel.contentWindow!, "postMessage");
    fetchFullHistoryMock.mockImplementationOnce(() => new Promise(() => {}));
    setDetailLevel("full");
    appMessage(panel, { jsonrpc: "2.0", id: "loading", method: "ui/message", params: { role: "user", content: [{ type: "text", text: "During history load" }] } });
    await waitFor(() => expect(replies).toHaveBeenCalledWith(expect.objectContaining({ id: "loading", error: expect.objectContaining({ code: -32000 }) }), "https://apps.test"));
    expect(streamMessageMock).not.toHaveBeenCalled();
  });

  it("does not submit a view message if the session switches during restore", async () => {
    routeState.session = "session-main";
    fetchAgentSessionsMock.mockResolvedValue({ items: [{ agentId: "agent-1", sessionId: "session-main", archived: 1 }] });
    let restored!: () => void;
    archiveAgentSessionMock.mockImplementationOnce(() => new Promise<void>((resolve) => { restored = resolve; }));
    const { container, send } = await openMessageApp();
    send("Old session selection");
    await waitFor(() => expect(archiveAgentSessionMock).toHaveBeenCalledTimes(1));
    routeState.session = "session-next";
    setRouteVersion((version) => version + 1);
    await tick();
    restored();
    await tick();
    await tick();
    expect(streamMessageMock).not.toHaveBeenCalled();
    expect(container.querySelector(".messages")?.textContent).not.toContain("Old session selection");
  });

  it.each(["restore", "compact"])("rechecks impersonation after a view awaits %s", async (preparation) => {
    routeState.session = "session-main";
    let prepared!: () => void;
    if (preparation === "restore") {
      fetchAgentSessionsMock.mockResolvedValue({ items: [{ agentId: "agent-1", sessionId: "session-main", archived: 1 }] });
      archiveAgentSessionMock.mockImplementationOnce(() => new Promise<void>((resolve) => { prepared = resolve; }));
    } else {
      postCompactMock.mockImplementationOnce(() => new Promise<void>((resolve) => { prepared = resolve; }));
    }
    const { container, frame } = await openMessageApp(preparation === "compact" ? 320000 : 0);
    const panel = await expandApp(container, frame);
    initializeApp(panel);
    const replies = vi.spyOn(panel.contentWindow!, "postMessage");
    appMessage(panel, { jsonrpc: "2.0", id: "late-guard", method: "ui/message", params: { role: "user", content: [{ type: "text", text: "Selection before impersonation" }] } });
    await waitFor(() => expect(prepared).toBeTypeOf("function"));
    setImpersonationStatus({ active: true, admin: { id: "admin" }, target: { id: "viewer", name: "Viewer", email: null } });
    prepared();
    await waitFor(() => expect(replies).toHaveBeenCalledWith(expect.objectContaining({ id: "late-guard", error: expect.objectContaining({ code: -32000 }) }), "https://apps.test"));
    expect(streamMessageMock).not.toHaveBeenCalled();
    expect(container.querySelector(".messages")?.textContent).not.toContain("Selection before impersonation");
  });

  it.each(["restore", "compact"])("refuses a newly busy interrupt agent after a view awaits %s", async (preparation) => {
    routeState.session = "session-main";
    fetchAgentMock.mockResolvedValue({ id: "agent-1", name: "Agent", queueMode: "interrupt" });
    let subscription!: SubscriptionCallbacks;
    subscribeToSessionMock.mockImplementation((_agent, _key, callbacks) => { subscription = callbacks; return () => {}; });
    let prepared!: () => void;
    if (preparation === "restore") {
      fetchAgentSessionsMock.mockResolvedValue({ items: [{ agentId: "agent-1", sessionId: "session-main", archived: 1 }] });
      archiveAgentSessionMock.mockImplementationOnce(() => new Promise<void>((resolve) => { prepared = resolve; }));
    } else {
      postCompactMock.mockImplementationOnce(() => new Promise<void>((resolve) => { prepared = resolve; }));
    }
    const { container, frame } = await openMessageApp(preparation === "compact" ? 320000 : 0);
    const panel = await expandApp(container, frame);
    initializeApp(panel);
    const replies = vi.spyOn(panel.contentWindow!, "postMessage");
    appMessage(panel, { jsonrpc: "2.0", id: "late-busy", method: "ui/message", params: { role: "user", content: [{ type: "text", text: "Selection before another run" }] } });
    await waitFor(() => expect(prepared).toBeTypeOf("function"));
    subscription.onText?.("Background run continues");
    const history = await fetchFullHistoryMock.mock.results[0].value;
    fetchFullHistoryMock.mockResolvedValue({ ...history, isStreaming: true, activeTurn: { userText: "Background question", userTimestamp: 3, text: "Background run continues", blocks: [] } });
    prepared();
    await waitFor(() => expect(replies).toHaveBeenCalledWith(expect.objectContaining({ id: "late-busy", error: expect.objectContaining({ code: -32000 }) }), "https://apps.test"));
    expect(streamMessageMock).not.toHaveBeenCalled();
    expect(postAbortMock).not.toHaveBeenCalled();
    expect(container.querySelector(".messages")?.textContent).not.toContain("Selection before another run");
  });

  it.each(["restore", "compact"])("rejects an MCP App send when %s is blocked and releases preparation", async (preparation) => {
    routeState.session = "session-main";
    if (preparation === "restore") {
      fetchAgentSessionsMock.mockResolvedValue({ items: [{ agentId: "agent-1", sessionId: "session-main", archived: 1 }] });
      archiveAgentSessionMock.mockRejectedValueOnce(new Error("Restore unavailable"));
    } else {
      postCompactMock.mockRejectedValueOnce(new Error("Compaction unavailable"));
    }
    const { container, frame } = await openMessageApp(preparation === "compact" ? 320000 : 0);
    const panel = await expandApp(container, frame);
    initializeApp(panel);
    const replies = vi.spyOn(panel.contentWindow!, "postMessage");
    appMessage(panel, { jsonrpc: "2.0", id: "blocked", method: "ui/message", params: { role: "user", content: [{ type: "text", text: "Blocked selection" }] } });
    await waitFor(() => expect(replies).toHaveBeenCalledWith(expect.objectContaining({ id: "blocked", error: expect.objectContaining({ code: -32000 }) }), "https://apps.test"));
    expect(streamMessageMock).not.toHaveBeenCalled();
    expect(container.querySelector(".messages")?.textContent).not.toContain("Blocked selection");
    const input = container.querySelector("textarea")!;
    input.value = "Composer retry";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    container.querySelector<HTMLButtonElement>(".send-btn")!.click();
    await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(1));
    expect(streamMessageMock.mock.calls[0][1]).toBe("Composer retry");
  });

  it("keeps a finished assistant response visible when the view sends again", async () => {
    setDetailLevel("full");
    const { container, send } = await openMessageApp();
    const input = container.querySelector("textarea")!;
    input.value = "First question";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    container.querySelector<HTMLButtonElement>(".send-btn")!.click();
    const first = streamMessageMock.mock.calls[0];
    first[3]("Finished assistant response");
    first[4]();
    send("Next selection");
    await waitFor(() => expect(streamMessageMock).toHaveBeenCalledTimes(2));
    expect(container.querySelector(".messages")?.textContent).toContain("Finished assistant response");
  });

  it("acknowledges a local view send and shows later transport errors in chat", async () => {
    const { container, replies, send } = await openMessageApp();
    send("Transport selection");
    await waitFor(() => expect(replies).toHaveBeenCalledWith({ jsonrpc: "2.0", id: "view-message", result: {} }, "https://apps.test"));
    streamMessageMock.mock.calls[0][5]("Transport disconnected");
    expect(container.querySelector(".messages")?.textContent).toContain("Transport disconnected");
  });

  async function expandApp(container: HTMLElement, frame: HTMLIFrameElement) {
    const previousPanelFrame = queryByRole(container, "tabpanel") && queryByTitle(queryByRole(container, "tabpanel")!, frame.title);
    initializeApp(frame);
    queryByRole(frame.closest(".mcp-app-view")!, "button", { name: "Expand" })!.click();
    appMessage(frame, { jsonrpc: "2.0", id: "mage-resource-teardown", result: {} });
    await waitFor(() => {
      const panel = queryByRole(container, "complementary");
      expect(panel).not.toBeNull();
      const active = queryByRole(panel!, "tabpanel")!;
      expect(queryByTitle(active, frame.title)).not.toBeNull();
      expect(queryByTitle(active, frame.title)).not.toBe(previousPanelFrame);
    });
    return queryByTitle(queryByRole(container, "tabpanel")!, frame.title) as HTMLIFrameElement;
  }

  it("does not offer copying a queued failure while history reload is delayed", async () => {
    const { container, dispose } = await startFullStream();
    let onError: ((text: string) => void) | undefined;
    streamMessageMock.mockImplementation((_id, _message, _key, _onText, _onDone, callback) => {
      onError = callback;
      return () => {};
    });
    const input = queryByRole(container, "textbox") as HTMLTextAreaElement;
    input.value = "Pending question";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await waitFor(() => expect(onError).toBeDefined());
    fetchFullHistoryMock.mockImplementation(() => new Promise(() => {}));
    onError!("The queued request failed.");
    await waitFor(() => expect(container.textContent).toContain("The queued request failed."));
    expect(queryByRole(container, "button", { name: "Copy reply" })).toBeNull();
    dispose();
  });

  it.each(["simple", "full"])("copies one complete %s reply when a user queued a message mid-turn", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("ClipboardItem", undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const { container, dispose, onText, onDone } = await startFullStream();
    onText("Before queue");
    await tick();
    streamMessageMock.mockImplementation(() => vi.fn());
    const input = container.querySelector("textarea")!;
    input.value = "Pending question";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await tick();
    onText("After queue");
    const buttons = () => queryAllByRole(container, "button", { name: "Copy reply" });
    expect(buttons()).toHaveLength(0);
    onDone();
    await waitFor(() => expect(buttons()).toHaveLength(1));
    buttons()[0].click();
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Before queue\n\nAfter queue"));
    dispose();
  });

  it.each([
    ["simple", "completed"], ["simple", "running"],
    ["full", "completed"], ["full", "running"],
  ] as const)("keeps %s %s tool activity grouped after queueing", async (mode, status) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    const { container, dispose, callbacks } = await startFullStream();
    callbacks()!.onToolStart!("bash");
    callbacks()!.onToolCall!("before-queue", "bash", { command: "pwd" });
    if (status === "completed") {
      callbacks()!.onToolResult!("before-queue", "bash", "before queue result", false);
      callbacks()!.onToolEnd!("bash", false);
    }
    await tick();
    expect(queryByRole(container, "button", { name: "Working · 1 tool call" })).not.toBeNull();

    streamMessageMock.mockImplementation(() => vi.fn());
    const input = container.querySelector("textarea")!;
    input.value = "Pending question";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await tick();

    expect(container.textContent).toContain("Pending question");
    const group = queryByRole(container, "button", { name: /Worked.* · 1 tool call/ });
    expect(group).not.toBeNull();
    expect(group!.parentElement!.querySelector(".activity-group-items")).toBeNull();
    expect(container.querySelector(".active-tools, .active-tool")).toBeNull();
    expect(container.querySelector(".thinking-dots")).not.toBeNull();

    if (status === "running") {
      callbacks()!.onToolResult!("before-queue", "bash", "before queue result", false);
      callbacks()!.onToolEnd!("bash", false);
      await tick();
      expect(container.querySelector(".active-tools, .active-tool")).toBeNull();
      expect(container.querySelector(".thinking-dots")).not.toBeNull();
    }
    group!.click();
    queryByRole(container, "button", { name: /Ran commands|Running commands/ })!.click();
    expect(container.querySelectorAll('[title="bash"]')).toHaveLength(1);
    if (mode === "full") {
      (container.querySelector(".tool-header") as HTMLButtonElement).click();
      expect(container.textContent).toContain("before queue result");
    }

    callbacks()!.onToolStart!("read");
    callbacks()!.onToolCall!("after-queue", "read", { path: "README.md" });
    await tick();
    expect(queryByRole(container, "button", { name: "Working · 1 tool call" })).not.toBeNull();
    queryByRole(container, "button", { name: "Calling tools" })!.click();
    expect(container.querySelectorAll(".activity-group")).toHaveLength(2);
    expect(container.querySelectorAll('[title="bash"]')).toHaveLength(1);
    expect(container.querySelectorAll('[title="read"]')).toHaveLength(1);
    expect(container.querySelector(".active-tools, .active-tool")).toBeNull();
    expect(container.querySelector(".thinking-dots")).toBeNull();
    dispose();
  });

  it.each(["simple", "full"])("copies a stopped reply after the %s turn finishes", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("ClipboardItem", undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const { container, dispose, onText, onDone } = await startFullStream();
    onText("Stopped answer");
    queryByRole(container, "button", { name: "Stop agent" })!.click();
    await tick();
    onDone();
    await waitFor(() => expect(queryByRole(container, "button", { name: "Copy reply" })).not.toBeNull());
    queryByRole(container, "button", { name: "Copy reply" })!.click();
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Stopped answer"));
    dispose();
  });

  it.each(["simple", "full"])("shows a marked MCP App row as soon as the call starts in %s mode", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    const { container, dispose, callbacks } = await startFullStream();
    callbacks()?.onToolCall?.("app-a", "fixture_draw", { title: "Sketch" }, undefined,
      { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" });
    await tick();
    expect(container.textContent).toContain("Loading view…");
    const row = container.querySelector("#mcp-app-app-a");
    expect(row).not.toBeNull();
    expect(row?.closest(".activity-group")).toBeNull();
    dispose();
  });

  // ALG-615's current prompt explicitly specifies the rendered ChatView seam
  // with real transcript/state/panel/host and public stream/HTTP adapters.
  it.each(["simple", "full"])("hides an outbound file card only after its %s view delivers the file", async (mode) => {
    enableAppViews();
    setDetailLevel(mode === "full" ? "full" : "simple");
    const { container, dispose, callbacks } = await startFullStream();
    const marker = { server: "yoplai", tool: "send_file", resourceUri: "ui://yoplai/file-viewer" };
    const file = { fileId: "report-v1", filename: "a.md", mimeType: "text/markdown", size: 957, title: "Report" };
    callbacks()?.onToolCall?.("report-call", "send_file", { path: "a.md" }, undefined, marker);
    callbacks()?.onFileOutput?.(file);
    callbacks()?.onToolResult?.("report-call", "send_file", "File sent to user", false, undefined, undefined, { ...marker, recordId: "report-record", file });
    await waitFor(() => expect(queryByTitle(container, "Report file view")).not.toBeNull());
    expect(queryByText(container, "a.md", { exact: true })).not.toBeNull();
    const frame = queryByTitle(container, "Report file view") as HTMLIFrameElement;
    initializeApp(frame);
    expect(queryByText(container, "a.md", { exact: true })).toBeNull();
    const download = queryByRole(container, "link", { name: "Download" });
    expect(download?.getAttribute("href")).toBe("/api/media/download/report-v1");
    dispose();
  });

  it.each(["no apps origin", "unavailable", "load error", "capture failed"])("keeps the outbound image card when its view has %s", async (failure) => {
    enableAppViews();
    if (failure === "no apps origin") {
      setCapabilitiesForTests({ apps: { available: false } });
      fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: [], apps: { available: false } });
    } else if (failure === "unavailable") loadMcpAppViewMock.mockResolvedValueOnce({ available: false });
    else if (failure === "load error") loadMcpAppViewMock.mockRejectedValueOnce(new Error("View fetch failed"));
    const { container, dispose, callbacks } = await startFullStream();
    const marker = { server: "yoplai", tool: "send_file", resourceUri: "ui://yoplai/file-viewer" };
    const file = { fileId: "diagram-file", filename: "diagram.png", mimeType: "image/png", size: 68 };
    callbacks()?.onToolCall?.("diagram-call", "send_file", { path: "diagram.png" }, undefined, marker);
    callbacks()?.onFileOutput?.(file);
    callbacks()?.onToolResult?.("diagram-call", "send_file", "File sent to user", false, undefined, undefined,
      failure === "capture failed" ? undefined : { ...marker, recordId: "diagram-record", file });
    await waitFor(() => expect(queryByText(container, "View unavailable")).not.toBeNull());
    expect(queryByRole(container, "button", { name: "Open diagram.png" })).not.toBeNull();
    expect(queryByText(container, "diagram.png", { exact: true })).not.toBeNull();
    expect(queryByRole(container, "link", { name: "Download" })?.getAttribute("href")).toBe("/api/media/download/diagram-file");
    dispose();
  });

  it.each(["simple", "full"])("replays %s history cards until delivery while retaining uploaded files", async (mode) => {
    enableAppViews();
    setDetailLevel(mode === "full" ? "full" : "simple");
    const marker = { server: "yoplai", tool: "send_file", resourceUri: "ui://yoplai/file-viewer" };
    const file = { fileId: "saved-report", filename: "a.md", mimeType: "text/markdown", size: 957, title: "Saved report" };
    fetchFullHistoryMock.mockResolvedValue({ sessionId: "session-main", messages: [
      { role: "user", timestamp: 1, content: [{ type: "text", text: "Read my upload" }, { ...file, filename: "upload.md", type: "file", direction: "inbound" }] },
      { role: "assistant", timestamp: 2, content: [{ type: "toolCall", id: "saved-call", name: "send_file", arguments: { path: "a.md" }, viewCall: true, view: marker }] },
      { role: "toolResult", timestamp: 3, toolCallId: "saved-call", toolName: "send_file", content: [{ type: "text", text: "File sent to user" }], view: { ...marker, recordId: "saved-record", file } },
      { role: "assistant", timestamp: 4, content: [{ ...file, type: "file", direction: "outbound" }] },
    ] });
    const { container, dispose } = renderView();
    await waitFor(() => expect(queryByTitle(container, "Saved report file view")).not.toBeNull());
    expect(queryByText(container, "a.md", { exact: true })).not.toBeNull();
    expect(queryByText(container, "upload.md", { exact: true })).not.toBeNull();
    initializeApp(queryByTitle(container, "Saved report file view") as HTMLIFrameElement);
    expect(queryByText(container, "a.md", { exact: true })).toBeNull();
    expect(queryByText(container, "upload.md", { exact: true })).not.toBeNull();
    expect(queryAllByRole(container, "link", { name: "Download" })).toHaveLength(1);
    dispose();
  });

  it.each(["simple", "full"])("shows an inbound image above an unpainted bubble and keeps an outbound image as a card in %s history", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    const image = (fileId: string, filename: string, direction: "inbound" | "outbound") => ({ type: "file", fileId, filename, mimeType: "image/png", size: 10, direction });
    fetchFullHistoryMock.mockResolvedValue({ sessionId: "session-main", messages: [
      { role: "user", timestamp: 1, content: [{ type: "text", text: "Attached file(s)." }, image("only-file", "only.png", "inbound")] },
      { role: "user", timestamp: 2, content: [{ type: "text", text: "Look at this" }, image("cap-file", "cap.png", "inbound")] },
      { role: "assistant", timestamp: 3, content: [image("out-file", "out.png", "outbound")] },
    ] });
    const { container, dispose } = renderView();
    await waitFor(() => expect(queryByRole(container, "button", { name: "Open only.png" })).not.toBeNull());
    const only = queryByRole(container, "button", { name: "Open only.png" })!;
    const bubbleOf = (button: HTMLElement) => button.closest(".user-thumbs")!.nextElementSibling as HTMLElement;
    expect(only.closest(".message.user")).toBeNull();
    expect(bubbleOf(only).classList.contains("image-only")).toBe(true);
    expect(bubbleOf(only).querySelector(".content")).toBeNull();
    expect(container.textContent).not.toContain("Attached file(s).");
    const captioned = queryByRole(container, "button", { name: "Open cap.png" })!;
    expect(captioned.closest(".message.user")).toBeNull();
    expect(bubbleOf(captioned).classList.contains("image-only")).toBe(false);
    expect(bubbleOf(captioned).textContent).toContain("Look at this");
    expect(queryByRole(container, "button", { name: "Open out.png" })).not.toBeNull();
    expect(container.querySelectorAll(".user-thumbs")).toHaveLength(2);
    dispose();
  });

  it.each(["simple", "full"])("keeps two filenames in separate %s views and restores the superseded version's card", async (mode) => {
    enableAppViews();
    setDetailLevel(mode === "full" ? "full" : "simple");
    const { container, dispose, callbacks } = await startFullStream();
    sendViewFile(callbacks(), "a-first", { fileId: "a-v1", filename: "a.md", mimeType: "text/markdown", size: 957, title: "Report A" });
    sendViewFile(callbacks(), "b-first", { fileId: "b-v1", filename: "b.md", mimeType: "text/markdown", size: 80, title: "Report B" });
    await waitFor(() => expect(queryByTitle(container, "Report B file view")).not.toBeNull());
    const frameA = queryByTitle(container, "Report A file view") as HTMLIFrameElement;
    const frameB = queryByTitle(container, "Report B file view") as HTMLIFrameElement;
    initializeApp(frameA);
    initializeApp(frameB);
    expect(queryByText(container, "a.md", { exact: true })).toBeNull();
    expect(queryByText(container, "b.md", { exact: true })).toBeNull();
    sendViewFile(callbacks(), "a-second", { fileId: "a-v2", filename: "a.md", mimeType: "text/markdown", size: 2048, title: "Revised report A" });
    // The new host starts at the shown v1, then updates in place to v2.
    await waitFor(() => expect(queryByTitle(container, "Report A file view")).not.toBe(frameA));
    const movedA = queryByTitle(container, "Report A file view") as HTMLIFrameElement;
    expect(movedA).not.toBeNull();
    expect(frameA.isConnected).toBe(false);
    expect(frameB.isConnected).toBe(true);
    expect(queryByRole(container, "button", { name: "Revised report A updated. Click to see it" })).not.toBeNull();
    expect(queryByText(container, "b.md", { exact: true })).toBeNull();
    expect(loadMcpAppViewMock).toHaveBeenCalledTimes(3);
    expect(loadMcpAppViewMock.mock.calls[2].slice(0, 3)).toEqual(["agent-1", "session-main", "a-first"]);
    // Once the view delivers its file, the superseded v1 card comes back.
    initializeApp(movedA);
    await waitFor(() => expect(loadMcpAppDataMock).toHaveBeenCalledTimes(1));
    expect(queryByText(container, "a.md", { exact: true })).not.toBeNull();
    expect(queryByText(container, "text/markdown · 957 B", { exact: true })).not.toBeNull();
    expect(queryByText(container, "text/markdown · 2.0 KB", { exact: true })).toBeNull();
    expect(queryAllByRole(container, "link", { name: "Download" }).map((link) => link.getAttribute("href")).sort()).toEqual([
      "/api/media/download/a-v1", "/api/media/download/a-v2", "/api/media/download/b-v1",
    ]);
    dispose();
  });

  it.each(["failed", "hung"])("keeps v1 shown and v2 downloadable after a %s update while chat progresses", async (outcome) => {
    enableAppViews();
    const { container, dispose, callbacks, onText } = await startFullStream();
    sendViewFile(callbacks(), "first-version", { fileId: "version-one", filename: "report.md", mimeType: "text/markdown", size: 957, title: "Version one" });
    await waitFor(() => expect(queryByTitle(container, "Version one file view")).not.toBeNull());
    const frame = queryByTitle(container, "Version one file view") as HTMLIFrameElement;
    initializeApp(frame);
    if (outcome === "failed") loadMcpAppDataMock.mockRejectedValueOnce(new Error("Update fetch failed"));
    else loadMcpAppDataMock.mockImplementationOnce(() => new Promise(() => {}));
    sendViewFile(callbacks(), "second-version", { fileId: "version-two", filename: "report.md", mimeType: "text/markdown", size: 2048, title: "Version two" });
    // The view moves to the newest row, starts at v1, then tries the update in place.
    await waitFor(() => expect(queryByTitle(container, "Version one file view")).not.toBe(frame));
    const moved = queryByTitle(container, "Version one file view") as HTMLIFrameElement;
    expect(frame.isConnected).toBe(false);
    initializeApp(moved);
    await waitFor(() => expect(loadMcpAppDataMock).toHaveBeenCalledTimes(1));
    await tick();
    expect(queryByTitle(container, "Version one file view")).toBe(moved);
    expect(queryByTitle(container, "Version one")).not.toBeNull();
    expect(queryByText(container, "MD · 957 B", { exact: true })).not.toBeNull();
    expect(queryByTitle(container, "Version two")).toBeNull();
    expect(queryByText(container, "report.md", { exact: true })).not.toBeNull();
    expect(queryAllByRole(container, "link", { name: "Download" }).map((link) => link.getAttribute("href")).sort()).toEqual([
      "/api/media/download/version-one", "/api/media/download/version-two",
    ]);
    onText("Chat continues after the update");
    expect(queryByText(container, "Chat continues after the update")).not.toBeNull();
    expect(queryByRole(container, "button", { name: "Stop agent" })).not.toBeNull();
    dispose();
  });

  it.each(["simple", "full"])("preserves the %s file header and hidden card through Expand and Collapse remounts", async (mode) => {
    enableAppViews();
    setDetailLevel(mode === "full" ? "full" : "simple");
    const { container, dispose, callbacks } = await startFullStream();
    sendViewFile(callbacks(), "expand-file", { fileId: "expand-report", filename: "report.md", mimeType: "text/markdown", size: 957, title: "Report" });
    await waitFor(() => expect(queryByTitle(container, "Report file view")).not.toBeNull());
    const inline = queryByTitle(container, "Report file view") as HTMLIFrameElement;
    initializeApp(inline);
    queryByRole(container, "button", { name: "Expand" })!.click();
    expect(queryByText(container, "report.md", { exact: true })).toBeNull();
    appMessage(inline, { jsonrpc: "2.0", id: "mage-resource-teardown", result: {} });
    await waitFor(() => expect(queryByRole(container, "complementary")).not.toBeNull());
    const panel = queryByRole(container, "complementary")!;
    expect(queryByText(container, "Report · shown in the side panel", { exact: true })).not.toBeNull();
    expect(queryByText(container, "report.md", { exact: true })).toBeNull();
    expect(queryByTitle(panel, "Report")).not.toBeNull();
    expect(queryByRole(panel, "link", { name: "Download" })?.getAttribute("href")).toBe("/api/media/download/expand-report");
    await waitFor(() => expect(queryByTitle(panel, "Report file view")).not.toBeNull());
    const expanded = queryByTitle(panel, "Report file view") as HTMLIFrameElement;
    expect(expanded).not.toBe(inline);
    initializeApp(expanded);
    queryByRole(panel, "button", { name: "Collapse" })!.click();
    expect(queryByText(container, "report.md", { exact: true })).toBeNull();
    appMessage(expanded, { jsonrpc: "2.0", id: "mage-resource-teardown", result: {} });
    await waitFor(() => expect(queryByRole(container, "complementary")).toBeNull());
    await waitFor(() => expect(queryByTitle(container, "Report file view")).not.toBeNull());
    expect(queryByText(container, "report.md", { exact: true })).toBeNull();
    expect(queryByRole(container, "link", { name: "Download" })?.getAttribute("href")).toBe("/api/media/download/expand-report");
    dispose();
  });

  it.each(["pagehide", "relay failure"])("restores a shown file's image card after %s", async (failure) => {
    enableAppViews();
    const { container, dispose, callbacks } = await startFullStream();
    sendViewFile(callbacks(), "restore-file", { fileId: "restored-diagram", filename: "diagram.png", mimeType: "image/png", size: 68, title: "Diagram" });
    await waitFor(() => expect(queryByTitle(container, "Diagram file view")).not.toBeNull());
    const frame = queryByTitle(container, "Diagram file view") as HTMLIFrameElement;
    initializeApp(frame);
    expect(queryByRole(container, "button", { name: "Open diagram.png" })).toBeNull();
    if (failure === "pagehide") window.dispatchEvent(new Event("pagehide"));
    else {
      relayMcpAppRequestMock.mockRejectedValueOnce(new Error("Read failed"));
      appMessage(frame, { jsonrpc: "2.0", id: "read-file", method: "resources/read", params: { uri: "yoplai-file://restored-diagram" } });
    }
    await waitFor(() => expect(queryByText(container, "View unavailable")).not.toBeNull());
    expect(queryByRole(container, "button", { name: "Open diagram.png" })).not.toBeNull();
    expect(queryByText(container, "diagram.png", { exact: true })).not.toBeNull();
    expect(queryByRole(container, "link", { name: "Download" })?.getAttribute("href")).toBe("/api/media/download/restored-diagram");
    dispose();
  });

  it("expands a view beside the chat and leaves its host row as a panel card", async () => {
    setCapabilitiesForTests({ apps: { available: true } });
    fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: [], apps: { available: true } });
    const { container, dispose, callbacks } = await startFullStream();
    expect(queryByRole(container, "complementary")).toBeNull();
    const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
    callbacks()?.onToolCall?.("panel-a", "fixture_draw", {}, undefined, marker);
    callbacks()?.onToolResult?.("panel-a", "fixture_draw", "Saved drawing", false, undefined, undefined, { ...marker, recordId: "panel-record" });
    await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
    const frame = container.querySelector("iframe")!;
    const send = (message: unknown) => window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, origin: "https://apps.test", data: message }));
    send({ jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready" });
    send({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    send({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    queryByRole(container, "button", { name: "Expand" })!.click();
    send({ jsonrpc: "2.0", id: "mage-resource-teardown", result: {} });
    await waitFor(() => expect(queryByRole(container, "complementary")?.querySelector("iframe")).not.toBeNull());
    expect(container.querySelector(".chat-main textarea")).not.toBeNull();
    expect(container.textContent).toContain("fixture · shown in the side panel");
    expect(container.querySelectorAll("iframe")).toHaveLength(1);
    expect(queryByRole(container, "complementary")!.querySelector("iframe")).not.toBeNull();
    dispose();
  });

  it("keeps a later pending call associated with its view when the turn becomes history", async () => {
    setCapabilitiesForTests({ apps: { available: true } });
    fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: [], apps: { available: true } });
    const { container, dispose, callbacks, onDone } = await startFullStream();
    const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
    callbacks()?.onToolCall?.("first", "fixture_draw", {}, undefined, marker);
    callbacks()?.onToolResult?.("first", "fixture_draw", "Drawing", false, undefined, undefined, { ...marker, recordId: "first-record" });
    callbacks()?.onToolCall?.("pending", "fixture_draw", {}, undefined, marker);
    expect(container.textContent).toContain("Updating view…");
    onDone();
    await tick();
    expect(container.textContent).toContain("Updating view…");
    expect(container.querySelectorAll("iframe")).toHaveLength(1);
    dispose();
  });

  // Thinh approved rendered ChatView with real transcript/state/panel/host in
  // ALG-599 comment f0b31b16-5802-41d7-aa24-72d7e959dd59. These tests observe
  // rows, wire delivery and frame lifetime; real browser geometry is covered E2E.
  it("keeps the panel frame connected through completion, reconnect and simple/full history reloads", async () => {
    enableAppViews();
    const { container, dispose, callbacks, onDone } = await startFullStream();
    const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
    callbacks()?.onToolCall?.("persistent-app", "fixture_draw", {}, undefined, marker);
    callbacks()?.onToolResult?.("persistent-app", "fixture_draw", "Saved drawing", false, undefined, undefined, { ...marker, recordId: "persistent-record" });
    await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
    const panelFrame = await expandApp(container, container.querySelector("iframe")!);
    initializeApp(panelFrame);
    const viewLoads = loadMcpAppViewMock.mock.calls.length;
    onDone();
    await tick();
    expect(panelFrame.isConnected).toBe(true);
    const history: FullHistoryMessage[] = [
      { role: "user", timestamp: 1, content: [{ type: "text", text: "Reloaded request" }] },
      { role: "assistant", timestamp: 2, content: [{ type: "toolCall", id: "persistent-app", name: "fixture_draw", arguments: {} }] },
      { role: "toolResult", timestamp: 3, toolCallId: "persistent-app", toolName: "fixture_draw", content: [{ type: "text", text: "Saved drawing" }], isError: false, view: { ...marker, recordId: "persistent-record" } },
    ];
    fetchFullHistoryMock.mockResolvedValue({ messages: history, sessionId: "session-main", isStreaming: false, activeTurn: null });
    const reconnect = subscribeToRealtimeMock.mock.calls.map(([options]) => options).find((options) => options.onReconnect)?.onReconnect;
    expect(reconnect).toBeTypeOf("function");
    reconnect();
    await waitFor(() => expect(container.textContent).toContain("Reloaded request"));
    expect(panelFrame.isConnected).toBe(true);
    const beforeFull = fetchFullHistoryMock.mock.calls.length;
    setDetailLevel("full");
    await waitFor(() => expect(fetchFullHistoryMock.mock.calls.length).toBeGreaterThan(beforeFull));
    await tick();
    expect(panelFrame.isConnected).toBe(true);
    const beforeSimple = fetchFullHistoryMock.mock.calls.length;
    setDetailLevel("simple");
    expect(navigateMock).not.toHaveBeenCalled();
    await waitFor(() => expect(fetchFullHistoryMock.mock.calls.length).toBeGreaterThan(beforeSimple));
    await tick();
    expect(panelFrame.isConnected).toBe(true);
    expect(queryByRole(container, "complementary")!.querySelector("iframe")).toBe(panelFrame);
    expect(container.querySelectorAll("iframe")).toHaveLength(1);
    expect(loadMcpAppViewMock).toHaveBeenCalledTimes(viewLoads);
    dispose();
  });

  it("adds a panel tab when the user expands a different app", async () => {
    enableAppViews();
    loadMcpAppViewMock.mockImplementation(async (_agent, _session, callId) => ({
      available: true, sandboxUrl: "https://apps.test/sandbox", appsOrigin: "https://apps.test", server: callId,
      toolName: "draw", args: {}, result: { content: [] }, csp: {}, prefersBorder: true,
    }));
    const { container, dispose, callbacks } = await startFullStream();
    for (const id of ["a", "b"]) {
      const marker = { server: "fixture", tool: `draw_${id}`, resourceUri: `ui://fixture/${id}.html` };
      callbacks()?.onToolCall?.(`app-${id}`, `fixture_draw_${id}`, {}, undefined, marker);
      callbacks()?.onToolResult?.(`app-${id}`, `fixture_draw_${id}`, `Drawing ${id}`, false, undefined, undefined, { ...marker, recordId: `record-${id}` });
    }
    await waitFor(() => expect(queryByTitle(container, "app-b MCP App")).not.toBeNull());
    const firstInline = queryByTitle(container, "app-a MCP App") as HTMLIFrameElement;
    const panelA = await expandApp(container, firstInline);
    const secondInline = queryByTitle(container, "app-b MCP App") as HTMLIFrameElement;
    const panelB = await expandApp(container, secondInline);
    expect(panelB).not.toBe(panelA);
    expect(panelA.isConnected).toBe(true);
    expect(panelB.isConnected).toBe(true);
    const panel = queryByRole(container, "complementary")!;
    expect(queryAllByRole(panel, "tabpanel", { hidden: true })).toHaveLength(2);
    expect(queryByTitle(panel, "app-a MCP App")).toBe(panelA);
    expect(queryByTitle(panel, "app-b MCP App")).toBe(panelB);
    dispose();
  });

  it("moves the iframe to the later call and links the earlier row", async () => {
    enableAppViews();
    const { container, dispose, callbacks } = await startFullStream();
    const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
    callbacks()?.onToolCall?.("first", "fixture_draw", {}, undefined, marker);
    callbacks()?.onToolResult?.("first", "fixture_draw", "Initial drawing", false, undefined, undefined, { ...marker, recordId: "first-record" });
    await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
    const frame = container.querySelector("iframe")!;
    initializeApp(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    callbacks()?.onToolCall?.("second", "fixture_draw", { shape: "box" }, undefined, marker);
    expect(container.textContent).toContain("Updating view…");
    callbacks()?.onToolResult?.("second", "fixture_draw", "Box added", false, undefined, undefined, { ...marker, recordId: "second-record" });
    await waitFor(() => expect(loadMcpAppViewMock).toHaveBeenCalledTimes(2));
    await tick();
    expect(frame.isConnected).toBe(false);
    expect(container.querySelectorAll("iframe")).toHaveLength(1);
    // The moved host starts at the shown call, then updates in place to the latest.
    expect(loadMcpAppViewMock.mock.calls[1].slice(0, 3)).toEqual(["agent-1", "session-main", "first"]);
    expect(post.mock.calls.some(([message]) => message.method !== "ui/resource-teardown")).toBe(false);
    const moved = container.querySelector("iframe")!;
    expect(moved).not.toBe(frame);
    initializeApp(moved);
    await waitFor(() => expect(loadMcpAppDataMock).toHaveBeenCalledTimes(1));
    expect(loadMcpAppDataMock.mock.calls[0].slice(0, 3)).toEqual(["agent-1", "session-main", "second"]);
    expect(loadMcpAppViewMock).toHaveBeenCalledTimes(2);
    queryByRole(container, "button", { name: "fixture updated. Click to see it" })!.click();
    expect(document.activeElement).toBe(moved.closest(".mcp-app-tool-row"));
    post.mockRestore();
    dispose();
  });

  it("disables the updated link while the side panel shows that view", async () => {
    enableAppViews();
    const { container, dispose, callbacks } = await startFullStream();
    const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
    for (const id of ["first", "second"]) {
      callbacks()?.onToolCall?.(id, "fixture_draw", {}, undefined, marker);
      callbacks()?.onToolResult?.(id, "fixture_draw", `Drawing ${id}`, false, undefined, undefined, { ...marker, recordId: `${id}-record` });
    }
    await waitFor(() => expect(container.querySelectorAll("iframe")).toHaveLength(1));
    const link = () => queryByRole(container, "button", { name: /updated\. (Click to see it|Displayed in side panel)$/ }) as HTMLButtonElement;
    expect(link().textContent).toMatch(/updated\. Click to see it$/);
    expect(link().disabled).toBe(false);
    const panelFrame = await expandApp(container, container.querySelector("iframe")!);
    await waitFor(() => expect(link().disabled).toBe(true));
    expect(link().textContent).toMatch(/updated\. Displayed in side panel$/);
    initializeApp(panelFrame);
    queryByRole(queryByRole(container, "complementary")!, "button", { name: "Collapse" })!.click();
    appMessage(panelFrame, { jsonrpc: "2.0", id: "mage-resource-teardown", result: {} });
    await waitFor(() => expect(queryByRole(container, "complementary")).toBeNull());
    expect(link().disabled).toBe(false);
    expect(link().textContent).toMatch(/updated\. Click to see it$/);
    dispose();
  });

  it("closes the panel when navigating to another agent with the same raw session id", async () => {
    enableAppViews();
    routeState.session = "shared-session";
    const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
    fetchFullHistoryMock.mockResolvedValue({ sessionId: "shared-session", messages: [
      { role: "assistant", timestamp: 1, content: [{ type: "toolCall", id: "shared-call", name: "fixture_draw", arguments: {} }] },
      { role: "toolResult", timestamp: 2, toolCallId: "shared-call", toolName: "fixture_draw", content: [{ type: "text", text: "Drawing" }], view: { ...marker, recordId: "shared-record" } },
    ] });
    const { container, dispose } = renderView();
    await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
    const panelFrame = await expandApp(container, container.querySelector("iframe")!);
    routeState.agentId = "agent-2";
    setRouteAgentVersion((version) => version + 1);
    await waitFor(() => expect(fetchAgentMock.mock.calls.some(([id]) => id === "agent-2")).toBe(true));
    await waitFor(() => expect(queryByRole(container, "complementary")).toBeNull());
    expect(panelFrame.isConnected).toBe(false);
    dispose();
  });

  it("updates the accessible resize range and overlays narrow chat areas or viewports", async () => {
    enableAppViews();
    const stylesheet = document.createElement("style");
    const fs = await import("node:fs/promises");
    stylesheet.textContent = await fs.readFile("apps/web/src/components/chat/styles/chat-side-panel.css", "utf8");
    document.head.appendChild(stylesheet);
    vi.stubGlobal("innerWidth", 1280);
    let availableWidth = 1200;
    const measurements = HTMLElement.prototype.getBoundingClientRect;
    const measure = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("chat-view") ? { width: availableWidth, right: availableWidth } as DOMRect : measurements.call(this);
    });
    const resizeCallbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) { resizeCallbacks.push(callback); }
      observe() {}
      disconnect() {}
    });
    const { container, dispose, callbacks } = await startFullStream();
    try {
      const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
      callbacks()?.onToolCall?.("responsive-app", "fixture_draw", {}, undefined, marker);
      callbacks()?.onToolResult?.("responsive-app", "fixture_draw", "Drawing", false, undefined, undefined, { ...marker, recordId: "responsive-record" });
      await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
      await expandApp(container, container.querySelector("iframe")!);
      const panel = queryByRole(container, "complementary")!;
      const separator = queryByRole(panel, "separator", { name: "Resize app view" })!;
      expect(separator.getAttribute("aria-valuemax")).toBe("794");
      expect(separator.getAttribute("aria-valuenow")).toBe("597");
      expect(getComputedStyle(panel).position).toBe("relative");
      availableWidth = 1000;
      resizeCallbacks.forEach((callback) => callback([], {} as ResizeObserver));
      expect(separator.getAttribute("aria-valuemax")).toBe("594");
      separator.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      expect(separator.getAttribute("aria-valuenow")).toBe("517");
      separator.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      expect(separator.getAttribute("aria-valuenow")).toBe("497");
      availableWidth = 700;
      resizeCallbacks.forEach((callback) => callback([], {} as ResizeObserver));
      expect(getComputedStyle(panel).position).toBe("fixed");
      expect(queryByRole(panel, "button", { name: "Collapse" })).not.toBeNull();
      availableWidth = 1200;
      vi.stubGlobal("innerWidth", 390);
      window.dispatchEvent(new Event("resize"));
      expect(getComputedStyle(panel).position).toBe("fixed");
      expect(queryByRole(panel, "button", { name: "Collapse" })).not.toBeNull();
    } finally { dispose(); measure.mockRestore(); stylesheet.remove(); }
  });

  it.each([
    ["simple", "captured"], ["full", "captured"], ["simple", "pending"], ["full", "pending"],
  ] as const)("deduplicates one call present in %s %s history and the active snapshot", async (mode, historyState) => {
    enableAppViews();
    setDetailLevel(mode === "full" ? "full" : "simple");
    const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
    const view = { ...marker, recordId: "same-record" };
    fetchFullHistoryMock.mockResolvedValue({ sessionId: "session-main", isStreaming: true, messages: [
      { role: "assistant", timestamp: 1, content: [{ type: "toolCall", id: "same-call", name: "fixture_draw", arguments: {}, viewCall: true, view: marker }] },
      ...(historyState === "captured" ? [{ role: "toolResult", timestamp: 2, toolCallId: "same-call", toolName: "fixture_draw", content: [{ type: "text", text: "Drawing" }], view }] : []),
    ], activeTurn: {
      userText: "Draw", userTimestamp: 1, startedAt: 2, thinking: "", text: "",
      toolCalls: [{ id: "same-call", name: "fixture_draw", arguments: {}, status: "done", view: marker }],
      toolResults: [{ id: "same-call", name: "fixture_draw", content: "Drawing", isError: false, view }],
    } });
    const { container, dispose } = renderView();
    try {
      await waitFor(() => expect(container.querySelectorAll("iframe")).toHaveLength(1));
      expect(loadMcpAppViewMock).toHaveBeenCalledTimes(1);
      if (historyState === "pending") {
        await expandApp(container, container.querySelector("iframe")!);
        expect(container.textContent).toContain("fixture · shown in the side panel");
      }
    } finally { dispose(); }
  });

  it.each([false, true])("replays latest data once and paginates another app with panel open=%s", async (panelOpen) => {
    enableAppViews();
    const markerB = { server: "fixture", tool: "draw_b", resourceUri: "ui://fixture/b.html" };
    fetchFullHistoryMock.mockResolvedValueOnce({ sessionId: "session-main", nextCursor: "earlier", messages: [
      { role: "assistant", timestamp: 10, content: [{ type: "toolCall", id: "b-first", name: "fixture_draw_b", arguments: {} }] },
      { role: "toolResult", timestamp: 11, toolCallId: "b-first", toolName: "fixture_draw_b", content: [{ type: "text", text: "First drawing" }], view: { ...markerB, recordId: "b-first-record" } },
      { role: "assistant", timestamp: 12, content: [{ type: "toolCall", id: "b-latest", name: "fixture_draw_b", arguments: {} }] },
      { role: "toolResult", timestamp: 13, toolCallId: "b-latest", toolName: "fixture_draw_b", content: [{ type: "text", text: "Latest drawing" }], view: { ...markerB, recordId: "b-latest-record" } },
    ] });
    const { container, dispose } = renderView();
    try {
      await waitFor(() => expect(container.querySelectorAll("iframe")).toHaveLength(1));
      const initialFrame = container.querySelector("iframe")!;
      expect(loadMcpAppViewMock.mock.calls[0].slice(0, 3)).toEqual(["agent-1", "session-main", "b-latest"]);
      queryByRole(container, "button", { name: "fixture updated. Click to see it" })!.click();
      expect(document.activeElement).toBe(initialFrame.closest(".mcp-app-tool-row"));
      const panelFrame = panelOpen ? await expandApp(container, initialFrame) : undefined;
      const markerA = { server: "fixture", tool: "draw_a", resourceUri: "ui://fixture/a.html" };
      fetchFullHistoryMock.mockResolvedValueOnce({ sessionId: "session-main", messages: [
        { role: "assistant", timestamp: 1, content: [{ type: "toolCall", id: "a-older", name: "fixture_draw_a", arguments: {} }] },
        { role: "toolResult", timestamp: 2, toolCallId: "a-older", toolName: "fixture_draw_a", content: [{ type: "text", text: "Older app" }], view: { ...markerA, recordId: "a-older-record" } },
      ] });
      queryByRole(container, "button", { name: "Load earlier messages" })!.click();
      await waitFor(() => expect(container.querySelector("#mcp-app-a-older")).not.toBeNull());
      await waitFor(() => expect(container.querySelectorAll("iframe")).toHaveLength(2));
      const olderFrame = container.querySelector("#mcp-app-a-older")!.querySelector("iframe")!;
      expect(olderFrame).not.toBe(initialFrame);
      expect(olderFrame.isConnected).toBe(true);
      if (panelFrame) {
        expect(panelFrame.isConnected).toBe(true);
        expect(queryByRole(container, "complementary")!.querySelector("iframe")).toBe(panelFrame);
      } else expect(initialFrame.isConnected).toBe(false);
    } finally { dispose(); }
  });

  it.each(["session switch", "new chat"])("closes the panel on %s", async (action) => {
    enableAppViews();
    const { container, dispose, callbacks, onDone } = await startFullStream();
    try {
      const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
      callbacks()?.onToolCall?.("closing-app", "fixture_draw", {}, undefined, marker);
      callbacks()?.onToolResult?.("closing-app", "fixture_draw", "Drawing", false, undefined, undefined, { ...marker, recordId: "closing-record" });
      await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
      const panelFrame = await expandApp(container, container.querySelector("iframe")!);
      onDone();
      await tick();
      if (action === "new chat") clickNewChat(container);
      else {
        routeState.session = "other-session";
        setRouteVersion((version) => version + 1);
      }
      await waitFor(() => expect(queryByRole(container, "complementary")).toBeNull());
      expect(panelFrame.isConnected).toBe(false);
      expect(queryByRole(container, "textbox")).not.toBeNull();
    } finally { dispose(); }
  });

  it.each(["simple", "full"])("mounts a live MCP App result without its tool label in %s mode", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: [], apps: { available: true } });
    setCapabilitiesForTests({ apps: { available: true } });
    const { container, dispose, callbacks } = await startFullStream();
    const view = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
    callbacks()?.onToolCall?.("app-a", "fixture_draw", { title: "Sketch" }, undefined, view);
    callbacks()?.onToolResult?.("app-a", "fixture_draw", "Drawn", false, undefined, undefined, { ...view, recordId: "record-a" });
    await waitFor(() => expect(container.querySelector('iframe[title="fixture MCP App"]')).not.toBeNull());
    const frame = container.querySelector('iframe[title="fixture MCP App"]')!;
    expect(frame.closest(".mcp-app-tool-row")).not.toBeNull();
    expect(queryByTitle(container, "fixture_draw")).toBeNull();
    expect(frame.closest(".activity-group")).toBeNull();
    expect(loadMcpAppViewMock.mock.calls[0]?.slice(0, 3)).toEqual(["agent-1", "session-main", "app-a"]);
    dispose();
  });

  it.each(["simple", "full"])("replays a historical MCP App outside collapsed activity in %s mode", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: [], apps: { available: true } });
    setCapabilitiesForTests({ apps: { available: true } });
    fetchFullHistoryMock.mockResolvedValue({ sessionId: "session-main", messages: [
      { role: "assistant", timestamp: 1, content: [
        { type: "toolCall", id: "ordinary", name: "bash", arguments: { command: "date" } },
        { type: "toolCall", id: "app-history", name: "fixture_draw", arguments: {} },
      ] },
      { role: "toolResult", timestamp: 2, toolCallId: "app-history", toolName: "fixture_draw", content: [{ type: "text", text: "Saved drawing" }],
        view: { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html", recordId: "record-history" } },
    ] });
    const { container, dispose } = renderView();
    await waitFor(() => expect(container.querySelector('iframe[title="fixture MCP App"]')).not.toBeNull());
    const frame = container.querySelector('iframe[title="fixture MCP App"]')!;
    const activity = queryByRole(container, "button", { name: /Worked.*1 tool call/ })!;
    expect(activity).not.toBeNull();
    activity.click();
    activity.click();
    expect(frame.isConnected).toBe(true);
    expect(frame.closest(".activity-group")).toBeNull();
    expect(loadMcpAppViewMock.mock.calls[0]?.slice(0, 3)).toEqual(["agent-1", "session-main", "app-history"]);
    dispose();
  });

  it.each([
    ["simple", "success"], ["full", "success"], ["simple", "capture-failure"], ["full", "capture-failure"],
  ] as const)("keeps one live MCP App through out-of-order %s updates and %s", async (mode, earlierResult) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: [], apps: { available: true } });
    setCapabilitiesForTests({ apps: { available: true } });
    const { container, dispose, callbacks, onText } = await startFullStream();
    const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
    callbacks()?.onToolCall?.("ordinary-parent", "codemode", {});
    callbacks()?.onToolCall?.("app-a", "fixture_draw", {}, undefined, marker);
    callbacks()?.onToolCall?.("app-b", "fixture_draw", {}, "ordinary-parent", marker);
    callbacks()?.onToolResult?.("app-b", "fixture_draw", "B drawing", false, undefined, "ordinary-parent", { ...marker, recordId: "record-b" });
    await waitFor(() => expect(container.querySelectorAll('iframe[title="fixture MCP App"]')).toHaveLength(1));
    const frameB = container.querySelector('iframe[title="fixture MCP App"]')!;
    let currentFrame = frameB;
    const expectCurrent = () => {
      expect(currentFrame.isConnected).toBe(true);
      expect(container.querySelectorAll('iframe[title="fixture MCP App"]')).toContain(currentFrame);
    };
    onText("Text keeps streaming");
    await tick(); expectCurrent();
    callbacks()?.onToolCall?.("later-ordinary", "bash", { command: "pwd" });
    await tick(); expectCurrent();
    callbacks()?.onToolResult?.("later-ordinary", "bash", "working directory", false, undefined, undefined, { ...marker, recordId: "not-marked" });
    await tick(); expectCurrent();
    expect(container.querySelectorAll('iframe[title="fixture MCP App"]')).toHaveLength(1);
    callbacks()?.onToolResult?.("app-a", "fixture_draw", earlierResult === "success" ? "A drawing" : "Capture failed", false,
      undefined, undefined, earlierResult === "success" ? { ...marker, recordId: "record-a" } : undefined);
    await tick();
    // B is still the newest successful call, so the late earlier result never moves or reloads the live view.
    if (earlierResult !== "success") expect(container.textContent).toContain("View unavailable");
    expectCurrent();
    expect(loadMcpAppViewMock).toHaveBeenCalledTimes(1);
    callbacks()?.onToolCall?.("app-c", "fixture_draw", {}, "app-b", marker);
    callbacks()?.onToolResult?.("app-c", "fixture_draw", "Nested drawing", false, undefined, "app-b", { ...marker, recordId: "record-c" });
    // The newer nested call C takes over the inline view; the app stays single and live.
    await waitFor(() => expect(frameB.isConnected).toBe(false));
    await waitFor(() => expect(container.querySelectorAll('iframe[title="fixture MCP App"]')).toHaveLength(1));
    currentFrame = container.querySelector('iframe[title="fixture MCP App"]')!;
    expect(currentFrame).not.toBe(frameB);
    expect(loadMcpAppViewMock.mock.calls.at(-1)?.slice(0, 3)).toEqual(["agent-1", "session-main", "app-c"]);
    await tick(); expectCurrent();
    const activity = queryAllByRole(container, "button", { name: /Worked.*1 tool call/ })[0];
    activity?.click();
    expectCurrent();
    dispose();
  });

  it.each(["simple", "full"])("keeps ordinary children visible when an MCP App splits their tool run in %s mode", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    const { container, dispose, callbacks } = await startFullStream();
    const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
    callbacks()?.onToolCall?.("parent", "ordinary_parent", {});
    callbacks()?.onToolCall?.("view-child", "fixture_draw", {}, "parent", marker);
    callbacks()?.onToolCall?.("ordinary-child", "ordinary_child", {}, "parent");
    callbacks()?.onToolCall?.("view-parent-child", "view_parent_child", {}, "view-child");
    await tick();
    const groups = queryAllByRole(container, "button", { name: /Working|Worked/ });
    expect(groups).toHaveLength(2);
    for (const toggle of queryAllByRole(container, "button", { name: /Calling tools|Called tools/ })) toggle.click();
    expect(container.querySelector('[title="ordinary_parent"]')).not.toBeNull();
    expect(container.querySelector('[title="ordinary_child"]')).not.toBeNull();
    expect(container.querySelector('[title="view_parent_child"]')).not.toBeNull();
    expect(container.textContent).toContain("Loading view…");
    dispose();
  });

  it.each(["simple", "full"])("hydrates and reconnects marked MCP App calls and results in %s mode", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: [], apps: { available: true } });
    setCapabilitiesForTests({ apps: { available: true } });
    let subscription: SubscriptionCallbacks | undefined;
    subscribeToSessionMock.mockImplementation((_agent, _key, callbacks) => { subscription = callbacks; return () => {}; });
    const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
    const activeTurn = {
      userText: "Draw", userTimestamp: 1, startedAt: 2, thinking: "", text: "",
      toolCalls: [{ id: "app-hydrated", name: "fixture_draw", arguments: {}, status: "done" as const, view: marker }],
      toolResults: [{ id: "app-hydrated", name: "fixture_draw", content: "Persisted drawing", isError: true, view: { ...marker, recordId: "record-hydrated" } }],
    };
    fetchFullHistoryMock.mockResolvedValue({ messages: [], sessionId: "session-main", isStreaming: true, activeTurn });
    const { container, dispose } = renderView();
    await waitFor(() => expect(container.querySelector('iframe[title="fixture MCP App"]')).not.toBeNull());
    expect(container.querySelector('iframe[title="fixture MCP App"]')?.closest(".activity-group")).toBeNull();
    subscription?.onActiveTurn?.({ ...activeTurn, text: "Reconnect text" });
    await tick();
    expect(container.textContent).toContain("Reconnect text");
    expect(container.querySelector('iframe[title="fixture MCP App"]')).not.toBeNull();
    expect(loadMcpAppViewMock.mock.calls.every((call) => call[2] === "app-hydrated")).toBe(true);
    dispose();
  });

  it("resolves a new chat session before mounting its live MCP App", async () => {
    fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: [], apps: { available: true } });
    setCapabilitiesForTests({ apps: { available: true } });
    fetchFullHistoryMock.mockResolvedValueOnce({ messages: [] });
    const { container, dispose, callbacks } = await startFullStream();
    let resolveSession: ((value: { messages: never[]; sessionId: string }) => void) | undefined;
    fetchFullHistoryMock.mockImplementationOnce(() => new Promise((resolve) => { resolveSession = resolve; }));
    const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
    callbacks()?.onToolCall?.("first-app", "fixture_draw", {}, undefined, marker);
    callbacks()?.onToolResult?.("first-app", "fixture_draw", "First drawing", false, undefined, undefined, { ...marker, recordId: "first-record" });
    await tick();
    expect(container.textContent).toContain("Loading view…");
    expect(container.textContent).not.toContain("View unavailable");
    expect(resolveSession).toBeDefined();
    resolveSession!({ messages: [], sessionId: "fresh-session" });
    await waitFor(() => expect(container.querySelector('iframe[title="fixture MCP App"]')).not.toBeNull());
    expect(loadMcpAppViewMock.mock.calls[0]?.slice(0, 3)).toEqual(["agent-1", "fresh-session", "first-app"]);
    dispose();
  });

  it.each(["simple", "full"])("keeps fixed MCP App classification when the turn completes in %s mode", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: [], apps: { available: true } });
    setCapabilitiesForTests({ apps: { available: true } });
    const { container, dispose, callbacks, onText, onDone } = await startFullStream();
    const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
    callbacks()?.onToolCall?.("captured-failed", "fixture_draw", {}, undefined, marker);
    callbacks()?.onToolResult?.("captured-failed", "fixture_draw", "Capture failed text", true);
    callbacks()?.onToolCall?.("unmarked", "ordinary_tool", {});
    callbacks()?.onToolResult?.("unmarked", "ordinary_tool", "Unmarked text", false, undefined, undefined, { ...marker, recordId: "late-ref" });
    onText("Done");
    onDone();
    await tick();
    expect(container.textContent).toContain("Capture failed text");
    expect(container.textContent).toContain("View unavailable");
    expect(container.querySelector('iframe[title="fixture MCP App"]')).toBeNull();
    expect(loadMcpAppViewMock).not.toHaveBeenCalled();
    dispose();
  });

  it.each(["simple", "full"])("keeps MCP App markers and references in queued completion in %s mode", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: [], apps: { available: true } });
    setCapabilitiesForTests({ apps: { available: true } });
    const { container, dispose, callbacks, onText, onDone } = await startFullStream();
    onText("First turn");
    const input = queryByRole(container, "textbox") as HTMLTextAreaElement;
    input.value = "Queued draw";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await tick();
    const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
    callbacks()?.onToolCall?.("queued-app", "fixture_draw", {}, undefined, marker);
    callbacks()?.onToolResult?.("queued-app", "fixture_draw", "Queued drawing", false, undefined, undefined, { ...marker, recordId: "queued-record" });
    onText("Queued done");
    onDone();
    await waitFor(() => expect(container.querySelector('iframe[title="fixture MCP App"]')).not.toBeNull());
    expect(loadMcpAppViewMock.mock.calls[0]?.slice(0, 3)).toEqual(["agent-1", "session-main", "queued-app"]);
    dispose();
  });

  it.each(["simple", "full"])("attaches a late MCP App result after a queued message flushes the live call in %s mode", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: [], apps: { available: true } });
    setCapabilitiesForTests({ apps: { available: true } });
    const { container, dispose, callbacks } = await startFullStream();
    const firstCallbacks = callbacks();
    const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
    firstCallbacks?.onToolCall?.("late-app", "fixture_draw", {}, undefined, marker);
    const input = queryByRole(container, "textbox") as HTMLTextAreaElement;
    input.value = "Another request";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await tick();
    firstCallbacks?.onToolResult?.("late-app", "fixture_draw", "Late drawing", false, undefined, undefined, { ...marker, recordId: "late-record" });
    await waitFor(() => expect(container.querySelector('iframe[title="fixture MCP App"]')).not.toBeNull());
    expect(loadMcpAppViewMock.mock.calls[0]?.slice(0, 3)).toEqual(["agent-1", "session-main", "late-app"]);
    dispose();
  });

  it.each(["rejected", "missing", "hung"])("falls back from a %s MCP App session lookup without blocking the live chat", async (outcome) => {
    fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: [], apps: { available: true } });
    setCapabilitiesForTests({ apps: { available: true } });
    fetchFullHistoryMock.mockResolvedValueOnce({ messages: [] });
    const { container, dispose, callbacks, onText } = await startFullStream();
    let lookupSignal: AbortSignal | undefined;
    fetchFullHistoryMock.mockImplementationOnce((_agent, _key, _id, _page, signal) => {
      lookupSignal = signal;
      if (outcome === "rejected") return Promise.reject(new Error("Offline"));
      if (outcome === "missing") return Promise.resolve({ messages: [] });
      return new Promise(() => {});
    });
    vi.useFakeTimers();
    try {
      const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
      callbacks()?.onToolCall?.("unresolved-app", "fixture_draw", {}, undefined, marker);
      callbacks()?.onToolResult?.("unresolved-app", "fixture_draw", "Usable text", false, undefined, undefined, { ...marker, recordId: "record-unresolved" });
      onText("Chat still progresses");
      queryByRole(container, "button", { name: "Stop agent" })!.click();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(container.textContent).toContain("Chat still progresses");
      expect(container.textContent).toContain("Usable text");
      expect(container.textContent).toContain("View unavailable");
      expect(postAbortMock).toHaveBeenCalled();
      expect(loadMcpAppViewMock).not.toHaveBeenCalled();
      if (outcome === "hung") expect(lookupSignal?.aborted).toBe(true);
    } finally { dispose(); vi.useRealTimers(); }
  });

  it.each([
    ["simple", "loading"], ["full", "loading"], ["simple", "disabled"], ["full", "disabled"],
    ["simple", "capture-failure"], ["full", "capture-failure"], ["simple", "unavailable-response"], ["full", "unavailable-response"],
    ["simple", "failed-request"], ["full", "failed-request"], ["simple", "same-hostname"], ["full", "same-hostname"],
    ["simple", "error-result"], ["full", "error-result"],
  ] as const)("handles MCP App %s row state %s", async (mode, state) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: [], apps: { available: true } });
    setCapabilitiesForTests({ apps: { available: true } });
    const { container, dispose, callbacks } = await startFullStream();
    if (state === "loading") resetCapabilitiesForTests();
    if (state === "disabled") setCapabilitiesForTests({ apps: { available: false } });
    if (state === "unavailable-response") loadMcpAppViewMock.mockResolvedValueOnce({ available: false, reason: "resource gone" });
    if (state === "failed-request") loadMcpAppViewMock.mockRejectedValueOnce(new Error("offline"));
    if (state === "same-hostname") loadMcpAppViewMock.mockResolvedValueOnce({
      available: true, sandboxUrl: "https://apps.test/sandbox", appsOrigin: window.location.origin,
      server: "fixture", toolName: "draw", args: {}, result: {}, csp: {}, prefersBorder: false,
    });
    const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
    callbacks()?.onToolCall?.("state-app", "fixture_draw", {}, undefined, marker);
    callbacks()?.onToolResult?.("state-app", "fixture_draw", "Result text survives", state === "error-result", undefined, undefined,
      state === "capture-failure" ? undefined : { ...marker, recordId: "state-record" });
    await tick();
    if (state === "loading") {
      expect(container.textContent).toContain("Loading view…");
      expect(loadMcpAppViewMock).not.toHaveBeenCalled();
      setCapabilitiesForTests({ apps: { available: true } });
    }
    if (state === "loading" || state === "error-result") {
      await waitFor(() => expect(container.querySelector('iframe[title="fixture MCP App"]')).not.toBeNull());
    } else {
      await waitFor(() => expect(container.textContent).toContain("View unavailable"));
      expect(container.textContent).toContain("Result text survives");
      expect(container.querySelector("iframe")).toBeNull();
    }
    dispose();
  });

  it.each(["simple", "full"])("resolves the new session for an MCP App after New chat in %s mode", async (mode) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    fetchCapabilitiesMock.mockResolvedValue({ version: 2, extensions: {}, agents: [], apps: { available: true } });
    setCapabilitiesForTests({ apps: { available: true } });
    const { container, dispose, callbacks, onText, onDone } = await startFullStream();
    onText("Prior conversation");
    onDone();
    await tick();
    clickNewChat(container);
    await tick();
    const input = queryByRole(container, "textbox") as HTMLTextAreaElement;
    input.value = "Draw in the fresh chat";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    queryByRole(container, "button", { name: "Send message" })!.click();
    await tick();
    fetchFullHistoryMock.mockResolvedValueOnce({ messages: [], sessionId: "session-fresh" });
    const marker = { server: "fixture", tool: "draw", resourceUri: "ui://fixture/view.html" };
    callbacks()?.onToolCall?.("fresh-app", "fixture_draw", {}, undefined, marker);
    callbacks()?.onToolResult?.("fresh-app", "fixture_draw", "Fresh drawing", false, undefined, undefined, { ...marker, recordId: "fresh-record" });
    await waitFor(() => expect(container.querySelector('iframe[title="fixture MCP App"]')).not.toBeNull());
    expect(loadMcpAppViewMock.mock.calls[0]?.slice(0, 3)).toEqual(["agent-1", "session-fresh", "fresh-app"]);
    dispose();
  });

  it.each([
    ["full", "direct"], ["simple", "direct"], ["full", "queued"], ["simple", "queued"],
  ] as const)("preserves %s %s nested calls through completion", async (mode, source) => {
    setDetailLevel(mode === "full" ? "full" : "simple");
    const { container, dispose, callbacks, onText, onDone } = await startFullStream();
    if (source === "queued") {
      const input = container.querySelector("textarea") as HTMLTextAreaElement;
      input.value = "next request";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await tick();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await tick();
    }
    callbacks()?.onToolCall?.("code-1", "codemode", {});
    callbacks()?.onToolCall?.("code-1/1", "scheduler_list_jobs", {}, "code-1");
    callbacks()?.onToolResult?.("code-1/1", "scheduler_list_jobs", "direct child result", false, undefined, "code-1");
    onText("batch complete");
    onDone();
    await tick();
    (container.querySelector(".activity-group-header") as HTMLButtonElement).click();
    (container.querySelector("button.activity-line") as HTMLButtonElement).click();
    const group = container.querySelector<HTMLDetailsElement>(".nested-tool-calls");
    expect(group).not.toBeNull();
    expect(group!.open).toBe(false);
    expect(container.querySelectorAll('[title="scheduler_list_jobs"]')).toHaveLength(1);
    group!.open = true;
    (group!.querySelector(".tool-header") as HTMLButtonElement).click();
    expect(group!.textContent).toContain("direct child result");
    dispose();
  });

  it.each(["full", "simple"] as const)(
    "retains streamed text nodes and collapsed activity across chunks in %s view",
    async (mode) => {
      setDetailLevel(mode === "full" ? "full" : "simple");
      const { container, dispose, callbacks, onText } = await startFullStream();
      callbacks()?.onThinking?.("Check the inputs ");
      await tick();
      const activity = container.querySelector<HTMLElement>(".activity-group")!;
      expect(activity.querySelector(".activity-group-items")).not.toBeNull();
      activity.querySelector<HTMLButtonElement>(".activity-group-header")!.click();
      callbacks()?.onThinking?.("and choose a result.");
      await tick();
      expect(container.querySelector(".activity-group")).toBe(activity);
      expect(activity.isConnected).toBe(true);
      expect(activity.querySelector(".activity-group-items")).toBeNull();

      const textNodes = () => container.querySelectorAll<HTMLElement>(
        mode === "full" ? ".streaming .block-text" : ".message.streaming .content"
      );
      onText("First answer");
      await tick();
      const first = textNodes()[0];
      expect(first.textContent?.trim()).toBe("First answer");
      onText(" grows.");
      await tick();
      expect(textNodes()[0]).toBe(first);
      expect(first.isConnected).toBe(true);
      expect(first.textContent?.trim()).toBe("First answer grows.");
      expect(container.querySelector(".activity-group")).toBe(activity);
      expect(activity.querySelector(".activity-group-items")).toBeNull();

      callbacks()?.onToolCall?.("node-tool", "bash", { command: "pwd" });
      await tick();
      const toolActivity = container.querySelectorAll<HTMLElement>(".activity-group")[1];
      expect(toolActivity.querySelector(".activity-group-items")).not.toBeNull();
      toolActivity.querySelector<HTMLButtonElement>(".activity-group-header")!.click();
      callbacks()?.onToolResult?.("node-tool", "bash", "/conversation", false);
      onText("Later answer");
      await tick();
      const later = textNodes()[1];
      expect(later.textContent?.trim()).toBe("Later answer");
      onText(" also grows.");
      await tick();
      expect(textNodes()[1]).toBe(later);
      expect(later.isConnected).toBe(true);
      expect(later.textContent?.trim()).toBe("Later answer also grows.");
      expect(textNodes()[0]).toBe(first);
      expect(first.isConnected).toBe(true);
      expect(container.querySelectorAll(".activity-group")[1]).toBe(toolActivity);
      expect(toolActivity.isConnected).toBe(true);
      expect(toolActivity.querySelector(".activity-group-items")).toBeNull();
      dispose();
    }
  );

  it.each(["full", "simple"] as const)(
    "re-renders streamed text chunks in %s view",
    async (mode) => {
      setDetailLevel(mode === "full" ? "full" : "simple");
      const { container, dispose, onText } = await startFullStream();
      onText("Hello");
      await tick();
      onText(" world");
      await waitFor(() =>
        expect(container.textContent).toContain("Hello world")
      );
      dispose();
    }
  );

  it.each(["full", "simple"] as const)(
    "keeps thinking before tool call while streaming in %s view",
    async (mode) => {
      setDetailLevel(mode === "full" ? "full" : "simple");
      const { container, dispose, callbacks } = await startFullStream();
      callbacks()?.onThinking?.("plan it");
      await tick();
      callbacks()?.onToolCall?.("t1", "bash", {});
      await tick();
      await waitFor(() =>
        expect(
          container.querySelectorAll(
            ".activity-item,.tool-block,.activity-line"
          ).length
        ).toBeGreaterThan(1)
      );
      const text = container.textContent ?? "";
      const thought = text.search(/plan it|Thinking|Thought/);
      const tool = text.indexOf("Running commands");
      expect(thought).toBeGreaterThanOrEqual(0);
      expect(thought).toBeLessThan(tool);
      dispose();
    }
  );

  it("keeps an expanded history activity group expanded when a message is appended", async () => {
    setDetailLevel("full");
    const history = (extra: unknown[]) => ({
      messages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "t" },
            { type: "toolCall", id: "a", name: "bash", arguments: {} },
            { type: "text", text: "answer" },
          ],
          timestamp: 100,
        },
        ...extra,
      ],
      isStreaming: false,
      activeTurn: null,
    });
    fetchFullHistoryMock.mockResolvedValue(history([]));
    let subscription: { onHistoryUpdated?: () => void } | undefined;
    subscribeToSessionMock.mockImplementation(
      (_agentId: string, _sessionKey: string, callbacksArg) => {
        subscription = callbacksArg;
        return vi.fn();
      }
    );
    const { container, dispose } = renderView();
    await waitFor(() => expect(container.textContent).toContain("answer"));
    (
      container.querySelector(".activity-group-header") as HTMLButtonElement
    ).click();
    await tick();
    expect(container.querySelector(".activity-group-items")).not.toBeNull();

    fetchFullHistoryMock.mockResolvedValue(
      history([
        {
          role: "user",
          content: [{ type: "text", text: "appended" }],
          timestamp: 200,
        },
      ])
    );
    subscription?.onHistoryUpdated?.();
    await waitFor(() => expect(container.textContent).toContain("appended"));
    expect(container.querySelector(".activity-group-items")).not.toBeNull();
    dispose();
  });
});

describe("ThinkingLine ticker", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("samples streamed content every five seconds and clears its interval", () => {
    vi.useFakeTimers();
    const [content, setContent] = createSignal("one two three four five ");
    const [active, setActive] = createSignal(true);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(
      () => (
        <ThinkingLine type="thinking" content={content()} active={active()} />
      ),
      container
    );

    expect(container.textContent).toContain("one two three four five…");
    setContent("six seven eight nine ten ");
    vi.advanceTimersByTime(4999);
    expect(container.textContent).toContain("one two three four five…");
    vi.advanceTimersByTime(1);
    expect(container.textContent).toContain("six seven eight nine ten…");

    setActive(false);
    expect(container.textContent).toContain("Thought");
    expect(vi.getTimerCount()).toBe(0);
    setActive(true);
    expect(vi.getTimerCount()).toBe(1);
    dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("ThinkingLine ticker (shared item source)", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("does not resample per token when content and active share a source", () => {
    vi.useFakeTimers();
    const [item, setItem] = createSignal({
      content: "one two three four five ",
      active: true,
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(
      () => (
        <ThinkingLine
          type="thinking"
          content={item().content}
          active={item().active}
        />
      ),
      container
    );

    setItem({ content: "six seven eight nine ten ", active: true });
    vi.advanceTimersByTime(2000);
    setItem({
      content: "eleven twelve thirteen fourteen fifteen ",
      active: true,
    });
    expect(container.textContent).toContain("one two three four five…");
    vi.advanceTimersByTime(3000);
    expect(container.textContent).toContain(
      "eleven twelve thirteen fourteen fifteen…"
    );
    dispose();
  });
});

describe("ChatView stale-thinking reconciliation", () => {
  beforeEach(() => {
    delegateEvents(["click", "input", "keydown"]);
    Element.prototype.scrollIntoView = vi.fn();

    fetchAgentMock.mockResolvedValue({
      id: "agent-1",
      name: "Agent",
      model: { provider: "openai", model: "gpt-5" },
      queueMode: "queue",
    });
    fetchCapabilitiesMock.mockResolvedValue({
      version: 2,
      extensions: {},
      agents: ["agent-1"],
      multiUser: false,
    });
    setCapabilitiesForTests({ multiUser: false });
    getSessionKeyMock.mockReturnValue("main");
    streamMessageMock.mockImplementation(() => () => {});
    postAbortMock.mockResolvedValue(undefined);
    routeState.view = undefined;
    routeState.session = undefined;
  });

  afterEach(() => {
    document.body.innerHTML = "";
    resetCapabilitiesForTests();
    vi.clearAllMocks();
  });

  it("clears stale thinking state via subscription history_updated when no direct stream is active", async () => {
    // Simulate backend still appearing as streaming on initial load
    fetchAgentStatusesMock.mockResolvedValue({
      statuses: { "agent-1": "streaming" },
    });
    fetchFullHistoryMock.mockResolvedValue({
      messages: [],
      isStreaming: true,
      activeTurn: {
        userText: "do you have linear tools?",
        userTimestamp: Date.now() - 3600000,
        startedAt: Date.now() - 3600000,
        thinking: "",
        text: "",
        toolCalls: [],
      },
    });

    let capturedHistoryUpdated: (() => void) | undefined;
    subscribeToSessionMock.mockImplementation(
      (
        _agentId: string,
        _key: string,
        callbacks: { onHistoryUpdated?: () => void }
      ) => {
        capturedHistoryUpdated = callbacks.onHistoryUpdated;
        return () => {};
      }
    );
    subscribeToRealtimeMock.mockImplementation(() => () => {});

    const { container, dispose } = renderView();
    await tick();
    await tick();

    // UI should be in thinking state (stop button visible)
    expect(container.querySelector(".stop-btn")).toBeTruthy();

    // Backend finishes: history is now available and isStreaming is false
    fetchFullHistoryMock.mockResolvedValue({
      messages: [
        {
          role: "user" as const,
          content: [
            { type: "text" as const, text: "do you have linear tools?" },
          ],
          timestamp: 100,
        },
        {
          role: "assistant" as const,
          content: [{ type: "text" as const, text: "Yes I do!" }],
          timestamp: 200,
        },
      ],
      isStreaming: false,
      activeTurn: null,
    });

    // Subscription delivers history_updated — should clear stale state and reload
    capturedHistoryUpdated?.();
    await tick();
    await tick();

    expect(container.querySelector(".stop-btn")).toBeFalsy();
    expect(container.textContent).toContain("Yes I do!");

    dispose();
  });

  it("clears stale thinking state via status idle event when no direct stream is active", async () => {
    fetchAgentStatusesMock.mockResolvedValue({
      statuses: { "agent-1": "idle" },
    });
    fetchFullHistoryMock.mockResolvedValue({
      messages: [],
      sessionId: "session-main",
      isStreaming: false,
      activeTurn: null,
    });

    let capturedOnEvent:
      | ((event: {
          type: string;
          agentId?: string;
          status?: string;
          sessionId?: string;
          sessionStatus?: string;
        }) => void)
      | undefined;
    subscribeToRealtimeMock.mockImplementation(
      ({ onEvent }: { onEvent: (event: unknown) => void }) => {
        capturedOnEvent = onEvent as typeof capturedOnEvent;
        return () => {};
      }
    );
    subscribeToSessionMock.mockImplementation(() => () => {});

    const { container, dispose } = renderView();
    await tick();
    await tick();

    // Simulate backend starting to stream (e.g. page was loaded mid-run)
    capturedOnEvent?.({
      type: "status",
      agentId: "agent-1",
      status: "streaming",
      sessionId: "session-main",
      sessionStatus: "streaming",
    });
    await tick();

    expect(container.querySelector(".stop-btn")).toBeTruthy();

    // Backend goes idle — no active streamMessage cleanup, so state should clear
    fetchFullHistoryMock.mockResolvedValue({
      messages: [
        {
          role: "assistant" as const,
          content: [{ type: "text" as const, text: "Done!" }],
          timestamp: 100,
        },
      ],
      sessionId: "session-main",
      isStreaming: false,
      activeTurn: null,
    });
    capturedOnEvent?.({
      type: "status",
      agentId: "agent-1",
      status: "idle",
      sessionId: "session-main",
      sessionStatus: "idle",
    });
    await tick();
    await tick();

    expect(container.querySelector(".stop-btn")).toBeFalsy();
    expect(container.textContent).toContain("Done!");

    dispose();
  });

  it("ignores status events from background sessions (ALG-278)", async () => {
    fetchAgentStatusesMock.mockResolvedValue({
      statuses: { "agent-1": "idle" },
    });
    fetchFullHistoryMock.mockResolvedValue({
      messages: [],
      sessionId: "session-main",
      isStreaming: false,
      activeTurn: null,
    });

    let capturedOnEvent:
      | ((event: {
          type: string;
          agentId?: string;
          status?: string;
          sessionId?: string;
          sessionStatus?: string;
        }) => void)
      | undefined;
    subscribeToRealtimeMock.mockImplementation(
      ({ onEvent }: { onEvent: (event: unknown) => void }) => {
        capturedOnEvent = onEvent as typeof capturedOnEvent;
        return () => {};
      }
    );
    subscribeToSessionMock.mockImplementation(() => () => {});

    const { container, dispose } = renderView();
    await tick();
    await tick();

    // The web UI owns "session-main" (idle). A background session (e.g. a
    // Discord forum thread) starts streaming: the agent-wide aggregate flips
    // to "streaming" but the per-session status is for a different session.
    capturedOnEvent?.({
      type: "status",
      agentId: "agent-1",
      status: "streaming",
      sessionId: "forum-thread-123",
      sessionStatus: "streaming",
    });
    await tick();

    // The main chat must stay idle (send button), NOT flip to the Stop button.
    expect(container.querySelector(".stop-btn")).toBeFalsy();

    dispose();
  });
});

describe("ChatView project navigation", () => {
  beforeEach(() => {
    delegateEvents(["click", "input", "keydown"]);
    Element.prototype.scrollIntoView = vi.fn();

    fetchAgentMock.mockResolvedValue({
      id: "agent-1",
      name: "Agent",
      model: { provider: "openai", model: "gpt-5" },
    });
    fetchAgentSuggestionsMock.mockResolvedValue([]);
    fetchFullHistoryMock.mockResolvedValue({
      messages: [],
      sessionId: "session-123",
      isStreaming: false,
      activeTurn: null,
    });
    fetchCapabilitiesMock.mockResolvedValue({
      version: 2,
      extensions: {},
      agents: ["agent-1"],
      multiUser: false,
    });
    setCapabilitiesForTests({ multiUser: false });
    getSessionKeyMock.mockReturnValue("main");
    subscribeToSessionMock.mockImplementation(() => () => {});
    subscribeToRealtimeMock.mockImplementation(() => () => {});
    fetchAgentSessionsMock.mockResolvedValue({ items: [] });
    routeState.view = undefined;
    routeState.session = undefined;
    routeState.project = undefined;
  });

  afterEach(() => {
    vi.clearAllMocks();
    routeState.project = undefined;
    resetCapabilitiesForTests();
  });

  it("links to the project from More and from the back arrow", async () => {
    routeState.project = "project-123";
    fetchChatProjectMock.mockResolvedValue({
      id: "project-123",
      name: "My Project",
      instructions: "Some instructions",
    });

    const { container, dispose } = renderView();
    await tick();
    await tick();
    await tick();

    expect(queryByRole(container, "link", { name: "My Project" })).toBeNull();
    getByRole(container, "button", { name: "More" }).click();
    expect(getByRole(container, "menuitem", { name: "My Project" }).getAttribute("href")).toBe("/p/project-123");
    expect(getByRole(container, "link", { name: "Back to project" }).getAttribute("href")).toBe("/p/project-123");

    routeState.project = undefined;
    dispose();
  });

  it("back button returns to the agent list outside a project", async () => {
    const { container, dispose } = renderView();
    await tick();

    expect(getByRole(container, "link", { name: "Go back" }).getAttribute("href")).toBe("/agents");
    dispose();
  });
});

it("abbreviates only recent direct-chat day labels", () => {
  const date = (year: number, month: number, day: number) => new Date(year, month - 1, day, 12).getTime();
  const now = date(2026, 12, 14);
  expect(formatFeedDay(now, now, { recentWeekdays: true })).toBe("Today");
  expect(formatFeedDay(date(2026, 12, 13), now, { recentWeekdays: true })).toBe("Yesterday");
  expect(formatFeedDay(date(2026, 12, 8), now, { recentWeekdays: true })).toBe("Tuesday");
  expect(formatFeedDay(date(2026, 12, 7), now, { recentWeekdays: true })).toBe("Monday, Dec 7");
  expect(formatFeedDay(date(2025, 12, 8), now, { recentWeekdays: true })).toBe("Monday, Dec 8, 2025");
  expect(formatFeedDay(date(2026, 12, 8), now)).toBe("Tuesday, Dec 8");
});
