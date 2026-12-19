import { useLocation, useNavigate } from "@solidjs/router";
import { THIS_COMPUTER_GATEWAY } from "@mage/shared/types";
import { For, Show, createComputed, createMemo, on } from "solid-js";
import { useArtifactsList } from "../lib/artifacts-list";
import { artifactsHref, artifactsScope, type ArtifactSource, type ArtifactsScope } from "../lib/artifacts-scope";
import { useSectionGateways } from "../lib/section-gateway";
import { useIsPhone } from "../lib/viewport";
import { AgentAvatarFill } from "./AgentAvatarFill";
import type { SectionSidebarProps } from "./SectionSidebars";
import { SidebarGatewayPicker, SidebarGroup, SidebarHeader, SidebarItem, SidebarNav, SidebarPickerSlot } from "./SidebarLayout";
import type { IconName } from "./ui/Icon";
import "./Artifacts.css";

export const artifactTypes: { value?: ArtifactsScope["type"]; label: string; icon: IconName }[] = [
  { label: "All", icon: "shapes" },
  { value: "file", label: "Files", icon: "file" },
  { value: "app", label: "App views", icon: "app-window" },
  { value: "room-file", label: "Room files", icon: "hash" },
];

export function ArtifactsSidebar(props: SectionSidebarProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const preferences = useSectionGateways();
  const list = useArtifactsList();
  const phone = useIsPhone();
  const scope = (): ArtifactsScope => props.isCurrentSection
    ? artifactsScope((props.pendingLocation?.() ?? location).search)
    : { gateway: preferences.chosen("artifacts") };
  const result = createMemo(() => list.filter(list.read(scope().gateway).items, scope()));
  const sourceHref = (source?: ArtifactSource) => artifactsHref({ ...scope(), source });

  const peekGateway = createMemo(() => preferences.chosen("artifacts"));
  createComputed(on([() => props.isCurrentSection, peekGateway], ([current, gateway]) => {
    if (!current) list.load(gateway);
  }));
  return <SidebarNav label="Artifacts" class="artifacts-sidebar">
    <SidebarHeader title="Artifacts" />
    <Show when={list.names().length}>
      <SidebarPickerSlot>
        <SidebarGatewayPicker names={list.names()} value={scope().gateway}
          allGateways={{ localValue: THIS_COMPUTER_GATEWAY, label: "All computers", icon: "monitor" }}
          onChange={(gateway) => {
            preferences.remember("artifacts", gateway);
            navigate(artifactsHref({ gateway, type: scope().type }), { scroll: false });
            props.onSelect?.();
          }} />
      </SidebarPickerSlot>
    </Show>
    <SidebarGroup>
      <For each={artifactTypes}>{(type) =>
        <SidebarItem icon={type.icon} count={result().counts[type.value ?? "all"]} onSelect={props.onSelect}
          href={artifactsHref({ ...scope(), type: type.value })} current={scope().type === type.value}>{type.label}</SidebarItem>
      }</For>
    </SidebarGroup>
    <Show when={!phone()}>
      <SidebarGroup label="Agents">
        <SidebarItem icon="users" href={sourceHref()} current={!scope().source} onSelect={props.onSelect}>Everyone</SidebarItem>
        <For each={result().agents}>{(agent) =>
          <SidebarItem href={sourceHref({ kind: "agent", id: agent.id })} disabled={!agent.count} count={agent.count}
            current={scope().source?.kind === "agent" && scope().source?.id === agent.id} onSelect={props.onSelect}
            avatar={<span class="sidebar-item-avatar" aria-hidden="true"><AgentAvatarFill agentId={agent.id} avatar={agent.avatar} /></span>}>
            {agent.label}<Show when={agent.gateway}>{(gateway) => <span class="artifact-gateway-mark"> @{gateway()}</span>}</Show>
          </SidebarItem>
        }</For>
      </SidebarGroup>
      <Show when={result().rooms.length}>
        <SidebarGroup label="Rooms">
          <For each={result().rooms}>{(room) => {
            const source: ArtifactSource = { kind: "room", id: room.id, gateway: room.gateway };
            const current = () => {
              const selected = scope().source;
              return selected?.kind === "room" && selected.id === room.id && selected.gateway === room.gateway;
            };
            return <SidebarItem href={sourceHref(source)} disabled={!room.count} count={room.count}
              current={current()} onSelect={props.onSelect}
              avatar={<span class="artifact-room-sign" aria-hidden="true">#</span>}>
              {room.label}<Show when={room.gateway}>{(gateway) => <span class="artifact-gateway-mark"> @{gateway()}</span>}</Show>
            </SidebarItem>;
          }}</For>
        </SidebarGroup>
      </Show>
    </Show>
  </SidebarNav>;
}
