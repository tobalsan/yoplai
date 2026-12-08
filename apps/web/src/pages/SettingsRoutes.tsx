import { Navigate, useLocation, useParams } from "@solidjs/router";
import { Show, type Component } from "solid-js";
import { Dynamic } from "solid-js/web";
import { SettingsSidebar } from "../components/SettingsSidebar";
import { capabilities } from "../lib/capabilities";
import { useRequester } from "../lib/requester";
import { useSectionGateways } from "../lib/section-gateway";
import { adminGatewayFromSearch, adminHref, adminPathFor, useAdminGateways } from "../lib/settings-nav";
import { useIsPhone } from "../lib/viewport";
import { LocalClis } from "./LocalClis";

/** `/settings`: the whole list as the page on a phone, the first page on a desktop. */
export function SettingsIndexRoute() {
  const phone = useIsPhone();
  return <Show when={phone()} fallback={<Navigate href="/settings/general" />}>
    <div class="settings-list-page">
      <SettingsSidebar collapsed={() => false} isCurrentSection />
    </div>
  </Show>;
}

/** A Configuration page always means this computer. A named gateway or a multi-user gateway is Administration. */
export function ConfigurationRoute(props: { page: string; component: Component }) {
  const location = useLocation();
  const administration = () => capabilities.multiUser || adminGatewayFromSearch(location.search) !== undefined;
  const target = () => `/settings/admin/${props.page === "local-clis" ? "server-clis" : props.page}${location.search}`;
  return <Show when={!administration()} fallback={<Navigate href={target()} />}>
    <Dynamic component={props.component} />
  </Show>;
}

/**
 * An Administration page acts on one gateway. On this computer with no `?gateway`, it goes to the remembered or
 * first gateway you administer, or to General when there is none.
 */
export function AdministrationRoute(props: { page: string; component: Component }) {
  const location = useLocation();
  const preferences = useSectionGateways();
  const gateways = useAdminGateways();
  const needsGateway = () => !capabilities.multiUser && adminGatewayFromSearch(location.search) === undefined;
  const target = () => {
    const names = gateways.names();
    const remembered = preferences.chosen("settings");
    const name = remembered !== undefined && names.includes(remembered) ? remembered : names[0];
    return name === undefined ? "/settings/general" : adminHref(props.page, name);
  };
  return <Show when={!needsGateway()} fallback={<Show when={gateways.settled()}><Navigate href={target()} /></Show>}>
    <Dynamic component={props.component} />
  </Show>;
}

/** Server CLIs exist only when the gateway's capabilities say so. Anything else goes to General without a request. */
export function ServerClisPage() {
  const location = useLocation();
  const gateway = () => capabilities.multiUser ? undefined : adminGatewayFromSearch(location.search);
  const requester = useRequester(gateway);
  return <Show when={requester().ready}>
    <Show when={requester().localClis} fallback={<Navigate href="/settings/general" />}>
      <LocalClis scope="admin" gateway={gateway()} />
    </Show>
  </Show>;
}

/** The first Administration page of the gateway that `?gateway` names. */
export function QuotaPage(props: { local: Component }) {
  const location = useLocation();
  const gateway = () => adminGatewayFromSearch(location.search);
  const requester = useRequester(gateway);
  return <Show when={gateway() !== undefined} fallback={<Dynamic component={props.local} />}>
    <Show when={requester().ready}>
      <Navigate href={adminPathFor(requester())} />
    </Show>
  </Show>;
}

const configurationPages = ["extensions", "mcp-servers", "skills", "quota"];

/** Old `/admin/<page>` links: this computer's own pages when single-user with no gateway, else Administration. */
export function LegacyAdminRoute() {
  const params = useParams();
  const location = useLocation();
  const page = () => params.page ?? "";
  const computer = () => !capabilities.multiUser && adminGatewayFromSearch(location.search) === undefined && configurationPages.includes(page());
  return <Navigate href={computer() ? `/settings/${page()}` : `/settings/admin/${page()}${location.search}`} />;
}

export function LegacyLocalClisRoute() {
  return <Navigate href={capabilities.multiUser ? "/settings/admin/server-clis" : "/settings/local-clis"} />;
}
