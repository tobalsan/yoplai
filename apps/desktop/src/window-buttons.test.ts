import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { describe, expect, it, vi } from "vitest";
import { attachWindowButtons, WINDOW_BUTTONS_CHANNEL, windowButtonPosition } from "./window-buttons.js";

function fakeWindow(zoom: () => number) {
  const contents = Object.assign(new EventEmitter(), { ipc: new EventEmitter(), mainFrame: {}, getZoomFactor: zoom });
  const setWindowButtonPosition = vi.fn();
  const win = { webContents: contents, isDestroyed: () => false, setWindowButtonPosition } as unknown as BrowserWindow;
  return { win, contents, setWindowButtonPosition };
}

describe("windowButtonPosition", () => {
  it("centres the 14 pt buttons in the 48 px toolbar at any zoom", () => {
    expect(windowButtonPosition(1)).toEqual({ x: 17, y: 17 });
    expect(windowButtonPosition(0.5)).toEqual({ x: 17, y: 5 });
    expect(windowButtonPosition(1.5)).toEqual({ x: 17, y: 29 });
  });

  it("never moves the buttons above the window edge", () => {
    expect(windowButtonPosition(0.25)).toEqual({ x: 17, y: 0 });
    expect(windowButtonPosition(Number.NaN)).toEqual({ x: 17, y: 17 });
  });
});

describe("attachWindowButtons", () => {
  it("moves the buttons on load and when the main frame reports a zoom change", () => {
    let zoom = 0.5;
    const { win, contents, setWindowButtonPosition } = fakeWindow(() => zoom);
    attachWindowButtons(win, "darwin");
    contents.emit("did-finish-load");
    expect(setWindowButtonPosition).toHaveBeenLastCalledWith({ x: 17, y: 5 });
    zoom = 1;
    contents.ipc.emit(WINDOW_BUTTONS_CHANNEL, { senderFrame: contents.mainFrame });
    expect(setWindowButtonPosition).toHaveBeenLastCalledWith({ x: 17, y: 17 });
    contents.ipc.emit(WINDOW_BUTTONS_CHANNEL, { senderFrame: {} });
    expect(setWindowButtonPosition).toHaveBeenCalledTimes(2);
  });

  it("does nothing outside macOS", () => {
    const { win, contents, setWindowButtonPosition } = fakeWindow(() => 1);
    attachWindowButtons(win, "linux");
    contents.emit("did-finish-load");
    expect(contents.listenerCount("did-finish-load")).toBe(0);
    expect(setWindowButtonPosition).not.toHaveBeenCalled();
  });
});
