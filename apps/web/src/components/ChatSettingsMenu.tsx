import { Tooltip } from "./ui/Tooltip";
import { Icon } from "./ui/Icon";
import { A, useLocation } from "@solidjs/router";
import { Show, createEffect, createResource, createSignal, on, onCleanup, type Accessor, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { fetchMainAgentOptions, fetchMainAgentPreference } from "../api/main-agent";
import { chatShare } from "../api/chat-shares";
import type { Agent } from "../api/types";
import { capabilities } from "../lib/capabilities";
import { notificationSoundEnabled, toggleNotificationSound } from "../lib/chat-notifications";
import { showToast } from "../lib/toast";
import { MainAgentPicker } from "./MainAgentPicker";

export function ChatSettingsMenu(props: {
  agentId: string;
  settingsAgentId?: string | null;
  showSchedules?: boolean;
  sessionId?: string | null;
  projectId?: string;
  projectName?: string;
  onNewChat?: () => void;
  phoneTools?: (close: () => void) => JSX.Element;
  phoneDevice?: (open: Accessor<boolean>) => JSX.Element;
  deviceOpenRequest?: number;
  triggerRef?: (element: HTMLButtonElement) => void;
  beforePick?: (proceed: () => void) => void;
  onPick: (agentId: string) => void;
}) {
  const location = useLocation();
  const [open, setOpen] = createSignal(false);
  const [preference, { mutate: setPreference }] = createResource(() => !props.projectId && props.agentId, () => fetchMainAgentPreference().catch(() => null));
  const currentPreference = () => preference.state === "ready" || preference.state === "refreshing" ? preference.latest : undefined;
  const isMain = () => currentPreference()?.accessible === true && currentPreference()?.mainAgentId === props.agentId;
  const [agents, setAgents] = createSignal<Agent[] | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [sharing, setSharing] = createSignal(false);
  const canShare = () => capabilities.multiUser && !!props.sessionId;
  const scope = () => `${props.agentId}\n${props.sessionId ?? ""}`;
  const [share, { mutate: setShare }] = createResource(
    () => open() && canShare() ? scope() : null,
    () => chatShare(props.agentId, props.sessionId!).catch((error: unknown) => {
      showToast(error instanceof Error ? error.message : "Could not load sharing. Try again.", "error");
      return null;
    })
  );
  // Reading a pending resource directly would replace the chat with its Suspense fallback.
  const currentShare = () => share.state === "ready" || share.state === "refreshing" ? share.latest : undefined;
  let root: HTMLDivElement | undefined;
  let button: HTMLButtonElement | undefined;
  let menu: HTMLDivElement | undefined;
  const shareAction = async (revoke: boolean) => {
    if (sharing() || !props.sessionId) return;
    const currentScope = scope();
    setSharing(true);
    try {
      const result = !revoke && currentShare()?.token ? currentShare() : await chatShare(props.agentId, props.sessionId, revoke ? "DELETE" : "PUT");
      if (currentScope !== scope()) return;
      if (!result) throw new Error("This chat is not available for sharing.");
      setShare(result);
      if (revoke) showToast("Share link revoked", "success");
      else {
        const base = import.meta.env.BASE_URL.replace(/\/+$/, "");
        await navigator.clipboard.writeText(`${window.location.origin}${base}/shared/${result.token}`);
        showToast("Share link copied", "success");
      }
      setOpen(false);
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Could not change sharing. Try again.", "error");
    } finally {
      setSharing(false);
    }
  };
  const close = () => { setOpen(false); button?.focus(); };
  const enabledItems = () => [...(menu?.querySelectorAll<HTMLElement>(
    '[role^="menuitem"]:not(:disabled), .device-control-button:not(:disabled)'
  ) ?? [])];
  createEffect(on(() => props.deviceOpenRequest, () => {
    if (props.phoneTools) setOpen(true);
  }, { defer: true }));
  const openPicker = async () => {
    if (loading()) return;
    setLoading(true);
    try {
      const options = await fetchMainAgentOptions();
      setPreference(options.preference);
      if (options.agents.length) { setAgents(options.agents); setOpen(false); }
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Could not load agents. Try again.", "error");
    } finally {
      setLoading(false);
    }
  };
  createEffect(() => {
    if (!open()) return;
    const outside = (event: MouseEvent) => { if (!root?.contains(event.target as Node)) setOpen(false); };
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopImmediatePropagation(); close(); }
      if (event.key === "Tab" && !menu?.querySelector(".device-control")) setOpen(false);
    };
    const focusOutside = (event: FocusEvent) => { if (!root?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("focusin", focusOutside);
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", keydown, true);
    onCleanup(() => {
      document.removeEventListener("focusin", focusOutside);
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", keydown, true);
    });
  });
  const menuKeydown = (event: KeyboardEvent) => {
    if (event.target instanceof Element && event.target.closest(".device-panel")) return;
    const items = enabledItems();
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      items[event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + (event.key === "ArrowUp" ? -1 : 1) + items.length) % items.length]?.focus();
    }
  };
  return <>
    <div ref={root} class="chat-settings">
      <Tooltip label="More" disabled={open}>
        <button ref={(element) => { button = element; props.triggerRef?.(element); }} type="button" class="chat-toolbar-button" aria-label="More" aria-haspopup="menu" aria-expanded={open()} onClick={() => setOpen(!open())} onKeyDown={(event) => {
          if (event.key === "ArrowDown" || (!open() && (event.key === "Enter" || event.key === " "))) {
            event.preventDefault();
            setOpen(true);
            enabledItems()[0]?.focus();
          }
        }}><Icon name="ellipsis" /></button>
      </Tooltip>
      <div ref={menu} class="chat-settings-menu" role="menu" hidden={!open()} onKeyDown={menuKeydown}>
        <Show when={props.phoneTools}>
          {(tools) => <>
            {tools()(close)}
            <hr role="separator" />
            {props.phoneDevice?.(open)}
          </>}
        </Show>
        <Show when={props.onNewChat}>
          {(start) => <>
            <button type="button" role="menuitem" onClick={() => { close(); start()(); }}>
              <Icon name="plus" />New chat
            </button>
            <hr role="separator" />
          </>}
        </Show>
        <Show when={!props.projectId && !isMain()}>
          <button type="button" role="menuitem" disabled={loading()} onClick={() => void openPicker()}><Icon name="star" />Set as default agent</button>
        </Show>
        <Show when={canShare()}>
          <button type="button" role="menuitem" disabled={sharing() || share.loading || !currentShare()} onClick={() => void shareAction(false)}><Icon name="link" aria-hidden="true" />{currentShare()?.shared ? "Copy link" : "Share link"}</button>
          <Show when={currentShare()?.shared}><button type="button" role="menuitem" disabled={sharing() || share.loading} onClick={() => void shareAction(true)}><Icon name="link-broken" aria-hidden="true" />Revoke link</button></Show>
        </Show>
        <Tooltip label="Reply sound" detail="A sound plays when an agent finishes a reply." disabled={() => !open()}>
          <button type="button" role="menuitemcheckbox" aria-checked={notificationSoundEnabled()} onClick={toggleNotificationSound}>
            <Icon name={notificationSoundEnabled() ? "bell" : "bell-off"} />Reply sound
            <Show when={notificationSoundEnabled()}><Icon name="check" class="chat-settings-check" /></Show>
          </button>
        </Tooltip>
        <Show when={props.projectName || props.settingsAgentId}>
          <hr role="separator" />
        </Show>
        <Show when={props.projectId && props.projectName}>{(name) =>
          <A role="menuitem" href={`/p/${props.projectId}`} onClick={() => setOpen(false)}>
            <Icon name="folder" /><span class="chat-settings-project">{name()}</span>
          </A>
        }</Show>
        <Show when={props.settingsAgentId}>{(id) => {
          const edit = () => `/agents/${encodeURIComponent(id())}/edit`;
          const backState = () => ({ backTo: location.pathname + location.search });
          return <>
            <A role="menuitem" href={edit()} state={backState()} onClick={() => setOpen(false)}>
              <Icon name="settings" aria-hidden="true" />Edit agent
            </A>
            <Show when={props.showSchedules}>
              <A role="menuitem" href={edit() + "?tab=schedules"} state={backState()} onClick={() => setOpen(false)}>
                <Icon name="calendar-clock" aria-hidden="true" />Extensions and schedules
              </A>
            </Show>
          </>;
        }}</Show>
      </div>
    </div>
    <Show when={agents()}>{(choices) => <Portal>
      <MainAgentPicker beforePick={props.beforePick} agents={choices()} initialAgentId={props.agentId} recordDismissal={false} onClose={() => { setAgents(null); button?.focus(); }} onPick={(agent) => {
        setPreference({ mainAgentId: agent.id, accessible: true, pickerDismissedAt: null });
        setAgents(null);
        props.onPick(agent.id);
      }} />
    </Portal>}</Show>
    <style>{`
      .chat-settings { position: relative; }
      .chat-settings-menu {
        position: absolute;
        inset-inline-end: 0;
        top: calc(100% + 5px);
        z-index: 30;
        min-width: 232px;
        max-width: calc(100vw - 16px);
        max-height: calc(100dvh - 56px);
        overflow-y: auto;
        overscroll-behavior: contain;
        padding: 5px;
        border-radius: var(--r-lg);
        background: var(--raised);
        box-shadow: inset 0 0 0 1px var(--line), var(--elev-3);
        -webkit-app-region: no-drag;
      }
      .chat-settings-menu > :is(button, a) {
        display: flex;
        align-items: center;
        gap: 10px;
        width: 100%;
        height: 34px;
        padding: 0 10px;
        border: 0;
        border-radius: var(--r-md);
        background: transparent;
        color: var(--ink);
        font: 400 14px/20px var(--font);
        text-decoration: none;
        text-align: left;
        white-space: nowrap;
        cursor: pointer;
      }
      .chat-settings-menu > :is(button, a):hover { background: var(--hover); }
      .chat-settings-menu > :is(button, a):focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
      .chat-settings-menu hr { border: 0; height: 1px; background: var(--line); margin: 5px 4px; }
      .chat-settings-menu .device-panel {
        position: static;
        width: 100%;
        margin-block: 4px;
        box-shadow: none;
      }
      .chat-settings-menu > .device-control { padding-inline: 5px; }
      .chat-settings-menu > .device-control > button { width: 100%; text-align: start; }
      .chat-settings-menu svg { flex: 0 0 16px; width: 16px; color: var(--ink-muted); }
      .chat-settings-menu > :disabled { opacity: .5; cursor: wait; }
      .chat-settings-menu .chat-settings-check { margin-inline-start: auto; }
      .chat-settings-project { overflow: hidden; text-overflow: ellipsis; }
    `}</style>
  </>;
}
