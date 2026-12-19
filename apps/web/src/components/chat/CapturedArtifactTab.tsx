import { createSignal, onCleanup, onMount, Show } from "solid-js";
import type { McpAppFile } from "@mage/shared/types";
import type { AgentArtifact } from "../../api/artifacts";
import { apiFetch } from "../../api/core";
import { Icon } from "../ui/Icon";
import { Tooltip } from "../ui/Tooltip";
import { ArtifactChatAction, ArtifactDownload, artifactDownloadUrl } from "./ArtifactRow";
import { artifactDate, artifactMetadata } from "./artifactLabels";
import { McpAppView } from "./McpAppView";

export function CapturedArtifactTab(props: {
  item: AgentArtifact;
  viewKey: string;
  fileOf: () => McpAppFile | undefined;
  agentId: string;
  agentName: string;
  currentSession?: string | null;
  onShowInChat: () => void;
  onUserMessage: (text: string) => Promise<void>;
}) {
  const item = props.item;
  const file = item.kind === "file" ? item : undefined;
  const [missing, setMissing] = createSignal(false);
  onMount(() => {
    if (!file) return;
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    void apiFetch(artifactDownloadUrl(file.fileId), {
      method: "GET", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
    }).then((response) => {
      void response.body?.cancel().catch(() => undefined);
      if (!controller.signal.aborted && response.status === 404) setMissing(true);
    }).catch(() => undefined);
  });

  const metadata = artifactMetadata(item, artifactDate(item.createdAt, new Date()).toolbar);
  const unavailable = () => <div class="artifact-empty" role="status">
    <strong>{item.title}</strong>
    <div>{metadata}</div>
    <div>This file is no longer available</div>
  </div>;
  const Toolbar = (actions: { disabled: boolean; open?: () => void; status?: string }) => <div class="artifact-toolbar">
    <span class="artifact-toolbar-meta" title={metadata}>{metadata}</span>
    <Show when={actions.status}><span role="status">{actions.status}</span></Show>
    <ArtifactChatAction agentName={props.agentName} onClick={props.onShowInChat} />
    <Show when={file}>{(item) => <ArtifactDownload item={item()} disabled={actions.disabled} />}</Show>
    <Show when={actions.open}>{(action) => <Tooltip label="Open in new tab">
      <button type="button" class="artifact-action" aria-label="Open in new tab" onClick={() => action()()}>
        <Icon name="external-link" aria-hidden="true" />
      </button>
    </Tooltip>}</Show>
  </div>;

  return <Show when={!missing()} fallback={<><Toolbar disabled />{unavailable()}</>}>
    <McpAppView agentId={props.agentId} sessionId={item.sessionId} viewKey={props.viewKey} callId={() => item.toolCallId}
      mode="panel" text="" fileOf={props.fileOf} onUserMessage={item.sessionId === props.currentSession ? props.onUserMessage : undefined}
      renderHeader={(controls) => <Toolbar disabled={controls.failed()} open={controls.canOpenInBrowser() ? () => void controls.openInBrowser() : undefined} status={controls.openStatus()} />}
      renderFailure={file ? unavailable : undefined} />
  </Show>;
}
