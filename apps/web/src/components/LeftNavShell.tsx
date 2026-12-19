import { Show, batch, createEffect, createRenderEffect, createSignal, on, onCleanup, onMount } from "solid-js";
import { useLocation, useNavigate } from "@solidjs/router";
import type { Accessor, Component, JSX } from "solid-js";
import { PageToolbarSlot } from "./PageToolbar";
import { Dynamic } from "solid-js/web";
import { NavRail } from "./NavRail";
import { sectionSidebars, type SectionSidebarProps } from "./SectionSidebars";
import { SidebarCurrentSection } from "./SidebarLayout";
import { sectionForPath, sectionHome, type SectionId } from "../lib/sections";
import { AccountTeamsProvider } from "../lib/account-teams";
import { stripBase } from "../lib/path";
import { createScrollReveal } from "../lib/scroll-reveal";
import {
  sidebarCollapsed,
  setSidebarCollapsedPersistent,
  setSidebarPeekDockable,
  setSidebarToggleable,
  sidebarToggleable,
  toggleSidebarCollapsed,
  zenMode,
} from "../lib/layout";

type PeekPhase = "opening" | "open" | "closing";

function SidebarSlot(props: {
  sidebar: Component<SectionSidebarProps>;
  isCurrentSection: boolean;
  ref: (element: HTMLDivElement) => void;
  collapsed: boolean;
  collapseWidth?: boolean;
  peek?: PeekPhase;
  instantDock?: boolean;
  pendingLocation: SectionSidebarProps["pendingLocation"];
  onSelect: () => void;
}) {
  const hidden = () => props.collapsed && (!props.peek || props.peek === "closing");
  return (
    <div
      ref={props.ref}
      class="agent-sidebar-slot"
      classList={{
        "agent-sidebar-hidden": props.collapseWidth,
        "agent-sidebar-peek": !!props.peek,
        "agent-sidebar-peek-opening": props.peek === "opening",
        "agent-sidebar-peek-closing": props.peek === "closing",
        "agent-sidebar-instant": props.instantDock,
      }}
      inert={hidden()}
      aria-hidden={hidden() || undefined}
    >
      <SidebarCurrentSection.Provider value={() => props.isCurrentSection}>
        <Dynamic component={props.sidebar} collapsed={hidden} isCurrentSection={props.isCurrentSection}
          pendingLocation={props.pendingLocation} onSelect={props.onSelect} />
      </SidebarCurrentSection.Provider>
    </div>
  );
}

export function LeftNavShell(props: { children?: JSX.Element; pendingLocation?: Accessor<Pick<Location, "pathname" | "search"> | undefined> }) {
  const location = useLocation();
  const navigate = useNavigate();
  // The router changes `location` inside its navigation transition. A sidebar mounted there keeps its
  // memo and resource values in the transition until it commits, so a load that finishes first reads
  // their initial values and the list breaks. Follow the committed location instead: render effects run
  // after the commit, outside the transition. App publishes the destination as `pendingLocation`,
  // also outside the transition, so the sidebar still switches before the page has loaded.
  const [committedLocation, setCommittedLocation] = createSignal({ pathname: location.pathname, search: location.search });
  createRenderEffect(() => setCommittedLocation({ pathname: location.pathname, search: location.search }));
  const activeLocation = () => props.pendingLocation?.() ?? committedLocation();
  const [isMobile, setIsMobile] = createSignal(false);
  const [retainDrawer, setRetainDrawer] = createSignal(false);
  let main!: HTMLDivElement;
  const mainReveal = createScrollReveal();

  // The section decides which sidebar the host shows. A section without one gets a full-width page.
  const section = () => sectionForPath(stripBase(activeLocation().pathname));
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

  let drawer: HTMLDivElement | undefined;
  let currentSlot: HTMLDivElement | undefined;
  let otherSlot: HTMLDivElement | undefined;
  const [peek, setPeek] = createSignal<{ section: SectionId; slideIn: boolean }>();
  const peekedSection = () => peek()?.section;
  createEffect(() => setSidebarPeekDockable(!!peekedSection()));
  const [closingSection, setClosingSection] = createSignal<SectionId>();
  const overlaySection = () => peekedSection() ?? closingSection();
  const otherSection = () => {
    const overlay = overlaySection();
    return overlay !== section().id ? overlay : undefined;
  };
  const overlaySlot = () => peekedSection() === section().id ? currentSlot : otherSlot;
  const peekPhase = (): PeekPhase => closingSection() ? "closing" : peek()?.slideIn ? "opening" : "open";
  const [instantDock, setInstantDock] = createSignal(false);
  const peekEnabled = () => !isMobile() && !zenMode() && sidebarCollapsed();
  const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let openTimer: ReturnType<typeof setTimeout> | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let closingTimer: ReturnType<typeof setTimeout> | undefined;
  let dockTimer: ReturnType<typeof setTimeout> | undefined;

  const railIconAt = (target: EventTarget | null) => {
    const icon = target instanceof Element ? target.closest<HTMLElement>(".nav-rail .nav-rail-button") : null;
    return icon && drawer?.contains(icon) ? icon : undefined;
  };
  // Session menus are portalled to the body and remain part of the hover and focus zone.
  const inZone = (target: EventTarget | null) =>
    target instanceof Node && (!!drawer?.contains(target) ||
      (target instanceof Element && !!target.closest(".session-menu")));

  const peekBusy = () => {
    const slot = overlaySlot();
    const active = document.activeElement;
    return !!document.querySelector(".session-menu, .durable-agent-drag-card") ||
      !!slot?.querySelector(".ui-modal-overlay, [role='dialog'], [role='alertdialog'], .durable-agent-confirm") ||
      (!!active && !!slot?.contains(active) && active.matches("input, select, [aria-haspopup='listbox'][aria-expanded='true']"));
  };

  function closePeek(restoreFocus = false) {
    clearTimeout(openTimer);
    clearTimeout(closeTimer);
    const peeked = peekedSection();
    if (!peeked) return;
    if (restoreFocus && overlaySlot()?.contains(document.activeElement)) {
      drawer?.querySelector<HTMLElement>(`[data-peek-section="${peeked}"]`)?.focus({ preventScroll: true });
    }
    batch(() => {
      if (peekEnabled() && !reducedMotion()) {
        setClosingSection(peeked);
        closingTimer = setTimeout(() => setClosingSection(undefined), 75);
      }
      setPeek(undefined);
    });
  }

  function openPeek(next: SectionId) {
    const slideIn = !peekedSection() && !reducedMotion();
    clearTimeout(closingTimer);
    batch(() => {
      setClosingSection(undefined);
      setPeek({ section: next, slideIn });
    });
  }

  function scheduleClose(delay: number) {
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => (peekBusy() ? scheduleClose(delay) : closePeek()), delay);
  }

  createEffect(on(peekEnabled, (enabled) => {
    if (!enabled) {
      const peeked = peekedSection();
      const docking = !!peeked && !sidebarCollapsed() && !isMobile() && !zenMode();
      if (docking && peeked === section().id) {
        setInstantDock(true);
        clearTimeout(dockTimer);
        dockTimer = setTimeout(() => setInstantDock(false), 250);
      }
      closePeek();
      clearTimeout(closingTimer);
      setClosingSection(undefined);
      if (docking && peeked !== section().id) navigate(sectionHome(peeked));
      return;
    }

    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === "touch" || !inZone(event.target)) return;
      const icon = railIconAt(event.target);
      if (icon && icon === railIconAt(event.relatedTarget)) return;
      clearTimeout(openTimer);
      clearTimeout(closeTimer);
      const next = icon?.dataset.peekSection as SectionId | undefined;
      if (next) {
        const current = peekedSection();
        if (!current) openTimer = setTimeout(() => openPeek(next), 75);
        else if (current !== next && !peekBusy()) openPeek(next);
      } else if (icon && peekedSection()) {
        scheduleClose(120);
      }
    };
    const onPointerOut = (event: PointerEvent) => {
      if (event.pointerType === "touch" || !inZone(event.target)) return;
      if (!inZone(event.relatedTarget)) {
        clearTimeout(openTimer);
        if (peekedSection()) scheduleClose(300);
      } else if (railIconAt(event.target) !== railIconAt(event.relatedTarget)) {
        clearTimeout(openTimer);
      }
    };
    const onOutside = (event: Event) => {
      if (!inZone(event.target) && (!peekedSection() || !peekBusy())) closePeek();
    };
    // Capture phase lets the busy check see menus and dialogs before they consume Escape.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && (!peekedSection() || !peekBusy())) closePeek(true);
    };
    document.addEventListener("pointerover", onPointerOver);
    document.addEventListener("pointerout", onPointerOut);
    document.addEventListener("pointerdown", onOutside, true);
    document.addEventListener("focusin", onOutside);
    window.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => {
      clearTimeout(openTimer);
      clearTimeout(closeTimer);
      document.removeEventListener("pointerover", onPointerOver);
      document.removeEventListener("pointerout", onPointerOut);
      document.removeEventListener("pointerdown", onOutside, true);
      document.removeEventListener("focusin", onOutside);
      window.removeEventListener("keydown", onKeyDown, true);
    });
  }));
  createEffect(on([() => activeLocation().pathname, () => activeLocation().search], () => closePeek(), { defer: true }));
  onCleanup(() => {
    setSidebarPeekDockable(false);
    clearTimeout(closingTimer);
    clearTimeout(dockTimer);
  });

  createEffect(on([() => location.pathname, () => location.search], closeDrawer, { defer: true }));
  createEffect(on(() => location.pathname, () => { main.scrollTop = 0; }, { defer: true }));

  const drawerClosed = () => isMobile() && sidebarCollapsed();
  const selectSidebarItem = () => {
    closeDrawer();
    closePeek();
  };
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

  return <AccountTeamsProvider><PageToolbarSlot>{(toolbar, toolbarRegistered) => (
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
        <Show when={import.meta.env.VITE_MAGE_DEV === "true"}>
          <span class="shell-dev-badge">DEV</span>
        </Show>
      </header>
      <div class="left-nav-content">
        <Show when={!zenMode()}>
          <div
            ref={drawer}
            class="left-nav-drawer"
            classList={{ "drawer-closed": drawerClosed(), "drawer-rail-only": !sidebar() }}
            inert={drawerClosed()}
            aria-hidden={drawerClosed() || undefined}
            onClick={(event) => {
              if (
                !event.defaultPrevented && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey &&
                event.target instanceof Element && event.target.closest('a[href], [role="menuitem"]')
              ) {
                closeDrawer();
                if (railIconAt(event.target)) closePeek();
              }
            }}
          >
            <Show when={!drawerClosed() || retainDrawer()}>
              <NavRail pendingLocation={props.pendingLocation} showUnread={!isMobile() && sidebarCollapsed()} peekedSection={peekedSection()} />
              <Show when={sidebar()}>{(Sidebar) => (
                <SidebarSlot
                  sidebar={Sidebar()}
                  isCurrentSection
                  ref={(element) => { currentSlot = element; }}
                  collapsed={sidebarCollapsed()}
                  collapseWidth={!isMobile() && sidebarCollapsed()}
                  peek={overlaySection() === section().id ? peekPhase() : undefined}
                  instantDock={instantDock()}
                  pendingLocation={props.pendingLocation}
                  onSelect={selectSidebarItem}
                />
              )}</Show>
              <Show when={otherSection()} keyed>{(other) => (
                <SidebarSlot
                  sidebar={sectionSidebars[other]!}
                  isCurrentSection={false}
                  ref={(element) => { otherSlot = element; }}
                  collapsed
                  peek={peekPhase()}
                  pendingLocation={props.pendingLocation}
                  onSelect={selectSidebarItem}
                />
              )}</Show>
            </Show>
          </div>
        </Show>
        <Show when={isMobile() && !sidebarCollapsed() && !zenMode()}>
          <div class="sidebar-scrim" aria-hidden="true" onClick={closeDrawer} />
        </Show>
        <div class="left-nav-main" classList={{ scrolling: mainReveal.scrolling() }} ref={main} onScroll={mainReveal.onScroll}>{props.children}</div>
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
          box-shadow: inset 0 -1px var(--border-default);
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
          --nav-rail-width: 56px;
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
        .agent-sidebar-slot.agent-sidebar-peek {
          position: absolute;
          inset: 0 auto 0 var(--nav-rail-width);
          /* Keep the collapsed width at zero so closing never animates space back into the page. */
          min-width: var(--agent-sidebar-width);
          overflow: visible;
          background: var(--bg-surface);
          box-shadow: 8px 0 24px rgb(0 0 0 / 12%), 1px 0 0 rgb(0 0 0 / 4%);
          transition: none;
        }
        .agent-sidebar-slot.agent-sidebar-peek-opening {
          animation: agent-sidebar-peek-in 75ms ease-out;
        }
        .agent-sidebar-slot.agent-sidebar-peek-closing {
          transform: translateX(-100%);
          animation: agent-sidebar-peek-out 75ms ease-out;
        }
        @keyframes agent-sidebar-peek-in { from { transform: translateX(-100%); } }
        @keyframes agent-sidebar-peek-out { from { transform: none; } }
        .left-nav-main {
          flex: 1;
          min-width: 0;
          min-height: 0;
          overflow-x: hidden;
          overflow-y: auto;
          /* Scrollbar hidden until the page scrolls, like the chat history list (createScrollReveal). */
          scrollbar-width: thin;
          scrollbar-color: transparent transparent;
          transition: scrollbar-color 300ms ease;
        }
        .left-nav-main.scrolling {
          scrollbar-color: var(--border-default) transparent;
        }
        /* scrollbar-color inherits; scrollers inside the page keep their own. */
        :where(.left-nav-main > *) { scrollbar-color: auto; }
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
          background: var(--primary);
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
          .agent-sidebar-slot.agent-sidebar-peek { animation: none; }
        }
        @media (max-width: 480px) {
          .shell-dev-badge { display: none; }
        }
      `}</style>
    </div>
  )}</PageToolbarSlot></AccountTeamsProvider>;
}
