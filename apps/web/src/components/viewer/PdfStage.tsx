import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { PDF_PAGE_CAP, openPdf, type PdfDocument } from "./pdf";
import type { StageProps } from "./stage";
import { MAX_SCALE, PDF_PAGE_WIDTH, clickTarget, isOverview, pageAnchorShift, pdfCurrentPage, pdfFit, pdfMin, stepZoom } from "./zoom";

const EPS = 0.001;
const MAX_PIXEL_WIDTH = 8192;
const RERENDER_DELAY = 150;

/** Stacked PDF pages in a native scroll area. Zoom changes page width; canvases are re-rendered sharp, debounced. */
export function PdfStage(props: StageProps) {
  let stage!: HTMLDivElement;
  let scroller!: HTMLDivElement;
  const [doc, setDoc] = createSignal<PdfDocument>();
  const [status, setStatus] = createSignal<"loading" | "ready" | "failed">("loading");
  const [boxWidth, setBoxWidth] = createSignal(0);
  const [boxHeight, setBoxHeight] = createSignal(0);
  const [zoom, setZoom] = createSignal<"fit" | number>("fit");
  const [page, setPage] = createSignal(1);
  const [dragging, setDragging] = createSignal(false);

  const fit = () => Math.max(0.01, pdfFit(boxWidth()));
  const scale = createMemo(() => { const z = zoom(); return z === "fit" ? fit() : z; });
  const overview = () => isOverview(scale(), boxWidth());
  const min = () => pdfMin(fit());

  const controller = new AbortController();
  openPdf(props.item.url, controller.signal).then((opened) => {
    if (controller.signal.aborted) { opened.destroy(); return; }
    setDoc(opened);
    setStatus("ready");
  }, () => { if (!controller.signal.aborted) setStatus("failed"); });

  let renderGeneration = 0;
  let renderTimer: ReturnType<typeof setTimeout> | undefined;
  const rendered = new Map<number, number>();
  const pageElements = () => Array.from(scroller.querySelectorAll<HTMLElement>(".viewer-page"));
  /** Draws the pages near the viewport at the current zoom × devicePixelRatio; far pages are released. */
  async function renderNear() {
    const opened = doc();
    if (!opened) return;
    const generation = ++renderGeneration;
    const target = Math.min(MAX_PIXEL_WIDTH, Math.round(PDF_PAGE_WIDTH * scale() * (window.devicePixelRatio || 1)));
    const top = scroller.scrollTop, height = scroller.clientHeight;
    const elements = pageElements();
    for (const [index, element] of elements.entries()) {
      const near = element.offsetTop + element.offsetHeight >= top - height && element.offsetTop <= top + height * 2;
      if (!near) {
        if (rendered.delete(index)) element.replaceChildren();
        continue;
      }
      if (rendered.get(index) === target) continue;
      const canvas = document.createElement("canvas");
      canvas.className = "viewer-canvas";
      try {
        await opened.render(index, canvas, target);
      } catch { if (generation === renderGeneration) setStatus("failed"); return; }
      if (generation !== renderGeneration) return;
      element.replaceChildren(canvas);
      rendered.set(index, target);
    }
  }
  const scheduleRender = () => { clearTimeout(renderTimer); renderTimer = setTimeout(() => { void renderNear(); }, RERENDER_DELAY); };

  function updatePage() {
    setPage(pdfCurrentPage(pageElements().map((element) => element.offsetTop), scroller.scrollTop, scroller.clientHeight));
  }

  /** Zoom keeping the page point under `at` (relative to the stage centre) in place; margins and gaps do not scale. */
  function zoomTo(next: number, at = { x: 0, y: 0 }) {
    const target = Math.min(MAX_SCALE, Math.max(min(), next));
    const stageRect = stage.getBoundingClientRect();
    const px = stageRect.left + stageRect.width / 2 + at.x, py = stageRect.top + stageRect.height / 2 + at.y;
    const elements = pageElements();
    const rectOf = (element: HTMLElement) => { const r = element.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; };
    let anchor: { element: HTMLElement; before: ReturnType<typeof rectOf> } | undefined;
    let best = Infinity;
    for (const element of elements) {
      const r = rectOf(element);
      const distance = py < r.top ? r.top - py : py > r.top + r.height ? py - r.top - r.height : 0;
      if (distance < best) { best = distance; anchor = { element, before: r }; }
    }
    const k = target / scale();
    const W = boxWidth(), H = boxHeight();
    const ax = scroller.scrollLeft + W / 2 + at.x, ay = scroller.scrollTop + H / 2 + at.y;
    setZoom(Math.abs(target - fit()) < EPS ? "fit" : target);
    if (anchor && anchor.before.width > 0) {
      const shift = pageAnchorShift(anchor.before, rectOf(anchor.element), { x: px, y: py });
      scroller.scrollLeft += shift.dx;
      scroller.scrollTop += shift.dy;
    } else {
      scroller.scrollLeft = ax * k - W / 2 - at.x;
      scroller.scrollTop = ay * k - H / 2 - at.y;
    }
    updatePage();
    scheduleRender();
  }
  const range = () => ({ min: min(), max: MAX_SCALE });
  props.controls({
    zoomIn: () => zoomTo(stepZoom(scale(), 1, range())),
    zoomOut: () => zoomTo(stepZoom(scale(), -1, range())),
    fit: () => zoomTo(fit()),
  });
  createEffect(() => props.onState({
    status: status(),
    pct: Math.round(scale() * 100),
    canZoomIn: status() === "ready" && scale() < MAX_SCALE - EPS,
    canZoomOut: status() === "ready" && scale() > min() + EPS,
    atFit: Math.abs(scale() - fit()) < EPS,
    pdf: doc() ? { page: page(), pages: doc()!.pages.length, overview: overview() } : undefined,
  }));

  const stagePoint = (clientX: number, clientY: number) => {
    const rect = stage.getBoundingClientRect();
    return { x: clientX - rect.left - rect.width / 2, y: clientY - rect.top - rect.height / 2 };
  };

  onMount(() => {
    const measure = () => { const rect = stage.getBoundingClientRect(); setBoxWidth(rect.width); setBoxHeight(rect.height); scheduleRender(); };
    measure();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : undefined;
    observer?.observe(stage);
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      zoomTo(scale() * Math.exp(-event.deltaY * 0.01), stagePoint(event.clientX, event.clientY));
    };
    stage.addEventListener("wheel", wheel, { passive: false });
    onCleanup(() => { observer?.disconnect(); stage.removeEventListener("wheel", wheel); });
  });
  // Pages appear once the document is known: land on the requested page, then draw.
  let landed = false;
  createEffect(() => {
    if (!doc() || landed) return;
    queueMicrotask(() => {
      if (landed) return;
      landed = true;
      const target = pageElements()[Math.max(0, (props.page ?? 1) - 1)];
      if (target) scroller.scrollTop = Math.max(0, target.offsetTop - 24);
      updatePage();
      void renderNear();
    });
  });
  onCleanup(() => {
    controller.abort();
    clearTimeout(renderTimer);
    renderGeneration++;
    doc()?.destroy();
  });

  const pointers = new Map<number, [number, number]>();
  let start: { x: number; y: number; left: number; top: number; type: string; page?: Element } | undefined;
  let pinch: { d: number; s: number } | undefined;
  let lastTap = 0;
  let last = { x: 0, y: 0 };
  let moved = false;
  function down(event: PointerEvent) {
    if (event.button !== 0) return;
    pointers.set(event.pointerId, [event.clientX, event.clientY]);
    props.gesture.dragged = false;
    moved = false;
    last = { x: event.clientX, y: event.clientY };
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), s: scale() };
      return;
    }
    if (event.pointerType === "mouse") stage.setPointerCapture?.(event.pointerId);
    start = {
      x: event.clientX, y: event.clientY, left: scroller.scrollLeft, top: scroller.scrollTop, type: event.pointerType,
      page: event.target instanceof Element ? event.target.closest(".viewer-page") ?? undefined : undefined,
    };
  }
  function move(event: PointerEvent) {
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, [event.clientX, event.clientY]);
    if (pinch && pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      zoomTo(pinch.s * (Math.hypot(a[0] - b[0], a[1] - b[1]) / pinch.d), stagePoint((a[0] + b[0]) / 2, (a[1] + b[1]) / 2));
      moved = true;
      props.gesture.dragged = true;
      return;
    }
    last = { x: event.clientX, y: event.clientY };
    if (!start) return;
    const dx = event.clientX - start.x, dy = event.clientY - start.y;
    if (Math.hypot(dx, dy) > 4) { moved = true; props.gesture.dragged = true; }
    if (moved && start.type === "mouse") {
      setDragging(true);
      scroller.scrollLeft = start.left - dx;
      scroller.scrollTop = start.top - dy;
    }
  }
  function up(event: PointerEvent) {
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);
    setDragging(false);
    if (pinch) { if (pointers.size < 2) pinch = undefined; start = undefined; return; }
    const origin = start;
    start = undefined;
    if (!origin) return;
    // Swipe at fit on touch. Native scrolling may cancel the pointer, so a cancel uses the last move.
    const end = event.type === "pointerup" ? { x: event.clientX, y: event.clientY } : last;
    const sx = end.x - origin.x, sy = end.y - origin.y;
    if (origin.type !== "mouse" && scale() <= fit() + EPS && Math.abs(sx) > 60 && Math.abs(sx) > 1.5 * Math.abs(sy)) { props.onSwipe(sx < 0 ? 1 : -1); return; }
    if (moved || event.type !== "pointerup" || !origin.page) return;
    props.gesture.dragged = true;
    const toggle = () => zoomTo(clickTarget(scale(), fit()), stagePoint(event.clientX, event.clientY));
    const now = Date.now();
    if (origin.type === "mouse") toggle();
    else { if (now - lastTap < 300) toggle(); lastTap = now; }
  }

  return <div ref={stage} class="viewer-stage viewer-pdf-stage" data-backdrop tabindex="-1" classList={{ "is-zoomed": scale() > fit() + EPS, "is-dragging": dragging() }}
    onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
    <div ref={scroller} class="viewer-pages" data-backdrop classList={{ "is-overview": overview() }} tabindex="-1" style={{ "--page-w": Math.round(PDF_PAGE_WIDTH * scale()) + "px" }}
      onScroll={() => { updatePage(); scheduleRender(); }}>
      <Show when={doc() && doc()!.totalPages > PDF_PAGE_CAP}>
        <p class="viewer-note">{`Showing the first ${PDF_PAGE_CAP} of ${doc()!.totalPages} pages. Download the file for all pages.`}</p>
      </Show>
      <For each={doc()?.pages ?? []}>{(size, index) =>
        <div class="viewer-page" role="img" aria-label={`Page ${index() + 1} of ${doc()!.pages.length}`} style={{ "aspect-ratio": `${size.w} / ${size.h}` }} />}</For>
    </div>
  </div>;
}
