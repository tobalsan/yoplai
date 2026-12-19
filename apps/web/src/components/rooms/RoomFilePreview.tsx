import { Icon } from "../ui/Icon";
import { createEffect, createSignal, onCleanup, onMount, Show, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import DOMPurify from "dompurify";
import type { ChatProjectFile } from "../../api/chat-projects";
import { roomFileHref, type RoomRef } from "../../api/rooms";
import { apiFetch } from "../../api/core";
import { formatFileSize } from "../../lib/attachments";
import { renderMarkdown } from "../../lib/markdown";
import { Button } from "../ui/Button";
import { Viewer } from "../viewer/Viewer";
import { formatFeedDay } from "../chat/FeedTranscript";
import "./RoomFilePreview.css";
import { fileTypeLabel, roomFileBlobType, roomFileIcon, roomFileKind, type RoomFileKind } from "./roomFiles";
import { csvRows } from "./parseCsv";
import { cappedRoomSheet, readRoomSpreadsheet, ROOM_SHEET_COLUMN_LIMIT, RoomSpreadsheetPreview } from "./RoomSpreadsheetPreview";

const MB = 1024 * 1024;
/** Largest file fetched for a preview, per kind (uploads go up to 25 MB). */
export const PREVIEW_LIMITS: Record<Exclude<RoomFileKind, "other">, number> = {
  image: 10 * MB, pdf: 10 * MB, markdown: MB, text: MB, docx: 5 * MB, xlsx: 5 * MB, html: 5 * MB, csv: 5 * MB,
};

type Loaded = { kind: "image" | "pdf"; url: string } | { kind: "markdown" | "docx"; html: string } | { kind: "text"; text: string }
  | { kind: "html"; html: string; text: string }
  | { kind: "xlsx" | "csv"; sheets: Awaited<ReturnType<typeof readRoomSpreadsheet>> };

/** Reads the document colours off the page: the sandboxed frame cannot inherit custom properties. */
async function previewDocument(body: string, kind: "markdown" | "docx") {
  const faces = await Promise.all([
    import("../../../public/fonts/0xProto-Regular.woff2?inline"),
    import("../../../public/fonts/0xProto-Bold.woff2?inline"),
  ]).then((fonts) => fonts.map(({ default: url }, index) =>
    `@font-face { font-family: "0xProto"; src: url("${url}") format("woff2"); font-weight: ${index === 0 ? 400 : 700}; font-display: swap; }`,
  ).join("\n")).catch(() => "");
  const style = getComputedStyle(document.documentElement);
  const mono = style.getPropertyValue("--mono").trim();
  const token = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  const ink = token("--ink", "CanvasText");
  const muted = token("--ink-faint", "GrayText");
  const line = token("--line-control", "GrayText");
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src data:${kind === "docx" ? "; img-src data:" : ""}">
<style>
:root { color-scheme: ${style.colorScheme || "light dark"}; }
${faces}
html { background: ${token("--surface", "Canvas")}; color: ${ink}; }
body { margin: 0; padding: 24px; font: 15px/1.6 ${style.fontFamily || "system-ui, sans-serif"}; overflow-wrap: anywhere; }
h1, h2, h3, h4 { line-height: 1.25; margin: 1.4em 0 .5em; }
h1:first-child, h2:first-child, h3:first-child, p:first-child { margin-top: 0; }
a[href] { color: ${token("--primary", "LinkText")}; }
img { max-width: 100%; height: auto; }
ul, ol { padding-inline-start: 1.5em; }
blockquote { margin: 1em 0; padding-left: 14px; border-left: 3px solid ${line}; color: ${muted}; }
code, pre { font: 13px/1.5 ${mono}; background: ${token("--hover", "Canvas")}; border-radius: 4px; }
code { padding: 1px 5px; } pre { padding: 12px; overflow: auto; } pre code { padding: 0; background: none; }
table { border-collapse: collapse; } th, td { border: 1px solid ${line}; padding: 6px 10px; } hr { border: 0; border-top: 1px solid ${line}; }
</style></head><body>${body}</body></html>`;
}

function htmlPreviewDocument(source: string): string {
  const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:">`;
  // Keep the doctype first, followed by the policy before any source elements.
  const doctype = /^[\t\n\f\r ]*<!doctype[\t\n\f\r ][^>]*>/i.exec(source)?.[0] ?? "";
  return doctype + policy + source.slice(doctype.length);
}

async function load(room: RoomRef, file: ChatProjectFile, kind: Exclude<RoomFileKind, "other">, signal: AbortSignal): Promise<Loaded> {
  const response = await apiFetch(roomFileHref(room, file.id), { signal });
  if (!response.ok) throw Object.assign(new Error("Room file request failed"), { status: response.status });
  if (kind === "html") {
    const text = await response.text();
    signal.throwIfAborted();
    return { kind, html: htmlPreviewDocument(text), text };
  }
  if (kind === "text") return { kind, text: await response.text() };
  if (kind === "markdown") return { kind, html: await previewDocument(renderMarkdown(await response.text(), { filesAsText: true }), kind) };
  if (kind === "docx") {
    const arrayBuffer = await response.arrayBuffer();
    signal.throwIfAborted();
    const { convertToHtml } = await import("mammoth/mammoth.browser.min.js");
    signal.throwIfAborted();
    const { value } = await convertToHtml({ arrayBuffer }, { includeEmbeddedStyleMap: false });
    signal.throwIfAborted();
    const body = DOMPurify.sanitize(value, { USE_PROFILES: { html: true }, FORBID_ATTR: ["href"] });
    return { kind, html: await previewDocument(body, kind) };
  }
  if (kind === "csv") {
    const text = await response.text();
    signal.throwIfAborted();
    // Keep one extra column so the sheet can report truncation.
    return { kind, sheets: [cappedRoomSheet(file.name, csvRows(text, ROOM_SHEET_COLUMN_LIMIT + 1))] };
  }
  if (kind === "xlsx") return { kind, sheets: await readRoomSpreadsheet(response, signal) };
  const blob = new Blob([await response.blob()], { type: roomFileBlobType(file, kind) });
  signal.throwIfAborted();
  return { kind, url: URL.createObjectURL(blob) };
}

/** What a file is, shown when there is nothing to render: an unsupported type, an oversized file or a failed load. */
function Pane(props: { file: ChatProjectFile; note?: string; children?: JSX.Element }) {
  const size = () => formatFileSize(props.file.size);
  return <div class="room-file-pane">
    <Icon name={roomFileIcon(props.file)} class="room-file-pane-icon" aria-hidden="true" />
    <h2>{props.file.name}</h2>
    <Show when={props.note}><p>{props.note}</p></Show>
    <dl>
      <dt>Type</dt><dd>{fileTypeLabel(props.file) || props.file.mimeType || "File"}</dd>
      <Show when={size()}><dt>Size</dt><dd>{size()}</dd></Show>
      <Show when={props.file.createdAt}><dt>Added</dt><dd>{formatFeedDay(props.file.createdAt!)}</dd></Show>
    </dl>
    {props.children}
  </div>;
}

/** The modal chrome around a preview body: focus, Tab and Esc handling, and Download. */
function PreviewDialog(props: { name: string; href: string; onClose: () => void; toolbar?: JSX.Element; children: JSX.Element }) {
  let dialog!: HTMLElement;
  let closeButton!: HTMLButtonElement;
  onMount(() => {
    const previousFocus = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        props.onClose();
      } else if (event.key === "Tab") {
        event.preventDefault();
        const controls = Array.from(dialog.querySelectorAll<HTMLElement>("button:not([disabled]), a[href]"))
          .filter((control) => control.tabIndex >= 0);
        const index = controls.findIndex((control) => control === document.activeElement);
        const next = event.shiftKey
          ? (index <= 0 ? controls.length - 1 : index - 1)
          : (index + 1) % controls.length;
        controls[next]?.focus();
      }
    };
    // A click into a preview frame would send every key, Escape included, to the frame. Take focus back
    // so Escape keeps closing the dialog; the mouse still scrolls and zooms the frame.
    const reclaimFocus = () => setTimeout(() => {
      if (document.activeElement instanceof HTMLIFrameElement) closeButton.focus();
    });
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", reclaimFocus);
    closeButton.focus();
    onCleanup(() => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", reclaimFocus);
      document.body.style.overflow = previousOverflow;
      if (previousFocus instanceof HTMLElement) previousFocus.focus();
    });
  });
  return <Portal>
    <div class="room-file-backdrop" onClick={(event) => { if (event.target === event.currentTarget) props.onClose(); }}>
      <section ref={dialog} class="room-file-dialog" role="dialog" aria-modal="true" aria-label={props.name}>
        <header class="room-file-toolbar">
          <span class="room-file-name" title={props.name}>{props.name}</span>
          {props.toolbar}
          <a class="file-download" href={props.href} download={props.name}>Download</a>
          <Button ref={closeButton} onClick={props.onClose}>Close</Button>
        </header>
        {props.children}
      </section>
    </div>
  </Portal>;
}

function createRoomFileContent(props: { room: RoomRef; file: ChatProjectFile; inline?: boolean }) {
  const href = () => roomFileHref(props.room, props.file.id);
  const kind = roomFileKind(props.file);
  const tooLarge = kind !== "other" && props.file.size > PREVIEW_LIMITS[kind];
  const abort = new AbortController();
  const fetchable = kind !== "other" && !tooLarge;
  const [content, setContent] = createSignal<Loaded | "missing" | "failed" | undefined>();
  const [checked, setChecked] = createSignal(false);
  const [showSource, setShowSource] = createSignal(false);
  const htmlLoaded = () => {
    const state = content();
    return typeof state === "object" && state.kind === "html";
  };
  const signal = props.inline ? AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]) : abort.signal;
  const fail = (error: unknown) => {
    if (abort.signal.aborted) return;
    setContent(props.inline && (error as { status?: number })?.status === 404 ? "missing" : "failed");
  };
  if (fetchable) {
    void load(props.room, props.file, kind, signal).then((loaded) => {
      if (!abort.signal.aborted) setContent(loaded);
      else if ("url" in loaded) URL.revokeObjectURL(loaded.url);
    }, fail);
  } else if (props.inline) {
    void apiFetch(href(), { signal }).then((response) => {
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 404) fail({ status: 404 });
    }, fail).finally(() => { if (!abort.signal.aborted) setChecked(true); });
  }
  onCleanup(() => {
    abort.abort();
    const loaded = content();
    if (typeof loaded === "object" && "url" in loaded) URL.revokeObjectURL(loaded.url);
  });
  const body = () => {
    const state = content();
    if (state === "missing") return null;
    if (state === "failed") return <Pane file={props.file} note="Could not load the preview." />;
    if (!state) return fetchable ? <p class="room-file-status" role="status">Loading preview…</p>
      : <Pane file={props.file} note={tooLarge ? "Too large to preview" : undefined} />;
    switch (state.kind) {
      case "image": case "pdf": return null;
      case "text": return <pre class="room-file-text">{state.text}</pre>;
      case "markdown": case "docx": return <iframe class="room-file-frame" sandbox="" title={"Preview of " + props.file.name} srcdoc={state.html} />;
      case "html": return showSource() ? <pre class="room-file-text">{state.text}</pre>
        : <iframe class="room-file-frame" sandbox="allow-scripts" title={"Preview of " + props.file.name} srcdoc={state.html} />;
      case "xlsx": case "csv": return <RoomSpreadsheetPreview sheets={state.sheets} />;
    }
  };
  const viewable = () => {
    const state = content();
    return typeof state === "object" && (state.kind === "image" || state.kind === "pdf") ? state : undefined;
  };
  const source = () => <Show when={htmlLoaded()}>
    <Button variant={showSource() ? "primary" : "secondary"} aria-pressed={showSource()} onClick={() => setShowSource((shown) => !shown)}>Source</Button>
  </Show>;
  return { href, body, source, viewable, ready: () => !!content() || checked(), missing: () => content() === "missing" };
}

export function RoomFilePreview(props: { room: RoomRef; file: ChatProjectFile; onClose: () => void }) {
  const preview = createRoomFileContent(props);
  return <Show when={preview.viewable()} fallback={
    <PreviewDialog name={props.file.name} href={preview.href()} onClose={props.onClose} toolbar={preview.source()}>
      {preview.body()}
    </PreviewDialog>
  }>
    {(loaded) => <Viewer items={[{ url: loaded().url, name: props.file.name, kind: loaded().kind, downloadUrl: preview.href() }]} onClose={props.onClose} />}
  </Show>;
}

export function RoomFilePreviewBody(props: {
  room: RoomRef;
  file: ChatProjectFile;
  onReady: (result: { missing: boolean; open?: () => void }) => void;
}) {
  const preview = createRoomFileContent({ room: props.room, file: props.file, inline: true });
  const [zoom, setZoom] = createSignal(false);
  createEffect(() => {
    if (!preview.ready()) return;
    const url = preview.viewable()?.url;
    props.onReady({ missing: preview.missing(), open: url ? () => { window.open(url, "_blank", "noopener"); } : undefined });
  });
  return <div class="room-file-inline">
    {preview.source()}
    <Show when={preview.viewable()} fallback={preview.body()}>{(loaded) => <>
      <Show when={loaded().kind === "image"} fallback={
        <Pane file={props.file}><Button onClick={() => setZoom(true)}>Open</Button></Pane>
      }>
        <button type="button" class="room-file-inline-image" onClick={() => setZoom(true)} aria-label={`Open ${props.file.name}`}>
          <img src={loaded().url} alt={props.file.name} />
        </button>
      </Show>
      <Show when={zoom()}>
        <Viewer items={[{ url: loaded().url, name: props.file.name, kind: loaded().kind, downloadUrl: preview.href() }]} onClose={() => setZoom(false)} />
      </Show>
    </>}</Show>
  </div>;
}
