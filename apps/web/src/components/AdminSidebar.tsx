import { useLocation, useNavigate } from "@solidjs/router";
import { For, Show, mapArray } from "solid-js";
import type { GatewayName } from "../api/gateway";
import { namedGateway, useGatewayDirectory } from "../lib/gateway-choice";
import { stripBase } from "../lib/path";
import { useRequester, type Requester } from "../lib/requester";
import { useSectionGateways } from "../lib/section-gateway";
import type { SectionSidebarProps } from "./SectionSidebars";
import { SidebarGatewayPicker, SidebarGroup, SidebarHeader, SidebarItem, SidebarNav, SidebarPickerSlot } from "./SidebarLayout";
import "./AdminSidebar.css";

const users = { page: "users", label: "Users", icon: "fa-user" };
const teams = { page: "teams", label: "Teams", icon: "fa-users" };
const agentManagement = { page: "agent-management", label: "Agent management", icon: "fa-user-gear" };
const linkedItems = [
  { page: "extensions", label: "Extensions", icon: "fa-puzzle-piece" },
  { page: "mcp-servers", label: "MCP servers", icon: "fa-plug" },
  { page: "skills", label: "Skills", icon: "fa-book-open" },
];
const platformItems = [
  ...linkedItems,
  { page: "quota", label: "Quota", icon: "fa-gauge-high" },
];

function adminRole(requester?: Requester) {
  if (!requester?.ready || requester.unknown) return;
  if (!requester.multiUser) return "Single-user";
  if (requester.isSuperadmin) return "Superadmin";
  if (requester.isStaff) return "Admin";
}

function adminGroups(requester?: Requester): { label?: string; items: typeof platformItems }[] {
  const role = adminRole(requester);
  if (!role) return [];
  const platform = requester?.gateway === undefined ? platformItems : linkedItems;
  if (role === "Single-user") return [{ items: platform }];
  if (role === "Admin") return [{ label: "People", items: [users, teams] }];
  return [
    { label: "People", items: [users, teams, agentManagement] },
    { label: "Platform", items: platform },
  ];
}

export function adminGatewayFromSearch(search: string): GatewayName {
  return namedGateway(new URLSearchParams(search).getAll("gateway"));
}

function adminHref(page: string, gateway?: GatewayName) {
  return gateway === undefined ? `/admin/${page}` : `/admin/${page}?gateway=${encodeURIComponent(gateway)}`;
}

export function firstAdminPage(requester: Requester) {
  if (requester.gateway === undefined && !adminRole(requester)) return "/agents";
  // A direct or remembered link still needs a page when its role cannot be read.
  return adminHref(adminGroups(requester)[0]?.items[0].page ?? users.page, requester.gateway);
}

function useAdminGateways() {
  const local = useRequester(() => undefined);
  const directory = useGatewayDirectory(() => local().ready && !local().multiUser && !local().unknown);
  const linked = mapArray(() => {
    const list = directory();
    return list?.state === "ready" ? list.names : [];
  }, (name) => ({ name, requester: useRequester(() => name) }));
  const requesterFor = (name?: GatewayName) => name === undefined ? local() : linked().find((item) => item.name === name)?.requester();
  return {
    requesterFor,
    names: () => linked().filter(({ requester }) => !!adminRole(requester())).map(({ name }) => name),
  };
}

export function AdminSidebar(props: SectionSidebarProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const preferences = useSectionGateways();
  const activeLocation = () => props.pendingLocation?.() ?? location;
  const currentPage = () => stripBase(activeLocation().pathname).split("/")[2];
  const gateway = () => props.isCurrentSection
    ? adminGatewayFromSearch(activeLocation().search) ?? (!currentPage() ? preferences.chosen("admin") : undefined)
    : preferences.chosen("admin");
  const gateways = useAdminGateways();
  const requester = () => gateways.requesterFor(gateway());
  const roleLabel = (name?: GatewayName) => adminRole(gateways.requesterFor(name));
  const linkedRole = () => gateway() !== undefined && requester()?.multiUser ? roleLabel(gateway())?.toLowerCase() : undefined;

  function choose(name?: GatewayName) {
    const target = gateways.requesterFor(name);
    if (!target || !adminRole(target)) return;
    preferences.remember("admin", name);
    if (!props.isCurrentSection) return;
    const page = currentPage();
    const available = adminGroups(target).some((group) => group.items.some((item) => item.page === page));
    navigate(available ? adminHref(page, name) : firstAdminPage(target));
    props.onSelect?.();
  }

  return <SidebarNav label="Admin" class="admin-sidebar">
    <SidebarHeader title="Admin" />
    <SidebarPickerSlot>
      <SidebarGatewayPicker names={gateways.names()} value={gateway()} includeLocal={!!roleLabel()} roleLabel={roleLabel} onChange={choose} />
    </SidebarPickerSlot>
    <Show when={linkedRole()}>{(role) =>
      <p class="admin-gateway-role">
        <i class="fa-solid fa-shield-halved" aria-hidden="true" />
        You are {role()} on {gateway()}
      </p>
    }</Show>
    <For each={adminGroups(requester())}>{(group) =>
      <SidebarGroup label={group.label}>
        <For each={group.items}>{(item) =>
          <SidebarItem href={adminHref(item.page, gateway())} icon={item.icon}
            current={props.isCurrentSection && currentPage() === item.page} onSelect={props.onSelect}>
            {item.label}
          </SidebarItem>
        }</For>
      </SidebarGroup>
    }</For>
  </SidebarNav>;
}
