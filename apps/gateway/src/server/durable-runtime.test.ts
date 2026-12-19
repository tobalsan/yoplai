import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry, type Conversation } from "@earendil-works/pi-durable";
import fs from "node:fs/promises";
import path from "node:path";
import Database from "better-sqlite3";
import type { AssistantMessage } from "@earendil-works/pi-ai-durable";
import { UserFacingError, type AgentRuntime, type DeliverySink, type ExtensionContext, type FeedDetail, type FeedWindow, type RoomRunTrace, type RuntimeMcp } from "@mage/shared";
import { expect, it, vi } from "vitest";
import type { DurableModelsFactory } from "../durable/models.js";
import { RuntimeToolsEntry } from "../durable/state.js";
import { durableStorePath } from "../durable/store-path.js";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";
import { runtimeFixture } from "../test-utils/durable-runtime.js";
import { claudeModel, stubMaintenanceProvider } from "../test-utils/maintenance-provider.js";

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}

const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgaGAAAAEEAIFw9selAAAAAElFTkSuQmCC";

it("streams a runtime agent's answer into Durable Main using its SDK and the gateway transcript", async () => {
  const release = latch();
  const run = vi.fn<AgentRuntime["run"]>();
  run.mockImplementation(async ({ onEvent }) => {
    onEvent({ type: "text", data: "Greenhouse " });
    await release.promise;
    onEvent({ type: "text", data: "ready." });
    return { text: "Greenhouse ready." };
  });
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)] });
  try {
    expect(await (await gateway.request("local", "/api/agents/pilot")).json()).toHaveProperty("durable", true);
    const response = await gateway.postMessage("local", "Check the greenhouse", { clientSendId: "greenhouse" });
    expect(response.status).toBe(202);
    await vi.waitFor(async () => {
      const feed = await gateway.request("local", "/api/agents/pilot/feed");
      expect(await feed.json()).toMatchObject({ live: { text: "Greenhouse " } });
    });
    expect(run).toHaveBeenCalledTimes(1);
    const [params] = run.mock.calls[0];
    expect(params).toMatchObject({
      agentId: "pilot", sessionId: "durable-main", message: "[from Local user via web]\nCheck the greenhouse",
      model: { provider: "faux", model: "fixture" },
    });
    expect(params.env).toStrictEqual({
      MAGE_CONVERSATION_AGENT_ID: "pilot",
      MAGE_CONVERSATION_OWNER_ID: "local",
      MAGE_CONVERSATION_REF: "main",
      YOPLAI_CONVERSATION_AGENT_ID: "pilot",
      YOPLAI_CONVERSATION_OWNER_ID: "local",
      YOPLAI_CONVERSATION_REF: "main",
    });
    const prompt = await params.host.systemPrompt();
    expect(prompt.text).toContain("Runtime: Echo fixture");
    expect(prompt.text).toContain("## Activity labels");
    expect(prompt.text).toContain("User messages carry a [from <name> via web] header.");
    expect(prompt.text).not.toContain("Call `turn_plan`");
    release.resolve();
    expect((await gateway.waitForIdle("local")).items.filter(({ role }) => role === "assistant"))
      .toEqual([expect.objectContaining({ text: "Greenhouse ready." })]);
    expect(gateway.callCount()).toBe(0);
  } finally {
    release.resolve();
    await gateway.close();
  }
}, 20_000);

it("completes a Durable Main send when the runtime's final reply differs from its streamed text", async () => {
  const release = latch();
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(async ({ onEvent }) => {
      onEvent({ type: "text", data: "Found it." });
      await release.promise;
      return { text: "Done." };
    })],
  });
  try {
    const sender = await gateway.send("local", "Find the trays", { clientSendId: "find-trays" }, "ws");
    const streamedText = () => sender.events.flatMap((event) => event.type === "text" ? [event.data] : []).join("");
    await vi.waitFor(() => expect(streamedText()).toBe("Found it."));
    release.resolve();

    await vi.waitFor(() => expect(sender.events.some(({ type }) => type === "done" || type === "error")).toBe(true));
    expect(sender.events.at(-1)).toMatchObject({ type: "done" });
    expect(sender.events).not.toContainEqual(expect.objectContaining({ type: "error" }));
    expect(streamedText()).toBe("Found it.");
    expect((await gateway.waitForIdle("local")).items.filter(({ role }) => role === "assistant"))
      .toEqual([expect.objectContaining({ text: "Done." })]);
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it("delivers a branded runtime failure to the durable feed and the sending socket", async () => {
  const run = vi.fn<AgentRuntime["run"]>().mockRejectedValue(new UserFacingError("Install the Greenhouse CLI."));
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)] });
  try {
    const sender = await gateway.send("local", "Water the trays", { clientSendId: "water" }, "ws");
    await vi.waitFor(() => expect(sender.events).toContainEqual({ type: "error", message: "Install the Greenhouse CLI." }));
    expect((await gateway.waitForIdle("local")).items.at(-1)).toMatchObject({ text: "Install the Greenhouse CLI." });
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    await gateway.close();
  }
});

it("keeps agent Reasoning and literal chat text on legacy HTTP and WebSocket sends", async () => {
  const run = vi.fn<AgentRuntime["run"]>().mockResolvedValue({ text: "Ready." });
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo\nreasoning: high",
    fixtureExtensions: [runtimeFixture(run)],
  });
  try {
    const httpOptions = { clientSendId: "legacy-http", thinkLevel: "low" };
    expect((await gateway.send("local", "/think high", httpOptions)).status).toBe(202);
    const wsOptions = { clientSendId: "legacy-ws", thinkLevel: "bogus" };
    const ws = await gateway.send("local", "/t high", wsOptions, "ws");
    await vi.waitFor(() => expect(ws.events).toContainEqual(expect.objectContaining({ type: "done" })));
    expect(ws.events).toContainEqual(expect.objectContaining({ type: "admitted" }));
    expect(run.mock.calls.map(([params]) => [params.message, params.thinkLevel])).toEqual([
      ["[from Local user via web]\n/think high", "high"],
      ["[from Local user via web]\n/t high", "high"],
    ]);
  } finally {
    await gateway.close();
  }
});

it("shows native thinking and tool activity and preserves usage with a native end_turn reason", async () => {
  const finals: AssistantMessage[] = [];
  const release = latch();
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo\nreasoning: high",
    fixtureExtensions: [runtimeFixture(async ({ onEvent, onHistoryEvent, thinkLevel }) => {
      expect(thinkLevel).toBe("high");
      onEvent({ type: "thinking", data: "Checking the trays." });
      onEvent({ type: "tool_call", id: "inspect-1", name: "inspect", arguments: { tray: 1 } });
      onEvent({ type: "tool_result", id: "inspect-1", name: "inspect", content: "Watered recently", isError: false });
      await release.promise;
      onEvent({ type: "text", data: "All trays are watered." });
      onHistoryEvent({ type: "meta", stopReason: "end_turn", usage: { input: 25, output: 8, cacheRead: 4, totalTokens: 37 }, timestamp: Date.now() });
      return { text: "All trays are watered." };
    })],
    wrapModels: observeFinals(finals),
  });
  try {
    expect((await gateway.postMessage("local", "Inspect tray one", { clientSendId: "inspect" })).status).toBe(202);
    await vi.waitFor(async () => {
      const feed = await gateway.request("local", "/api/agents/pilot/feed");
      expect(await feed.json()).toMatchObject({
        live: {
          reasoning: ["Checking the trays."],
          toolCalls: [{ id: "inspect-1", name: "inspect", arguments: { tray: 1 }, status: "done", isError: false }],
        },
      });
    });
    release.resolve();
    expect((await gateway.waitForIdle("local")).items.at(-1)).toMatchObject({ role: "assistant", text: "All trays are watered." });
    expect(finals).toEqual([expect.objectContaining({
      stopReason: "stop",
      content: [
        { type: "thinking", thinking: "Checking the trays.", startedAt: expect.any(Number), endedAt: expect.any(Number) },
        { type: "text", text: "All trays are watered." },
      ],
      usage: expect.objectContaining({ input: 25, output: 8, cacheRead: 4, cacheWrite: 0, totalTokens: 37 }),
    })]);
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it("keeps the arrival times of separate CLI thoughts live and after restart", async () => {
  const closeFirst = latch();
  const finish = latch();
  let firstStart = 0;
  let firstEnd = 0;
  let secondStart = 0;
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(async ({ onEvent }) => {
      firstStart = Date.now();
      onEvent({ type: "thinking", data: "Checking pears." });
      await closeFirst.promise;
      firstEnd = Date.now();
      onEvent({ type: "thinking", data: " Seven trees." });
      onEvent({ type: "text", data: "Now the plums." });
      secondStart = Date.now();
      onEvent({ type: "thinking", data: "Checking plums." });
      await finish.promise;
      return { text: "Both rows checked." };
    })],
  });
  const first = { type: "thinking", thinking: "Checking pears." };
  const second = { type: "thinking", thinking: "Checking plums." };
  try {
    expect((await gateway.postMessage("local", "Check the fruit rows", { clientSendId: "cli-thought-timing" })).status).toBe(202);
    await vi.waitFor(async () => {
      const part = (await readFeed(gateway)).live?.parts?.[0];
      expect(part).toMatchObject({ ...first, startedAt: expect.any(Number) });
      expect(part).not.toHaveProperty("endedAt");
    });
    closeFirst.resolve();
    await vi.waitFor(async () => {
      const parts = (await readFeed(gateway)).live?.parts?.filter((part) => part.type === "thinking");
      expect(parts).toMatchObject([
        { ...first, thinking: "Checking pears. Seven trees.", startedAt: expect.any(Number), endedAt: expect.any(Number) },
        { ...second, startedAt: expect.any(Number) },
      ]);
      expect(parts?.[1]).not.toHaveProperty("endedAt");
    });
    const liveThoughts = (await readFeed(gateway)).live!.parts!.filter((part) => part.type === "thinking");
    expect(liveThoughts[0].startedAt).toBeGreaterThanOrEqual(firstStart);
    expect(liveThoughts[0].endedAt).toBeGreaterThanOrEqual(firstEnd);
    expect(liveThoughts[1].startedAt).toBeGreaterThanOrEqual(secondStart);
    finish.resolve();
    const item = (await gateway.waitForIdle("local")).items.at(-1)!;
    expect(item).toMatchObject({ role: "assistant", hasTrace: true, toolCallCount: 0 });
    const route = "/api/agents/pilot/feed/messages/" + item.id;
    const settled = await (await gateway.request("local", route)).json() as FeedDetail;
    expect(settled.parts?.filter((part) => part.type === "thinking")).toEqual([
      liveThoughts[0], { ...liveThoughts[1], endedAt: liveThoughts[1].startedAt },
    ]);
    await gateway.restart();
    expect(await (await gateway.request("local", route)).json()).toEqual(settled);
  } finally {
    closeFirst.resolve();
    finish.resolve();
    await gateway.close();
  }
}, 15000);

it.each([false, true])("keeps native timing and order, caps long arguments and settles unanswered calls (queued: %s)", async (queued) => {
  const long = "x".repeat(2_500);
  const catalogStarted = latch();
  const allowCatalog = latch();
  const fixture = runtimeFixture(async ({ onEvent }) => {
    onEvent({ type: "thinking", data: "Look at the tray." });
    onEvent({ type: "tool_call", id: "write-1", name: "write_file", arguments: { path: "tray.txt", body: long } });
    if (queued) await catalogStarted.promise;
    await new Promise((resolve) => setTimeout(resolve, 25));
    onEvent({ type: "tool_result", id: "write-1", name: "write_file", content: "ok", isError: false });
    allowCatalog.resolve();
    onEvent({ type: "thinking", data: "Now water it." });
    onEvent({ type: "tool_call", id: "water-1", name: "water", arguments: { tray: 1 } });
    return { text: "" };
  });
  if (queued) fixture.getAgentTools = async () => {
    catalogStarted.resolve();
    await allowCatalog.promise;
    return [];
  };
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [fixture] });
  try {
    expect((await gateway.send("local", "Tend the tray", { clientSendId: "tend" })).status).toBe(202);
    const answer = (await readFeed(gateway)).items.at(-1)!;
    expect(answer).toMatchObject({ role: "assistant", toolCallCount: 2 });
    const detail: FeedDetail = await (await gateway.request("local", "/api/agents/pilot/feed/messages/" + answer.id)).json();
    expect(detail.parts!.map((part) => part.type === "tool" ? "tool:" + part.call.id : part.type)).toEqual([
      "thinking", "tool:write-1", "thinking", "tool:water-1",
    ]);
    expect(detail.parts!.filter((part) => part.type === "thinking")).toEqual([
      { type: "thinking", thinking: "Look at the tray.", startedAt: expect.any(Number), endedAt: expect.any(Number) },
      { type: "thinking", thinking: "Now water it.", startedAt: expect.any(Number), endedAt: expect.any(Number) },
    ]);
    expect(detail.toolCalls).toMatchObject([
      { id: "write-1", status: "done", arguments: { path: "tray.txt", body: "x".repeat(2_000) + "…" } },
      { id: "water-1", status: "done", isError: false },
    ]);
    const [write, water] = detail.toolCalls;
    expect(typeof write.startedAt).toBe("number");
    expect(typeof write.endedAt).toBe("number");
    expect(write.endedAt! - write.startedAt!).toBeGreaterThanOrEqual(20);
    expect(water.startedAt).toEqual(expect.any(Number));
    expect(water.endedAt).toBe(water.startedAt);
  } finally {
    allowCatalog.resolve();
    await gateway.close();
  }
});

it("shows a capped preview of successful and failed CLI tool output", async () => {
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(async ({ onEvent }) => {
      for (const [id, content, isError] of [
        ["read", "x".repeat(2_500), false],
        ["missing", "Tray not found", true],
        ["empty", "", false],
      ] as const) {
        onEvent({ type: "tool_call", id, name: "check_tray", arguments: {} });
        onEvent({ type: "tool_result", id, name: "check_tray", content, isError });
      }
      return { text: "Tray check complete." };
    })],
  });
  try {
    expect((await gateway.send("local", "Check the trays", { clientSendId: "check-trays" })).status).toBe(202);
    const answer = (await readFeed(gateway)).items.at(-1)!;
    const detail: FeedDetail = await (await gateway.request("local", "/api/agents/pilot/feed/messages/" + answer.id)).json();
    expect(detail.toolCalls).toMatchObject([
      { id: "read", status: "done", result: { text: "x".repeat(2_000) + "…" } },
      { id: "missing", status: "error", result: { text: "Tray not found" } },
      { id: "empty", status: "done", result: { text: "" } },
    ]);
  } finally {
    await gateway.close();
  }
});

it.each([false, true])("keeps CLI progress out of live and stored thoughts (with reasoning: %s)", async (thinking) => {
  const finals: AssistantMessage[] = [];
  const release = latch();
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(async ({ onEvent }) => {
      if (thinking) onEvent({ type: "thinking", data: "Check the tray. " });
      onEvent({ type: "progress", label: "Waiting for the reading" });
      if (thinking) onEvent({ type: "thinking", data: "It looks dry." });
      onEvent({ type: "text", data: "The reading is ready." });
      await release.promise;
      return { text: "The reading is ready." };
    })],
    wrapModels: observeFinals(finals),
  });
  const expected = thinking ? ["Check the tray. It looks dry."] : [];
  try {
    expect((await gateway.postMessage("local", "Check moisture", { clientSendId: "moisture" })).status).toBe(202);
    await vi.waitFor(async () => {
      const feed: FeedWindow = await (await gateway.request("local", "/api/agents/pilot/feed")).json();
      expect(feed.live?.text).toBe("The reading is ready.");
      expect(feed.live?.reasoning).toEqual(expected);
    });
    release.resolve();
    const answer = (await gateway.waitForIdle("local")).items.at(-1)!;
    const detail: FeedDetail = await (await gateway.request("local", "/api/agents/pilot/feed/messages/" + answer.id)).json();
    expect(detail.parts?.filter((part) => part.type === "thinking")).toEqual(expected.map((thinking) => ({ type: "thinking", thinking, startedAt: expect.any(Number), endedAt: expect.any(Number) })));
    expect(finals).toHaveLength(1);
    expect(finals[0].content.filter((block) => block.type === "thinking").map((block) => block.thinking)).toEqual(expected);
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it("keeps overlapping CLI calls running independently and clears progress across abort", async () => {
  const started = [latch(), latch(), latch(), latch()];
  const releases = [latch(), latch(), latch(), latch()];
  const next = latch();
  const startNextTool = latch();
  const finals: AssistantMessage[] = [];
  const report: Array<(label: string) => void> = [];
  const name = "scan_bed";
  const run = vi.fn<AgentRuntime["run"]>().mockImplementationOnce(async ({ host, onEvent, abortSignal }) => {
    const mcp = await host.mcp?.();
    if (!mcp) throw new Error("Missing runtime tools");
    onEvent({ type: "text", data: "» Scanning the garden beds\n" });
    const scan = async (id: string, index: number) => {
      onEvent({ type: "tool_call", id, name, arguments: { index } });
      const response = await runtimeMcpRequest(mcp, "tools/call", {
        name, arguments: { index }, _meta: { "claudecode/toolUseId": id },
      });
      const payload = await response.json();
      onEvent({ type: "tool_result", id, name, content: "Scan complete", isError: !!payload.result?.isError });
    };
    const scans = [scan("left", 0), scan("right", 1)];
    await Promise.all([started[0].promise, started[1].promise]);
    onEvent({ type: "text", data: "The scans overlap." });
    await Promise.all(scans);
    void scan("center", 2).catch(() => undefined);
    if (!abortSignal.aborted) {
      await new Promise<void>((resolve) => abortSignal.addEventListener("abort", () => resolve(), { once: true }));
    }
    return { text: "", aborted: true };
  }).mockImplementationOnce(async ({ host, onEvent }) => {
    onEvent({ type: "tool_call", id: "center", name, arguments: {} });
    onEvent({ type: "text", data: "Fresh reply." });
    next.resolve();
    await startNextTool.promise;
    const mcp = await host.mcp?.();
    if (!mcp) throw new Error("Missing runtime tools");
    const result = await runtimeMcpRequest(mcp, "tools/call", {
      name, arguments: { index: 3 }, _meta: { "claudecode/toolUseId": "center" },
    }).then((response) => response.json());
    onEvent({ type: "tool_result", id: "center", name, content: "Fresh result", isError: !!result.result?.isError });
    return { text: "Fresh reply." };
  });
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo\ntoolDeferral: { enabled: false }",
    wrapModels: observeFinals(finals),
    fixtureExtensions: [{
      ...runtimeFixture(run),
      getAgentTools: () => [{
        name, description: "Scan one garden bed.",
        parameters: { type: "object", properties: { index: { type: "integer" } }, required: ["index"] },
        async execute(args, { emitProgress }) {
          const { index } = args as { index: number };
          report[index] = (label) => emitProgress?.({ label });
          started[index].resolve();
          await releases[index].promise;
          return "Scan complete";
        },
      }],
    }],
  });
  try {
    const observer = await gateway.socket();
    observer.send({ type: "subscribeFeed", agentId: "pilot" });
    await gateway.postMessage("local", "Scan the garden", { clientSendId: "overlap-progress" });
    await vi.waitFor(() => expect(report.filter(Boolean)).toHaveLength(2));
    await vi.waitFor(async () => expect((await readFeed(gateway)).live?.text).toBe("The scans overlap."));
    report[0]("Left bed one");
    report[1]("Right bed one");
    report[0]("Left bed two");
    const running = [
      { id: "left", label: "Scanning the garden beds", status: "running", progress: "Left bed two" },
      { id: "right", label: "Scanning the garden beds", status: "running", progress: "Right bed one" },
    ];
    await vi.waitFor(() => expect(observer.events).toContainEqual(expect.objectContaining({
      type: "feed_delta", live: expect.objectContaining({ reasoning: [], toolCalls: expect.arrayContaining(running.map((call) => expect.objectContaining(call))) }),
    })));
    releases[1].resolve();
    await vi.waitFor(async () => {
      const calls = (await readFeed(gateway)).live?.toolCalls;
      expect(calls).toMatchObject([running[0], { id: "right", status: "done" }]);
      expect(calls?.[1]).not.toHaveProperty("progress");
    });
    releases[0].resolve();
    await vi.waitFor(async () => {
      const calls = (await readFeed(gateway)).live?.toolCalls;
      expect(calls?.slice(0, 2).map(({ id, status, progress }) => [id, status, progress])).toEqual([
        ["left", "done", undefined], ["right", "done", undefined],
      ]);
    });
    await vi.waitFor(() => expect(report[2]).toBeDefined());
    report[2]("Center bed in progress");
    await vi.waitFor(async () => expect((await readFeed(gateway)).live?.toolCalls.at(-1)).toMatchObject({
      id: "center", status: "running", progress: "Center bed in progress",
    }));
    const { live } = await readFeed(gateway);
    expect(await (await post(gateway, "/api/agents/pilot/stop", { runId: live?.runId })).json()).toEqual({ status: "stopped" });
    await gateway.waitForIdle("local");
    await gateway.postMessage("local", "Scan again", { clientSendId: "next-progress" });
    await next.promise;
    report[2]("Stale scan");
    releases[2].resolve();
    await vi.waitFor(async () => {
      const current = (await readFeed(gateway)).live;
      expect(current?.toolCalls).toMatchObject([{ id: "center", status: "running" }]);
      expect(current?.toolCalls[0]).not.toHaveProperty("progress");
    });
    startNextTool.resolve();
    await vi.waitFor(() => expect(report[3]).toBeDefined());
    report[3]("Fresh scan");
    await vi.waitFor(async () => expect((await readFeed(gateway)).live).toMatchObject({
      reasoning: [], toolCalls: [{ id: "center", status: "running", progress: "Fresh scan" }],
    }));
    releases[3].resolve();
    const answer = (await gateway.waitForIdle("local")).items.at(-1)!;
    expect(finals.at(-1)?.content).toEqual([{ type: "text", text: "Fresh reply." }]);
    const detail = await (await gateway.request("local", "/api/agents/pilot/feed/messages/" + answer.id)).json();
    expect(detail.toolCalls).toMatchObject([{ id: "center", status: "done" }]);
    expect(detail.toolCalls[0]).not.toHaveProperty("progress");
    const db = new Database(durableStorePath(gateway.home, "pilot"), { readonly: true });
    try {
      const row = db.prepare("select record from entries where json_extract(record, '$.kind') = ? order by id desc")
        .get(RuntimeToolsEntry.kind) as { record: string };
      expect(row.record).toContain("Fresh result");
      expect(row.record).not.toContain("Fresh scan");
      expect(row.record).not.toContain('"progress"');
    } finally {
      db.close();
    }
  } finally {
    releases.forEach(({ resolve }) => resolve());
    startNextTool.resolve();
    await gateway.close();
  }
}, 15000);

it("places a native call after the thinking that preceded it when the streamed text is dropped", async () => {
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(async ({ onEvent }) => {
      onEvent({ type: "text", data: "Partial words\n» Checking the tray\n" });
      onEvent({ type: "tool_call", id: "peek", name: "peek", arguments: {} });
      onEvent({ type: "thinking", data: "Decided." });
      return { text: "" };
    })],
  });
  try {
    expect((await gateway.send("local", "Peek", { clientSendId: "peek" })).status).toBe(202);
    const answer = (await readFeed(gateway)).items.at(-1)!;
    const detail: FeedDetail = await (await gateway.request("local", "/api/agents/pilot/feed/messages/" + answer.id)).json();
    expect(detail.parts!.map((part) => part.type === "tool" ? "tool" : part.type)).toEqual(["tool", "thinking"]);
    expect(detail.toolCalls[0]).not.toHaveProperty("label");
    const db = new Database(durableStorePath(gateway.home, "pilot"), { readonly: true });
    try {
      const row = db.prepare("select record from entries where json_extract(record, '$.kind') = ?")
        .get(RuntimeToolsEntry.kind) as { record: string };
      expect(JSON.parse(row.record).data).toMatchObject([{ id: "peek", name: "peek" }]);
      expect(row.record).not.toContain("Partial words");
      expect(row.record).not.toContain("Checking the tray");
    } finally {
      db.close();
    }
  } finally {
    await gateway.close();
  }
});

it("keeps narration, thinking and tool calls in the order they happened, live and settled", async () => {
  const release = latch();
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(async ({ onEvent }) => {
      onEvent({ type: "text", data: "Reading the " });
      onEvent({ type: "text", data: "trays.\n» Reading the garden trays…\n" });
      onEvent({ type: "tool_call", id: "read-1", name: "read", arguments: {} });
      onEvent({ type: "tool_result", id: "read-1", name: "read", content: "ok", isError: false });
      onEvent({ type: "text", data: "Now watering." });
      onEvent({ type: "thinking", data: "Which tray?\n» A thought, not a label" });
      onEvent({ type: "text", data: "» Watering the garden tray\n" });
      onEvent({ type: "tool_call", id: "water-1", name: "water", arguments: {} });
      onEvent({ type: "tool_result", id: "water-1", name: "water", content: "ok", isError: false });
      onEvent({ type: "text", data: "All watered." });
      await release.promise;
      return { text: "All watered." };
    })],
  });
  const order = (parts: NonNullable<FeedDetail["parts"]>) =>
    parts.map((part) => part.type === "tool" ? "tool:" + part.call.id : part.type === "text" ? "text:" + part.text : "thinking:" + part.thinking);
  const expected = ["text:Reading the trays.\n", "tool:read-1", "text:Now watering.", "thinking:Which tray?\n» A thought, not a label", "tool:water-1", "text:All watered."];
  try {
    expect((await gateway.postMessage("local", "Water", { clientSendId: "order" })).status).toBe(202);
    await vi.waitFor(async () => {
      const feed = await (await gateway.request("local", "/api/agents/pilot/feed")).json();
      expect(order(feed.live.parts)).toEqual(expected);
      expect(feed.live.toolCalls.map(({ label }: { label?: string }) => label)).toEqual(["Reading the garden trays", "Watering the garden tray"]);
    });
    release.resolve();
    const answer = (await gateway.waitForIdle("local")).items.at(-1)!;
    expect(answer).toMatchObject({ role: "assistant" });
    const read = async () => (await (await gateway.request("local", "/api/agents/pilot/feed/messages/" + answer.id)).json() as FeedDetail);
    expect(order((await read()).parts!)).toEqual(expected);
    await gateway.restart();
    const reloaded = await read();
    expect(order(reloaded.parts!)).toEqual(expected);
    expect(reloaded.toolCalls.map(({ label }) => label)).toEqual(["Reading the garden trays", "Watering the garden tray"]);
  } finally {
    release.resolve();
    await gateway.close();
  }
});

function observeFinals(finals: AssistantMessage[]) {
  return (factory: DurableModelsFactory): DurableModelsFactory => async (...args) => {
    const models = await factory(...args);
    const stream = models.streamSimple.bind(models);
    models.streamSimple = (...request) => {
      const response = stream(...request);
      void response.result().then((result) => finals.push(result));
      return response;
    };
    return models;
  };
}

it("maps native token limits to length, giving an abort or thrown error precedence", async () => {
  const finals: AssistantMessage[] = [];
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(async ({ message, onHistoryEvent }) => {
      onHistoryEvent({ type: "meta", stopReason: "max_tokens", timestamp: Date.now() });
      if (message.endsWith("Throw after meta")) throw new Error("Fixture runtime threw.");
      return { text: "Token limit reached.", aborted: message.endsWith("Abort after meta") };
    })],
    wrapModels: observeFinals(finals),
  });
  try {
    for (const [index, input] of ["Finish at limit", "Abort after meta", "Throw after meta"].entries()) {
      expect((await gateway.send("local", input, { clientSendId: "stop-reason-" + index })).status).toBe(202);
    }
    expect(finals.map(({ stopReason }) => stopReason)).toEqual(["length", "aborted", "error"]);
    expect(finals[0].content).toEqual([{ type: "text", text: "Token limit reached." }]);
  } finally {
    await gateway.close();
  }
});

it("starts from the new input when a Pi failure had no assistant entry", async () => {
  const run = vi.fn<AgentRuntime["run"]>().mockResolvedValue({ text: "Runtime is ready." });
  const gateway = await startDurableTestGateway({ fixtureExtensions: [runtimeFixture(run)] });
  try {
    gateway.script({ errorMessage: "No reply could be produced." });
    expect((await gateway.send("local", "Do the Pi-only operation", { clientSendId: "pi-failed" })).status).toBe(202);
    await vi.waitFor(async () => expect((await gateway.waitForIdle("local")).items.at(-1)).toMatchObject({ role: "failure" }));

    await gateway.configure("fixture", "sdk: echo");
    expect((await gateway.send("local", "Start the runtime", { clientSendId: "runtime-start" })).status).toBe(202);
    expect((await gateway.waitForIdle("local")).items.at(-1)).toMatchObject({ text: "Runtime is ready." });
    expect(run.mock.calls.map(([params]) => params.message)).toEqual(["[from Local user via web]\nStart the runtime"]);
  } finally {
    await gateway.close();
  }
});

it("keeps a runtime transcript intact when native usage exceeds the Durable context limit", async () => {
  const answer = "A ripe orchard pear. ".repeat(1_750).trim();
  const run = vi.fn<AgentRuntime["run"]>(async ({ onHistoryEvent }) => {
    onHistoryEvent({ type: "meta", usage: { input: 45_000, output: 9_000, totalTokens: 54_000 }, timestamp: Date.now() });
    return { text: answer };
  });
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)] });
  try {
    for (const [index, fruit] of ["apples", "pears", "plums", "cherries"].entries()) {
      expect((await gateway.send("local", "Check the " + fruit, { clientSendId: "fruit-" + index })).status).toBe(202);
    }
    const items = (await gateway.waitForIdle("local")).items;
    expect(items.map(({ role }) => role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant", "user", "assistant"]);
    expect(run).toHaveBeenCalledTimes(4);
  } finally {
    await gateway.close();
  }
}, 15_000);

it("leaves the thread title and keeper quiet when no gateway maintenance model is configured", async () => {
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", keeper: { turns: 1 },
    fixtureExtensions: [runtimeFixture(async () => ({ text: "The east shelf is clear." }))],
  });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const completion = vi.spyOn(MaintenanceCompletion, "complete");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect((await gateway.send("local", "Check the main shelf", { clientSendId: "main-shelf" })).status).toBe(202);
    const thread = await createThread(gateway);
    expect((await gateway.send("local", "Check the east shelf", { clientSendId: "east-shelf", sessionId: "thread:" + thread.id })).status).toBe(202);
    await vi.waitFor(() => {
      expect(completion).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "thread:" + thread.id }));
    });
    const titleCall = completion.mock.calls.findIndex(([params]) => params.sessionId === "thread:" + thread.id);
    await expect(completion.mock.results[titleCall].value).resolves.toBeNull();
    const list = await gateway.request("local", "/api/agents/pilot/threads");
    expect(await list.json()).toMatchObject([{ title: "Check the east shelf" }]);
    expect(completion).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.flat().join("\n")).not.toMatch(/\[maintenance\]|memory keeper/i);
    expect(await (await gateway.request("local", "/api/agents/pilot/memory")).json()).toMatchObject({ topics: [] });
  } finally {
    warn.mockRestore();
    completion.mockRestore();
    await gateway.close();
  }
});

async function createThread(gateway: Awaited<ReturnType<typeof startDurableTestGateway>>, body = {}) {
  const response = await post(gateway, "/api/agents/pilot/threads", body);
  expect(response.status).toBe(201);
  return response.json() as Promise<{ id: string }>;
}

it("starts a private fork at an unanswered user message with no inherited input or native ID", async () => {
  const started = latch();
  const release = latch();
  const seen: { session: string; input: string; native: unknown }[] = [];
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(async ({ host, message, sessionId, onEvent }) => {
      seen.push({ session: sessionId, input: message, native: await host.sessionMeta.read("native") });
      await host.sessionMeta.write("native", sessionId === "durable-main" ? "main-native" : "thread-native");
      if (sessionId === "durable-main") {
        started.resolve();
        await release.promise;
      }
      const text = sessionId === "durable-main" ? "Main is complete." : "Thread is complete.";
      onEvent({ type: "text", data: text });
      return { text };
    })],
  });
  try {
    expect((await gateway.postMessage("local", "Unanswered Main command", { clientSendId: "main-fork" })).status).toBe(202);
    await started.promise;
    const main = await readFeed(gateway);
    const user = main.items.find(({ role }) => role === "user");
    expect(user).toMatchObject({ text: "Unanswered Main command" });
    const thread = await createThread(gateway, { messageId: user!.id });
    const sessionId = "thread:" + thread.id;
    expect((await gateway.send("local", "Only the thread command", { clientSendId: "fork-first", sessionId })).status).toBe(202);
    expect((await gateway.waitForIdle("local", sessionId)).items.map(({ text }) => text))
      .toEqual(["Unanswered Main command", "Only the thread command", "Thread is complete."]);
    expect((await gateway.send("local", "Continue this thread", { clientSendId: "fork-second", sessionId })).status).toBe(202);
    expect(seen).toEqual([
      { session: "durable-main", input: "[from Local user via web]\nUnanswered Main command", native: undefined },
      { session: sessionId, input: "[from Local user via web]\nOnly the thread command", native: undefined },
      { session: sessionId, input: "[from Local user via web]\nContinue this thread", native: "thread-native" },
    ]);
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it("signals Stop and aborts the published native handle, then accepts a fresh input", async () => {
  const started = latch();
  const release = latch();
  const signalAborted = vi.fn();
  const abort = vi.fn();
  const run = vi.fn<AgentRuntime["run"]>().mockImplementationOnce(async ({ abortSignal, onSessionHandle }) => {
    onSessionHandle?.(0);
    abortSignal.addEventListener("abort", () => { signalAborted(); release.resolve(); }, { once: true });
    started.resolve();
    await release.promise;
    return { text: "", aborted: true };
  }).mockResolvedValueOnce({ text: "Fresh reply." });
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run, { abort })] });
  try {
    const sender = await gateway.send("local", "Hold the operation", { clientSendId: "hold-operation" }, "ws");
    await started.promise;
    const { live } = await readFeed(gateway);
    expect(live?.runId).toEqual(expect.any(String));
    const stopped = await post(gateway, "/api/agents/pilot/stop", { runId: live?.runId });
    expect(await stopped.json()).toEqual({ status: "stopped" });
    await vi.waitFor(() => expect(sender.events).toContainEqual(
      expect.objectContaining({ type: "done", meta: expect.objectContaining({ aborted: true }) }),
    ));
    expect(signalAborted).toHaveBeenCalledTimes(1);
    expect(abort.mock.calls).toEqual([[0]]);
    expect((await gateway.send("local", "Fresh operation", { clientSendId: "fresh-operation" })).status).toBe(202);
    expect(run.mock.calls.map(([params]) => params.message)).toEqual([
      "[from Local user via web]\nHold the operation", "[from Local user via web]\nFresh operation",
    ]);
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it.each(["partial", "early", "throw"])("keeps classified CLI calls on their stopped turn (%s)", async (ending) => {
  const classified = latch();
  const fallback = latch();
  let conversation: Conversation | undefined;
  const run = vi.fn<AgentRuntime["run"]>().mockImplementationOnce(async ({ abortSignal, onEvent }) => {
    onEvent({ type: "text", data: "Inspecting the beds." });
    onEvent({ type: "tool_call", id: "inspect-a", name: "inspect", arguments: { bed: "A" } });
    onEvent({ type: "tool_result", id: "inspect-a", name: "inspect", content: "Bed A is watered.", isError: false });
    onEvent({ type: "tool_call", id: "inspect-b", name: "inspect", arguments: { bed: "B" } });
    await Promise.race([fallback.promise, new Promise<void>((resolve) => {
      abortSignal.addEventListener("abort", () => resolve(), { once: true });
    })]);
    if (ending === "throw") throw new Error("Runtime exited on stop.");
    return { text: "", aborted: true };
  }).mockResolvedValueOnce({ text: "Fresh reply." });
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(run)],
    runtimeTraceFixture: ending === "early" ? { partialIntervalMs: 60_000, onClassified: classified.resolve } : undefined,
    wrapModels: (factory) => (agent, policy, resolve) => factory(agent, policy, resolve && (async (sessionId) => {
      const current = await resolve(sessionId);
      conversation = current.conversation;
      return current;
    })),
  });
  const route = (id: string) => "/api/agents/pilot/feed/messages/" + id;
  try {
    expect((await gateway.postMessage("local", "Inspect both beds", { clientSendId: "stopped-tool-rows" })).status).toBe(202);
    if (ending === "early") {
      await classified.promise;
      expect((await readFeed(gateway)).live?.toolCalls).toEqual([]);
    } else {
      await vi.waitFor(async () => expect((await readFeed(gateway)).live?.toolCalls).toMatchObject([
        { id: "inspect-a", status: "done" }, { id: "inspect-b", status: "running" },
      ]));
    }
    const { live } = await readFeed(gateway);
    expect(live?.runId).toBeDefined();
    expect(await (await post(gateway, "/api/agents/pilot/stop", { runId: live!.runId })).json()).toEqual({ status: "stopped" });
    const tail = await gateway.waitForIdle("local");
    const { items: entries } = await conversation!.entries({}, 100, undefined, BACKGROUND_CONTEXT);
    const aborted = entries.find((entry) => AssistantEntry.is(entry) && entry.model?.some((message) =>
      message.role === "assistant" && message.stopReason === "aborted"));
    if (ending === "early") expect(aborted).toBeUndefined();
    else expect(aborted).toBeDefined();

    expect(tail.items).toMatchObject([
      { role: "user", text: "Inspect both beds" },
      { role: "assistant", text: "Inspecting the beds.", stopped: true, hasTrace: true, toolCallCount: 2 },
    ]);
    const item = tail.items[1];
    if (aborted) expect(item.id).toBe("m_" + aborted.id);
    else expect(item.id).toBe("m_" + entries.find((entry) => entry.kind === "yoplai.runtime-stopped")?.id);
    const detail = await (await gateway.request("local", route(item.id))).json() as FeedDetail;
    expect(detail.toolCalls).toMatchObject([
      { id: "inspect-a", status: "done", isError: false, result: { text: "Bed A is watered." }, endedAt: expect.any(Number) },
      { id: "inspect-b", status: "error", isError: true, stopped: true, startedAt: expect.any(Number) },
    ]);
    expect(detail.toolCalls[1]).not.toHaveProperty("endedAt");
    expect(detail.toolCalls[1]).not.toHaveProperty("result");
    await gateway.restart();
    expect(await readFeed(gateway)).toEqual(tail);
    expect(await (await gateway.request("local", route(item.id))).json()).toEqual(detail);
    expect(run).toHaveBeenCalledTimes(1);

    expect((await gateway.send("local", "Continue", { clientSendId: "after-stop" })).status).toBe(202);
    const next = await readFeed(gateway);
    expect(next.items[1]).toEqual(item);
    expect(next.items.at(-1)).toMatchObject({ role: "assistant", text: "Fresh reply.", toolCallCount: 0 });
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    fallback.resolve();
    await gateway.close();
  }
}, 15000);

it("stops without waiting for tool visibility when the runtime returns on abort", async () => {
  const discovering = latch();
  const release = latch();
  const fixture = runtimeFixture(async ({ abortSignal, onEvent }) => {
    onEvent({ type: "tool_call", id: "pending", name: "inspect_beds", arguments: {} });
    await new Promise<void>((resolve) => abortSignal.addEventListener("abort", () => resolve(), { once: true }));
    return { text: "", aborted: true };
  });
  fixture.getAgentTools = async () => {
    discovering.resolve();
    await release.promise;
    return [];
  };
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [fixture] });
  try {
    const sender = await gateway.send("local", "Hold the inspection", { clientSendId: "hold-catalog" }, "ws");
    await discovering.promise;
    const { live } = await readFeed(gateway);
    expect(live?.runId).toBeDefined();
    const stopped = await gateway.request("local", "/api/agents/pilot/stop", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: live!.runId }),
      signal: AbortSignal.timeout(2000),
    });
    expect(await stopped.json()).toEqual({ status: "stopped" });
    await vi.waitFor(() => expect(sender.events).toContainEqual(
      expect.objectContaining({ type: "done", meta: expect.objectContaining({ aborted: true }) }),
    ));
    release.resolve();
    await gateway.restart();
    expect((await readFeed(gateway)).items).toMatchObject([{ role: "user", text: "Hold the inspection" }]);
    expect(JSON.stringify(await gateway.history("local", "?view=full"))).not.toContain("inspect_beds");
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it.each(["stalls", "fails"])("delivers the reviewed runtime answer and hides unclassified calls when tool visibility discovery %s", async (discovery) => {
  const finishRun = latch();
  const releaseCatalog = latch();
  const answer = "The beds are ready.";
  const opening = "I will check the beds.";
  const narration = "I checked the north beds.";
  const thinking = "The soil still looks damp.";
  const callId = "native-inspection";
  const privateArgument = "unclassified-native-argument";
  const fixture = runtimeFixture(async ({ onEvent }) => {
    onEvent({ type: "text", data: opening });
    // Emit a raw native call without requesting MCP or the host prompt.
    onEvent({ type: "tool_call", id: callId, name: "inspect_beds", arguments: { note: privateArgument } });
    onEvent({ type: "tool_result", id: callId, name: "inspect_beds", content: privateArgument, isError: false });
    onEvent({ type: "text", data: narration });
    onEvent({ type: "thinking", data: thinking });
    await finishRun.promise;
    return { text: answer };
  });
  const getAgentTools = vi.fn(async () => {
    if (discovery === "stalls") {
      await releaseCatalog.promise;
      return [];
    }
    const tool = { name: "inspect_beds", description: "Inspect the beds", parameters: { type: "object" }, execute: () => "Unused." };
    return [tool, { ...tool }];
  });
  fixture.getAgentTools = getAgentTools;
  const review = vi.fn(() => ({ ok: true }) as const);
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [fixture],
    reviewer: { begin() {}, end() {}, review },
  });
  try {
    const observer = await gateway.socket();
    observer.send({ type: "subscribeFeed", agentId: "pilot" });
    await vi.waitFor(() => expect(observer.events[0]).toMatchObject({ type: "feed_snapshot" }));
    const sender = await gateway.send("local", "Inspect the beds", { clientSendId: "inspect-without-catalog" }, "ws");
    await vi.waitFor(() => expect(getAgentTools).toHaveBeenCalled());
    const running = await readFeed(gateway);
    expect(running.live).toMatchObject({ runId: expect.any(String), toolCalls: [] });

    finishRun.resolve();
    // The stalled catalog stays blocked until cleanup, even after the answer settles.
    await vi.waitFor(() => expect(sender.events.at(-1)).toMatchObject({ type: "done" }), { timeout: 4000 });
    expect(review.mock.calls).toEqual([[answer]]);
    const settled = await gateway.waitForIdle("local");
    expect(settled.items).toMatchObject([
      { role: "user" }, { role: "assistant", text: [opening, narration, answer].join("\n"), reply: answer, toolCallCount: 0 },
    ]);
    const response = await gateway.request("local", `/api/agents/pilot/feed/messages/${settled.items[1].id}`);
    expect(response.status).toBe(200);
    const detail = await response.json() as FeedDetail;
    expect(detail).toMatchObject({ toolCalls: [], parts: [
      { type: "text", text: opening },
      { type: "text", text: narration },
      { type: "thinking", thinking },
      { type: "text", text: answer },
    ] });
    await vi.waitFor(() => expect(observer.events.some((event) => (event.type === "feed_snapshot" ? event.items
      : event.type === "feed_delta" ? event.upsert : []).some(({ id }) => id === settled.items[1].id))).toBe(true));
    const output = JSON.stringify([running, settled, detail, observer.events, sender.events]);
    expect(output).not.toContain(callId);
    expect(output).not.toContain(privateArgument);
  } finally {
    finishRun.resolve();
    releaseCatalog.resolve();
    await gateway.close();
  }
});

it.each(["queue", "steer"])("with %s, batches queued CLI inputs in order and preserves the failure for both waiters", async (mode) => {
  const started = latch();
  const release = latch();
  const run = vi.fn<AgentRuntime["run"]>().mockImplementationOnce(async ({ onSessionHandle }) => {
    onSessionHandle?.("orchard-turn");
    started.resolve();
    await release.promise;
    return { text: "Initial watering complete." };
  }).mockRejectedValueOnce({ userFacing: true, message: "Local runtime sign-in expired." });
  const queueMessage = vi.fn();
  const steer = vi.fn(async () => "accepted" as const);
  const gateway = await startDurableTestGateway({ extraYaml: `sdk: echo\nqueueMode: ${mode}`, fixtureExtensions: [runtimeFixture(run, { queueMessage, steer })] });
  try {
    expect((await gateway.postMessage("local", "Water now", { clientSendId: "water-now" })).status).toBe(202);
    await started.promise;
    const queued = [
      { message: "Check the apple trees", clientSendId: "apples" },
      { message: "Check the pear trees", clientSendId: "pears" },
    ];
    const waiters = [];
    for (const { message, clientSendId } of queued) {
      expect((await gateway.postMessage("local", message, { clientSendId })).status).toBe(202);
      waiters.push(await gateway.send("local", message, { clientSendId }, "ws"));
    }
    release.resolve();
    for (const socket of waiters) {
      await vi.waitFor(() => expect(socket.events).toContainEqual({ type: "error", message: "Local runtime sign-in expired." }));
    }
    expect((await gateway.waitForIdle("local")).items.filter(({ role }) => role === "failure").map(({ text }) => text))
      .toEqual(["Local runtime sign-in expired.", "Local runtime sign-in expired."]);
    expect(run.mock.calls.map(([params]) => params.message)).toEqual([
      "[from Local user via web]\nWater now",
      "[from Local user via web]\nCheck the apple trees\n\n[from Local user via web]\nCheck the pear trees",
    ]);
    expect(steer).not.toHaveBeenCalled();
    expect(queueMessage).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it("passes only newly consumed CLI images, in queued send order", async () => {
  const release = latch();
  const run = vi.fn<AgentRuntime["run"]>().mockImplementationOnce(async () => {
    await release.promise;
    return { text: "Orchard noted." };
  }).mockResolvedValue({ text: "Files received." });
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo\nqueueMode: queue", fixtureExtensions: [runtimeFixture(run)] });
  try {
    const inbound = path.join(gateway.home, "media", "inbound");
    await fs.mkdir(inbound, { recursive: true });
    const sendImage = async (name: string, data: string) => {
      const file = path.join(inbound, name + ".png");
      await fs.writeFile(file, Buffer.from(data, "base64"));
      expect((await gateway.postMessage("local", "Inspect " + name, {
        clientSendId: name, attachments: [{ path: file, mimeType: "image/png" }],
      })).status).toBe(202);
      return await fs.realpath(file);
    };
    const orchard = await sendImage("orchard", pixel);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    const first = run.mock.calls[0][0];
    expect(first.message).toContain("Image: orchard.png\nPath: " + orchard);
    expect(first.message).not.toContain(pixel);
    expect(first.images).toEqual([{ type: "image", mimeType: "image/png", data: pixel }]);

    const apple = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQI12NgYPj/HwADAgH/HXJk1AAAAABJRU5ErkJggg==";
    const pear = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    await sendImage("apple", apple);
    await sendImage("pear", pear);
    release.resolve();
    await gateway.waitForIdle("local");
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][0].images).toEqual([
      { type: "image", mimeType: "image/png", data: apple },
      { type: "image", mimeType: "image/png", data: pear },
    ]);

    const notes = path.join(inbound, "notes.txt");
    await fs.writeFile(notes, "The orchard has three rows.");
    expect((await gateway.send("local", "Read the notes", {
      clientSendId: "orchard-notes", attachments: [{ path: notes, mimeType: "text/plain" }],
    })).status).toBe(202);
    expect(run).toHaveBeenCalledTimes(3);
    expect(run.mock.calls[2][0].message).toContain("The orchard has three rows.");
    expect(run.mock.calls[2][0].images).toBeUndefined();
  } finally {
    release.resolve();
    await gateway.close();
  }
});

async function readFeed(gateway: Awaited<ReturnType<typeof startDurableTestGateway>>) {
  const response = await gateway.request("local", "/api/agents/pilot/feed");
  expect(response.status).toBe(200);
  return response.json() as Promise<FeedWindow>;
}

function post(gateway: Awaited<ReturnType<typeof startDurableTestGateway>>, route: string, body: object) {
  return gateway.request("local", route, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
}

function emitFile({ onEvent }: Parameters<AgentRuntime["run"]>[0]) {
  onEvent({ type: "tool_call", id: "orchard-file", name: "send_file", arguments: { path: "orchard.txt" } });
  onEvent({
    type: "tool_result", id: "orchard-file", name: "send_file", content: "File sent", isError: false,
    view: {
      recordId: "orchard-view", server: "yoplai", tool: "send_file", resourceUri: "ui://yoplai/file-viewer",
      file: { fileId: "orchard", filename: "orchard.txt", mimeType: "text/plain", size: 16 },
    },
  });
}

it("shows a runtime file card before the unchanged answer in Durable Main", async () => {
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(async (params) => {
      emitFile(params);
      return { text: "The orchard report is ready." };
    })],
  });
  try {
    expect((await gateway.send("local", "Send the orchard report", { clientSendId: "orchard-main" })).status).toBe(202);
    const answer = (await readFeed(gateway)).items.at(-1)!;
    expect(answer).toMatchObject({ role: "assistant", text: "The orchard report is ready.", toolCallCount: 1 });
    const detail = await gateway.request("local", "/api/agents/pilot/feed/messages/" + answer.id);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ parts: [
      { type: "tool", call: {
        id: "orchard-file", name: "send_file", arguments: { path: "orchard.txt" }, status: "done", isError: false,
        result: { view: { recordId: "orchard-view", file: { filename: "orchard.txt" } } },
      } },
      { type: "text", text: "The orchard report is ready." },
    ] });
  } finally {
    await gateway.close();
  }
});

it("keeps a rejected runtime draft and its file private and shows the approved rewrite's MCP app", async () => {
  const reviewing = latch();
  const decide = latch();
  const run = vi.fn<AgentRuntime["run"]>().mockImplementationOnce(async (params) => {
    emitFile(params);
    return { text: "Private orchard draft." };
  }).mockImplementation(async ({ onEvent }) => {
    const name = "orchard_inventory";
    onEvent({ type: "tool_call", id: "inventory-app", name, arguments: { aisle: 2 } });
    onEvent({
      type: "tool_result", id: "inventory-app", name, content: "Inventory ready", isError: false,
      view: { server: "orchard", tool: "inventory", recordId: "inventory-view", resourceUri: "ui://orchard/inventory" },
    });
    return { text: "The public inventory is ready." };
  });
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)],
    reviewer: {
      begin() {}, end() {},
      async review(text) {
        if (text !== "Private orchard draft.") return { ok: true };
        reviewing.resolve();
        await decide.promise;
        return { ok: false, rewriteHint: "Show the public inventory instead." };
      },
    },
  });
  try {
    expect((await gateway.postMessage("local", "Show the orchard inventory", { clientSendId: "inventory-review" })).status).toBe(202);
    await reviewing.promise;
    expect(await readFeed(gateway)).toMatchObject({
      items: [{ role: "user", text: "Show the orchard inventory" }],
      live: { text: "", reasoning: [], toolCalls: [] },
    });
    decide.resolve();
    const { items } = await gateway.waitForIdle("local");
    expect(items).toMatchObject([
      { role: "user" },
      { role: "assistant", text: "The public inventory is ready.", toolCallCount: 1 },
    ]);
    const detail = await gateway.request("local", "/api/agents/pilot/feed/messages/" + items[1].id);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ toolCalls: [{
      id: "inventory-app", name: "orchard_inventory", status: "done",
      result: { view: { recordId: "inventory-view", resourceUri: "ui://orchard/inventory" } },
    }] });
  } finally {
    decide.resolve();
    await gateway.close();
  }
});

it("keeps failed, viewless and nested runtime tools as activity", async () => {
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(async ({ onEvent }) => {
      const card = { server: "orchard", tool: "inventory", recordId: "inventory-view", resourceUri: "ui://orchard/inventory" };
      onEvent({ type: "tool_call", id: "failed", name: "send_file", arguments: { path: "absent.txt" } });
      onEvent({ type: "tool_result", id: "failed", name: "send_file", content: "File missing", isError: true, view: card });
      onEvent({ type: "tool_call", id: "read", name: "read", arguments: {} });
      onEvent({ type: "tool_result", id: "read", name: "read", content: "Read", isError: false });
      onEvent({ type: "tool_call", id: "nested", name: "inventory", arguments: {}, parentToolCallId: "read" });
      onEvent({ type: "tool_result", id: "nested", name: "inventory", content: "Inventory", isError: false, view: card, parentToolCallId: "read" });
      return { text: "Orchard checked." };
    })],
  });
  try {
    expect((await gateway.send("local", "Check the orchard", { clientSendId: "orchard-check" })).status).toBe(202);
    const answer = (await readFeed(gateway)).items.at(-1)!;
    expect(answer).toMatchObject({ role: "assistant", toolCallCount: 3 });
    const detail = await gateway.request("local", "/api/agents/pilot/feed/messages/" + answer.id);
    expect(detail.status).toBe(200);
    const trace = await detail.json() as FeedDetail;
    expect(trace).toMatchObject({
      reasoning: [],
      toolCalls: [
        { id: "failed", name: "send_file", arguments: { path: "absent.txt" }, status: "error", isError: true },
        { id: "read", name: "read", status: "done", isError: false },
        { id: "nested", name: "inventory", status: "done", isError: false },
      ],
    });
    expect(trace.toolCalls.map((call) => call.parentToolCallId)).toEqual([undefined, undefined, undefined]);
    expect(trace.toolCalls.map((call) => call.view)).toEqual([undefined, undefined, undefined]);
  } finally {
    await gateway.close();
  }
});

it.each(["failed", "aborted"])("does not carry a file card from a %s runtime turn into the next reply", async (outcome) => {
  const run = vi.fn<AgentRuntime["run"]>().mockImplementationOnce(async (params) => {
    emitFile(params);
    if (outcome === "failed") throw new Error("Orchard check failed");
    return { text: "Interrupted orchard check.", aborted: true };
  }).mockResolvedValue({ text: "Back to the orchard." });
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)] });
  try {
    expect((await gateway.send("local", "Send the orchard report", { clientSendId: "orchard-interrupted" })).status).toBe(202);
    await gateway.restart();
    const stopped = (await readFeed(gateway)).items.filter(({ role }) => role === "assistant");
    if (outcome === "failed") expect(stopped).toEqual([]);
    else {
      expect(stopped).toMatchObject([{ stopped: true, hasTrace: true, toolCallCount: 1 }]);
      const detail = await gateway.request("local", "/api/agents/pilot/feed/messages/" + stopped[0].id);
      expect(await detail.json()).toMatchObject({ toolCalls: [{ name: "send_file", status: "done", result: { view: expect.any(Object) } }] });
    }
    expect((await gateway.send("local", "Continue", { clientSendId: "orchard-continue" })).status).toBe(202);
    const answers = (await readFeed(gateway)).items.filter(({ role }) => role === "assistant");
    expect(answers).toMatchObject([...stopped, { text: "Back to the orchard.", toolCallCount: 0 }]);
  } finally {
    await gateway.close();
  }
});

it("keeps CLI file cards out of the model request after switching to Pi", async () => {
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(async (params) => {
      emitFile(params);
      return { text: "The orchard report is ready." };
    })],
  });
  try {
    expect((await gateway.send("local", "Send the orchard report", { clientSendId: "orchard-cli" })).status).toBe(202);
    expect((await readFeed(gateway)).items.at(-1)).toMatchObject({ role: "assistant", toolCallCount: 1 });
    await gateway.configure("fixture", "sdk: pi");
    gateway.script("Peaches next.");
    expect((await gateway.send("local", "What is next?", { clientSendId: "orchard-pi" })).status).toBe(202);
    expect((await readFeed(gateway)).items.at(-1)).toMatchObject({ role: "assistant", text: "Peaches next." });
    const request = gateway.requests.at(-1);
    expect(request?.messages).toContainEqual(expect.objectContaining({
      role: "assistant", content: expect.arrayContaining([{ type: "text", text: "The orchard report is ready." }]),
    }));
    expect(JSON.stringify(request?.messages)).not.toMatch(/toolCall|missing_result|orchard-file/);
  } finally {
    await gateway.close();
  }
});

it("finishes an in-flight turn on the old runtime and resolves the update for the next turn", async () => {
  const started = latch();
  const release = latch();
  const old = runtimeFixture(async () => {
    started.resolve();
    await release.promise;
    return { text: "V1 finished." };
  });
  const updated = vi.fn<AgentRuntime["run"]>().mockResolvedValue({ text: "V2 answered." });
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [old] });
  try {
    expect((await gateway.postMessage("local", "Start V1", { clientSendId: "start-v1" })).status).toBe(202);
    await started.promise;
    const { getExtensionRuntime } = await import("../extensions/registry.js");
    getExtensionRuntime().publish([runtimeFixture(updated)]);
    release.resolve();
    expect((await gateway.waitForIdle("local")).items.at(-1)).toMatchObject({ text: "V1 finished." });
    expect((await gateway.send("local", "Start V2", { clientSendId: "start-v2" })).status).toBe(202);
    expect((await gateway.waitForIdle("local")).items.at(-1)).toMatchObject({ text: "V2 answered." });
    expect(updated.mock.calls.map(([params]) => params.message)).toEqual(["[from Local user via web]\nStart V2"]);
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it.each(["removed", "disabled"] as const)("keeps queued, Main and thread sends in Durable when the runtime is %s", async (change) => {
  const started = latch();
  const release = latch();
  const run = vi.fn<AgentRuntime["run"]>().mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
    return { text: "Old run finished." };
  }).mockResolvedValue({ text: "Runtime restored." });
  const fixture = runtimeFixture(run);
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [fixture] });
  const unavailable = "sdk: echo is not available: install the extension that provides it";
  try {
    const thread = await createThread(gateway);
    const sessionId = "thread:" + thread.id;
    expect((await gateway.postMessage("local", "Hold on to the old runtime", { clientSendId: "hold-old" })).status).toBe(202);
    await started.promise;
    expect((await gateway.postMessage("local", "Queued while changing", { clientSendId: "queued-change" })).status).toBe(202);
    const { getExtensionRuntime } = await import("../extensions/registry.js");
    if (change === "removed") getExtensionRuntime().publish([]);
    else await gateway.configure("fixture", "sdk: echo\nextensions: { echo-fixture: { enabled: false } }");
    release.resolve();
    await vi.waitFor(async () => expect((await gateway.waitForIdle("local")).items.map(({ text }) => text))
      .toEqual(["Hold on to the old runtime", "Old run finished.", "Queued while changing", unavailable]));

    expect((await gateway.send("local", "Main while unavailable", { clientSendId: "main-unavailable" })).status).toBe(202);
    expect((await gateway.send("local", "Thread while unavailable", { clientSendId: "thread-unavailable", sessionId })).status).toBe(202);
    for (const session of [undefined, sessionId]) {
      await vi.waitFor(async () => expect((await gateway.waitForIdle("local", session)).items.at(-1))
        .toMatchObject({ role: "failure", text: unavailable }));
    }
    expect(run).toHaveBeenCalledTimes(1);

    if (change === "removed") getExtensionRuntime().publish([fixture]);
    else await gateway.configure("fixture", "sdk: echo");
    expect((await gateway.send("local", "After restoration", { clientSendId: "after-restore" })).status).toBe(202);
    expect((await gateway.waitForIdle("local")).items.at(-1)).toMatchObject({ text: "Runtime restored." });
    expect(run.mock.calls.map(([params]) => params.message)).toEqual([
      "[from Local user via web]\nHold on to the old runtime",
      "[previous reply failed: model error]\n\n[from Local user via web]\nAfter restoration",
    ]);
  } finally {
    release.resolve();
    await gateway.close();
  }
}, 15_000);

it("uses the Pi assistant boundary even when Pi and the runtime share a provider ID", async () => {
  const run = vi.fn<AgentRuntime["run"]>().mockResolvedValue({ text: "Runtime answered." });
  const gateway = await startDurableTestGateway({
    fixtureExtensions: [runtimeFixture(run, { id: "openai" })],
    modelFixture: { provider: "openai", model: "gpt-4o-mini", observeKey() {} },
  });
  try {
    await gateway.seedModelKeys({ openai: "fixture-openai-key" });
    gateway.script("Pi answered the first input.", "Pi answered again.");
    const image = path.join(gateway.home, "media", "inbound", "prior.png");
    await fs.mkdir(path.dirname(image), { recursive: true });
    await fs.writeFile(image, Buffer.from(pixel, "base64"));
    const steps = [
      { yaml: "sdk: pi", input: "First Pi input", answer: "Pi answered the first input." },
      { yaml: "sdk: openai", input: "First runtime input", answer: "Runtime answered." },
      { yaml: "sdk: pi", input: "Second Pi input", answer: "Pi answered again." },
      { yaml: "sdk: openai", input: "Second runtime input", answer: "Runtime answered." },
    ];
    for (const [index, { yaml, input, answer }] of steps.entries()) {
      await gateway.configure("gpt-4o-mini", yaml);
      expect((await gateway.send("local", input, {
        clientSendId: "switch-" + index,
        attachments: yaml === "sdk: pi" ? [{ path: image, mimeType: "image/png" }] : undefined,
      })).status).toBe(202);
      expect((await gateway.waitForIdle("local")).items.at(-1)).toMatchObject({ text: answer });
    }
    expect(gateway.callCount()).toBe(2);
    const [first, second] = run.mock.calls.map(([params]) => params.message);
    // The first runtime turn opens a new CLI session after a Pi exchange, so the earlier chat is carried over.
    expect(first).toContain("First Pi input");
    expect(first).toContain("Pi answered the first input.");
    expect(first.endsWith("[from Local user via web]\nFirst runtime input")).toBe(true);
    expect(second).toBe("[from Local user via web]\nSecond runtime input");
    expect(run.mock.calls.map(([params]) => params.images)).toEqual([undefined, undefined]);
  } finally {
    await gateway.close();
  }
});

it("shows a generic notice and does not retry when runtime stderr looks transient", async () => {
  const run = vi.fn<AgentRuntime["run"]>().mockRejectedValue(new Error("network timeout: CLI stderr canary"));
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo\nretryMaxAttempts: 2\nretryBaseDelay: 0.01", fixtureExtensions: [runtimeFixture(run)],
  });
  try {
    const sender = await gateway.send("local", "Check tool health", { clientSendId: "runtime-error" }, "ws");
    await vi.waitFor(() => expect(sender.events).toContainEqual({ type: "error", message: "Something went wrong, please try again." }));
    const window = await gateway.waitForIdle("local");
    expect(window.items.at(-1)).toMatchObject({ role: "failure", text: "Something went wrong, please try again." });
    expect(JSON.stringify(window)).not.toContain("CLI stderr canary");
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    await gateway.close();
  }
});

it("does not treat a Pi provider's invented runtime reference as a user-facing message", async () => {
  const gateway = await startDurableTestGateway();
  try {
    gateway.script({ errorMessage: "The runtime request failed (reference 00000000-0000-4000-8000-000000000000)." });
    const sender = await gateway.send("local", "Check tool health", { clientSendId: "invented-reference" }, "ws");
    await vi.waitFor(() => expect(sender.events).toEqual([{ type: "admitted" }, { type: "error", message: "Something went wrong, please try again." }]));
    expect((await gateway.waitForIdle("local")).items.at(-1)).toMatchObject({
      role: "failure", text: "Something went wrong, please try again.",
    });
  } finally {
    await gateway.close();
  }
});

it("passes a review nudge for text and preserves Durable attachment context for an image-bearing send", async () => {
  const run = vi.fn<AgentRuntime["run"]>().mockResolvedValue({ text: "Files received." });
  const review = vi.fn(async () => ({ ok: true }) as const);
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)],
    reviewer: { nudge: "Please describe the source.", begin() {}, end() {}, review },
  });
  try {
    expect((await gateway.send("local", "Start the review", { clientSendId: "review-text" })).status).toBe(202);
    const inbound = path.join(gateway.home, "media", "inbound");
    await fs.mkdir(inbound, { recursive: true });
    const text = path.join(inbound, "orchard.txt");
    const pdf = path.join(inbound, "inventory.pdf");
    const image = path.join(inbound, "leaf.png");
    await fs.writeFile(text, "The east row has seventeen saplings.");
    await fs.writeFile(pdf, "This is not a valid PDF.");
    await fs.writeFile(image, Buffer.from(pixel, "base64"));

    expect((await gateway.send("local", "Read these files", {
      clientSendId: "review-files",
      attachments: [{ path: text, mimeType: "text/plain" }, { path: pdf, mimeType: "application/pdf" }, { path: image, mimeType: "image/png" }],
    })).status).toBe(202);
    expect(run.mock.calls[0][0].message).toBe("[from Local user via web]\nStart the review\n\nPlease describe the source.");
    expect(run.mock.calls[0][0].images).toBeUndefined();
    const params = run.mock.calls[1][0];
    expect(params.message).toMatch(/^\[from Local user via web\]\nRead these files/);
    expect(params.message).toContain("The east row has seventeen saplings.");
    expect(params.message).toContain("Path: " + await fs.realpath(pdf));
    expect(params.message).toContain("Image: leaf.png\nPath: " + await fs.realpath(image));
    expect(params.message).not.toContain(await fs.realpath(text));
    expect(params.message).not.toMatch(/Please describe the source|Start the review/);
    expect(params.message).not.toContain(pixel);
    expect(params.images).toEqual([{ type: "image", mimeType: "image/png", data: pixel }]);
    expect(params.attachments).toBeUndefined();
    expect(params.nudge).toBeUndefined();
    expect(review).toHaveBeenCalledTimes(2);
  } finally {
    await gateway.close();
  }
});

it("answers a room mention through the runtime using the agent workspace", async () => {
  const run = vi.fn<AgentRuntime["run"]>().mockImplementation(async (params) => {
    emitFile(params);
    return { text: "Plant plums." };
  });
  const gateway = await startDurableTestGateway({ enableDurableMode: false, extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)] });
  try {
    const project = await post(gateway, "/api/chat-projects", { name: "Orchard" });
    expect(project.ok).toBe(true);
    const { id } = await project.json() as { id: string };
    const room = "/api/rooms/" + id;
    expect((await post(gateway, room + "/agents", { agentId: "pilot" })).ok).toBe(true);
    expect((await post(gateway, room + "/messages", { message: "@pilot What should we plant?", clientSendId: "room-plant" })).ok).toBe(true);
    await vi.waitFor(async () => {
      const feed = await gateway.request("local", room + "/feed");
      const window = await feed.json() as FeedWindow;
      expect(window).toMatchObject({ items: [
        { role: "user", text: "@pilot What should we plant?" },
        { role: "assistant", sender: "pilot", text: "Plant plums.", toolCallCount: 1 },
      ] });
      const detail = await gateway.request("local", room + "/feed/messages/" + window.items[1].id);
      expect(detail.status).toBe(200);
      const trace = await detail.json() as FeedDetail;
      expect(trace).toMatchObject({
        reasoning: [],
        toolCalls: [{ id: "orchard-file", name: "send_file", arguments: { path: "orchard.txt" }, status: "done", isError: false }],
      });
      // Rooms show the row, never the file card.
      expect(trace.toolCalls[0].view).toBeUndefined();
    });
    expect(run.mock.calls[0][0]).toMatchObject({
      sessionId: "room:" + id,
      workspaceDir: path.join(gateway.home, "agents", "pilot"),
      message: expect.stringContaining("[from Local user via web]\n@pilot What should we plant?"),
    });
    expect(run.mock.calls[0][0].env).toStrictEqual({
      MAGE_CONVERSATION_AGENT_ID: "pilot",
      MAGE_CONVERSATION_OWNER_ID: "local",
      MAGE_CONVERSATION_REF: "room:" + id,
      YOPLAI_CONVERSATION_AGENT_ID: "pilot",
      YOPLAI_CONVERSATION_OWNER_ID: "local",
      YOPLAI_CONVERSATION_REF: "room:" + id,
    });
  } finally {
    await gateway.close();
  }
});

it("shows a room's native tool rows in the live run trace without Running lines", async () => {
  const release = latch();
  const gateway = await startDurableTestGateway({
    enableDurableMode: false, extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(async ({ onEvent }) => {
      onEvent({ type: "thinking", data: "Looking at the beds." });
      onEvent({ type: "tool_call", id: "beds-1", name: "list_beds", arguments: { garden: "north" } });
      await release.promise;
      return { text: "Plant plums." };
    })],
  });
  try {
    const project = await post(gateway, "/api/chat-projects", { name: "Orchard" });
    const { id } = await project.json() as { id: string };
    const room = "/api/rooms/" + id;
    expect((await post(gateway, room + "/agents", { agentId: "pilot" })).ok).toBe(true);
    expect((await post(gateway, room + "/messages", { message: "@pilot Check the beds", clientSendId: "room-beds" })).ok).toBe(true);
    await vi.waitFor(async () => {
      const run = await gateway.request("local", room + "/agents/pilot/run");
      expect(run.status).toBe(200);
      expect(await run.json()).toMatchObject({ live: {
        reasoning: ["Looking at the beds."],
        toolCalls: [{ id: "beds-1", name: "list_beds", arguments: { garden: "north" } }],
      } });
    });
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it.each(["chat", "room"])("streams the held runtime trace without draft text in %s", async (surface) => {
  const release = latch();
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [{
      ...runtimeFixture(async ({ host, onEvent }) => {
        if (surface === "room") {
          await host.systemPrompt();
          const mcp = await host.mcp?.();
          expect(mcp?.resolveTool("hold_bookkeeping", "bookkeeping-private", "call")).toMatchObject({ hidden: true });
        }
        onEvent({ type: "thinking", data: "Look at the beds." });
        onEvent({ type: "tool_call", id: "plan-private", name: "turn_plan", arguments: { note: "hidden plan" } });
        onEvent({ type: "tool_call", id: "bookkeeping-private", name: "hold_bookkeeping", arguments: { note: "hidden-bookkeeping-arg" } });
        onEvent({ type: "tool_call", id: "dispatcher-private", name: "mage_tool_call", arguments: {
          name: "hold_bookkeeping", arguments: { note: "hidden-dispatch-arg" },
        } });
        onEvent({ type: "text", data: "» Listing the garden beds\n" });
        onEvent({ type: "tool_call", id: "beds-1", name: "list_beds", arguments: { garden: "north" } });
        onEvent({ type: "text", data: "Unreviewed narration.\n» Planning the next bed\n" });
        await release.promise;
        return { text: "Plant plums." };
      }),
      id: "taskLifecycle",
      getAgentTools: () => [{
        name: "hold_bookkeeping", description: "Record fixture bookkeeping",
        parameters: { type: "object", properties: { note: { type: "string", description: "x".repeat(40_000) } } },
        execute: () => "Recorded.",
      }, {
        name: "tool_call", description: "Fixture name collision", parameters: { type: "object" },
        execute: () => "Unused.",
      }],
    }],
    reviewer: { begin() {}, end() {}, async review() { return { ok: true }; } },
  });
  try {
    let read: () => Promise<Pick<FeedWindow, "live">>;
    let feed = "/api/agents/pilot/feed";
    if (surface === "room") {
      const project = await post(gateway, "/api/chat-projects", { name: "Reviewed orchard" });
      const { id } = await project.json() as { id: string };
      const room = "/api/rooms/" + id;
      feed = room + "/feed";
      expect((await post(gateway, room + "/agents", { agentId: "pilot" })).ok).toBe(true);
      expect((await post(gateway, room + "/messages", { message: "@pilot Check the beds", clientSendId: "room-review-live" })).ok).toBe(true);
      read = async () => {
        const run = await gateway.request("local", room + "/agents/pilot/run");
        expect(run.status).toBe(200);
        return run.json() as Promise<RoomRunTrace>;
      };
    } else {
      expect((await gateway.postMessage("local", "Look around", { clientSendId: "review-live" })).status).toBe(202);
      // An anchored page does not preload the live projection in the first round.
      const tail = await readFeed(gateway);
      const id = tail.items.find((item) => item.role === "user")!.id;
      read = async () => {
        const window = await gateway.request("local", `/api/agents/pilot/feed?around=${id}`);
        expect(window.status).toBe(200);
        return window.json() as Promise<FeedWindow>;
      };
    }
    const hidden = /turn_plan|hidden plan|hold_bookkeeping|bookkeeping-private|hidden-bookkeeping-arg|mage_tool_call|dispatcher-private|hidden-dispatch-arg/;
    const call = { id: "beds-1", name: "list_beds", arguments: { garden: "north" }, label: "Listing the garden beds", status: "running", isError: false };
    await vi.waitFor(async () => {
      const frame = await read();
      expect(frame.live).toMatchObject({ text: "", activity: "Planning the next bed", reasoning: ["Look at the beds."], toolCalls: [call], parts: [
        { type: "thinking", thinking: "Look at the beds." }, { type: "tool", call },
      ] });
      expect(JSON.stringify(frame)).not.toContain("Unreviewed narration");
      expect(JSON.stringify(frame)).not.toMatch(hidden);
    });
    release.resolve();
    await vi.waitFor(async () => {
      const settled = await (await gateway.request("local", feed)).json() as FeedWindow;
      const reply = settled.items.at(-1);
      expect(reply?.role).toBe("assistant");
      expect(reply?.text).toContain("Plant plums.");
      const detail = await gateway.request("local", `${feed}/messages/${reply!.id}`);
      expect(detail.status).toBe(200);
      const answer = await detail.json();
      expect(answer).toMatchObject({ toolCalls: [{ id: "beds-1", label: "Listing the garden beds" }] });
      expect(JSON.stringify([settled, answer])).not.toMatch(hidden);
    });
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it("shows a CLI room run's thinking, narration and tool calls in arrival order, live and settled", async () => {
  const release = latch();
  const gateway = await startDurableTestGateway({
    enableDurableMode: false, extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(async ({ onEvent }) => {
      onEvent({ type: "text", data: "First I check the beds." });
      onEvent({ type: "tool_call", id: "beds-1", name: "list_beds", arguments: { garden: "north" } });
      onEvent({ type: "tool_result", id: "beds-1", name: "list_beds", content: "3 beds", isError: false });
      onEvent({ type: "text", data: "Now the soil." });
      onEvent({ type: "thinking", data: "Soil may be dry." });
      onEvent({ type: "tool_call", id: "soil-1", name: "probe_soil", arguments: { bed: 2 } });
      onEvent({ type: "tool_result", id: "soil-1", name: "probe_soil", content: "dry", isError: false });
      onEvent({ type: "text", data: "Water bed two." });
      await release.promise;
      return { text: "Water bed two." };
    })],
  });
  const order = (parts: Array<{ type: string; text?: string; thinking?: string; call?: { id: string } }>) =>
    parts.map((part) => part.text ?? part.thinking ?? part.call?.id);
  try {
    const project = await post(gateway, "/api/chat-projects", { name: "Ordered orchard" });
    const { id } = await project.json() as { id: string };
    const room = "/api/rooms/" + id;
    expect((await post(gateway, room + "/agents", { agentId: "pilot" })).ok).toBe(true);
    expect((await post(gateway, room + "/messages", { message: "@pilot Check the beds", clientSendId: "room-order" })).ok).toBe(true);
    await vi.waitFor(async () => {
      const run = await (await gateway.request("local", room + "/agents/pilot/run")).json() as { live: { parts: Parameters<typeof order>[0] } };
      expect(order(run.live.parts)).toEqual(["First I check the beds.", "beds-1", "Now the soil.", "Soil may be dry.", "soil-1", "Water bed two."]);
    });
    release.resolve();
    let reply!: { id: string; role: string; text: string };
    await vi.waitFor(async () => {
      const window = await (await gateway.request("local", room + "/feed")).json() as { items: Array<{ id: string; role: string; text: string }>; roomRuns: unknown[] };
      expect(window.roomRuns).toEqual([]);
      reply = window.items.at(-1)!;
      expect(reply.role).toBe("assistant");
    });
    expect(reply.text).toBe("Water bed two.");
    const detail = await (await gateway.request("local", room + "/feed/messages/" + reply.id)).json() as { parts: Parameters<typeof order>[0] };
    expect(order(detail.parts)).toEqual(["First I check the beds.", "beds-1", "Now the soil.", "Soil may be dry.", "soil-1", "Water bed two."]);
    expect(detail.parts.at(-1)).toMatchObject({ type: "text", text: "Water bed two." });
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it("hides the runtime draft and trace when its reviewer cannot start", async () => {
  const release = latch();
  const emitted = latch();
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(async ({ onEvent }) => {
      onEvent({ type: "thinking", data: "Private planning." });
      onEvent({ type: "tool_call", id: "beds-1", name: "list_beds", arguments: {} });
      onEvent({ type: "text", data: "Unreviewed draft." });
      emitted.resolve();
      await release.promise;
      return { text: "Unreviewed draft." };
    })],
    reviewer: { begin() { throw new Error("reviewer offline"); }, end() {}, async review() { return { ok: true }; } },
  });
  try {
    expect((await gateway.postMessage("local", "Check the beds", { clientSendId: "reviewer-down" })).status).toBe(202);
    await emitted.promise;
    // Let Durable publish the throttled partial before asserting that it was filtered.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await readFeed(gateway)).toMatchObject({ live: { text: "", reasoning: [], toolCalls: [], parts: [] } });
    release.resolve();
    expect((await gateway.waitForIdle("local")).items).toMatchObject([
      { role: "user" }, { role: "failure", text: "Reply withheld by review: reviewer fixture-reviewer unavailable" },
    ]);
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it("delivers a CLI file in an owned DM and omits it from an ownerless shared thread", async () => {
  let channels!: ExtensionContext;
  const deliver = vi.fn<DeliverySink>().mockResolvedValue({ receipt: "101.000001" });
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(async (params) => {
      emitFile(params);
      return { text: "The shared orchard is ready." };
    })],
    startChannels(ctx) {
      channels = ctx;
      ctx.registerChannelPlaceVerifier?.("slack", () => true);
      ctx.registerChannelOwnerResolver?.("slack", () => "local");
      ctx.registerDeliverySink("slack", deliver);
    },
  });
  try {
    const actor = { surface: "slack", team: "T-garden", id: "U-iris", name: "Iris" } as const;
    expect(await channels.submitChannelInput?.({
      owner: "local", agentId: "pilot", surface: "slack", requestId: "personal-orchard", actor,
      route: { sink: "slack", destination: { channel: "D-orchard" }, ingress: {
        surface: "slack", team: "T-garden", botKey: "garden-bot", channel: "D-orchard",
      } },
      text: "Check my orchard",
    })).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.objectContaining({
      durable: expect.objectContaining({ files: [{ fileId: "orchard", filename: "orchard.txt", size: 16 }] }),
    })));
    deliver.mockClear();

    expect(await channels.submitChannelInput?.({
      kind: "channel", agentId: "pilot", surface: "slack", requestId: "shared-orchard", mentioned: true,
      actor,
      route: { sink: "slack", destination: { channel: "C-orchard" }, ingress: {
        surface: "slack", team: "T-garden", botKey: "garden-bot", channel: "C-orchard", thread: "100.000000",
      } },
      message: { id: "100.000001", timestamp: 100_000 }, text: "Check the shared orchard",
    })).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.objectContaining({
      text: "The shared orchard is ready.", durable: expect.objectContaining({ ingress: expect.objectContaining({ thread: "100.000000" }) }),
    })));
    expect(deliver.mock.calls.flatMap(([post]) => post.durable?.files ?? [])).toEqual([]);
  } finally {
    await gateway.close();
  }
});

it("uses the configured maintenance model to keep memory and seeds a private thread once", async () => {
  const onBatch = vi.fn();
  const run = vi.fn<AgentRuntime["run"]>().mockResolvedValue({ text: "The lantern inspection is pending." });
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)],
    extraConfig: { maintenance: claudeModel }, keeper: { turns: 1, onBatch },
  });
  const provider = await stubMaintenanceProvider('{"topics":[{"kind":"open","title":"Lantern inspection","note":"Inspection is pending."}]}');
  try {
    await gateway.seedModelKeys({ anthropic: "fixture-maintenance-key" });
    expect((await gateway.send("local", "Remember the lantern inspection", { clientSendId: "lantern" })).status).toBe(202);
    await vi.waitFor(() => expect(onBatch).toHaveBeenCalledWith("committed"));
    expect(provider.streamSimple).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "anthropic", id: "claude-haiku-5-5" }), expect.anything(), expect.anything(),
    );
    expect(await (await gateway.request("local", "/api/agents/pilot/memory")).json()).toMatchObject({
      topics: [{ title: "Lantern inspection", note: "Inspection is pending." }],
    });
    const thread = await createThread(gateway, { title: "Lantern thread" });
    const sessionId = "thread:" + thread.id;
    expect((await gateway.send("local", "Open thread", { clientSendId: "lantern-thread", sessionId })).status).toBe(202);
    expect((await gateway.send("local", "Continue thread", { clientSendId: "lantern-next", sessionId })).status).toBe(202);
    expect(run.mock.calls[1][0].env).toStrictEqual({
      MAGE_CONVERSATION_AGENT_ID: "pilot",
      MAGE_CONVERSATION_OWNER_ID: "local",
      MAGE_CONVERSATION_REF: sessionId,
      YOPLAI_CONVERSATION_AGENT_ID: "pilot",
      YOPLAI_CONVERSATION_OWNER_ID: "local",
      YOPLAI_CONVERSATION_REF: sessionId,
    });
    expect(run.mock.calls[1][0].message).toMatch(/^Agent memory\n[\s\S]*Lantern inspection[\s\S]*\[from Local user via web\]\nOpen thread$/);
    expect(run.mock.calls[2][0].message).toBe("[from Local user via web]\nContinue thread");
  } finally {
    provider.restore();
    await gateway.close();
  }
});

it("splits streamed text around native tool activity into separate blocks", async () => {
  const sendTail = latch();
  const finish = latch();
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(async ({ onEvent }) => {
      onEvent({ type: "text", data: "Orchard " });
      await sendTail.promise;
      onEvent({ type: "tool_call", id: "count-1", name: "count", arguments: {} });
      onEvent({ type: "text", data: "ready." });
      await finish.promise;
      return { text: "Orchard ready." };
    })],
  });
  const streamed = (socket: Awaited<ReturnType<typeof gateway.socket>>) =>
    socket.events.flatMap((event) => event.type === "text" ? [event.data] : []).join("");
  try {
    const sender = await gateway.send("local", "Check the orchard", { clientSendId: "interleaved-tool" }, "ws");
    await vi.waitFor(() => expect(streamed(sender)).toBe("Orchard "));
    sendTail.resolve();
    await vi.waitFor(async () => expect((await readFeed(gateway)).live?.parts?.map((part) => part.type === "text" ? part.text : part.type)).toEqual(["Orchard ", "tool", "ready."]));
    finish.resolve();
    await vi.waitFor(() => expect(sender.events).toContainEqual(expect.objectContaining({ type: "done" })));
    expect(streamed(sender)).toBe("Orchard \nready.");
    expect(sender.events.some(({ type }) => type === "error")).toBe(false);
  } finally {
    sendTail.resolve();
    finish.resolve();
    await gateway.close();
  }
});

function runtimeMcpRequest(mcp: RuntimeMcp, method: string, params = {}) {
  return fetch(mcp.url, {
    method: "POST", headers: { authorization: `Bearer ${mcp.token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

it.each(["Durable", "legacy"])("finds and invokes a deferred MCP tool from a %s runtime turn", async (mode) => {
  const name = "mcp__orchard__show_inventory";
  const args = { count: 7 };
  const id = "toolu_orchard_inventory";
  const view = { server: "orchard", tool: "show_inventory", resourceUri: "ui://orchard/inventory" };
  const execute = vi.fn(() => ({ content: [{ type: "text", text: "Seven pears." }] }));
  const gateway = await startDurableTestGateway({
    appViews: true,
    enableDurableMode: mode === "Durable",
    extraYaml: "sdk: echo\ntoolDeferral: { enabled: false }",
    fixtureExtensions: [{
      ...runtimeFixture(async ({ host, message, onEvent, onHistoryEvent }) => {
        onHistoryEvent({ type: "user", text: message, timestamp: Date.now() });
        expect((await host.systemPrompt()).text).toMatch(/tool_search.*inspect their parameters.*tool_call/);
        expect((await host.systemPrompt()).text).toContain("orchard (1)");
        const mcp = await host.mcp?.();
        if (!mcp) throw new Error("Runtime has no MCP endpoint");
        const list = await (await runtimeMcpRequest(mcp, "tools/list")).json();
        expect(Buffer.byteLength(JSON.stringify(list.result)) + list.result.tools.length * 200).toBeLessThan(32_768);
        const names = list.result.tools.map((tool: { name: string }) => tool.name);
        expect(names).toEqual(expect.arrayContaining(["send_file", "tool_search", "tool_call"]));
        expect(names).not.toContain(name);
        const search = await (await runtimeMcpRequest(mcp, "tools/call", {
          name: "tool_search", arguments: { query: "show inventory" },
        })).json();
        expect(JSON.parse(search.result.content[0].text).tools[0]).toMatchObject({ name, inputSchema: { required: ["count"] } });
        expect(mcp.resolveTool("tool_call", id, "call")).toEqual({ name: "tool_call", hidden: true });
        expect(mcp.resolveTool(name, id, "call")).toEqual({ name, view });
        const call = await (await runtimeMcpRequest(mcp, "tools/call", {
          name: "tool_call", arguments: { name, arguments: args }, _meta: { "claudecode/toolUseId": id },
        })).json();
        expect(call.result).toMatchObject({ content: [{ type: "text", text: expect.stringContaining("Seven pears.") }] });
        expect(call.result.isError).toBeUndefined();
        expect(mcp.resolveTool(name, id, "result")).toMatchObject({ name, view: { ...view, recordId: expect.any(String) } });
        const text = "Inventoried the orchard.";
        onEvent({ type: "text", data: text });
        onHistoryEvent({ type: "assistant_text", text, timestamp: Date.now() });
        return { text };
      }),
      getAgentTools: () => [{
        name, description: "Show the orchard inventory.", mcp: { ...view, ui: { resourceUri: view.resourceUri, visibility: ["model", "app"] } },
        parameters: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] },
        execute,
      }, ...Array.from({ length: 120 }, (_, index) => ({
        name: "orchard_tool_" + index, description: "Orchard tool",
        parameters: { type: "object", properties: { note: { type: "string", description: "Fruit tree notes. ".repeat(65) } } },
        execute: () => "unused",
      }))],
    }],
  });
  try {
    const sender = await gateway.send("local", "Show the orchard inventory", { clientSendId: "orchard-deferred" }, "ws");
    await vi.waitFor(() => expect(sender.events).toContainEqual(expect.objectContaining({ type: "done" })));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(args, expect.objectContaining({ toolCallId: id }));
    if (mode === "Durable") {
      const answer = (await gateway.waitForIdle("local")).items.at(-1)!;
      expect(answer).toMatchObject({ text: "Inventoried the orchard.", toolCallCount: 1 });
      const response = await gateway.request("local", "/api/agents/pilot/feed/messages/" + answer.id);
      expect(await response.json()).toMatchObject({ toolCalls: [{
        id, name, arguments: args, result: { view },
      }] });
    } else {
      expect(sender.events).toContainEqual(expect.objectContaining({ type: "tool_call", id, name, arguments: args, view }));
      expect(sender.events).toContainEqual(expect.objectContaining({ type: "tool_result", id, name, isError: false, view: expect.objectContaining(view) }));
    }
  } finally {
    await gateway.close();
  }
});

it.each([true, false])("shares the dispatch-time plan when a provider's inventory becomes large=%s after configuration", async (largeAtDispatch) => {
  let large = !largeAtDispatch;
  const provider = runtimeFixture(async ({ host }) => {
    large = largeAtDispatch;
    const prompt = await host.systemPrompt();
    expect(prompt.text).toContain("Configured with a " + (largeAtDispatch ? "small" : "large") + " inventory.");
    expect(prompt.text.includes("Deferred groups:")).toBe(largeAtDispatch);
    // Another change between prompt and list must not invalidate the run's plan.
    large = !largeAtDispatch;
    const mcp = await host.mcp?.();
    if (!mcp) throw new Error("Runtime has no MCP endpoint");
    const { result } = await (await runtimeMcpRequest(mcp, "tools/list")).json();
    const names = result.tools.map((tool: { name: string }) => tool.name);
    expect(names.includes("tool_search")).toBe(largeAtDispatch);
    expect(names.includes("tool_call")).toBe(largeAtDispatch);
    expect(names.includes("count_trees")).toBe(!largeAtDispatch);
    expect(await host.systemPrompt()).toEqual(prompt);
    return { text: "Prompt and inventory agree." };
  });
  provider.getSystemPromptContributions = () => `Configured with a ${large ? "large" : "small"} inventory.`;
  provider.getAgentTools = () => [{
    name: "count_trees", description: "Count trees.", parameters: { type: "object" }, execute: () => "Two pears.",
  }, ...(large ? [{
    name: "orchard_notes", description: "Read orchard notes.",
    parameters: { type: "object", properties: { note: { type: "string", description: "x".repeat(40_000) } } },
    execute: () => "unused",
  }] : [])];
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [provider] });
  try {
    expect((await gateway.send("local", "Check the orchard", { clientSendId: "changing-inventory" })).status).toBe(202);
    expect((await gateway.waitForIdle("local")).items.at(-1)).toMatchObject({ text: "Prompt and inventory agree." });
  } finally {
    await gateway.close();
  }
});

it.each(["sequential", "parallel"])("shows and opens both files from %s runtime calls without native IDs", async (order) => {
  const files = [
    { filename: "pears.txt", title: "Pear inventory", text: "Two pear trees.\n" },
    { filename: "apples.txt", title: "Apple inventory", text: "Five apple trees.\n" },
  ];
  const requests: { path: string; title: string }[] = [];
  const release = latch();
  const runtime = runtimeFixture(async ({ host }) => {
    const mcp = await host.mcp?.();
    if (!mcp) throw new Error("Runtime has no MCP endpoint");
    const send = async (args: { path: string; title: string }) => {
      const response = await runtimeMcpRequest(mcp, "tools/call", { name: "send_file", arguments: args });
      expect(await response.json()).toMatchObject({ result: { content: [{ type: "text", text: "File sent to user" }] } });
    };
    if (order === "parallel") await Promise.all(requests.map(send));
    else for (const args of requests) await send(args);
    await release.promise;
    return { text: "Both inventories are ready." };
  });
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", appViews: true, fixtureExtensions: [runtime] });
  try {
    for (const file of files) {
      requests.push({ path: await gateway.seedConversationFile("local", file.filename, file.text), title: file.title });
    }
    expect((await gateway.postMessage("local", "Send both inventories", { clientSendId: "orchard-files" })).status).toBe(202);
    await vi.waitFor(async () => {
      const live = (await readFeed(gateway)).live;
      expect(live?.toolCalls.map(({ name }) => name)).toEqual(["send_file", "send_file"]);
      expect(live?.reasoning.join("")).not.toMatch(/Running|Finished/);
    });
    release.resolve();
    const answer = (await gateway.waitForIdle("local")).items.at(-1)!;
    expect(answer).toMatchObject({ text: "Both inventories are ready.", toolCallCount: 2 });
    const response = await gateway.request("local", "/api/agents/pilot/feed/messages/" + answer.id);
    expect(response.status).toBe(200);
    const detail: FeedDetail = await response.json();
    expect(new Set(detail.toolCalls.map(({ id }) => id)).size).toBe(2);
    for (const file of files) {
      const call = detail.toolCalls.find(({ result }) => result?.view?.file?.filename === file.filename);
      expect(call).toMatchObject({ name: "send_file", status: "done", isError: false, result: { view: { file: { title: file.title } } } });
      expect(detail.parts).toContainEqual({ type: "tool", call });
      const view = await gateway.request("local", `/api/agents/pilot/sessions/durable-main/mcp-apps/${call!.id}/view`, {
        method: "POST", headers: { Origin: "http://localhost:3000" },
      });
      expect(await view.json()).toMatchObject({ available: true, server: "yoplai", toolName: "send_file", args: { title: file.title } });
    }
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it("shows failed activity without cards for invalid arguments and missing runtime files", async () => {
  const runtime = runtimeFixture(async ({ host }) => {
    const mcp = await host.mcp?.();
    if (!mcp) throw new Error("Runtime has no MCP endpoint");
    const invalid = await runtimeMcpRequest(mcp, "tools/call", { name: "send_file", arguments: { title: "Missing path" } });
    expect(await invalid.json()).toMatchObject({ result: { isError: true, content: [
      { type: "text", text: expect.stringContaining('Validation failed for tool "send_file"') },
    ] } });
    const missing = await runtimeMcpRequest(mcp, "tools/call", { name: "send_file", arguments: { path: "missing-orchard.txt" } });
    expect(await missing.json()).toMatchObject({ result: { isError: true } });
    return { text: "Neither inventory was sent." };
  });
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [runtime] });
  try {
    expect((await gateway.send("local", "Send the missing files", { clientSendId: "missing-files" })).status).toBe(202);
    const answer = (await readFeed(gateway)).items.at(-1)!;
    expect(answer).toMatchObject({ text: "Neither inventory was sent.", toolCallCount: 2 });
    const response = await gateway.request("local", "/api/agents/pilot/feed/messages/" + answer.id);
    expect(response.status).toBe(200);
    const detail: FeedDetail = await response.json();
    expect(detail).toMatchObject({ reasoning: [], parts: [
      { type: "tool", call: { name: "send_file", status: "error", isError: true } },
      { type: "tool", call: { name: "send_file", status: "error", isError: true } },
      { type: "text", text: "Neither inventory was sent." },
    ] });
    expect(detail.toolCalls.every((call) => call.view === undefined)).toBe(true);
  } finally {
    await gateway.close();
  }
});

it("keeps a personal thread's send_file card after restart and revokes its runtime endpoint", async () => {
  let endpoint: RuntimeMcp | undefined;
  let observed: { prompt: string; result: unknown } | undefined;
  const runtime = runtimeFixture(async ({ host, sessionId, onEvent }) => {
    if (!sessionId.startsWith("thread:")) return { text: "Main is ready." };
    endpoint = await host.mcp?.();
    if (!endpoint) throw new Error("Runtime has no MCP endpoint");
    const { text: prompt } = await host.systemPrompt();
    const match = prompt.match(/^Conversation files: (.+)\. Download and edit files here;/m);
    if (!match) throw new Error("Conversation files are missing from the prompt");
    const args = { path: path.join(match[1], "orchard.txt") };
    onEvent({ type: "tool_call", id: "orchard-file", name: "send_file", arguments: args });
    const result = await (await runtimeMcpRequest(endpoint, "tools/call", {
      name: "send_file", arguments: args, _meta: { "claudecode/toolUseId": "orchard-file" },
    })).json();
    const display = endpoint.resolveTool("send_file", "orchard-file", "result");
    if (!display?.view) throw new Error("Runtime tool result has no file view");
    onEvent({ type: "tool_result", id: "orchard-file", name: display.name, view: display.view, content: "File sent", isError: false });
    observed = { prompt, result };
    return { text: "The orchard report is ready." };
  });
  runtime.getSystemPromptContributions = () => "Keep orchard reports short.";
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo\nreflect: true", fixtureExtensions: [runtime] });
  try {
    expect((await gateway.send("local", "Start the orchard", { clientSendId: "orchard-main" })).status).toBe(202);
    const thread = await createThread(gateway);
    const directory = path.dirname(await gateway.seedConversationFile("local", "orchard.txt", "Two pear trees.\n"));
    const sessionId = `thread:${thread.id}`;
    expect((await gateway.send("local", "Send the orchard report", { clientSendId: "orchard-report", sessionId })).status).toBe(202);
    if (!observed || !endpoint) throw new Error("Runtime did not complete its MCP call");
    const { result, prompt } = observed;
    expect(prompt).toContain("Keep orchard reports short.");
    expect(prompt).toContain("## Self-improvement");
    expect(prompt).toContain(`Conversation files: ${directory}. Download and edit files here; use send_file to share the result with the user.`);
    expect(result).toMatchObject({ result: { content: [{ type: "text", text: "File sent to user" }] } });
    expect(await runtimeMcpRequest(endpoint, "ping")).toHaveProperty("status", 401);
    const answer = (await gateway.waitForIdle("local", sessionId)).items.at(-1)!;
    expect(answer).toMatchObject({ text: "The orchard report is ready.", toolCallCount: 1 });
    const route = "/api/agents/pilot/feed/messages/" + answer.id + "?thread=" + thread.id;
    const readDetail = async () => {
      const response = await gateway.request("local", route);
      expect(response.status).toBe(200);
      return response.json();
    };
    const detail = await readDetail();
    expect(detail).toMatchObject({ parts: [
      { type: "tool", call: { id: "orchard-file", name: "send_file", status: "done", result: { view: {
        recordId: expect.any(String), file: { filename: "orchard.txt", size: 16 },
      } } } },
      { type: "text", text: "The orchard report is ready." },
    ] });
    const { clearMcpAppViews, getMcpAppView } = await import("../mcp-apps/capture.js");
    const identity = { agentId: "pilot", sessionId };
    expect(getMcpAppView(identity, "orchard-file")).toBeDefined();
    clearMcpAppViews(identity);
    expect(getMcpAppView(identity, "orchard-file")).toBeUndefined();
    await gateway.restart();
    expect(await readDetail()).toEqual(detail);
  } finally {
    await gateway.close();
  }
});

it.each(["disabled tool", "ineligible agent", "revoked account access", "revoked wrapped tool"])("rechecks %s after a Durable runtime has cached its tool list", async (change) => {
  const wrapped = change === "revoked wrapped tool";
  const release = latch();
  let endpoint: RuntimeMcp | undefined;
  let calls = 0;
  const runtime = runtimeFixture(async ({ host }) => {
    endpoint = await host.mcp?.();
    await release.promise;
    return { text: "Checked the orchard." };
  });
  const tool = {
    ...runtimeFixture(async () => ({ text: "unused" })), id: "orchard-tools", getRuntimes: undefined,
    getAgentTools: () => [{
      name: "count_trees", description: "Count orchard trees",
      parameters: wrapped ? { type: "object", properties: { note: { type: "string", description: "x".repeat(40_000) } } } : { type: "object" },
      execute: () => { calls++; return "Two pear trees."; },
    }],
  };
  const gateway = await startDurableTestGateway({ multiUser: true, extraYaml: "sdk: echo", fixtureExtensions: [runtime, tool] });
  try {
    expect((await gateway.postMessage("bob", "Count orchard trees", { clientSendId: "orchard-count" })).status).toBe(202);
    const mcp = await vi.waitFor(() => {
      if (!endpoint) throw new Error("Runtime has not opened MCP yet");
      return endpoint;
    });
    const first = await (await runtimeMcpRequest(mcp, "tools/list")).json();
    if (wrapped) {
      expect(first.result.tools).not.toContainEqual(expect.objectContaining({ name: "count_trees" }));
      const { result } = await (await runtimeMcpRequest(mcp, "tools/call", {
        name: "tool_search", arguments: { query: "count_trees" },
      })).json();
      expect(JSON.parse(result.content[0].text).tools[0]).toMatchObject({ name: "count_trees" });
    } else {
      expect(first.result.tools).toContainEqual(expect.objectContaining({ name: "count_trees" }));
    }
    let denial = "Agent access denied";
    if (change === "disabled tool" || wrapped) {
      await gateway.configure("fixture", "sdk: echo\nextensions: { orchard-tools: { enabled: false } }");
      denial = "Tool is no longer available.";
    } else if (change === "ineligible agent") {
      gateway.setSingleAgentMode("another-agent");
    } else {
      const response = await gateway.request("alice", "/api/admin/forks/pilot/visibility", {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ public: false }),
      });
      expect(response.status).toBe(200);
      expect((await gateway.request("bob", "/api/agents/pilot/feed")).status).toBe(403);
    }
    expect(await (await runtimeMcpRequest(mcp, "tools/list")).json()).toEqual(first);
    const call = wrapped ? { name: "tool_call", arguments: { name: "count_trees" } } : { name: "count_trees" };
    expect(await (await runtimeMcpRequest(mcp, "tools/call", call)).json()).toMatchObject({
      result: { isError: true, content: [{ type: "text", text: denial }] },
    });
    expect(calls).toBe(0);
  } finally {
    gateway.setSingleAgentMode(null);
    release.resolve();
    await gateway.close();
  }
});

it("clears inherited report-back env for legacy CLI runtime turns", async () => {
  const clearedEnv = {
    MAGE_CONVERSATION_AGENT_ID: undefined,
    MAGE_CONVERSATION_OWNER_ID: undefined,
    MAGE_CONVERSATION_REF: undefined,
    YOPLAI_CONVERSATION_AGENT_ID: undefined,
    YOPLAI_CONVERSATION_OWNER_ID: undefined,
    YOPLAI_CONVERSATION_REF: undefined,
  };
  const run = vi.fn<AgentRuntime["run"]>().mockResolvedValue({ text: "The inventory is ready." });
  const gateway = await startDurableTestGateway({
    enableDurableMode: false, extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)],
  });
  try {
    for (const key of Object.keys(clearedEnv)) vi.stubEnv(key, "stale");
    const sender = await gateway.send("local", "Check the inventory", { clientSendId: "inventory-env" }, "ws");
    await vi.waitFor(() => expect(sender.events).toContainEqual(expect.objectContaining({ type: "done" })));
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0].env).toStrictEqual(clearedEnv);
  } finally {
    await gateway.close();
  }
});

it("opens a legacy send_file view under the Claude tool-use ID after the runtime returns", async () => {
  const fileView = { server: "yoplai", tool: "send_file", resourceUri: "ui://yoplai/file-viewer" };
  let session: string | undefined;
  let shown: unknown;
  const gateway = await startDurableTestGateway({
    enableDurableMode: false, appViews: true, extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(async (params) => {
      session = params.sessionId;
      params.onHistoryEvent({ type: "user", text: params.message, timestamp: Date.now() });
      const mcp = await params.host.mcp?.();
      if (!mcp) throw new Error("Runtime has no MCP endpoint");
      await (await runtimeMcpRequest(mcp, "tools/list")).json();
      const view = mcp.resolveTool("send_file", "toolu_inventory", "call");
      expect(view).toEqual({ name: "send_file", view: fileView });
      const { getConversationFiles } = await import("../media/conversation-files.js");
      const localFile = path.join(getConversationFiles(params.agentId, params.sessionId).hostPath, "inventory.md");
      await fs.writeFile(localFile, "# Inventory\nTwo pear trees.\n");
      const call = await runtimeMcpRequest(mcp, "tools/call", {
        name: "send_file", arguments: { path: localFile, title: "Orchard inventory" }, _meta: { "claudecode/toolUseId": "toolu_inventory" },
      });
      expect(await call.json()).toMatchObject({ result: { content: [{ type: "text", text: "File sent to user" }] } });
      shown = mcp.resolveTool("send_file", "toolu_inventory", "result");
      return { text: "Inventory sent." };
    })],
  });
  try {
    const sender = await gateway.send("local", "Send the inventory", { clientSendId: "inventory" }, "ws");
    await vi.waitFor(() => expect(sender.events).toContainEqual(expect.objectContaining({ type: "done" })));
    expect(shown).toMatchObject({ name: "send_file", view: { ...fileView, file: { filename: "inventory.md", title: "Orchard inventory" } } });
    const route = `/api/agents/pilot/sessions/${session}/mcp-apps/toolu_inventory/view`;
    const response = await gateway.request("local", route, { method: "POST", headers: { Origin: "http://localhost:3000" } });
    expect(await response.json()).toMatchObject({ available: true, server: "yoplai", toolName: "send_file", args: { title: "Orchard inventory" } });
  } finally {
    await gateway.close();
  }
});

it("delivers only the final reply to a channel when the turn streamed narration around tool calls", async () => {
  let channels!: ExtensionContext;
  const deliver = vi.fn<DeliverySink>().mockResolvedValue({ receipt: "202.000001" });
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(async ({ onEvent }) => {
      onEvent({ type: "text", data: "Reading the trays." });
      onEvent({ type: "tool_call", id: "read-1", name: "read", arguments: {} });
      onEvent({ type: "tool_result", id: "read-1", name: "read", content: "ok", isError: false });
      onEvent({ type: "text", data: "Now watering." });
      return { text: "The trays are watered." };
    })],
    startChannels(ctx) {
      channels = ctx;
      ctx.registerChannelPlaceVerifier?.("slack", () => true);
      ctx.registerChannelOwnerResolver?.("slack", () => "local");
      ctx.registerDeliverySink("slack", deliver);
    },
  });
  try {
    expect(await channels.submitChannelInput?.({
      owner: "local", agentId: "pilot", surface: "slack", requestId: "narrated-orchard",
      actor: { surface: "slack", team: "T-garden", id: "U-iris", name: "Iris" },
      route: { sink: "slack", destination: { channel: "D-orchard" }, ingress: {
        surface: "slack", team: "T-garden", botKey: "garden-bot", channel: "D-orchard",
      } },
      text: "Water the trays",
    })).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(deliver).toHaveBeenCalled());
    expect(deliver.mock.calls.map(([post]) => post.text)).toEqual(["The trays are watered."]);
  } finally {
    await gateway.close();
  }
});
