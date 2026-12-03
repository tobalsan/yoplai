import { Show, batch, createEffect, createSignal, createUniqueId, on, onCleanup, onMount } from "solid-js";
import { useLocation } from "@solidjs/router";
import type { Accessor, JSX } from "solid-js";
import { PageToolbarSlot } from "./PageToolbar";
import { Dynamic } from "solid-js/web";
import { NavRail } from "./NavRail";
import { sectionSidebars } from "./SectionSidebars";
import { sectionForPath } from "../lib/sections";
import { stripBase } from "../lib/path";
import {
  sidebarCollapsed,
  setSidebarCollapsedPersistent,
  setSidebarToggleable,
  sidebarToggleable,
  toggleSidebarCollapsed,
  zenMode,
} from "../lib/layout";

export function LeftNavShell(props: { children?: JSX.Element; pendingLocation?: Accessor<Pick<Location, "pathname" | "search"> | undefined> }) {
  const location = useLocation();
  const [isMobile, setIsMobile] = createSignal(false);
  const [retainDrawer, setRetainDrawer] = createSignal(false);
  let main!: HTMLDivElement;

  // The section decides which sidebar the host shows. A section without one gets a full-width page.
  const section = () => sectionForPath(stripBase((props.pendingLocation?.() ?? location).pathname));
  const sidebar = () => sectionSidebars[section().id];
  // On mobile the toggle always opens the drawer, which holds the rail even when there is no sidebar.
  createEffect(() => setSidebarToggleable(isMobile() || !!sidebar()));
  onCleanup(() => setSidebarToggleable(true));

  onMount(() => {
    const media = window.matchMedia("(max-width: 768px)");
    const update = (matches: boolean) => {
      setIsMobile(matches);
      if (matches) setSidebarCollapsedPersistent(true);
    };
    const handler = (event: MediaQueryListEvent) => update(event.matches);
    update(media.matches);
    if (media.addEventListener) {
      media.addEventListener("change", handler);
      onCleanup(() => media.removeEventListener("change", handler));
    } else if (media.addListener) {
      media.addListener(handler);
      onCleanup(() => media.removeListener(handler));
    }
  });

  const closeDrawer = () => {
    if (isMobile()) setSidebarCollapsedPersistent(true);
  };

  // Peek: on desktop the rail's Chats button shows the agent list as an overlay that slides
  // away when the pointer leaves. With the sidebar docked, it first switches to the hidden
  // (auto-collapse) mode and turns the docked list into the overlay in place.
  const slotId = createUniqueId();
  let slot: HTMLDivElement | undefined;
  let chatsButton: HTMLButtonElement | undefined;
  const [peekOpen, setPeekOpen] = createSignal(false);
  const [peekClosing, setPeekClosing] = createSignal(false);
  const [instantDock, setInstantDock] = createSignal(false);
  const [peekInPlace, setPeekInPlace] = createSignal(false);
  // Click-to-peek is kept for Chats until the hover peek replaces it. Other sections link to Chats.
  const peekAvailable = () => !isMobile() && section().id === "chats";
  const peekEnabled = () => peekAvailable() && sidebarCollapsed();
  const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let closingTimer: ReturnType<typeof setTimeout> | undefined;
  let pointerInside = false;

  // Menus are portalled to <body>, so they count as part of the hover/focus zone.
  const inZone = (target: EventTarget | null) =>
    target instanceof Node && (
      !!chatsButton?.contains(target) || !!slot?.contains(target) ||
      (target instanceof Element && !!target.closest(".session-menu"))
    );
  // The user is mid-task inside the list: an open menu, dialog, inline rename, delete confirm or drag.
  const peekBusy = () =>
    !!document.querySelector(".session-menu, .durable-agent-drag-card") ||
    !!slot?.querySelector(".ui-modal-overlay, [role='dialog'], [role='alertdialog'], .durable-agent-confirm") ||
    (document.activeElement instanceof HTMLInputElement && !!slot?.contains(document.activeElement));

  function closePeek(restoreFocus = false) {
    clearTimeout(closeTimer);
    pointerInside = false;
    if (!peekOpen()) return;
    setPeekOpen(false);
    if (restoreFocus) chatsButton?.focus();
    if (!sidebarCollapsed() || reducedMotion()) return;
    setPeekClosing(true);
    clearTimeout(closingTimer);
    closingTimer = setTimeout(() => setPeekClosing(false), 100);
  }

  function scheduleClose() {
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => (peekBusy() ? scheduleClose() : closePeek()), 250);
  }

  function openPeek(viaKeyboard: boolean, inPlace = false) {
    clearTimeout(closingTimer);
    setPeekInPlace(inPlace);
    setPeekClosing(false);
    setPeekOpen(true);
    // A click leaves the pointer on the Chats button, which is already part of the zone.
    pointerInside = !viaKeyboard;
    if (!viaKeyboard) return;
    queueMicrotask(() => {
      const target = slot?.querySelector<HTMLElement>(".session-row.active") ??
        slot?.querySelector<HTMLElement>(".sessions-list :is(a[href], button:not(:disabled))");
      target?.focus({ preventScroll: true });
    });
  }

  createEffect(on(peekOpen, (open) => {
    if (!open) return;
    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      if (inZone(event.target)) {
        pointerInside = true;
        clearTimeout(closeTimer);
      } else if (pointerInside) {
        pointerInside = false;
        scheduleClose();
      }
    };
    const onPointerOut = (event: PointerEvent) => {
      // Leaving the window entirely.
      if (event.pointerType !== "touch" && !event.relatedTarget && pointerInside) {
        pointerInside = false;
        scheduleClose();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!inZone(event.target) && !peekBusy()) closePeek();
    };
    const onFocusIn = (event: FocusEvent) => {
      if (!inZone(event.target) && !peekBusy()) closePeek();
    };
    // Capture phase: runs before list menus/dialogs handle Escape, so an open menu wins.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !peekBusy()) closePeek(true);
    };
    document.addEventListener("pointerover", onPointerOver);
    document.addEventListener("pointerout", onPointerOut);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("focusin", onFocusIn);
    window.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => {
      clearTimeout(closeTimer);
      document.removeEventListener("pointerover", onPointerOver);
      document.removeEventListener("pointerout", onPointerOut);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("keydown", onKeyDown, true);
    });
  }));
  // Docking (toolbar or ⌘B) while peeking turns the overlay into the docked sidebar without sliding.
  createEffect(on(peekEnabled, (enabled) => {
    if (enabled) return;
    if (peekOpen()) {
      setInstantDock(true);
      setTimeout(() => setInstantDock(false), 250);
    }
    clearTimeout(closingTimer);
    setPeekOpen(false);
    setPeekClosing(false);
  }, { defer: true }));
  createEffect(on([() => location.pathname, () => location.search], () => closePeek(), { defer: true }));
  onCleanup(() => {
    clearTimeout(closeTimer);
    clearTimeout(closingTimer);
  });

  createEffect(on([() => location.pathname, () => location.search], closeDrawer, { defer: true }));
  createEffect(on(() => location.pathname, () => { main.scrollTop = 0; }, { defer: true }));

  const drawerClosed = () => isMobile() && sidebarCollapsed();
  createEffect(on(drawerClosed, (closed) => {
    if (!closed) {
      setRetainDrawer(isMobile());
      return;
    }
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setRetainDrawer(false);
      return;
    }
    const timer = setTimeout(() => setRetainDrawer(false), 200);
    onCleanup(() => clearTimeout(timer));
  }));

  return <PageToolbarSlot>{(toolbar, toolbarRegistered) => (
    <div class="left-nav-shell">
      <header class="shell-toolbar">
        <Show when={!zenMode()}>
          <button
            class="sidebar-toggle"
            type="button"
            onClick={toggleSidebarCollapsed}
            disabled={!sidebarToggleable()}
            aria-label="Toggle sidebar"
            aria-expanded={!sidebarCollapsed()}
            title={sidebarCollapsed() ? "Expand sidebar" : "Collapse sidebar"}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
              <rect x="3" y="4" width="18" height="16" rx="3" />
              <path d="M9 4v16" />
            </svg>
          </button>
        </Show>
        <div class="shell-toolbar-content">
          {/* The drawer hides the sidebar title on mobile, so a page without a toolbar names its section. */}
          <Show when={isMobile() && !toolbarRegistered() && section().id !== "chats"} fallback={toolbar()}>
            <h1 class="shell-toolbar-title">{section().title}</h1>
          </Show>
        </div>
        <Show when={import.meta.env.VITE_YOPLAI_DEV === "true" || import.meta.env.VITE_AIHUB_DEV === "true"}>
          <span class="shell-dev-badge">DEV</span>
        </Show>
      </header>
      <div class="left-nav-content">
        <Show when={!zenMode()}>
          <div
            class="left-nav-drawer"
            classList={{ "drawer-closed": drawerClosed(), "drawer-rail-only": !sidebar() }}
            inert={drawerClosed()}
            aria-hidden={drawerClosed() || undefined}
            onClick={(event) => {
              if (
                !event.defaultPrevented && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey &&
                event.target instanceof Element && event.target.closest('a[href], [role="menuitem"]')
              ) closeDrawer();
            }}
          >
            <Show when={!drawerClosed() || retainDrawer()}>
              <NavRail pendingLocation={props.pendingLocation} showUnread={!isMobile() && sidebarCollapsed()} peek={{
                get enabled() { return peekAvailable(); },
                get open() { return peekOpen(); },
                controls: slotId,
                toggle: (viaKeyboard) => {
                  if (peekOpen()) return closePeek();
                  if (!sidebarCollapsed()) {
                    // Docked: switch to auto-collapse; the visible list becomes the overlay without sliding.
                    return batch(() => {
                      setSidebarCollapsedPersistent(true);
                      openPeek(viaKeyboard, true);
                    });
                  }
                  openPeek(viaKeyboard);
                },
                ref: (element) => { chatsButton = element; },
              }} />
              <Show when={sidebar()}>{(Sidebar) => (
                <div
                  ref={slot}
                  id={slotId}
                  class="agent-sidebar-slot"
                  classList={{
                    "agent-sidebar-hidden": !isMobile() && sidebarCollapsed(),
                    "agent-sidebar-peek": peekOpen() || peekClosing(),
                    "agent-sidebar-peek-closing": peekClosing(),
                    "agent-sidebar-instant": instantDock(),
                    "agent-sidebar-peek-static": peekInPlace(),
                  }}
                  inert={sidebarCollapsed() && !peekOpen()}
                  aria-hidden={(sidebarCollapsed() && !peekOpen()) || undefined}
                >
                  <Dynamic
                    component={Sidebar()}
                    collapsed={() => sidebarCollapsed() && !peekOpen()}
                    pendingLocation={props.pendingLocation}
                    onSelect={() => {
                      closeDrawer();
                      closePeek();
                    }}
                  />
                </div>
              )}</Show>
            </Show>
          </div>
        </Show>
        <Show when={isMobile() && !sidebarCollapsed() && !zenMode()}>
          <div class="sidebar-scrim" aria-hidden="true" onClick={closeDrawer} />
        </Show>
        <div class="left-nav-main" ref={main}>{props.children}</div>
      </div>
      <style>{`
        .left-nav-shell {
          flex: 1;
          display: flex;
          flex-direction: column;
          min-height: 0;
          width: 100%;
          overscroll-behavior: contain;
        }
        .shell-toolbar {
          position: relative;
          z-index: 45;
          display: flex;
          align-items: center;
          gap: 8px;
          min-height: 48px;
          flex: none;
          padding: 0 10px 0 5px;
          background: var(--bg-base);
          border-bottom: 1px solid var(--border-default);
        }
        .desktop-window .shell-toolbar {
          padding-inline-start: var(--desktop-buttons-width);
          -webkit-app-region: drag;
        }
        .sidebar-toggle {
          width: 40px;
          height: 40px;
          flex: none;
          display: grid;
          place-items: center;
          border: 0;
          border-radius: 8px;
          background: transparent;
          color: var(--text-secondary);
          cursor: pointer;
        }
        .sidebar-toggle:hover:not(:disabled),
        .sidebar-toggle:active:not(:disabled) {
          background: var(--bg-raised);
          color: var(--text-primary);
        }
        .sidebar-toggle:focus-visible {
          outline: 2px solid var(--text-secondary);
          outline-offset: -2px;
        }
        .sidebar-toggle:disabled {
          opacity: .4;
          cursor: default;
        }
        .shell-toolbar-title {
          margin: 0;
          font-size: 15px;
          font-weight: 600;
        }
        .shell-toolbar-content {
          flex: 1;
          min-width: 0;
          container: shell-toolbar / inline-size;
        }
        .shell-dev-badge {
          flex: none;
          padding: 2px 5px;
          border-radius: 4px;
          background: color-mix(in srgb, #f59e0b 22%, var(--bg-base));
          color: var(--text-primary);
          font-size: 10px;
          font-weight: 700;
        }
        .left-nav-content {
          --agent-sidebar-width: 280px;
          display: flex;
          position: relative;
          flex: 1;
          min-height: 0;
        }
        .left-nav-drawer {
          display: flex;
          flex: none;
        }
        .agent-sidebar-slot {
          position: relative;
          z-index: 40;
          flex: none;
          width: var(--agent-sidebar-width);
          overflow: clip;
          transition: width 200ms ease-out;
        }
        .agent-sidebar-slot.agent-sidebar-hidden { width: 0; }
        .agent-sidebar-slot.agent-sidebar-instant { transition: none; }
        .agent-sidebar-slot.agent-sidebar-peek { overflow: visible; }
        .agent-sidebar-peek > .agent-sidebar {
          position: absolute;
          inset: 0 auto 0 0;
          background: var(--bg-base);
          /* Two layers of the theme shadow: a single --shadow-md layer is too faint in light mode to read as floating. */
          box-shadow: 2px 0 6px var(--shadow-md), 12px 0 32px var(--shadow-md);
          animation: agent-sidebar-peek-in 140ms ease-out;
        }
        .agent-sidebar-peek-closing > .agent-sidebar {
          transform: translateX(-100%);
          animation: agent-sidebar-peek-out 100ms ease-in;
        }
        .agent-sidebar-peek-static:not(.agent-sidebar-peek-closing) > .agent-sidebar { animation: none; }
        @keyframes agent-sidebar-peek-in { from { transform: translateX(-100%); } }
        @keyframes agent-sidebar-peek-out { from { transform: none; } }
        .left-nav-main {
          flex: 1;
          min-width: 0;
          min-height: 0;
          overflow-x: hidden;
          overflow-y: auto;
        }
        .navigation-progress {
          position: fixed;
          inset: 0 0 auto;
          height: 2px;
          overflow: hidden;
          z-index: 46;
          pointer-events: none;
        }
        .navigation-progress::after {
          content: "";
          display: block;
          width: 45%;
          height: 100%;
          background: var(--accent);
          animation: navigation-progress 1.1s ease-in-out infinite;
        }
        @keyframes navigation-progress {
          from { transform: translateX(-100%); }
          to { transform: translateX(225%); }
        }
        @media (prefers-reduced-motion: reduce) {
          .navigation-progress::after {
            width: 100%;
            animation: none;
          }
        }
        .page-loading {
          margin: 16px;
          color: var(--text-secondary);
        }
        .sidebar-scrim {
          position: absolute;
          inset: 0;
          z-index: 39;
          background: rgb(0 0 0 / 45%);
        }
        @media (max-width: 768px) {
          .shell-toolbar { gap: 4px; }
          .left-nav-content { --agent-sidebar-width: min(280px, calc(100vw - 56px - 40px)); }
          .left-nav-drawer {
            position: absolute;
            inset: 0 auto 0 0;
            z-index: 40;
            width: calc(56px + var(--agent-sidebar-width));
            box-shadow: 12px 0 24px var(--shadow-md);
            transition: transform 200ms ease-out, visibility 200ms;
          }
          .left-nav-drawer.drawer-rail-only { width: 56px; }
          .left-nav-drawer.drawer-closed {
            transform: translateX(-100%);
            visibility: hidden;
          }
        }
        @media (prefers-reduced-motion: reduce) {
          .left-nav-drawer, .agent-sidebar-slot { transition: none; }
          .agent-sidebar-peek > .agent-sidebar { animation: none; }
        }
        @media (max-width: 480px) {
          .shell-dev-badge { display: none; }
        }
      `}</style>
    </div>
  )}</PageToolbarSlot>;
}
