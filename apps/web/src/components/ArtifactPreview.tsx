import { A } from "@solidjs/router";
import { For, Show, createMemo, createSignal } from "solid-js";
import type { LocatedArtifact, ArtifactSourceRow } from "../lib/artifacts-list";
import { ArtifactSource, artifactFileHref, artifactSourceHref } from "./ArtifactSource";
import { CapturedArtifactBody } from "./chat/CapturedArtifactTab";
import { ArtifactTile } from "./chat/ArtifactRow";
import { artifactDate, artifactMetadata } from "./chat/artifactLabels";
import { RoomFilePreviewBody } from "./rooms/RoomFilePreview";
import { Icon } from "./ui/Icon";
import { Tooltip } from "./ui/Tooltip";

type PreviewStatus = { missing: boolean; open?: () => void };

export function ArtifactPreview(props: {
  row: LocatedArtifact;
  describe: (row: LocatedArtifact) => ArtifactSourceRow;
  phone: boolean;
  missing: boolean;
  onAvailability: (row: LocatedArtifact, missing: boolean) => void;
  onBack: () => void;
}) {
  const [shown, setShown] = createSignal<{ row: LocatedArtifact; status: PreviewStatus }>();
  const layers = createMemo(() => {
    const current = shown()?.row;
    return current && current.key !== props.row.key ? [current, props.row] : [current ?? props.row];
  });
  const status = () => {
    const current = shown();
    return current?.row.key === props.row.key ? current.status : undefined;
  };
  const room = () => props.row.item.kind === "room-file";
  const download = () => artifactFileHref(props.row);
  const title = () => props.row.item.title;
  const source = () => props.describe(props.row);
  const meta = ({ item }: LocatedArtifact) => {
    const thread = item.kind !== "room-file" ? item.threadTitle : undefined;
    const date = artifactDate(item.createdAt, new Date()).toolbar;
    const type = artifactMetadata(item, undefined, false);
    return [thread, date, type].filter(Boolean).join(" · ");
  };

  return <>
    <header class="global-artifacts-preview-header">
      <Show when={props.phone} fallback={<ArtifactTile item={props.row.item} fileHref={download()} />}>
        <button type="button" class="artifact-action" aria-label="Back to the list" onClick={props.onBack}>
          <Icon name="chevron-left" aria-hidden="true" />
        </button>
      </Show>
      <div class="global-artifacts-preview-copy">
        <h2 title={title()}>{title()}</h2>
        <div class="artifact-toolbar-meta">
          <ArtifactSource row={props.row} source={source()} /> · {meta(props.row)}
        </div>
      </div>
      <div class="global-artifacts-preview-actions">
        <A class="global-artifacts-show" href={artifactSourceHref(props.row)}
          aria-label={room() ? `Show in ${source().label}` : `Show in ${source().label}'s chat`}>
          <Icon name="message-square-text" aria-hidden="true" />
          <Show when={!props.phone}>{room() ? "Show in room" : "Show in chat"}</Show>
        </A>
        <Show when={download()}>{(href) => <Show when={!props.missing} fallback={
          <button type="button" class="artifact-action" disabled aria-disabled="true" aria-label={`Download ${title()}`}>
            <Icon name="download" aria-hidden="true" />
          </button>
        }>
          <Tooltip label="Download"><a class="artifact-action" aria-label={`Download ${title()}`} href={href()} download="">
            <Icon name="download" aria-hidden="true" />
          </a></Tooltip>
        </Show>}</Show>
        <Show when={status()?.open}>{(open) => <Tooltip label="Open in new tab">
          <button type="button" class="artifact-action" aria-label={`Open ${title()} in a new tab`} onClick={() => open()()}>
            <Icon name="external-link" aria-hidden="true" />
          </button>
        </Tooltip>}</Show>
      </div>
    </header>
    <div class="global-artifacts-bodies">
      <For each={layers()}>{(row) => {
        const item = row.item;
        const report = (result: PreviewStatus) => {
          if (props.row.key !== row.key) return;
          setShown({ row, status: result });
          props.onAvailability(row, result.missing);
        };
        const displayed = () => shown()?.row === row;
        return <div class="global-artifacts-body" inert={!displayed()} aria-hidden={!displayed() || undefined} classList={{ "artifact-body-pending": !displayed() }}>
          <Show when={!(displayed() && shown()?.status.missing)} fallback={
            <div class="artifact-empty" role="status">
              <strong>{item.title}</strong>
              <div>{props.describe(row).label} · {meta(row)}</div>
              <div>This file is no longer available</div>
            </div>
          }>
            {item.kind === "room-file"
              ? <RoomFilePreviewBody room={{ id: item.roomId, gateway: row.gateway }}
                  file={{ id: item.fileId, name: item.filename, mimeType: item.mimeType, size: item.size, createdAt: item.createdAt }}
                  onReady={report} />
              : <CapturedArtifactBody item={item} agentId={item.agentId} viewKey={row.key}
                  fileOf={() => item.kind === "file" ? item : undefined} onReady={report} unavailable={() => null} />}
          </Show>
        </div>;
      }}</For>
    </div>
  </>;
}
