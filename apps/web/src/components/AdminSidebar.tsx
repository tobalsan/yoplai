import { useLocation } from "@solidjs/router";
import { For } from "solid-js";
import { capabilities } from "../lib/capabilities";
import { namedGateway } from "../lib/gateway-choice";
import { stripBase } from "../lib/path";
import { hasStaffRole, isSuperadmin } from "../lib/roles";
import type { SectionSidebarProps } from "./SectionSidebars";
import { SidebarGroup, SidebarHeader, SidebarItem, SidebarNav } from "./SidebarLayout";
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

function adminGroups(gateway?: string): { label?: string; items: typeof platformItems }[] {
  if (gateway !== undefined) return [{ items: linkedItems }];
  if (!capabilities.multiUser) return [{ items: platformItems }];

  const role = capabilities.user?.role;
  const people = [users];
  if (hasStaffRole(role)) people.push(teams);
  if (!isSuperadmin(role)) return [{ label: "People", items: people }];

  return [
    { label: "People", items: [...people, agentManagement] },
    { label: "Platform", items: platformItems },
  ];
}

function adminGateway(search: string) {
  return namedGateway(new URLSearchParams(search).getAll("gateway"));
}

function adminHref(page: string, gateway?: string) {
  return gateway === undefined ? `/admin/${page}` : `/admin/${page}?gateway=${encodeURIComponent(gateway)}`;
}

export function linkedAdminEntry(search: string) {
  const gateway = adminGateway(search);
  return gateway === undefined ? undefined : adminHref(linkedItems[0].page, gateway);
}

export function firstAdminPage(search: string) {
  const linked = linkedAdminEntry(search);
  if (linked) return linked;
  if (capabilities.multiUser && !hasStaffRole(capabilities.user?.role)) return "/agents";
  return adminHref(adminGroups()[0].items[0].page);
}

export function AdminSidebar(props: SectionSidebarProps) {
  const location = useLocation();
  const activeLocation = () => props.pendingLocation?.() ?? location;
  const currentPage = () => stripBase(activeLocation().pathname).split("/")[2];
  const gateway = () => adminGateway(activeLocation().search);

  return <SidebarNav label="Admin" class="admin-sidebar">
    <SidebarHeader title="Admin" />
    <For each={adminGroups(gateway())}>{(group) =>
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
