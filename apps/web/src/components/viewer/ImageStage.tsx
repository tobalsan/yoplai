import { createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import type { StageProps } from "./stage";
import { reducedMotion } from "./stage";
import { MAX_SCALE, clampPan, clickTarget, imageFit, stepZoom, zoomAround, type Size } from "./zoom";

const EPS = 0.001;
type Status = "loading" | "ready" | "failed";

/** Image on a dark stage: fit, step/click/pinch zoom around a point, drag and wheel pan, swipe at fit. */
export function ImageStage(props: StageProps) {
  let stage!: HTMLDivElement;
  const [natural, setNatural] = createSignal<Size>();
  const [box, setBox] = createSignal<Size>({ w: 0, h: 0 });
  // "fit" follows the stage size; a number is an explicit zoom.
  const [zoom, setZoom] = createSignal<"fit" | number>("fit");
  const [pan, setPan] = createSignal({ tx: 0, ty: 0 });
  const [animate, setAnimate] = createSignal(false);
  const [dragging, setDragging] = createSignal(false);
  const [status, setStatus] = createSignal<Status>("loading");

  const fit = () => { const size = natural(); return size ? Math.max(0.01, imageFit(box(), size)) : 1; };
  const scale = createMemo(() => { const z = zoom(); return z === "fit" ? fit() : z; });
  const zoomed = () => scale() > fit() + EPS;

  function apply(next: number, at = { x: 0, y: 0 }, animated = false) {
    const size = natural();
    if (!size) return;
    const target = Math.min(MAX_SCALE, Math.max(fit(), next));
    const view = zoomAround({ s: scale(), ...pan() }, target, at, size, box());
    setAnimate(animated && !reducedMotion());
    setPan({ tx: view.tx, ty: view.ty });
    if (target <= fit() + EPS) { setZoom("fit"); setPan({ tx: 0, ty: 0 }); } else setZoom(target);
  }
  const range = () => ({ min: fit(), max: MAX_SCALE });
  props.controls({
    zoomIn: () => apply(stepZoom(scale(), 1, range()), undefined, true),
    zoomOut: () => apply(stepZoom(scale(), -1, range()), undefined, true),
    fit: () => { setAnimate(!reducedMotion()); setZoom("fit"); setPan({ tx: 0, ty: 0 }); },
  });
  createEffect(() => props.onState({
    status: status(),
    pct: Math.round(scale() * 100),
    canZoomIn: status() === "ready" && scale() < MAX_SCALE - EPS,
    canZoomOut: status() === "ready" && scale() > fit() + EPS,
    atFit: !zoomed() && !pan().tx && !pan().ty,
  }));

  const stagePoint = (clientX: number, clientY: number) => {
    const rect = stage.getBoundingClientRect();
    return { x: clientX - rect.left - rect.width / 2, y: clientY - rect.top - rect.height / 2 };
  };
  const clampView = () => { const size = natural(); if (size) setPan((p) => clampPan(p, scale(), size, box())); };

  onMount(() => {
    const measure = () => { const rect = stage.getBoundingClientRect(); setBox({ w: rect.width, h: rect.height }); clampView(); };
    measure();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : undefined;
    observer?.observe(stage);
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        apply(scale() * Math.exp(-event.deltaY * 0.01), stagePoint(event.clientX, event.clientY));
      } else if (zoomed()) {
        event.preventDefault();
        setAnimate(false);
        const size = natural();
        if (size) setPan((p) => clampPan({ tx: p.tx - event.deltaX, ty: p.ty - event.deltaY }, scale(), size, box()));
      }
    };
    stage.addEventListener("wheel", wheel, { passive: false });
    onCleanup(() => { observer?.disconnect(); stage.removeEventListener("wheel", wheel); });
  });

  const pointers = new Map<number, [number, number]>();
  let start: { x: number; y: number; tx: number; ty: number; type: string; onImage: boolean } | undefined;
  let pinch: { d: number; s: number } | undefined;
  let lastTap = 0;
  let moved = false;
  const onImage = (target: EventTarget | null) => target instanceof Element && !!target.closest(".viewer-image");
  function down(event: PointerEvent) {
    if (event.button !== 0) return;
    pointers.set(event.pointerId, [event.clientX, event.clientY]);
    stage.setPointerCapture?.(event.pointerId);
    props.gesture.dragged = false;
    moved = false;
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), s: scale() };
      return;
    }
    start = { x: event.clientX, y: event.clientY, ...pan(), type: event.pointerType, onImage: onImage(event.target) };
  }
  function move(event: PointerEvent) {
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, [event.clientX, event.clientY]);
    if (pinch && pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      apply(pinch.s * (Math.hypot(a[0] - b[0], a[1] - b[1]) / pinch.d), stagePoint((a[0] + b[0]) / 2, (a[1] + b[1]) / 2));
      moved = true;
      props.gesture.dragged = true;
      return;
    }
    if (!start) return;
    const dx = event.clientX - start.x, dy = event.clientY - start.y;
    if (Math.hypot(dx, dy) > 4) { moved = true; props.gesture.dragged = true; }
    if (!moved || !zoomed()) return;
    const size = natural();
    if (!size) return;
    setAnimate(false);
    setDragging(true);
    setPan(clampPan({ tx: start.tx + dx, ty: start.ty + dy }, scale(), size, box()));
  }
  function up(event: PointerEvent) {
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);
    setDragging(false);
    if (pinch) { if (pointers.size < 2) pinch = undefined; start = undefined; return; }
    const origin = start;
    start = undefined;
    if (!origin) return;
    const dx = event.clientX - origin.x;
    if (!zoomed() && origin.type !== "mouse" && Math.abs(dx) > 60) { props.onSwipe(dx < 0 ? 1 : -1); return; }
    if (moved || event.type !== "pointerup") return;
    if (origin.onImage) {
      // The click that ends this gesture is retargeted to the stage by pointer capture: keep it from closing.
      props.gesture.dragged = true;
      const now = Date.now();
      const toggle = () => apply(clickTarget(scale(), fit()), stagePoint(event.clientX, event.clientY), true);
      if (origin.type === "mouse") toggle();
      else { if (now - lastTap < 300) toggle(); lastTap = now; }
    }
  }

  return <div ref={stage} class="viewer-stage viewer-image-stage" data-backdrop tabindex="-1"
    classList={{ "is-zoomed": zoomed(), "is-dragging": dragging() }}
    onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
    <img class="viewer-image" src={props.item.url} alt={props.item.name} draggable={false}
      style={natural() ? {
        width: natural()!.w + "px", height: natural()!.h + "px", visibility: status() === "ready" ? "visible" : "hidden",
        transition: animate() ? "transform 180ms cubic-bezier(.2,.8,.2,1)" : "none",
        transform: `translate(-50%, -50%) translate(${pan().tx}px, ${pan().ty}px) scale(${scale()})`,
      } : { visibility: "hidden" }}
      onLoad={(event) => {
        const image = event.currentTarget;
        setNatural({ w: image.naturalWidth || 1, h: image.naturalHeight || 1 });
        setStatus("ready");
      }}
      onError={() => setStatus("failed")} />
  </div>;
}
