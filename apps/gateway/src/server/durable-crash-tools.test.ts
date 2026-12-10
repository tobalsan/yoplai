import { once } from "node:events";
import type { FeedWindow, WsServerMessage } from "@yoplai/shared";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { crashFixture, enableDurable, json, post, send, signUp } from "../test-utils/durable-crash.js";

const feed = "/api/agents/pilot/feed";
const history = "/api/agents/pilot/history?view=full";
const metrics = "/api/ops/metrics";
const deliveryMetrics = [
  { id: "queue_age_seconds", agentId: "*", value: 0 },
  { id: "uncertain_deliveries", agentId: "*", value: 0 },
];
const warning = "A tool was interrupted by a restart and may have partly run. Check its effects.";

it.each([false, true])("recovers a killed tool exactly once and scopes the notice and metric (multi-user: %s)", async (multiUser) => {
  const fixture = await crashFixture(multiUser);
  try {
    const original = await fixture.start("tool");
    const alice = multiUser ? await signUp(original, "alice") : "";
    const bob = multiUser ? await signUp(original, "bob") : "";
    await enableDurable(original, alice);
    if (multiUser) await enableDurable(original, bob);
    const sending = send(original, "Record the basil seedlings.", "tool-crash", alice);
    await vi.waitFor(async () => {
      expect(await fixture.read("tool-ready.txt")).toBe("ready");
    }, { timeout: 5000 });
    expect(await original.kill()).toEqual([null, "SIGKILL"]);
    expect((await sending).status).toBe(202);
    expect(await fixture.read("tool-executions.txt")).toBe("Recorded seedlings.\n");

    const recovered = await fixture.start("resume");
    // Reading any agent route earlier would trigger the lazy host open and hide a startup regression.
    const modelRequest = await vi.waitFor(async () => {
      const first = (await fixture.read("model-resume.jsonl")).split("\n")[0];
      return JSON.parse(first) as unknown;
    }, { timeout: 5000 });
    expect(modelRequest).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: "assistant", content: [expect.objectContaining({
        type: "toolCall", id: "basil-record", name: "record_seedlings", arguments: { bed: "basil" },
      })] }),
      expect.objectContaining({ role: "toolResult", toolCallId: "basil-record", toolName: "record_seedlings", isError: true,
        content: expect.arrayContaining([
          { type: "text", text: expect.stringContaining("Partial receipt: basil seedlings.") },
          { type: "text", text: expect.stringContaining("may have partially run") },
        ]),
      }),
    ]));
    expect(JSON.stringify(modelRequest)).not.toContain(warning);
    const owner = { headers: { Cookie: alice } };
    const window = await vi.waitFor(async () => {
      const projection = await json<FeedWindow>(await recovered.request(feed, owner));
      expect(projection.live).toBeNull();
      expect(projection.items.map(({ role, text }) => ({ role, text }))).toEqual([
        { role: "user", text: "Record the basil seedlings." },
        { role: "assistant", text: "" },
        { role: "failure", text: warning },
        { role: "assistant", text: "The greenhouse is accounted for." },
      ]);
      return projection;
    }, { timeout: 5000 });
    expect(window.items[2]).toMatchObject({ kind: "tool_interrupted" });
    expect(await json(await recovered.request(history, owner))).toMatchObject({
      messages: [
        { role: "user" }, { role: "assistant" }, { role: "toolResult" },
        { role: "assistant", content: [{ type: "text", text: warning }], meta: { failure: { kind: "tool_interrupted" } } },
        { role: "assistant", content: [{ type: "text", text: "The greenhouse is accounted for." }] },
      ],
    });

    const socket = new WebSocket(recovered.base.replace("http:", "ws:") + "/ws", owner);
    try {
      await once(socket, "open", { signal: AbortSignal.timeout(5000) });
      const received = once(socket, "message", { signal: AbortSignal.timeout(5000) });
      socket.send(JSON.stringify({ type: "subscribeFeed", agentId: "pilot" }));
      const [raw] = await received;
      const snapshot: WsServerMessage = JSON.parse(raw.toString());
      expect(snapshot).toMatchObject({ type: "feed_snapshot", items: window.items, live: null });
    } finally {
      socket.terminate();
    }

    expect(await json(await recovered.request(metrics, owner))).toEqual({
      metrics: [{ id: "interrupted_tool_calls", agentId: "pilot", value: 1 }, ...deliveryMetrics],
    });
    expect(await fixture.exists("agents/spare/durable/agent.sqlite")).toBe(false);
    if (multiUser) {
      const other = { headers: { Cookie: bob } };
      expect(await json<FeedWindow>(await recovered.request(feed, other))).toMatchObject({ items: [] });
      expect((await recovered.request(metrics, other)).status).toBe(403);
      expect((await recovered.request(metrics)).status).toBe(401);
    }

    expect(await recovered.kill()).toEqual([null, "SIGKILL"]);
    const settled = await fixture.start("settled");
    expect(await json(await settled.request(feed, owner))).toEqual(window);
    expect(await json(await settled.request(metrics, owner))).toEqual({ metrics: deliveryMetrics });
    expect(await fixture.read("tool-executions.txt")).toBe("Recorded seedlings.\n");
    expect(await fixture.exists("model-settled.jsonl")).toBe(false);
  } finally {
    await fixture.close();
  }
}, 45_000);


it("forks an interrupted round with results for both sibling calls", async () => {
  const fixture = await crashFixture();
  try {
    const original = await fixture.start("tool-pair");
    await enableDurable(original);
    const sending = send(original, "Record both seedling beds.", "tool-pair-crash");
    await vi.waitFor(async () => {
      expect(await fixture.read("tool-executions.txt")).toBe("Recorded seedlings.\nRecorded seedlings.\n");
      expect(await fixture.read("tool-ready.txt")).toBe("ready");
    }, { timeout: 5000 });
    await original.kill();
    expect((await sending).status).toBe(202);

    const recovered = await fixture.start("resume");
    const answer = await vi.waitFor(async () => {
      const window = await json<FeedWindow>(await recovered.request(feed));
      expect(window.live).toBeNull();
      expect(window.items.map(({ role }) => role)).toEqual(["user", "assistant", "failure", "failure", "assistant"]);
      expect(window.items[1]).toMatchObject({ text: "Recording two beds.", toolCallCount: 2 });
      return window.items[1]!;
    }, { timeout: 5000 });
    const created = await recovered.request("/api/agents/pilot/threads", post("POST", { messageId: answer.id }));
    expect(created.status).toBe(201);
    const { id } = await created.json() as { id: string };
    const detail = await json(await recovered.request(feed + "/messages/" + answer.id + "?thread=" + id));
    expect(detail).toMatchObject({
      toolCalls: [{ id: "basil-record", status: "error" }, { id: "mint-record", status: "error" }],
    });
    const accepted = await recovered.request("/api/agents/pilot/messages", post("POST", {
      sessionId: "thread:" + id, message: "Review receipts in the fork.", clientSendId: "review-fork",
    }));
    expect(accepted.status).toBe(202);
    await vi.waitFor(async () => {
      const page = await json<FeedWindow>(await recovered.request(feed + "?thread=" + id));
      expect(page.live).toBeNull();
      expect(page.items.at(-1)?.role).toBe("assistant");
    });
    const capture = (await fixture.read("model-resume.jsonl")).trim().split("\n").at(-1)!;
    const request = JSON.parse(capture) as { role: string; toolCallId?: string }[];
    const results = request.filter(({ role }) => role === "toolResult");
    expect(results).toHaveLength(2);
    for (const toolCallId of ["basil-record", "mint-record"]) {
      expect(results).toContainEqual(expect.objectContaining({
        toolCallId, isError: true,
        content: expect.arrayContaining([{ type: "text", text: expect.stringContaining("may have partially run") }]),
      }));
    }
    expect(capture).not.toContain("The greenhouse is accounted for.");
  } finally {
    await fixture.close();
  }
}, 45_000);
