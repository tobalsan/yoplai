import { Show } from "solid-js";
import { roomFileHref, roomHref } from "../api/rooms";
import type { ArtifactSourceRow, LocatedArtifact } from "../lib/artifacts-list";
import { AgentAvatarFill } from "./AgentAvatarFill";
import { artifactChatHref } from "./chat/artifactChatHref";
import { artifactDownloadUrl } from "./chat/ArtifactRow";

export function artifactSourceHref({ gateway, item }: LocatedArtifact) {
  return item.kind === "room-file" ? roomHref({ id: item.roomId, gateway }) : artifactChatHref(item);
}

export function artifactFileHref({ gateway, item }: LocatedArtifact) {
  if (item.kind === "file") return artifactDownloadUrl(item.fileId);
  if (item.kind === "room-file") return roomFileHref({ id: item.roomId, gateway }, item.fileId);
}

export function ArtifactSource(props: {
  row: LocatedArtifact;
  source: ArtifactSourceRow;
}) {
  return <>
    <Show when={props.row.item.kind !== "room-file"} fallback={<span aria-hidden="true"># </span>}>
      <span class="artifact-source-avatar" aria-hidden="true">
        <AgentAvatarFill agentId={props.source.id} avatar={props.source.avatar} />
      </span>
    </Show>
    {props.source.label}
    <Show when={props.row.gateway}>{(gateway) => <span class="artifact-gateway-mark"> @{gateway()}</span>}</Show>
  </>;
}
