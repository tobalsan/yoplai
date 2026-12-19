import { batch, createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, onMount, Show, type Accessor, type JSX } from "solid-js";
import { createDiscardPrompt } from "../agent-management/discard";
import { Icon } from "./Icon";
import { Tooltip } from "./Tooltip";

export type PanelDefinition = {
  id: string;
  label: string;
  title: () => JSX.Element;
  icon: () => JSX.Element;
  leading?: boolean;
  warningLabel?: () => string | undefined;
  detail?: () => string | undefined;
  attention?: () => string | undefined;
  dirty?: () => boolean;
  busy?: () => boolean;
  onOpen?: () => void;
  /** Keep this panel alongside view tabs in the desktop chat stage. */
  homeTab?: boolean;
  content: () => JSX.Element;
};

const lastUsedPanels = new Map<string, string>();

export function createPanelHost(panels: Accessor<readonly PanelDefinition[]>, sessionKey?: string) {
  const [activeId, setActiveId] = createSignal<string>();
  let opener: HTMLElement | undefined;
  let lastId = sessionKey ? lastUsedPanels.get(sessionKey) : undefined;
  const active = createMemo(() => panels().find((panel) => panel.id === activeId()));
  const dirty = () => !!active()?.dirty?.();
  const busy = () => !!active()?.busy?.();
  const discard = createDiscardPrompt(dirty, "Discard unsaved changes?");
  createEffect(() => { if (!active()) setActiveId(undefined); });

  function open(id: string, trigger?: HTMLElement) {
    if (busy() || activeId() === id || !panels().some((panel) => panel.id === id)) return;
    discard.request(() => {
      const panel = panels().find((entry) => entry.id === id);
      if (!panel) return;
      opener = trigger ?? opener;
      lastId = id;
      if (sessionKey) lastUsedPanels.set(sessionKey, id);
      setActiveId(id);
      panel.onOpen?.();
    });
  }
  function close(then?: () => void) {
    if (busy()) return;
    discard.request(() => batch(() => { setActiveId(undefined); then?.(); }));
  }
  function dismissOverlayAt(event: MouseEvent, dismiss: () => void) {
    // The form is portalled over the controls. Route a press on a panel control
    // through its normal guarded action, while keeping the rest of the app modal.
    for (const element of document.elementsFromPoint(event.clientX, event.clientY)) {
      const control = element.closest<HTMLButtonElement>(".panel-tool-button, .panel-surface-header button");
      if (control) {
        control.click();
        return;
      }
    }
    discard.request(dismiss);
  }
  function toggleLast(trigger?: HTMLElement) {
    if (active()) close();
    else {
      const next = panels().find((panel) => panel.id === lastId) ?? panels()[0];
      if (next) open(next.id, trigger);
    }
  }
  onMount(() => {
    const keydown = (event: KeyboardEvent) => {
      if (!panels().length || event.defaultPrevented || event.isComposing || event.repeat ||
          event.altKey || event.shiftKey || !(event.metaKey || event.ctrlKey) || event.key !== ".") return;
      if (event.target instanceof Element && event.target.closest('dialog[open], [role="alertdialog"]')) return;
      event.preventDefault();
      if (!discard.pending()) toggleLast(document.activeElement instanceof HTMLElement ? document.activeElement : undefined);
    };
    window.addEventListener("keydown", keydown);
    onCleanup(() => window.removeEventListener("keydown", keydown));
  });

  return {
    panels, active, dirty, busy, open, close, toggleLast, dismissOverlayAt, Dialog: discard.Dialog,
    isOpen: (id: string) => active()?.id === id,
    toggle: (id: string, trigger?: HTMLElement) => active()?.id === id ? close() : open(id, trigger),
    closeFromSurface: () => close(() => { if (opener?.isConnected) opener.focus(); }),
    anyAttention: () => panels().some((panel) => !!panel.attention?.()),
  };
}

type PanelHost = ReturnType<typeof createPanelHost>;
const attentionLabel = (label: string, attention: boolean) => attention ? label + ", needs attention" : label;

export function PanelButtons(props: { host: PanelHost; phone?: boolean; leading?: boolean }) {
  return <Show when={props.phone} fallback={
    <For each={props.host.panels().filter((panel) => !!panel.leading === !!props.leading)}>{(panel) => <Tooltip label={panel.label} detail={panel.detail?.()} warning={panel.attention?.()} placement="bottom">
      <button type="button" class="chat-toolbar-button panel-tool-button"
        classList={{ "panel-tool-leading": panel.leading, "panel-tool-warning": !!panel.warningLabel?.() }}
        aria-label={attentionLabel([panel.label, panel.warningLabel?.()].filter(Boolean).join(", "), !!panel.attention?.())} aria-pressed={props.host.isOpen(panel.id)}
        onClick={(event) => props.host.toggle(panel.id, event.currentTarget)}>
        {panel.icon()}
        <Show when={panel.warningLabel?.()}>{(label) => <span>{label()}</span>}</Show>
        <Show when={panel.attention?.()}><span class="panel-attention" aria-hidden="true" /></Show>
      </button>
    </Tooltip>}</For>
  }>
    <Show when={props.host.panels().length}>
      <button type="button" class="chat-toolbar-button panel-tool-button" aria-label={attentionLabel("Agent tools", props.host.anyAttention())}
        aria-pressed={!!props.host.active()} onClick={(event) => props.host.toggleLast(event.currentTarget)}>
        <Icon name="panel-right" aria-hidden="true" />
        <Show when={props.host.anyAttention()}><span class="panel-attention" aria-hidden="true" /></Show>
      </button>
    </Show>
  </Show>;
}

export function PanelSurface(props: { host: PanelHost; phone: boolean }) {
  const id = createUniqueId();
  return <Show when={props.host.active()}>{(panel) =>
    <section class="panel-surface" aria-label={panel().label} onKeyDown={(event) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      props.host.closeFromSurface();
    }}>
      <header class="panel-surface-header">
        <Show when={props.phone} fallback={<h2>{panel().title()}</h2>}>
          <div class="panel-surface-tabs" role="tablist" aria-label="Agent tools" onKeyDown={(event) => {
            const tabs = props.host.panels();
            const index = tabs.findIndex((tab) => tab.id === panel().id);
            const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
              : event.key === "ArrowRight" ? (index + 1) % tabs.length
              : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length : -1;
            if (next < 0) return;
            event.preventDefault();
            props.host.open(tabs[next].id);
            if (props.host.isOpen(tabs[next].id)) document.getElementById(id + "-" + tabs[next].id)?.focus();
          }}>
            <For each={props.host.panels()}>{(tab) => <button type="button" role="tab"
              id={id + "-" + tab.id} aria-controls={tab.id === panel().id ? id : undefined}
              aria-selected={tab.id === panel().id} tabIndex={tab.id === panel().id ? 0 : -1}
              onClick={() => props.host.open(tab.id)}>{tab.label}</button>}</For>
          </div>
        </Show>
        <button type="button" class="chat-toolbar-button" aria-label="Close panel" onClick={props.host.closeFromSurface}>
          <Icon name="x" aria-hidden="true" />
        </button>
      </header>
      <div class="panel-surface-body" classList={{ "panel-surface-home-body": panel().homeTab }} id={id} role={props.phone ? "tabpanel" : undefined}
        aria-labelledby={props.phone ? id + "-" + panel().id : undefined}><Show when={panel()} keyed>{(active) => active.content()}</Show></div>
    </section>
  }</Show>;
}
