import type { BrowserWindow, Point } from "electron";

// The web shell toolbar is 48 CSS px tall. Page zoom scales it, but the native window buttons
// keep their size, so their position follows the zoom to stay centred in the toolbar.
// Keep in sync with --desktop-buttons-width and --desktop-titlebar-height in apps/web/src/App.tsx.
const TOOLBAR_HEIGHT = 48;
const BUTTON_HEIGHT = 14;
const BUTTON_INSET_X = 17;

export const WINDOW_BUTTONS_CHANNEL = "desktop-window-buttons";

export function windowButtonPosition(zoomFactor: number): Point {
  const zoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
  return { x: BUTTON_INSET_X, y: Math.max(0, Math.round((TOOLBAR_HEIGHT * zoom - BUTTON_HEIGHT) / 2)) };
}

export function attachWindowButtons(win: BrowserWindow, platform: NodeJS.Platform = process.platform): void {
  // Electron only defines setWindowButtonPosition on macOS.
  if (platform !== "darwin") return;
  const contents = win.webContents;
  const update = () => {
    if (!win.isDestroyed()) win.setWindowButtonPosition(windowButtonPosition(contents.getZoomFactor()));
  };
  // The preload reports zoom changes; Chromium also restores a saved zoom for the origin on load.
  contents.ipc.on(WINDOW_BUTTONS_CHANNEL, (event) => {
    if (event.senderFrame === contents.mainFrame) update();
  });
  contents.on("did-finish-load", update);
}
