import { Show, createEffect, createSignal, on, onCleanup, onMount } from "solid-js";
import { useLocation } from "@solidjs/router";
import type { Accessor, JSX } from "solid-js";
import { PageToolbarSlot } from "./PageToolbar";
import { AgentSidebar } from "./AgentSidebar";
import { NavRail } from "./NavRail";
import {
  sidebarCollapsed,
  setSidebarCollapsedPersistent,
  toggleSidebarCollapsed,
  zenMode,
} from "../lib/layout";

export function LeftNavShell(props: { children?: JSX.Element; pendingLocation?: Accessor<Pick<Location, "pathname" | "search"> | undefined> }) {
  const location = useLocation();
  const [isMobile, setIsMobile] = createSignal(false);
  const [retainDrawer, setRetainDrawer] = createSignal(false);
  let main!: HTMLDivElement;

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

  return <PageToolbarSlot>{(toolbar) => (
    <div class="left-nav-shell">
      <header class="shell-toolbar">
        <Show when={!zenMode()}>
          <button
            class="sidebar-toggle"
            type="button"
            onClick={toggleSidebarCollapsed}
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
        <div class="shell-toolbar-content">{toolbar()}</div>
        <Show when={import.meta.env.VITE_YOPLAI_DEV === "true" || import.meta.env.VITE_AIHUB_DEV === "true"}>
          <span class="shell-dev-badge">DEV</span>
        </Show>
      </header>
      <div class="left-nav-content">
        <Show when={!zenMode()}>
          <div
            class="left-nav-drawer"
            classList={{ "drawer-closed": drawerClosed() }}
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
              <NavRail pendingLocation={props.pendingLocation} showUnread={!isMobile() && sidebarCollapsed()} />
              <div
                class="agent-sidebar-slot"
                classList={{ "agent-sidebar-hidden": !isMobile() && sidebarCollapsed() }}
                inert={sidebarCollapsed()}
                aria-hidden={sidebarCollapsed() || undefined}
              >
                <AgentSidebar collapsed={sidebarCollapsed} pendingLocation={props.pendingLocation} onSelect={closeDrawer} />
              </div>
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
        .sidebar-toggle:hover,
        .sidebar-toggle:active {
          background: var(--bg-raised);
          color: var(--text-primary);
        }
        .sidebar-toggle:focus-visible {
          outline: 2px solid var(--text-secondary);
          outline-offset: -2px;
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
          .left-nav-drawer.drawer-closed {
            transform: translateX(-100%);
            visibility: hidden;
          }
        }
        @media (prefers-reduced-motion: reduce) {
          .left-nav-drawer, .agent-sidebar-slot { transition: none; }
        }
        @media (max-width: 480px) {
          .shell-dev-badge { display: none; }
        }
      `}</style>
    </div>
  )}</PageToolbarSlot>;
}
