import type { AgentRuntime, FeedWindow } from "@yoplai/shared";
import { expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";
import { runtimeFixture } from "../test-utils/durable-runtime.js";
import { claudeModel, stubMaintenanceProvider } from "../test-utils/maintenance-provider.js";

// ALG-943 seam (pre-approved in the issue's Testing Decisions): the Durable runtime gateway test.
// It observes what the runtime fixture receives (message, sessionMeta) and what the feed shows.
type Gateway = Awaited<ReturnType<typeof startDurableTestGateway>>;
type Seen = { session: string; message: string; native: unknown };

const SENDER = "[from Local user via web]\n";

function recorder(behave: (params: Parameters<AgentRuntime["run"]>[0], turn: number) => Promise<string> | string = () => "Done.") {
  const seen: Seen[] = [];
  const run: AgentRuntime["run"] = async (params) => {
    seen.push({ session: params.sessionId, message: params.message, native: await params.host.sessionMeta.read("native") });
    await params.host.sessionMeta.write("native", "handle-" + seen.length);
    const text = await behave(params, seen.length);
    return { text };
  };
  return { seen, run };
}

async function say(gateway: Gateway, text: string, sessionId?: string) {
  expect((await gateway.send("local", text, { clientSendId: text.toLowerCase().replace(/[^a-z0-9]+/g, "-"), ...(sessionId && { sessionId }) })).status).toBe(202);
}

async function feed(gateway: Gateway) {
  return (await (await gateway.request("local", "/api/agents/pilot/feed")).json()) as FeedWindow;
}

it("renews the CLI session with a seed and one notice after a turn reports 160K input tokens", async () => {
  const { seen, run } = recorder(({ onHistoryEvent }, turn) => {
    if (turn === 1) onHistoryEvent({ type: "meta", usage: { input: 100_000, output: 10, cacheRead: 60_000, totalTokens: 160_010 }, timestamp: Date.now() });
    return "Answer " + turn + ".";
  });
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)] });
  try {
    await say(gateway, "Plan the orchard rows");
    await say(gateway, "Now the beehives");
    expect(seen[0]).toEqual({ session: "durable-main", message: SENDER + "Plan the orchard rows", native: undefined });
    expect(seen[1].native).toBeUndefined();
    expect(seen[1].message).toContain("Plan the orchard rows");
    expect(seen[1].message).toContain("Answer 1.");
    expect(seen[1].message.endsWith(SENDER + "Now the beehives")).toBe(true);
    expect((await feed(gateway)).items.filter(({ role }) => role === "seam")).toHaveLength(1);
  } finally {
    await gateway.close();
  }
}, 20_000);

const BIG = 160_000;

it("renews on estimated size when tool results exceed 600K characters, and not on a smaller turn", async () => {
  const { seen, run } = recorder(({ onEvent }, turn) => {
    const size = turn === 1 ? 100_000 : 700_000;
    onEvent({ type: "tool_call", id: "scan-" + turn, name: "scan", arguments: { turn } });
    onEvent({ type: "tool_result", id: "scan-" + turn, name: "scan", content: "x".repeat(size), isError: false });
    return "Scanned " + turn + ".";
  });
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)] });
  try {
    await say(gateway, "Scan the small field");
    await say(gateway, "Scan the large field");
    await say(gateway, "Scan the far field");
    expect(seen.map(({ native }) => native)).toEqual([undefined, "handle-1", undefined]);
    expect(seen[2].message).toContain("Scan the large field");
    expect((await feed(gateway)).items.filter(({ role }) => role === "seam")).toHaveLength(1);
  } finally {
    await gateway.close();
  }
}, 30_000);

it("counts a final-only reply toward the session size", async () => {
  const { seen, run } = recorder((_params, turn) => turn === 1 ? "y".repeat(BIG * 4) : "Short.");
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)] });
  try {
    await say(gateway, "Write the long almanac");
    await say(gateway, "Thanks");
    expect(seen[1].native).toBeUndefined();
    expect(seen[1].message).toContain("Write the long almanac");
  } finally {
    await gateway.close();
  }
}, 30_000);

it("clears the handle once, then keeps the renewed session without another seed", async () => {
  const { seen, run } = recorder(({ onHistoryEvent }, turn) => {
    if (turn === 1) onHistoryEvent({ type: "meta", usage: { input: BIG, output: 1, totalTokens: BIG + 1 }, timestamp: Date.now() });
    return "Answer " + turn + ".";
  });
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)] });
  try {
    await say(gateway, "First request");
    await say(gateway, "Second request");
    await say(gateway, "Third request");
    expect(seen.map(({ native }) => native)).toEqual([undefined, undefined, "handle-2"]);
    expect(seen[2].message).toBe(SENDER + "Third request");
    expect((await feed(gateway)).items.filter(({ role }) => role === "seam")).toHaveLength(1);
  } finally {
    await gateway.close();
  }
}, 30_000);

it("gives the seed bracketed ids of earlier messages, the recent messages and the request once, in that order", async () => {
  const { seen, run } = recorder(({ onHistoryEvent }, turn) => {
    if (turn === 1) onHistoryEvent({ type: "meta", usage: { input: BIG, output: 1, totalTokens: BIG + 1 }, timestamp: Date.now() });
    return "Reply " + turn + ".";
  });
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)] });
  try {
    await say(gateway, "Order the seed packets");
    await say(gateway, "Where are the seed packets");
    const message = seen[1].message;
    const items = (await feed(gateway)).items;
    const [first, answer] = items.filter(({ role }) => role === "user" || role === "assistant");
    expect(message).toContain("session_history read");
    expect(message).toContain("[" + first.id + "]");
    expect(message).toContain("[" + answer.id + "]");
    expect(message.indexOf("Order the seed packets")).toBeLessThan(message.indexOf("Reply 1."));
    expect(message.match(/Where are the seed packets/g)).toHaveLength(1);
    expect(message.endsWith(SENDER + "Where are the seed packets")).toBe(true);
  } finally {
    await gateway.close();
  }
}, 30_000);

function bigTurn({ onHistoryEvent }: Parameters<AgentRuntime["run"]>[0]) {
  onHistoryEvent({ type: "meta", usage: { input: BIG, output: 1, totalTokens: BIG + 1 }, timestamp: Date.now() });
}

async function newThread(gateway: Gateway) {
  const response = await gateway.request("local", "/api/agents/pilot/threads", {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  expect(response.status).toBe(201);
  return "thread:" + ((await response.json()) as { id: string }).id;
}

it("renews main and a personal thread on their own size", async () => {
  const { seen, run } = recorder((params, turn) => {
    if (params.message.endsWith(" grow")) bigTurn(params);
    return "Answer " + turn + ".";
  });
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)] });
  try {
    const thread = await newThread(gateway);
    await say(gateway, "Main one grow");
    await say(gateway, "Thread quiet one", thread);
    await say(gateway, "Main two");
    await say(gateway, "Thread quiet two", thread);
    await say(gateway, "Thread three grow", thread);
    await say(gateway, "Thread four", thread);
    await say(gateway, "Main three");
    expect(seen.map(({ session, native, message }) => [session === "durable-main" ? "main" : "thread", native, message.startsWith(SENDER)]))
      .toEqual([
        ["main", undefined, true], ["thread", undefined, true],
        ["main", undefined, false],
        ["thread", "handle-2", true],
        ["thread", "handle-4", true],
        ["thread", undefined, false],
        ["main", "handle-3", true],
      ]);
  } finally {
    await gateway.close();
  }
}, 40_000);

it("seeds a new CLI after Pi turns, but not when the same CLI resumes after Pi", async () => {
  const { seen, run } = recorder(() => "Runtime answered.");
  const gateway = await startDurableTestGateway({
    fixtureExtensions: [runtimeFixture(run, { id: "openai" })],
    modelFixture: { provider: "openai", model: "gpt-4o-mini", observeKey() {} },
  });
  try {
    await gateway.seedModelKeys({ openai: "fixture-openai-key" });
    gateway.script("Pi answered first.", "Pi answered again.");
    const steps = ["sdk: pi", "sdk: openai", "sdk: pi", "sdk: openai"];
    for (const [index, yaml] of steps.entries()) {
      await gateway.configure("gpt-4o-mini", yaml);
      await say(gateway, "Input " + index);
    }
    expect(seen).toHaveLength(2);
    expect(seen[0].message).toContain("Input 0");
    expect(seen[0].message).toContain("Pi answered first.");
    expect(seen[0].message.endsWith(SENDER + "Input 1")).toBe(true);
    expect(seen[1].message).toBe(SENDER + "Input 3");
      } finally {
    await gateway.close();
  }
}, 40_000);

it("seeds the second CLI when the agent switches runtime and clears its stale handle", async () => {
  const a = recorder(() => "A answered.");
  const b = recorder(() => "B answered.");
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(a.run), runtimeFixture(b.run, { id: "echo-b", displayName: "Echo B" })],
  });
  try {
    await say(gateway, "Ask A");
    await gateway.configure("fixture", "sdk: echo-b");
    await say(gateway, "Ask B");
    await gateway.configure("fixture", "sdk: echo");
    await say(gateway, "Ask A again");
    expect(b.seen[0].message).toContain("A answered.");
    expect(b.seen[0].message.endsWith(SENDER + "Ask B")).toBe(true);
    expect(a.seen[1].native).toBeUndefined();
    expect(a.seen[1].message).toContain("B answered.");
    expect((await feed(gateway)).items.filter(({ role }) => role === "seam")).toHaveLength(0);
  } finally {
    await gateway.close();
  }
}, 40_000);

it("carries the Durable Memory into the renewed session's seed", async () => {
  const onBatch = vi.fn();
  const { seen, run } = recorder((params, turn) => {
    if (turn === 1) bigTurn(params);
    return "The lantern inspection is pending.";
  });
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)],
    extraConfig: { maintenance: claudeModel }, keeper: { turns: 1, onBatch },
  });
  const provider = await stubMaintenanceProvider('{"topics":[{"kind":"open","title":"Lantern inspection","note":"Inspection is pending."}]}');
  try {
    await gateway.seedModelKeys({ anthropic: "fixture-maintenance-key" });
    await say(gateway, "Remember the lantern inspection");
    await vi.waitFor(() => expect(onBatch).toHaveBeenCalledWith("committed"));
    await say(gateway, "What is pending");
    expect(seen[1].native).toBeUndefined();
    expect(seen[1].message).toContain("Lantern inspection");
    expect(seen[1].message).toContain("Inspection is pending.");
  } finally {
    provider.restore();
    await gateway.close();
  }
}, 40_000);

it("never renews or seeds a room conversation, whatever size the CLI reports", async () => {
  const { seen, run } = recorder((params) => {
    bigTurn(params);
    return "Room answer.";
  });
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)] });
  try {
    const project = await gateway.request("local", "/api/chat-projects", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Orchard" }),
    });
    const { id } = (await project.json()) as { id: string };
    const room = "/api/rooms/" + id;
    const post = (route: string, body: object) => gateway.request("local", route, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect((await post(room + "/agents", { agentId: "pilot" })).ok).toBe(true);
    for (const turn of ["first", "second"]) {
      expect((await post(room + "/messages", { message: "@pilot Room " + turn, clientSendId: "room-" + turn })).ok).toBe(true);
      await vi.waitFor(() => expect(seen).toHaveLength(turn === "first" ? 1 : 2));
      await vi.waitFor(async () => {
        const window = (await (await gateway.request("local", room + "/feed")).json()) as FeedWindow;
        expect(window.items.filter(({ role }) => role === "assistant")).toHaveLength(turn === "first" ? 1 : 2);
      });
    }
    expect(seen[1].message).not.toContain("session_history");
    expect(seen[1].message).not.toContain("Room answer.");
  } finally {
    await gateway.close();
  }
}, 40_000);
