import { AgentDoc, AssistantEntry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { FeedItem } from "@mage/shared";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { ThreadNoteEntry } from "../durable/state.js";
import { durableStorePath } from "../durable/store-path.js";
import { sessionHistoryExtension } from "../session-history/index.js";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

const feed = "/api/agents/pilot/feed";

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => { resolve = release; });
  return { promise, resolve };
}

it("pages whole Durable messages around stable ids across a restart", async () => {
  const gateway = await startDurableTestGateway();
  try {
    expect(await (await gateway.request("local", feed)).json()).toEqual({
      items: [], hasBefore: false, hasAfter: false, live: null,
    });
    expect((await gateway.send("local", "Check the greenhouse", { clientSendId: "greenhouse" })).status).toBe(202);
    const response = await gateway.request("local", feed + "?limit=1");
    expect(response.status).toBe(200);
    const tail = await response.json();
    expect(tail).toMatchObject({
      items: [{ id: expect.stringMatching(/^m_\d+$/), role: "assistant", text: "The seedlings are ready.", toolCallCount: 0 }],
      hasBefore: true, hasAfter: false, live: null,
    });
    const id = tail.items[0].id;
    const before = await (await gateway.request("local", feed + "?limit=1&before=" + id)).json();
    expect(before).toMatchObject({
      items: [{ id: expect.stringMatching(/^m_\d+$/), role: "user", text: "Check the greenhouse" }],
      hasBefore: false, hasAfter: true,
    });
    await gateway.restart();
    expect(await (await gateway.request("local", feed + "?limit=1&after=" + before.items[0].id)).json()).toEqual(tail);
    expect(await (await gateway.request("local", feed + "?limit=1&around=" + id)).json()).toEqual(tail);
    expect((await gateway.request("local", feed + "?before=" + id + "&after=" + id)).status).toBe(400);
    expect((await gateway.request("local", feed + "?around=m_0")).status).toBe(404);
  } finally {
    await gateway.close();
  }
});

it("finds public messages and opens the agent trace without searching it", async () => {
  const gateway = await startDurableTestGateway({ extraYaml: "toolDeferral:\n  enabled: false" });
  try {
    const path = await gateway.seedConversationFile("local", "orchard.txt", "private-to-search payload");
    gateway.script({ tool: "read", id: "orchard-read", args: { path } }, "The orchard is ready.");
    expect((await gateway.send("local", "Inspect the orchard", { clientSendId: "orchard" })).status).toBe(202);
    const search = await gateway.request("local", feed + "/search?q=ORCHARD");
    expect(search.status).toBe(200);
    const { hits } = await search.json();
    expect(hits).toMatchObject([
      { role: "assistant", snippet: "The orchard is ready." },
      { role: "user", snippet: "Inspect the orchard" },
    ]);
    expect(await (await gateway.request("local", feed + "/search?q=private-to-search")).json()).toEqual({ hits: [] });
    const detail = await gateway.request("local", feed + "/messages/" + hits[0].id);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({
      id: hits[0].id,
      text: "The orchard is ready.",
      reasoning: [],
      toolCalls: [{
        id: "orchard-read", name: "read", arguments: { path },
        status: "done", isError: false, result: { text: "private-to-search payload" },
      }],
    });
    expect((await gateway.request("local", feed + "/messages/" + hits[1].id)).status).toBe(404);
  } finally {
    await gateway.close();
  }
});

it("attaches before the first send and keeps a one-item subscription equal to the HTTP tail", async () => {
  const gateway = await startDurableTestGateway({ extraYaml: "toolDeferral: { enabled: false }" });
  try {
    const socket = await gateway.socket();
    socket.send({ type: "subscribeFeed", agentId: "pilot", limit: 1 });
    await vi.waitFor(() => expect(socket.events).toContainEqual({
      type: "feed_snapshot", agentId: "pilot", seq: 1, items: [], hasBefore: false, live: null,
    }));
    gateway.script({ tool: "bash", id: "basil-count", args: { command: "sleep 0.3; echo 2" } }, "There are two basil plants.");
    const response = gateway.send("local", "Count the basil plants", { clientSendId: "basil-count" });
    await vi.waitFor(() => expect(socket.events).toContainEqual(expect.objectContaining({
      live: expect.objectContaining({ toolCalls: [expect.objectContaining({ id: "basil-count", status: "running" })] }),
    })));
    expect((await response).status).toBe(202);
    const tail = await (await gateway.request("local", feed + "?limit=1")).json();
    expect(tail).toMatchObject({ items: [{ role: "assistant", text: "There are two basil plants.", toolCallCount: 1 }], hasBefore: true, live: null });
    await vi.waitFor(() => {
      let items: FeedItem[] = [];
      let seq = 0;
      let settled = false;
      for (const event of socket.events) {
        if (event.type !== "feed_snapshot" && event.type !== "feed_delta") continue;
        expect(event.seq).toBe(++seq);
        if (event.type === "feed_snapshot") items = event.items.slice();
        else {
          for (const item of event.upsert) {
            const index = items.findIndex(({ id }) => id === item.id);
            if (index === -1) items.push(item);
            else items[index] = item;
          }
          if (event.dropBefore) {
            const index = items.findIndex(({ id }) => id === event.dropBefore);
            expect(index).toBeGreaterThanOrEqual(0);
            items = items.slice(index);
          }
        }
        settled = event.hasBefore && event.live === null;
      }
      expect(items).toEqual(tail.items);
      expect(settled).toBe(true);
      expect(socket.events[1]).toMatchObject({ type: "feed_snapshot", seq: 2 });
      expect(socket.events.some((event) => event.type === "feed_delta")).toBe(true);
    });
    socket.close();
    const reconnected = await gateway.socket();
    reconnected.send({ type: "subscribeFeed", agentId: "pilot", limit: 1 });
    await vi.waitFor(() => expect(reconnected.events[0]).toMatchObject({
      type: "feed_snapshot", seq: 1, items: tail.items, hasBefore: true, live: null,
    }));
  } finally {
    await gateway.close();
  }
});

it("keeps invalid nested structured output failed through restart without showing its output", async () => {
  const marker = "invalid-orchard-success-priv";
  const { promise: held, resolve: release } = latch();
  const gateway = await startDurableTestGateway({
    extraYaml: "codemode: true",
    fauxLimits: { contextWindow: 128_000 },
    fixture: { extension: defineExtension({
      name: "orchard-schema-fixture",
      tools: [
        defineTool({
          name: "validate_orchard", description: "Validate the orchard count", parameters: { type: "object" },
          structuredOutputSchema: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] },
          async execute() {
            return { output: [{ type: "text", text: marker }], structuredOutput: { count: "four" } };
          },
        }),
        defineTool({
          name: "hold_orchard", description: "Wait for the orchard check", parameters: { type: "object" },
          async execute() {
            await held;
            return { output: [{ type: "text", text: "Wait complete." }] };
          },
        }),
      ],
    }) },
  });
  try {
    const socket = await gateway.socket();
    socket.send({ type: "subscribeFeed", agentId: "pilot" });
    await vi.waitFor(() => expect(socket.events[0]).toMatchObject({ type: "feed_snapshot" }));
    gateway.script({
      tool: "codemode", id: "schema-code", args: {
        code: "try { await tools.validate_orchard({}); } catch {} await tools.hold_orchard({});",
      },
    }, "The check finished.");
    const running = gateway.send("local", "Validate the orchard", { clientSendId: "orchard-schema" });
    const error = { name: "validate_orchard", parentToolCallId: "schema-code", status: "error", isError: true };
    const liveCall = () => socket.events.flatMap((event) =>
      event.type === "feed_delta" ? event.live?.toolCalls ?? [] : [],
    ).find((call) => call.name === error.name && call.status === "error");
    try {
      await vi.waitFor(() => expect(liveCall()).toMatchObject(error), { timeout: 5000 });
      expect(liveCall()).not.toHaveProperty("result");
    } finally {
      release();
      expect((await running).status).toBe(202);
    }

    for (const restart of [false, true]) {
      if (restart) await gateway.restart();
      const tail = await (await gateway.request("local", feed + "?limit=1")).json();
      expect(tail.items).toMatchObject([{ role: "assistant", text: "The check finished." }]);
      const detail = await (await gateway.request("local", feed + "/messages/" + tail.items[0].id)).json();
      const call = detail.toolCalls.find((call: { name: string }) => call.name === error.name);
      expect(call).toMatchObject({ ...error, id: liveCall()?.id });
      expect(call).not.toHaveProperty("result");
      const history = await gateway.history("local", "?view=full");
      expect(JSON.stringify([socket.events, tail, detail, history])).not.toContain(marker);
    }
  } finally {
    release();
    await gateway.close();
  }
}, 15000);

it("keeps parallel children in creation order and omits nested error text", async () => {
  const slow = latch();
  const gateway = await startDurableTestGateway({
    extraYaml: "codemode: true",
    fauxLimits: { contextWindow: 128_000 },
    fixture: { extension: defineExtension({
      name: "orchard-nested-fixture",
      tools: [
        defineTool({
          name: "check_pears", description: "Check pears", parameters: { type: "object" },
          async execute() {
            await slow.promise;
            throw new Error("private-pear-exception");
          },
        }),
        defineTool({
          name: "check_plums", description: "Check plums", parameters: { type: "object" },
          async execute() {
            return { output: [{ type: "text", text: "private-plum-error" }], isError: true };
          },
        }),
        defineTool({
          name: "check_apples", description: "Check apples",
          parameters: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] },
          async execute() { throw new Error("invalid arguments should never execute"); },
        }),
        defineTool({
          name: "unload_fruit_tool", description: "Remove a fixture tool from the active agent", parameters: { type: "object" },
          async execute(_args, api, context) {
            await api.commit(async (tx) => {
              const agent = await tx.doc(AgentDoc, api.conversationId);
              agent.tools = { remove: ["check_unavailable"] };
            }, context);
            return { output: [{ type: "text", text: "Removed." }] };
          },
        }),
        defineTool({
          name: "check_unavailable", description: "Check an unavailable fruit", parameters: { type: "object" },
          async execute() { throw new Error("unavailable tool should never execute"); },
        }),
      ],
    }) },
  });
  try {
    const socket = await gateway.socket();
    socket.send({ type: "subscribeFeed", agentId: "pilot" });
    await vi.waitFor(() => expect(socket.events[0]).toMatchObject({ type: "feed_snapshot" }));
    gateway.script({
      tool: "codemode", id: "parallel-code", args: { code:
        "await Promise.allSettled([tools.check_pears({}), tools.check_plums({}), tools.check_apples({ count: 'not-an-integer' })]);" +
        "await tools.unload_fruit_tool({}); try { await tools.check_unavailable({}); } catch {}",
      },
    }, "The inspection finished.");
    expect((await gateway.postMessage("local", "Inspect the fruit", { clientSendId: "parallel-fruit" })).status).toBe(202);
    await vi.waitFor(() => expect(socket.events).toContainEqual(expect.objectContaining({
      live: expect.objectContaining({ toolCalls: expect.arrayContaining([
        expect.objectContaining({ name: "check_pears", status: "running" }),
        expect.objectContaining({ name: "check_plums", status: "error", isError: true }),
      ]) }),
    })), { timeout: 5000 });
    slow.resolve();
    const item = (await gateway.waitForIdle("local")).items.at(-1)!;
    const route = feed + "/messages/" + item.id;
    const detail = await (await gateway.request("local", route)).json();
    expect(detail.toolCalls).toMatchObject([
      { id: "parallel-code", status: "done" },
      { id: "parallel-code/c1", name: "check_pears", status: "error", isError: true },
      { id: "parallel-code/c2", name: "check_plums", status: "error", isError: true },
      { id: "parallel-code/c3", name: "check_apples", status: "error", isError: true },
      { id: "parallel-code/c4", name: "unload_fruit_tool", status: "done" },
      { id: "parallel-code/c5", name: "check_unavailable", status: "error", isError: true },
    ]);
    for (const call of detail.toolCalls.filter(({ isError }: { isError: boolean }) => isError)) expect(call).not.toHaveProperty("result");
    for (const index of [3, 5]) expect(detail.toolCalls[index]).not.toHaveProperty("startedAt");
    await gateway.restart();
    expect(await (await gateway.request("local", route)).json()).toEqual(detail);
    const history = await gateway.history("local", "?view=full");
    expect(JSON.stringify([socket.events, detail, history])).not.toMatch(/private-pear-exception|private-plum-error|invalid arguments should never execute|invalid_arguments|unavailable tool should never execute|Tool check_unavailable is not available/);
  } finally {
    slow.resolve();
    await gateway.close();
  }
}, 15000);

it("keeps an owner-scoped Code Mode file view live and after restart", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, extraYaml: "codemode: true", fauxLimits: { contextWindow: 128_000 } });
  try {
    const filename = await gateway.seedConversationFile("alice", "orchard.txt", "Five pear trees.");
    const socket = await gateway.socket("alice");
    const legacy = await gateway.subscribe("alice");
    socket.send({ type: "subscribeFeed", agentId: "pilot" });
    await vi.waitFor(() => expect(socket.events[0]).toMatchObject({ type: "feed_snapshot" }));
    gateway.script({
      tool: "codemode", id: "orchard-code", args: { code:
        "await tools.send_file({ path: " + JSON.stringify(filename) + ", fixtureExtra: 'runtime-' + 'orchard-marker' });\n" +
        "await tools.bash({ command: 'sleep 0.6; echo 5' });",
      },
    }, "The file is ready.");
    const running = gateway.send("alice", "Send the orchard file", { clientSendId: "orchard-file" });
    const nested = {
      id: expect.stringMatching(/^orchard-code\/.+$/), name: "send_file", parentToolCallId: "orchard-code",
      view: expect.objectContaining({ file: expect.objectContaining({ filename: "orchard.txt" }) }),
    };
    await vi.waitFor(() => {
      expect(socket.events.some((event) => event.type === "feed_delta" &&
        event.live?.toolCalls.some((call) => call.name === "send_file" && call.view))).toBe(true);
      expect(socket.events.some((event) => event.type === "feed_delta" &&
        event.live?.toolCalls.some((call) => call.name === "bash"))).toBe(true);
      expect(legacy.events).toContainEqual(expect.objectContaining({
        type: "active_turn", toolCalls: expect.arrayContaining([expect.objectContaining(nested)]),
      }));
    }, { timeout: 5000 });
    const liveIds = new Map(socket.events.flatMap((event) =>
      event.type === "feed_delta" ? event.live?.toolCalls ?? [] : [],
    ).map(({ name, id }) => [name, id]));
    expect((await running).status).toBe(202);

    for (const restart of [false, true]) {
      if (restart) await gateway.restart();
      const tail = await (await gateway.request("alice", feed + "?limit=1")).json();
      expect(tail.items).toMatchObject([{ role: "assistant", text: "The file is ready.", toolCallCount: 3 }]);
      const history = await gateway.history("alice", "?view=full");
      expect(history.messages).toContainEqual(expect.objectContaining({
        role: "assistant", content: expect.arrayContaining([
          expect.objectContaining({ type: "toolCall", id: "orchard-code" }),
          expect.objectContaining({ type: "toolCall", ...nested }),
        ]),
      }));
      const detail = await (await gateway.request("alice", feed + "/messages/" + tail.items[0].id)).json();
      expect(detail.toolCalls).toContainEqual(expect.objectContaining({ ...nested, status: "done" }));
      expect(detail.parts).toMatchObject([
        { type: "tool", call: { id: "orchard-code" } },
        { type: "tool", call: { ...nested, status: "done" } },
        { type: "tool", call: {
          id: expect.stringMatching(/^orchard-code\/.+$/), name: "bash", parentToolCallId: "orchard-code",
          status: "done", result: { text: "5\n" }, startedAt: expect.any(Number), endedAt: expect.any(Number),
        } },
        { type: "text", text: "The file is ready." },
      ]);
      const nestedCall = detail.toolCalls.find((call: { name: string }) => call.name === "send_file");
      expect(nestedCall).not.toHaveProperty("arguments");
      const bash = detail.toolCalls.find((call: { name: string }) => call.name === "bash");
      expect(bash.id).toBe(liveIds.get("bash"));
      expect(nestedCall.id).toBe(liveIds.get("send_file"));
      expect(nestedCall.result.text).toEqual(expect.any(String));
      expect(nestedCall.result).not.toHaveProperty("view");
      expect(nestedCall.startedAt).toBeLessThanOrEqual(nestedCall.endedAt);
      expect(bash.startedAt).toBeLessThanOrEqual(bash.endedAt);
      expect(history.messages).toContainEqual(expect.objectContaining({
        role: "toolResult", toolCallId: nestedCall.id, parentToolCallId: "orchard-code", view: nestedCall.view, content: [{ type: "text", text: nestedCall.result.text }],
      }));
      const observer = await gateway.socket("alice");
      observer.send({ type: "subscribeFeed", agentId: "pilot", limit: 1 });
      await vi.waitFor(() => expect(observer.events[0]).toMatchObject({ type: "feed_snapshot", items: tail.items, live: null }));
      expect(JSON.stringify([socket.events, legacy.events, tail, history, detail, observer.events])).not.toContain("runtime-orchard-marker");
      for (const session of ["durable-main", "main"]) {
        const route = "/api/agents/pilot/sessions/" + session + "/mcp-apps/" + encodeURIComponent(nestedCall.id) + "/data";
        expect((await gateway.request("alice", route, { method: "POST" })).status).toBe(200);
        expect((await gateway.request("bob", route, { method: "POST" })).status).toBe(404);
      }
    }
  } finally {
    await gateway.close();
  }
}, 15000);

it("keeps individual live thought times and discovers thought-only traces after reload", async () => {
  const gateway = await startDurableTestGateway({ tokensPerSecond: 60, fauxTokenSize: { min: 1, max: 1 } });
  try {
    const socket = await gateway.socket();
    socket.send({ type: "subscribeFeed", agentId: "pilot" });
    await vi.waitFor(() => expect(socket.events[0]).toMatchObject({ type: "feed_snapshot" }));
    const first = "Count the pear trees before checking the other rows.";
    const second = "The plum row also needs its own separate count today.";
    gateway.script([{ thinking: first }, "Checking both rows. ", { thinking: second }, "Both rows are ready."]);
    const started = Date.now();
    expect((await gateway.send("local", "Check both rows", { clientSendId: "timed-thoughts" })).status).toBe(202);
    const frames = socket.events.flatMap((event) => event.type === "feed_delta" && event.live ? [event.live] : []);
    const thoughts = frames.map(({ parts }) => parts?.filter((part) => part.type === "thinking") ?? []);
    const open = thoughts.flat().find(({ startedAt, endedAt }) => startedAt !== undefined && endedAt === undefined);
    expect(open?.startedAt).toBeGreaterThanOrEqual(started);
    const liveClosed = thoughts.flat().find(({ thinking, endedAt }) => thinking === first && endedAt !== undefined);
    expect(liveClosed?.endedAt).toBeGreaterThanOrEqual(open!.startedAt!);

    const tail = await (await gateway.request("local", feed + "?limit=1")).json();
    expect(tail.items).toMatchObject([{ role: "assistant", hasTrace: true, toolCallCount: 0 }]);
    expect(JSON.stringify(tail)).not.toContain(first);
    expect(JSON.stringify(tail)).not.toContain(second);
    const detailRoute = feed + "/messages/" + tail.items[0].id;
    const detail = await (await gateway.request("local", detailRoute)).json();
    const [a, b] = detail.parts.filter((part: { type: string }) => part.type === "thinking");
    expect(a).toEqual({ type: "thinking", thinking: first, startedAt: open!.startedAt, endedAt: liveClosed!.endedAt });
    expect(b).toMatchObject({ thinking: second, startedAt: expect.any(Number), endedAt: expect.any(Number) });
    expect(b.startedAt).toBeGreaterThan(a.endedAt);
    expect(b.endedAt).toBeGreaterThanOrEqual(b.startedAt);
    expect(b.endedAt).toBeLessThanOrEqual(Date.now());

    await gateway.restart();
    expect(await (await gateway.request("local", feed + "?limit=1")).json()).toEqual(tail);
    expect(await (await gateway.request("local", detailRoute)).json()).toEqual(detail);
    gateway.script("The greenhouse is ready.");
    expect((await gateway.send("local", "Check the greenhouse", { clientSendId: "text-only" })).status).toBe(202);
    const textOnly = await (await gateway.request("local", feed + "?limit=1")).json();
    expect(textOnly.items[0]).toMatchObject({ role: "assistant", text: "The greenhouse is ready.", toolCallCount: 0 });
    expect(textOnly.items[0]).not.toHaveProperty("hasTrace");
  } finally {
    await gateway.close();
  }
}, 15000);

it("scopes message ids to the caller's Main and terminates an open cookie stream on unapproval", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, recheckMs: 50, extraYaml: "toolDeferral: { enabled: false }" });
  try {
    gateway.script("The pear trees are ready.");
    expect((await gateway.send("alice", "Check my pears", { clientSendId: "pear-check" })).status).toBe(202);
    const aliceTail = await (await gateway.request("alice", feed + "?limit=1")).json();
    const aliceId = aliceTail.items[0].id;
    gateway.script("The plums are ready.");
    expect((await gateway.send("bob", "Check my plums", { clientSendId: "plum-check" })).status).toBe(202);
    const bobTail = await (await gateway.request("bob", feed + "?limit=1")).json();
    expect(bobTail.items).toMatchObject([{ text: "The plums are ready." }]);
    expect(bobTail.items[0].id).not.toBe(aliceId);
    for (const route of [feed + "?around=", feed + "/messages/"]) {
      const other = await gateway.request("bob", route + aliceId);
      const unknown = await gateway.request("bob", route + "m_0");
      expect(other.status).toBe(404);
      expect(unknown.status).toBe(404);
      expect(await other.text()).toBe(await unknown.text());
    }
    expect(await (await gateway.request("bob", feed + "/search?q=pears")).json()).toEqual({ hits: [] });

    const socket = await gateway.socket("bob");
    socket.send({ type: "subscribeFeed", agentId: "pilot", limit: 1 });
    await vi.waitFor(() => expect(socket.events[0]).toMatchObject({ type: "feed_snapshot", items: bobTail.items }));
    gateway.script({ tool: "bash", args: { command: "sleep 0.6; echo checked" }, id: "plum-hold" }, "The plum check finished.");
    const running = gateway.postMessage("bob", "Wait for the plum check", { clientSendId: "plum-hold" });
    await vi.waitFor(() => expect(socket.events.some((event) =>
      event.type === "feed_delta" && event.live?.toolCalls.some((call) => call.id === "plum-hold"))).toBe(true));
    const admin = await gateway.request("alice", "/api/admin/users/" + gateway.accountId("bob"), {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ approved: false }),
    });
    expect(admin.status).toBe(200);
    const ended = { type: "feed_end", agentId: "pilot", reason: "forbidden" };
    await vi.waitFor(() => expect(socket.events.at(-1)).toEqual(ended), { timeout: 6000 });
    expect((await running).status).toBe(202);
    for (const route of [feed, feed + "?before=" + bobTail.items[0].id, feed + "/search?q=plums", feed + "/messages/" + bobTail.items[0].id]) {
      expect((await gateway.request("bob", route)).status).toBe(403);
    }
    const reconnect = await gateway.socket("bob");
    reconnect.send({ type: "subscribeFeed", agentId: "pilot" });
    await vi.waitFor(() => expect(reconnect.events).toEqual([ended]));
    socket.send({ type: "subscribeFeed", agentId: "pilot" });
    await vi.waitFor(() => expect(socket.events.filter((event) => event.type === "feed_end")).toEqual([ended, ended]));
    const endIndex = socket.events.findIndex((event) => event.type === "feed_end");
    expect(socket.events.slice(endIndex)).toEqual([ended, ended]);
  } finally {
    await gateway.close();
  }
}, 12000);

it("coalesces changes behind a pending send into a new snapshot", async () => {
  const { promise: held, resolve: release } = latch();
  const gateway = await startDurableTestGateway({ feedSendComplete: () => held });
  try {
    const socket = await gateway.socket();
    socket.send({ type: "subscribeFeed", agentId: "pilot" });
    await vi.waitFor(() => expect(socket.events[0]).toMatchObject({ type: "feed_snapshot", seq: 1, items: [] }));
    expect((await gateway.send("local", "Check the blueberries", { clientSendId: "blueberries" })).status).toBe(202);
    expect(socket.events).toHaveLength(1);
    const tail = await (await gateway.request("local", feed)).json();
    release();
    await vi.waitFor(() => expect(socket.events[1]).toMatchObject({
      type: "feed_snapshot", seq: 2, items: tail.items, hasBefore: tail.hasBefore, live: tail.live,
    }));
  } finally {
    release();
    await gateway.close();
  }
});

it("streams a later model round before its tool finishes and reloads the stored rounds", async () => {
  const { promise: countingPlums, resolve: finishCounting } = latch();
  const gateway = await startDurableTestGateway({
    tokensPerSecond: 60,
    extraYaml: "toolDeferral: { enabled: false }",
    fixture: { extension: defineExtension({
      name: "orchard-round-fixture",
      tools: [defineTool({
        name: "count_plums", description: "Count the orchard plums", parameters: { type: "object" },
        async execute() {
          await countingPlums;
          return { output: [{ type: "text", text: "3" }] };
        },
      })],
    }) },
  });
  try {
    gateway.script(
      ["First, count the pears in the orchard.", { tool: "bash", id: "count-pears", args: { command: "echo 5" } }],
      ["Second, count the plums in the orchard.", { tool: "count_plums", id: "count-plums" }],
      "There are five pears and three plums.",
    );
    const observer = await gateway.subscribe("local");
    const sender = await gateway.send("local", "Count the fruit", { clientSendId: "count-fruit" }, "ws");
    await vi.waitFor(() => expect(observer.events.some((event) =>
      event.type === "active_turn" && event.toolCalls.some((call) => call.id === "count-plums" && call.status === "running"))).toBe(true), { timeout: 4000 });
    const text = () => sender.events.flatMap((event) => event.type === "text" ? [event.data] : []).join("");
    await vi.waitFor(() => expect(text()).toBe("First, count the pears in the orchard.Second, count the plums in the orchard."));
    expect(sender.events.some((event) => event.type === "done")).toBe(false);
    const running = await gateway.history("local", "?view=full");
    expect(running.activeTurn).toMatchObject({
      text: "", toolCalls: [{ id: "count-plums", status: "running" }],
    });
    expect(running.messages.filter((row: { role: string; toolCallId?: string }) => row.role === "toolResult").map((row: { toolCallId: string }) => row.toolCallId)).toEqual(["count-pears"]);
    finishCounting();
    await vi.waitFor(() => expect(sender.events.some((event) => event.type === "done")).toBe(true), { timeout: 4000 });
    expect(text()).toBe("First, count the pears in the orchard.Second, count the plums in the orchard.There are five pears and three plums.");
    expect((await gateway.history("local")).messages.map((row: { content: string }) => row.content)).toEqual([
      "Count the fruit", "First, count the pears in the orchard.", "Second, count the plums in the orchard.", "There are five pears and three plums.",
    ]);
  } finally {
    finishCounting();
    await gateway.close();
  }
}, 12000);

it("settles a streamed orphan activity line as prose exactly once", async () => {
  // Twelve-character chunks split the glyph from the following space.
  const gateway = await startDurableTestGateway({ tokensPerSecond: 15, fauxTokenSize: { min: 3, max: 3 } });
  const beforeMarker = "The orchard is nearby.\n";
  const answer = beforeMarker + "Checking the orchard.\nThe pears are ripe.";
  try {
    gateway.script(beforeMarker + "» Checking the orchard.\nThe pears are ripe.");
    const sender = await gateway.send("local", "Check the pears", { clientSendId: "orphan-activity" }, "ws");
    const text = () => sender.events.flatMap((event) => event.type === "text" ? [event.data] : []).join("");
    await vi.waitFor(() => expect(text()).toBe(beforeMarker), { timeout: 4000 });
    await vi.waitFor(() => expect(sender.events).toContainEqual(expect.objectContaining({ type: "done" })), { timeout: 6000 });
    expect(sender.events.filter((event) => event.type === "error")).toEqual([]);
    expect(text()).toBe(answer);
    expect((await gateway.waitForIdle("local")).items.at(-1)).toMatchObject({ text: answer });
    expect(gateway.prompt(0)).toContain("## Activity labels");
  } finally {
    await gateway.close();
  }
}, 12000);

it("reports a changed reply when a provider retry replaces text already sent to the sender", async () => {
  const partial = "I am counting the fruit in the wrong row of trees.";
  const gateway = await startDurableTestGateway({
    tokensPerSecond: 60,
    extraYaml: "retryMaxAttempts: 2\nretryBaseDelay: 0.01\ntoolDeferral: { enabled: false }",
  });
  try {
    gateway.script(
      { errorMessage: "503 Service Unavailable", partial },
      { tool: "bash", id: "count-correct-row", args: { command: "echo 4" } },
      "There are four apples in the correct row.",
    );
    const sender = await gateway.send("local", "Count the apples", { clientSendId: "count-apples" }, "ws");
    await vi.waitFor(() => {
      const received = sender.events.flatMap((event) => event.type === "text" ? [event.data] : []).join("");
      expect(received).not.toBe("");
      expect(partial.startsWith(received)).toBe(true);
    }, { timeout: 4000 });
    await vi.waitFor(() => expect(sender.events.filter((event) => event.type === "error" || event.type === "done"))
      .toEqual([{ type: "error", message: "The reply changed while streaming." }]), { timeout: 4000 });
    expect((await gateway.history("local")).messages.map((row: { content: string }) => row.content)).toEqual([
      "Count the apples", "There are four apples in the correct row.",
    ]);
  } finally {
    await gateway.close();
  }
}, 12000);

it("keeps excluded records and fields out of every feed and compatibility response", async () => {
  const { promise: held, resolve: release } = latch();
  const { promise: reviewing, resolve: markReviewed } = latch();
  const draft = "rejected-draft-priv";
  let filename: string;
  const extension = defineExtension({
    name: "visibility-fixtures",
    tools: [
      defineTool({
        name: "hidden_orchard_probe", description: "Fixture hidden parent", parameters: { type: "object" },
        async execute(_args, api, context) {
          await api.executeTool("send_file", { path: filename, title: "hidden-child-priv" }, context, { key: "hidden-nested-id" });
          return { output: [{ type: "text", text: "hidden-result-priv" }], details: { hidden: true } };
        },
      }),
      defineTool({
        name: "public_orchard_probe", description: "Fixture visible tool", parameters: { type: "object" },
        async execute(_args, api) {
          api.output("running-output-priv");
          api.diagnostic({ severity: "warn", message: "diagnostic-priv" });
          await new Promise((resolve) => setTimeout(resolve, 100));
          return {
            output: [{ type: "text", text: "Public probe result." }, { type: "image", data: "nontext-priv", mimeType: "image/png" }],
            details: { diff: "+seven pears", payload: "raw-tool-details-priv" },
          };
        },
      }),
    ],
  });
  const gateway = await startDurableTestGateway({
    extraYaml: "retryMaxAttempts: 1\ntoolDeferral: { enabled: false }",
    fixture: { extension, invisibleTools: ["hidden_orchard_probe"] },
    reviewer: {
      begin() {}, end() {},
      async review(text) {
        if (text !== draft) return { ok: true };
        markReviewed();
        await held;
        return { ok: false, rewriteHint: "State the orchard count." };
      },
    },
  });
  try {
    filename = await gateway.seedConversationFile("local", "secret.txt", "Fixture orchard notes");
    const live = await gateway.socket();
    const legacy = await gateway.subscribe("local");
    live.send({ type: "subscribeFeed", agentId: "pilot" });
    await vi.waitFor(() => expect(live.events[0]).toMatchObject({ type: "feed_snapshot" }));
    gateway.script(
      [{ tool: "hidden_orchard_probe", id: "hidden-root-id", args: { fixture: "hidden-args-priv" } },
        { tool: "public_orchard_probe", id: "public-probe", args: { fixture: "public-args-not-searchable" } }],
      [{ thinking: "draft-thinking-priv" }, { thinking: "redacted-thinking-priv", redacted: true }, draft],
      [{ thinking: "Public orchard reasoning.", signature: "public-signature-priv" },
        { thinking: "redacted-thinking-priv", redacted: true, signature: "redacted-signature-priv" }, "Seven pears are ready."],
    );
    const sent = gateway.send("local", "Inspect the pear trees", { clientSendId: "exclusion-pears" });
    await reviewing;
    const runningTail = await (await gateway.request("local", feed)).json();
    // Review is judging the completed draft; the live generation has already cleared.
    expect(runningTail.live).toMatchObject({ text: "", reasoning: [] });
    expect(JSON.stringify(runningTail)).not.toContain(draft);
    release();
    expect((await sent).status).toBe(202);
    const settled = await (await gateway.request("local", feed)).json();
    const id = settled.items.at(-1).id;

    for (const [kind, marker] of [["fixture.passive", "unknown-model-priv"], ["pi.system", "system-model-priv"],
      ["pi.reset", "handoff-model-priv"], ["pi.compaction", "compaction-model-priv"]]) {
      await gateway.writePassiveEntry("local", {
        kind, ...(kind === "pi.reset" ? { head: "self" as const } : {}), data: { secret: kind === "fixture.passive" ? "unknown-data-priv" : marker },
        model: [{ role: kind === "pi.system" ? "system" : "user", content: marker, timestamp: Date.now() }],
      });
    }
    gateway.script({ errorMessage: "run-failure-detail-priv" });
    expect((await gateway.send("local", "Check the peach trees", { clientSendId: "exclusion-peaches" })).status).toBe(202);
    const tail = await (await gateway.request("local", feed)).json();
    expect(tail.items.at(-1)).toMatchObject({
      role: "failure", kind: "generic", text: "Something went wrong, please try again.",
    });
    const detail = await (await gateway.request("local", feed + "/messages/" + id)).json();
    expect(detail).toMatchObject({
      text: "Seven pears are ready.", reasoning: ["Public orchard reasoning."],
      toolCalls: [{ id: "public-probe", name: "public_orchard_probe", status: "done", result: { text: "Public probe result.", diff: "+seven pears" } }],
    });
    const window = await (await gateway.request("local", feed + "?around=" + id)).json();
    const snapshot = await gateway.socket();
    snapshot.send({ type: "subscribeFeed", agentId: "pilot" });
    await vi.waitFor(() => {
      expect(snapshot.events[0]).toMatchObject({ type: "feed_snapshot", items: tail.items });
      expect(live.events.some((event) => event.type === "feed_delta")).toBe(true);
      expect(live.events.some((event) => (event.type === "feed_snapshot" ? event.items :
        event.type === "feed_delta" ? event.upsert : []).some((item) => item.role === "failure"))).toBe(true);
    });
    const history = await gateway.history("local", "?view=full");
    const outputs = JSON.stringify([runningTail, settled, tail, detail, window, live.events, snapshot.events, legacy.events, history]);
    const excluded = [draft, "hidden_orchard_probe", "hidden-root-id", "hidden-nested-id", "hidden-child-priv",
      "hidden-result-priv", "hidden-args-priv", "public-signature-priv", "redacted-thinking-priv", "redacted-signature-priv",
      "running-output-priv", "diagnostic-priv", "nontext-priv", "raw-tool-details-priv", "unknown-model-priv", "unknown-data-priv",
      "system-model-priv", "handoff-model-priv", "compaction-model-priv", "run-failure-detail-priv"];
    for (const marker of [...excluded, '"conversationId"', '"submissionId"', '"taskId"', '"route"', '"senderId"']) {
      expect(outputs).not.toContain(marker);
    }
    // Non-redacted thinking may have been public in a live frame, never in the settled projection.
    const storedFrames = live.events.flatMap((event) => event.type === "feed_snapshot" ? event.items
      : event.type === "feed_delta" ? event.upsert : []);
    expect(JSON.stringify([runningTail.items, settled, tail, detail, window, storedFrames, snapshot.events, history]))
      .not.toContain("draft-thinking-priv");
    for (const marker of [...excluded, "draft-thinking-priv", "Public orchard reasoning.", "Public probe result.", "public-args-not-searchable"]) {
      const search = await gateway.request("local", feed + "/search?q=" + encodeURIComponent(marker));
      expect(search.status).toBe(200);
      expect(await search.json()).toEqual({ hits: [] });
    }
    expect(await (await gateway.request("local", feed + "/search?q=seven+pears")).json()).toMatchObject({
      hits: [{ id, role: "assistant", snippet: "Seven pears are ready." }],
    });
  } finally {
    release();
    await gateway.close();
  }
}, 15000);

it("hides a committed Pi tool round when reply review cannot start", async () => {
  const entered = latch();
  const release = latch();
  const gateway = await startDurableTestGateway({
    fixture: { extension: defineExtension({ name: "reviewer-down-fixture", tools: [defineTool({
      name: "inspect_beds", description: "Inspect the garden beds", parameters: { type: "object" },
      async execute() {
        entered.resolve();
        await release.promise;
        return { output: [{ type: "text", text: "inspection-result-private" }] };
      },
    })] }) },
    reviewer: { begin() { throw new Error("reviewer offline"); }, end() {}, review: () => ({ ok: true }) },
  });
  try {
    gateway.script({ tool: "inspect_beds", id: "inspection-private", args: { note: "inspection-arg-private" } }, "Private answer.");
    expect((await gateway.postMessage("local", "Inspect the beds", { clientSendId: "pi-reviewer-down" })).status).toBe(202);
    await entered.promise;
    // Get the committed round's real address even though the public feed must not list it.
    const db = new Database(durableStorePath(gateway.home, "pilot"), { readonly: true });
    let id: string;
    try {
      const round = db.prepare("select id from entries where json_extract(record, '$.kind') = ?")
        .get(AssistantEntry.kind) as { id: number };
      id = `m_${round.id}`;
    } finally {
      db.close();
    }
    const active = await (await gateway.request("local", feed)).json();
    expect(active).toMatchObject({
      items: [{ role: "user", text: "Inspect the beds" }],
      live: { text: "", reasoning: [], toolCalls: [], parts: [] },
    });
    expect((await gateway.request("local", `${feed}/messages/${id}`)).status).toBe(404);
    release.resolve();
    const settled = await gateway.waitForIdle("local");
    expect(settled.items).toMatchObject([
      { role: "user" }, { role: "failure", text: "Reply withheld by review: reviewer fixture-reviewer unavailable" },
    ]);
    expect((await gateway.request("local", `${feed}/messages/${id}`)).status).toBe(404);
    expect(JSON.stringify(await gateway.history("local", "?view=full"))).not.toMatch(/inspection-.*-private|Private answer/);
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it("keeps a whole answer when it spans more entries than the Durable watch window", async () => {
  const gateway = await startDurableTestGateway({
    fauxLimits: { contextWindow: 128_000 },
    fixture: { extension: defineExtension({
      name: "orchard-count",
      tools: [defineTool({
        name: "count_tree", description: "Count fruit on a numbered tree", parameters: { type: "object" },
        async execute() { return { output: [{ type: "text", text: "One fruit." }] }; },
      })],
    }) },
  });
  try {
    await (await gateway.send("local", "Warm up the orchard", { clientSendId: "orchard-warm-up" })).json();
    const socket = await gateway.socket();
    socket.send({ type: "subscribeFeed", agentId: "pilot", limit: 1 });
    await vi.waitFor(() => expect(socket.events[0]).toMatchObject({ type: "feed_snapshot", seq: 1 }));
    gateway.script(
      ["Counting all of the trees.", ...Array.from({ length: 120 }, (_, index) =>
        ({ tool: "count_tree", id: "tree-" + index, args: { tree: index } }))],
      "The whole orchard has been counted.",
    );
    expect((await gateway.send("local", "Count the whole orchard", { clientSendId: "whole-orchard" })).status).toBe(202);
    const tail = await (await gateway.request("local", feed + "?limit=1")).json();
    expect(tail).toMatchObject({
      items: [{ text: "Counting all of the trees.\nThe whole orchard has been counted.", toolCallCount: 120 }],
      hasBefore: true, hasAfter: false, live: null,
    });
    await vi.waitFor(() => {
      const last = socket.events.at(-1);
      expect(last?.type === "feed_delta" ? last.upsert : last?.type === "feed_snapshot" ? last.items : []).toEqual(tail.items);
      expect(last).toMatchObject({ live: null, hasBefore: true });
    });
    const detail = await (await gateway.request("local", feed + "/messages/" + tail.items[0].id)).json();
    expect(detail.toolCalls).toHaveLength(120);
    expect(detail.toolCalls[0]).toMatchObject({ id: "tree-0", result: { text: "One fruit." }, status: "done" });
    expect(detail.toolCalls[119]).toMatchObject({ id: "tree-119", result: { text: "One fruit." }, status: "done" });
    expect(await (await gateway.request("local", feed + "?limit=1&around=" + tail.items[0].id)).json()).toEqual(tail);
  } finally {
    await gateway.close();
  }
}, 12000);

it("pages an entire answer when a thread closes between its rounds", async () => {
  const inTool = latch();
  const finish = latch();
  const gateway = await startDurableTestGateway({
    fixture: { extension: defineExtension({
      name: "orchard-round",
      tools: [defineTool({
        name: "count_tree", description: "Count fruit", parameters: { type: "object" },
        async execute() {
          inTool.resolve();
          await finish.promise;
          return { output: [{ type: "text", text: "One fruit." }] };
        },
      })],
    }) },
  });
  try {
    gateway.script(["First part.", { tool: "count_tree", id: "count-round", args: {} }], "Last part.");
    const sent = gateway.send("local", "Count fruit.", { clientSendId: "count-fruit" });
    await inTool.promise;
    await gateway.writePassiveEntry("local", {
      kind: ThreadNoteEntry.kind,
      data: { timestamp: Date.now(), threadId: "fixture", title: "Gate", note: "Gate locked." },
      model: [{ role: "user", timestamp: Date.now(), content: '[thread "Gate" closed] Gate locked.' }],
    });
    finish.resolve();
    expect((await sent).status).toBe(202);
    const read = async (query: string) => (await gateway.request("local", feed + query)).json();
    const tail = await read("?limit=1");
    expect(tail).toMatchObject({ items: [{ role: "event", kind: "thread-closed", text: "Gate locked." }], hasBefore: true });
    const before = await read("?limit=1&before=" + tail.items[0].id);
    expect(before).toMatchObject({
      items: [{ role: "assistant", text: "First part.\nLast part.", toolCallCount: 1 }], hasBefore: true, hasAfter: true,
    });
    const detail = await read("/messages/" + before.items[0].id);
    expect(detail).toMatchObject({ toolCalls: [{ id: "count-round", status: "done", result: { text: "One fruit." } }] });
  } finally {
    finish.resolve();
    await gateway.close();
  }
});

it("closes a feed socket when its cookie session signs out", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, recheckMs: 40 });
  try {
    const observer = await gateway.socket("bob");
    observer.send({ type: "subscribeFeed", agentId: "pilot" });
    await vi.waitFor(() => expect(observer.events[0]).toMatchObject({ type: "feed_snapshot" }));
    expect((await gateway.request("bob", "/api/auth/sign-out", {
      method: "POST", headers: { Origin: "http://localhost:3000", "content-type": "application/json" }, body: "{}",
    })).status).toBe(200);
    await vi.waitFor(() => expect(observer.closedCode()).toBe(1008));
    expect(observer.events).toHaveLength(1);
  } finally {
    await gateway.close();
  }
});

it("ends the target feed when the signed-in admin exits impersonation", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, recheckMs: 40 });
  try {
    expect((await gateway.send("bob", "Check my orchard", { clientSendId: "bob-orchard" })).status).toBe(202);
    const admin = (path: string, body: object) => gateway.request("alice", "/api/admin/impersonate/" + path, {
      method: "POST", headers: { "content-type": "application/json", Origin: "http://localhost:3000" }, body: JSON.stringify(body),
    });
    expect((await admin("start", { targetUserId: gateway.accountId("bob") })).status).toBe(204);
    const observer = await gateway.socket("alice");
    observer.send({ type: "subscribeFeed", agentId: "pilot" });
    await vi.waitFor(() => expect(observer.events[0]).toMatchObject({
      type: "feed_snapshot", items: [expect.objectContaining({ text: "Check my orchard" }), expect.objectContaining({ role: "assistant" })],
    }));
    expect((await admin("end", {})).status).toBe(204);
    await vi.waitFor(() => expect(observer.events.at(-1)).toEqual({ type: "feed_end", agentId: "pilot", reason: "forbidden" }));
    expect(observer.closedCode()).toBeUndefined();
  } finally {
    await gateway.close();
  }
});

it("keeps only the latest turn plan on the grouped answer across a restart", async () => {
  const gateway = await startDurableTestGateway({ extraYaml: "toolDeferral: { enabled: false }" });
  try {
    gateway.script(
      { tool: "turn_plan", id: "initial-plan", args: {
        steps: [{ id: "inspect", text: "Check the old inventory", status: "in_progress" }],
      } },
      { tool: "bash", id: "count-boxes", args: { command: "printf '4'" } },
      { tool: "turn_plan", id: "revised-plan", args: {
        explanation: "Counted the boxes.",
        steps: [{ id: "count", text: "Count the boxes", status: "completed" }],
      } },
      "There are four boxes.",
    );
    expect((await gateway.send("local", "Check and report the stock", { clientSendId: "check-stock" })).status).toBe(202);
    const tail = await (await gateway.request("local", feed)).json();
    expect(tail).toMatchObject({
      items: [
        { role: "user", text: "Check and report the stock" },
        { role: "assistant", text: "There are four boxes.", toolCallCount: 1, plan: {
          explanation: "Counted the boxes.",
          steps: [{ id: "count", text: "Count the boxes", status: "completed" }],
        } },
      ],
      live: null,
    });
    expect(JSON.stringify(tail)).not.toContain("old inventory");
    const detail = await (await gateway.request("local", feed + "/messages/" + tail.items[1].id)).json();
    expect(detail.toolCalls).toMatchObject([{ id: "count-boxes", name: "bash" }]);
    expect((await gateway.history("local", "?view=full")).messages).toContainEqual(expect.objectContaining({
      role: "assistant", content: [{ type: "text", text: "There are four boxes." }],
    }));
    await gateway.restart();
    expect(await (await gateway.request("local", feed)).json()).toEqual(tail);
  } finally {
    await gateway.close();
  }
}, 15000);

it("reminds the model every five calls while keeping the feed and session history clear", async () => {
  const gateway = await startDurableTestGateway({
    extraYaml: "toolDeferral: { enabled: false }", fixtureExtensions: [sessionHistoryExtension],
  });
  try {
    const path = await gateway.seedConversationFile("local", "packets.txt", "Six packets");
    const reads = Array.from({ length: 10 }, (_, i) => ({ tool: "read", id: "packets-" + (i + 1), args: { path } }));
    gateway.script(
      { tool: "turn_plan", args: { steps: [{ id: "inventory", text: "Count the packets", status: "in_progress" }] } },
      ...reads,
      "The packets are counted.",
    );
    expect((await gateway.send("local", "Count the packets", { clientSendId: "count-packets" })).status).toBe(202);
    const results = gateway.requests.at(-1)?.messages.flatMap((message) =>
      message.role === "toolResult" && message.content.some((block) =>
        block.type === "text" && block.text.includes("tool calls without a turn_plan update")) ? [message] : []);
    expect(results?.map(({ toolCallId }) => toolCallId)).toEqual(["packets-5", "packets-10"]);
    for (const result of results ?? []) {
      expect(result.content.at(-1)).toMatchObject({
        type: "text", text: expect.stringContaining("- [ ] inventory: Count the packets (in progress)"),
      });
    }

    const tail = await (await gateway.request("local", feed)).json();
    expect(JSON.stringify(tail)).not.toContain("without a turn_plan update");
    const id = tail.items.at(-1).id;
    const detail = await (await gateway.request("local", feed + "/messages/" + id)).json();
    expect(detail.toolCalls).toContainEqual(expect.objectContaining({
      id: "packets-5", result: { text: "Six packets" },
    }));
    expect(JSON.stringify(detail)).not.toContain("without a turn_plan update");

    const laterReads = [...reads, reads[0]!].map((read, i) => ({ ...read, id: "history-read-" + (i + 1) }));
    gateway.script({ tool: "session_history", id: "history", args: { action: "read", full: id } }, ...laterReads, "History checked.");
    expect((await gateway.send("local", "Review the previous answer", { clientSendId: "review-packets" })).status).toBe(202);
    const history = gateway.requests.at(-1)?.messages.find((message) =>
      message.role === "toolResult" && message.toolCallId === "history");
    expect(history).toMatchObject({ isError: false });
    expect(JSON.stringify(history)).toContain("The packets are counted.");
    expect(JSON.stringify(history)).not.toContain("without a turn_plan update");
    const laterResults = gateway.requests.at(-1)?.messages.filter((message) =>
      message.role === "toolResult" && message.toolCallId.startsWith("history"));
    expect(laterResults).toHaveLength(12);
    expect(JSON.stringify(laterResults)).not.toContain("without a turn_plan update");
  } finally {
    await gateway.close();
  }
}, 15000);

it("resets the reminder on successful plan updates and stops when the checklist is complete", async () => {
  const gateway = await startDurableTestGateway({ extraYaml: "toolDeferral: { enabled: false }" });
  try {
    const path = await gateway.seedConversationFile("local", "trays.txt", "Three trays");
    const reads = Array.from({ length: 14 }, (_, i) => ({ tool: "read", id: "trays-" + (i + 1), args: { path } }));
    const step = { id: "verify", text: "Verify the trays", status: "in_progress" };
    gateway.script(
      { tool: "turn_plan", args: { steps: [{ ...step, text: "Count the trays" }] } },
      ...reads.slice(0, 4),
      { tool: "turn_plan", args: { steps: [step] } },
      ...reads.slice(4, 8),
      { tool: "turn_plan", id: "invalid-plan", args: { steps: [] } },
      reads[8]!,
      { tool: "turn_plan", args: { steps: [{ ...step, status: "completed" }] } },
      ...reads.slice(9),
      "The trays are verified.",
    );
    expect((await gateway.send("local", "Verify the trays", { clientSendId: "verify-trays" })).status).toBe(202);
    const messages = gateway.requests.at(-1)?.messages;
    expect(messages).toContainEqual(expect.objectContaining({ toolCallId: "invalid-plan", isError: true }));
    const reminders = messages?.flatMap((message) =>
      message.role === "toolResult" && message.content.some((block) =>
        block.type === "text" && block.text.includes("tool calls without a turn_plan update")) ? [message] : []);
    expect(reminders?.map(({ toolCallId }) => toolCallId)).toEqual(["trays-9"]);
    expect(reminders?.[0]?.content.at(-1)).toMatchObject({
      text: expect.stringContaining("- [ ] verify: Verify the trays (in progress)"),
    });
  } finally {
    await gateway.close();
  }
}, 15000);

it("streams plan-only changes and keeps the revised plan during the final answer", async () => {
  const tool = latch();
  const answer = latch();
  const gateway = await startDurableTestGateway({
    tokensPerSecond: 55,
    fixture: { extension: defineExtension({
      name: "turn-plan-feed-fixture",
      tools: [defineTool({
        name: "count_packets", description: "Count the seed packets", parameters: { type: "object" },
        async execute() {
          await tool.promise;
          return { output: [{ type: "text", text: "Six packets" }] };
        },
      })],
    }) },
  });
  try {
    const socket = await gateway.socket();
    socket.send({ type: "subscribeFeed", agentId: "pilot" });
    await vi.waitFor(() => expect(socket.events[0]).toMatchObject({ type: "feed_snapshot" }));
    const first = { steps: [{ id: "count", text: "Count seed packets", status: "in_progress" }] };
    const final = { steps: [{ id: "count", text: "Count seed packets", status: "completed" }] };
    const reply = "There are six seed packets ready for the new planting season.";
    gateway.script(
      { tool: "turn_plan", id: "plan-start", args: first },
      { tool: "count_packets", id: "count-packets" },
      { tool: "turn_plan", id: "plan-done", args: final },
      async () => {
        await answer.promise;
        return reply;
      },
    );
    const sending = gateway.send("local", "Count and report the packets", { clientSendId: "count-packets" });
    const frames = () => socket.events.filter((event) => event.type === "feed_snapshot" || event.type === "feed_delta");
    await vi.waitFor(() => expect(frames().some(({ live }) =>
      live?.plan?.steps[0]?.status === "in_progress" &&
      live.toolCalls.some((call) => call.id === "count-packets" && call.status === "running"))).toBe(true),
      { timeout: 4000 });
    tool.resolve();
    await vi.waitFor(() => expect(frames().at(-1)?.live).toMatchObject({ text: "", toolCalls: [], plan: final }),
      { timeout: 4000 });
    const tail = await (await gateway.request("local", feed)).json();
    expect(tail.items).toMatchObject([
      { role: "user" }, { role: "assistant", toolCallCount: 1, plan: final },
    ]);
    answer.resolve();
    await vi.waitFor(async () => {
      const window = await (await gateway.request("local", feed + "?around=" + tail.items[0].id)).json();
      expect(window.live).toMatchObject({ text: expect.stringMatching(/\S/), toolCalls: [], plan: final });
      expect(window.live.text).not.toBe(reply);
      expect(frames().some(({ live }) => live?.text && live.text !== reply &&
        live.plan?.steps[0]?.status === "completed" && live.toolCalls.length === 0)).toBe(true);
    }, { timeout: 4000 });

    expect((await sending).status).toBe(202);
    expect(JSON.stringify(frames())).not.toMatch(/turn_plan|plan-start|plan-done/);
    expect(frames().flatMap((frame) => frame.type === "feed_snapshot" ? frame.items : frame.upsert)
      .filter((item) => item.role === "assistant").every((item) => item.toolCallCount === 1)).toBe(true);
  } finally {
    tool.resolve();
    answer.resolve();
    await gateway.close();
  }
}, 15000);

it("offers the turn plan with a direct-call reflex without inventing one for plain conversation", async () => {
  const gateway = await startDurableTestGateway({ extraYaml: "codemode: true" });
  try {
    gateway.script("Yes, the supply room is open.");
    expect((await gateway.send("local", "Is the supply room open?", { clientSendId: "supply-hours" })).status).toBe(202);
    expect(gateway.offeredTools(0)).toEqual(expect.arrayContaining(["turn_plan", "plan_update", "codemode"]));
    expect(gateway.prompt(0)).toContain("Call `turn_plan` directly before the first action");
    expect(gateway.prompt(0)).toContain("Single-command answers and plain conversation need no plan.");
    expect((await (await gateway.request("local", feed + "?limit=1")).json()).items).toEqual([{
      id: expect.any(String), role: "assistant", timestamp: expect.any(Number),
      text: "Yes, the supply room is open.", toolCallCount: 0,
    }]);
    expect(gateway.callCount()).toBe(1);
  } finally {
    await gateway.close();
  }
}, 12000);

it("gives the model a tool error for invalid turn plans and leaves the feed clear", async () => {
  const gateway = await startDurableTestGateway();
  try {
    gateway.script(
      { tool: "turn_plan", id: "too-many", args: {
        steps: Array.from({ length: 21 }, (_, index) => ({ id: String(index), text: "Check tray " + index, status: "pending" })),
      } },
      { tool: "turn_plan", id: "bad-status", args: { steps: [{ id: "tray", text: "Check the tray", status: "ready" }] } },
      { tool: "turn_plan", id: "empty-text", args: { steps: [{ id: "tray", text: "", status: "pending" }] } },
      { tool: "turn_plan", id: "empty-note", args: { steps: [{ id: "tray", text: "Check the tray", status: "attention", note: "" }] } },
      { tool: "turn_plan", id: "long-note", args: { steps: [{ id: "tray", text: "Check the tray", status: "attention", note: "a".repeat(201) }] } },
      { tool: "turn_plan", id: "multiline-note", args: { steps: [{ id: "tray", text: "Check the tray", status: "attention", note: "Inspect again.\n" }] } },
      "The tray is ready.",
    );
    expect((await gateway.send("local", "Check the tray", { clientSendId: "check-tray" })).status).toBe(202);
    const errors = gateway.requests.at(-1)?.messages.flatMap((message) =>
      message.role === "toolResult" && message.toolName === "turn_plan" && message.isError ? [message.toolCallId] : []);
    expect(errors).toEqual(["too-many", "bad-status", "empty-text", "empty-note", "long-note", "multiline-note"]);
    expect((await (await gateway.request("local", feed + "?limit=1")).json()).items).toEqual([{
      id: expect.any(String), role: "assistant", timestamp: expect.any(Number),
      text: "The tray is ready.", toolCallCount: 0,
    }]);
  } finally {
    await gateway.close();
  }
}, 12000);

it("keeps Alice's and Bob's Main plans private and leaves long-lived goals intact", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const alicePlan = { steps: [{ id: "mint", text: "Harvest the mint", status: "completed" }] };
    gateway.script(
      { tool: "plan_update", args: { goals: ["Stock the pantry"], nextSteps: ["Buy grains"] } },
      { tool: "turn_plan", args: alicePlan },
      { tool: "plan_get", id: "long-term-goals" },
      "Your mint harvest is ready.",
    );
    expect((await gateway.send("alice", "Harvest my herbs", { clientSendId: "alice-mint" })).status).toBe(202);
    expect(gateway.requests.at(-1)?.messages).toContainEqual(expect.objectContaining({
      role: "toolResult", toolCallId: "long-term-goals", isError: false,
      content: [expect.objectContaining({ text: expect.stringContaining('"goals":["Stock the pantry"],"nextSteps":["Buy grains"]') })],
    }));
    const alice = await (await gateway.request("alice", feed + "?limit=1")).json();
    expect(alice.items).toMatchObject([{ role: "assistant", plan: alicePlan }]);
    expect((await gateway.request("bob", feed + "?around=" + alice.items[0].id)).status).toBe(404);
    const socket = await gateway.socket("bob");
    socket.send({ type: "subscribeFeed", agentId: "pilot" });
    await vi.waitFor(() => expect(socket.events[0]).toMatchObject({ type: "feed_snapshot", items: [], live: null }));

    const bobPlan = { steps: [{ id: "basil", text: "Harvest the basil", status: "completed" }] };
    gateway.script({ tool: "turn_plan", args: bobPlan }, "Your basil harvest is ready.");
    expect((await gateway.send("bob", "Harvest my herbs", { clientSendId: "bob-basil" })).status).toBe(202);
    await vi.waitFor(() => expect(JSON.stringify(socket.events)).toContain("Harvest the basil"));
    expect(JSON.stringify(socket.events)).not.toContain("Harvest the mint");
    expect((await (await gateway.request("bob", feed + "?limit=1")).json()).items).toMatchObject([
      { role: "assistant", text: "Your basil harvest is ready.", plan: bobPlan },
    ]);
    expect(await (await gateway.request("alice", feed + "?limit=1")).json()).toEqual(alice);
  } finally {
    await gateway.close();
  }
}, 12000);

it("offers and displays turn plans only in Main, even after forking its answer", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const plan = { steps: [{ id: "count", text: "Count the boxes", status: "completed" }] };
    gateway.script({ tool: "turn_plan", args: plan }, "There are four boxes.", "Packing can begin.");
    expect((await gateway.send("local", "Count and report the boxes", { clientSendId: "count-boxes" })).status).toBe(202);
    const main = await (await gateway.request("local", feed + "?limit=1")).json();
    expect(main.items).toMatchObject([{ role: "assistant", plan }]);
    const response = await gateway.request("local", "/api/agents/pilot/threads", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageId: main.items[0].id }),
    });
    expect(response.status).toBe(201);
    const thread = await response.json();
    const forked = await (await gateway.request("local", feed + "?thread=" + thread.id)).json();
    expect(forked.items.at(-1)).toEqual({
      id: main.items[0].id, role: "assistant", timestamp: main.items[0].timestamp,
      text: "There are four boxes.", toolCallCount: 0,
    });
    expect((await gateway.send("local", "Can we start packing?", {
      clientSendId: "pack-boxes", sessionId: "thread:" + thread.id,
    })).status).toBe(202);
    expect(gateway.offeredTools(-1)).toContain("plan_update");
    expect(gateway.offeredTools(-1)).not.toContain("turn_plan");
    expect(gateway.prompt(-1)).not.toContain("## Turn plan");
  } finally {
    await gateway.close();
  }
}, 12000);
