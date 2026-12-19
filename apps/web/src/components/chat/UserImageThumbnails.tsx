import type { JSX } from "solid-js";
import { For, Show, createMemo, createSignal, useContext } from "solid-js";
import type { FileBlock } from "@mage/shared";
import { ChatReadOnlyContext, FileAttachmentList, UserText } from "./ChatBlocks";
import { Viewer, type ViewerItem } from "../viewer/Viewer";
import "./UserImageThumbnails.css";

export type UserAttachmentUrl = (file: UserAttachment) => string;
export type UserAttachment = { filename: string; mimeType: string; fileId?: string };

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const PLACEHOLDER = "Attached file(s).";

/** Tracks which user images can be shown as thumbnails and what text remains for the rest. */
export function createUserImages(attachments: () => UserAttachment[] | undefined, text: () => string, showRemainingAsCards = false) {
  const [failed, setFailed] = createSignal<ReadonlySet<string>>(new Set());
  const thumbs = createMemo(() => (attachments() ?? []).filter(
    (file) => !!file.fileId && IMAGE_TYPES.includes(file.mimeType.toLowerCase()) && !failed().has(file.fileId!),
  ));
  const displayed = createMemo(() => {
    const files = attachments() ?? [];
    const shown = thumbs();
    if (!files.length || (!shown.length && !showRemainingAsCards)) return text();
    const line = "Attachments: " + files.map((file) => file.filename).join(", ");
    const current = text();
    let body = current === line ? "" : current.endsWith("\n\n" + line) ? current.slice(0, -line.length - 2) : current;
    if (body === PLACEHOLDER) body = "";
    const rest = showRemainingAsCards ? [] : files.filter((file) => !shown.includes(file)).map((file) => file.filename);
    return [body, rest.length ? "Attachments: " + rest.join(", ") : ""].filter(Boolean).join("\n\n");
  });
  return { thumbs, text: displayed, fail: (file: UserAttachment) => setFailed((prev) => new Set(prev).add(file.fileId!)) };
}

/** Row of clickable thumbnails; a click opens the viewer on that image, arrows stay within this message. */
export function UserImageThumbnails(props: { images: UserAttachment[]; onError: (file: UserAttachment) => void; resolveUrl?: UserAttachmentUrl }) {
  // Snapshot at click time so a late load failure cannot shrink the gallery under an open viewer.
  const [open, setOpen] = createSignal<{ items: ViewerItem[]; index: number }>();
  const url = (file: UserAttachment) => props.resolveUrl?.(file) ?? "/api/media/download/" + file.fileId;
  return (
    <Show when={props.images.length}>
      <div class="user-thumbs">
        <For each={props.images}>
          {(file, index) => {
            const [loaded, setLoaded] = createSignal(false);
            return (
            <button type="button" class="user-thumb" classList={{ loading: !loaded() }} aria-label={"Open " + file.filename} onClick={(event) => {
              event.currentTarget.focus();
              setOpen({ items: props.images.map((image) => ({ url: url(image), name: image.filename, kind: "image" as const })), index: index() });
            }}>
              <img src={url(file)} alt={file.filename} loading="lazy" onLoad={() => setLoaded(true)} onError={() => props.onError(file)} />
            </button>
            );
          }}
        </For>
        <Show when={open()}>{(gallery) => <Viewer items={gallery().items} index={gallery().index} onClose={() => setOpen(undefined)} />}</Show>
      </div>
    </Show>
  );
}

/** Legacy transcript user message: inbound images become thumbnails above the bubble, other files (and read-only views) keep the file list. */
export function LegacyUserMessage(props: { files?: FileBlock[]; content: string; class: string; classList?: Record<string, boolean>; time: JSX.Element }) {
  const readOnly = useContext(ChatReadOnlyContext);
  const inbound = () => (props.files ?? []).filter((file) => file.direction === "inbound");
  const images = createUserImages(() => (readOnly ? [] : inbound()), () => "");
  const caption = () => (images.thumbs().length && props.content === PLACEHOLDER ? "" : props.content);
  const rest = () => (props.files ?? []).filter((file) => !images.thumbs().some((thumb) => thumb === file));
  return <>
    <UserImageThumbnails images={images.thumbs()} onError={images.fail} />
    <div class={props.class} classList={{ ...props.classList, "image-only": images.thumbs().length > 0 && !caption() && !rest().length }}>
      <Show when={caption()}><UserText text={caption()} /></Show>
      <FileAttachmentList files={rest()} />
      {props.time}
    </div>
  </>;
}
