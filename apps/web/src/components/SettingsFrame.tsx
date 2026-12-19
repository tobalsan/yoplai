import { Icon } from "./ui/Icon";
import { A, useLocation, type RouteSectionProps } from "@solidjs/router";
import { Show } from "solid-js";
import { useAccountTeams } from "../lib/account-teams";
import { capabilities } from "../lib/capabilities";
import { useRequester } from "../lib/requester";
import { adminGatewayFromSearch, adminRole, settingsRoute } from "../lib/settings-nav";
import { useIsPhone } from "../lib/viewport";
import "./SettingsFrame.css";

/**
 * The layout of every `/settings/*` page. Above the unchanged page it shows the back link on a phone, and,
 * when this computer is linked to gateways, whose setting the page edits: "This computer" or "gateway · Role".
 */
export function SettingsFrame(props: RouteSectionProps) {
  const location = useLocation();
  const phone = useIsPhone();
  const teams = useAccountTeams();
  teams.observe();
  const route = () => settingsRoute(location.pathname);
  const linked = () => !capabilities.multiUser && teams.linkedNames().length > 0;
  const gateway = () => route()?.scope === "admin" && !capabilities.multiUser ? adminGatewayFromSearch(location.search) : undefined;
  const requester = useRequester(gateway);
  const scope = () => {
    if (route()?.scope === "config" && route()?.page === "subagents") return { icon: "monitor" as const, text: "This computer" };
    if (!linked() || !route()?.page) return;
    if (route()?.scope === "config") return { icon: "monitor" as const, text: "This computer" };
    const name = gateway();
    if (name === undefined) return;
    const role = adminRole(requester());
    return { icon: "server" as const, text: role ? `${name} · ${role}` : name };
  };
  const showHead = () => !!route()?.page && (phone() || !!scope());

  return <div class="settings-frame">
    <Show when={showHead()}>
      <div class="settings-frame-head" classList={{ "settings-frame-head--subagents": route()?.page === "subagents" || route()?.page === "agent-management" }}>
        <Show when={phone()}>
          <A class="settings-back" href="/settings"><Icon name="chevron-left" aria-hidden="true" />Settings</A>
        </Show>
        <Show when={scope()}>{(line) =>
          <p class="settings-scope"><Icon name={line().icon} aria-hidden="true" />{line().text}</p>
        }</Show>
      </div>
    </Show>
    {props.children}
  </div>;
}
