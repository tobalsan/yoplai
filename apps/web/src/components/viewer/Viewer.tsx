import { Icon, type IconName } from "../ui/Icon";
import { For, Match, Show, Switch, createEffect, createMemo, createSignal, on, onCleanup, onMount } from "solid-js";
import { Portal } from "solid-js/web";
import { ImageStage } from "./ImageStage";
import { PdfStage } from "./PdfStage";
import type { StageControls, StageState } from "./stage";
import "./Viewer.css";

export type ViewerItem = { url: string; name: string; kind: "image" | "pdf"; downloadUrl?: string };
export type ViewerProps = {
  items: ViewerItem[];
  index?: number;
  /** 1-based page a PDF opens on. */
  page?: number;
  onClose: () => void;
};

const icon = (name: IconName) => <Icon name={name} aria-hidden="true" />;
const FOCUSABLE = "button:not(:disabled), a[href]";

/** Full-screen, dark, zoomable viewer for images and PDFs; Tab, Esc and focus restore behave like a modal dialog. */
export function Viewer(props: ViewerProps) {
  let root!: HTMLDivElement;
  let closeButton!: HTMLButtonElement;
  const [index, setIndex] = createSignal(Math.min(Math.max(props.index ?? 0, 0), props.items.length - 1));
  const item = createMemo(() => props.items[index()]);
  const many = () => props.items.length > 1;
  const [state, setState] = createSignal<StageState>({ status: "loading", pct: 100, canZoomIn: false, canZoomOut: false, atFit: true });
  const [controls, setControls] = createSignal<StageControls>();
  const gesture = { dragged: false };
  const [phone, setPhone] = createSignal(false);

  const go = (direction: 1 | -1) => {
    const next = index() + direction;
    if (next >= 0 && next < props.items.length) setIndex(next);
  };
  // A new item starts loading; its stage reports again.
  createEffect(on(index, () => { setState({ status: "loading", pct: 100, canZoomIn: false, canZoomOut: false, atFit: true }); setControls(undefined); }, { defer: true }));

  const counter = () => {
    const parts: string[] = [];
    if (many()) parts.push(`${index() + 1} / ${props.items.length}`);
    const pdf = state().pdf;
    if (item().kind === "pdf" && pdf) parts.push(pdf.overview ? `${pdf.pages} pages` : `Page ${pdf.page} of ${pdf.pages}`);
    return parts.join(" · ");
  };

  onMount(() => {
    const previousFocus = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const query = typeof matchMedia === "function" ? matchMedia("(max-width: 640px)") : undefined;
    const syncPhone = () => setPhone(!!query?.matches);
    syncPhone();
    query?.addEventListener?.("change", syncPhone);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        props.onClose();
      } else if (event.key === "Tab") {
        event.preventDefault();
        const items = Array.from(root.querySelectorAll<HTMLElement>("*")).filter((element) => element.matches(FOCUSABLE));
        const at = items.indexOf(document.activeElement as HTMLElement);
        const step = event.shiftKey ? -1 : 1;
        (items[at < 0 ? (step > 0 ? 0 : items.length - 1) : (at + step + items.length) % items.length] ?? closeButton).focus();
      } else if (event.ctrlKey || event.metaKey || event.altKey) {
        return;
      } else if (event.key === "ArrowLeft" && many()) { event.preventDefault(); go(-1); }
      else if (event.key === "ArrowRight" && many()) { event.preventDefault(); go(1); }
      else if (event.key === "+" || event.key === "=") { event.preventDefault(); controls()?.zoomIn(); }
      else if (event.key === "-" || event.key === "_") { event.preventDefault(); controls()?.zoomOut(); }
      else if (event.key === "0") { event.preventDefault(); controls()?.fit(); }
    };
    window.addEventListener("keydown", onKeyDown, true);
    closeButton.focus();
    onCleanup(() => {
      window.removeEventListener("keydown", onKeyDown, true);
      query?.removeEventListener?.("change", syncPhone);
      document.body.style.overflow = previousOverflow;
      if (previousFocus instanceof HTMLElement) previousFocus.focus();
    });
  });

  const disabled = () => state().status !== "ready";
  const navigation = (direction: 1 | -1, className: string) => <button type="button" class={className} disabled={direction < 0 ? index() === 0 : index() === props.items.length - 1}
    aria-label={direction < 0 ? "Previous" : "Next"} title={direction < 0 ? "Previous (←)" : "Next (→)"} onClick={() => go(direction)}>
    {icon(direction < 0 ? "chevron-left" : "chevron-right")}
  </button>;

  return <Portal>
    <div ref={root} class="viewer" data-backdrop onMouseDown={() => {
      // A click or drag on the content must never leave focus outside the dialog.
      queueMicrotask(() => { if (!root.contains(document.activeElement) || document.activeElement === root) closeButton.focus(); });
    }} onClick={(event) => {
      if (!gesture.dragged && event.target instanceof Element && event.target.hasAttribute("data-backdrop")) props.onClose();
    }}>
      <section class="viewer-dialog" role="dialog" aria-modal="true" aria-label={item().name}>
        <header class="viewer-bar">
          <div class="viewer-title">
            <span class="viewer-name" title={item().name}>{item().name}</span>
            <span class="viewer-count">{counter()}</span>
          </div>
          <a class="viewer-button" href={item().downloadUrl ?? item().url} download={item().name} aria-label="Download" title="Download">{icon("download")}</a>
          <button ref={closeButton} type="button" class="viewer-button" aria-label="Close" title="Close (Esc)" onClick={props.onClose}>{icon("x")}</button>
        </header>
        <div class="viewer-body">
          <For each={[item()]}>{(current) => {
            const stageProps = {
              item: current, page: props.page, gesture,
              onState: setState, controls: setControls, onSwipe: go,
            };
            return <Switch>
              <Match when={current.kind === "pdf"}><PdfStage {...stageProps} /></Match>
              <Match when={current.kind === "image"}><ImageStage {...stageProps} /></Match>
            </Switch>;
          }}</For>
          <Show when={state().status === "loading"}><p class="viewer-status" role="status">Loading…</p></Show>
          <Show when={state().status === "failed"}><div class="viewer-status" role="alert">
            <p>Couldn't load this file.</p>
            <a class="viewer-link" href={item().downloadUrl ?? item().url} download={item().name}>Download file</a>
          </div></Show>
          <Show when={many() && !phone()}>{navigation(-1, "viewer-nav viewer-prev")}{navigation(1, "viewer-nav viewer-next")}</Show>
          <div class="viewer-tools" role="toolbar" aria-label="Zoom">
            <Show when={many() && phone()}>{navigation(-1, "viewer-button")}</Show>
            <button type="button" class="viewer-button" aria-label="Zoom out" title="Zoom out (−)" disabled={disabled() || !state().canZoomOut} onClick={() => controls()?.zoomOut()}>{icon("minus")}</button>
            <output class="viewer-percent" aria-live="polite">{state().pct}%</output>
            <button type="button" class="viewer-button" aria-label="Zoom in" title="Zoom in (+)" disabled={disabled() || !state().canZoomIn} onClick={() => controls()?.zoomIn()}>{icon("plus")}</button>
            <button type="button" class="viewer-button viewer-fit" aria-label="Fit to screen" title="Fit to screen (0)" disabled={disabled() || state().atFit} onClick={() => controls()?.fit()}>Fit</button>
            <Show when={many() && phone()}>{navigation(1, "viewer-button")}</Show>
          </div>
        </div>
      </section>
    </div>
  </Portal>;
}
