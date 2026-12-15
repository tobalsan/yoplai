import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchCapabilities,
  fetchFullHistory,
  archiveRuntimeSubagent,
  deleteRuntimeSubagent,
  fetchRuntimeSubagents,
  fetchRuntimeSubagentLogs,
} from "./client";

type FetchResponse = {
  ok: boolean;
  json: () => Promise<unknown>;
};

const fetchMock = vi.fn<() => Promise<FetchResponse>>();

function expectFetchCall(url: string, init?: RequestInit) {
  expect(fetchMock).toHaveBeenCalledWith(url, {
    ...init,
    credentials: "include",
  });
}

describe("api client (history, capabilities and subagents)", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("forwards cancellation to a view session lookup", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ messages: [], sessionId: "session" }) });
    const controller = new AbortController();
    await fetchFullHistory("agent", "main", undefined, { limit: 1 }, controller.signal);
    expectFetchCall("/api/agents/agent/history?view=full&sessionKey=main&limit=1", { signal: controller.signal });
  });

  it("preserves MCP App references in HTTP history and active-turn hydration", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({
      sessionId: "session", isStreaming: true,
      messages: [{ role: "toolResult", toolCallId: "call", toolName: "draw", content: [{ type: "text", text: "saved" }], isError: false, timestamp: 1, view: { recordId: "record", server: "fixture", tool: "draw", resourceUri: "ui://drawing" } }],
      activeTurn: { userText: "draw", userTimestamp: 1, startedAt: 2, thinking: "", text: "", toolCalls: [{ id: "call", name: "draw", arguments: {}, status: "done", view: { server: "fixture", tool: "draw", resourceUri: "ui://drawing" } }], toolResults: [{ id: "call", name: "draw", content: "saved", isError: false, view: { recordId: "record", server: "fixture", tool: "draw", resourceUri: "ui://drawing" } }] },
    }) });
    const history = await fetchFullHistory("agent", "main", "session");
    expect(history.messages[0]).toMatchObject({ view: { recordId: "record", server: "fixture", tool: "draw", resourceUri: "ui://drawing" } });
    expect(history.activeTurn?.toolCalls[0]).toMatchObject({ view: { server: "fixture", tool: "draw", resourceUri: "ui://drawing" } });
    expect(history.activeTurn?.toolResults?.[0]).toMatchObject({ view: { recordId: "record" } });
    expectFetchCall("/api/agents/agent/history?view=full&sessionId=session");
  });

  it("fetches capabilities", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        version: 2,
        extensions: { subagents: true },
        agents: ["main"],
        multiUser: false,
      }),
    });

    const res = await fetchCapabilities();

    expectFetchCall("/api/capabilities");
    expect(res.extensions.subagents).toBe(true);
  });

  it("fetches runtime subagent logs", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        cursor: 42,
        events: [{ type: "stdout", text: "hi" }],
      }),
    });

    const res = await fetchRuntimeSubagentLogs("sar_1", 12);

    expectFetchCall("/api/subagents/sar_1/logs?since=12");
    expect(res.cursor).toBe(42);
  });

  it("fetches runtime subagents with cwd filters", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ items: [] }),
    });

    await fetchRuntimeSubagents({
      cwd: "/tmp/worktrees/worker",
      includeArchived: true,
    });

    expectFetchCall(
      "/api/subagents?includeArchived=1&cwd=%2Ftmp%2Fworktrees%2Fworker"
    );
  });

  it("fetches runtime subagents with project and slice filters", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ items: [] }),
    });

    await fetchRuntimeSubagents({
      projectId: "PRO-1",
      sliceId: "PRO-1-S01",
    });

    expectFetchCall("/api/subagents?projectId=PRO-1&sliceId=PRO-1-S01");
  });

  it("archives runtime subagent", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ id: "sar_1", archived: true }),
    });

    const res = await archiveRuntimeSubagent("sar_1");

    expectFetchCall("/api/subagents/sar_1/archive", { method: "POST" });
    expect(res.ok).toBe(true);
  });

  it("deletes runtime subagent", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true }),
    });

    const res = await deleteRuntimeSubagent("sar_1");

    expectFetchCall("/api/subagents/sar_1", { method: "DELETE" });
    expect(res.ok).toBe(true);
  });
});
