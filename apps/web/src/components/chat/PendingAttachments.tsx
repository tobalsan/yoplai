import { For, Show } from "solid-js";
import type { createChatAttachmentRuntime } from "../../lib/chat-runtime";
import type { createFileDrop } from "./file-drop";

export function PendingAttachments(props: {
  files: ReturnType<typeof createChatAttachmentRuntime>;
  drop?: ReturnType<typeof createFileDrop>;
  error?: string;
}) {
  return <>
    <Show when={props.drop?.isFileDragActive()}>
      <div class="drop-banner">{props.drop?.fileDropHint()}</div>
    </Show>
    <Show when={props.files.uploadError() || props.error}>
      {(error) => <div class="upload-error">{error()}</div>}
    </Show>
    <Show when={props.files.pendingFiles().length}>
      <div class="pending-attachments">
        <For each={props.files.pendingFiles()}>{(item) =>
          <div class="attachment-pill">
            <Show when={item.previewUrl}>
              {(url) => <img class="attachment-thumb" src={url()} alt="" />}
            </Show>
            <span class="attachment-name" title={item.name}>{item.name}</span>
            <button type="button" class="attachment-remove" aria-label={`Remove ${item.name}`}
              disabled={props.files.uploadingFiles()} onClick={() => props.files.removeFile(item.id)}>x</button>
          </div>
        }</For>
        <Show when={props.files.uploadingFiles()}>
          <span class="uploading-label">Uploading...</span>
        </Show>
      </div>
    </Show>
  </>;
}
