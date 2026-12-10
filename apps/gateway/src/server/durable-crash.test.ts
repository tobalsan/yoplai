import { once } from "node:events";
import { setTimeout } from "node:timers/promises";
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

it("refuses a second gateway on the same home and starts after the holder is killed", async () => {
  const fixture = await crashFixture();
  try {
    const holder = await fixture.start("resume");
    await expect(fixture.start("resume")).rejects.toThrow(/Another gateway \(pid \d+\) holds /);
    expect(await holder.kill()).toEqual([null, "SIGKILL"]);
    const replacement = await fixture.start("resume");
    expect((await replacement.request("/health")).status).toBe(200);
  } finally {
    await fixture.close();
  }
}, 45_000);

it("starts the kept input after restarting during a marked abort", async () => {
  const fixture = await crashFixture();
  try {
    const original = await fixture.start("stop");
    await enableDurable(original);
    const sending = send(original, "Record the basil seedlings.", "stop-crash");
    await vi.waitFor(async () => expect(await fixture.read("tool-ready.txt")).toBe("ready"), { timeout: 5000 });
    const live = (await json<FeedWindow>(await original.request(feed))).live;
    expect(live?.runId).toEqual(expect.any(String));

    const observer = new WebSocket(original.base.replace("http:", "ws:") + "/ws");
    const events: WsServerMessage[] = [];
    observer.on("message", (raw) => events.push(JSON.parse(String(raw))));
    await once(observer, "open");
    observer.send(JSON.stringify({ type: "subscribe", agentId: "pilot", sessionKey: "main" }));
    const activeTurn = expect.objectContaining({ type: "active_turn", runId: live?.runId });
    await vi.waitFor(() => expect(events).toContainEqual(activeTurn));
    events.length = 0;
    const kept = send(original, "Check the mint after stopping.", "stop-crash-kept");
    await vi.waitFor(() => expect(events).toContainEqual(activeTurn));
    const stopping = original.request("/api/agents/pilot/stop", post("POST", { runId: live?.runId }))
      .catch((error: unknown) => error);
    await vi.waitFor(async () => expect(await fixture.read("abort-ready.txt")).toBe("ready"));
    expect(await original.kill()).toEqual([null, "SIGKILL"]);
    expect((await sending).status).toBe(202);
    expect((await kept).status).toBe(202);
    expect(await stopping).toBeInstanceOf(Error);

    const recovered = await fixture.start("resume");
    await vi.waitFor(async () => {
      expect(await fixture.read("model-resume.jsonl")).toContain("[from Local user via web]\\nCheck the mint after stopping.");
    }, { timeout: 5000 });
    await vi.waitFor(async () => {
      const window = await json<FeedWindow>(await recovered.request(feed));
      expect(window.live).toBeNull();
      expect(window.items.at(-1)).toMatchObject({ role: "assistant", text: "The greenhouse is accounted for." });
    });
    expect(await fixture.read("tool-executions.txt")).toBe("Recorded seedlings.\n");
  } finally {
    await fixture.close();
  }
}, 45_000);

it.each([false, true])("resumes a killed model stream before receiving a request (multi-user: %s)", async (multiUser) => {
  const fixture = await crashFixture(multiUser);
  try {
    const original = await fixture.start("stream");
    const alice = multiUser ? await signUp(original, "alice") : "";
    if (multiUser) await signUp(original, "bob");
    const owner = { headers: { Cookie: alice } };
    await enableDurable(original, alice);
    const sending = send(original, "Account for the greenhouse.", "stream-crash", alice);
    await vi.waitFor(async () => {
      expect(await json(await original.request(history, owner))).toMatchObject({
        isStreaming: true, activeTurn: { text: expect.stringContaining("An unfinished") },
      });
    }, { timeout: 5000 });
    expect(await original.kill()).toEqual([null, "SIGKILL"]);
    expect((await sending).status).toBe(202);

    if (!multiUser) {
      const inactive = await fixture.start("settled", "spare");
      expect(await json(await inactive.request("/api/agents/spare/feed", owner))).toMatchObject({ items: [] });
      // The active host is open. Give any background request time to reach the model sink.
      await setTimeout(1200);
      expect(await fixture.exists("model-settled.jsonl")).toBe(false);
      expect(await inactive.kill()).toEqual([null, "SIGKILL"]);
    }

    const recovered = await fixture.start("resume");
    await vi.waitFor(async () => {
      expect(await fixture.read("model-resume.jsonl")).toContain("Account for the greenhouse.");
    }, { timeout: 5000 });
    await vi.waitFor(async () => {
      const window = await json<FeedWindow>(await recovered.request(feed, owner));
      expect(window.live).toBeNull();
      expect(window.items.map(({ role, text }) => ({ role, text }))).toEqual([
        { role: "user", text: "Account for the greenhouse." },
        { role: "assistant", text: "The greenhouse is accounted for." },
      ]);
    });
    expect(await json(await recovered.request(metrics, owner))).toEqual({ metrics: deliveryMetrics });
  } finally {
    await fixture.close();
  }
}, 45_000);
