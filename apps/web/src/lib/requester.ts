import { batch, createMemo, createResource, useContext, type Accessor } from "solid-js";
import { createStore } from "solid-js/store";
import { PageNavigationContext } from "../api/core";
import { useSession } from "../auth/client";
import { capabilities, capabilitiesFailed, capabilitiesReady, loadCapabilities } from "./capabilities";
import { fetchGatewayCapabilities, gatewayKey, type GatewayName } from "../api/gateway";
import { hasStaffRole, isSuperadmin, type SessionRole } from "./roles";
import { retryGatewayDiscovery } from "./gateway-choice";

/**
 * Who asks, from the point of view of the gateway that serves the page.
 * A local page uses the local session and capabilities. A remote page uses
 * the capabilities of the remote and the identity of the linked bearer owner.
 * A read that failed, local or remote, is `unknown`, and it grants no rights.
 */
export type Requester = {
  gateway: GatewayName;
  ready: boolean;
  unknown: boolean;
  multiUser: boolean;
  /** The gateway's server may show its CLIs to this account (`capabilities.localClis`). */
  localClis: boolean;
  enableCronMonitoring: boolean;
  user?: { id: string; name?: string | null; email?: string | null; image?: string | null; role?: SessionRole };
  isExtensionEnabled: (id: string) => boolean;
  /** Reads the capabilities of the gateway again. */
  retry: () => void;
  isStaff: boolean;
  isSuperadmin: boolean;
};

/** Only a successful capability read can establish single-user mode. */
export function isSingleUser(requester: Pick<Requester, "ready" | "unknown" | "multiUser">): boolean {
  return requester.ready && !requester.unknown && !requester.multiUser;
}

// Retrying a gateway also refreshes other visible requesters, such as the sidebar.
const [remoteAttempts, setRemoteAttempts] = createStore<Record<string, number | undefined>>({});

export function useRequester(gateway: Accessor<GatewayName>, linkRevision: Accessor<number> = () => 0): Accessor<Requester> {
  const session = useSession();
  const insideAppFrame = useContext(PageNavigationContext) !== undefined;
  const [remote] = createResource(
    () => {
      const name = gateway();
      return name === undefined ? null : { name, attempt: remoteAttempts[gatewayKey(name)], revision: linkRevision() };
    },
    async ({ name, revision }) => {
      const caps = await fetchGatewayCapabilities(name, AbortSignal.timeout(10_000)).catch(() => undefined);
      return { gateway: name, revision, caps };
    }
  );
  return createMemo<Requester>(() => {
    const name = gateway();
    if (name === undefined) {
      // A single-user app page has no auth service to wait for.
      const localSession = insideAppFrame && !capabilities.multiUser ? undefined : session();
      const user = localSession?.data?.user as Requester["user"];
      const role = (user as { role?: SessionRole } | undefined)?.role;
      return {
        gateway: undefined,
        ready: !localSession?.isPending && capabilitiesReady(),
        unknown: capabilitiesFailed(),
        multiUser: capabilities.multiUser,
        localClis: capabilities.localClis === true,
        enableCronMonitoring: capabilities.enableCronMonitoring === true,
        user,
        isExtensionEnabled: (id) => capabilities.extensions[id] === true,
        retry: () => void loadCapabilities().catch(() => undefined),
        isStaff: hasStaffRole(role),
        isSuperadmin: isSuperadmin(role),
      };
    }
    const result = remote.state === "ready" || remote.state === "refreshing" ? remote() : undefined;
    // A replacement may keep the name and change the bearer owner.
    const loaded = result?.gateway === name && result.revision === linkRevision();
    const caps = loaded ? result.caps : undefined;
    const role = caps?.user?.role;
    return {
      gateway: name,
      ready: loaded,
      unknown: loaded && !caps,
      multiUser: caps?.multiUser === true,
      localClis: caps?.localClis === true,
      enableCronMonitoring: caps?.enableCronMonitoring === true,
      user: caps?.user,
      isExtensionEnabled: (id) => caps?.extensions?.[id] === true,
      retry: () => batch(() => {
        setRemoteAttempts(gatewayKey(name), (old) => (old ?? 0) + 1);
        retryGatewayDiscovery();
      }),
      isStaff: hasStaffRole(role),
      isSuperadmin: isSuperadmin(role),
    };
  });
}
