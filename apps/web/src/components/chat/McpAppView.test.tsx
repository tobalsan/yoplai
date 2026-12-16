// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getByRole, getByText, getByTitle, queryByRole, queryByText, queryByTitle } from "@testing-library/dom";
import { render } from "solid-js/web";
import { createSignal } from "solid-js";
import type { McpAppFile } from "@mage/shared/types";
import { McpAppView } from "./McpAppView";

vi.mock("../viewer/pdf", () => ({ openPdf: vi.fn(() => new Promise(() => {})), PDF_PAGE_CAP: 50, PDF_LIMIT: 25 * 1024 * 1024 }));

const { loadView, loadData, openFile, relay, log } = vi.hoisted(() => ({ loadView: vi.fn(), loadData: vi.fn(), openFile: vi.fn(), relay: vi.fn(), log: vi.fn() }));
vi.mock("../../api/mcp-apps", () => ({ loadMcpAppView: loadView, loadMcpAppData: loadData, openMcpAppFile: openFile, relayMcpAppRequest: relay, logMcpAppEvent: log }));

const origin = "https://apps.example.test";
const view = {
  available: true,
  sandboxUrl: `${origin}/sandbox/ticket`,
  appsOrigin: origin,
  server: "boards",
  toolName: "draw",
  args: { title: "Roadmap" },
  result: { content: [{ type: "text", text: "Board created" }], structuredContent: { board: 7 } },
  csp: { connectDomains: [], resourceDomains: [] },
  prefersBorder: true,
};
let container: HTMLDivElement;
let dispose: () => void;
const settle = async () => { await Promise.resolve(); await Promise.resolve(); };
function send(frame: HTMLIFrameElement, message: unknown, source = frame.contentWindow, messageOrigin = origin) {
  window.dispatchEvent(new MessageEvent("message", { data: message, source, origin: messageOrigin }));
}
function initialize(frame: HTMLIFrameElement) {
  send(frame, { jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready" });
  send(frame, { jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { protocolVersion: "2026-01-26" } });
  send(frame, { jsonrpc: "2.0", method: "ui/notifications/initialized" });
}
function blankTab() {
  const document = window.document.implementation.createHTMLDocument();
  const navigations: { url: string; referrerPolicy: string }[] = [];
  document.addEventListener("click", (event) => {
    if (event.target instanceof HTMLAnchorElement) {
      event.preventDefault();
      navigations.push({ url: event.target.href, referrerPolicy: event.target.referrerPolicy });
    }
  });
  return { opener: window, document, navigations, location: { href: "about:blank" }, close: vi.fn() };
}
function mount(callId: () => string = () => "call-1", text: () => string = () => "Board created", agentId: () => string = () => "agent", sessionId: () => string = () => "chat", options: { mode?: "inline" | "panel"; viewKey?: () => string; onDisplayMode?: (mode: "inline" | "fullscreen") => void; onUserMessage?: (text: string) => Promise<void>; fileOf?: (callId: string) => McpAppFile | undefined; onShown?: (callId: string | undefined) => void } = {}) {
  container = document.createElement("div");
  document.body.append(container);
  dispose = render(() => <McpAppView agentId={agentId()} sessionId={sessionId()} viewKey={options.viewKey?.() ?? "boards\nui://boards/view"} callId={callId} mode={options.mode ?? "inline"} onDisplayMode={options.onDisplayMode} onUserMessage={options.onUserMessage} fileOf={options.fileOf} onShown={options.onShown} text={text()} />, container);
}

describe("MCP App view host", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    loadView.mockReset().mockResolvedValue(view);
    loadData.mockReset().mockResolvedValue({ args: { title: "Updated roadmap" }, result: { content: [{ type: "text", text: "Box added" }] } });
    openFile.mockReset().mockResolvedValue({ url: `${origin}/open/file-ticket` });
    relay.mockReset().mockResolvedValue({ jsonrpc: "2.0", id: 28, result: {} });
    log.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => { dispose?.(); container?.remove(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("opens a blank tab synchronously before requesting the shown file's browser URL", async () => {
    const tab = blankTab();
    const popup = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    openFile.mockImplementationOnce(async () => {
      expect(popup).toHaveBeenCalledWith("about:blank");
      expect(tab.opener).toBeNull();
      return { url: `${origin}/open/file-ticket` };
    });
    loadView.mockResolvedValueOnce({ ...view, server: "yoplai" });
    mount(undefined, undefined, undefined, undefined, { fileOf: () => ({ fileId: "report", filename: "report.html", mimeType: "text/html", size: 32 }) });
    expect(queryByRole(container, "button", { name: "Open in browser" })).toBeNull();
    await settle();
    getByRole(container, "button", { name: "Open in browser" }).click();
    await settle();
    expect(openFile.mock.calls[0].slice(0, 3)).toEqual(["agent", "chat", "call-1"]);
    expect(tab.navigations).toEqual([{ url: `${origin}/open/file-ticket`, referrerPolicy: "no-referrer" }]);
    expect(tab.close).not.toHaveBeenCalled();
  });

  it("closes a hung browser request after 15 seconds while the file view remains usable", async () => {
    let finish!: (value: { url: string }) => void;
    openFile.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const tab = { opener: window, location: { href: "about:blank" }, close: vi.fn() };
    vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    loadView.mockResolvedValueOnce({ ...view, server: "yoplai" });
    mount(undefined, undefined, undefined, undefined, { fileOf: () => ({ fileId: "report", filename: "report.html", mimeType: "text/html", size: 32 }) });
    await settle();
    const frame = getByTitle(container, "report.html file view") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    getByRole(container, "button", { name: "Open in browser" }).click();
    send(frame, { jsonrpc: "2.0", id: "still-alive", method: "ping" });
    expect(post.mock.calls.at(-1)?.[0]).toEqual({ jsonrpc: "2.0", id: "still-alive", result: {} });
    await vi.advanceTimersByTimeAsync(15000);
    expect(tab.close).toHaveBeenCalledOnce();
    expect(openFile.mock.calls[0][3].aborted).toBe(true);
    expect(getByText(container, "Could not open the file")).toBeTruthy();
    expect(getByRole(container, "link", { name: "Download" })).toBeTruthy();
    expect(queryByText(container, "View unavailable")).toBeNull();
    finish({ url: `${origin}/open/late-ticket` });
    await settle();
    expect(tab.location.href).toBe("about:blank");
  });

  it.each([
    ["report.html", "text/html; charset=utf-8", true],
    ["report.htm", "application/octet-stream", true],
    ["notes.md", "application/octet-stream", false],
    ["notes.markdown", "", false],
    ["notes.txt", "text/markdown", false],
    ["report.pdf", "application/octet-stream", true],
    ["picture.png", "image/png", true],
    ["picture.JPG", "", true],
    ["picture.gif", "image/gif", true],
    ["picture.webp", "image/webp", true],
    ["diagram.svg", "image/svg+xml", true],
    ["data.json", "application/json", true],
    ["data.csv", "text/csv", true],
    ["script.ts", "application/octet-stream", true],
    ["report.html", "text/plain", true],
    ["picture.png", "application/zip", false],
    ["document.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", false],
  ] as const)("offers Open in browser for supported %s (%s): %s", async (filename, mimeType, supported) => {
    loadView.mockResolvedValueOnce({ ...view, server: "yoplai" });
    mount(undefined, undefined, undefined, undefined, { mode: "panel", fileOf: () => ({ fileId: "file", filename, mimeType, size: 12 }) });
    expect(queryByRole(container, "button", { name: "Open in browser" })).toBeNull();
    await settle();
    expect(!!queryByRole(container, "button", { name: "Open in browser" })).toBe(supported);
  });
  it.each(["external app", "unavailable view"])("hides Open in browser for an %s", async (state) => {
    if (state === "unavailable view") loadView.mockResolvedValueOnce({ available: false, reason: "apps_unavailable" });
    mount(undefined, undefined, undefined, undefined, { mode: "panel", fileOf: () => ({ fileId: "report", filename: "report.html", mimeType: "text/html", size: 12 }) });
    await settle();
    expect(queryByRole(container, "button", { name: "Open in browser" })).toBeNull();
    expect(getByRole(container, "link", { name: "Download" })).toBeTruthy();
  });
  it("explains blocked pop-ups without requesting a file ticket", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    loadView.mockResolvedValueOnce({ ...view, server: "yoplai" });
    mount(undefined, undefined, undefined, undefined, { fileOf: () => ({ fileId: "report", filename: "report.pdf", mimeType: "application/pdf", size: 12 }) });
    await settle();
    getByRole(container, "button", { name: "Open in browser" }).click();
    expect(getByText(container, "Allow pop-ups to open the file")).toBeTruthy();
    expect(openFile).not.toHaveBeenCalled();
  });
  it.each(["request error", "unavailable file"])("closes the blank tab on %s and retains the file view", async (failure) => {
    const tab = { opener: window, location: { href: "about:blank" }, close: vi.fn() };
    vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    if (failure === "request error") openFile.mockRejectedValueOnce(new Error("File unavailable"));
    else openFile.mockResolvedValueOnce({ available: false, reason: "file_unavailable" });
    loadView.mockResolvedValueOnce({ ...view, server: "yoplai" });
    mount(undefined, undefined, undefined, undefined, { fileOf: () => ({ fileId: "report", filename: "report.pdf", mimeType: "application/pdf", size: 12 }) });
    await settle();
    getByRole(container, "button", { name: "Open in browser" }).click();
    await settle();
    expect(tab.close).toHaveBeenCalledOnce();
    expect(tab.location.href).toBe("about:blank");
    expect(getByText(container, "Could not open the file")).toBeTruthy();
    expect(getByRole(container, "link", { name: "Download" })).toBeTruthy();
    expect(queryByText(container, "View unavailable")).toBeNull();
  });
  it("requests the call whose file the header shows before and after a reused view updates", async () => {
    const files: Record<string, McpAppFile> = {
      "call-1": { fileId: "first", filename: "report.html", mimeType: "text/html", size: 12, title: "Original" },
      "call-2": { fileId: "second", filename: "report.html", mimeType: "text/html", size: 24, title: "Revised" },
    };
    vi.spyOn(window, "open").mockImplementation(() => blankTab() as unknown as Window);
    loadView.mockResolvedValueOnce({ ...view, server: "yoplai" });
    let update!: (value: unknown) => void;
    loadData.mockImplementationOnce(() => new Promise((resolve) => { update = resolve; }));
    const [callId, setCallId] = createSignal("call-1");
    mount(callId, undefined, undefined, undefined, { fileOf: (id) => files[id] });
    await settle();
    initialize(getByTitle(container, "Original file view") as HTMLIFrameElement);
    setCallId("call-2");
    await settle();
    expect(getByText(container, "Original")).toBeTruthy();
    getByRole(container, "button", { name: "Open in browser" }).click();
    await settle();
    update({ args: {}, result: { content: [{ type: "text", text: "Revised" }] } });
    await settle();
    expect(getByText(container, "Revised")).toBeTruthy();
    getByRole(container, "button", { name: "Open in browser" }).click();
    await settle();
    expect(openFile.mock.calls.map((call) => call.slice(0, 3))).toEqual([["agent", "chat", "call-1"], ["agent", "chat", "call-2"]]);
  });

  it("describes the file and offers its original download before reporting initialized delivery", async () => {
    const shown = vi.fn();
    mount(undefined, undefined, undefined, undefined, {
      fileOf: () => ({ fileId: "file-one", filename: "report.svg", mimeType: "image/svg+xml", size: 957, title: "Weekly report" }),
      onShown: shown,
    });
    await settle();
    expect(getByText(container, "Weekly report").getAttribute("title")).toBe("Weekly report");
    expect(getByText(container, "SVG · 957 B")).toBeTruthy();
    const download = getByRole(container, "link", { name: "Download" });
    expect(download.getAttribute("href")).toBe("/api/media/download/file-one");
    expect(download.hasAttribute("download")).toBe(true);
    expect(queryByText(container, "MCP App")).toBeNull();
    expect(shown).not.toHaveBeenCalled();
    const frame = getByTitle(container, "Weekly report file view") as HTMLIFrameElement;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    const deliveryMethods: string[] = [];
    shown.mockImplementation(() => { deliveryMethods.push(post.mock.calls.at(-1)?.[0].method); });
    initialize(frame);
    expect(shown.mock.calls).toEqual([["call-1"]]);
    expect(deliveryMethods).toEqual(["ui/notifications/tool-result"]);
  });
  it("changes the file header and shown report only after delivering the new result to the existing frame", async () => {
    const files: Record<string, McpAppFile> = {
      "call-1": { fileId: "first", filename: "report.md", mimeType: "text/markdown", size: 957, title: "First report" },
      "call-2": { fileId: "second", filename: "report.md", mimeType: "text/markdown", size: 1200, title: "Revised report" },
    };
    let finish!: (value: unknown) => void;
    loadData.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const shown = vi.fn();
    const [callId, setCallId] = createSignal("call-1");
    mount(callId, undefined, undefined, undefined, { fileOf: (id) => files[id], onShown: shown });
    await settle();
    const frame = getByTitle(container, "First report file view") as HTMLIFrameElement;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    initialize(frame);
    setCallId("call-2");
    await settle();
    expect(getByText(container, "First report")).toBeTruthy();
    expect(getByRole(container, "link", { name: "Download" }).getAttribute("href")).toBe("/api/media/download/first");
    expect(shown.mock.calls).toEqual([["call-1"]]);
    const shownMessages: unknown[] = [];
    shown.mockImplementation(() => { shownMessages.push(post.mock.calls.at(-1)?.[0]); });
    finish({ args: { path: "report.md" }, result: { content: [{ type: "text", text: "New report" }] } });
    await settle();
    expect(getByText(container, "Revised report")).toBeTruthy();
    expect(getByText(container, "MD · 1.2 KB")).toBeTruthy();
    expect(getByRole(container, "link", { name: "Download" }).getAttribute("href")).toBe("/api/media/download/second");
    expect(getByTitle(container, "Revised report file view")).toBe(frame);
    expect(shown.mock.calls).toEqual([["call-1"], ["call-2"]]);
    expect(shownMessages).toEqual([{ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: "New report" }] } }]);
  });
  it.each(["unavailable", "load error", "initialization timeout", "relay failure", "pagehide"])("restores the fallback card report on %s", async (failure) => {
    if (failure === "unavailable") loadView.mockResolvedValueOnce({ available: false });
    if (failure === "load error") loadView.mockRejectedValueOnce(new Error("Unavailable"));
    const shown = vi.fn();
    mount(undefined, undefined, undefined, undefined, { onShown: shown });
    await settle();
    if (failure === "initialization timeout") await vi.advanceTimersByTimeAsync(15000);
    if (failure === "relay failure" || failure === "pagehide") {
      const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
      initialize(frame);
      expect(shown.mock.calls).toEqual([["call-1"]]);
      if (failure === "pagehide") window.dispatchEvent(new Event("pagehide"));
      else {
        relay.mockRejectedValueOnce(new Error("Unavailable"));
        send(frame, { jsonrpc: "2.0", id: 41, method: "resources/read", params: { uri: "file://report" } });
        await settle();
      }
    }
    expect(getByText(container, "View unavailable")).toBeTruthy();
    expect(shown.mock.calls.at(-1)).toEqual([undefined]);
  });
  it.each([
    ["report.md", "text/markdown", 0, "MD"],
    ["report", "text/plain", 12, "PLAIN · 12 B"],
    ["report", "", 0, "FILE"],
  ] as const)("uses filename and type fallbacks for %s (%s)", async (filename, mimeType, size, description) => {
    mount(undefined, undefined, undefined, undefined, { mode: "panel", fileOf: () => ({ fileId: "original", filename, mimeType, size }) });
    expect(getByText(container, filename)).toBeTruthy();
    expect(getByText(container, description, { ignore: '[aria-hidden="true"]' })).toBeTruthy();
    expect(getByRole(container, "link", { name: "Download" }).getAttribute("href")).toBe("/api/media/download/original");
    await settle();
    expect(getByTitle(container, `${filename} file view`)).toBeTruthy();
  });
  it.each(["fails", "hangs"])("keeps the shown file and download when an update %s, and accepts the next update", async (failure) => {
    const first = { fileId: "first", filename: "report.md", mimeType: "text/markdown", size: 10, title: "Original report" };
    const second = { ...first, fileId: "second", size: 20, title: "New report" };
    if (failure === "fails") loadData.mockRejectedValueOnce(new Error("Unavailable"));
    else loadData.mockImplementationOnce(() => new Promise(() => {}));
    const shown = vi.fn();
    const [callId, setCallId] = createSignal("call-1");
    mount(callId, undefined, undefined, undefined, { fileOf: (id) => id === "call-1" ? first : second, onShown: shown });
    await settle();
    const frame = getByTitle(container, "Original report file view") as HTMLIFrameElement;
    initialize(frame);
    setCallId("call-2");
    await settle();
    if (failure === "hangs") await vi.advanceTimersByTimeAsync(32000);
    expect(getByTitle(container, "Original report file view")).toBe(frame);
    expect(getByText(container, "MD · 10 B")).toBeTruthy();
    expect(getByRole(container, "link", { name: "Download" }).getAttribute("href")).toBe("/api/media/download/first");
    expect(shown.mock.calls).toEqual([["call-1"]]);
    setCallId("call-3");
    await settle();
    expect(getByTitle(container, "New report file view")).toBe(frame);
    expect(getByRole(container, "link", { name: "Download" }).getAttribute("href")).toBe("/api/media/download/second");
    expect(shown.mock.calls).toEqual([["call-1"], ["call-3"]]);
  });
  it("retains the shown report through normal teardown and remount", async () => {
    const shown = vi.fn();
    mount(undefined, undefined, undefined, undefined, { onShown: shown });
    await settle();
    initialize(getByTitle(container, "boards MCP App") as HTMLIFrameElement);
    dispose();
    container.remove();
    expect(shown.mock.calls).toEqual([["call-1"]]);
    mount(undefined, undefined, undefined, undefined, { onShown: shown });
    await settle();
    expect(shown.mock.calls).toEqual([["call-1"]]);
    initialize(getByTitle(container, "boards MCP App") as HTMLIFrameElement);
    expect(shown.mock.calls).toEqual([["call-1"], ["call-1"]]);
  });

  it("labels the isolated frame with its server and applies its restrictive outer frame attributes", async () => {
    mount();
    expect(getByText(container, "Loading view…")).toBeTruthy();
    await settle();
    expect(getByText(container, "boards")).toBeTruthy();
    expect(getByText(container, "MCP App")).toBeTruthy();
    const frame = getByTitle(container, "boards MCP App");
    expect(frame.getAttribute("src")).toBe("https://apps.example.test/sandbox/ticket");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin");
    expect(frame.getAttribute("allow")).toBe("");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(queryByText(container, "View unavailable")).toBeNull();
  });
  it("waits for initialization, then delivers arguments followed by the raw result using the SDK handshake", async () => {
    mount();
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    expect(post).not.toHaveBeenCalled();
    send(frame, { jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready" });
    expect(post.mock.calls).toEqual([[{
      jsonrpc: "2.0", method: "ui/notifications/sandbox-resource-ready",
      params: { html: "", sandbox: "allow-scripts allow-same-origin allow-forms", csp: { connectDomains: [], resourceDomains: [] } },
    }, origin]]);
    send(frame, { jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { protocolVersion: "2026-01-26" } });
    expect(post.mock.calls[1]).toEqual([{
      jsonrpc: "2.0", id: 1,
      result: {
        protocolVersion: "2026-01-26",
        hostInfo: { name: "Mage", version: "0.1.0" },
        hostCapabilities: {
          openLinks: {}, serverTools: {}, serverResources: {}, logging: {},
          updateModelContext: { text: {}, structuredContent: {} },
          sandbox: { permissions: {}, csp: { connectDomains: [], resourceDomains: [] } },
        },
        hostContext: { displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"], containerDimensions: { width: expect.any(Number), maxHeight: 800 } },
      },
    }, origin]);
    expect(post).toHaveBeenCalledTimes(2);
    send(frame, { jsonrpc: "2.0", method: "ui/notifications/initialized" });
    expect(post.mock.calls.slice(2)).toEqual([
      [{ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: { title: "Roadmap" } } }, origin],
      [{ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: "Board created" }], structuredContent: { board: 7 } } }, origin],
    ]);
    expect(queryByText(container, "Loading view…")).toBeNull();
  });
  it("bootstraps a restarted sandbox again and restores the latest delivered call", async () => {
    const [callId, setCallId] = createSignal("call-1");
    mount(callId, undefined, undefined, undefined, { mode: "panel" });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    setCallId("call-2");
    await settle();
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    send(frame, { jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready" });
    expect(post.mock.calls).toEqual([[{
      jsonrpc: "2.0", method: "ui/notifications/sandbox-resource-ready",
      params: { html: "", sandbox: "allow-scripts allow-same-origin allow-forms", csp: { connectDomains: [], resourceDomains: [] } },
    }, origin]]);
    send(frame, { jsonrpc: "2.0", id: 2, method: "ui/initialize", params: { protocolVersion: "2026-01-26" } });
    expect(post.mock.calls[1][0]).toMatchObject({ jsonrpc: "2.0", id: 2, result: { protocolVersion: "2026-01-26", hostContext: { displayMode: "fullscreen" } } });
    post.mockClear();
    send(frame, { jsonrpc: "2.0", method: "ui/notifications/initialized" });
    await settle();
    expect(post.mock.calls).toEqual([
      [{ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: { title: "Roadmap" } } }, origin],
      [{ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: "Board created" }], structuredContent: { board: 7 } } }, origin],
      [{ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: { title: "Updated roadmap" } } }, origin],
      [{ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: "Box added" }] } }, origin],
    ]);
    expect(queryByText(container, "Loading view…")).toBeNull();
    expect(queryByText(container, "View unavailable")).toBeNull();
  });
  it("delivers a call that was loading during a sandbox restart only after the new document initializes", async () => {
    const [callId, setCallId] = createSignal("call-1");
    mount(callId, undefined, undefined, undefined, { mode: "panel" });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    let finish!: (value: unknown) => void;
    loadData.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    setCallId("call-2");
    await settle();
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    send(frame, { jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready" });
    finish({ args: { title: "Too early" }, result: { content: [{ type: "text", text: "Lost" }] } });
    await settle();
    expect(post.mock.calls.map(([message]) => message.method)).toEqual(["ui/notifications/sandbox-resource-ready"]);
    send(frame, { jsonrpc: "2.0", id: 2, method: "ui/initialize", params: {} });
    post.mockClear();
    send(frame, { jsonrpc: "2.0", method: "ui/notifications/initialized" });
    await settle();
    expect(post.mock.calls.map(([message]) => message.params)).toEqual([
      { arguments: { title: "Roadmap" } },
      { content: [{ type: "text", text: "Board created" }], structuredContent: { board: 7 } },
      { arguments: { title: "Updated roadmap" } },
      { content: [{ type: "text", text: "Box added" }] },
    ]);
  });
  it("drops a server request from the previous sandbox document after a restart", async () => {
    mount(undefined, undefined, undefined, undefined, { mode: "panel" });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    let answer!: (value: unknown) => void;
    relay.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    send(frame, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "draw" } });
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    await vi.advanceTimersByTimeAsync(32000);
    expect(queryByText(container, "View unavailable")).toBeNull();
    answer({ jsonrpc: "2.0", id: 5, result: { content: [{ type: "text", text: "Old document" }] } });
    await settle();
    expect(post).not.toHaveBeenCalled();
    send(frame, { jsonrpc: "2.0", id: "alive", method: "ping" });
    expect(post.mock.calls).toEqual([[{ jsonrpc: "2.0", id: "alive", result: {} }, origin]]);
  });
  it("gives up on a restarted sandbox that does not initialize within 15 seconds", async () => {
    mount(undefined, undefined, undefined, undefined, { mode: "panel" });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    await vi.advanceTimersByTimeAsync(20000);
    send(frame, { jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready" });
    await vi.advanceTimersByTimeAsync(14999);
    expect(queryByText(container, "View unavailable")).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(getByText(container, "View unavailable")).toBeTruthy();
  });
  it("advertises user messages only when the conversation provides a send action", async () => {
    mount(undefined, undefined, undefined, undefined, { onUserMessage: vi.fn().mockResolvedValue(undefined) });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    initialize(frame);
    expect(post.mock.calls[1][0].result.hostCapabilities.message).toEqual({ text: {} });
  });
  it.each(["inline", "panel"] as const)("omits conversation capabilities for a Mage file view in %s mode", async (mode) => {
    loadView.mockResolvedValueOnce({ ...view, server: "yoplai" });
    mount(undefined, undefined, undefined, undefined, { mode, onUserMessage: vi.fn().mockResolvedValue(undefined) });
    await settle();
    const frame = getByTitle(container, "Mage MCP App") as HTMLIFrameElement;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    initialize(frame);
    const capabilities = post.mock.calls[1][0].result.hostCapabilities;
    expect(capabilities).not.toHaveProperty("message");
    expect(capabilities).not.toHaveProperty("updateModelContext");
    expect(capabilities.serverResources).toEqual({});
  });
  it.each(["inline", "panel"] as const)("refuses file view messages and model context without relaying in %s mode", async (mode) => {
    loadView.mockResolvedValueOnce({ ...view, server: "yoplai" });
    const onUserMessage = vi.fn().mockResolvedValue(undefined);
    mount(undefined, undefined, undefined, undefined, { mode, onUserMessage });
    await settle();
    const frame = getByTitle(container, "Mage MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    send(frame, { jsonrpc: "2.0", id: "message", method: "ui/message", params: { role: "user", content: [{ type: "text", text: "Post this" }] } });
    send(frame, { jsonrpc: "2.0", id: "context", method: "ui/update-model-context", params: { content: [{ type: "text", text: "Remember this" }] } });
    await settle();
    expect(post.mock.calls).toEqual([
      [{ jsonrpc: "2.0", id: "message", error: { code: -32601, message: "Method not found" } }, origin],
      [{ jsonrpc: "2.0", id: "context", error: { code: -32601, message: "Method not found" } }, origin],
    ]);
    expect(onUserMessage).not.toHaveBeenCalled();
    expect(relay).not.toHaveBeenCalled();
    expect(queryByText(container, "View unavailable")).toBeNull();
  });
  it("initializes a panel in fullscreen with the frame box dimensions", async () => {
    mount(undefined, undefined, undefined, undefined, { mode: "panel" });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue({ width: 640, height: 900 } as DOMRect);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    initialize(frame);
    expect(post.mock.calls[1][0].result.hostContext).toEqual({
      displayMode: "fullscreen", availableDisplayModes: ["inline", "fullscreen"], containerDimensions: { width: 640, height: 900 },
    });
  });
  it.each([["fullscreen"], ["pip"]])("refuses inline initialization when the app declares only %s", async (mode) => {
    const changeMode = vi.fn();
    mount(undefined, undefined, undefined, undefined, { onDisplayMode: changeMode });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    send(frame, { jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready" });
    post.mockClear();
    send(frame, { jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { appCapabilities: { availableDisplayModes: [mode] } } });
    expect(getByText(container, "View unavailable")).toBeTruthy();
    expect(post).not.toHaveBeenCalled();
    expect(changeMode).not.toHaveBeenCalled();
  });
  it.each([
    ["request", "inline", "fullscreen"],
    ["Expand", "inline", "fullscreen"],
    ["Collapse", "panel", "inline"],
  ] as const)("switches via %s only after replying, notifying and retiring the old host", async (trigger, mode, target) => {
    const changeMode = vi.fn();
    mount(undefined, undefined, undefined, undefined, { mode, onDisplayMode: changeMode });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    if (trigger === "request") send(frame, { jsonrpc: "2.0", id: 8, method: "ui/request-display-mode", params: { mode: "fullscreen" } });
    else getByRole(container, "button", { name: trigger }).click();
    const messages = post.mock.calls.map(([message]) => message);
    if (trigger === "request") expect(messages.shift()).toEqual({ jsonrpc: "2.0", id: 8, result: { mode: "fullscreen" } });
    expect(messages).toEqual([
      { jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { displayMode: target } },
      { jsonrpc: "2.0", id: expect.any(String), method: "ui/resource-teardown", params: {} },
    ]);
    expect(frame.isConnected).toBe(true);
    expect(changeMode).not.toHaveBeenCalled();
    send(frame, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "draw" } });
    expect(relay).not.toHaveBeenCalled();
    send(frame, { jsonrpc: "2.0", id: messages[1].id, result: {} });
    expect(frame.isConnected).toBe(false);
    expect(changeMode.mock.calls).toEqual([[target]]);
  });
  it("delivers a replacement file's URI and metadata to the same Mage viewer", async () => {
    loadView.mockResolvedValueOnce({
      ...view, server: "yoplai", toolName: "send_file", args: { path: "report.html" },
      result: { content: [{ type: "text", text: "File sent to user" }], structuredContent: { uri: "yoplai-file://first", fileId: "first", filename: "report.html", mimeType: "text/html", size: 120 } },
    });
    loadData.mockResolvedValueOnce({
      args: { path: "report.html", title: "Revised report" },
      result: { content: [{ type: "text", text: "File sent to user" }], structuredContent: { uri: "yoplai-file://second", fileId: "second", filename: "report.html", mimeType: "text/html", size: 180, title: "Revised report" } },
    });
    const [callId, setCallId] = createSignal("file-first");
    mount(callId, () => "File sent to user", undefined, undefined, { viewKey: () => "yoplai\nui://yoplai/file-viewer\nreport.html" });
    await settle();
    const frame = getByTitle(container, "Mage MCP App") as HTMLIFrameElement;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    initialize(frame);
    expect(post.mock.calls.at(-1)).toEqual([{ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: "File sent to user" }], structuredContent: { uri: "yoplai-file://first", fileId: "first", filename: "report.html", mimeType: "text/html", size: 120 } } }, origin]);
    post.mockClear();
    setCallId("file-second");
    await settle();
    expect(getByTitle(container, "Mage MCP App")).toBe(frame);
    expect(post.mock.calls).toEqual([
      [{ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: { path: "report.html", title: "Revised report" } } }, origin],
      [{ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: "File sent to user" }], structuredContent: { uri: "yoplai-file://second", fileId: "second", filename: "report.html", mimeType: "text/html", size: 180, title: "Revised report" } } }, origin],
    ]);
    loadData.mockImplementationOnce(() => new Promise(() => {}));
    setCallId("file-third-pending");
    await settle();
    send(frame, { jsonrpc: "2.0", id: 32, method: "resources/read", params: { uri: "yoplai-file://second" } });
    expect(relay.mock.calls[0].slice(0, 4)).toEqual(["agent", "chat", "file-second", { jsonrpc: "2.0", id: 32, method: "resources/read", params: { uri: "yoplai-file://second" } }]);
  });
  it("delivers a later call's input then result to the same initialized frame and keeps the anchor for RPC", async () => {
    const [callId, setCallId] = createSignal("call-1");
    mount(callId);
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    setCallId("call-2");
    await settle();
    expect(loadData.mock.calls.map((call) => call.slice(0, 3))).toEqual([["agent", "chat", "call-2"]]);
    expect(post.mock.calls).toEqual([
      [{ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: { title: "Updated roadmap" } } }, origin],
      [{ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: "Box added" }] } }, origin],
    ]);
    expect(loadView).toHaveBeenCalledTimes(1);
    expect(getByTitle(container, "boards MCP App")).toBe(frame);
    send(frame, { jsonrpc: "2.0", id: 28, method: "tools/call", params: { name: "edit_in_view", arguments: {} } });
    expect(relay.mock.calls[0].slice(0, 3)).toEqual(["agent", "chat", "call-1"]);
  });
  it("drops a superseded data response even if it arrives after the newest response", async () => {
    let answerB!: (data: unknown) => void;
    let answerC!: (data: unknown) => void;
    loadData.mockImplementationOnce(() => new Promise((resolve) => { answerB = resolve; }));
    loadData.mockImplementationOnce(() => new Promise((resolve) => { answerC = resolve; }));
    const [callId, setCallId] = createSignal("call-1");
    mount(callId);
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    setCallId("call-B");
    setCallId("call-C");
    expect(loadData.mock.calls[0][3].aborted).toBe(true);
    answerC({ args: { box: "C" }, result: { structuredContent: { box: "C" } } });
    await settle();
    answerB({ args: { box: "B" }, result: { structuredContent: { box: "B" } } });
    await settle();
    expect(post.mock.calls.map(([message]) => message)).toEqual([
      { jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: { box: "C" } } },
      { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: { box: "C" } } },
    ]);
    expect(getByTitle(container, "boards MCP App")).toBe(frame);
  });
  it("times out a data fetch without losing the view and permits a newer call", async () => {
    let late!: (data: unknown) => void;
    loadData.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    const [callId, setCallId] = createSignal("call-1");
    mount(callId);
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    setCallId("call-B");
    await vi.advanceTimersByTimeAsync(32000);
    expect(loadData.mock.calls[0][3].aborted).toBe(true);
    expect(queryByText(container, "View unavailable")).toBeNull();
    expect(log.mock.calls[0].slice(0, 4)).toEqual(["agent", "chat", "call-1", { level: "warning", message: "MCP App update timed out; keeping the previous view data" }]);
    late({ args: { box: "late" }, result: { structuredContent: { box: "late" } } });
    await settle();
    expect(post).not.toHaveBeenCalled();
    setCallId("call-C");
    await settle();
    expect(post.mock.calls.map(([message]) => message.method)).toEqual(["ui/notifications/tool-input", "ui/notifications/tool-result"]);
    expect(getByTitle(container, "boards MCP App")).toBe(frame);
  });
  it("fills the panel and ignores app-requested heights", async () => {
    mount(undefined, undefined, undefined, undefined, { mode: "panel" });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    expect(frame.style.height).toBe("100%");
    send(frame, { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 40 } });
    expect(frame.style.height).toBe("100%");
  });
  it("reports changed frame dimensions once per animation frame after initialization", async () => {
    let resize!: () => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect() {}
    });
    mount(undefined, undefined, undefined, undefined, { mode: "panel" });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    let box = { width: 640, height: 900 };
    vi.spyOn(frame, "getBoundingClientRect").mockImplementation(() => box as DOMRect);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    resize();
    await vi.advanceTimersByTimeAsync(16);
    expect(post).not.toHaveBeenCalled();
    initialize(frame);
    post.mockClear();
    box = { width: 720, height: 880 };
    resize();
    resize();
    expect(post).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(16);
    expect(post.mock.calls).toEqual([[{ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { containerDimensions: { width: 720, height: 880 } } }, origin]]);
    dispose();
    resize();
    await vi.advanceTimersByTimeAsync(16);
    expect(post).toHaveBeenCalledTimes(2);
  });
  it.each(["loading", "failed"])("keeps panel Collapse usable while its view is %s", async (state) => {
    const changeMode = vi.fn();
    if (state === "loading") loadView.mockImplementationOnce(() => new Promise(() => {}));
    else loadView.mockRejectedValueOnce(new Error("offline"));
    mount(undefined, undefined, undefined, undefined, { mode: "panel", onDisplayMode: changeMode });
    await settle();
    getByRole(container, "button", { name: "Collapse" }).click();
    expect(changeMode.mock.calls).toEqual([["inline"]]);
    expect(loadView.mock.calls[0][3].aborted).toBe(true);
  });
  it("does not redeliver the same latest call when transcript text changes", async () => {
    const [call, setCall] = createSignal({ id: "call-1", text: "Created" });
    mount(() => call().id, () => call().text);
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    setCall({ id: "call-B", text: "Box added" });
    await settle();
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    setCall({ id: "call-B", text: "Box added with updated label" });
    await settle();
    expect(loadData).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
  });
  it("coalesces pre-initialization call changes after the anchor input and result", async () => {
    const [callId, setCallId] = createSignal("call-1");
    mount(callId);
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    setCallId("call-B");
    setCallId("call-C");
    expect(loadData).not.toHaveBeenCalled();
    initialize(frame);
    await settle();
    expect(loadData.mock.calls.map((call) => call.slice(0, 3))).toEqual([["agent", "chat", "call-C"]]);
    expect(post.mock.calls.slice(2).map(([message]) => message)).toEqual([
      { jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: { title: "Roadmap" } } },
      { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: "Board created" }], structuredContent: { board: 7 } } },
      { jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: { title: "Updated roadmap" } } },
      { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: "Box added" }] } },
    ]);
  });
  it("keeps the initialized view usable after a failed data fetch", async () => {
    loadData.mockRejectedValueOnce(new Error("offline"));
    const [callId, setCallId] = createSignal("call-1");
    mount(callId);
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    setCallId("call-B");
    await settle();
    expect(post).not.toHaveBeenCalled();
    expect(queryByText(container, "View unavailable")).toBeNull();
    expect(getByTitle(container, "boards MCP App")).toBe(frame);
    expect(log.mock.calls[0].slice(0, 4)).toEqual(["agent", "chat", "call-1", { level: "warning", message: "MCP App update failed; keeping the previous view data" }]);
    send(frame, { jsonrpc: "2.0", id: 44, method: "ping" });
    expect(post.mock.calls).toEqual([[{ jsonrpc: "2.0", id: 44, result: {} }, origin]]);
  });
  it("aborts data loading on disposal and ignores its late result", async () => {
    let answer!: (data: unknown) => void;
    loadData.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const [callId, setCallId] = createSignal("call-1");
    mount(callId);
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    setCallId("call-B");
    dispose();
    expect(loadData.mock.calls[0][3].aborted).toBe(true);
    post.mockClear();
    answer({ args: { box: "late" }, result: { structuredContent: { box: "late" } } });
    await settle();
    await vi.advanceTimersByTimeAsync(32000);
    expect(post).not.toHaveBeenCalled();
  });
  it("hides Expand and declines fullscreen when the app declares inline only", async () => {
    const changeMode = vi.fn();
    mount(undefined, undefined, undefined, undefined, { onDisplayMode: changeMode });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    send(frame, { jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready" });
    send(frame, { jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { appCapabilities: { availableDisplayModes: ["inline"] } } });
    send(frame, { jsonrpc: "2.0", method: "ui/notifications/initialized" });
    expect(queryByRole(container, "button", { name: "Expand" })).toBeNull();
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    send(frame, { jsonrpc: "2.0", id: 45, method: "ui/request-display-mode", params: { mode: "fullscreen" } });
    expect(post.mock.calls).toEqual([[{ jsonrpc: "2.0", id: 45, result: { mode: "inline" } }, origin]]);
    expect(changeMode).not.toHaveBeenCalled();
  });
  it("lets a newer call progress while an older data fetch never settles", async () => {
    loadData.mockImplementationOnce(() => new Promise(() => {}));
    const [callId, setCallId] = createSignal("call-1");
    mount(callId);
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    setCallId("call-B");
    await vi.advanceTimersByTimeAsync(100);
    setCallId("call-C");
    await settle();
    expect(loadData.mock.calls[0][3].aborted).toBe(true);
    expect(post.mock.calls.map(([message]) => message)).toEqual([
      { jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: { title: "Updated roadmap" } } },
      { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: "Box added" }] } },
    ]);
    expect(getByTitle(container, "boards MCP App")).toBe(frame);
  });
  it.each(["timeout", "disposal"])("bounds mode retirement and suppresses callbacks on %s", async (outcome) => {
    const changeMode = vi.fn();
    mount(undefined, undefined, undefined, undefined, { onDisplayMode: changeMode });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    getByRole(container, "button", { name: "Expand" }).click();
    await vi.advanceTimersByTimeAsync(249);
    expect(frame.isConnected).toBe(true);
    expect(changeMode).not.toHaveBeenCalled();
    if (outcome === "disposal") dispose();
    await vi.advanceTimersByTimeAsync(1);
    expect(frame.isConnected).toBe(false);
    expect(changeMode.mock.calls).toEqual(outcome === "timeout" ? [["fullscreen"]] : []);
  });
  it.each(["unavailable", "failed request"])("shows the text result when loading is %s", async (outcome) => {
    if (outcome === "unavailable") loadView.mockResolvedValueOnce({ available: false, reason: "gone" });
    else loadView.mockRejectedValueOnce(new Error("offline"));
    mount();
    await settle();
    expect(getByText(container, "View unavailable")).toBeTruthy();
    expect(getByText(container, "Board created")).toBeTruthy();
    expect(queryByTitle(container, "boards MCP App")).toBeNull();
  });
  it.each([
    "http://localhost:4001",
    "https://apps.example.test/path",
    "https://user:password@apps.example.test",
    "data:text/html,app",
  ])("refuses an unsafe or non-bare apps origin %s", async (appsOrigin) => {
    loadView.mockResolvedValueOnce({ ...view, appsOrigin, sandboxUrl: appsOrigin === "http://localhost:4001" ? "http://localhost:4001/sandbox/ticket" : view.sandboxUrl });
    mount();
    await settle();
    expect(getByText(container, "View unavailable")).toBeTruthy();
    expect(getByText(container, "Board created")).toBeTruthy();
    expect(queryByTitle(container, "boards MCP App")).toBeNull();
  });
  it.each(["loading the view", "waiting for initialized"])("limits %s to the same 15-second initialization budget", async (phase) => {
    let finish: ((value: typeof view) => void) | undefined;
    if (phase === "loading the view") loadView.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    mount();
    await settle();
    await vi.advanceTimersByTimeAsync(14999);
    expect(queryByText(container, "View unavailable")).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(getByText(container, "View unavailable")).toBeTruthy();
    expect(getByText(container, "Board created")).toBeTruthy();
    expect(loadView.mock.calls[0][3].aborted).toBe(true);
    finish?.(view);
    await settle();
    expect(queryByTitle(container, "boards MCP App")).toBeNull();
  });
  it.each([
    ["ping", {}, { result: {} }],
    ["ui/request-display-mode", { mode: "fullscreen" }, { result: { mode: "inline" } }],
    ["ui/request-display-mode", { mode: "pip" }, { result: { mode: "inline" } }],
    ["ui/request-display-mode", { mode: "unknown" }, { result: { mode: "inline" } }],
    ["ui/request-display-mode", { mode: "inline" }, { result: { mode: "inline" } }],
    ["ui/message", { role: "user", content: [] }, { error: { code: -32601, message: "Method not found" } }],
  ])("answers %s within the inline host's supported interface", async (method, params, response) => {
    mount();
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    send(frame, { jsonrpc: "2.0", id: "request-7", method, params });
    expect(post.mock.calls).toEqual([[{ jsonrpc: "2.0", id: "request-7", ...response }, origin]]);
    expect(relay).not.toHaveBeenCalled();
  });
  it("returns invalid params for a message with null params", async () => {
    const onUserMessage = vi.fn().mockResolvedValue(undefined);
    mount(undefined, undefined, undefined, undefined, { onUserMessage });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    send(frame, { jsonrpc: "2.0", id: 27, method: "ui/message", params: null });
    expect(post.mock.calls).toEqual([[{ jsonrpc: "2.0", id: 27, error: { code: -32602, message: "Expected user message with text blocks" } }, origin]]);
    expect(onUserMessage).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual([["agent", "chat", "call-1", { level: "warning", message: "ui/message length=0 outcome=refused" }]]);
  });
  it("sends text blocks as one user message and acknowledges only after local handoff", async () => {
    let handoff!: () => void;
    const onUserMessage = vi.fn(() => new Promise<void>((resolve) => { handoff = resolve; }));
    mount(undefined, undefined, undefined, undefined, { onUserMessage });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    send(frame, { jsonrpc: "2.0", id: 28, method: "ui/message", params: { role: "user", content: [{ type: "text", text: "Build" }, { type: "text", text: "this" }] } });
    expect(onUserMessage.mock.calls).toEqual([["Build\n\nthis"]]);
    expect(post).not.toHaveBeenCalled();
    handoff();
    await settle();
    expect(post.mock.calls).toEqual([[{ jsonrpc: "2.0", id: 28, result: {} }, origin]]);
    expect(log.mock.calls).toEqual([["agent", "chat", "call-1", { level: "info", message: "ui/message length=11 outcome=accepted" }]]);
  });
  it.each([
    undefined, 7, [], {}, { role: "assistant", content: [] }, { role: "user", content: "Build" },
    { role: "user", content: [{ type: "image", data: "AA==", mimeType: "image/png" }] },
    { role: "user", content: [{ type: "text", text: 7 }] },
    { role: "user", content: [null] },
    { role: "user", content: [{ type: "text", text: "Build" }, { type: "resource_link", uri: "file:///board" }] },
  ])("refuses malformed or non-text user messages (%j)", async (params) => {
    const onUserMessage = vi.fn().mockResolvedValue(undefined);
    mount(undefined, undefined, undefined, undefined, { onUserMessage });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    send(frame, { jsonrpc: "2.0", id: 26, method: "ui/message", params });
    expect(post.mock.calls).toEqual([[{ jsonrpc: "2.0", id: 26, error: { code: -32602, message: "Expected user message with text blocks" } }, origin]]);
    expect(onUserMessage).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][3].message).toMatch(/^ui\/message length=\d+ outcome=refused$/);
  });
  it("returns the conversation's refusal without waiting for audit logging or disabling the view", async () => {
    const onUserMessage = vi.fn().mockRejectedValueOnce(new Error("A send is preparing")).mockResolvedValue(undefined);
    log.mockImplementation(() => new Promise(() => {}));
    mount(undefined, undefined, undefined, undefined, { onUserMessage });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    send(frame, { jsonrpc: "2.0", id: 24, method: "ui/message", params: { role: "user", content: [{ type: "text", text: "Build" }] } });
    await settle();
    expect(post.mock.calls).toEqual([[{ jsonrpc: "2.0", id: 24, error: { code: -32000, message: "A send is preparing" } }, origin]]);
    expect(log.mock.calls[0][3]).toEqual({ level: "warning", message: "ui/message length=5 outcome=refused" });
    send(frame, { jsonrpc: "2.0", id: 25, method: "ui/message", params: { role: "user", content: [{ type: "text", text: "Try again" }] } });
    await settle();
    expect(post.mock.calls[1]).toEqual([{ jsonrpc: "2.0", id: 25, result: {} }, origin]);
    expect(log).toHaveBeenCalledTimes(2);
    expect(queryByText(container, "View unavailable")).toBeNull();
  });
  it("does not handle conversation or context messages before initialized", async () => {
    const onUserMessage = vi.fn().mockResolvedValue(undefined);
    mount(undefined, undefined, undefined, undefined, { onUserMessage });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    send(frame, { jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready" });
    send(frame, { jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    post.mockClear();
    send(frame, { jsonrpc: "2.0", id: 21, method: "ui/message", params: { role: "user", content: [{ type: "text", text: "Build" }] } });
    send(frame, { jsonrpc: "2.0", id: 22, method: "ui/update-model-context", params: { content: [{ type: "text", text: "Selected" }] } });
    await settle();
    expect(post).not.toHaveBeenCalled();
    expect(onUserMessage).not.toHaveBeenCalled();
    expect(relay).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
  it("anchors message audit to the original record and drops a completion after session change", async () => {
    const delivered: unknown[][] = [];
    log.mockImplementation((...request: unknown[]) => {
      if ((request[4] as AbortSignal | undefined)?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
      delivered.push(request.slice(0, 4));
      return Promise.resolve();
    });
    let handoff!: () => void;
    const onUserMessage = vi.fn(() => new Promise<void>((resolve) => { handoff = resolve; }));
    const [callId, setCallId] = createSignal("call-1");
    const [sessionId, setSessionId] = createSignal("chat");
    mount(callId, undefined, undefined, sessionId, { onUserMessage });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    setCallId("call-2");
    await settle();
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    send(frame, { jsonrpc: "2.0", id: 20, method: "ui/message", params: { role: "user", content: [{ type: "text", text: "Build" }] } });
    setSessionId("other-chat");
    post.mockClear();
    handoff();
    await settle();
    expect(post).not.toHaveBeenCalled();
    expect(delivered).toEqual([["agent", "chat", "call-1", { level: "info", message: "ui/message length=5 outcome=accepted" }]]);
  });
  it("relays a model context update unchanged and returns the gateway reply", async () => {
    mount();
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    const request = { jsonrpc: "2.0", id: 29, method: "ui/update-model-context", params: { content: [{ type: "text", text: "Selected box 7" }], structuredContent: { selected: 7 } } };
    relay.mockResolvedValueOnce({ jsonrpc: "2.0", id: 29, error: { code: -32602, message: "Context too large" } });
    send(frame, request);
    await settle();
    expect(relay.mock.calls[0].slice(0, 4)).toEqual(["agent", "chat", "call-1", request]);
    expect(post.mock.calls).toEqual([[{ jsonrpc: "2.0", id: 29, error: { code: -32602, message: "Context too large" } }, origin]]);
  });
  it("returns a server denial unchanged and allows another app call in the same frame", async () => {
    relay.mockResolvedValueOnce({ jsonrpc: "2.0", id: "denied", error: { code: -32000, message: "Refused", data: { reason: "model_only" } } });
    relay.mockResolvedValueOnce({ jsonrpc: "2.0", id: 9, result: { content: [{ type: "text", text: "clicked" }] } });
    mount();
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    send(frame, { jsonrpc: "2.0", id: "denied", method: "tools/call", params: { name: "model_only", arguments: {} } });
    await settle();
    expect(post.mock.calls[0]).toEqual([{ jsonrpc: "2.0", id: "denied", error: { code: -32000, message: "Refused", data: { reason: "model_only" } } }, origin]);
    send(frame, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "app_click", arguments: { board: 7 } } });
    await settle();
    expect(relay.mock.calls.map((call) => call.slice(0, 4))).toEqual([
      ["agent", "chat", "call-1", { jsonrpc: "2.0", id: "denied", method: "tools/call", params: { name: "model_only", arguments: {} } }],
      ["agent", "chat", "call-1", { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "app_click", arguments: { board: 7 } } }],
    ]);
    expect(post.mock.calls[1]).toEqual([{ jsonrpc: "2.0", id: 9, result: { content: [{ type: "text", text: "clicked" }] } }, origin]);
    expect(getByTitle(container, "boards MCP App")).toBe(frame);
    expect(queryByText(container, "View unavailable")).toBeNull();
  });
  it("drops forged and malformed messages and records their rejection only once", async () => {
    mount();
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    const ping = { jsonrpc: "2.0", id: 12, method: "ping" };
    send(frame, ping, window);
    send(frame, ping, frame.contentWindow, "https://attacker.example.test");
    for (const malformed of [null, [], { ...ping, jsonrpc: "1.0" }, { ...ping, id: {} }, { ...ping, params: 4 }, { ...ping, result: {} }, { ...ping, method: undefined }]) send(frame, malformed);
    await settle();
    expect(post).not.toHaveBeenCalled();
    expect(relay).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual([["agent", "chat", "call-1", { level: "warning", message: "Ignored invalid MCP App message" }, expect.any(AbortSignal)]]);
    send(frame, ping);
    expect(post.mock.calls).toEqual([[{ jsonrpc: "2.0", id: 12, result: {} }, origin]]);
  });
  it("opens only HTTP(S) links in a separate tab and refuses executable schemes", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    mount();
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    send(frame, { jsonrpc: "2.0", id: 4, method: "ui/open-link", params: { url: "javascript:alert(1)" } });
    expect(open).not.toHaveBeenCalled();
    expect(post.mock.calls[0]).toEqual([{ jsonrpc: "2.0", id: 4, error: { code: -32602, message: "Only HTTP and HTTPS links are allowed" } }, origin]);
    send(frame, { jsonrpc: "2.0", id: 5, method: "ui/open-link", params: { url: "https://example.test/board" } });
    expect(open.mock.calls).toEqual([["https://example.test/board", "_blank", "noopener,noreferrer"]]);
    expect(post.mock.calls[1]).toEqual([{ jsonrpc: "2.0", id: 5, result: {} }, origin]);
    expect(log.mock.calls[0].slice(0, 4)).toEqual(["agent", "chat", "call-1", { level: "info", message: "Opened HTTP(S) link" }]);
  });
  it("follows finite reported heights within 40–800 pixels and keeps width controlled by the host", async () => {
    mount();
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    send(frame, { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 600, width: 9999 } });
    expect(frame.style.height).toBe("600px");
    expect(frame.style.width).not.toBe("9999px");
    send(frame, { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 1200 } });
    expect(frame.style.height).toBe("800px");
    send(frame, { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: -4 } });
    expect(frame.style.height).toBe("40px");
    for (const height of [Infinity, NaN, "600"]) send(frame, { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height } });
    expect(frame.style.height).toBe("40px");
  });
  it("forwards bounded app logging notifications without waiting for logging to finish", async () => {
    log.mockImplementation(() => new Promise(() => {}));
    mount();
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    send(frame, { jsonrpc: "2.0", method: "notifications/message", params: { level: "warning", data: "x".repeat(700) } });
    expect(log.mock.calls[0].slice(0, 4)).toEqual(["agent", "chat", "call-1", { level: "warning", message: "x".repeat(500) }]);
    send(frame, { jsonrpc: "2.0", id: 13, method: "ping" });
    expect(post.mock.calls).toEqual([[{ jsonrpc: "2.0", id: 13, result: {} }, origin]]);
    expect(queryByText(container, "View unavailable")).toBeNull();
  });
  it("times out an unanswered server relay after 32 seconds and drops a late response", async () => {
    let answer: ((value: unknown) => void) | undefined;
    relay.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    mount();
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    send(frame, { jsonrpc: "2.0", id: 15, method: "resources/read", params: { uri: "ui://boards/hang" } });
    expect(relay.mock.calls[0].slice(0, 4)).toEqual(["agent", "chat", "call-1", { jsonrpc: "2.0", id: 15, method: "resources/read", params: { uri: "ui://boards/hang" } }]);
    await vi.advanceTimersByTimeAsync(31999);
    expect(queryByText(container, "View unavailable")).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(getByText(container, "View unavailable")).toBeTruthy();
    expect(relay.mock.calls[0][4].aborted).toBe(true);
    expect(post.mock.calls.at(-1)).toEqual([{ jsonrpc: "2.0", id: expect.any(String), method: "ui/resource-teardown", params: {} }, origin]);
    expect(frame.isConnected).toBe(true);
    await vi.advanceTimersByTimeAsync(249);
    expect(frame.isConnected).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(frame.isConnected).toBe(false);
    post.mockClear();
    answer?.({ jsonrpc: "2.0", id: 15, result: { contents: [] } });
    await settle();
    expect(post).not.toHaveBeenCalled();
  });
  it.each(["acknowledged", "unanswered"])("retires a connected initialized frame on view key change with %s bounded teardown", async (reply) => {
    const [callId, setCallId] = createSignal("call-1");
    mount(callId, undefined, undefined, undefined, { viewKey: callId });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    setCallId("call-2");
    await settle();
    expect(post.mock.calls).toEqual([[{ jsonrpc: "2.0", id: expect.any(String), method: "ui/resource-teardown", params: {} }, origin]]);
    expect(frame.isConnected).toBe(true);
    send(frame, { jsonrpc: "2.0", id: 22, method: "ping" });
    expect(post).toHaveBeenCalledTimes(1);
    if (reply === "acknowledged") send(frame, { jsonrpc: "2.0", id: post.mock.calls[0][0].id, result: {} });
    else {
      await vi.advanceTimersByTimeAsync(249);
      expect(frame.isConnected).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(frame.isConnected).toBe(false);
    expect(loadView.mock.calls.map((call) => call.slice(0, 3))).toEqual([["agent", "chat", "call-1"], ["agent", "chat", "call-2"]]);
    expect(getByTitle(container, "boards MCP App")).not.toBe(frame);
    expect(loadView.mock.calls[0][3].aborted).toBe(true);
  });
  it.each(["agent", "session"])("removes the old initialized frame immediately when %s identity changes", async (identity) => {
    const [agentId, setAgentId] = createSignal("agent");
    const [sessionId, setSessionId] = createSignal("chat");
    mount(undefined, undefined, agentId, sessionId);
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    if (identity === "agent") setAgentId("other-agent");
    else setSessionId("other-chat");
    expect(frame.isConnected).toBe(false);
    await settle();
    expect(getByTitle(container, "boards MCP App")).not.toBe(frame);
  });
  it.each(["agent", "session", "view key"])("drops a data response from the previous %s identity", async (changed) => {
    let answer!: (data: unknown) => void;
    loadData.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const [identity, setIdentity] = createSignal("old");
    const [callId, setCallId] = createSignal("call-1");
    mount(callId, undefined, () => changed === "agent" ? identity() : "agent", () => changed === "session" ? identity() : "chat", { viewKey: () => changed === "view key" ? identity() : "boards\nui://boards/view" });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    const oldPost = vi.spyOn(frame.contentWindow!, "postMessage");
    setCallId("call-B");
    setIdentity("new");
    await settle();
    await vi.advanceTimersByTimeAsync(250);
    expect(loadData.mock.calls[0][3].aborted).toBe(true);
    const replacement = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    expect(replacement).not.toBe(frame);
    initialize(replacement);
    oldPost.mockClear();
    const newPost = vi.spyOn(replacement.contentWindow!, "postMessage");
    answer({ args: { box: "old" }, result: { structuredContent: { box: "old" } } });
    await settle();
    expect(oldPost).not.toHaveBeenCalled();
    expect(newPost).not.toHaveBeenCalled();
  });
  it("removes a retiring frame immediately and cancels its mode callback when the session changes", async () => {
    const [sessionId, setSessionId] = createSignal("chat");
    const changeMode = vi.fn();
    mount(undefined, undefined, undefined, sessionId, { onDisplayMode: changeMode });
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    getByRole(container, "button", { name: "Expand" }).click();
    expect(frame.isConnected).toBe(true);
    setSessionId("other-chat");
    expect(frame.isConnected).toBe(false);
    await vi.advanceTimersByTimeAsync(250);
    expect(changeMode).not.toHaveBeenCalled();
  });
  it.each(["uninitialized disposal", "initialized disposal", "page hide"])("clears lifetime work immediately on %s", async (cause) => {
    mount();
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    const post = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => {});
    if (cause !== "uninitialized disposal") initialize(frame);
    post.mockClear();
    if (cause === "page hide") window.dispatchEvent(new Event("pagehide"));
    else dispose();
    expect(frame.isConnected).toBe(false);
    expect(loadView.mock.calls[0][3].aborted).toBe(true);
    if (cause === "uninitialized disposal") expect(post).not.toHaveBeenCalled();
    else expect(post.mock.calls).toEqual([[{ jsonrpc: "2.0", id: expect.any(String), method: "ui/resource-teardown", params: {} }, origin]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts a pending view load on disposal and never mounts its late response", async () => {
    let finish: ((value: typeof view) => void) | undefined;
    loadView.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    mount();
    dispose();
    expect(loadView.mock.calls[0][3].aborted).toBe(true);
    finish?.(view);
    await settle();
    expect(queryByTitle(document.body, "boards MCP App")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores requests before initialized and treats notifications with IDs as unsupported requests", async () => {
    mount();
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    send(frame, { jsonrpc: "2.0", id: 31, method: "ping" });
    send(frame, { jsonrpc: "2.0", method: "ui/notifications/initialized" });
    expect(post).not.toHaveBeenCalled();
    initialize(frame);
    post.mockClear();
    send(frame, { jsonrpc: "2.0", id: 32, method: "ui/notifications/size-changed", params: { height: 777 } });
    expect(frame.style.height).toBe("300px");
    expect(post.mock.calls).toEqual([[{ jsonrpc: "2.0", id: 32, error: { code: -32601, message: "Method not found" } }, origin]]);
  });
  it("keeps the same frame when reactive call data changes without changing its identity", async () => {
    const [call, setCall] = createSignal({ agentId: "agent", sessionId: "chat", toolCallId: "call-1", text: "Board created" });
    mount(() => call().toolCallId, () => call().text, () => call().agentId, () => call().sessionId);
    await settle();
    const frame = getByTitle(container, "boards MCP App") as HTMLIFrameElement;
    initialize(frame);
    setCall({ agentId: "agent", sessionId: "chat", toolCallId: "call-1", text: "Updated transcript text" });
    await settle();
    expect(loadView).toHaveBeenCalledTimes(1);
    expect(getByTitle(container, "boards MCP App")).toBe(frame);
    expect(frame.isConnected).toBe(true);
  });

  describe("zoomable viewer", () => {
    const fileOf = (filename: string, mimeType: string) => () => ({ fileId: "file-9", filename, mimeType, size: 4096 });
    const mage = () => loadView.mockResolvedValueOnce({ ...view, server: "yoplai" });
    const open = (frame: HTMLIFrameElement, params: unknown = {}, extra: Record<string, unknown> = {}) => send(frame, { jsonrpc: "2.0", method: "yoplai/open-viewer", params, ...extra });
    async function shown(filename: string, mimeType: string, options: { onDisplayMode?: (mode: "inline" | "fullscreen") => void; init?: boolean; server?: string } = {}) {
      if (options.server !== "boards") mage();
      mount(undefined, undefined, undefined, undefined, { fileOf: fileOf(filename, mimeType), onDisplayMode: options.onDisplayMode });
      await settle();
      const frame = getByTitle(container, `${filename} file view`) as HTMLIFrameElement;
      if (options.init !== false) initialize(frame);
      return frame;
    }
    const viewer = () => queryByRole(document.body, "dialog");

    it("opens the viewer on the shown image from the frame's notification", async () => {
      const frame = await shown("shot.png", "image/png");
      open(frame);
      expect(viewer()!.getAttribute("aria-label")).toBe("shot.png");
      expect(viewer()!.querySelector<HTMLImageElement>(".viewer-image")!.getAttribute("src")).toBe("/api/media/download/file-9");
      expect(getByRole(viewer()!, "link", { name: "Download" }).getAttribute("href")).toBe("/api/media/download/file-9");
    });
    it("opens a PDF from the same notification and closes with Escape", async () => {
      const frame = await shown("paper.pdf", "application/pdf");
      open(frame, { page: 3 });
      expect(viewer()!.querySelector(".viewer-pages")).toBeTruthy();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      expect(viewer()).toBeNull();
    });
    it.each([
      ["html", "report.html", "text/html"], ["svg", "drawing.svg", "image/svg+xml"], ["text", "log.txt", "text/plain"], ["markdown", "notes.md", "text/markdown"],
    ])("ignores the notification for a %s file", async (_kind, filename, mime) => {
      const frame = await shown(filename, mime);
      open(frame);
      expect(viewer()).toBeNull();
    });
    it("ignores the notification before initialization, from another server, as a request, and from another window", async () => {
      const early = await shown("shot.png", "image/png", { init: false });
      open(early);
      expect(viewer()).toBeNull();
      initialize(early);
      open(early, {}, { id: 5 });
      expect(viewer()).toBeNull();
      send(early, { jsonrpc: "2.0", method: "yoplai/open-viewer", params: {} }, window);
      expect(viewer()).toBeNull();
      dispose(); container.remove();
      loadView.mockResolvedValueOnce({ ...view, server: "boards" });
      mount(undefined, undefined, undefined, undefined, { fileOf: fileOf("shot.png", "image/png") });
      await settle();
      const other = getByTitle(container, "shot.png file view") as HTMLIFrameElement;
      initialize(other);
      open(other);
      expect(viewer()).toBeNull();
    });
    it.each([["shot.png", "image/png"], ["paper.pdf", "application/pdf"]])("opens the viewer from Expand for %s instead of switching to fullscreen", async (filename, mime) => {
      const changeMode = vi.fn();
      const frame = await shown(filename, mime, { onDisplayMode: changeMode });
      const post = vi.spyOn(frame.contentWindow!, "postMessage");
      getByRole(container, "button", { name: "Expand" }).click();
      expect(viewer()!.getAttribute("aria-label")).toBe(filename);
      expect(post).not.toHaveBeenCalled();
      expect(changeMode).not.toHaveBeenCalled();
    });
    it("keeps Expand switching to fullscreen for other files", async () => {
      const changeMode = vi.fn();
      const frame = await shown("report.html", "text/html", { onDisplayMode: changeMode });
      const post = vi.spyOn(frame.contentWindow!, "postMessage");
      getByRole(container, "button", { name: "Expand" }).click();
      expect(viewer()).toBeNull();
      expect(post.mock.calls[0][0]).toMatchObject({ method: "ui/notifications/host-context-changed", params: { displayMode: "fullscreen" } });
    });
    it("keeps the open viewer, and the file it opened on, while the transcript updates", async () => {
      const [file, setFile] = createSignal({ fileId: "file-9", filename: "shot.png", mimeType: "image/png", size: 4096 });
      mage();
      mount(undefined, undefined, undefined, undefined, { fileOf: () => ({ ...file() }) });
      await settle();
      const frame = getByTitle(container, "shot.png file view") as HTMLIFrameElement;
      initialize(frame);
      open(frame);
      const dialog = viewer()!;
      const image = dialog.querySelector(".viewer-image");
      setFile({ ...file() });
      await settle();
      expect(viewer()).toBe(dialog);
      expect(dialog.querySelector(".viewer-image")).toBe(image);
      setFile({ fileId: "file-10", filename: "other.png", mimeType: "image/png", size: 2048 });
      await settle();
      expect(viewer()).toBe(dialog);
      expect(dialog.getAttribute("aria-label")).toBe("shot.png");
      expect(dialog.querySelector(".viewer-image")!.getAttribute("src")).toBe("/api/media/download/file-9");
    });
    it("does nothing when the header is clicked", async () => {
      await shown("shot.png", "image/png");
      container.querySelector<HTMLElement>(".mcp-app-view-header")!.click();
      getByText(container, "shot.png").click();
      expect(viewer()).toBeNull();
    });
  });
});
