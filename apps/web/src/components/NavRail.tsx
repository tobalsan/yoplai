import { useLocation, type Location } from "@solidjs/router";
import { For, Show, Suspense, createSignal, createUniqueId, lazy, onCleanup, type Accessor } from "solid-js";
import { capabilities, isExtensionEnabled } from "../lib/capabilities";
import { mainChatReadingAgentId, stripBase, withBase } from "../lib/path";
import { sectionForPath, type SectionId } from "../lib/sections";
import { useDurableMode } from "../api/durable-mode";
import { hasUnreadAgent } from "../lib/agent-activity";
import { anyScheduleAlert } from "../lib/schedule-alerts";
import { ScheduleAlertDot } from "./ScheduleAlertDot";
import { openSessionSearch } from "./SessionSearch";
import { SidebarAccountMenu } from "./SidebarAccountMenu";
import "./NavRail.css";

const destinations: { href: string; label: string; icon: string; section: SectionId; enabled?: () => boolean }[] = [
  { href: "/projects", label: "Board", icon: "fa-folder-tree", section: "board", enabled: () => isExtensionEnabled("projects") },
  { href: "/orchestrator", label: "Orchestrator", icon: "fa-diagram-project", section: "orchestrator", enabled: () => isExtensionEnabled("orchestrator") },
  { href: "/agents", label: "Agents", icon: "fa-address-book", section: "agents" },
  { href: "/skills", label: "Skills", icon: "fa-book-open", section: "skills" },
  { href: "/dashboards", label: "Dashboards", icon: "fa-chart-line", section: "dashboards" },
];

const SidebarAccountPanel = lazy(() => import("../auth/SidebarAccountPanel"));

export type ChatsPeek = {
  /** Desktop on a Chats page: Chats toggles the agent list overlay (docked sidebar switches to auto-collapse). Elsewhere: a link. */
  enabled: boolean;
  open: boolean;
  controls: string;
  toggle: (viaKeyboard: boolean) => void;
  ref: (element: HTMLButtonElement) => void;
};

export function NavRail(props: {
  pendingLocation?: Accessor<Pick<Location, "pathname" | "search"> | undefined>;
  showUnread: boolean;
  peek?: ChatsPeek;
}) {
  const location = useLocation();
  const durable = useDurableMode();
  const unread = () => {
    if (!props.showUnread || !durable()) return false;
    return hasUnreadAgent(mainChatReadingAgentId(location.pathname, location.search));
  };
  const scheduleAlertId = createUniqueId();
  const path = () => stripBase((props.pendingLocation?.() ?? location).pathname);
  const section = () => sectionForPath(path()).id;
  let rail!: HTMLElement;
  const [tip, setTip] = createSignal<{ label: string; shortcut?: string; y: number }>();
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let warmUntil = 0;

  const triggerAt = (target: EventTarget | null) =>
    target instanceof Element ? target.closest<HTMLElement>("[data-rail-tip]") : null;

  function hideTip() {
    clearTimeout(hoverTimer);
    if (tip()) warmUntil = Date.now() + 350;
    setTip(undefined);
  }

  function showTip(trigger: HTMLElement) {
    const label = trigger.dataset.railTip;
    if (!label || !trigger.isConnected || trigger.getAttribute("aria-expanded") === "true") return;
    const bounds = trigger.getBoundingClientRect();
    setTip({
      label,
      shortcut: trigger.dataset.railShortcut,
      y: (bounds.top + bounds.bottom) / 2 - rail.getBoundingClientRect().top,
    });
  }

  onCleanup(() => clearTimeout(hoverTimer));

  // The link target: stay on an open chat (a no-op that still closes the drawer), else go to "/".
  const onChat = () => path() === "/" || path().startsWith("/chat/");
  const chatsCurrent = () => section() === "chats";
  const chatsContent = () => <>
    <i class="fa-solid fa-comments" aria-hidden="true" />
    <Show when={unread() && !props.peek?.open}>
      <span class="agents-nav-unread" role="img" aria-label="New messages" />
    </Show>
  </>;
  const destination = (item: (typeof destinations)[number]) => {
    const agents = item.href === "/agents";
    const current = () => section() === item.section;
    return (
      <Show when={item.enabled?.() ?? true}>
        <a link href={withBase(item.href)} class="nav-rail-button"
          aria-current={current() ? "page" : undefined}
          aria-label={item.label}
          aria-describedby={agents && anyScheduleAlert() ? scheduleAlertId : undefined}
          data-rail-tip={item.label}>
          <i class={`fa-solid ${item.icon}`} aria-hidden="true" />
          <Show when={agents}><ScheduleAlertDot id={scheduleAlertId} /></Show>
        </a>
      </Show>
    );
  };

  return (
    <nav
      ref={rail}
      class="nav-rail"
      aria-label="Primary"
      onPointerOver={(event) => {
        if (event.pointerType === "touch") return;
        const trigger = triggerAt(event.target);
        if (!trigger || trigger === triggerAt(event.relatedTarget)) return;
        if (Date.now() < warmUntil) showTip(trigger);
        else hoverTimer = setTimeout(() => showTip(trigger), 450);
      }}
      onPointerOut={(event) => {
        const trigger = triggerAt(event.target);
        if (trigger && trigger !== triggerAt(event.relatedTarget)) hideTip();
      }}
      onFocusIn={(event) => {
        const trigger = triggerAt(event.target);
        if (trigger?.matches(":focus-visible")) {
          clearTimeout(hoverTimer);
          showTip(trigger);
        }
      }}
      onFocusOut={hideTip}
      onClick={hideTip}
    >
      <Show when={props.peek?.enabled} fallback={
        // Mobile, or another section: a plain link, so a click never touches the collapsed state. On a chat,
        // link to the current URL (a no-op that still closes the drawer) instead of "/", which would
        // remount the chat and drop the draft.
        <a link href={onChat() ? withBase(path()) + location.search : withBase("/")} class="nav-rail-button"
          aria-current={chatsCurrent() ? "page" : undefined}
          aria-label={unread() ? "Chats, New messages" : "Chats"}
          data-rail-tip="Chats">
          {chatsContent()}
        </a>
      }>
        <button ref={(element) => props.peek?.ref(element)} type="button" class="nav-rail-button"
          aria-current={chatsCurrent() ? "page" : undefined}
          aria-expanded={props.peek?.open ?? false}
          aria-controls={props.peek?.controls}
          aria-label={unread() && !props.peek?.open ? "Chats, New messages" : "Chats"}
          data-rail-tip="Chats"
          // Keyboard activation reports detail 0; it moves focus into the list.
          onClick={(event) => props.peek?.toggle(event.detail === 0)}>
          {chatsContent()}
        </button>
      </Show>
      <button
        class="nav-rail-button nav-rail-search"
        type="button"
        aria-label="Search"
        aria-keyshortcuts="Meta+K Control+K"
        data-rail-tip="Search"
        data-rail-shortcut="⌘K"
        onClick={openSessionSearch}
      >
        <i class="fa-solid fa-magnifying-glass" aria-hidden="true" />
      </button>
      <For each={destinations}>{(item) => destination(item)}</For>
      <div class="nav-rail-footer">
        <Show when={capabilities.multiUser} fallback={
          <SidebarAccountMenu
            hideArchive={durable()}
            avatar={<span class="sidebar-account-avatar" aria-hidden="true"><i class="fa-solid fa-user" /></span>}
            name="Local"
            detail="Single-user mode"
          />
        }>
          <Suspense><SidebarAccountPanel hideArchive={durable()} /></Suspense>
        </Show>
      </div>
      <Show when={tip()}>{(visible) => (
        <div class="nav-rail-tooltip" role="tooltip" style={{ top: `${visible().y}px` }}>
          {visible().label}
          <Show when={visible().shortcut}><kbd>{visible().shortcut}</kbd></Show>
        </div>
      )}</Show>
    </nav>
  );
}
