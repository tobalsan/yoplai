import { contextBridge, ipcRenderer, webFrame } from "electron";

if (process.isMainFrame && location.protocol === "http:") {
  contextBridge.exposeInMainWorld("mageDesktopFolder", {
    choose: () => ipcRenderer.invoke("desktop-folder"),
  });
  contextBridge.exposeInMainWorld("mageDesktopTheme", {
    load: (choice: unknown) => ipcRenderer.sendSync("desktop-theme", "load", choice),
    takeWaitFirstScreen: () => ipcRenderer.sendSync("desktop-theme", "wait-first-screen") === true,
    save: (choice: unknown) => ipcRenderer.sendSync("desktop-theme", "save", choice),
  });

  // Page zoom changes the CSS viewport, so it fires resize. The web shell sizes the space it
  // keeps for the native window buttons with --desktop-zoom; the main process moves the buttons.
  let zoom = 0;
  const syncZoom = () => {
    const next = webFrame.getZoomFactor();
    if (next === zoom || !document.documentElement) return;
    zoom = next;
    document.documentElement.style.setProperty("--desktop-zoom", String(next));
    ipcRenderer.send("desktop-window-buttons");
  };
  window.addEventListener("resize", syncZoom);
  document.addEventListener("DOMContentLoaded", syncZoom);
}
