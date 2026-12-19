import type { IconName } from "../components/ui/Icon";
import { mapArray } from "solid-js";
import type { GatewayName } from "../api/gateway";
import { gatewayLinksRevision } from "../api/relay-link";
import { namedGateway, useGatewayDirectory } from "./gateway-choice";
import { stripBase } from "./path";
import { useRequester, type Requester } from "./requester";

export type SettingsItem = { page: string; label: string; icon: IconName };
export type SettingsScope = "account" | "config" | "admin";

export const settingsHome = "/settings";
const users: SettingsItem = { page: "users", label: "Users", icon: "user" };
const teams: SettingsItem = { page: "teams", label: "Teams", icon: "users" };
const agentManagement: SettingsItem = { page: "agent-management", label: "Agent management", icon: "user-cog" };
const serverClis: SettingsItem = { page: "server-clis", label: "Server CLIs", icon: "terminal" };
const linkedItems: SettingsItem[] = [
  { page: "extensions", label: "Extensions", icon: "puzzle" },
  { page: "mcp-servers", label: "MCP servers", icon: "plug" },
  { page: "skills", label: "Skills", icon: "book-open" },
];
const quota: SettingsItem = { page: "quota", label: "Quota", icon: "gauge" };

/** This computer's own setup, for a single-user gateway. */
export const configurationItems: SettingsItem[] = [
  { page: "local-clis", label: "Local CLIs", icon: "terminal" },
  ...linkedItems,
  { page: "subagents", label: "Subagents", icon: "workflow" },
  quota,
];
const configurationPages = new Set(configurationItems.map((item) => item.page));

/** Where a settings URL sits: its scope and page. `page` is empty on `/settings` itself. */
export function settingsRoute(pathname: string): { scope: SettingsScope; page?: string } | undefined {
  const [, root, first, second] = stripBase(pathname).replace(/\/$/, "").split("/");
  if (root !== "settings") return undefined;
  if (first === "admin") return { scope: "admin", page: second };
  return { scope: first && configurationPages.has(first) ? "config" : "account", page: first };
}

export function adminRole(requester?: Requester) {
  if (!requester?.ready || requester.unknown) return;
  if (!requester.multiUser) return "Single-user";
  if (requester.isSuperadmin) return "Superadmin";
  if (requester.isStaff) return "Admin";
}

/** The Administration pages of one gateway, in sidebar order. */
export function adminItems(requester?: Requester): SettingsItem[] {
  const role = adminRole(requester);
  if (!role) return [];
  const platform = requester?.gateway === undefined ? [...linkedItems, quota] : linkedItems;
  if (role === "Single-user") return platform;
  if (role === "Admin") return [users, teams];
  return [users, teams, agentManagement, ...(requester?.localClis ? [serverClis] : []), ...platform];
}

export function adminGatewayFromSearch(search: string): GatewayName {
  return namedGateway(new URLSearchParams(search).getAll("gateway"));
}

export function adminHref(page: string, gateway?: GatewayName) {
  const path = `${settingsHome}/admin/${page}`;
  return gateway === undefined ? path : `${path}?gateway=${encodeURIComponent(gateway)}`;
}

/** The same Administration page on a gateway when its role allows it, else that gateway's first page. */
export function adminPathFor(requester: Requester, page?: string) {
  const items = adminItems(requester);
  const target = items.find((item) => item.page === page) ?? items[0];
  return target ? adminHref(target.page, requester.gateway) : `${settingsHome}/general`;
}

/**
 * The linked gateways, each with its requester. `names` holds those where you hold an admin role,
 * `members` those where you are only a member. A link added or removed refreshes both.
 */
export function useAdminGateways() {
  const local = useRequester(() => undefined);
  const directory = useGatewayDirectory(() => local().ready && !local().multiUser && !local().unknown, gatewayLinksRevision);
  const linked = mapArray(() => {
    const list = directory();
    return list?.state === "ready" ? list.names : [];
  }, (name) => ({ name, requester: useRequester(() => name, gatewayLinksRevision) }));
  const requesterFor = (name?: GatewayName) => name === undefined ? local() : linked().find((item) => item.name === name)?.requester();
  return {
    requesterFor,
    names: () => linked().filter(({ requester }) => !!adminRole(requester())).map(({ name }) => name),
    members: () => linked().filter(({ requester }) => {
      const value = requester();
      return value.ready && !value.unknown && value.multiUser && !adminRole(value);
    }).map(({ name }) => name),
    /** Every linked gateway has answered, so `names` is final. */
    settled: () => !!directory() && linked().every(({ requester }) => requester().ready),
  };
}
