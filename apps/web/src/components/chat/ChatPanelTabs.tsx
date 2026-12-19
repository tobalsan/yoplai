import { Icon } from "../ui/Icon";
import { createMemo, createSignal, createUniqueId, For, Show, type JSX } from "solid-js";
import type { PanelDefinition } from "../ui/PanelHost";
import type { AgentArtifact } from "../../api/artifacts";
import { artifactIcon } from "./ArtifactRow";
import { CapturedArtifactTab } from "./CapturedArtifactTab";
import { getFileIcon } from "../../lib/attachments";
import type { AppViews } from "./appViews";
import { McpAppView } from "./McpAppView";
import { CapturedFrameView, FrameView } from "./FrameView";
import { isExtensionFrameView } from "./chat-history";

const HOME_KEY = "panel-home";

export function ChatPanelTabs(props: {
  appViews: AppViews;
  agentId: string;
  agentName?: string;
  onShowInChat?: (item: AgentArtifact) => void;
  home?: PanelDefinition;
  homeSelected?: boolean;
  onSelectHome?: (selected: boolean) => void;
  onCloseHome?: () => void;
  gateway?: string;
  gatewayPending?: boolean;
  sessionId: string | null | undefined;
  onUserMessage: (key: string, text: string) => Promise<void>;
}) {
  const id = createUniqueId();
  const tabId = (key: string) => `${id}-tab-${encodeURIComponent(key)}`;
  const panelId = (key: string) => `${id}-panel-${encodeURIComponent(key)}`;
  const tab = (key: string) => props.appViews.tabs().find((item) => item.key === key);
  const view = (key: string) => {
    const current = tab(key);
    return current && "latest" in current ? current : undefined;
  };
  const frame = (key: string) => {
    const current = tab(key);
    return current && "frame" in current ? current.frame : undefined;
  };
  const captured = (key: string) => {
    const current = tab(key);
    return current && "captured" in current ? current.captured : undefined;
  };
  const file = (key: string) => props.appViews.shownFileOf(key) ?? view(key)?.latest.result?.view?.file;
  const dashboard = (key: string) => !!frame(key) || view(key)?.latest.result?.view?.resourceUri === "ui://yoplai/dashboard";
  const extensionFrame = (key: string) => isExtensionFrameView(view(key)?.latest.result?.view);
  const title = (key: string) => {
    const latest = view(key)?.latest.result?.view;
    return captured(key)?.title ?? frame(key)?.title ?? latest?.title ?? latest?.file?.title ?? latest?.file?.filename ?? file(key)?.title ?? file(key)?.filename ?? (dashboard(key) ? "Dashboard" : latest?.server ?? "View");
  };
  // Tab buttons can move. Mounted iframe panels must never move with them.
  const mountedKeys = createMemo<string[]>((previous = []) => {
    const keys = props.appViews.tabs().map((item) => item.key);
    return [...previous.filter((key) => keys.includes(key)), ...keys.filter((key) => !previous.includes(key))];
  }, [], { equals: (a, b) => a.length === b.length && a.every((key, index) => key === b[index]) });
  const keys = createMemo(() => props.appViews.tabs().map((item) => item.key));
  const { activeKey, activate } = props.appViews;
  const strip = () => !!props.home && keys().length > 0 || keys().length > 1 || keys().some(captured);
  const showingHome = () => !!props.home && (props.homeSelected || !keys().length);
  const selected = (key: string) => !showingHome() && activeKey() === key;
  function select(key: string) {
    props.onSelectHome?.(key === HOME_KEY);
    if (key !== HOME_KEY) activate(key);
  }
  const closeHome = () => <button type="button" class="chat-toolbar-button artifact-close-panel" aria-label="Close panel" onClick={props.onCloseHome}>
    <Icon name="x" aria-hidden="true" />
  </button>;
  const [dragged, setDragged] = createSignal<string>();
  const [dropIndex, setDropIndex] = createSignal<number>();
  function endDrag() { setDragged(undefined); setDropIndex(undefined); }
  function drop(event: DragEvent) {
    const key = dragged();
    const index = dropIndex();
    if (!key || index === undefined || event.dataTransfer?.getData("application/x-mage-panel-tab") !== key) return;
    event.preventDefault();
    props.appViews.move(key, index - Number(keys().indexOf(key) < index));
    endDrag();
  }
  function keyDown(event: KeyboardEvent, key: string) {
    const direction = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (direction && event.ctrlKey && event.shiftKey) {
      event.preventDefault();
      if (key === HOME_KEY) return;
      props.appViews.move(key, keys().indexOf(key) + direction);
      queueMicrotask(() => document.getElementById(tabId(key))?.focus());
      return;
    }
    if (event.ctrlKey || event.altKey || event.metaKey || (!direction && event.key !== "Home" && event.key !== "End")) return;
    event.preventDefault();
    const order = props.home ? [HOME_KEY, ...keys()] : keys();
    const next = event.key === "Home" ? 0 : event.key === "End" ? order.length - 1 : (order.indexOf(key) + direction + order.length) % order.length;
    const target = order[next];
    select(target);
    document.getElementById(tabId(target))?.focus();
  }
  function close(key: string) {
    props.appViews.closeTab(key);
    if (!keys().length) props.onSelectHome?.(true);
    queueMicrotask(() => {
      const active = activeKey();
      if (showingHome()) document.getElementById(strip() ? tabId(HOME_KEY) : panelId(HOME_KEY))?.focus();
      else if (active) document.getElementById(strip() ? tabId(active) : panelId(active))?.focus();
    });
  }
  return <>
    <Show when={strip()} fallback={
      <Show when={props.home}>{(home) => <header class="panel-surface-header"><h2>{home().title()}</h2>{closeHome()}</header>}</Show>
    }>
      <div class="chat-panel-tab-bar" classList={{ "chat-panel-tab-bar-home": !!props.home }}>
      <div class="chat-panel-tabs" role="tablist" aria-label="Side panel views" onDrop={drop} onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropIndex(undefined); }}>
        <Show when={props.home}>{(home) => <div class="chat-panel-tab chat-panel-home-tab" role="presentation">
          <button type="button" role="tab" id={tabId(HOME_KEY)} aria-controls={panelId(HOME_KEY)}
            aria-selected={showingHome()} tabIndex={showingHome() ? 0 : -1}
            onClick={() => select(HOME_KEY)} onKeyDown={(event) => keyDown(event, HOME_KEY)}>
            {home().icon()}{home().label}
          </button>
        </div>}</Show>
        <For each={keys()}>{(key) => <div class="chat-panel-tab" role="presentation" classList={{ "chat-panel-drop-before": dropIndex() === keys().indexOf(key), "chat-panel-drop-after": dropIndex() === keys().length && keys().at(-1) === key }}>
          <button type="button" role="tab" id={tabId(key)} aria-controls={panelId(key)} aria-selected={selected(key)} aria-label={title(key)} title={title(key)} tabIndex={selected(key) ? 0 : -1} onClick={() => select(key)} onKeyDown={(event) => keyDown(event, key)} draggable={true}
            onDragStart={(event) => { setDragged(key); event.dataTransfer!.effectAllowed = "move"; event.dataTransfer!.setData("application/x-mage-panel-tab", key); }}
            onDragEnd={endDrag}
            onDragOver={(event) => { if (!dragged()) return; event.preventDefault(); event.dataTransfer!.dropEffect = "move"; const rect = event.currentTarget.getBoundingClientRect(); setDropIndex(keys().indexOf(key) + (event.clientX >= rect.left + rect.width / 2 ? 1 : 0)); }}>
            <Show when={captured(key)} fallback={
            <Show when={file(key)} fallback={<Icon name={dashboard(key) ? "columns-2" : "app-window"} aria-hidden="true" />}>
              <span class="file-icon" aria-hidden="true">{getFileIcon(file(key)!.mimeType)}</span>
            </Show>}>{(item) => <Icon name={artifactIcon(item())} aria-hidden="true" />}</Show>
            <span class="chat-panel-tab-title">{title(key)}</span>
          </button>
          <button type="button" class="chat-panel-tab-close" aria-label={`Close ${title(key)}`} title={`Close ${title(key)}`} onClick={() => close(key)}><Icon name="x" aria-hidden="true" /></button>
        </div>}</For>
      </div>
      <Show when={props.home}>{closeHome()}</Show>
      </div>
    </Show>
    {/* A stable parent: the tablist appearing beside loose panels made Solid re-insert (and reload) the first panel. */}
    <div class="chat-panel-tabpanels">
      <Show when={props.home} keyed>{(home) => {
        const content: JSX.Element = home.content();
        return <div class="chat-panel-tabpanel panel-surface" id={panelId(HOME_KEY)}
          role={strip() ? "tabpanel" : "region"} aria-labelledby={strip() ? tabId(HOME_KEY) : undefined}
          aria-label={strip() ? undefined : home.label} hidden={!showingHome()} tabIndex={-1}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            props.onCloseHome?.();
          }}>{content}</div>;
      }}</Show>
      <For each={mountedKeys()}>{(key) => <div class="chat-panel-tabpanel" role="tabpanel" id={panelId(key)} aria-labelledby={strip() ? tabId(key) : undefined} aria-label={strip() ? undefined : title(key)} hidden={!selected(key)} tabIndex={-1}>
        <Show when={captured(key)} keyed fallback={
        <Show when={frame(key)} fallback={
          <Show when={props.sessionId} fallback={<p role="status">{props.sessionId === null ? "View unavailable" : "Loading view…"}</p>}>
          <Show when={dashboard(key) || extensionFrame(key)} fallback={
            <McpAppView agentId={props.agentId} sessionId={props.sessionId!} viewKey={key} callId={() => view(key)!.latest.id} startCallId={props.appViews.shownCallOf(key)} text={view(key)?.latest.text ?? ""} mode="panel" fileOf={props.appViews.fileOf} onShown={(callId) => props.appViews.reportShown(key, callId)} onDisplayMode={(mode) => { if (mode === "inline") close(key); }} onUserMessage={(text) => props.onUserMessage(key, text)} />
          }>
            <CapturedFrameView kind={extensionFrame(key) ? "extension" : "dashboard"} agentId={props.agentId} gateway={props.gateway} query={props.appViews.queryOf(key)} gatewayPending={props.gatewayPending} sessionId={props.sessionId!} callId={() => view(key)!.latest.id} startCallId={props.appViews.shownCallOf(key)} mode="panel" onCollapse={() => close(key)} onShown={(callId) => props.appViews.reportShown(key, callId)} />
          </Show>
          </Show>
        }>{(target) => <FrameView target={target()} mode="panel" onCollapse={() => close(key)} />}</Show>}>
          {(item) => <CapturedArtifactTab item={item} viewKey={key} agentId={props.agentId} agentName={props.agentName ?? "the agent"}
            currentSession={props.sessionId} fileOf={() => props.appViews.fileOf(item.toolCallId, key)} onShowInChat={() => props.onShowInChat?.(item)} onUserMessage={(text) => props.onUserMessage(key, text)} />}
        </Show>
      </div>}</For>
    </div>
  </>;
}
