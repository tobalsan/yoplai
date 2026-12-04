import { useLocation } from "@solidjs/router";
import { Show, createResource } from "solid-js";
import { fetchGatewayList } from "../api/gateway";
import { gatewayLinksRevision } from "../api/relay-link";
import { capabilities } from "../lib/capabilities";
import { stripBase } from "../lib/path";
import type { SectionSidebarProps } from "./SectionSidebars";
import { SidebarGroup, SidebarHeader, SidebarItem, SidebarNav, SidebarPickerSlot } from "./SidebarLayout";
import "./AccountSidebar.css";

const general = "/account/settings";
const pairings = "/account/connections";
const linkedGateways = "/remote-gateways";
const linkedDevices = "/account/gateway-links";

export function AccountSidebar(props: SectionSidebarProps) {
  const location = useLocation();
  const current = (pathname: string) => props.isCurrentSection &&
    stripBase((props.pendingLocation?.() ?? location).pathname).replace(/\/$/, "") === pathname;
  const [gatewayList] = createResource(() => capabilities.multiUser ? false : gatewayLinksRevision(), () =>
    fetchGatewayList(AbortSignal.timeout(10_000)).catch(() => undefined));
  const pairingsHref = () => {
    if (capabilities.multiUser) return pairings;
    const list = gatewayList();
    const name = list?.state === "ready" ? list.names[0] : undefined;
    return name ? `${pairings}?gateway=${encodeURIComponent(name)}` : undefined;
  };

  return <SidebarNav label="Account settings" class="account-sidebar">
    <SidebarHeader title="Account settings" />
    <SidebarPickerSlot />
    <SidebarGroup>
      <SidebarItem href={general} icon="fa-sliders" current={current(general)} onSelect={props.onSelect}>General</SidebarItem>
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
