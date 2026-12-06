import { useLocation } from "@solidjs/router";
import { Show } from "solid-js";
import { accountTeamsPath, useAccountTeams } from "../lib/account-teams";
import { capabilities } from "../lib/capabilities";
import { stripBase } from "../lib/path";
import type { SectionSidebarProps } from "./SectionSidebars";
import { SidebarGroup, SidebarHeader, SidebarItem, SidebarNav, SidebarPickerSlot } from "./SidebarLayout";
import "./AccountSidebar.css";

const general = "/account/settings";
const localClis = "/account/local-clis";
const pairings = "/account/connections";
const linkedGateways = "/remote-gateways";
const linkedDevices = "/account/gateway-links";

export function AccountSidebar(props: SectionSidebarProps) {
  const location = useLocation();
  const yourTeams = useAccountTeams();
  yourTeams.observe();
  const current = (pathname: string) => props.isCurrentSection &&
    stripBase((props.pendingLocation?.() ?? location).pathname).replace(/\/$/, "") === pathname;
  const pairingsHref = () => {
    if (capabilities.multiUser) return pairings;
    const name = yourTeams.linkedNames()[0];
    return name ? `${pairings}?gateway=${encodeURIComponent(name)}` : undefined;
  };

  return <SidebarNav label="Account settings" class="account-sidebar">
    <SidebarHeader title="Account settings" />
    <SidebarPickerSlot />
    <SidebarGroup>
      <SidebarItem href={general} icon="fa-sliders" current={current(general)} onSelect={props.onSelect}>General</SidebarItem>
      <Show when={!capabilities.multiUser || capabilities.localClis === true}>
        <SidebarItem href={localClis} icon="fa-terminal" current={current(localClis)} onSelect={props.onSelect}>Local CLIs</SidebarItem>
      </Show>
      <Show when={yourTeams.eligible()}>
        <SidebarItem href={accountTeamsPath} icon="fa-users" count={yourTeams.count()} current={current(accountTeamsPath)} onSelect={props.onSelect}>Your teams</SidebarItem>
      </Show>
      <Show when={pairingsHref()}>{(href) =>
        <SidebarItem href={href()} icon="fa-user-group" current={current(pairings)} onSelect={props.onSelect}>Pairings</SidebarItem>
      }</Show>
      <Show when={!capabilities.multiUser && capabilities.relayLink?.available === true}>
        <SidebarItem href={linkedGateways} icon="fa-link" current={current(linkedGateways)} onSelect={props.onSelect}>Linked gateways</SidebarItem>
      </Show>
      <Show when={capabilities.multiUser}>
        <SidebarItem href={linkedDevices} icon="fa-laptop" current={current(linkedDevices)} onSelect={props.onSelect}>Linked devices</SidebarItem>
      </Show>
    </SidebarGroup>
  </SidebarNav>;
}
