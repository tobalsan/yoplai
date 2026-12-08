import { useGatewayModes } from "../lib/account-teams";
import { useLocation, useNavigate } from "@solidjs/router";
import { THIS_COMPUTER_GATEWAY } from "@yoplai/shared/types";
import { For, Show, createMemo, onMount } from "solid-js";
import { useDashboardList } from "../lib/dashboard-list";
import { dashboardGatewayValue, dashboardHref, dashboardScope, dashboardView, scopeForGateway } from "../lib/dashboard-scope";
import { decodeRouteParam, stripBase } from "../lib/path";
import { useSectionGateways } from "../lib/section-gateway";
import { AgentAvatarFill } from "./AgentAvatarFill";
import { dashboardViewHref, rowTargets } from "./DashboardListRow";
import type { SectionSidebarProps } from "./SectionSidebars";
import { SidebarGatewayPicker, SidebarGroup, SidebarHeader, SidebarItem, SidebarNav, SidebarPickerSlot } from "./SidebarLayout";

export function DashboardsSidebar(props: SectionSidebarProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const state = useDashboardList();
  const { anyMultiUser } = useGatewayModes();
  const preferences = useSectionGateways();
  const activeLocation = () => props.pendingLocation?.() ?? location;
  const pathname = () => stripBase(activeLocation().pathname);
  const onList = () => props.isCurrentSection && /^\/dashboards\/?$/.test(pathname());
  const currentDashboard = createMemo(() => {
    if (!props.isCurrentSection) return;
    const local = /^\/dashboards\/([^/]+)\/?$/.exec(pathname());
    if (local) return dashboardViewHref(decodeRouteParam(local[1]));
    const linked = /^\/remote-dashboards\/([^/]+)\/([^/]+)\/?$/.exec(pathname());
    if (linked) return dashboardViewHref(decodeRouteParam(linked[2]), decodeRouteParam(linked[1]));
  });
  const scope = () => props.isCurrentSection
    ? dashboardScope(onList() ? activeLocation().search : "")
    : scopeForGateway(preferences.chosen("dashboards"));
  const view = () => onList() ? dashboardView(activeLocation().search) : undefined;
  const list = createMemo(() => state.read(scope()));
  const pinned = createMemo(() => new Map(list().pinned.map((row) => [state.rowKey(row), row])));

  onMount(() => state.readGatewayNames());
  return <SidebarNav label="Dashboards">
    <SidebarHeader title="Dashboards" />
    <SidebarPickerSlot>
      <Show when={state.knownNames().length}>
        <SidebarGatewayPicker names={state.knownNames()} value={dashboardGatewayValue(scope())}
          allGateways={{ localValue: THIS_COMPUTER_GATEWAY }} onChange={(value) => {
            navigate(dashboardHref(view() ?? "owned", scopeForGateway(value)));
            props.onSelect?.();
          }} />
      </Show>
    </SidebarPickerSlot>
    <SidebarGroup>
      <SidebarItem href={dashboardHref("owned", scope())} current={view() === "owned"} count={list().complete ? list().owned.length : undefined}>
        Your dashboards
      </SidebarItem>
      <Show when={anyMultiUser()}>
        <SidebarItem href={dashboardHref("shared", scope())} current={view() === "shared"} count={list().complete ? list().shared.length : undefined}>
          Shared with me
        </SidebarItem>
      </Show>
    </SidebarGroup>
    <Show when={pinned().size}>
      <SidebarGroup label="Pinned">
        <For each={[...pinned().keys()]}>{(key) =>
          <Show when={pinned().get(key)}>{(row) => {
            const dashboard = () => row().dashboard;
            const gateway = () => row().gateway;
            const href = () => dashboardViewHref(dashboard().id, gateway());
            const open = () => dashboard().params.length === 0 ? href() : undefined;
            const chat = () => rowTargets(dashboard(), gateway()).chat;
            return <SidebarItem href={open() || chat() || undefined} current={href() === currentDashboard()} avatar={
              <span class="sidebar-item-avatar" aria-hidden="true">
                <AgentAvatarFill agentId={dashboard().agentId} avatar={state.avatar(dashboard().agentId)} />
              </span>
            }>{dashboard().title}</SidebarItem>;
          }}</Show>
        }</For>
      </SidebarGroup>
    </Show>
  </SidebarNav>;
}
