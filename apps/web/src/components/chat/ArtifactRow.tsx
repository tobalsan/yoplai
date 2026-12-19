import { createSignal, Show, type JSX } from "solid-js";
import type { ArtifactItem } from "@mage/shared/types";
import type { AgentArtifact } from "../../api/artifacts";
import { classifyFile } from "../../lib/attachments";
import { Icon } from "../ui/Icon";
import { Tooltip } from "../ui/Tooltip";
import { artifactMetadata } from "./artifactLabels";

export function artifactIcon(item: ArtifactItem) {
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

export function ArtifactTile(props: { item: ArtifactItem; fileHref?: string }) {
  const [failedHref, setFailedHref] = createSignal<string>();
  return <div class="artifact-tile" aria-hidden="true">
    <Show when={props.fileHref && props.item.kind !== "app" && classifyFile(props.item) === "image" && props.fileHref !== failedHref()}
      fallback={<Icon name={artifactIcon(props.item)} aria-hidden="true" />}>
      <img alt="" src={props.fileHref} loading="lazy" onError={(event) => setFailedHref(event.currentTarget.getAttribute("src") ?? undefined)} />
    </Show>
  </div>;
}

export function ArtifactRow(props: { item: AgentArtifact; time: string; agentName: string; onOpen: () => void; onShowInChat: () => void }) {
  return <ArtifactListRow item={props.item} time={props.time} label={`Open ${props.item.title}`}
    fileHref={props.item.kind === "file" ? artifactDownloadUrl(props.item.fileId) : undefined}
    subtitle={artifactMetadata(props.item)} onOpen={props.onOpen}
    actions={<>
      <ArtifactChatAction agentName={props.agentName} onClick={props.onShowInChat} />
      <Show when={props.item.kind === "file" ? props.item : undefined}>{(file) => <ArtifactDownload item={file()} />}</Show>
    </>} />;
}

export function ArtifactListRow(props: {
  item: ArtifactItem; time: string; label: string; selected?: boolean; fileHref?: string;
  subtitle: JSX.Element; onOpen: (button: HTMLButtonElement) => void; actions: JSX.Element;
}) {
  return <li class="artifact-row">
    <button type="button" class="artifact-row-open" aria-label={props.label}
      aria-current={props.selected || undefined} onClick={(event) => props.onOpen(event.currentTarget)} />
    <ArtifactTile item={props.item} fileHref={props.fileHref} />
    <div class="artifact-row-copy">
      <div class="artifact-row-title">{props.item.title}</div>
      <div class="artifact-row-meta">{props.subtitle}</div>
    </div>
    <span class="artifact-row-time">{props.time}</span>
    <div class="artifact-row-actions">{props.actions}</div>
  </li>;
}
