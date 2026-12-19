import type { BrowserWindow } from "electron";
import { expect, it, vi } from "vitest";
import { attachDesktopFolderPicker } from "./desktop-folder.js";

it("returns the chosen directory, handles cancellation and refuses a foreign frame", async () => {
  const origin = "http://127.0.0.1:7000";
  const frame = { url: origin + "/chat/pom", origin, detached: false };
  const handle = vi.fn();
  const window = { webContents: { mainFrame: frame, getURL: () => frame.url, on: vi.fn(), ipc: { handle } } };
  const showOpenDialog = vi.fn()
    .mockResolvedValueOnce({ canceled: false, filePaths: ["/Users/alex/code/example"] })
    .mockResolvedValueOnce({ canceled: true, filePaths: [] });
  attachDesktopFolderPicker(window as unknown as BrowserWindow, () => origin, showOpenDialog);
  expect(handle).toHaveBeenCalledWith("desktop-folder", expect.any(Function));
  const choose = handle.mock.calls[0][1];
  expect(await choose({ senderFrame: { ...frame } })).toBeNull();
  expect(await choose({ senderFrame: frame })).toBe("/Users/alex/code/example");
  expect(await choose({ senderFrame: frame })).toBeNull();
  expect(showOpenDialog).toHaveBeenCalledTimes(2);
  expect(showOpenDialog).toHaveBeenCalledWith(window, { properties: ["openDirectory", "createDirectory"] });
});
