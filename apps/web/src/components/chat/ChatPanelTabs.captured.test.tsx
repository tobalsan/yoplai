// @vitest-environment jsdom
import { fireEvent, getByRole, getByText } from "@testing-library/dom";
import { render } from "solid-js/web";
import { expect, test, vi } from "vitest";
import { ChatPanelTabs } from "./ChatPanelTabs";
import { createAppViews } from "./appViews";

test("loads a captured file from its own session and preserves Show in chat on viewer failure", async () => {
  const request = vi.fn(async (path: string) => path.startsWith("/api/media/")
    ? new Response("name\nHarbor")
    : Response.json({ available: false, reason: "missing" }));
  vi.stubGlobal("fetch", request);
  const show = vi.fn();
  const item = {
    kind: "file" as const, id: "one", recordId: "one", agentId: "pif",
    sessionId: "thread:x", toolCallId: "call", title: "Lighthouse report", filename: "report.csv",
    fileId: "file", mimeType: "text/csv", size: 3072, createdAt: Date.now(), threadTitle: "Harbor",
  };
  const dispose = render(() => {
    const views = createAppViews(() => "durable-main", () => []);
    views.openCaptured(item);
    return <ChatPanelTabs appViews={views} agentId="pif@lab" sessionId="durable-main" agentName="Pif"
      onShowInChat={show} onUserMessage={async () => {}} />;
  }, document.body);
  try {
    await vi.waitFor(() => expect(getByText(document.body, "This file is no longer available")).toBeTruthy());
    expect(request).toHaveBeenCalledWith("/api/media/download/file", expect.objectContaining({ method: "GET" }));
    expect(request).toHaveBeenCalledWith("/api/agents/pif%40lab/sessions/thread%3Ax/mcp-apps/call/view", expect.anything());
    expect(getByRole<HTMLButtonElement>(document.body, "button", { name: "Download Lighthouse report" }).disabled).toBe(true);
    fireEvent.click(getByRole(document.body, "button", { name: "Show in Pif's chat" }));
    expect(show).toHaveBeenCalledWith(item);
  } finally { dispose(); vi.unstubAllGlobals(); }
});

test("an app captured in another thread cannot post into the current chat", async () => {
  const request = vi.fn(async () => Response.json({
    available: true, sandboxUrl: "https://apps.example.test/sandbox/ticket", appsOrigin: "https://apps.example.test",
    server: "bookkeeping", toolName: "balances", csp: {}, args: {}, result: {}, prefersBorder: false,
  }));
  vi.stubGlobal("fetch", request);
  const postToChat = vi.fn(async () => {});
  const dispose = render(() => {
    const views = createAppViews(() => "durable-main", () => []);
    views.openCaptured({
      kind: "app", id: "two", recordId: "two", agentId: "pif",
      sessionId: "thread:x", toolCallId: "balances", title: "Harbor balances",
      createdAt: Date.now(), server: "bookkeeping", tool: "balances", resourceUri: "ui://bookkeeping/balances",
    });
    return <ChatPanelTabs appViews={views} agentId="pif" sessionId="durable-main" onUserMessage={postToChat} />;
  }, document.body);
  try {
    const panel = getByRole(document.body, "tabpanel", { name: "Harbor balances" });
    await vi.waitFor(() => expect(panel.querySelector("iframe")).toBeTruthy());
    const frame = panel.querySelector("iframe")!;
    const reply = vi.spyOn(frame.contentWindow!, "postMessage");
    const send = (message: object) => window.dispatchEvent(new MessageEvent("message", {
      data: { jsonrpc: "2.0", ...message }, source: frame.contentWindow, origin: "https://apps.example.test",
    }));
    send({ method: "ui/notifications/sandbox-proxy-ready" });
    send({ method: "ui/initialize", id: 1, params: { protocolVersion: "2026-01-26" } });
    send({ method: "ui/notifications/initialized" });
    send({ method: "ui/message", id: 2, params: { role: "user", content: [{ type: "text", text: "Wrong conversation" }] } });
    expect(reply.mock.calls.map(([message]) => message)).toContainEqual({
      jsonrpc: "2.0", id: 2, error: { code: -32601, message: "Method not found" },
    });
    expect(postToChat).not.toHaveBeenCalled();
    expect(getByText(panel, /App view · bookkeeping/)).toBeTruthy();
    expect(panel.querySelector("a[download]")).toBeNull();
  } finally { dispose(); vi.unstubAllGlobals(); }
});
