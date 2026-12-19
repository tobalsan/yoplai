import { Icon, type IconName } from "./ui/Icon";
import { Tooltip } from "./ui/Tooltip";
import { useLocation, type Location } from "@solidjs/router";
import { For, Show, Suspense, createUniqueId, lazy, type Accessor } from "solid-js";
import { capabilities, configuredPlatformName, isExtensionEnabled } from "../lib/capabilities";
import { mainChatReadingAgentId, stripBase, withBase } from "../lib/path";
import { sectionForPath, sectionHome, type SectionId } from "../lib/sections";
import { artifactsHref } from "../lib/artifacts-scope";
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

const destinations: { label: string; icon: IconName; section: SectionId; enabled?: () => boolean }[] = [
  { label: "Orchestrator", icon: "workflow", section: "orchestrator", enabled: () => isExtensionEnabled("orchestrator") },
  { label: "Agents", icon: "contact", section: "agents" },
  { label: "Skills", icon: "book-open", section: "skills" },
  { label: "Dashboards", icon: "chart-line", section: "dashboards" },
  { label: "Artifacts", icon: "shapes", section: "artifacts" },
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
  // The link target: stay on an open chat (a no-op that still closes the drawer), else go to "/".
  const onChat = () => path() === "/" || path().startsWith("/chat/");
  const destinationHref = (section: SectionId) => {
    if (section === "skills") return skillsPath(gateways.chosen("skills"));
    if (section === "dashboards") return dashboardHref("owned", scopeForGateway(gateways.chosen("dashboards")));
    if (section === "artifacts") return artifactsHref({ gateway: gateways.chosen("artifacts") });
    return sectionHome(section);
  };
  const destination = (item: (typeof destinations)[number]) => {
    const agents = item.section === "agents";
    const current = () => section() === item.section;
    return (
      <Show when={item.enabled?.() ?? true}>
        <Tooltip label={item.label} placement="right" disabled={() => props.peekedSection === item.section}>
          <a link href={withBase(destinationHref(item.section))} class="nav-rail-button"
            aria-current={current() ? "page" : undefined}
            aria-label={item.label}
            aria-describedby={agents && anyScheduleAlert() ? scheduleAlertId : undefined}
            data-peek-section={sectionSidebars[item.section] ? item.section : undefined}
            data-peeked={props.peekedSection === item.section ? "" : undefined}
          >
            <Icon name={item.icon} size={18} aria-hidden="true" />
            <Show when={agents}><ScheduleAlertDot id={scheduleAlertId} /></Show>
          </a>
        </Tooltip>
      </Show>
    );
  };

  return (
    <nav class="nav-rail" aria-label="Primary">
      <Show when={capabilities.branding?.logo}>{(logo) => (
        <Tooltip label={configuredPlatformName()} placement="right">
          <a link href={withBase("/")} class="nav-rail-button nav-rail-brand"
            aria-label={`${configuredPlatformName()} home`}
          >
            <img src={logo()} alt="" />
          </a>
        </Tooltip>
      )}</Show>
      <Tooltip label="Chats" placement="right" disabled={() => props.peekedSection === "chats"}>
        <a link href={onChat() ? withBase(path()) + activeLocation().search : withBase(sectionHome("chats"))} class="nav-rail-button"
          aria-current={section() === "chats" ? "page" : undefined}
          aria-label={unread() ? "Chats, New messages" : "Chats"}
          data-peek-section={sectionSidebars.chats ? "chats" : undefined}
          data-peeked={props.peekedSection === "chats" ? "" : undefined}
        >
          <Icon name="messages-square" size={18} aria-hidden="true" />
          <Show when={unread()}>
            <span class="agents-nav-unread" role="img" aria-label="New messages" />
          </Show>
        </a>
      </Tooltip>
      <Tooltip label="Search" shortcut="⌘K" placement="right">
        <button
          class="nav-rail-button nav-rail-search"
          type="button"
          aria-label="Search"
          aria-keyshortcuts="Meta+K Control+K"
          onClick={openSessionSearch}
        >
          <Icon name="search" size={18} aria-hidden="true" />
        </button>
      </Tooltip>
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
    </nav>
  );
}
