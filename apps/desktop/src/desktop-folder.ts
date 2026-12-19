import type { BrowserWindow, OpenDialogOptions, OpenDialogReturnValue } from "electron";
import { isCurrentFrame } from "./desktop-theme.js";

export function attachDesktopFolderPicker(
  win: BrowserWindow,
  activeOrigin: () => string | undefined,
  showOpenDialog: (win: BrowserWindow, options: OpenDialogOptions) => Promise<OpenDialogReturnValue>,
): void {
  const contents = win.webContents;
  let navigation = 0;
  let navigating = false;
  contents.on("did-start-navigation", (event) => {
    if (event.isMainFrame && !event.isSameDocument) {
      navigation++;
      navigating = true;
    }
  });
  contents.on("did-frame-navigate", (_event, _url, _code, _status, isMainFrame) => {
    if (isMainFrame) navigating = false;
  });
  contents.on("did-stop-loading", () => { navigating = false; });
  contents.ipc.handle("desktop-folder", async (event) => {
    const origin = activeOrigin();
    const frame = event.senderFrame;
    if (navigating || !isCurrentFrame(contents, frame, origin)) return null;
    const generation = navigation;
    const result = await showOpenDialog(win, { properties: ["openDirectory", "createDirectory"] });
    if (result.canceled || generation !== navigation || origin !== activeOrigin() ||
        !isCurrentFrame(contents, frame, origin)) return null;
    return result.filePaths[0] ?? null;
  });
}
