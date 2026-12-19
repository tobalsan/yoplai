import { createSignal, Show } from "solid-js";
import type { AgentArtifact } from "../../api/artifacts";
import { classifyFile } from "../../lib/attachments";
import { Icon } from "../ui/Icon";
import { Tooltip } from "../ui/Tooltip";
import { artifactMetadata } from "./artifactLabels";

export function artifactIcon(item: AgentArtifact) {
  if (item.kind === "app") return "app-window";
  const kind = classifyFile(item);
  if (kind === "html") return "file-code";
  if (/\.(csv|xlsx?|ods)$/i.test(item.filename) || /csv|excel|spreadsheet/.test(item.mimeType)) return "file-spreadsheet";
  if (kind === "pdf" || kind === "markdown" || kind === "text" || /word/.test(item.mimeType)) return "file-text";
  return "file";
}

export const artifactDownloadUrl = (fileId: string) => `/api/media/download/${encodeURIComponent(fileId)}`;

export function ArtifactChatAction(props: { agentName: string; onClick: () => void }) {
  return <Tooltip label="Show in chat"><button type="button" class="artifact-action"
    aria-label={`Show in ${props.agentName}'s chat`} onClick={props.onClick}>
    <Icon name="message-square-text" aria-hidden="true" />
  </button></Tooltip>;
}

export function ArtifactDownload(props: { item: Extract<AgentArtifact, { kind: "file" }>; disabled?: boolean }) {
  const name = () => `Download ${props.item.title}`;
  return <Show when={!props.disabled} fallback={
    <button type="button" class="artifact-action" aria-label={name()} disabled><Icon name="download" aria-hidden="true" /></button>
  }>
    <Tooltip label="Download"><a class="artifact-action" aria-label={name()}
      href={artifactDownloadUrl(props.item.fileId)} download="">
      <Icon name="download" aria-hidden="true" />
    </a></Tooltip>
  </Show>;
}

export function ArtifactRow(props: { item: AgentArtifact; time: string; agentName: string; onOpen: () => void; onShowInChat: () => void }) {
  const [imageFailed, setImageFailed] = createSignal(false);
  return <li class="artifact-row">
    <button type="button" class="artifact-row-open" aria-label={`Open ${props.item.title}`} onClick={props.onOpen} />
    <div class="artifact-tile">
      <Show when={props.item.kind === "file" && classifyFile(props.item) === "image" && !imageFailed() && props.item.fileId}
        fallback={<Icon name={artifactIcon(props.item)} aria-hidden="true" />}>
        {(id) => <img alt="" src={artifactDownloadUrl(id())} loading="lazy" onError={() => setImageFailed(true)} />}
      </Show>
    </div>
    <div class="artifact-row-copy">
      <div class="artifact-row-title">{props.item.title}</div>
      <div class="artifact-row-meta">{artifactMetadata(props.item)}</div>
    </div>
    <span class="artifact-row-time">{props.time}</span>
    <div class="artifact-row-actions">
      <ArtifactChatAction agentName={props.agentName} onClick={props.onShowInChat} />
      <Show when={props.item.kind === "file" ? props.item : undefined}>{(file) => <ArtifactDownload item={file()} />}</Show>
    </div>
  </li>;
}
