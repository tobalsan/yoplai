import { useLocation } from "@solidjs/router";
import { batch, createComputed, createSignal, getOwner, onCleanup, runWithOwner, type Accessor } from "solid-js";
import { fetchAgents } from "../api/agents";
import { deleteDashboard, fetchDashboards, setDashboardPinned, type DashboardRow } from "../api/dashboards";
import { fetchGatewayList, gatewayKey, type GatewayList, type GatewayName } from "../api/gateway";
import type { Agent } from "../api/types";
import { dashboardGatewayValue, type DashboardScope } from "./dashboard-scope";

type GatewayNames = GatewayList | { state: "loading" | "failed" };
type DashboardResponse = Awaited<ReturnType<typeof fetchDashboards>>;
type GatewayDashboards = { state: "loading" | "ready" | "failed"; data?: DashboardResponse; retrying?: boolean };
export type LocatedDashboard = { gateway: GatewayName; dashboard: DashboardRow };
type ScopeData = {
  entries: Accessor<ReadonlyMap<GatewayName, GatewayDashboards>>;
  pins: Accessor<ReadonlyMap<string, boolean>>;
  confirmPin: (row: LocatedDashboard, pinned: boolean) => void;
  forget: (row: LocatedDashboard) => void;
};
const rowKey = ({ gateway, dashboard }: LocatedDashboard) => gatewayKey(gateway, dashboard.id);

export function dashboardGatewayLabel(gateway: GatewayName) {
  return gateway ?? "This computer";
}

function createDashboardList() {
  const [names, setNames] = createSignal<GatewayNames>({ state: "loading" });
  const [knownNames, setKnownNames] = createSignal<readonly string[]>([]);
  const [agents, setAgents] = createSignal<Agent[]>([]);
  const [lists, setLists] = createSignal(new Map<GatewayName, ScopeData>());
  const [pendingPins, setPendingPins] = createSignal(new Set<string>());
  let namesVersion = 0;

  function readGatewayNames(refresh = false) {
    if (!refresh && namesVersion > 0) return;
    const version = ++namesVersion;
    setNames({ state: "loading" });
    // The configured names are shared for the router, including after a page unmounts.
    void Promise.resolve()
      .then(() => fetchGatewayList(AbortSignal.timeout(15_000)))
      .catch(() => ({ state: "failed" as const }))
      .then((result) => {
        if (version !== namesVersion) return;
        batch(() => {
          setKnownNames(result.state === "ready" ? result.names : []);
          setNames(result);
        });
      });
  }

  function gateways(scope: DashboardScope): GatewayName[] {
    const current = names();
    if (scope.kind === "local") return [undefined];
    if (scope.kind === "all") return [undefined, ...(current.state === "ready" ? current.names : [])];
    return current.state === "ready" && current.names.includes(scope.name) ? [scope.name] : [];
  }

  function read(scope: DashboardScope) {
    const data = lists().get(dashboardGatewayValue(scope));
    const entries = data?.entries();
    const pins = data?.pins();
    const hosts = gateways(scope).map((gateway) => ({ gateway, ...entries?.get(gateway) }));
    const rows = { owned: [] as LocatedDashboard[], shared: [] as LocatedDashboard[] };
    const pinned: LocatedDashboard[] = [];
    for (const { gateway, data } of hosts) {
      if (!data) continue;
      for (const view of ["owned", "shared"] as const) {
        for (const dashboard of data[view]) {
          const pin = pins?.get(gatewayKey(gateway, dashboard.id));
          const row = { gateway, dashboard: pin === undefined ? dashboard : { ...dashboard, pinned: pin } };
          rows[view].push(row);
          if (row.dashboard.pinned) pinned.push(row);
        }
      }
    }
    const waitingForNames = scope.kind !== "local" && names().state === "loading";
    return {
      hosts,
      ...rows,
      pinned,
      complete: !waitingForNames && (scope.kind === "local" || names().state !== "failed") && hosts.length > 0 && hosts.every((host) => host.state === "ready"),
      loading: waitingForNames || hosts.some((host) => !host.state || host.state === "loading"),
    };
  }

  function load(scope: DashboardScope) {
    const owner = getOwner();
    const [entries, setEntries] = createSignal(new Map<GatewayName, GatewayDashboards>());
    const [pins, setPins] = createSignal(new Map<string, boolean>());
    const [pinError, setPinError] = createSignal<string>();
    const requests = new Map<GatewayName, object>();
    const deleted = new Set<string>();
    const confirmedPins = new Map<string, boolean>();
    let active = true;
    onCleanup(() => {
      active = false;
      setPins(new Map(confirmedPins));
    });
    setLists((previous) => new Map(previous).set(dashboardGatewayValue(scope), { entries, pins, confirmPin, forget }));
    const setEntry = (gateway: GatewayName, entry: GatewayDashboards) =>
      setEntries((previous) => new Map(previous).set(gateway, entry));

    function confirmPin(row: LocatedDashboard, pinned: boolean) {
      if (!entries().has(row.gateway)) return;
      const key = rowKey(row);
      confirmedPins.set(key, pinned);
      setPins((current) => new Map(current).set(key, pinned));
    }

    function withoutDeleted(data: DashboardResponse, gateway: GatewayName): DashboardResponse {
      if (!deleted.size) return data;
      const keep = (dashboard: DashboardRow) => !deleted.has(gatewayKey(gateway, dashboard.id));
      return { owned: data.owned.filter(keep), shared: data.shared.filter(keep) };
    }

    function forget(row: LocatedDashboard) {
      const entry = entries().get(row.gateway);
      if (!entry?.data) return;
      deleted.add(rowKey(row));
      setEntry(row.gateway, { ...entry, data: withoutDeleted(entry.data, row.gateway) });
    }

    async function refresh(gateway: GatewayName) {
      if (!active) return;
      const request = {};
      requests.set(gateway, request);
      const previous = entries().get(gateway);
      const data = previous?.data && withoutDeleted(previous.data, gateway);
      setEntry(gateway, { state: "loading", data, retrying: previous?.state === "failed" });
      try {
        const result = await fetchDashboards(gateway);
        if (active && requests.get(gateway) === request) {
          setEntry(gateway, { state: "ready", data: withoutDeleted(result, gateway) });
        }
      } catch {
        if (active && requests.get(gateway) === request) setEntry(gateway, { state: "failed", data });
      }
    }

    createComputed(() => {
      const hosts = gateways(scope);
      // A names update can add requests, while the visit owns their cancellation.
      runWithOwner(owner, () => {
        for (const gateway of hosts) {
          if (!entries().has(gateway)) void refresh(gateway);
        }
      });
    });
    async function togglePin(row: LocatedDashboard) {
      const key = rowKey(row);
      if (!active || pendingPins().has(key)) return;
      const previous = pins().get(key);
      const next = !(previous ?? row.dashboard.pinned);
      setPinError(undefined);
      setPendingPins((pending) => new Set(pending).add(key));
      setPins((current) => new Map(current).set(key, next));
      try {
        const result = await setDashboardPinned(row.dashboard.id, next, row.gateway);
        // The dashboard view may have loaded a new scope while the write was pending.
        batch(() => {
          for (const list of lists().values()) list.confirmPin(row, result.pinned);
        });
      } catch (cause) {
        if (active) {
          const restored = new Map(pins());
          if (previous === undefined) restored.delete(key);
          else restored.set(key, previous);
          setPins(restored);
          setPinError(cause instanceof Error ? cause.message : "Unable to update pin. Try again.");
        }
      } finally {
        const pending = new Set(pendingPins());
        pending.delete(key);
        setPendingPins(pending);
      }
    }

    async function remove(row: LocatedDashboard) {
      if (!active) return false;
      try {
        await deleteDashboard(row.dashboard.id, row.gateway);
      } catch (error) {
        if (active) throw error;
        return false;
      }
      if (!active) return false;
      // The sidebar can read other cached scopes without fetching dashboards.
      batch(() => {
        for (const list of lists().values()) list.forget(row);
      });
      await refresh(row.gateway);
      return active;
    }

    return { refresh, togglePin, pinError, remove };
  }

  function loadAgents() {
    let active = true;
    onCleanup(() => { active = false; });
    void fetchAgents().then((result) => { if (active) setAgents(result); }, () => {});
  }

  return {
    read,
    load,
    names,
    knownNames,
    readGatewayNames,
    loadAgents,
    avatar: (agentId: string) => agents().find((agent) => agent.id === agentId)?.avatar,
    rowKey,
    pinPending: (row: LocatedDashboard) => pendingPins().has(rowKey(row)),
  };
}

const lists = new WeakMap<object, ReturnType<typeof createDashboardList>>();

/** The Dashboards page starts requests. The shell reads the latest results for this router. */
export function useDashboardList() {
  const location = useLocation();
  let list = lists.get(location);
  if (!list) {
    list = createDashboardList();
    lists.set(location, list);
  }
  return list;
}
