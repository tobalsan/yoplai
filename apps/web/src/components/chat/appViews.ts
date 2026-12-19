import { createComputed, createMemo, createSignal, on, untrack, type Accessor } from "solid-js";
import type { McpAppView, McpAppViewReference } from "@mage/shared/types";
import type { AgentArtifact } from "../../api/artifacts";
import type { HistoryViewMode, FullToolResultMessage } from "../../api/types";
import type { ChatTranscriptSession } from "./ChatTranscript";
import { isExtensionFrameView, type ChatToolCall } from "./chat-history";
import { extractBlockText } from "../../lib/history";
import { save, type SavedAppViews } from "./appViewStorage";

export type AppViewCall = {
  id: string;
  timestamp: number;
  view?: McpAppView;
  result?: { view?: McpAppViewReference };
  text?: string;
  history?: boolean;
};

type AppView = { key: string; calls: AppViewCall[]; host: AppViewCall; latest: AppViewCall };

export function chatAppViewCalls(session: ChatTranscriptSession, mode: HistoryViewMode): AppViewCall[] {
  const text = (result?: FullToolResultMessage) => (result?.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => extractBlockText((block as { text: unknown }).text)).join("\n");
  let history: AppViewCall[];
  if (mode === "simple") {
    history = session.simpleMessages().flatMap((message) => message.role === "tool" && (message.viewCall ?? !!message.result?.view)
      ? [{ id: message.id, timestamp: message.timestamp, view: message.view, result: message.result, text: text(message.result) }]
      : []);
  } else {
    const results = new Map(session.fullMessages().filter((message) => message.role === "toolResult").map((message) => [message.toolCallId, message]));
    history = session.fullMessages().flatMap((message) => message.role === "assistant"
      ? message.content.flatMap((block) => block.type === "toolCall" && (isExtensionFrameView(results.get(block.id)?.view) || ((block as ChatToolCall).viewCall ?? !!results.get(block.id)?.view))
        ? [{ id: block.id, timestamp: message.timestamp, view: (block as ChatToolCall).view, result: results.get(block.id), text: text(results.get(block.id)) }]
        : [])
      : []);
  }
  return [...history.map((call) => ({ ...call, history: true })), ...session.streamingBlocks().flatMap((block) => block.type === "toolCall" && block.view
    ? [{ id: block.id, timestamp: block.timestamp, view: block.view, result: block.result, text: text(block.result) }]
    : [])];
}

/** A dashboard of a linked remote gateway carries its `gateway` name, so the host prepares a fresh view for it. */
export type DashboardFrame = {
  kind: "dashboard";
  id: string;
  title: string;
  gateway?: string;
  query?: string;
  /** The captured call that produced this frame. A new one makes a remote host prepare a fresh view. It is never saved. */
  revision?: string;
};
function savedFrame(frame: DashboardFrame): NonNullable<SavedAppViews["tabs"][number]["frame"]> {
  return {
    id: frame.id,
    title: frame.title,
    ...(frame.gateway ? { gateway: frame.gateway } : {}),
    ...(frame.gateway && frame.query ? { query: frame.query } : {}),
  };
}
export type AppViewTab = AppView | { key: string; frame: DashboardFrame } | { key: string; captured: AgentArtifact };

export type AppViews = ReturnType<typeof createAppViews> & {
  beforeUserOpen?: (open: () => void) => void;
};

export function viewKey(view: Pick<McpAppViewReference, "server" | "resourceUri" | "file" | "key">): string {
  const key = view.key ?? view.file?.filename;
  return view.server + "\n" + view.resourceUri + (key !== undefined ? "\n" + key : "");
}

// Dashboard IDs are read from stored history and linked gateway responses.
const DASHBOARD_VIEW = { server: "yoplai", resourceUri: "ui://yoplai/dashboard" };

/** The tab key of a dashboard. A remote one is qualified by its gateway, so it never meets a local one with the same ID. */
export function dashboardKey(id: string, gateway?: string): string {
  return viewKey({ ...DASHBOARD_VIEW, key: gateway ? `${gateway}\n${id}` : id });
}

/**
 * The tab key of a captured view. The capture carries the raw dashboard ID. The gateway comes from the locally
 * resolved chat agent, never from the capture, so a captured dashboard and an explicit frame share one key.
 */
export function appViewKey(view: Pick<McpAppViewReference, "server" | "resourceUri" | "file" | "key">, gateway?: string): string {
  return view.server === DASHBOARD_VIEW.server && view.resourceUri === DASHBOARD_VIEW.resourceUri && view.key !== undefined
    ? dashboardKey(view.key, gateway)
    : viewKey(view);
}

export function createAppViews(sessionId: Accessor<string | null | undefined>, calls: Accessor<AppViewCall[]>, chatScope?: Accessor<string>, persistence?: { agentId: Accessor<string>; ready: Accessor<boolean> }, gateway?: Accessor<string | undefined>) {
  const source = createMemo(calls);
  const [shown, setShown] = createSignal(new Map<string, AppViewCall>());
  const historyIds = createMemo(() => new Set(source().filter((call) => call.history).map((call) => call.id)));
  const projection = createMemo(() => {
    const groups = new Map<string, AppViewCall[]>();
    const unique = new Map<string, AppViewCall>();
    for (const call of source()) {
      const previous = unique.get(call.id);
      if (!previous || call.result?.view) unique.set(call.id, call);
    }
    for (const call of unique.values()) {
      const ref = call.result?.view ?? call.view;
      if (!ref) continue;
      const key = appViewKey(ref, gateway?.());
      const group = groups.get(key) ?? [];
      group.push(call);
      groups.set(key, group);
    }
    const views = new Map<string, AppView>();
    for (const [key, group] of groups) {
      const successful = group.filter((call) => call.result?.view);
      // The newest successful call hosts the inline view, so it follows the conversation.
      if (successful.length) views.set(key, { key, calls: group, host: successful[successful.length - 1], latest: successful[successful.length - 1] });
    }
    return views;
  });
  function viewOf(id: string) {
    return [...projection().values()].find((view) => view.calls.some((call) => call.id === id));
  }
  const [selections, setSelections] = createSignal<{
    session: string | null | undefined;
    tab: AppViewTab;
    order: AppViewCall[];
    /** The query the user chose for a remote dashboard. It stays when a captured result replaces the frame. Never read from a result. */
    query?: string;
  }[]>([]);
  const [activeKey, setActiveKey] = createSignal<string>();
  let selectedScope: string | undefined;
  let savedActive: string | undefined;
  let pendingSave = false;
  let pendingRestore: SavedAppViews | undefined;
  function close() {
    savedActive = undefined;
    pendingSave = false;
    pendingRestore = undefined;
    setSelections([]);
    setActiveKey(undefined);
  }
  if (chatScope) createComputed(on(chatScope, (current, previous) => {
    if (current !== previous) {
      if (current !== selectedScope) close();
      setShown(new Map());
    }
  }));
  createComputed(on(sessionId, (current, previous) => {
    if (current !== previous) {
      if (!previous && current && selections().length) {
        setSelections((currentTabs) => currentTabs.map((selection) => ({ ...selection, session: current })));
        persist();
      } else close();
      setShown(new Map());
    }
  }));
  const tabs = createMemo(() => selections().filter((selection) => selection.session === sessionId()).map((selection) => {
    if ("captured" in selection.tab) return selection.tab;
    const current = projection().get(selection.tab.key);
    if (current && "frame" in selection.tab) {
      selection.query ??= selection.tab.frame.query;
      selection.tab = current;
      selection.order = [...current.calls];
    } else if (current && !("frame" in selection.tab)) {
      const previous = selection.tab;
      // Remember observed call order: an older reconnect snapshot must not roll back the panel.
      const order = selection.order;
      const includesLatest = current.calls.some((call) => call.id === previous.latest.id);
      current.calls.forEach((call, index) => {
        if (order.some((known) => known.id === call.id)) return;
        const next = current.calls.slice(index + 1).find((item) => order.some((known) => known.id === item.id));
        let before = next ? order.findIndex((known) => known.id === next.id) : order.findIndex((known) => known.timestamp > call.timestamp);
        if (before < 0 && !includesLatest && call.timestamp <= previous.latest.timestamp) before = order.findIndex((known) => known.id === previous.latest.id);
        order.splice(before < 0 ? order.length : before, 0, call);
      });
      const position = (id: string) => order.findIndex((call) => call.id === id);
      if (position(current.latest.id) >= position(previous.latest.id)) selection.tab = current;
    }
    return selection.tab;
  }));
  function persist() {
    if (!persistence) return;
    pendingSave = true;
    const session = sessionId();
    if (!session || !persistence.ready()) return;
    pendingSave = false;
    const open = tabs().filter((tab) => !("captured" in tab)).map((tab) => ({ key: tab.key, ...("frame" in tab ? { frame: savedFrame(tab.frame) } : {}) }));
    const active = activeKey();
    if (open.some((tab) => tab.key === active)) savedActive = active;
    else if (!open.some((tab) => tab.key === savedActive)) savedActive = open.at(-1)?.key;
    const pending = pendingRestore?.tabs;
    save(persistence.agentId(), session, {
      tabs: pending ? [
        ...pending.map((entry) => open.find((tab) => tab.key === entry.key) ?? entry),
        ...open.filter((tab) => !pending.some((entry) => entry.key === tab.key)),
      ] : open,
      active: pendingRestore?.active ?? savedActive,
    });
  }
  if (persistence) createComputed(on(persistence.ready, () => {
    if (pendingSave) persist();
  }));
  const panel = createMemo(() => {
    const tab = tabs().find((tab) => tab.key === activeKey());
    return tab && "latest" in tab ? tab : undefined;
  });
  const frame = createMemo(() => {
    const tab = tabs().find((tab) => tab.key === activeKey());
    return tab && "frame" in tab ? tab.frame : undefined;
  });
  function isTab(key: string) { return tabs().some((tab) => tab.key === key); }
  function activate(key: string) {
    if (isTab(key)) {
      if (pendingRestore && !tabs().some((tab) => tab.key === key && "captured" in tab)) pendingRestore = { ...pendingRestore, active: key };
      setActiveKey(key);
      persist();
    }
  }
  function restore(saved: SavedAppViews | undefined, deferMissing = false) {
    if (!saved) return;
    selectedScope = chatScope?.();
    const existing = selections();
    const previousActive = activeKey();
    const resolving = pendingRestore === saved;
    const restored: ReturnType<typeof selections> = [];
    for (const entry of saved.tabs) {
      if (restored.some((selection) => selection.tab.key === entry.key)) continue;
      const open = existing.find((selection) => selection.tab.key === entry.key);
      const view = projection().get(entry.key);
      if (open) restored.push(open);
      else if (view) restored.push({ session: sessionId(), tab: view, order: [...view.calls] });
      else if (entry.frame) restored.push({ session: sessionId(), tab: { key: entry.key, frame: { kind: "dashboard", ...entry.frame } }, order: [] });
    }
    pendingRestore = deferMissing && saved.tabs.some((entry) => !restored.some((tab) => tab.tab.key === entry.key))
      ? saved
      : undefined;
    restored.push(...existing.filter((selection) => !restored.some((item) => item.tab.key === selection.tab.key)));
    setSelections(restored);
    const savedActive = restored.find((selection) => selection.tab.key === saved.active)?.tab.key;
    const capturedActive = existing.some(({ tab }) => tab.key === previousActive && "captured" in tab);
    setActiveKey(resolving && savedActive && !capturedActive ? savedActive : existing.length ? previousActive : savedActive ?? restored[0]?.tab.key);
    persist();
  }
  createComputed(() => {
    const views = projection();
    const pending = pendingRestore;
    if (pending && pending.tabs.some((tab) => !untrack(() => isTab(tab.key)) && views.has(tab.key))) {
      untrack(() => restore(pending, true));
    }
  });
  return {
    isLiveDuplicate(id: string) { return historyIds().has(id); },
    fileOf(id: string, capturedKey?: string) {
      if (capturedKey) {
        const tab = tabs().find((tab) => tab.key === capturedKey);
        return tab && "captured" in tab && tab.captured.toolCallId === id && tab.captured.kind === "file" ? tab.captured : undefined;
      }
      return source().find((call) => call.id === id && call.result?.view?.file)?.result?.view?.file
        ?? [...shown().values()].find((call) => call.id === id)?.result?.view?.file
        ?? tabs().flatMap((tab) => "calls" in tab ? tab.calls : []).find((call) => call.id === id)?.result?.view?.file;
    },
    shownFileOf(key: string) { return shown().get(key)?.result?.view?.file; },
    shownCallOf(key: string) { return shown().get(key)?.id; },
    reportShown(key: string, id: string | undefined) {
      const tab = tabs().find((tab) => tab.key === key);
      const call = projection().get(key)?.calls.find((call) => call.id === id)
        ?? (tab && "calls" in tab ? tab.calls.find((call) => call.id === id) : undefined);
      setShown((current) => {
        const next = new Map(current);
        if (call) next.set(key, call);
        else if (current.get(key)?.id !== id) next.delete(key);
        return next;
      });
    },
    hidesFileCard(fileId: string) { return [...shown().values()].some((call) => call.result?.view?.file?.fileId === fileId); },
    panel,
    frame,
    tabs,
    activeKey,
    activate,
    isTab,
    /** The query that the user chose for this remote dashboard tab, also once a captured result shows it. */
    queryOf(key: string) { return selections().find((selection) => selection.session === sessionId() && selection.tab.key === key)?.query; },
    restore,
    move(key: string, index: number) {
      setSelections((current) => {
        const from = current.findIndex((selection) => selection.tab.key === key);
        if (from < 0) return current;
        const next = [...current];
        const [selection] = next.splice(from, 1);
        next.splice(Math.max(0, Math.min(index, next.length)), 0, selection);
        return next;
      });
      persist();
    },
    closeTab(key: string) {
      const index = tabs().findIndex((tab) => tab.key === key);
      if (index < 0) return;
      if (pendingRestore) {
        pendingRestore = {
          tabs: pendingRestore.tabs.filter((tab) => tab.key !== key),
          active: pendingRestore.active === key ? undefined : pendingRestore.active,
        };
      }
      const remaining = selections().filter((selection) => selection.tab.key !== key);
      setSelections(remaining);
      if (activeKey() === key) setActiveKey(remaining[index]?.tab.key ?? remaining[index - 1]?.tab.key);
      persist();
    },
    openCaptured(captured: AgentArtifact) {
      selectedScope = chatScope?.();
      const key = `captured\n${captured.recordId}`;
      if (!isTab(key)) setSelections((current) => [...current, { session: sessionId(), tab: { key, captured }, order: [] }]);
      activate(key);
    },
    openFrame(frame: DashboardFrame) {
      selectedScope = chatScope?.();
      const key = dashboardKey(frame.id, frame.gateway);
      if (!isTab(key)) setSelections((current) => [...current, { session: sessionId(), tab: { key, frame }, order: [] }]);
      // An explicit query on a remote dashboard that is already open replaces its query, so the host prepares a fresh view.
      // An omitted query keeps the selected one. A local dashboard has no query.
      else if (frame.gateway && frame.query !== undefined) {
        setSelections((current) => current.map((selection) => selection.tab.key !== key ? selection
          : "frame" in selection.tab ? { ...selection, query: frame.query, tab: { key, frame: { ...selection.tab.frame, query: frame.query } } }
          : { ...selection, query: frame.query }));
      }
      activate(key);
    },
    /** Whether `open` shows this view now: it is a tab already, or the conversation holds a result for it. */
    canOpen(key: string) { return isTab(key) || projection().has(key); },
    open(key: string) {
      if (isTab(key)) {
        selectedScope = chatScope?.();
        activate(key);
        return;
      }
      const view = projection().get(key);
      if (view) {
        selectedScope = chatScope?.();
        setSelections((current) => [...current, { session: sessionId(), tab: view, order: [...view.calls] }]);
        activate(key);
      }
    },
    close,
    viewOf,
    roleOf(id: string): "host" | "link" | "panel-card" | "none" {
      const view = viewOf(id);
      return !view ? "none" : view.host.id === id ? isTab(view.key) ? "panel-card" : "host" : "link";
    },
  };
}
