import type { AgentRuntime, ExtensionContext, FeedWindow, JobTickInput } from "@yoplai/shared";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { sessionHistoryExtension } from "../session-history/index.js";
import { durableStorePath } from "../durable/store-path.js";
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

it.each(["ready", "unavailable"])("renews on estimated size for a large tool result when trace visibility is %s", async (visibility) => {
  const { seen, run } = recorder(({ onEvent }, turn) => {
    const size = turn === 1 ? 100_000 : 700_000;
    onEvent({ type: "tool_call", id: "scan-" + turn, name: "scan", arguments: { turn } });
    onEvent({ type: "tool_result", id: "scan-" + turn, name: "scan", content: "x".repeat(size), isError: false });
    return "Scanned " + turn + ".";
  });
  const fixture = runtimeFixture(run);
  if (visibility === "unavailable") {
    const tool = { name: "scan", description: "Scan the field", parameters: { type: "object" }, execute: () => "Unused." };
    fixture.getAgentTools = () => [tool, { ...tool }];
  }
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [fixture] });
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

type Room = { room: string; post: (route: string, body: object) => Promise<{ id: string }> };

async function openRoom(gateway: Gateway): Promise<Room> {
  const post = async (route: string, body: object) => {
    const response = await gateway.request("local", route, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect(response.ok).toBe(true);
    return (await response.json()) as { id: string };
  };
  const { id } = await post("/api/chat-projects", { name: "Orchard" });
  const room = "/api/rooms/" + id;
  await post(room + "/agents", { agentId: "pilot" });
  return { room, post };
}

async function answered(gateway: Gateway, route: string, count: number) {
  await vi.waitFor(async () => {
    const window = (await (await gateway.request("local", route + "/feed")).json()) as FeedWindow;
    expect(window.items.filter(({ role }) => role === "assistant")).toHaveLength(count);
  });
}

async function roomItems(gateway: Gateway, route: string) {
  return ((await (await gateway.request("local", route + "/feed")).json()) as FeedWindow).items;
}

it("renews a room conversation with Memory-keyed room history, ids and the agent's own replies, with no seam", async () => {
  const { seen, run } = recorder((params, turn) => {
    if (turn === 1) bigTurn(params);
    return "Room answer " + turn + ".";
  });
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)] });
  try {
    const { room, post } = await openRoom(gateway);
    await post(room + "/messages", { message: "@pilot Count the pear crates", clientSendId: "room-first" });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await answered(gateway, room, 1);
    await post(room + "/messages", { message: "@pilot Count the plum crates", clientSendId: "room-second" });
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[1].native).toBeUndefined();
    expect(seen[1].message).toContain("session_history read");
    expect(seen[1].message).toContain("[r_1]");
    expect(seen[1].message).toContain("Count the pear crates");
    expect(seen[1].message).toMatch(/\[r_2\] assistant[^\n]*\n[^\n]*Room answer 1\./);
    expect(seen[1].message.match(/Count the plum crates/g)).toHaveLength(1);
    await answered(gateway, room, 2);
    expect((await roomItems(gateway, room)).filter(({ role }) => role === "seam")).toHaveLength(0);
  } finally {
    await gateway.close();
  }
}, 40_000);

it("renews a room thread from the thread's own log, without the fork excerpt or a seam", async () => {
  const { seen, run } = recorder((params, turn) => {
    if (turn === 1) bigTurn(params);
    return "Thread answer " + turn + ".";
  });
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)] });
  try {
    const { room, post } = await openRoom(gateway);
    await post(room + "/messages", { clientSendId: "room-root", message: "Pear trees are ready." });
    const thread = room + "/threads/" + (await post(room + "/threads", { messageId: "r_1" })).id;
    await post(thread + "/messages", { clientSendId: "thread-first", message: "@pilot Thread first" });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await answered(gateway, thread, 1);
    await post(thread + "/messages", { clientSendId: "thread-second", message: "@pilot Thread second" });
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[1].native).toBeUndefined();
    expect(seen[1].message).toMatch(/\[t_\d+\] user[^\n]*\n[^\n]*Thread first/);
    expect(seen[1].message).toMatch(/\[t_\d+\] assistant[^\n]*\n[^\n]*Thread answer 1\./);
    expect(seen[1].message).not.toContain("r_");
    expect(seen[1].message).not.toContain("Pear trees are ready.");
    expect(seen[1].message.match(/Thread second/g)).toHaveLength(1);
    await answered(gateway, thread, 2);
    expect((await roomItems(gateway, thread)).filter(({ role }) => role === "seam")).toHaveLength(0);
  } finally {
    await gateway.close();
  }
}, 40_000);

it("delivers unmentioned room messages once, in the request and not in the renewal seed", async () => {
  const { seen, run } = recorder((params, turn) => {
    if (turn === 1) bigTurn(params);
    return "Room answer " + turn + ".";
  });
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)] });
  try {
    const { room, post } = await openRoom(gateway);
    await post(room + "/messages", { message: "@pilot Count the pear crates", clientSendId: "room-first" });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await answered(gateway, room, 1);
    await post(room + "/messages", { message: "Side note about the fence", clientSendId: "side-a" });
    await post(room + "/messages", { message: "Side note about the gate", clientSendId: "side-b" });
    await post(room + "/messages", { message: "@pilot Now the plum crates", clientSendId: "room-second" });
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[1].native).toBeUndefined();
    const [seed, request] = seen[1].message.split("[from Local user via web]\nSide note about the fence");
    expect(seed).toContain("Count the pear crates");
    expect(seed).toContain("Room answer 1.");
    for (const text of ["Side note about the fence", "Side note about the gate", "Now the plum crates"]) {
      expect(seen[1].message.match(new RegExp(text, "g"))).toHaveLength(1);
    }
    expect(seed).not.toContain("Side note");
    expect(request).toContain("Side note about the gate");
  } finally {
    await gateway.close();
  }
}, 40_000);

it("seeds a new CLI with the room when the agent switches runtime, in a room and in a room thread", async () => {
  const a = recorder(() => "A answered.");
  const b = recorder(() => "B answered.");
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(a.run), runtimeFixture(b.run, { id: "echo-b", displayName: "Echo B" })],
  });
  try {
    const { room, post } = await openRoom(gateway);
    await post(room + "/messages", { clientSendId: "room-root", message: "Pear trees are ready." });
    const thread = room + "/threads/" + (await post(room + "/threads", { messageId: "r_1" })).id;
    await post(room + "/messages", { message: "@pilot Ask A in the room", clientSendId: "room-a" });
    await post(thread + "/messages", { message: "@pilot Ask A in the thread", clientSendId: "thread-a" });
    await vi.waitFor(() => expect(a.seen).toHaveLength(2));
    await answered(gateway, room, 1);
    await answered(gateway, thread, 1);
    await gateway.configure("fixture", "sdk: echo-b");
    await post(room + "/messages", { message: "@pilot Ask B in the room", clientSendId: "room-b" });
    await post(thread + "/messages", { message: "@pilot Ask B in the thread", clientSendId: "thread-b" });
    await vi.waitFor(() => expect(b.seen).toHaveLength(2));
    const [inRoom, inThread] = ["room", "thread"].map((where) => b.seen.find(({ message }) => message.includes("Ask B in the " + where))!);
    expect(inRoom.native).toBeUndefined();
    expect(inRoom.message).toContain("Ask A in the room");
    expect(inRoom.message).toContain("A answered.");
    expect(inRoom.message.match(/Ask B in the room/g)).toHaveLength(1);
    expect(inThread.native).toBeUndefined();
    expect(inThread.message).toMatch(/\[t_\d+\] user[^\n]*\n[^\n]*Ask A in the thread/);
    expect(inThread.message.match(/Ask B in the thread/g)).toHaveLength(1);
  } finally {
    await gateway.close();
  }
}, 40_000);

it("carries the room's Memory into renewed room and room-thread sessions", async () => {
  const onBatch = vi.fn();
  const { seen, run } = recorder((params, turn) => {
    if (turn <= 2) bigTurn(params);
    return "The lantern inspection is pending.";
  });
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)],
    extraConfig: { maintenance: claudeModel }, keeper: { turns: 1, onBatch },
  });
  const provider = await stubMaintenanceProvider('{"topics":[{"kind":"open","title":"Lantern inspection","note":"Inspection is pending."}]}');
  try {
    await gateway.seedModelKeys({ anthropic: "fixture-maintenance-key" });
    const { room, post } = await openRoom(gateway);
    await post(room + "/messages", { message: "@pilot Remember the lantern inspection", clientSendId: "room-first" });
    await vi.waitFor(() => expect(onBatch).toHaveBeenCalledWith("committed"));
    const thread = room + "/threads/" + (await post(room + "/threads", { messageId: "r_1" })).id;
    await post(thread + "/messages", { message: "@pilot Thread first", clientSendId: "thread-first" });
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await answered(gateway, room, 1);
    await answered(gateway, thread, 1);
    await post(room + "/messages", { message: "@pilot What is pending", clientSendId: "room-second" });
    await post(thread + "/messages", { message: "@pilot Thread second", clientSendId: "thread-second" });
    await vi.waitFor(() => expect(seen).toHaveLength(4));
    for (const text of ["What is pending", "Thread second"]) {
      const renewed = seen.find(({ message }) => message.includes(text))!;
      expect(renewed.native).toBeUndefined();
      expect(renewed.message).toContain("Lantern inspection");
      expect(renewed.message).toContain("Inspection is pending.");
    }
  } finally {
    provider.restore();
    await gateway.close();
  }
}, 40_000);

it("seeds a CLI with the room when the agent switches from Pi", async () => {
  const { seen, run } = recorder(() => "Runtime answered.");
  const gateway = await startDurableTestGateway({
    fixtureExtensions: [runtimeFixture(run, { id: "openai" })],
    modelFixture: { provider: "openai", model: "gpt-4o-mini", observeKey() {} },
  });
  try {
    await gateway.seedModelKeys({ openai: "fixture-openai-key" });
    gateway.script("Pi answered in the room.");
    await gateway.configure("gpt-4o-mini", "sdk: pi");
    const { room, post } = await openRoom(gateway);
    await post(room + "/messages", { message: "@pilot Count the pear crates", clientSendId: "room-first" });
    await answered(gateway, room, 1);
    await gateway.configure("gpt-4o-mini", "sdk: openai");
    await post(room + "/messages", { message: "@pilot Now the plum crates", clientSendId: "room-second" });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0].native).toBeUndefined();
    expect(seen[0].message).toContain("Count the pear crates");
    expect(seen[0].message).toContain("Pi answered in the room.");
    expect(seen[0].message.match(/Now the plum crates/g)).toHaveLength(1);
  } finally {
    await gateway.close();
  }
}, 40_000);

it("starts a clean CLI session when an agent is removed and re-added, sending a silent message once", async () => {
  const { seen, run } = recorder(() => "Room answer.");
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)] });
  try {
    const { room, post } = await openRoom(gateway);
    await post(room + "/messages", { message: "@pilot Count the pear crates", clientSendId: "room-first" });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await answered(gateway, room, 1);
    await post(room + "/messages", { message: "Silent note about the barn", clientSendId: "silent" });
    expect((await gateway.request("local", room + "/agents/pilot", { method: "DELETE" })).ok).toBe(true);
    await post(room + "/agents", { agentId: "pilot" });
    await post(room + "/messages", { message: "@pilot Now the plum crates", clientSendId: "room-second" });
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[1].native).toBeUndefined();
    expect(seen[1].message.match(/Silent note about the barn/g)).toHaveLength(1);
    expect(seen[1].message.match(/Now the plum crates/g)).toHaveLength(1);
    // The RoomSeed is the only handoff: the runtime adds none.
    expect(seen[1].message).not.toContain("Earlier conversation follows, because this session is new");
    expect(seen[1].message.match(/Count the pear crates/g)).toHaveLength(1);
  } finally {
    await gateway.close();
  }
}, 40_000);

it("never renews or seeds a background job run after a Main conversation with answers", async () => {
  let context!: ExtensionContext;
  const { seen, run } = recorder((params, turn) => {
    bigTurn(params);
    return "Answer " + turn + ".";
  });
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)], startChannels(started) { context = started; },
  });
  try {
    await say(gateway, "Where are the green crates");
    const tick = {
      agentId: "pilot", owner: "local", jobId: "orchard", jobName: "Orchard inventory",
      tickTime: 1_790_000_000_000, prompt: "Count the pear crates.", signal: new AbortController().signal,
    } satisfies JobTickInput;
    for (const tickTime of [tick.tickTime, tick.tickTime + 60_000]) await context.runJobTick?.({ ...tick, tickTime });
    await say(gateway, "Thanks");
    expect(seen.length).toBeGreaterThanOrEqual(3);
    const jobs = seen.filter(({ session }) => session !== "durable-main");
    expect(jobs).toHaveLength(2);
    for (const { message } of jobs) expect(message).not.toContain("session_history read");
    expect((await feed(gateway)).items.filter(({ role }) => role === "seam")).toHaveLength(1);
  } finally {
    await gateway.close();
  }
}, 40_000);

it("adopts the handle of a conversation stored before session records existed, without a seed", async () => {
  const { seen, run } = recorder(() => "Answer.");
  const gateway = await startDurableTestGateway({ extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)] });
  try {
    await say(gateway, "Before the deploy");
    await vi.waitFor(async () => expect((await feed(gateway)).items.filter(({ role }) => role === "assistant")).toHaveLength(1));
    // Rewrite the stored runtime document as the previous release left it: a handle, no session record.
    await gateway.restart(undefined, async () => {
      const db = new Database(durableStorePath(gateway.home, "pilot"));
      const { id } = db.prepare("select id from documents where kind = ?").get('"yoplai.runtime"') as { id: number };
      db.prepare("delete from document_revisions where document_id = ? and kind = 'delta' and content like ?").run(id, '%"session"%');
      const base = db.prepare("select seq, content from document_revisions where document_id = ? and kind = 'base'").get(id) as { seq: number; content: string };
      const legacy = JSON.parse(base.content) as { session?: unknown };
      delete legacy.session;
      db.prepare("update document_revisions set content = ? where document_id = ? and seq = ?").run(JSON.stringify(legacy), id, base.seq);
      db.close();
    });
    await say(gateway, "After the deploy");
    expect(seen).toHaveLength(2);
    expect(seen[1].native).toBe("handle-1");
    expect(seen[1].message).toBe(SENDER + "After the deploy");
    expect((await feed(gateway)).items.filter(({ role }) => role === "seam")).toHaveLength(0);
  } finally {
    await gateway.close();
  }
}, 40_000);

it("lets the renewed session answer an earlier request by reading its seeded id through session_history", async () => {
  const { seen, run } = recorder(async (params, turn) => {
    if (turn === 1) {
      bigTurn(params);
      return "The green crates are in the north orchard.";
    }
    const id = /\[(m_\d+)\] user[^\n]*\n[^\n]*green crates/.exec(params.message)?.[1];
    if (!id) throw new Error("The seed carries no id for the earlier request");
    const mcp = await params.host.mcp?.();
    if (!mcp) throw new Error("Runtime has no MCP endpoint");
    const response = await fetch(mcp.url, {
      method: "POST", headers: { authorization: "Bearer " + mcp.token, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "session_history", arguments: { action: "read", around: id, role: "assistant" } } }),
    });
    const body = await response.json();
    const { result } = body as { result: { content: { text: string }[] } };
    if (!result) throw new Error(JSON.stringify(body));
    return result.content.map(({ text }) => text).join("\n");
  });
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo\ntoolDeferral: { enabled: false }", fixtureExtensions: [runtimeFixture(run), sessionHistoryExtension],
  });
  try {
    await say(gateway, "Where are the green crates");
    await say(gateway, "What did you tell me about the green crates");
    expect(seen[1].native).toBeUndefined();
    await vi.waitFor(async () => {
      const answers = (await feed(gateway)).items.filter(({ role }) => role === "assistant");
      expect(answers).toHaveLength(2);
      expect(answers[1].text).toContain("The green crates are in the north orchard.");
    });
  } finally {
    await gateway.close();
  }
}, 40_000);

// ALG-952: renewal seeds a compact Older requests index and the seam reports how many requests it indexed.
const FILLER = "z".repeat(9_000);

it("indexes older requests in the renewal seed, reports the count on the seam and opens an indexed id", async () => {
  const { seen, run } = recorder(async (params, turn) => {
    if (turn === 11) bigTurn(params);
    if (turn < 12) return "Reply " + turn + ".";
    const id = /\[(m_\d+)\] \d{4}-\d{2}-\d{2} · [^\n]* · web · Where are the green crates/.exec(params.message)?.[1];
    if (!id) throw new Error("The index carries no id for the earlier request");
    const mcp = await params.host.mcp?.();
    if (!mcp) throw new Error("Runtime has no MCP endpoint");
    const response = await fetch(mcp.url, {
      method: "POST", headers: { authorization: "Bearer " + mcp.token, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "session_history", arguments: { action: "read", around: id } } }),
    });
    const { result } = (await response.json()) as { result: { content: { text: string }[] } };
    return result.content.map(({ text }) => text).join("\n");
  });
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo\ntoolDeferral: { enabled: false }", fixtureExtensions: [runtimeFixture(run), sessionHistoryExtension],
  });
  try {
    await say(gateway, "Where are the green crates");
    for (let i = 2; i <= 11; i++) {
      expect((await gateway.send("local", `Filler request ${i} ${FILLER}`, { clientSendId: "filler-" + i })).status).toBe(202);
      await vi.waitFor(() => expect(seen).toHaveLength(i), { timeout: 20_000 });
    }
    await say(gateway, "Final question about the barn");
    const message = seen[11].message;
    expect(message).toContain("## Older requests\n");
    expect(message).not.toContain("## Older excerpts");
    const lines = message.split("## Older requests\n")[1].split("\n\n")[0].split("\n").slice(1);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toMatch(/^\[m_\d+\] \d{4}-\d{2}-\d{2} · .+ · web · .+/);
    expect(lines.at(-1)).toContain("Where are the green crates");
    const seams = (await feed(gateway)).items.filter((item) => item.role === "seam");
    expect(seams).toHaveLength(1);
    expect(seams[0]).toMatchObject({ carried: { indexed: lines.length } });
    await vi.waitFor(async () => {
      const answers = (await feed(gateway)).items.filter(({ role }) => role === "assistant");
      expect(answers).toHaveLength(12);
      expect(answers[11].text).toContain("Where are the green crates");
    });
  } finally {
    await gateway.close();
  }
}, 120_000);

async function readAround(params: Parameters<AgentRuntime["run"]>[0], id: string) {
  const mcp = await params.host.mcp?.();
  if (!mcp) throw new Error("Runtime has no MCP endpoint");
  const response = await fetch(mcp.url, {
    method: "POST", headers: { authorization: "Bearer " + mcp.token, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "session_history", arguments: { action: "read", around: id } } }),
  });
  const body = await response.json();
  const { result } = body as { result: { content: { text: string }[] } };
  if (!result) throw new Error(JSON.stringify(body));
  return result.content.map(({ text }) => text).join("\n");
}

const roomGateway = (run: AgentRuntime["run"]) => startDurableTestGateway({
  extraYaml: "sdk: echo\ntoolDeferral: { enabled: false }", fixtureExtensions: [runtimeFixture(run), sessionHistoryExtension],
});

it("indexes older room requests with r_ ids, opens one with session_history and leaves the room without a seam", async () => {
  const { seen, run } = recorder(async (params, turn) => {
    if (turn === 11) bigTurn(params);
    if (turn < 12) return "Room reply " + turn + ".";
    const id = /\[(r_\d+)\] \d{4}-\d{2}-\d{2} · [^\n]* · .*Count the pear crates/.exec(params.message)?.[1];
    if (!id) throw new Error("The index carries no r_ id for the earlier request");
    return "Opened: " + (await readAround(params, id));
  });
  const gateway = await roomGateway(run);
  try {
    const { room, post } = await openRoom(gateway);
    for (let i = 1; i <= 12; i++) {
      const text = i === 1 ? "Count the pear crates" : `Filler request ${i} ${FILLER}`;
      await post(room + "/messages", { message: "@pilot " + text, clientSendId: "room-" + i });
      await vi.waitFor(() => expect(seen).toHaveLength(i), { timeout: 20_000 });
      await answered(gateway, room, i);
    }
    const message = seen[11].message;
    expect(message).toContain("## Older requests\n");
    expect(message).not.toContain("## Older excerpts");
    const answers = (await roomItems(gateway, room)).filter(({ role }) => role === "assistant");
    expect(answers[11].text).toContain("Opened: ");
    expect(answers[11].text).toContain("Count the pear crates");
    expect((await roomItems(gateway, room)).filter(({ role }) => role === "seam")).toHaveLength(0);
  } finally {
    await gateway.close();
  }
}, 120_000);

it("indexes older room-thread requests with t_ ids, opens one with session_history and shows no seam", async () => {
  const { seen, run } = recorder(async (params, turn) => {
    if (turn === 11) bigTurn(params);
    if (turn < 12) return "Thread reply " + turn + ".";
    const id = /\[(t_\d+)\] \d{4}-\d{2}-\d{2} · [^\n]* · .*Count the plum crates/.exec(params.message)?.[1];
    if (!id) throw new Error("The index carries no t_ id for the earlier request");
    return "Opened: " + (await readAround(params, id));
  });
  const gateway = await roomGateway(run);
  try {
    const { room, post } = await openRoom(gateway);
    await post(room + "/messages", { clientSendId: "room-root", message: "Pear trees are ready." });
    const thread = room + "/threads/" + (await post(room + "/threads", { messageId: "r_1" })).id;
    for (let i = 1; i <= 12; i++) {
      const text = i === 1 ? "Count the plum crates" : `Filler request ${i} ${FILLER}`;
      await post(thread + "/messages", { message: "@pilot " + text, clientSendId: "thread-" + i });
      await vi.waitFor(() => expect(seen).toHaveLength(i), { timeout: 20_000 });
      await answered(gateway, thread, i);
    }
    const message = seen[11].message;
    expect(message).toContain("## Older requests\n");
    expect(message).not.toContain("## Older excerpts");
    const answers = (await roomItems(gateway, thread)).filter(({ role }) => role === "assistant");
    expect(answers[11].text).toContain("Opened: ");
    expect(answers[11].text).toContain("Count the plum crates");
    expect((await roomItems(gateway, thread)).filter(({ role }) => role === "seam")).toHaveLength(0);
  } finally {
    await gateway.close();
  }
}, 120_000);

it("renews on the estimated size of text accepted by a mid-turn steer", async () => {
  let start!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const release = new Promise<void>((resolve) => { finish = resolve; });
  const steer = vi.fn(async () => "accepted" as const);
  const { seen, run } = recorder(async ({ onSessionHandle }, turn) => {
    if (turn === 1) {
      onSessionHandle?.("large-steer");
      start();
      await release;
    }
    return "Recorded.";
  });
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(run, {
      capabilities: { queueWhileStreaming: false, interrupt: true, toolEvents: true, fullHistory: false, steering: true },
      steer,
    })],
  });
  try {
    expect((await gateway.postMessage("local", "Start the field notes", { clientSendId: "field-notes" })).status).toBe(202);
    await started;
    // At roughly four characters per token, these notes alone exceed the 150K renewal ceiling.
    const notes = "Field notes: " + "x".repeat(610_000);
    expect((await gateway.postMessage("local", notes, { clientSendId: "long-notes" })).status).toBe(202);
    await vi.waitFor(async () => expect((await feed(gateway)).items).toHaveLength(2));
    expect(steer).toHaveBeenCalledTimes(1);
    finish();
    await gateway.waitForIdle("local");
    await say(gateway, "Check the bound notebook");
    expect(seen).toHaveLength(2);
    expect(seen[1].native).toBeUndefined();
    expect((await feed(gateway)).items.filter(({ role }) => role === "seam")).toHaveLength(1);
  } finally {
    finish();
    await gateway.close();
  }
}, 30_000);
