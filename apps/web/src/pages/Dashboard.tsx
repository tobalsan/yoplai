import { Icon } from "../components/ui/Icon";
import { A, useLocation, useNavigate, useParams } from "@solidjs/router";
import { createMemo, Show } from "solid-js";
import { dashboardDateFormat, rowTargets } from "../components/DashboardListRow";
import { FrameView } from "../components/chat/FrameView";
import type { DashboardFrame } from "../components/chat/appViews";
import { dashboardGatewayLabel, useDashboardList, type LocatedDashboard } from "../lib/dashboard-list";
import { dashboardHref, dashboardScope, scopeForGateway } from "../lib/dashboard-scope";
import { decodeRouteParam, withBase } from "../lib/path";
import { cleanDashboardQuery, remoteDashboardPath } from "../lib/remote-dashboard";
import { useSectionGateways } from "../lib/section-gateway";
import "../components/agent-management/agent-management.css";
import "./Dashboards.css";

export function Dashboard() {
  const params = useParams<{ id: string; gateway?: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const id = () => decodeRouteParam(params.id);
  const gateway = () => params.gateway === undefined ? undefined : decodeRouteParam(params.gateway);
  const query = () => gateway() ? cleanDashboardQuery(location.search) : undefined;
  const state = useDashboardList();
  const preferences = useSectionGateways();
  const scope = dashboardScope("");
  state.readGatewayNames();
  state.loadAgents();
  state.load(scope);

  const list = createMemo(() => state.read(scope));
  const matches = (row: LocatedDashboard) =>
    row.gateway === gateway() && row.dashboard.id === id();
  const owns = createMemo(() => list().owned.find(matches));
  const dashboard = createMemo(() => (owns() ?? list().shared.find(matches))?.dashboard);
  const shared = () => !!dashboard() && !owns();
  const title = () => dashboard()?.title ?? "Dashboard";
  const target = createMemo<DashboardFrame>(() => ({ kind: "dashboard", id: id(), title: title(), gateway: gateway(), query: query() }));
  const localTargets = () => {
    const row = dashboard();
    return row && rowTargets(row, undefined);
  };
  const askLabel = () => `Ask ${dashboard()?.agentName || "agent"}`;
  const openHref = () => {
    const linked = gateway();
    return linked
      ? withBase(remoteDashboardPath(linked, id(), query()))
      : localTargets()?.open || `/d/${encodeURIComponent(id())}`;
  };
  const followDashboard = (next: { id: string; query: string }) => {
    const linked = gateway();
    if (linked) navigate(remoteDashboardPath(linked, next.id, next.query));
  };
  const updated = () => {
    const row = dashboard();
    const date = row?.updatedAt ?? row?.publishedAt;
    return date ? ` · Updated ${dashboardDateFormat.format(new Date(date))}` : "";
  };

  return (
    <main class="dashboard-view">
      <FrameView target={target()} mode="panel" onNavigate={followDashboard} renderHeader={(checkedChatHref) => (
        <header class="dashboards-header dashboard-view-header">
          <A class="agent-form-back" href={dashboardHref(shared() ? "shared" : "owned", scopeForGateway(preferences.chosen("dashboards")))}>
            <Icon name="arrow-left" aria-hidden="true" />
            {shared() ? "Shared with me" : "Your dashboards"}
          </A>
          <div class="dashboard-view-heading">
            <div class="dashboard-view-label">
              <h1>{title()}</h1>
              <Show when={dashboard()}>{(row) =>
                <p>Built by {row().agentName} on {dashboardGatewayLabel(gateway())}{updated()}</p>
              }</Show>
            </div>
            <div class="dashboard-view-actions">
              <Show when={checkedChatHref ? checkedChatHref() : localTargets()?.chat}>{(href) =>
                <A class="dashboard-view-action" href={href()} title={askLabel()}>
                  <Icon name="message-circle" aria-hidden="true" /><span>{askLabel()}</span>
                </A>
              }</Show>
              <a class="dashboard-view-action" href={openHref()} target="_blank" rel="noopener noreferrer">
                <Icon name="external-link" aria-hidden="true" />Open in new tab
              </a>
            </div>
          </div>
        </header>
      )} />
    </main>
  );
}
