import { useLocation } from "@solidjs/router";
import { createContext, createMemo, createResource, createSignal, mapArray, useContext, type Accessor, type ParentProps, type Resource } from "solid-js";
import { fetchGatewayCapabilities, fetchGatewayList, type GatewayName } from "../api/gateway";
import { gatewayLinksRevision } from "../api/relay-link";
import { fetchMyTeams } from "../api/teams";
import { capabilities, capabilitiesFailed, capabilitiesReady } from "./capabilities";
import { isSingleUser } from "./requester";
import { stripBase } from "./path";

export const accountTeamsPath = "/settings/teams";
const timeout = () => AbortSignal.timeout(10_000);

// Read each gateway independently, without making the page wait for the slowest one.
function loaded<T>(resource: Resource<T>): T | undefined {
  return resource.state === "ready" || resource.state === "refreshing" ? resource.latest : undefined;
}

function createTeamGateway(name: GatewayName, active: Accessor<boolean>) {
  const [remote, { refetch: retryCapabilities }] = createResource(
    () => name === undefined ? false : { name, revision: gatewayLinksRevision() },
    async ({ name, revision }) => ({
      revision,
      caps: await fetchGatewayCapabilities(name, timeout()).catch(() => undefined),
    })
  );
  // Replacing a named link can change its bearer owner. Drop the old classification during refresh.
  const classification = createMemo(() => {
    const value = loaded(remote);
    return value?.revision === gatewayLinksRevision() ? value : undefined;
  });
  const info = () => name === undefined ? capabilities : classification()?.caps;
  const capabilityFailed = () => !!classification() && !classification()?.caps;
  const scope = () => name === undefined ? capabilities.user?.id ?? true : info();
  const [result, { refetch: refresh }] = createResource(
    () => active() && info()?.multiUser && scope(),
    async (key) => ({ key, teams: await fetchMyTeams(name).catch(() => undefined) })
  );
  const current = createMemo(() => {
    const value = loaded(result);
    return value?.key === scope() ? value : undefined;
  });
  const failed = () => capabilityFailed() || Boolean(current() && !current()?.teams);
  return {
    name,
    label: name ?? "This computer",
    user: () => info()?.user,
    loading: () => remote.loading || result.loading,
    multiUser: () => info()?.multiUser === true,
    singleUser: () => isSingleUser({ ready: !!classification(), unknown: capabilityFailed(), multiUser: info()?.multiUser === true }),
    visible: () => Boolean(info()?.multiUser) || capabilityFailed(),
    eligible: () => Boolean(info()?.multiUser) && (name === undefined || !failed()),
    failed,
    teams: () => current()?.teams,
    retry: () => {
      if (capabilityFailed()) void retryCapabilities();
      else void refresh();
    },
  };
}

function createAccountTeams() {
  const location = useLocation();
  const active = createMemo(() => stripBase(location.pathname).replace(/\/$/, "") === accountTeamsPath);
  const [observed, observe] = createSignal(false);
  const [links, { refetch }] = createResource(
    () => !capabilities.multiUser && (observed() || active()) && gatewayLinksRevision(),
    () => fetchGatewayList(timeout())
  );
  const linkedNames = createMemo(() => {
    const list = loaded(links);
    return !capabilities.multiUser && list?.state === "ready" ? list.names : [];
  });
  const linked = mapArray(linkedNames, (name) => createTeamGateway(name, active));
  const local = createTeamGateway(undefined, active);
  const gateways = createMemo(() => [local, ...linked()].filter((gateway) => gateway.visible()));
  return {
    observe: () => observe(true),
    linkedNames,
    anyMultiUser: () => capabilities.multiUser || linked().some((gateway) => gateway.multiUser()),
    linkedSingleUser: (name: string) => linked().some((gateway) => gateway.name === name && gateway.singleUser()),
    linkListFailed: () => Boolean(links.error),
    retryLinks: () => void refetch(),
    loadingGateways: () => links.loading || linked().some((gateway) => gateway.loading()),
    gateways,
    eligible: () => gateways().some((gateway) => gateway.eligible()),
    count: () => {
      const loadedTeams = gateways().flatMap((gateway) => {
        const teams = gateway.eligible() ? gateway.teams() : undefined;
        return teams ? [teams.length] : [];
      });
      return loadedTeams.length ? loadedTeams.reduce((sum, count) => sum + count, 0) : undefined;
    },
  };
}

export type AccountTeamGateway = ReturnType<typeof createTeamGateway>;
const AccountTeamsContext = createContext<ReturnType<typeof createAccountTeams>>();

export function AccountTeamsProvider(props: ParentProps) {
  return <AccountTeamsContext.Provider value={createAccountTeams()}>{props.children}</AccountTeamsContext.Provider>;
}

export function useAccountTeams() {
  const state = useContext(AccountTeamsContext);
  if (!state) throw new Error("AccountTeamsProvider is missing");
  return state;
}

/** Reuses the account gateway reads for surfaces that depend on the linked gateways' modes. */
export function useGatewayModes() {
  const state = useContext(AccountTeamsContext);
  state?.observe();
  return {
    anyMultiUser: () => state?.anyMultiUser() ?? capabilities.multiUser,
    singleUser: (gateway?: GatewayName) => gateway === undefined
      ? isSingleUser({ ready: capabilitiesReady(), unknown: capabilitiesFailed(), multiUser: capabilities.multiUser })
      : state?.linkedSingleUser(gateway) ?? false,
  };
}
