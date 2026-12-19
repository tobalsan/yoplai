import { defineExtension, defineTool, GenerationTask, hook } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import type { FeedWindow } from "@mage/shared";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

type Gateway = Awaited<ReturnType<typeof startDurableTestGateway>>;
type User = Parameters<Gateway["request"]>[0];

async function post(gateway: Gateway, user: User, pathname: string, body: object = {}, status = 200) {
  const response = await gateway.request(user, pathname, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  expect(response.status).toBe(status);
  return response.json();
}

async function get(gateway: Gateway, user: User, pathname: string) {
  const response = await gateway.request(user, pathname);
  expect(response.status).toBe(200);
  return response.json();
}

async function roomFor(gateway: Gateway, user: User, agents = false) {
  const { id } = await post(gateway, user, "/api/chat-projects", { name: "Orchard" }, 201) as { id: string };
  if (agents) await post(gateway, user, "/api/rooms/" + id + "/agents", { agentId: "pilot" });
  return { id, path: "/api/rooms/" + id };
}

const feed = async (gateway: Gateway, user: User, path: string) => (await get(gateway, user, path + "/feed") as FeedWindow);

it("opens an empty thread whose messages stay out of the room feed", async () => {
  const gateway = await startDurableTestGateway({ enableDurableMode: false });
  try {
    const room = await roomFor(gateway, "local");
    await post(gateway, "local", room.path + "/messages", { clientSendId: "r1", message: "Pear trees are ready." });
    const created = await post(gateway, "local", room.path + "/threads", {}, 201);
    expect(created).toMatchObject({
      title: "New thread", preview: "", closed: false, generation: 1, working: false,
      startedBy: { id: "local", name: "Local user" }, replyCount: 0, participants: [], workingAgents: [],
    });
    expect(created).not.toHaveProperty("fork");
    expect(created).not.toHaveProperty("lastReplyAt");
    const thread = room.path + "/threads/" + created.id;

    expect(await post(gateway, "local", thread + "/messages", { clientSendId: "t1", message: "Irrigation plan\nline two" }))
      .toEqual({ id: "t_1", seq: 1, duplicate: false });
    expect(await post(gateway, "local", thread + "/messages", { clientSendId: "t1", message: "Irrigation plan\nline two" }))
      .toEqual({ id: "t_1", seq: 1, duplicate: true });

    expect((await feed(gateway, "local", thread)).items).toMatchObject([{ id: "t_1", sender: "Local user", text: "Irrigation plan\nline two" }]);
    expect((await feed(gateway, "local", room.path)).items.map(({ text }) => text)).toEqual(["Pear trees are ready."]);
    expect(await get(gateway, "local", room.path + "/threads")).toMatchObject({
      items: [{ id: created.id, title: "Irrigation plan", preview: "Irrigation plan", closed: false }],
    });
    expect((await gateway.request("local", thread + "/feed/messages/t_1")).status).toBe(200);
    expect((await gateway.request("local", room.path + "/feed/messages/t_1")).status).toBe(404);
  } finally {
    await gateway.close();
  }
}, 20_000);

async function sharedRoom(gateway: Gateway) {
  const room = await roomFor(gateway, "alice");
  await post(gateway, "alice", room.path + "/members", { userId: gateway.accountId("bob"), mode: "read" });
  return room;
}

it("lets a Can chat member start, post to and close a thread that the owner sees, and hides it from outsiders", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, enableDurableMode: false });
  try {
    const room = await sharedRoom(gateway);
    await post(gateway, "alice", room.path + "/messages", { clientSendId: "r1", message: "Pear trees are ready." });
    expect((await get(gateway, "alice", "/api/rooms")).items[0]).toMatchObject({ unread: false });
    const source = (await feed(gateway, "alice", room.path)).items[0]!;
    const created = await post(gateway, "bob", room.path + "/threads", { messageId: "r_1" }, 201);
    expect(created).toMatchObject({
      title: "Pear trees are ready.", preview: "Pear trees are ready.", closed: false, generation: 1,
      startedBy: { id: gateway.accountId("bob"), name: "bob" },
      fork: { messageId: "r_1", authorName: "alice", text: "Pear trees are ready.", timestamp: source.timestamp },
    });
    const thread = room.path + "/threads/" + created.id;
    expect((await feed(gateway, "alice", thread)).items).toEqual([]);

    await post(gateway, "bob", thread + "/messages", { clientSendId: "b1", message: "When do we pick them?" });
    await post(gateway, "alice", thread + "/messages", { clientSendId: "a1", message: "Friday." });
    expect((await feed(gateway, "alice", thread)).items.map(({ text }) => text)).toEqual(["When do we pick them?", "Friday."]);
    // A thread message never lights the room's unread mark.
    expect((await get(gateway, "alice", "/api/rooms")).items[0]).toMatchObject({ unread: false, working: false });
    expect((await get(gateway, "alice", room.path + "/threads")).items).toMatchObject([
      {
        id: created.id, title: "Pear trees are ready.", preview: "Friday.", replyCount: 2, workingAgents: [],
        participants: [{ id: gateway.accountId("alice"), name: "alice", kind: "user" }, { id: gateway.accountId("bob"), name: "bob", kind: "user" }],
        lastReplyAt: expect.any(Number),
      },
    ]);

    expect(await post(gateway, "bob", thread + "/close", { generation: 1 })).toMatchObject({ id: created.id, closed: true });
    expect(await post(gateway, "bob", thread + "/close", { generation: 1 })).toMatchObject({ closed: true });
    expect((await feed(gateway, "alice", room.path)).items.map(({ text }) => text)).toEqual([
      "Pear trees are ready.", '[thread "Pear trees are ready." closed] no conclusion',
    ]);

    for (const [method, path, body] of [
      ["POST", "/threads", {}], ["GET", "/threads"], ["GET", `/threads/${created.id}/feed`],
      ["GET", `/threads/${created.id}/feed/messages/t_1`], ["POST", `/threads/${created.id}/messages`, { clientSendId: "x", message: "hi" }],
      ["POST", `/threads/${created.id}/close`, { generation: 1 }], ["POST", `/threads/${created.id}/reopen`],
      ["POST", `/threads/${created.id}/agents/pilot/stop`], ["GET", `/threads/${created.id}/agents/pilot/run`],
      ["DELETE", `/threads/${created.id}/messages/t_1/mentions/pilot`],
    ] as const) {
      const response = await gateway.request("carol", room.path + path, {
        method, headers: { "content-type": "application/json" }, ...(body && { body: JSON.stringify(body) }),
      });
      expect([method + " " + path, response.status]).toEqual([method + " " + path, 404]);
    }
    for (const path of ["/feed", "/messages/t_1/mentions/pilot"]) {
      const unknown = await gateway.request("bob", room.path + "/threads/missing" + path, { method: path === "/feed" ? "GET" : "DELETE" });
      expect(unknown.status).toBe(404);
    }
    expect(await (await gateway.request("bob", room.path + "/threads/missing/feed")).json()).toEqual({ error: "Thread not found" });
    expect(await (await gateway.request("bob", room.path + "/threads", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messageId: "t_1" }),
    })).json()).toEqual({ error: "Message not found" });
  } finally {
    await gateway.close();
  }
}, 30_000);

function modelInputs(gateway: Gateway, index: number) {
  return gateway.requests[index]?.messages.filter((item) => item.role === "user").map((item) =>
    typeof item.content === "string" ? item.content : item.content.map((block) => block.type === "text" ? block.text : "").join(""));
}

it("runs an agent only on a mention in a thread, with the room's scope, and keeps its answer in the thread", async () => {
  const gateway = await startDurableTestGateway({ enableDurableMode: false });
  try {
    const room = await roomFor(gateway, "local", true);
    const body = new FormData();
    body.set("file", new File(["Pear forecast."], "brief.txt", { type: "text/plain" }));
    expect((await gateway.request("local", room.path + "/files", { method: "POST", body })).status).toBe(201);
    expect((await gateway.request("local", room.path + "/instructions", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Answer like a gardener." }),
    })).status).toBe(200);
    await post(gateway, "local", room.path + "/messages", { clientSendId: "r1", message: "Pear trees are ready." });
    const { id } = await post(gateway, "local", room.path + "/threads", { messageId: "r_1" }, 201);
    const thread = room.path + "/threads/" + id;
    await post(gateway, "local", room.path + "/messages", { clientSendId: "r2", message: "Later room news." });

    await post(gateway, "local", thread + "/messages", { clientSendId: "t1", message: "Which bed first?" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(gateway.callCount()).toBe(0);

    gateway.script({ tool: "room_files_list", id: "files" }, "The seedlings are ready.");
    await post(gateway, "local", thread + "/messages", { clientSendId: "t2", message: "@pilot what do you think?" });
    await vi.waitFor(async () => expect((await feed(gateway, "local", thread)).items.at(-1)).toMatchObject({
      id: "t_3", role: "assistant", sender: "pilot", text: "The seedlings are ready.", replyTo: ["t_2"], toolCallCount: 1,
    }));
    expect(gateway.callCount()).toBe(2);
    const items = (await feed(gateway, "local", thread)).items;
    expect(items.map(({ text }) => text)).toEqual(["Which bed first?", "@pilot what do you think?", "The seedlings are ready."]);
    expect(items[1]).toMatchObject({ mentions: [{ agentId: "pilot", state: "replied", replyId: "t_3" }] });
    expect((await get(gateway, "local", room.path + "/threads")).items[0]).toMatchObject({
      replyCount: 3, participants: [{ id: "pilot", name: "pilot", kind: "agent" }, { id: "local", name: "Local user", kind: "user" }],
    });
    expect((await feed(gateway, "local", room.path)).items.map(({ text }) => text)).toEqual(["Pear trees are ready.", "Later room news."]);

    // The run uses the room's instructions and files, and its public trace is readable from the thread.
    expect(gateway.prompt(0)).toContain("## Room instructions\nAnswer like a gardener.");
    expect(gateway.prompt(0)).toContain("brief.txt");
    const listed = gateway.requests[1]?.messages.find((message) => message.role === "toolResult" && message.toolCallId === "files");
    expect(JSON.stringify(listed)).toContain("brief.txt");
    expect(await get(gateway, "local", thread + "/feed/messages/t_3")).toMatchObject({
      id: "t_3", role: "assistant", toolCalls: [{ name: "room_files_list" }],
    });

    const input = modelInputs(gateway, 0)!.join("\n\n");
    expect(input).toContain("Pear trees are ready.");
    expect(input).not.toContain("Later room news.");
    expect(input).toContain("[from Local user via web]\nWhich bed first?\n\n[from Local user via web]\n@pilot what do you think?");
  } finally {
    await gateway.close();
  }
}, 20_000);

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => { resolve = release; });
  return { promise, resolve };
}

function blockedTool(release: ReturnType<typeof latch>) {
  let executions = 0;
  let aborts = 0;
  const fixture = { extension: defineExtension({
    name: "room-barrier",
    tools: [defineTool({
      name: "hold_orchard", description: "Wait for the orchard check.", parameters: { type: "object" },
      async execute(_args, _api, context) {
        executions++;
        await Promise.race([release.promise, new Promise<void>((resolve) => {
          if (context.abortSignal?.aborted) resolve();
          else context.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
        })]);
        if (context.abortSignal?.aborted) aborts++;
        return { output: [{ type: "text", text: "Orchard checked." }] };
      },
    })],
  }) };
  return { fixture, executions: () => executions, aborts: () => aborts };
}

it("shows a live thread run, lets only its starter or the owner stop it, and keeps the room's unread mark", async () => {
  const release = latch();
  const tool = blockedTool(release);
  const gateway = await startDurableTestGateway({ multiUser: true, enableDurableMode: false, fixture: tool.fixture });
  try {
    const room = await roomFor(gateway, "alice", true);
    await post(gateway, "alice", room.path + "/members", { userId: gateway.accountId("bob") });
    await post(gateway, "alice", room.path + "/members", { userId: gateway.accountId("dave") });
    expect((await get(gateway, "alice", "/api/rooms")).items[0]).toMatchObject({ unread: false, working: false });
    await post(gateway, "bob", room.path + "/messages", { clientSendId: "r1", message: "Pear trees are ready." });
    const { id } = await post(gateway, "bob", room.path + "/threads", {}, 201);
    const thread = room.path + "/threads/" + id;
    gateway.script({ tool: "hold_orchard" }, "The pears are ready.");
    await post(gateway, "bob", thread + "/messages", { clientSendId: "t1", message: "@pilot Wait for the orchard check." });
    await vi.waitFor(() => expect(tool.executions()).toBe(1));

    const [run] = await vi.waitFor(async () => {
      const { roomRuns } = await feed(gateway, "dave", thread);
      expect(roomRuns).toEqual([{ agentId: "pilot", messageId: "t_1", runId: expect.any(String),
        startedBy: { id: gateway.accountId("bob"), name: "bob" } }]);
      return roomRuns!;
    });
    expect((await feed(gateway, "dave", room.path)).roomRuns).toEqual([]);
    expect(await get(gateway, "dave", thread + "/agents/pilot/run")).toMatchObject({ runId: run!.runId });
    expect((await get(gateway, "dave", room.path + "/threads")).items[0]).toMatchObject({
      id, working: true, workingAgents: [{ id: "pilot", name: "pilot" }], replyCount: 1,
    });
    expect((await get(gateway, "alice", "/api/rooms")).items[0]).toMatchObject({ unread: true, working: true });

    const stop = (user: User, body?: object) => gateway.request(user, thread + "/agents/pilot/stop", {
      method: "POST", headers: { "content-type": "application/json" }, body: body && JSON.stringify(body),
    });
    expect((await stop("dave")).status).toBe(403);
    expect(await (await stop("dave", { runId: "stale" })).json()).toEqual({ status: "already_finished" });
    expect(await (await stop("bob", { runId: run!.runId })).json()).toEqual({ status: "stopped" });
    expect(tool.aborts()).toBe(1);
    await vi.waitFor(async () => expect((await feed(gateway, "dave", thread)).roomRuns).toEqual([]));
    expect((await feed(gateway, "dave", thread)).items[0]).toMatchObject({ mentions: [{ agentId: "pilot", state: "ended" }] });
    expect((await get(gateway, "dave", room.path + "/threads")).items[0]).toMatchObject({ working: false, workingAgents: [] });
    expect(await (await stop("alice")).json()).toEqual({ status: "already_finished" });
  } finally {
    release.resolve();
    await gateway.close();
  }
}, 30_000);

function untilAbort(signal?: AbortSignal) {
  if (!signal || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

const closeRefusal = { error: "Stop the thread's runs before closing it" };

it("refuses to close a thread while a run is live, and closes after the run is stopped", async () => {
  const release = latch();
  const tool = blockedTool(release);
  const gateway = await startDurableTestGateway({ enableDurableMode: false, fixture: tool.fixture });
  try {
    const room = await roomFor(gateway, "local", true);
    const { id } = await post(gateway, "local", room.path + "/threads", {}, 201);
    const thread = room.path + "/threads/" + id;
    gateway.script({ tool: "hold_orchard" }, "The pears are ready.");
    await post(gateway, "local", thread + "/messages", { clientSendId: "t1", message: "@pilot Wait for the orchard check." });
    await vi.waitFor(() => expect(tool.executions()).toBe(1));
    const close = () => gateway.request("local", thread + "/close", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ generation: 1 }),
    });
    const refused = await close();
    expect([refused.status, await refused.json()]).toEqual([409, closeRefusal]);
    expect((await gateway.request("local", thread + "/agents/pilot/stop", { method: "POST" })).status).toBe(200);
    await vi.waitFor(async () => expect((await feed(gateway, "local", thread)).roomRuns).toEqual([]));
    expect((await close()).status).toBe(200);
    expect((await feed(gateway, "local", room.path)).items.map(({ text }) => text)).toEqual([
      '[thread "@pilot Wait for the orchard check." closed] no conclusion',
    ]);
  } finally {
    release.resolve();
    await gateway.close();
  }
}, 30_000);

it("refuses to close a thread with a queued mention and no live run, until the work finishes", async () => {
  const gate = latch();
  const gateway = await startDurableTestGateway({
    enableDurableMode: false,
    async beforeRoomCommit({ threadId }, signal) {
      if (threadId !== undefined) await Promise.race([gate.promise, untilAbort(signal)]);
    },
  });
  try {
    const room = await roomFor(gateway, "local", true);
    const { id } = await post(gateway, "local", room.path + "/threads", {}, 201);
    const thread = room.path + "/threads/" + id;
    await post(gateway, "local", thread + "/messages", { clientSendId: "t1", message: "@pilot Check the pears." });
    await vi.waitFor(async () => expect((await feed(gateway, "local", thread)).roomQueued).toEqual([{ agentId: "pilot", messageId: "t_1" }]));
    expect((await feed(gateway, "local", thread)).roomRuns).toEqual([]);

    const close = () => gateway.request("local", thread + "/close", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ generation: 1 }),
    });
    const refused = await close();
    expect([refused.status, await refused.json()]).toEqual([409, closeRefusal]);
    gate.resolve();
    await vi.waitFor(async () => expect((await feed(gateway, "local", thread)).items.at(-1)).toMatchObject({ role: "assistant" }));
    await vi.waitFor(async () => expect((await feed(gateway, "local", thread)).roomRuns).toEqual([]));
    expect((await close()).status).toBe(200);
    expect((await feed(gateway, "local", room.path)).items.map(({ text }) => text)).toEqual([
      '[thread "@pilot Check the pears." closed] The seedlings are ready.',
    ]);
  } finally {
    gate.resolve();
    await gateway.close();
  }
}, 30_000);

it("lets only the message author or the owner cancel a queued thread mention", async () => {
  const release = latch();
  const queued = latch();
  const tool = blockedTool(release);
  const gateway = await startDurableTestGateway({
    multiUser: true, enableDurableMode: false, fixture: tool.fixture,
    afterRoomCommit({ threadId, lastSeq }) {
      if (threadId !== undefined && lastSeq === 2) queued.resolve();
    },
  });
  try {
    const room = await roomFor(gateway, "alice", true);
    await post(gateway, "alice", room.path + "/members", { userId: gateway.accountId("bob") });
    await post(gateway, "alice", room.path + "/members", { userId: gateway.accountId("dave") });
    const { id } = await post(gateway, "bob", room.path + "/threads", {}, 201);
    const thread = room.path + "/threads/" + id;
    gateway.script({ tool: "hold_orchard" }, "The pears are ready.");
    await post(gateway, "bob", thread + "/messages", { clientSendId: "t1", message: "@pilot Wait for the orchard check." });
    await vi.waitFor(() => expect(tool.executions()).toBe(1));
    await post(gateway, "dave", thread + "/messages", { clientSendId: "t2", message: "@pilot Check the pears." });
    await queued.promise;
    await vi.waitFor(async () => expect((await feed(gateway, "bob", thread)).roomQueued).toEqual([{ agentId: "pilot", messageId: "t_2" }]));

    const cancel = (user: User, agent = "pilot", message = "t_2") =>
      gateway.request(user, `${thread}/messages/${message}/mentions/${agent}`, { method: "DELETE" });
    expect((await cancel("bob")).status).toBe(403);
    expect((await cancel("dave", "pilot", "t_9")).status).toBe(404);
    expect((await cancel("dave")).status).toBe(200);
    expect((await cancel("alice")).status).toBe(409);
    expect((await feed(gateway, "bob", thread)).roomQueued).toEqual([]);
    expect((await feed(gateway, "bob", thread)).items[1]).toMatchObject({ mentions: [{ agentId: "pilot", state: "ended" }] });
    release.resolve();
    await vi.waitFor(async () => expect((await feed(gateway, "bob", thread)).items.at(-1)).toMatchObject({
      role: "assistant", text: "The pears are ready.", replyTo: ["t_1"],
    }));
  } finally {
    release.resolve();
    await gateway.close();
  }
}, 30_000);

const DAY = 24 * 60 * 60 * 1000;

it("digests an idle thread once into the room log, reopens it on a message and digests the next generation", async () => {
  let clock = Date.parse("2030-01-10T09:00:00Z");
  const gateway = await startDurableTestGateway({ enableDurableMode: false, now: () => clock, threadSweepIntervalMs: 20 });
  try {
    const room = await roomFor(gateway, "local", true);
    const { id } = await post(gateway, "local", room.path + "/threads", {}, 201);
    const thread = room.path + "/threads/" + id;
    const roomTexts = async () => (await feed(gateway, "local", room.path)).items.map(({ text }) => text);
    const sweep = () => new Promise((resolve) => setTimeout(resolve, 120));

    await post(gateway, "local", thread + "/messages", { clientSendId: "t1", message: "@pilot Which bed first?" });
    await vi.waitFor(async () => expect((await feed(gateway, "local", thread)).items.at(-1)).toMatchObject({ role: "assistant" }));
    await vi.waitFor(async () => expect((await feed(gateway, "local", thread)).roomRuns).toEqual([]));
    clock += DAY - 1000;
    await sweep();
    expect(await roomTexts()).toEqual([]);
    expect((await get(gateway, "local", room.path + "/threads")).items[0]).toMatchObject({ closed: false });

    clock += 2000;
    await vi.waitFor(async () => expect(await roomTexts()).toEqual(['[thread "@pilot Which bed first?" closed] The seedlings are ready.']));
    await sweep();
    await sweep();
    expect(await roomTexts()).toHaveLength(1);
    expect((await get(gateway, "local", room.path + "/threads")).items[0]).toMatchObject({ closed: true, generation: 1 });
    expect((await feed(gateway, "local", room.path)).items[0]).toMatchObject({ role: "user", sender: "Thread digest" });

    // Reopening restarts the clock: an immediate sweep keeps the thread open and writes nothing.
    const lastReply = (await get(gateway, "local", room.path + "/threads")).items[0].lastReplyAt;
    expect(lastReply).toEqual(expect.any(Number));
    const reopened = await post(gateway, "local", thread + "/reopen");
    expect(reopened).toMatchObject({ closed: false, generation: 2, lastReplyAt: lastReply, lastActivityAt: clock });
    await sweep();
    expect((await get(gateway, "local", room.path + "/threads")).items[0]).toMatchObject({ closed: false, generation: 2 });
    expect(await roomTexts()).toHaveLength(1);

    // A message to a closed thread reopens it too, and the next close writes a second digest.
    clock += DAY + 1;
    await vi.waitFor(async () => expect(await roomTexts()).toHaveLength(2));
    await post(gateway, "local", thread + "/messages", { clientSendId: "t2", message: "Thanks" });
    expect((await get(gateway, "local", room.path + "/threads")).items[0]).toMatchObject({ closed: false, generation: 3 });
    clock += DAY + 1;
    await vi.waitFor(async () => expect(await roomTexts()).toHaveLength(3));
    await sweep();
    expect(await roomTexts()).toHaveLength(3);
    expect((await get(gateway, "local", room.path + "/threads")).items[0]).toMatchObject({ closed: true, generation: 3 });
  } finally {
    await gateway.close();
  }
}, 30_000);

it("closes a thread that has no message of its own without a digest row", async () => {
  let clock = Date.parse("2030-01-10T09:00:00Z");
  const gateway = await startDurableTestGateway({ enableDurableMode: false, now: () => clock, threadSweepIntervalMs: 20 });
  try {
    const room = await roomFor(gateway, "local");
    const { id } = await post(gateway, "local", room.path + "/threads", {}, 201);
    clock += DAY + 1;
    await vi.waitFor(async () => expect((await get(gateway, "local", room.path + "/threads")).items[0]).toMatchObject({ closed: true }));
    expect((await feed(gateway, "local", room.path)).items).toEqual([]);
    expect(await post(gateway, "local", room.path + "/threads/" + id + "/close", { generation: 1 })).toMatchObject({ closed: true });
    expect((await feed(gateway, "local", room.path)).items).toEqual([]);
    expect((await gateway.request("local", room.path + "/threads/" + id + "/close", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ generation: 2 }),
    })).status).toBe(409);
  } finally {
    await gateway.close();
  }
}, 30_000);

it("keeps room threads out of personal thread lists, Main, search, activity, topic list and room Memory", async () => {
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({ keeper: { turns: 1, onBatch } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const keeperInputs: string[] = [];
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockImplementation(async ({ prompt }) => {
    keeperInputs.push(prompt);
    const topic = /lanterns/i.test(prompt) ? { title: "Lantern check", note: "The lanterns are lit." }
      : /herbs/i.test(prompt) ? { title: "Herb watering", note: "Water the herbs at dawn." } : null;
    return JSON.stringify({ topics: topic ? [{ kind: "open", ...topic }] : [] });
  });
  try {
    const room = await roomFor(gateway, "local", true);
    const topics = async () => (await get(gateway, "local", "/api/agents/pilot/memory")).topics.map(({ title }: { title: string }) => title);

    // A Main turn fills the personal topic list, so the keeper wiring is live for it too.
    gateway.script("Herbs noted.");
    expect((await gateway.send("local", "Water the herbs at dawn.", { clientSendId: "main-1" })).status).toBe(202);
    await vi.waitFor(async () => expect(await topics()).toEqual(["Herb watering"]));

    const personal = async () => ({
      topics: await topics(),
      threads: await get(gateway, "local", "/api/agents/pilot/threads"),
      main: await get(gateway, "local", "/api/agents/pilot/feed"),
      hits: await get(gateway, "local", "/api/agents/pilot/feed/search?q=lanterns"),
      sessions: await get(gateway, "local", "/api/agents/sessions/search?q=lanterns"),
      activity: (await get(gateway, "local", "/api/me/agent-activity")).agents.pilot,
    });
    const before = await personal();

    // A room turn feeds the room's Memory, so the keeper wiring is live in this gateway.
    gateway.script("Eight pears.");
    await post(gateway, "local", room.path + "/messages", { clientSendId: "r1", message: "@pilot Count the pears." });
    await vi.waitFor(async () => expect((await feed(gateway, "local", room.path)).items.at(-1)).toMatchObject({ text: "Eight pears." }));
    await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(2));
    const batches = complete.mock.calls.length;

    const { id } = await post(gateway, "local", room.path + "/threads", {}, 201);
    const thread = room.path + "/threads/" + id;
    gateway.script("The lanterns are lit.");
    await post(gateway, "local", thread + "/messages", { clientSendId: "t1", message: "@pilot Check the lanterns." });
    await vi.waitFor(async () => expect((await feed(gateway, "local", thread)).items.at(-1)).toMatchObject({ text: "The lanterns are lit." }));
    await vi.waitFor(async () => expect((await feed(gateway, "local", thread)).roomRuns).toEqual([]));
    await post(gateway, "local", thread + "/close", { generation: 1 });
    expect((await feed(gateway, "local", room.path)).items.at(-1)).toMatchObject({ text: '[thread "@pilot Check the lanterns." closed] The lanterns are lit.' });

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(complete.mock.calls).toHaveLength(batches);
    expect(keeperInputs.filter((input) => /lanterns/i.test(input))).toEqual([]);
    expect(await personal()).toEqual(before);
    expect(before.topics).toEqual(["Herb watering"]);
  } finally {
    complete.mockRestore();
    await gateway.close();
  }
}, 30_000);

it("seeds a thread opened from an agent answer with that answer, and a '+' thread only up to its creation point", async () => {
  const gateway = await startDurableTestGateway({ enableDurableMode: false });
  try {
    const room = await roomFor(gateway, "local", true);
    gateway.script("Plant the pears in bed one.", "Noted.", "Understood.");
    await post(gateway, "local", room.path + "/messages", { clientSendId: "r1", message: "@pilot Where do the pears go?" });
    await vi.waitFor(async () => expect((await feed(gateway, "local", room.path)).items).toHaveLength(2));
    const fromAnswer = await post(gateway, "local", room.path + "/threads", { messageId: "r_2" }, 201);
    const plus = await post(gateway, "local", room.path + "/threads", {}, 201);
    await post(gateway, "local", room.path + "/messages", { clientSendId: "r2", message: "Later room news." });
    await gateway.restart();

    const first = room.path + "/threads/" + fromAnswer.id;
    expect((await feed(gateway, "local", first)).items).toEqual([]);
    await post(gateway, "local", first + "/messages", { clientSendId: "t1", message: "@pilot And the plums?" });
    await vi.waitFor(async () => expect((await feed(gateway, "local", first)).items.at(-1)).toMatchObject({ role: "assistant", text: "Noted." }));
    const seeded = gateway.callCount() - 1;
    expect(modelInputs(gateway, seeded)!.join("\n\n")).toContain("Plant the pears in bed one.");
    expect(modelInputs(gateway, seeded)!.join("\n\n")).not.toContain("Later room news.");
    expect((await feed(gateway, "local", first)).items.map(({ text }) => text)).toEqual(["@pilot And the plums?", "Noted."]);

    const second = room.path + "/threads/" + plus.id;
    await post(gateway, "local", second + "/messages", { clientSendId: "t2", message: "@pilot Anything else?" });
    await vi.waitFor(async () => expect((await feed(gateway, "local", second)).items.at(-1)).toMatchObject({ role: "assistant", text: "Understood." }));
    const input = modelInputs(gateway, gateway.callCount() - 1)!.join("\n\n");
    expect(input).toContain("@pilot Where do the pears go?");
    expect(input).not.toContain("Later room news.");
    expect(input).toContain("[from Local user via web]\n@pilot Anything else?");
  } finally {
    await gateway.close();
  }
}, 30_000);

it("runs two mentioned agents in one thread, each in its own conversation", async () => {
  const gateway = await startDurableTestGateway({
    enableDurableMode: false, additionalAgents: [{ id: "scout", model: { provider: "faux", model: "fixture" } }],
  });
  try {
    const room = await roomFor(gateway, "local", true);
    await post(gateway, "local", room.path + "/agents", { agentId: "scout" });
    const { id } = await post(gateway, "local", room.path + "/threads", {}, 201);
    const thread = room.path + "/threads/" + id;
    gateway.script("Answer one.", "Answer two.");
    await post(gateway, "local", thread + "/messages", { clientSendId: "t1", message: "@pilot @scout Report in." });
    await vi.waitFor(async () => expect((await feed(gateway, "local", thread)).items.filter(({ role }) => role === "assistant")).toHaveLength(2));
    const items = (await feed(gateway, "local", thread)).items;
    expect(items.filter(({ role }) => role === "assistant").map((item) => "sender" in item ? item.sender : undefined).sort()).toEqual(["pilot", "scout"]);
    expect(items[0]).toMatchObject({ mentions: [{ agentId: "pilot", state: "replied" }, { agentId: "scout", state: "replied" }] });
    expect(gateway.callCount()).toBe(2);
    expect((await feed(gateway, "local", room.path)).items).toEqual([]);
  } finally {
    await gateway.close();
  }
}, 30_000);

it("ends an agent's thread runs when the owner removes it from the room", async () => {
  const release = latch();
  const tool = blockedTool(release);
  const gateway = await startDurableTestGateway({ enableDurableMode: false, fixture: tool.fixture });
  try {
    const room = await roomFor(gateway, "local", true);
    const { id } = await post(gateway, "local", room.path + "/threads", {}, 201);
    const thread = room.path + "/threads/" + id;
    gateway.script({ tool: "hold_orchard" }, "Too late.", "Back again.");
    await post(gateway, "local", thread + "/messages", { clientSendId: "t1", message: "@pilot Wait for the orchard check." });
    await vi.waitFor(() => expect(tool.executions()).toBe(1));
    expect((await gateway.request("local", room.path + "/agents/pilot", { method: "DELETE" })).status).toBe(200);
    await vi.waitFor(async () => expect((await feed(gateway, "local", thread)).roomRuns).toEqual([]));
    await vi.waitFor(() => expect(tool.aborts()).toBe(1));
    release.resolve();
    await new Promise((resolve) => setTimeout(resolve, 150));
    const removed = (await feed(gateway, "local", thread)).items;
    expect(removed.map(({ text }) => text)).toEqual(["@pilot Wait for the orchard check."]);
    expect(removed[0]).toMatchObject({ mentions: [{ agentId: "pilot", state: "ended" }] });
    expect((await get(gateway, "local", room.path + "/threads")).items[0]).toMatchObject({ working: false });

    await post(gateway, "local", room.path + "/agents", { agentId: "pilot" });
    await post(gateway, "local", thread + "/messages", { clientSendId: "t2", message: "@pilot Are you back?" });
    await vi.waitFor(async () => expect((await feed(gateway, "local", thread)).items.at(-1)).toMatchObject({ role: "assistant", text: "Too late." }));
  } finally {
    release.resolve();
    await gateway.close();
  }
}, 30_000);

it("answers a thread mention queued during after-run work after a restart", async () => {
  const afterRun = latch();
  const queued = latch();
  let hold = true;
  const gateway = await startDurableTestGateway({
    enableDurableMode: false,
    fixture: { extension: defineExtension({
      name: "room-after-run-barrier",
      hooks: [hook(GenerationTask, {
        async afterRun(_run, _api, context) {
          if (!hold) return undefined;
          afterRun.resolve();
          await untilAbort(context.abortSignal);
          return undefined;
        },
      })],
    }) },
    afterRoomCommit({ threadId, lastSeq }) {
      if (threadId !== undefined && lastSeq === 3) queued.resolve();
    },
  });
  try {
    const room = await roomFor(gateway, "local", true);
    const { id } = await post(gateway, "local", room.path + "/threads", {}, 201);
    const thread = room.path + "/threads/" + id;
    gateway.script("The first bed is ready.", "The second bed is ready.");
    await post(gateway, "local", thread + "/messages", { clientSendId: "first", message: "@pilot Check the first bed." });
    await afterRun.promise;
    await vi.waitFor(async () => expect((await feed(gateway, "local", thread)).items.at(-1)).toMatchObject({ text: "The first bed is ready." }));
    await post(gateway, "local", thread + "/messages", { clientSendId: "second", message: "@pilot Check the second bed." });
    await queued.promise;
    expect(gateway.callCount()).toBe(1);
    hold = false;
    await gateway.restart();
    await vi.waitFor(async () => expect((await feed(gateway, "local", thread)).items.map(({ text }) => text)).toEqual([
      "@pilot Check the first bed.", "The first bed is ready.", "@pilot Check the second bed.", "The second bed is ready.",
    ]));
    expect(modelInputs(gateway, 1)?.at(-1)).toBe("[from Local user via web]\n@pilot Check the second bed.");
    expect(gateway.callCount()).toBe(2);
    expect((await feed(gateway, "local", thread)).roomQueued).toEqual([]);
  } finally {
    await gateway.close();
  }
}, 20_000);

it("starts a thread conversation after a restart for a mention that was never delivered", async () => {
  let hold = true;
  const gateway = await startDurableTestGateway({
    enableDurableMode: false,
    async beforeRoomCommit({ threadId }, signal) {
      if (hold && threadId !== undefined) await untilAbort(signal);
    },
  });
  try {
    const room = await roomFor(gateway, "local", true);
    const { id } = await post(gateway, "local", room.path + "/threads", {}, 201);
    const thread = room.path + "/threads/" + id;
    await post(gateway, "local", thread + "/messages", { clientSendId: "t1", message: "@pilot Check the pears." });
    await vi.waitFor(async () => expect((await feed(gateway, "local", thread)).roomQueued).toHaveLength(1));
    hold = false;
    await gateway.restart();
    await vi.waitFor(async () => expect((await feed(gateway, "local", thread)).items.at(-1)).toMatchObject({
      role: "assistant", text: "The seedlings are ready.",
    }));
    expect(gateway.callCount()).toBe(1);
  } finally {
    await gateway.close();
  }
}, 20_000);

it("streams a thread feed over WebSocket with frames that name the room and the thread", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, enableDurableMode: false });
  try {
    const room = await sharedRoom(gateway);
    const first = await post(gateway, "alice", room.path + "/threads", {}, 201);
    const second = await post(gateway, "alice", room.path + "/threads", {}, 201);
    const bob = await gateway.socket("bob");
    const texts = () => bob.events.flatMap((frame) => frame.type === "feed_snapshot" ? frame.items : frame.type === "feed_delta" ? frame.upsert : [])
      .map((item) => item.text);

    bob.send({ type: "subscribeRoomFeed", roomId: room.id, threadId: first.id });
    await vi.waitFor(() => expect(bob.events[0]).toMatchObject({ type: "feed_snapshot", roomId: room.id, threadId: first.id, items: [] }));
    await post(gateway, "alice", room.path + "/threads/" + first.id + "/messages", { clientSendId: "a1", message: "Friday." });
    await vi.waitFor(() => expect(bob.events[1]).toMatchObject({ type: "feed_delta", roomId: room.id, threadId: first.id, upsert: [{ id: "t_1", text: "Friday." }] }));
    await post(gateway, "alice", room.path + "/messages", { clientSendId: "r1", message: "Room news." });
    await post(gateway, "alice", room.path + "/threads/" + second.id + "/messages", { clientSendId: "a2", message: "Other thread." });
    await bob.flush();
    expect(bob.events).toHaveLength(2);

    // Switching feeds replaces the subscription: only the new scope's frames arrive, each naming its own scope.
    bob.send({ type: "subscribeRoomFeed", roomId: room.id });
    await vi.waitFor(() => expect(bob.events[2]).toMatchObject({ type: "feed_snapshot", roomId: room.id, items: [{ text: "Room news." }] }));
    expect(bob.events[2]).not.toHaveProperty("threadId");
    await post(gateway, "alice", room.path + "/threads/" + first.id + "/messages", { clientSendId: "a3", message: "Late thread news." });
    await bob.flush();
    expect(bob.events).toHaveLength(3);

    bob.send({ type: "subscribeRoomFeed", roomId: room.id, threadId: second.id });
    await vi.waitFor(() => expect(bob.events[3]).toMatchObject({ type: "feed_snapshot", threadId: second.id, items: [{ text: "Other thread." }] }));
    await post(gateway, "alice", room.path + "/threads/" + first.id + "/messages", { clientSendId: "a4", message: "Still the first thread." });
    await post(gateway, "alice", room.path + "/messages", { clientSendId: "r2", message: "More room news." });
    await post(gateway, "alice", room.path + "/threads/" + second.id + "/messages", { clientSendId: "a5", message: "Second again." });
    await vi.waitFor(() => expect(texts()).toContain("Second again."));
    expect(bob.events.slice(3).every((frame) => "threadId" in frame && frame.threadId === second.id)).toBe(true);
    expect(texts()).not.toContain("Still the first thread.");
    expect(texts()).not.toContain("More room news.");

    const carol = await gateway.socket("carol");
    carol.send({ type: "subscribeRoomFeed", roomId: room.id, threadId: first.id });
    await vi.waitFor(() => expect(carol.events).toEqual([{ type: "error", message: "Room not found" }]));
    bob.send({ type: "subscribeRoomFeed", roomId: room.id, threadId: "missing" });
    await vi.waitFor(() => expect(bob.events.at(-1)).toEqual({ type: "error", message: "Thread not found" }));

    bob.send({ type: "subscribeRoomFeed", roomId: room.id, threadId: first.id });
    await vi.waitFor(() => expect(bob.events.at(-1)).toMatchObject({ type: "feed_snapshot", threadId: first.id }));
    expect((await gateway.request("alice", room.path + "/members/" + gateway.accountId("bob"), { method: "DELETE" })).status).toBe(200);
    await vi.waitFor(() => expect(bob.events.at(-1)).toEqual({ type: "feed_end", roomId: room.id, threadId: first.id, reason: "forbidden" }));
  } finally {
    await gateway.close();
  }
}, 30_000);

it("validates room file ownership and projects stored metadata in the thread feed", async () => {
  const gateway = await startDurableTestGateway({ enableDurableMode: false });
  try {
    const room = await roomFor(gateway, "local");
    const other = await roomFor(gateway, "local");
    async function upload(scope: string, name: string) {
      const body = new FormData();
      body.set("file", new File(["Pear forecast"], name, { type: "text/plain" }));
      const response = await gateway.request("local", scope + "/files", { method: "POST", body });
      expect(response.status).toBe(201);
      return (await response.json() as { id: string }).id;
    }
    const localId = await upload(room.path, "forecast.txt");
    const foreignId = await upload(other.path, "foreign.txt");
    const created = await post(gateway, "local", room.path + "/threads", {}, 201);
    const thread = room.path + "/threads/" + created.id;
    const message = (fileId: string) => ({
      clientSendId: "file-send", message: "Forecast", attachments: [{ fileId }],
    });
    await post(gateway, "local", thread + "/messages", message("unknown"), 400);
    await post(gateway, "local", thread + "/messages", message(foreignId), 400);
    await post(gateway, "local", thread + "/messages", message(localId));
    expect((await feed(gateway, "local", thread)).items).toMatchObject([
      { text: "Forecast\n\nAttachments: forecast.txt", attachments: [{ fileId: localId, filename: "forecast.txt", mimeType: "text/plain" }] },
    ]);
  } finally {
    await gateway.close();
  }
}, 20_000);
