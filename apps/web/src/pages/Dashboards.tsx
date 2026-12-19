import { Icon } from "../components/ui/Icon";
import { useGatewayModes } from "../lib/account-teams";
import { useLocation } from "@solidjs/router";
import { For, Show, createComputed, createMemo, createSignal, on } from "solid-js";
import { DashboardAccessDialog } from "../components/DashboardAccessDialog";
import { DashboardPageRow } from "../components/DashboardPageRow";
import { ConfirmDialog } from "../components/ui/ConfirmDialog";
import { Button } from "../components/ui/Button";
import { dashboardGatewayLabel, useDashboardList, type LocatedDashboard } from "../lib/dashboard-list";
import { dashboardGatewayValue, dashboardScope, dashboardView } from "../lib/dashboard-scope";
import { missingGatewayText, type GatewaySelection } from "../lib/gateway-choice";
import { useSectionGateways } from "../lib/section-gateway";
import "./Dashboards.css";
import "./PageEmpty.css";

export function Dashboards() {
  const location = useLocation();
  const state = useDashboardList();
  const { singleUser } = useGatewayModes();
  const preferences = useSectionGateways();
  const scope = () => dashboardScope(location.search);
  const scopeKey = createMemo(() => dashboardGatewayValue(scope()));
  const view = () => dashboardView(location.search);
  const shared = () => view() === "shared";
  state.readGatewayNames(true);
  state.loadAgents();
  const [visit, setVisit] = createSignal<ReturnType<typeof state.load>>();
  const [managing, setManaging] = createSignal<LocatedDashboard>();
  const [deleting, setDeleting] = createSignal<LocatedDashboard>();
  const [deleteError, setDeleteError] = createSignal<string>();
  createComputed(on(scopeKey, (key) => {
    setManaging(undefined);
    setDeleting(undefined);
    setDeleteError(undefined);
    preferences.remember("dashboards", key);
    setVisit(state.load(scope()));
  }));
  const list = createMemo(() => state.read(scope()));
  const rows = createMemo(() => new Map(list()[view()].map((row) => [state.rowKey(row), row])));
  const missing = createMemo<Extract<GatewaySelection, { state: "missing" }> | undefined>(() => {
    const current = scope();
    const names = state.names();
    if (names.state === "failed") return { state: "missing", gateway: scopeKey() ?? "", reason: "failed" };
    if (current.kind !== "linked") return;
    if (names.state === "unavailable") return { state: "missing", gateway: current.name, reason: "unavailable" };
    if (names.state === "ready" && !names.names.includes(current.name)) {
      return { state: "missing", gateway: current.name, reason: "unknown" };
    }
  });

  return (
    <main class="dashboards-page">
      <header class="dashboards-header">
        <h1>{shared() ? "Shared with me" : "Your dashboards"}</h1>
        <p>{shared()
          ? "Dashboards other people shared with you. Ask the agent behind one to explain or change it."
          : "Dashboards your agents built for you. Ask an agent in chat to build or update one."}</p>
      </header>
      <Show when={missing()}>{(problem) =>
        <div class="dashboards-notice" role="alert">
          <span>{missingGatewayText(problem())}</span>
          <Show when={problem().reason === "failed"}><Button onClick={() => state.readGatewayNames(true)}>Retry</Button></Show>
        </div>
      }</Show>
      <For each={list().hosts.filter((host) => host.state === "failed" || host.retrying).map((host) => host.gateway)}>
        {(gateway) => {
          const busy = () => list().hosts.some((host) => host.gateway === gateway && host.retrying);
          return <div class="dashboards-notice" role="alert">
            <span>Couldn't load dashboards from {dashboardGatewayLabel(gateway)}.</span>
            <Button disabled={busy()} loading={busy()} loadingLabel="Retrying…" onClick={() => void visit()?.refresh(gateway)}>Retry</Button>
          </div>;
        }}
      </For>
      <Show when={visit()?.pinError()}>{(error) => <p class="dashboards-notice" role="alert">{error()}</p>}</Show>
      <Show when={list().loading}><p class="dashboards-loading" role="status">Loading dashboards…</p></Show>
      <Show when={rows().size}>
        <ul class="dashboards-list">
          <For each={[...rows().keys()]}>{(key) =>
            <Show when={rows().get(key)}>{(row) =>
              <DashboardPageRow row={row()} singleUser={singleUser(row().gateway)} showGateway={scope().kind === "all"}
                avatar={state.avatar(row().dashboard.agentId)} pinPending={state.pinPending(row())}
                onPin={() => void visit()?.togglePin(row())}
                onManage={() => setManaging(row())}
                onDelete={() => { setDeleteError(undefined); setDeleting(row()); }} />
            }</Show>
          }</For>
        </ul>
      </Show>
      <Show when={list().complete && !rows().size}>
        <div class="page-empty">
          <Icon name="chart-line" aria-hidden="true" />
          <strong>{shared() ? "No dashboards have been shared with you" : "You don’t own any dashboards yet"}</strong>
          <span>{shared()
            ? `When someone shares a dashboard on ${scope().kind === "all" ? "any gateway" : dashboardGatewayLabel(list().hosts[0]?.gateway)}, it shows up here.`
            : "Ask any agent: “Build me a dashboard of …”"}</span>
        </div>
      </Show>
      <Show when={managing()} keyed>{(row) => {
        const owner = visit();
        return <DashboardAccessDialog dashboard={row.dashboard} gateway={row.gateway}
          onClose={() => setManaging(undefined)} onSaved={() => owner?.refresh(row.gateway)} />;
      }}</Show>
      <Show when={deleting()} keyed>{(row) => {
        const owner = visit();
        return <ConfirmDialog title="Delete dashboard"
          description={`Delete ${row.dashboard.title} and its published HTML and history? Shared databases are retained.`}
          confirmLabel="Delete" danger error={deleteError()} onCancel={() => setDeleting(undefined)} onConfirm={async () => {
            try {
              if (await owner?.remove(row)) setDeleting(undefined);
            } catch (cause) {
              if (visit() === owner) setDeleteError(cause instanceof Error ? cause.message : "Unable to delete dashboard.");
            }
          }} />;
      }}</Show>
    </main>
  );
}
