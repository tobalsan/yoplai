import { useLocation, type Location } from "@solidjs/router";
import { For, Show, Suspense, createEffect, createSignal, createUniqueId, lazy, onCleanup, type Accessor } from "solid-js";
import { capabilities, configuredPlatformName, isExtensionEnabled } from "../lib/capabilities";
import { mainChatReadingAgentId, stripBase, withBase } from "../lib/path";
import { sectionForPath, sectionHome, type SectionId } from "../lib/sections";
import { dashboardHref, scopeForGateway } from "../lib/dashboard-scope";
import { useSectionGateways } from "../lib/section-gateway";
import { skillsPath } from "../api/skills";
import { useLocalProfile } from "../api/local-profile";
import { UserAvatar } from "./UserAvatar";
import { useDurableMode } from "../api/durable-mode";
import { hasUnreadAgent } from "../lib/agent-activity";
import { anyScheduleAlert } from "../lib/schedule-alerts";
import { ScheduleAlertDot } from "./ScheduleAlertDot";
import { openSessionSearch } from "./SessionSearch";
import { QuotaRings } from "./QuotaRings";
import { SidebarAccountMenu } from "./SidebarAccountMenu";
import { sectionSidebars } from "./SectionSidebars";
import "./NavRail.css";

const destinations: { label: string; icon: string; section: SectionId; enabled?: () => boolean }[] = [
  { label: "Orchestrator", icon: "fa-diagram-project", section: "orchestrator", enabled: () => isExtensionEnabled("orchestrator") },
  { label: "Agents", icon: "fa-address-book", section: "agents" },
  { label: "Skills", icon: "fa-book-open", section: "skills" },
  { label: "Dashboards", icon: "fa-chart-line", section: "dashboards" },
];

const SidebarAccountPanel = lazy(() => import("../auth/SidebarAccountPanel"));

export function NavRail(props: {
  pendingLocation?: Accessor<Pick<Location, "pathname" | "search"> | undefined>;
  showUnread: boolean;
  peekedSection?: SectionId;
}) {
  const location = useLocation();
  const gateways = useSectionGateways();
  const activeLocation = () => props.pendingLocation?.() ?? location;
  const durable = useDurableMode();
  const profile = useLocalProfile();
  const noProfile = () => !profile()?.name && !profile()?.email;
  const unread = () => {
    if (!props.showUnread || !durable() || props.peekedSection === "chats") return false;
    return hasUnreadAgent(mainChatReadingAgentId(location.pathname, location.search));
  };
  const scheduleAlertId = createUniqueId();
  const path = () => stripBase(activeLocation().pathname);
  const section = () => sectionForPath(path()).id;
  let rail!: HTMLElement;
  const [tip, setTip] = createSignal<{ trigger: HTMLElement; label: string; shortcut?: string; y: number }>();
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
    if (!label || !trigger.isConnected || trigger.hasAttribute("data-peeked") ||
      trigger.getAttribute("aria-expanded") === "true") return;
    const bounds = trigger.getBoundingClientRect();
    setTip({
      trigger,
      label,
      shortcut: trigger.dataset.railShortcut,
      y: (bounds.top + bounds.bottom) / 2 - rail.getBoundingClientRect().top,
    });
  }

  createEffect(() => {
    const peeked = props.peekedSection;
    if (peeked && tip()?.trigger.dataset.peekSection === peeked) hideTip();
  });
  onCleanup(() => clearTimeout(hoverTimer));

  // The link target: stay on an open chat (a no-op that still closes the drawer), else go to "/".
  const onChat = () => path() === "/" || path().startsWith("/chat/");
  const destinationHref = (section: SectionId) => {
    if (section === "skills") return skillsPath(gateways.chosen("skills"));
    if (section === "dashboards") return dashboardHref("owned", scopeForGateway(gateways.chosen("dashboards")));
    return sectionHome(section);
  };
  const destination = (item: (typeof destinations)[number]) => {
    const agents = item.section === "agents";
    const current = () => section() === item.section;
    return (
      <Show when={item.enabled?.() ?? true}>
        <a link href={withBase(destinationHref(item.section))} class="nav-rail-button"
          aria-current={current() ? "page" : undefined}
          aria-label={item.label}
          aria-describedby={agents && anyScheduleAlert() ? scheduleAlertId : undefined}
          data-peek-section={sectionSidebars[item.section] ? item.section : undefined}
          data-peeked={props.peekedSection === item.section ? "" : undefined}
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
      <Show when={capabilities.branding?.logo}>{(logo) => (
        <a link href={withBase("/")} class="nav-rail-button nav-rail-brand"
          aria-label={`${configuredPlatformName()} home`}
          data-rail-tip={configuredPlatformName()}>
          <img src={logo()} alt="" />
        </a>
      )}</Show>
      <a link href={onChat() ? withBase(path()) + activeLocation().search : withBase(sectionHome("chats"))} class="nav-rail-button"
        aria-current={section() === "chats" ? "page" : undefined}
        aria-label={unread() ? "Chats, New messages" : "Chats"}
        data-peek-section={sectionSidebars.chats ? "chats" : undefined}
        data-peeked={props.peekedSection === "chats" ? "" : undefined}
        data-rail-tip="Chats">
        <i class="fa-solid fa-comments" aria-hidden="true" />
        <Show when={unread()}>
          <span class="agents-nav-unread" role="img" aria-label="New messages" />
        </Show>
      </a>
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
        <QuotaRings />
        <Show when={capabilities.multiUser} fallback={
          <SidebarAccountMenu
            hideArchive={durable()}
            avatar={<UserAvatar image={profile()?.photoUrl} fallbackImage={profile()?.gravatarUrl} iconFallback class="sidebar-account-avatar" />}
            name={profile()?.name ?? "Local user"}
            detail={noProfile() ? "Add your name and email" : profile()?.email}
            identityHref="/settings/general"
            inviteProfile={noProfile()}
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
