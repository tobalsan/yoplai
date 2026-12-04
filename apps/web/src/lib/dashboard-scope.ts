import { THIS_COMPUTER_GATEWAY } from "@yoplai/shared/types";

export type DashboardScope = { kind: "all" } | { kind: "local" } | { kind: "linked"; name: string };
export type DashboardView = "owned" | "shared";

export function dashboardScope(search: string): DashboardScope {
  const gateways = new URLSearchParams(search).getAll("gateway");
  return scopeForGateway(gateways.length === 1 ? gateways[0] : undefined);
}

export function scopeForGateway(name?: string): DashboardScope {
  if (name === THIS_COMPUTER_GATEWAY) return { kind: "local" };
  return name ? { kind: "linked", name } : { kind: "all" };
}

export function dashboardView(search: string): DashboardView {
  return new URLSearchParams(search).get("view") === "shared" ? "shared" : "owned";
}

export function dashboardGatewayValue(scope: DashboardScope): string | undefined {
  if (scope.kind === "linked") return scope.name;
  if (scope.kind === "local") return THIS_COMPUTER_GATEWAY;
}

export function dashboardHref(view: DashboardView, scope: DashboardScope): string {
  const params = new URLSearchParams();
  if (view === "shared") params.set("view", "shared");
  const gateway = dashboardGatewayValue(scope);
  if (gateway) params.set("gateway", gateway);
  return params.size ? `/dashboards?${params}` : "/dashboards";
}
