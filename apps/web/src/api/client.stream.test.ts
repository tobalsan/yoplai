import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  streamMessage,
  subscribeToFileChanges,
  subscribeToRealtime,
  subscribeToSession,
} from "./client";

type MessageEventLike = { data: string };

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;

  url: string;
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  onopen?: () => void;
  onmessage?: (event: MessageEventLike) => void;
  onerror?: () => void;
  onclose?: () => void;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  receive(event: unknown) {
    this.onmessage?.({ data: JSON.stringify(event) });
  }

  triggerError() {
    this.onerror?.();
  }
}

describe("streamMessage", () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal("window", { location: { protocol: "http:", host: "localhost:5173" } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(["done", "error", "close", "cleanup"])("clears message approval answers once after %s", (event) => {
    const onDeviceApprovalClosed = vi.fn();
    const cleanup = streamMessage("pom@ams", "hello", "main", vi.fn(), vi.fn(), vi.fn(), { onDeviceApprovalClosed });
    const socket = MockWebSocket.instances[0];
    socket.open();
    if (event === "close") socket.close();
    else if (event === "cleanup") cleanup();
    else socket.receive({ type: event, meta: { durationMs: 1 }, message: "Synthetic error" });
    cleanup();
    socket.close();
    expect(onDeviceApprovalClosed).toHaveBeenCalledTimes(1);
  });

  it("carries a project on the run request", () => {
    streamMessage("agent-1", "hello", "fresh", vi.fn(), vi.fn(), vi.fn(), undefined, { projectId: "project-1" });
    const ws = MockWebSocket.instances[0]!;
    ws.open();
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({ projectId: "project-1", sessionKey: "fresh" });
  });

  it("reuses a Durable send ID after a dropped socket and keeps its first admission decision", () => {
    const onAdmitted = vi.fn();
    const onText = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();
    const cleanup = streamMessage("pilot", "Check the greenhouse", "web-seed", onText, onDone, onError, { onAdmitted }, { retryOnDisconnect: true });
    const first = MockWebSocket.instances[0];
    first.open();
    const sent = JSON.parse(first.sent[0]);
    expect(sent.clientSendId).toMatch(/^[0-9a-f-]{36}$/);
    first.receive({ type: "admitted", inTurn: "queue" });
    first.receive({ type: "text", data: "Seedlings " });
    first.close();

    const retry = MockWebSocket.instances[1];
    retry.open();
    expect(JSON.parse(retry.sent[0])).toEqual(sent);
    retry.receive({ type: "admitted" });
    retry.receive({ type: "text", data: "Seedlings are ready." });
    retry.receive({ type: "done", meta: { sessionId: "durable-main", durationMs: 10 } });
    expect(onAdmitted.mock.calls).toEqual([["queue"]]);
    expect(onText.mock.calls.flat().join("")).toBe("Seedlings are ready.");
    expect(onDone).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    cleanup();

    const stop = streamMessage("pilot", "Check the greenhouse", "web-seed", vi.fn(), vi.fn(), vi.fn());
    const next = MockWebSocket.instances[2];
    next.open();
    expect(JSON.parse(next.sent[0]).clientSendId).not.toBe(sent.clientSendId);
    stop();
  });

  it("routes streaming events to callbacks", () => {
    const onAdmitted = vi.fn();
    const onText = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();
    const onThinking = vi.fn();
    const onToolCall = vi.fn();
    const onToolStart = vi.fn();
    const onToolEnd = vi.fn();
    const onSessionReset = vi.fn();
    const onProgress = vi.fn();

    const cleanup = streamMessage(
      "agent-1",
      "hello",
      "main",
      onText,
      onDone,
      onError,
      {
        onAdmitted,
        onThinking,
        onToolCall,
        onToolStart,
        onToolEnd,
        onSessionReset,
        onProgress,
      }
    );

    const ws = MockWebSocket.instances[0];
    expect(ws).toBeTruthy();

    ws.open();
    expect(ws.sent.length).toBe(1);
    expect(JSON.parse(ws.sent[0] ?? "{}")).toEqual({
      type: "send",
      agentId: "agent-1",
      sessionKey: "main",
      message: "hello",
      clientSendId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });

    ws.receive({ type: "text", data: "hi" });
    ws.receive({ type: "admitted" });
    ws.receive({ type: "thinking", data: "plan" });
    ws.receive({ type: "tool_call", id: "1", name: "bash", arguments: { cmd: "ls" } });
    ws.receive({ type: "tool_start", toolName: "bash" });
    ws.receive({ type: "tool_end", toolName: "bash", isError: false });
    ws.receive({ type: "session_reset", sessionId: "s1" });
    ws.receive({ type: "progress", label: "Checking files", current: 1, total: 2, taskId: "task-1" });
    ws.receive({ type: "done", meta: { durationMs: 12 } });
    ws.receive({ type: "error", message: "nope" });

    expect(onText).toHaveBeenCalledWith("hi");
    expect(onAdmitted.mock.calls).toEqual([[undefined]]);
    expect(onThinking).toHaveBeenCalledWith("plan");
    expect(onToolCall).toHaveBeenCalledWith("1", "bash", { cmd: "ls" });
    expect(onToolStart).toHaveBeenCalledWith("bash");
    expect(onToolEnd).toHaveBeenCalledWith("bash", false);
    expect(onSessionReset).toHaveBeenCalledWith("s1");
    expect(onProgress).toHaveBeenCalledWith({ label: "Progress updated.", current: 1, total: 2, taskId: "task-1" });
    expect(onDone).toHaveBeenCalledWith({ durationMs: 12 });
    expect(onError).not.toHaveBeenCalled();

    cleanup();
    expect(ws.readyState).toBe(MockWebSocket.CLOSED);
  });

  it("reports connection errors", () => {
    const onText = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();

    streamMessage("agent-2", "hi", "main", onText, onDone, onError);

    const ws = MockWebSocket.instances[0];
    ws.triggerError();

    expect(onError).toHaveBeenCalledWith("Connection error");
  });

  it("calls onError when socket closes without a terminal done/error event", () => {
    const onDone = vi.fn();
    const onError = vi.fn();

    streamMessage("agent-3", "hi", "main", vi.fn(), onDone, onError);

    const ws = MockWebSocket.instances[0];
    ws.open();
    // Socket closes with no done/error — stale thinking state scenario
    ws.close();

    expect(onError).toHaveBeenCalledWith("Connection closed");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("does not call onError on close after a done event was received", () => {
    const onDone = vi.fn();
    const onError = vi.fn();

    streamMessage("agent-4", "hi", "main", vi.fn(), onDone, onError);

    const ws = MockWebSocket.instances[0];
    ws.open();
    ws.receive({ type: "done", meta: { durationMs: 50 } });
    ws.close();

    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it("passes the reason and code for a refused send to the message error callback", () => {
    const onError = vi.fn();
    const stop = streamMessage("pilot", "Check this file", "main", vi.fn(), vi.fn(), onError);
    const socket = MockWebSocket.instances[0];
    socket.open();
    socket.receive({
      type: "error", code: "send_rejected", message: "internal diagnostic", userMessage: "Attachment is missing.",
    });
    expect(onError.mock.calls).toEqual([["Attachment is missing.", "send_rejected"]]);
    expect(socket.readyState).toBe(MockWebSocket.CLOSED);
    stop();
  });

  it("does not call onError on close after an error event was received", () => {
    const onDone = vi.fn();
    const onError = vi.fn();

    streamMessage("agent-5", "hi", "main", vi.fn(), onDone, onError);

    const ws = MockWebSocket.instances[0];
    ws.open();
    ws.receive({ type: "error", message: "backend failure", userMessage: "Safe failure notice" });
    ws.receive({ type: "error", message: "second raw failure" });
    ws.close();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith("Safe failure notice");
  });

  it("does not call onError on close after explicit cleanup", () => {
    const onDone = vi.fn();
    const onError = vi.fn();

    const cleanup = streamMessage("agent-6", "hi", "main", vi.fn(), onDone, onError);

    const ws = MockWebSocket.instances[0];
    ws.open();
    cleanup();

    expect(onError).not.toHaveBeenCalled();
  });
});

describe("subscribeToSession", () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal("window", { location: { protocol: "http:", host: "localhost:5173" } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reloads history once the subscription is active", () => {
    const onHistoryUpdated = vi.fn();

    const cleanup = subscribeToSession("agent-1", "project:PRO-1:lead-1", {
      onHistoryUpdated,
    });

    const ws = MockWebSocket.instances[0];
    expect(ws).toBeTruthy();

    ws.open();

    expect(ws.sent).toEqual([
      JSON.stringify({
        type: "subscribe",
        agentId: "agent-1",
        sessionKey: "project:PRO-1:lead-1",
      }),
    ]);
    expect(onHistoryUpdated).toHaveBeenCalledTimes(1);

    cleanup();
  });
});

describe("subscribeToFileChanges", () => {
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal("window", {
      location: { protocol: "http:", host: "localhost:5173" },
      setTimeout,
      clearTimeout,
    });
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      const cleanup = cleanups.pop();
      cleanup?.();
    }
    vi.unstubAllGlobals();
  });

  it("delivers file and agent events and cleans up shared socket", () => {
    const onFileChanged = vi.fn();
    const onAgentChanged = vi.fn();

    const cleanup = subscribeToFileChanges({ onFileChanged, onAgentChanged });
    cleanups.push(cleanup);
    const ws = MockWebSocket.instances[0];

    expect(ws).toBeTruthy();
    ws.open();
    expect(ws.sent).toEqual([]);

    ws.receive({
      type: "file_changed",
      projectId: "PRO-1",
      file: "README.md",
    });
    ws.receive({ type: "agent_changed", projectId: "PRO-1" });

    expect(onFileChanged).toHaveBeenCalledWith("PRO-1", "README.md");
    expect(onAgentChanged).toHaveBeenCalledWith("PRO-1");

    cleanup();
    expect(ws.readyState).toBe(MockWebSocket.CLOSED);
  });

  it("shares one socket across subscribers", () => {
    const first = subscribeToFileChanges({ onAgentChanged: vi.fn() });
    const second = subscribeToFileChanges({ onFileChanged: vi.fn() });
    cleanups.push(second, first);

    expect(MockWebSocket.instances.length).toBe(1);
    const ws = MockWebSocket.instances[0];
    ws.open();

    first();
    expect(ws.readyState).not.toBe(MockWebSocket.CLOSED);
    second();
    expect(ws.readyState).toBe(MockWebSocket.CLOSED);
  });
});

describe("subscribeToRealtime", () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal("window", {
      location: { protocol: "http:", host: "localhost:5173" },
      setTimeout,
      clearTimeout,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends session interests and filters project events", () => {
    const onEvent = vi.fn();
    const cleanup = subscribeToRealtime({
      interests: [
        { type: "session", agentId: "agent-1", sessionKey: "main" },
        { type: "project", projectId: "PRO-1" },
      ],
      onEvent,
    });

    const ws = MockWebSocket.instances[0];
    ws.open();

    expect(ws.sent).toContain(
      JSON.stringify({
        type: "subscribe",
        agentId: "agent-1",
        sessionKey: "main",
      })
    );

    ws.receive({ type: "file_changed", projectId: "PRO-2", file: "README.md" });
    ws.receive({ type: "file_changed", projectId: "PRO-1", file: "README.md" });
    ws.receive({ type: "text", data: "hi" });

    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(onEvent).toHaveBeenNthCalledWith(1, {
      type: "file_changed",
      projectId: "PRO-1",
      file: "README.md",
    });
    expect(onEvent).toHaveBeenNthCalledWith(2, { type: "text", data: "hi" });

    cleanup();
    expect(ws.sent).toContain(JSON.stringify({ type: "unsubscribe" }));
  });
});

// The wire payloads here come from the slice 1b contract, independently of the web projections.
describe("MCP App wire delivery", () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal("window", { location: { protocol: "http:", host: "localhost:5173" }, setTimeout, clearTimeout });
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(["direct", "queued", "background"])("preserves view data on the %s connection", (path) => {
    const onToolCall = vi.fn();
    const onToolResult = vi.fn();
    const onActiveTurn = vi.fn();
    const cleanup = path === "background"
      ? subscribeToSession("agent", "main", { onToolCall, onToolResult, onActiveTurn })
      : streamMessage("agent", "draw", "main", vi.fn(), vi.fn(), vi.fn(), { onToolCall, onToolResult });
    const socket = MockWebSocket.instances[0]!;
    socket.open();
    if (path === "queued") socket.receive({ type: "done", meta: { queued: true } });
    // Queued follow-up execution is delivered on the background session subscription.
    const queuedCleanup = path === "queued" ? subscribeToSession("agent", "main", { onToolCall, onToolResult, onActiveTurn }) : undefined;
    const delivery = path === "queued" ? MockWebSocket.instances[1]! : socket;
    if (queuedCleanup) delivery.open();
    delivery.receive({ type: "tool_call", id: "view-1", name: "draw", arguments: {}, view: { server: "fixture", tool: "draw", resourceUri: "ui://drawing" } });
    delivery.receive({ type: "tool_result", id: "view-1", name: "draw", content: "drawn", view: { server: "fixture", tool: "draw", resourceUri: "ui://drawing", recordId: "saved-1" } });
    expect(onToolCall).toHaveBeenCalledWith("view-1", "draw", {}, undefined, { server: "fixture", tool: "draw", resourceUri: "ui://drawing" });
    expect(onToolResult).toHaveBeenCalledWith("view-1", "draw", "drawn", false, undefined, undefined, { server: "fixture", tool: "draw", resourceUri: "ui://drawing", recordId: "saved-1" });
    queuedCleanup?.();
    cleanup();
  });

  it("preserves active-turn call markers and result refs on realtime reconnect delivery", () => {
    const onActiveTurn = vi.fn();
    const cleanup = subscribeToSession("agent", "main", { onActiveTurn });
    const socket = MockWebSocket.instances[0]!;
    socket.open();
    socket.receive({ type: "active_turn", agentId: "agent", sessionId: "session", userText: "draw", userTimestamp: 1, startedAt: 2, thinking: "", text: "", toolCalls: [{ id: "c", name: "draw", arguments: {}, status: "done", view: { server: "fixture", tool: "draw", resourceUri: "ui://drawing" } }], toolResults: [{ id: "c", name: "draw", content: "drawn", isError: false, view: { server: "fixture", tool: "draw", resourceUri: "ui://drawing", recordId: "saved" } }] });
    expect(onActiveTurn.mock.calls[0]?.[0]).toMatchObject({ toolCalls: [{ view: { server: "fixture", tool: "draw", resourceUri: "ui://drawing" } }], toolResults: [{ view: { recordId: "saved" } }] });
    cleanup();
  });
});
