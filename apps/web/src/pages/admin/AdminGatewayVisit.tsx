import { Navigate, useSearchParams } from "@solidjs/router";
import { Show, type Accessor, type JSX } from "solid-js";
import type { GatewayName } from "../../api/gateway";
import { namedGateway } from "../../lib/gateway-choice";
import { PageVisit } from "../../lib/page-visit";
import type { Requester } from "../../lib/requester";

export function useAdminGateway(): Accessor<GatewayName> {
  const [params] = useSearchParams();
  return () => namedGateway(params.gateway);
}

export function AdminGatewayVisit(props: {
  gateway: Accessor<GatewayName>;
  superadmin?: boolean;
  localRedirect?: string;
  children: (visit: { gateway: GatewayName; requester: Accessor<Requester> }) => JSX.Element;
}) {
  const pending = "Loading permissions…";
  return <PageVisit gateway={props.gateway} identity={() => []} pending={pending}
    failure={`Could not read your permissions on ${props.gateway() ?? "this gateway"}.`}>
    {(visit) => {
      const permitted = () => visit.requester().multiUser &&
        (props.superadmin ? visit.requester().isSuperadmin : visit.requester().isStaff);
      return <Show when={visit.requester().ready} fallback={<p role="status">{pending}</p>}>
        <Show when={permitted()} fallback={
          visit.gateway === undefined && props.localRedirect
            ? <Navigate href={props.localRedirect} />
            : <p role="alert">You do not have access to this page.</p>
        }>
          {props.children(visit)}
        </Show>
      </Show>;
    }}
  </PageVisit>;
}
