import type { ViewerItem } from "./Viewer";

export type StageStatus = "loading" | "ready" | "failed";
export type StageState = {
  status: StageStatus;
  pct: number;
  canZoomIn: boolean;
  canZoomOut: boolean;
  atFit: boolean;
  pdf?: { page: number; pages: number; overview: boolean };
};
export type StageControls = { zoomIn(): void; zoomOut(): void; fit(): void };
/** What the Viewer gives a stage (image or PDF): the item, plus channels for state, controls and gestures. */
export type StageProps = {
  item: ViewerItem;
  page?: number;
  /** Set by a stage when a gesture happened, so the click that ends it does not close the viewer. */
  gesture: { dragged: boolean };
  onState: (state: StageState) => void;
  controls: (controls: StageControls) => void;
  onSwipe: (direction: 1 | -1) => void;
};
export const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
