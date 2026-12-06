/** Pure zoom/pan math for the viewer. Scales are fractions (1 = 100%). */
export const STEPS = [0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.5, 2, 3, 4, 6, 8];
export const MAX_SCALE = 8;
/** 100% PDF zoom = A4 at 96 dpi. */
export const PDF_PAGE_WIDTH = 794;
export const PDF_GAP = 16;
const EPS = 0.001;

export type Size = { w: number; h: number };
export type View = { s: number; tx: number; ty: number };

/** Largest scale that keeps the image in the stage minus 24px each side and 104px vertically, never above 100%. */
export function imageFit(stage: Size, natural: Size): number {
  return Math.min((stage.w - 48) / natural.w, (stage.h - 104) / natural.h, 1);
}
export const pdfFit = (stageWidth: number) => Math.min((stageWidth - 48) / PDF_PAGE_WIDTH, 1);
export const pdfMin = (fit: number) => Math.min(fit, 0.25);

export function stepZoom(current: number, direction: 1 | -1, range: { min: number; max: number }): number {
  const next = direction > 0
    ? STEPS.find((step) => step > current + EPS) ?? range.max
    : [...STEPS].reverse().find((step) => step < current - EPS) ?? range.min;
  return Math.min(range.max, Math.max(range.min, next));
}

/** A click on a fitted view zooms in; a click on a zoomed view returns to fit. */
export function clickTarget(current: number, fit: number): number {
  return current > fit + EPS ? fit : Math.max(fit * 2, 1);
}

export function clampPan(pan: { tx: number; ty: number }, scale: number, natural: Size, stage: Size) {
  const mx = Math.max(0, (natural.w * scale - stage.w) / 2);
  const my = Math.max(0, (natural.h * scale - stage.h) / 2);
  return { tx: Math.min(mx, Math.max(-mx, pan.tx)), ty: Math.min(my, Math.max(-my, pan.ty)) };
}

/** Zoom to `scale` keeping the stage point `at` (relative to the stage centre) under the pointer. */
export function zoomAround(view: View, scale: number, at: { x: number; y: number }, natural: Size, stage: Size): View {
  const k = scale / view.s;
  const pan = clampPan({ tx: at.x - (at.x - view.tx) * k, ty: at.y - (at.y - view.ty) * k }, scale, natural, stage);
  return { s: scale, ...pan };
}

/** Pages wrap into a grid once two fit side by side. */
export const isOverview = (scale: number, stageWidth: number) => PDF_PAGE_WIDTH * scale * 2 + PDF_GAP <= stageWidth - 48;

/** 1-based page whose top is the last one above the middle of the viewport. */
export function pdfCurrentPage(pageTops: number[], scrollTop: number, clientHeight: number): number {
  const middle = scrollTop + clientHeight / 2;
  let page = 1;
  pageTops.forEach((top, index) => { if (top <= middle) page = index + 1; });
  return page;
}

type Rect = { left: number; top: number; width: number; height: number };
/** Index of the page rect nearest to the point (0 when the point is over it); ties on one grid row resolve by horizontal distance. */
export function nearestPage(rects: Rect[], at: { x: number; y: number }) {
  const gap = (v: number, lo: number, size: number) => (v < lo ? lo - v : v > lo + size ? v - lo - size : 0);
  let best = -1, bestDistance = Infinity;
  rects.forEach((r, index) => {
    const dx = gap(at.x, r.left, r.width), dy = gap(at.y, r.top, r.height);
    const distance = dx * dx + dy * dy;
    if (distance < bestDistance) { bestDistance = distance; best = index; }
  });
  return best;
}
/** Scroll delta that puts the same point of a page back under the client point `at` after the page was resized/moved. */
export function pageAnchorShift(before: Rect, after: Rect, at: { x: number; y: number }) {
  const fx = (at.x - before.left) / before.width, fy = (at.y - before.top) / before.height;
  return { dx: after.left + fx * after.width - at.x, dy: after.top + fy * after.height - at.y };
}
