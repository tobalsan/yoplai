import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createSession, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { DmChannelInput, ExtensionContext, FeedWindow } from "@yoplai/shared";
import { expect, it, vi } from "vitest";
import { ThreadMap, ThreadNoteEntry } from "../durable/state.js";
import { durableStorePath } from "../durable/store-path.js";
import { sessionHistoryExtension } from "../session-history/index.js";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

type Gateway = Awaited<ReturnType<typeof startDurableTestGateway>>;
type User = Parameters<Gateway["request"]>[0];
type Thread = {
  id: string;
  title: string;
  preview: string;
  createdAt: number;
  order: number;
  lastActivityAt: number;
  closed: boolean;
  generation: number;
  dashboardId?: string;
  forkedFrom?: string;
};

const agent = "/api/agents/pilot";
const threads = agent + "/threads";

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function post(gateway: Gateway, path: string, body: object, user: User = "local") {
  return gateway.request(user, path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function create(gateway: Gateway, body = {}, user: User = "local") {
  const response = await post(gateway, threads, body, user);
  expect(response.status).toBe(201);
  return await response.json() as Thread;
}

it("creates and lists an empty thread with a dashboard reference", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const thread = await create(gateway, { dashboardId: " draft/board " });
    expect(thread).toEqual({
      id: expect.any(String),
      title: "New thread",
      preview: "",
      createdAt: expect.any(Number),
      order: thread.createdAt,
      lastActivityAt: thread.createdAt,
      closed: false,
      generation: 1,
      dashboardId: " draft/board ",
    });
    expect(thread.id).toBeTruthy();
    const list = await gateway.request("local", threads);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual([thread]);
  } finally {
    await gateway.close();
  }
}, 20_000);

async function feed(gateway: Gateway, id?: string, user: User = "local") {
  const response = await gateway.request(user, agent + "/feed" + (id === undefined ? "" : "?thread=" + id));
  expect(response.status).toBe(200);
  return await response.json() as FeedWindow;
}

it("accepts a thread send and its retry while the original turn is still running", async () => {
  const gateway = await startDurableTestGateway();
  const started = deferred<void>();
  const reply = deferred<string>();
  const answer = "The kiln has cooled.";
  try {
    gateway.script(() => {
      started.resolve();
      return reply.promise;
    });
    const thread = await create(gateway);
    const options = { sessionId: "thread:" + thread.id, clientSendId: "kiln-check" };
    const sendMessage = () => gateway.postMessage("local", "Check the kiln.", options);
    const acknowledge = async (response: Promise<Response>) => {
      const accepted = await Promise.race([response, setTimeout(1_000).then(() => {
        throw new Error("No acknowledgement within one second");
      })]);
      expect(accepted.status).toBe(202);
      const body = await accepted.json();
      expect(body).toEqual({ status: "accepted", submissionId: expect.any(Number) });
      return body;
    };

    const sending = sendMessage();
    const accepted = await acknowledge(sending);
    await started.promise;
    expect((await feed(gateway, thread.id)).live).toBeTruthy();
    expect(await acknowledge(sendMessage())).toEqual(accepted);

    reply.resolve(answer);
    await vi.waitFor(async () => {
      const page = await feed(gateway, thread.id);
      expect(page.live).toBeNull();
      expect(page.items.map(({ role, text }) => ({ role, text }))).toEqual([
        { role: "user", text: "Check the kiln." },
        { role: "assistant", text: answer },
      ]);
    });
    expect(gateway.callCount()).toBe(1);
  } finally {
    reply.resolve(answer);
    await gateway.close();
  }
}, 20_000);

it("shows a failed model turn in the thread feed after admission", async () => {
  const gateway = await startDurableTestGateway();
  try {
    gateway.script({ errorMessage: "Provider is not configured: faux" });
    const thread = await create(gateway);
    const response = await gateway.postMessage("local", "Check the stock.", {
      sessionId: "thread:" + thread.id, clientSendId: "stock-failure",
    });
    expect(response.status).toBe(202);
    await vi.waitFor(async () => expect(await feed(gateway, thread.id)).toMatchObject({
      live: null,
      items: [
        { role: "user", text: "Check the stock." },
        { role: "failure", kind: "provider_not_configured", text: "The model provider is not configured for this agent." },
      ],
    }));
  } finally {
    await gateway.close();
  }
}, 20_000);

async function send(gateway: Gateway, text: string, id?: string, user: User = "local") {
  const response = await gateway.send(user, text, { clientSendId: randomUUID(), ...(id && { sessionId: "thread:" + id }) });
  expect(response.status, await response.clone().text()).toBe(202);
  return response;
}

function requestText(gateway: Gateway, index = -1) {
  return gateway.requests.at(index)?.messages.filter(({ role }) => role === "user" || role === "assistant").map((message) =>
    typeof message.content === "string" ? message.content :
      message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n"));
}

it("titles a fork from its own first exchange and publishes the change after persistence", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  const { resetSessionAutoTitleDepsForTests, setSessionAutoTitleDepsForTests } = await import("../maintenance/session-auto-title.js");
  const generated = deferred<string>();
  const complete = vi.fn(() => generated.promise);
  setSessionAutoTitleDepsForTests({ complete });
  try {
    gateway.script("The kiln is ready.", "Try a matte glaze.", "Test a second coat.");
    await send(gateway, "Check the kiln.", undefined, "alice");
    const fork = (await feed(gateway, undefined, "alice")).items.at(-1)!;
    const thread = await create(gateway, { messageId: fork.id }, "alice");
    const observer = await gateway.subscribe("alice");
    const sessionId = "thread:" + thread.id;
    const updates = () => observer.events.filter((event) => event.type === "history_updated" && event.sessionId === sessionId);
    const list = async () => (await (await gateway.request("alice", threads)).json()) as Thread[];

    await send(gateway, "How should I glaze the tile?", thread.id, "alice");
    await vi.waitFor(() => expect(updates()).toHaveLength(1));
    expect(await list()).toMatchObject([{ id: thread.id, title: "How should I glaze the tile?" }]);
    await vi.waitFor(() => expect(complete).toHaveBeenCalledWith(expect.objectContaining({
      agentId: "pilot", userId: gateway.accountId("alice"), sessionId,
      prompt: "User: How should I glaze the tile?\n\nAssistant: Try a matte glaze.",
    })));

    await send(gateway, "What about a second coat?", thread.id, "alice");
    await vi.waitFor(() => expect(updates()).toHaveLength(2));
    generated.resolve('"Matte Glaze for Tile."');
    await vi.waitFor(() => expect(updates()).toHaveLength(3));
    expect(await list()).toMatchObject([{ id: thread.id, title: "Matte Glaze for Tile" }]);
    expect(complete).toHaveBeenCalledTimes(1);

    await gateway.restart();
    expect(await list()).toMatchObject([{ id: thread.id, title: "Matte Glaze for Tile" }]);
  } finally {
    generated.resolve("");
    resetSessionAutoTitleDepsForTests();
    await gateway.close();
  }
}, 20_000);

it("renames an open or closed thread and keeps the title across a restart", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  const { resetSessionAutoTitleDepsForTests, setSessionAutoTitleDepsForTests } = await import("../maintenance/session-auto-title.js");
  setSessionAutoTitleDepsForTests({ complete: async () => null });
  try {
    const thread = await create(gateway, {}, "alice");
    gateway.script("Use a matte glaze.");
    await send(gateway, "How do I glaze tile?", thread.id, "alice");
    await idle(gateway, thread.id, "alice");
    const rename = (id: string, body: object, user: User = "alice") => post(gateway, threads + "/" + id + "/rename", body, user);
    const list = async () => (await (await gateway.request("alice", threads)).json()) as Thread[];

    const renamed = await rename(thread.id, { title: "  Glaze plan\nsecond line  " });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({ id: thread.id, title: "Glaze plan" });
    expect(await list()).toMatchObject([{ id: thread.id, title: "Glaze plan", closed: false }]);

    const long = await rename(thread.id, { title: "k".repeat(100) });
    expect((await long.json()).title).toBe("k".repeat(80));

    const closed = await post(gateway, threads + "/" + thread.id + "/close", { generation: thread.generation }, "alice");
    expect(closed.status).toBe(200);
    const again = await rename(thread.id, { title: "Kiln notes" });
    expect(await again.json()).toMatchObject({ title: "Kiln notes", closed: true });

    await gateway.restart();
    expect(await list()).toMatchObject([{ id: thread.id, title: "Kiln notes", closed: true }]);
  } finally {
    resetSessionAutoTitleDepsForTests();
    await gateway.close();
  }
}, 20_000);

it("never replaces a user's title with a generated one that was still pending", async () => {
  const gateway = await startDurableTestGateway();
  const { resetSessionAutoTitleDepsForTests, setSessionAutoTitleDepsForTests } = await import("../maintenance/session-auto-title.js");
  const generated = deferred<string>();
  const complete = vi.fn(() => generated.promise);
  setSessionAutoTitleDepsForTests({ complete });
  try {
    const thread = await create(gateway);
    gateway.script("Fire it slowly.");
    await send(gateway, "How do I fire the kiln?", thread.id);
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));

    const renamed = await post(gateway, threads + "/" + thread.id + "/rename", { title: "My kiln notes" });
    expect(renamed.status).toBe(200);
    generated.resolve("Kiln Firing Schedule");
    await setTimeout(200);
    expect(await (await gateway.request("local", threads)).json()).toMatchObject([{ id: thread.id, title: "My kiln notes" }]);
  } finally {
    generated.resolve("");
    resetSessionAutoTitleDepsForTests();
    await gateway.close();
  }
}, 20_000);

it("refuses to rename Main, blank titles, bad bodies and other users' threads", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const thread = await create(gateway, {}, "alice");
    const rename = (id: string, body: object, user: User = "alice") => post(gateway, threads + "/" + id + "/rename", body, user);

    const main = await rename("main", { title: "Mine" });
    expect(main.status).toBe(400);
    expect(await main.json()).toEqual({ error: "Main cannot be renamed" });
    expect((await rename(thread.id, { title: " \n " })).status).toBe(400);
    const bad = await rename(thread.id, { title: 7 });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "Invalid thread request" });
    expect((await rename(thread.id, { title: "Not yours" }, "bob")).status).toBe(404);
    expect(await (await gateway.request("alice", threads)).json()).toMatchObject([{ id: thread.id, title: "New thread" }]);
  } finally {
    await gateway.close();
  }
}, 20_000);

it("keeps an explicit dashboard title and retries a failed generation without a subscriber", async () => {
  const gateway = await startDurableTestGateway();
  const { resetSessionAutoTitleDepsForTests, setSessionAutoTitleDepsForTests } = await import("../maintenance/session-auto-title.js");
  const complete = vi.fn()
    .mockRejectedValueOnce(new Error("Title service unavailable"))
    .mockResolvedValue("Kiln Firing Checklist");
  setSessionAutoTitleDepsForTests({ complete });
  try {
    const dashboard = await create(gateway, { title: "Kiln dashboard", dashboardId: "kiln/board" });
    const untitled = await create(gateway);
    const list = async () => (await (await gateway.request("local", threads)).json()) as Thread[];
    const title = async (id: string) => (await list()).find((thread) => thread.id === id)?.title;
    gateway.script("The board is ready.", "Start with the firing temperature.", "Check the timer too.");

    await send(gateway, "Any dashboard updates?", dashboard.id);
    expect(await title(dashboard.id)).toBe("Kiln dashboard");
    await send(gateway, "How do I fire the kiln?", untitled.id);
    expect((await feed(gateway, untitled.id)).items.at(-1)).toMatchObject({ role: "assistant", text: "Start with the firing temperature." });
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    expect(complete.mock.calls[0]?.[0]).toMatchObject({ sessionId: "thread:" + untitled.id });
    expect(await title(untitled.id)).toBe("How do I fire the kiln?");

    await send(gateway, "What else should I check?", untitled.id);
    await vi.waitFor(async () => expect(await title(untitled.id)).toBe("Kiln Firing Checklist"));
    expect(await title(dashboard.id)).toBe("Kiln dashboard");
    expect(complete).toHaveBeenCalledTimes(2);
  } finally {
    resetSessionAutoTitleDepsForTests();
    await gateway.close();
  }
}, 20_000);

it("delivers a thread image to the model and persists one isolated attachment entry", async () => {
  const gateway = await startDurableTestGateway();
  try {
    gateway.script("The kiln is ready.", "The tile is glazed.", "The kiln is still ready.");
    await send(gateway, "Set up the kiln.");
    const thread = await create(gateway);
    const inbound = path.join(gateway.home, "media", "inbound");
    await fs.mkdir(inbound, { recursive: true });
    const image = path.join(inbound, "upload.png");
    const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=";
    await fs.writeFile(image, Buffer.from(pixel, "base64"));
    const options = {
      sessionId: "thread:" + thread.id,
      clientSendId: "glaze-image",
      attachments: [{ path: image, mimeType: "image/png", filename: "tile.png" }],
    };
    const sent = await gateway.send("local", "Check this tile.", options);
    expect(sent.status, await sent.clone().text()).toBe(202);
    expect(await sent.json()).toMatchObject({ status: "accepted", submissionId: expect.any(Number) });
    const prompt = gateway.requests[1]?.messages.filter(({ role }) => role === "user").at(-1)?.content;
    expect(prompt).toEqual(expect.arrayContaining([
      { type: "text", text: expect.stringContaining("Check this tile.") },
      { type: "image", mimeType: "image/png", data: pixel },
    ]));

    await fs.unlink(image);
    const retry = await gateway.send("local", "Check this tile.", options);
    expect(retry.status, await retry.text()).toBe(202);
    const outside = path.join(gateway.home, "outside.txt");
    await fs.writeFile(outside, "Fixture outside the inbound directory.");
    const rejected = await gateway.send("local", "Do not save this.", {
      ...options,
      clientSendId: "outside-file",
      attachments: [{ path: outside, mimeType: "text/plain" }],
    });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: "Attachment is missing or outside the inbound media directory." });
    expect(gateway.callCount()).toBe(2);
    expect((await feed(gateway, thread.id)).items).toMatchObject([
      { role: "user", text: "Check this tile.\n\nAttachments: tile.png" },
      { role: "assistant", text: "The tile is glazed." },
    ]);

    await send(gateway, "Check the kiln again.");
    expect((await feed(gateway)).items.map(({ text }) => text)).toEqual([
      "Set up the kiln.", "The kiln is ready.", "Check the kiln again.", "The kiln is still ready.",
    ]);
    const mainPrompts = JSON.stringify([gateway.requests[0]?.messages, gateway.requests[2]?.messages]);
    expect(mainPrompts).not.toContain("Check this tile.");
    expect(mainPrompts).not.toContain("tile.png");
    expect(mainPrompts).not.toContain('"type":"image"');
  } finally {
    await gateway.close();
  }
}, 20_000);

it("starts an empty thread with the owner's memory and isolates its chat from Main", async () => {
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({ keeper: { idleMs: 60_000, turns: 1, onBatch } });
  const { resetSessionAutoTitleDepsForTests, setSessionAutoTitleDepsForTests } = await import("../maintenance/session-auto-title.js");
  setSessionAutoTitleDepsForTests({ complete: async () => null });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue(JSON.stringify({
    topics: [{ kind: "decision", title: "Kiln", note: "Fire on Friday." }],
  }));
  try {
    gateway.script("Friday is booked.", "Try glazing a cup.", "Main is ready.");
    await send(gateway, "Book the kiln.");
    await vi.waitFor(() => expect(onBatch).toHaveBeenCalledWith("committed"));
    const thread = await create(gateway);
    const sent = await send(gateway, "Explore a glaze.", thread.id);
    expect(await sent.json()).toMatchObject({ status: "accepted", submissionId: expect.any(Number) });
    expect(requestText(gateway)).toEqual([
      expect.stringContaining("- Decision: Kiln: Fire on Friday."),
      expect.stringContaining("\nExplore a glaze."),
    ]);
    const threadFeed = await feed(gateway, thread.id);
    expect(threadFeed.items.map(({ text }) => text)).toEqual(["Explore a glaze.", "Try glazing a cup."]);
    expect((await (await gateway.request("local", threads)).json())[0]).toMatchObject({
      title: "Explore a glaze.", preview: "Try glazing a cup.", lastActivityAt: threadFeed.items.at(-1)?.timestamp,
    });
    await send(gateway, "Return to the booking.");
    expect(requestText(gateway)).toEqual([
      expect.stringContaining("\nBook the kiln."), "Friday is booked.", expect.stringContaining("\nReturn to the booking."),
    ]);
    await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(2));
    expect(complete.mock.calls[1]?.[0].prompt).toContain("Return to the booking.");
    expect(complete.mock.calls.flatMap(([request]) => request.prompt)).not.toEqual(expect.arrayContaining([expect.stringContaining("Explore a glaze.")]));
  } finally {
    await gateway.close();
    complete.mockRestore();
    resetSessionAutoTitleDepsForTests();
  }
}, 20_000);

it("forks the complete settled Main answer, keeps its message IDs and lists only own activity", async () => {
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({
    extraYaml: "toolDeferral: { enabled: false }", keeper: { idleMs: 60_000, turns: 1, onBatch },
    fixture: { extension: defineExtension({
      name: "stockroom",
      tools: [defineTool({
        name: "check_stock", description: "Check the stockroom.", parameters: { type: "object" },
        execute: async () => ({ output: [{ type: "text", text: "Stockroom checked." }] }),
      })],
    }) },
  });
  const { resetSessionAutoTitleDepsForTests, setSessionAutoTitleDepsForTests } = await import("../maintenance/session-auto-title.js");
  setSessionAutoTitleDepsForTests({ complete: async () => null });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue(JSON.stringify({
    topics: [{ kind: "decision", title: "Inventory", note: "Count shelves monthly." }],
  }));
  const held = deferred<string>();
  try {
    gateway.script(
      ["Checking the plan.", { tool: "check_stock", id: "plan" }],
      ["Checking the topics.", { tool: "check_stock", id: "topics" }],
      () => held.promise,
      "Main moved on.",
      "Check the east shelf.",
    );
    const sending = send(gateway, "Review the stockroom.");
    let inheritedId = "";
    await vi.waitFor(async () => {
      expect(gateway.requests).toHaveLength(3);
      const snapshot = await feed(gateway);
      const answer = snapshot.items.find(({ role }) => role === "assistant");
      expect(answer?.text).toContain("Checking the topics.");
      inheritedId = answer!.id;
    });
    const running = await post(gateway, threads, { messageId: inheritedId });
    expect(running.status).toBe(409);
    expect(await running.json()).toEqual({ error: "Message is still running" });

    held.resolve("The stockroom is ready.");
    await sending;
    await vi.waitFor(() => expect(onBatch).toHaveBeenCalledWith("committed"));
    const inherited = (await feed(gateway)).items;
    expect(inherited.at(-1)).toMatchObject({
      id: inheritedId, text: "Checking the plan.\nChecking the topics.\nThe stockroom is ready.", toolCallCount: 2,
    });
    await send(gateway, "Main-only follow-up.");
    const fork = await create(gateway, { messageId: inheritedId });
    expect(fork).toMatchObject({
      forkedFrom: inheritedId, title: "New thread", preview: "Checking the plan.", lastActivityAt: fork.createdAt,
    });
    expect((await feed(gateway, fork.id)).items).toEqual(inherited);

    await send(gateway, "Inspect a shelf.\nSecond line.", fork.id);
    const history = gateway.requests.at(-1)?.messages ?? [];
    expect(history.flatMap((message) => message.role === "toolResult" ? [message.toolCallId] : [])).toEqual(["plan", "topics"]);
    expect(requestText(gateway)?.slice(-3)).toEqual([
      "The stockroom is ready.",
      expect.stringContaining("- Decision: Inventory: Count shelves monthly."),
      expect.stringContaining("\nInspect a shelf.\nSecond line."),
    ]);
    expect(requestText(gateway)?.join("\n")).not.toContain("Main-only follow-up.");
    const items = (await feed(gateway, fork.id)).items;
    expect(items.slice(0, 2)).toEqual(inherited);
    const lastMain = (await feed(gateway)).items.at(-1)!;
    expect(Number(items[2]?.id.slice(2))).toBeGreaterThan(Number(lastMain.id.slice(2)));
    expect((await (await gateway.request("local", threads)).json())[0]).toMatchObject({
      title: "Inspect a shelf.", preview: "Check the east shelf.", lastActivityAt: items.at(-1)?.timestamp,
    });
    const detail = await gateway.request("local", agent + "/feed/messages/" + inheritedId + "?thread=" + fork.id);
    expect(await detail.json()).toMatchObject({
      id: inheritedId, toolCalls: [{ id: "plan", status: "done" }, { id: "topics", status: "done" }],
    });
    const search = await gateway.request("local", agent + "/feed/search?q=east+shelf&thread=" + fork.id);
    expect(await search.json()).toMatchObject({ hits: [{ id: items.at(-1)?.id }] });
    const missing = await post(gateway, threads, { messageId: "m_999999" });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "Message not found" });

    await idle(gateway, fork.id);
    await close(gateway, fork);
    expect(await (await gateway.request("local", threads)).json()).toMatchObject([{ id: fork.id, closed: true }]);
    expect(await reopen(gateway, fork.id)).toMatchObject({ id: fork.id, closed: false });
    expect((await feed(gateway, fork.id)).items.at(-1)).toMatchObject({ role: "assistant", text: "Check the east shelf." });
  } finally {
    held.resolve("Released.");
    await gateway.close();
    complete.mockRestore();
    resetSessionAutoTitleDepsForTests();
  }
}, 20_000);

async function idle(gateway: Gateway, id: string, user: User = "local") {
  await vi.waitFor(async () => expect((await feed(gateway, id, user)).live).toBeNull());
}

async function close(gateway: Gateway, thread: Thread, user: User = "local") {
  const response = await post(gateway, threads + "/" + thread.id + "/close", { generation: thread.generation }, user);
  expect(response.status, await response.clone().text()).toBe(200);
  return await response.json() as Thread;
}

async function reopen(gateway: Gateway, id: string, user: User = "local") {
  const response = await post(gateway, threads + "/" + id + "/reopen", {}, user);
  expect(response.status, await response.clone().text()).toBe(200);
  return await response.json() as Thread;
}

it("persists the submitted open-tab order without changing closed, unlisted or other users' threads", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const first = await create(gateway, { title: "First" }, "alice");
    const second = await create(gateway, { title: "Second" }, "alice");
    const unlisted = await create(gateway, { title: "Unlisted" }, "alice");
    const archive = await create(gateway, {}, "alice");
    await send(gateway, "Archive this conversation.", archive.id, "alice");
    await idle(gateway, archive.id, "alice");
    const closed = await close(gateway, archive, "alice");
    const other = await create(gateway, {}, "bob");

    const response = await post(gateway, threads + "/order", {
      ids: [second.id, "unknown", closed.id, other.id, first.id],
    }, "alice");
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    await gateway.restart();
    const alice = await gateway.request("alice", threads);
    expect(alice.status).toBe(200);
    expect(await alice.json()).toEqual(expect.arrayContaining([
      { ...first, order: second.order },
      { ...second, order: first.order },
      unlisted,
      closed,
    ]));
    const bob = await gateway.request("bob", threads);
    expect(await bob.json()).toEqual([other]);
  } finally {
    await gateway.close();
  }
}, 20_000);

it("places concurrent creates and a reopen strictly after existing open tabs at the same time", async () => {
  const now = 1_800_000_000_000;
  const gateway = await startDurableTestGateway({ now: () => now });
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const existing = await create(gateway, { title: "Existing" });
    const [first, second] = await Promise.all([create(gateway), create(gateway)]);
    expect(existing.order).toBe(now);
    expect([first.order, second.order].sort()).toEqual([now + 1, now + 2]);

    await send(gateway, "Keep this conversation.", existing.id);
    await idle(gateway, existing.id);
    await close(gateway, existing);
    const reopened = await reopen(gateway, existing.id);
    expect(reopened).toMatchObject({ id: existing.id, createdAt: now, order: now + 3 });
    expect(await reopen(gateway, existing.id)).toEqual(reopened);
  } finally {
    clock.mockRestore();
    await gateway.close();
  }
}, 20_000);

it("reads legacy creation times and can reverse two tied legacy tabs without shifting another tab", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const clay = await create(gateway, { title: "Clay" });
    const glaze = await create(gateway, { title: "Glaze" });
    const kiln = await create(gateway, { title: "Kiln" });
    const legacyTime = 1_700_000_000_000;
    const storage = await openNodeSqliteStorage(durableStorePath(gateway.home, "pilot"));
    const fixture = createSession(storage);
    try {
      await fixture.commit(async (tx) => {
        const { threads } = await tx.doc(ThreadMap);
        for (const { id } of [clay, glaze]) {
          const row = threads[id]!;
          row.createdAt = legacyTime;
          delete row.tabOrder;
        }
      }, BACKGROUND_CONTEXT);
    } finally {
      await fixture.close(BACKGROUND_CONTEXT);
    }
    await gateway.restart();
    const list = async () => {
      const response = await gateway.request("local", threads);
      expect(response.status).toBe(200);
      return await response.json() as Thread[];
    };
    expect(await list()).toMatchObject([
      { id: kiln.id, order: kiln.order },
      { id: clay.id, order: legacyTime },
      { id: glaze.id, order: legacyTime },
    ]);
    expect((await post(gateway, threads + "/order", { ids: [glaze.id, clay.id] })).status).toBe(204);
    expect(await list()).toMatchObject([
      { id: kiln.id, order: kiln.order },
      { id: clay.id, order: legacyTime + 1 },
      { id: glaze.id, order: legacyTime },
    ]);
  } finally {
    await gateway.close();
  }
}, 20_000);

function toolText(gateway: Gateway, id: string) {
  const result = gateway.requests.at(-1)?.messages.find((message) => message.role === "toolResult" && message.toolCallId === id);
  if (result?.role !== "toolResult") throw new Error("Missing result for " + id);
  expect(result.isError).toBe(false);
  const block = result.content[0];
  if (block?.type !== "text") throw new Error("Missing text result for " + id);
  return block.text;
}

it("deletes threads closed before their first user turn without leaving a Main close row or Memory digest", async () => {
  const gateway = await startDurableTestGateway();
  try {
    gateway.script("Pears are ripe.", "Use the cold room.", "Noted.");
    await send(gateway, "Check the pears.");
    await vi.waitFor(async () => expect((await feed(gateway)).live).toBeNull());
    const answer = (await feed(gateway)).items.find(({ role }) => role === "assistant")!;
    const empty = await close(gateway, await create(gateway, { dashboardId: "pears/board" }));
    const fork = await close(gateway, await create(gateway, { messageId: answer.id }));
    const used = await create(gateway, { title: "Storage" });
    await send(gateway, "Where do they go?", used.id);
    await idle(gateway, used.id);
    await close(gateway, used);
    expect([empty.closed, fork.closed]).toEqual([true, true]);

    const expectOnlyUsedThread = async () => {
      const response = await gateway.request("local", threads);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject([{ id: used.id, closed: true }]);
      expect((await post(gateway, threads + "/" + fork.id + "/reopen", {})).status).toBe(404);
    };
    await expectOnlyUsedThread();

    const closes = (await feed(gateway)).items.filter((item) => item.role === "event" && item.kind === "thread-closed");
    expect(closes).toMatchObject([{ threadId: used.id, title: "Storage", text: "Use the cold room." }]);
    await send(gateway, "Anything else?");
    expect(requestText(gateway)?.filter((text) => text.includes(" closed] "))).toEqual(['[thread "Storage" closed] Use the cold room.']);
    const { topics } = await (await gateway.request("local", agent + "/memory")).json();
    expect(topics.filter((topic: { kind: string }) => topic.kind === "digest").map((topic: { threadId?: string }) => topic.threadId)).toEqual([used.id]);
    await gateway.restart();
    await expectOnlyUsedThread();
  } finally {
    await gateway.close();
  }
}, 20_000);

it("deletes a closed thread from the owner’s list", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const thread = await create(gateway, { title: "Remove this" });
    await send(gateway, "Keep a note for now.", thread.id);
    await idle(gateway, thread.id);
    await close(gateway, thread);
    const kept = await create(gateway, { title: "Keep this" });
    const before = await gateway.request("local", threads);
    expect(await before.json()).toEqual(expect.arrayContaining([kept, expect.objectContaining({ id: thread.id, closed: true })]));

    const response = await gateway.request("local", threads + "/" + thread.id, { method: "DELETE" });
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    const after = await gateway.request("local", threads);
    expect(await after.json()).toEqual([kept]);
  } finally {
    await gateway.close();
  }
}, 20_000);

it("keeps deleted thread digests in Memory without an open-thread link", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const used = async (title: string) => {
      const thread = await create(gateway, { title });
      await send(gateway, "Pick a glaze.", thread.id);
      await idle(gateway, thread.id);
      return close(gateway, thread);
    };
    gateway.script("Use the matte glaze.", "Use the gloss glaze.");
    const removed = await used("Old glaze");
    const kept = await used("Fresh glaze");
    const path = threads + "/" + removed.id;
    const before = (await feed(gateway)).items.find((item) => item.role === "event" && item.kind === "thread-closed" && item.threadId === removed.id);
    expect(before).toMatchObject({ closeKey: expect.any(String) });
    if (before?.role !== "event" || before.kind !== "thread-closed") throw new Error("Missing close row");
    const observer = await gateway.socket();
    observer.send({ type: "subscribeFeed", agentId: "pilot", limit: 1 });
    await vi.waitFor(() => expect(observer.events).toContainEqual(expect.objectContaining({
      type: "feed_snapshot", items: [expect.objectContaining({ threadId: kept.id })],
    })));
    expect((await gateway.request("local", path, { method: "DELETE" })).status).toBe(204);
    await vi.waitFor(() => expect(observer.events).toContainEqual(expect.objectContaining({
      type: "feed_delta", upsert: [], revokedCloseKeys: [before.closeKey],
    })));

    const response = await gateway.request("local", agent + "/memory");
    expect(response.status).toBe(200);
    const { topics } = await response.json();
    expect(topics).toContainEqual(expect.objectContaining({ kind: "digest", title: "Fresh glaze", threadId: kept.id }));
    const oldDigest = topics.find((topic: { title: string }) => topic.title === "Old glaze");
    expect(oldDigest).toMatchObject({ kind: "digest", note: "Use the matte glaze." });
    expect(oldDigest).not.toHaveProperty("threadId");
    const { items } = await feed(gateway);
    const oldEvent = items.find((item) => item.role === "event" && item.kind === "thread-closed" && item.title === "Old glaze");
    expect(oldEvent).toMatchObject({ text: "Use the matte glaze." });
    expect(oldEvent).not.toHaveProperty("threadId");
  } finally {
    await gateway.close();
  }
}, 20_000);

it("preserves a tombstone and rejects operations on a deleted thread after restart", async () => {
  const deletedAt = 1_790_000_000_000;
  const gateway = await startDurableTestGateway({ now: () => deletedAt });
  try {
    const thread = await create(gateway, { title: "Archive in place" });
    await send(gateway, "Archive these notes.", thread.id);
    await idle(gateway, thread.id);
    await close(gateway, thread);
    const path = threads + "/" + thread.id;
    expect((await gateway.request("local", path, { method: "DELETE" })).status).toBe(204);
    await gateway.restart();

    expect(await (await gateway.request("local", threads)).json()).toEqual([]);
    for (const response of [
      await gateway.request("local", path, { method: "DELETE" }),
      await post(gateway, path + "/reopen", {}),
      await post(gateway, path + "/close", { generation: thread.generation }),
      await gateway.send("local", "Can I send here?", { sessionId: "thread:" + thread.id, clientSendId: "deleted" }),
      await gateway.request("local", agent + "/feed?thread=" + thread.id),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Thread not found" });
    }

    const storage = await openNodeSqliteStorage(durableStorePath(gateway.home, "pilot"));
    const persisted = createSession(storage);
    try {
      const map = await persisted.snapshot(ThreadMap, BACKGROUND_CONTEXT);
      expect(map?.threads[thread.id]).toMatchObject({ owner: "local", title: "Archive in place", closed: true, deletedAt });
    } finally {
      await persisted.close(BACKGROUND_CONTEXT);
    }
  } finally {
    await gateway.close();
  }
}, 20_000);

it("rejects deleting Main, open threads, and another owner's thread", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const remove = (user: User, id: string) => gateway.request(user, threads + "/" + id, { method: "DELETE" });
    for (const id of ["main", "durable-main"]) {
      const response = await remove("alice", id);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Main cannot be deleted" });
    }
    const thread = await create(gateway, { title: "Keep my draft" }, "alice");
    const open = await remove("alice", thread.id);
    expect(open.status).toBe(409);
    expect(await open.json()).toEqual({ error: "Close the thread before deleting it" });

    await send(gateway, "Keep this private.", thread.id, "alice");
    await idle(gateway, thread.id, "alice");
    const closed = await close(gateway, thread, "alice");
    const foreign = await remove("bob", thread.id);
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: "Thread not found" });
    expect(await (await gateway.request("alice", threads)).json()).toEqual([closed]);
  } finally {
    await gateway.close();
  }
}, 20_000);

it("starts a fresh surface thread after deleting the previous one", async () => {
  let channels!: ExtensionContext;
  const gateway = await startDurableTestGateway({
    startChannels(ctx) {
      channels = ctx;
      ctx.registerChannelOwnerResolver!("slack", () => "local");
      ctx.registerDeliverySink("slack", async () => ({ receipt: "123.456" }));
    },
  });
  try {
    const input: DmChannelInput = {
      agentId: "pilot", owner: "local", surface: "slack", requestId: "slack:first-reply",
      actor: { surface: "slack", team: "T-garden", id: "U-gardener", name: "Morgan" },
      route: { sink: "slack", destination: { channel: "D-orchard" }, ingress: {
        surface: "slack", team: "T-garden", botKey: "pilot", channel: "D-orchard", thread: "287.123",
      } },
      text: "Plan the planting beds.",
    };
    gateway.script("Start with two beds.", "Use the west plot.");
    expect(await channels.submitChannelInput!(input)).toMatchObject({ status: "admitted", duplicate: false });
    const [first] = await (await gateway.request("local", threads)).json() as Thread[];
    await vi.waitFor(async () => expect((await feed(gateway, first.id)).items).toContainEqual(
      expect.objectContaining({ role: "assistant", text: "Start with two beds." }),
    ));
    await idle(gateway, first.id);
    await close(gateway, first);
    expect((await gateway.request("local", threads + "/" + first.id, { method: "DELETE" })).status).toBe(204);

    expect(await channels.submitChannelInput!({ ...input, requestId: "slack:next-reply", text: "Use a different plot." }))
      .toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(async () => {
      const list = await (await gateway.request("local", threads)).json() as Thread[];
      expect(list).toHaveLength(1);
      expect(list[0].id).not.toBe(first.id);
      expect((await feed(gateway, list[0].id)).items.map(({ text }) => text)).toEqual([
        "Use a different plot.", "Use the west plot.",
      ]);
    });
  } finally {
    await gateway.close();
  }
}, 20_000);

it("archives once per generation, restores the dashboard on reopen and rejects stale closes", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const older = await create(gateway);
    const thread = await create(gateway, { title: "Shipping", dashboardId: "shipping/board" });
    gateway.script("Use the night train.\nBook two boxes.", { tool: "topics_get", id: "shipping" }, "Topic read.", "Use the ferry.");
    await send(gateway, "Compare departure times.", thread.id);
    await idle(gateway, thread.id);
    const [closed, retry] = await Promise.all([close(gateway, thread), close(gateway, thread)]);
    expect(closed).toMatchObject({ closed: true, generation: 1, preview: "Use the night train.", dashboardId: "shipping/board" });
    expect(retry).toEqual(closed);
    expect(await (await gateway.request("local", threads)).json()).toEqual([closed, older]);
    const denied = await gateway.send("local", "Do not send", { sessionId: "thread:" + thread.id, clientSendId: "archived" });
    expect(denied.status).toBe(409);
    expect(await denied.json()).toEqual({ error: "Thread is closed" });

    await send(gateway, "Read the shipping decision.");
    expect(requestText(gateway)?.filter((text) => text.startsWith('[thread "Shipping" closed]'))).toEqual([
      '[thread "Shipping" closed] Use the night train.',
    ]);
    expect(JSON.parse(toolText(gateway, "shipping"))).toMatchObject({ topics: [
      { id: "th_" + thread.id, kind: "digest", title: "Shipping", note: "Use the night train." },
    ] });
    const { items } = await feed(gateway);
    expect(items).toMatchObject([
      { role: "event", kind: "thread-closed", threadId: thread.id, title: "Shipping", text: "Use the night train." },
      { role: "user", text: "Read the shipping decision." },
      { role: "assistant", text: "Topic read." },
    ]);
    expect(await (await gateway.request("local", agent + "/feed?limit=1&around=" + items[0]!.id)).json()).toMatchObject({
      items: [items[0]], hasBefore: false, hasAfter: true,
    });
    expect(await (await gateway.request("local", agent + "/feed/search?q=night+train")).json()).toEqual({ hits: [] });

    const reopened = await reopen(gateway, thread.id);
    expect(reopened).toEqual({ ...closed, closed: false, generation: 2, order: expect.any(Number) });
    expect(await reopen(gateway, thread.id)).toEqual(reopened);
    const stale = await post(gateway, threads + "/" + thread.id + "/close", { generation: 1 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "Stale generation" });
    await send(gateway, "Compare with the ferry.", thread.id);
    expect(requestText(gateway)).toEqual([
      expect.stringContaining("\nCompare departure times."),
      "Use the night train.\nBook two boxes.",
      expect.stringContaining("\nCompare with the ferry."),
    ]);

    gateway.script("First check.", "Second check.", "Third check.", "Both notes read.");
    for (const text of ["First Main check.", "Second Main check.", "Third Main check."]) await send(gateway, text);
    const observer = await gateway.socket();
    observer.send({ type: "subscribeFeed", agentId: "pilot" });
    await vi.waitFor(() => expect(observer.events).toContainEqual(expect.objectContaining({
      type: "feed_snapshot", items: expect.arrayContaining([items[0]]),
    })));
    observer.events.length = 0;
    await close(gateway, reopened);
    const latest = (await feed(gateway)).items.filter((item) => item.role === "event");
    expect(latest).toMatchObject([{ kind: "thread-closed", threadId: thread.id, text: "Use the ferry." }]);
    expect(latest[0]?.id).not.toBe(items[0]?.id);
    expect(latest[0]).toMatchObject({ closeKey: expect.any(String) });
    expect(latest[0]).toMatchObject({ closeKey: "closeKey" in items[0]! ? items[0].closeKey : undefined });
    await vi.waitFor(() => expect(observer.events).toContainEqual(expect.objectContaining({
      type: "feed_delta", dropBefore: items[1]?.id, upsert: latest,
    })));
    const firstId = items[0]!.id;
    expect((await gateway.request("local", agent + "/feed?limit=1&around=" + firstId)).status).toBe(404);

    await send(gateway, "Read both shipping notes.");
    expect(requestText(gateway)?.filter((text) => text.startsWith('[thread "Shipping" closed]'))).toEqual([
      '[thread "Shipping" closed] Use the night train.',
      '[thread "Shipping" closed] Use the ferry.',
    ]);
  } finally {
    await gateway.close();
  }
}, 20_000);

it.each(["group", "legacy", "legacy without request IDs"] as const)("dedupes %s closes only with a stored identity", async (kind) => {
  const gateway = await startDurableTestGateway();
  try {
    await send(gateway, "Open Main.");
    const group = kind === "group";
    const note = (generation: number, title: string, text: string) => gateway.writePassiveEntry("local", {
      kind: ThreadNoteEntry.kind,
      ...(group && { data: { timestamp: Date.now(), title, note: text, group: true, surface: "slack", threadKey: "fixture" } }),
      model: [{ role: "user", timestamp: Date.now(), content: `[${group ? "group DM " : ""}thread "${title}" closed] ${text}` }],
    }, kind === "legacy without request IDs" ? undefined : group ? `group-link:fixture:${generation}:local` : `thread-note:fixture:${generation}`);
    const events = async () => (await feed(gateway)).items.filter((row) => row.role === "event");
    await note(1, "Gate", "First close.");
    const [first] = await events();
    expect(first).not.toHaveProperty("threadId");
    const hasIdentity = kind !== "legacy without request IDs";
    if (hasIdentity) expect(first).toMatchObject({ closeKey: expect.any(String) });
    else expect(first).not.toHaveProperty("closeKey");
    for (const text of ["First check.", "Second check.", "Third check."]) await send(gateway, text);
    await note(2, kind === "legacy" ? "New title" : "Gate", "Second close.");
    const latest = await events();
    if (hasIdentity) {
      expect(latest).toMatchObject([{
        title: kind === "legacy" ? "New title" : "Gate", text: "Second close.",
        closeKey: first && "closeKey" in first ? first.closeKey : undefined,
      }]);
      expect(latest[0]).not.toHaveProperty("threadId");
    } else {
      expect(latest).toMatchObject([{ title: "Gate", text: "First close." }, { title: "Gate", text: "Second close." }]);
      expect(latest[1]).not.toHaveProperty("closeKey");
    }
    expect((await gateway.request("local", agent + "/feed?limit=1&around=" + first!.id)).status).toBe(hasIdentity ? 404 : 200);
  } finally {
    await gateway.close();
  }
}, 20_000);

it("updates memory on thread close and reads only new messages when the thread closes again", async () => {
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({ keeper: { idleMs: 60_000, turns: 1, onBatch } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete")
    .mockImplementationOnce(async ({ prompt }) => JSON.stringify({ topics: [
      { kind: "open", title: "Report timing", note: "Awaiting a date.", refs: [JSON.parse(prompt).messages[0].id] },
    ] }))
    .mockImplementationOnce(async ({ prompt }) => JSON.stringify({ topics: [
      { id: "t_1", note: "Publish on Friday.", resolved: true, refs: JSON.parse(prompt).messages.map(({ id }: { id: string }) => id) },
    ] }))
    .mockResolvedValue('{"topics":[]}');
  try {
    gateway.script("A date is still needed.", "Publish on Friday.", "Friday remains the plan.");
    await send(gateway, "Track the report date.");
    await vi.waitFor(() => expect(onBatch.mock.calls).toEqual([["committed"]]));
    const main = (await feed(gateway)).items;
    const thread = await create(gateway, { messageId: main.at(-1)!.id, title: "Report thread" });
    await send(gateway, "Pick the publication date.", thread.id);
    await idle(gateway, thread.id);
    await close(gateway, thread);
    await vi.waitFor(() => expect(onBatch.mock.calls).toEqual([["committed"], ["committed"]]));
    const first = JSON.parse(complete.mock.calls[1]![0].prompt);
    expect(first.messages).toMatchObject([
      { role: "user", text: "Pick the publication date.", source: expect.any(Number), sourceName: "Report thread" },
      { role: "assistant", text: "Publish on Friday.", source: expect.any(Number), sourceName: "Report thread" },
    ]);
    const memory = await gateway.request("local", agent + "/memory");
    expect(await memory.json()).toMatchObject({ topics: [
      { id: "t_1", kind: "decision", note: "Publish on Friday.", refs: [expect.objectContaining({ id: main[0]!.id, text: "Track the report date." })] },
      { id: "th_" + thread.id, kind: "digest", note: "Publish on Friday." },
    ] });

    const reopened = await reopen(gateway, thread.id);
    await send(gateway, "Confirm Friday is still possible.", thread.id);
    await idle(gateway, thread.id);
    await close(gateway, reopened);
    await vi.waitFor(() => expect(onBatch.mock.calls).toEqual([["committed"], ["committed"], ["committed"]]));
    const second = JSON.parse(complete.mock.calls[2]![0].prompt);
    expect(second.messages).toMatchObject([
      { text: "Confirm Friday is still possible.", source: first.messages[0].source },
      { text: "Friday remains the plan.", source: first.messages[0].source },
    ]);
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("retries a qualified thread's trailing message after a partial commit and restart", async () => {
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({
    fauxLimits: { contextWindow: 2_500, maxTokens: 300 }, keeper: { turns: 1, onBatch },
  });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete")
    .mockResolvedValueOnce('{"topics":[]}')
    .mockResolvedValueOnce(null)
    .mockResolvedValue('{"topics":[{"kind":"open","title":"Final label","note":"Collect the trailer label."}]}');
  try {
    const thread = await create(gateway, { title: "Partial inventory" });
    gateway.script("I counted the crates. " + "crates ".repeat(200), "");
    await send(gateway, "Count the crates. " + "orchard ".repeat(140), thread.id);
    await idle(gateway, thread.id);
    await send(gateway, "Collect the trailer label. " + "label ".repeat(140), thread.id);
    await idle(gateway, thread.id);
    await close(gateway, thread);
    await vi.waitFor(() => expect(onBatch.mock.calls).toEqual([["committed"], ["failed"]]));
    const trailing = JSON.parse(complete.mock.calls[1]![0].prompt).messages;
    expect(trailing).toMatchObject([{ role: "user", text: expect.stringMatching(/^Collect the trailer label\./) }]);
    await gateway.restart();
    await vi.waitFor(() => expect(onBatch.mock.calls).toEqual([["committed"], ["failed"], ["committed"]]));
    expect(JSON.parse(complete.mock.calls[2]![0].prompt).messages).toEqual(trailing);
    expect(await (await gateway.request("local", agent + "/memory")).json()).toMatchObject({ topics: [
      { kind: "open", title: "Final label", note: "Collect the trailer label." },
      { kind: "digest", title: "Partial inventory" },
    ] });
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("keeps a new and then a replaced digest when an older keeper snapshot commits", async () => {
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({ keeper: { idleMs: 60_000, turns: 1, onBatch } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const first = deferred<string>();
  const second = deferred<string>();
  const complete = vi.spyOn(MaintenanceCompletion, "complete")
    .mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockResolvedValue('{"topics":[]}');
  try {
    const thread = await create(gateway, { title: "Meetup" });
    gateway.script("Meet on Friday.", "Main noted.", "Meet on Saturday.", { tool: "topics_get", id: "first-digest" }, "Read Friday.",
      { tool: "topics_get", id: "second-digest" }, "Read Saturday.");
    await send(gateway, "Pick a day.", thread.id);
    await idle(gateway, thread.id);
    await send(gateway, "Update the guest list.");
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    await close(gateway, thread);
    first.resolve('{"topics":[]}');
    await vi.waitFor(() => expect(onBatch.mock.calls).toEqual([["committed"]]));
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(2));
    expect(complete.mock.calls[1]?.[0].prompt).toContain("Meet on Friday.");

    const reopened = await reopen(gateway, thread.id);
    await send(gateway, "Pick a new day.", thread.id);
    await idle(gateway, thread.id);
    await send(gateway, "What day did we pick?");
    expect(JSON.parse(toolText(gateway, "first-digest"))).toMatchObject({
      topics: [{ id: "th_" + thread.id, note: "Meet on Friday." }],
    });
    await close(gateway, reopened);
    second.resolve(JSON.stringify({ topics: [{ id: "th_" + thread.id, note: "Stale Friday note." }] }));
    await vi.waitFor(() => expect(onBatch.mock.calls.slice(0, 2)).toEqual([["committed"], ["committed"]]));

    await send(gateway, "Read the changed day.");
    expect(JSON.parse(toolText(gateway, "second-digest"))).toMatchObject({
      topics: [{ id: "th_" + thread.id, note: "Meet on Saturday." }],
    });
    expect(requestText(gateway)?.filter((text) => text.startsWith('[thread "Meetup" closed]'))).toEqual([
      '[thread "Meetup" closed] Meet on Friday.',
      '[thread "Meetup" closed] Meet on Saturday.',
    ]);
  } finally {
    first.resolve('{"topics":[]}');
    second.resolve('{"topics":[]}');
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it.each(["endpoint", "/stop", "/abort"])("stops a live thread via %s and leaves Main's events alone", async (stop) => {
  const release = deferred<void>();
  const gateway = await startDurableTestGateway({
    extraYaml: "toolDeferral: { enabled: false }",
    fixture: { extension: defineExtension({
      name: "thread-stop-fixture",
      tools: [defineTool({
        name: "wait_for_stock", description: "Wait for the stock count.", parameters: { type: "object" },
        async execute(_args, _api, context) {
          context.abortSignal?.addEventListener("abort", () => release.resolve(), { once: true });
          await release.promise;
          return { output: [{ type: "text", text: "Done waiting." }] };
        },
      })],
    }) },
  });
  try {
    const thread = await create(gateway);
    const observer = await gateway.subscribe("local");
    await observer.flush();
    gateway.script({ tool: "wait_for_stock", id: "stock" }, "Finished stock count.");
    const sending = gateway.send("local", "Wait for the stock count.", { sessionId: "thread:" + thread.id, clientSendId: "stock" });
    const runId = await vi.waitFor(async () => {
      const { live } = await feed(gateway, thread.id);
      expect(live?.toolCalls).toContainEqual(expect.objectContaining({ id: "stock", status: "running" }));
      expect(live?.runId).toEqual(expect.any(String));
      return live?.runId;
    });
    const closing = await post(gateway, threads + "/" + thread.id + "/close", { generation: thread.generation });
    expect(closing.status).toBe(409);
    expect(await closing.json()).toEqual({ error: "Stop the thread before closing it" });
    const stopping = stop === "endpoint"
      ? await post(gateway, agent + "/stop", { threadId: thread.id, runId })
      : await gateway.send("local", stop, { sessionId: "thread:" + thread.id });
    expect(stopping.status).toBe(200);
    expect(await stopping.json()).toEqual({ status: "stopped" });
    expect((await sending).status).toBe(202);
    await idle(gateway, thread.id);
    expect((await feed(gateway, thread.id)).items.map(({ text }) => text)).not.toContain("Finished stock count.");
    await observer.flush();
    const updates = observer.events.filter((event) => event.type === "active_turn" || event.type === "history_updated");
    expect(updates).toContainEqual({ type: "history_updated", agentId: "pilot", sessionId: "thread:" + thread.id });
    expect(updates.map(({ sessionId }) => sessionId)).not.toContain("durable-main");
    expect((await feed(gateway)).items).toEqual([]);
  } finally {
    release.resolve();
    await gateway.close();
  }
}, 20_000);

it("lists open and closed threads in session_history and searches multi-conversation history without duplicate fork hits", async () => {
  const gateway = await startDurableTestGateway({
    fixtureExtensions: [sessionHistoryExtension], extraYaml: "toolDeferral: { enabled: false }",
  });
  try {
    gateway.script("The juniper box is upstairs.", "The cart folds flat.", [
      { tool: "session_history", id: "list", args: { action: "list" } },
      { tool: "session_history", id: "search", args: { action: "search", query: "juniper", role: "assistant" } },
      { tool: "session_history", id: "read", args: { action: "read" } },
    ], "Branch read.");
    await send(gateway, "Where is the crate?");
    const parent = (await feed(gateway)).items.at(-1)!;
    const fork = await create(gateway, { messageId: parent.id });
    const archived = await create(gateway, { title: "Folding Cart" });
    await send(gateway, "How does the cart fold?", archived.id);
    await idle(gateway, archived.id);
    await close(gateway, archived);
    await send(gateway, "Sketch a storage rack.", fork.id);

    const rows = toolText(gateway, "list").split("\n");
    expect(rows).toEqual(expect.arrayContaining([
      expect.stringMatching(/^durable-main · .* · 2 msgs · Where is the crate\?$/),
      expect.stringMatching(new RegExp("^thread:" + fork.id + " · .* · 2 msgs · Sketch a storage rack\\. ★ CURRENT CONVERSATION$")),
      expect.stringMatching(new RegExp("^thread:" + archived.id + " · .* · 2 msgs · Folding Cart · closed$")),
    ]));
    expect(rows.filter((row) => row.includes("CURRENT CONVERSATION"))).toHaveLength(1);
    const hits = toolText(gateway, "search").split("\n").filter((line) => line.startsWith("[m_"));
    expect(hits).toEqual([expect.stringContaining("[" + parent.id + "]")]);
    const transcript = toolText(gateway, "read");
    expect(transcript).toContain("conversation thread:" + fork.id);
    expect(transcript).toContain("[" + parent.id + "]");
    expect(transcript).toContain("Sketch a storage rack.");

    gateway.script("Move the juniper box to the annex.",
      { tool: "session_history", id: "newest", args: { action: "search", query: "juniper", role: "assistant", limit: 1 } },
      "Found the move.");
    await send(gateway, "Find a different place for the box.", fork.id);
    await send(gateway, "Find the newest mention of the box.");
    const newest = toolText(gateway, "newest");
    expect(newest).toContain("conversation thread:" + fork.id);
    expect(newest).toContain("Move the juniper box to the annex.");
    expect(newest).not.toContain("The juniper box is upstairs.");
  } finally {
    await gateway.close();
  }
}, 20_000);

it("finishes an interrupted archive when the thread is reopened after restart", async () => {
  let interrupt = true;
  const gateway = await startDurableTestGateway({
    afterThreadArchive() {
      if (!interrupt) return;
      interrupt = false;
      throw new Error("Fixture stopped after archiving.");
    },
  });
  try {
    const thread = await create(gateway, { title: "Roof", dashboardId: "roof" });
    gateway.script("Seal the west edge.", { tool: "topics_get", id: "recovered-digest" }, "Recovered.");
    await send(gateway, "Check the roof.", thread.id);
    await idle(gateway, thread.id);
    const closing = await post(gateway, threads + "/" + thread.id + "/close", { generation: thread.generation });
    expect(closing.status).toBe(500);
    await gateway.restart();
    expect(await (await gateway.request("local", threads)).json()).toMatchObject([
      { id: thread.id, closed: true, generation: 1 },
    ]);

    const restored = await reopen(gateway, thread.id);
    expect(restored).toMatchObject({ id: thread.id, closed: false, generation: 2, dashboardId: "roof" });
    expect(await reopen(gateway, thread.id)).toEqual(restored);
    await send(gateway, "Recall the roof decision.");
    expect(JSON.parse(toolText(gateway, "recovered-digest"))).toMatchObject({
      topics: [{ id: "th_" + thread.id, note: "Seal the west edge." }],
    });
    expect(requestText(gateway)?.filter((text) => text.startsWith('[thread "Roof" closed]'))).toEqual([
      '[thread "Roof" closed] Seal the west edge.',
    ]);
  } finally {
    await gateway.close();
  }
}, 20_000);

it("keeps threads private across the authenticated HTTP routes and session_history", async () => {
  const gateway = await startDurableTestGateway({
    multiUser: true, fixtureExtensions: [sessionHistoryExtension], extraYaml: "toolDeferral: { enabled: false }",
  });
  try {
    gateway.script("Alice's Main reply.", "Alice's thread reply.", [
      { tool: "session_history", id: "bob-list", args: { action: "list" } },
    ], "Bob's Main reply.");
    await send(gateway, "Alice's planning question.", undefined, "alice");
    const answer = (await feed(gateway, undefined, "alice")).items.at(-1)!;
    const alice = await create(gateway, { title: "Orchard Budget" }, "alice");
    await send(gateway, "Alice's private draft.", alice.id, "alice");
    const item = (await feed(gateway, alice.id, "alice")).items.at(-1)!;
    await idle(gateway, alice.id, "alice");
    const archived = await close(gateway, alice, "alice");
    expect(archived.closed).toBe(true);

    const ref = "thread:" + alice.id;
    const forbidden = [
      await post(gateway, threads + "/" + alice.id + "/close", { generation: 1 }, "bob"),
      await post(gateway, threads + "/" + alice.id + "/reopen", {}, "bob"),
      await post(gateway, agent + "/stop", { threadId: alice.id }, "bob"),
      await gateway.send("bob", "Bob's attempted send.", { sessionId: ref, clientSendId: "bob-send" }),
      await gateway.send("bob", "/abort", { sessionId: ref }),
      await gateway.request("bob", agent + "/feed?thread=" + alice.id),
      await gateway.request("bob", agent + "/feed/search?q=draft&thread=" + alice.id),
      await gateway.request("bob", agent + "/feed/messages/" + item.id + "?thread=" + alice.id),
    ];
    for (const response of forbidden) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Thread not found" });
    }
    expect(await (await gateway.request("bob", threads)).json()).toEqual([]);
    for (const main of ["main", "durable-main"]) {
      const mainClose = await post(gateway, threads + "/" + main + "/close", { generation: 1 }, "bob");
      expect(mainClose.status).toBe(400);
      expect(await mainClose.json()).toEqual({ error: "Main cannot be closed" });
    }
    await send(gateway, "List Bob's conversations.", undefined, "bob");
    expect(toolText(gateway, "bob-list")).toMatch(/^durable-main · .* · List Bob's conversations\. ★ CURRENT CONVERSATION$/);
    expect(toolText(gateway, "bob-list")).not.toContain(ref);
    gateway.script({ tool: "session_history", id: "bob-read", args: { action: "read", session: ref } }, "No private read.");
    await send(gateway, "Try reading Alice's thread.", undefined, "bob");
    expect(toolText(gateway, "bob-read")).toBe("no such session: " + ref);
    const missing = await post(gateway, threads, { messageId: answer.id }, "bob");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "Message not found" });

    await gateway.setDurableMode("bob", false);
    expect((await gateway.request("bob", threads)).status).toBe(404);
    expect((await gateway.send("bob", "Durable mode is off.", { sessionId: ref, clientSendId: "mode-off" })).status).toBe(404);
  } finally {
    await gateway.close();
  }
}, 20_000);

it("never seeds a thread late when its first send had empty memory", async () => {
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({ keeper: { idleMs: 60_000, turns: 1, onBatch } });
  const { resetSessionAutoTitleDepsForTests, setSessionAutoTitleDepsForTests } = await import("../maintenance/session-auto-title.js");
  setSessionAutoTitleDepsForTests({ complete: async () => null });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue(JSON.stringify({
    topics: [{ kind: "decision", title: "Shed", note: "Use pine." }],
  }));
  try {
    const thread = await create(gateway);
    gateway.script("Use the small brush.", "Pine is ready.", "Rinse the brush.");
    await send(gateway, "Pick a brush.", thread.id);
    expect(requestText(gateway)).toEqual([expect.stringContaining("\nPick a brush.")]);
    await send(gateway, "Choose timber for the shed.");
    await vi.waitFor(() => expect(onBatch.mock.calls).toEqual([["committed"]]));
    await send(gateway, "Care for the brush.", thread.id);
    expect(requestText(gateway)).toEqual([
      expect.stringContaining("\nPick a brush."), "Use the small brush.",
      expect.stringContaining("\nCare for the brush."),
    ]);
    expect(complete).toHaveBeenCalledTimes(1);
  } finally {
    await gateway.close();
    complete.mockRestore();
    resetSessionAutoTitleDepsForTests();
  }
}, 20_000);

it("compacts an over-budget thread while keeping Main's prompt and feed intact", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const thread = await create(gateway);
    gateway.script(
      "The bell is blue.",
      { content: "The crate is periwinkle.", usage: { input: 200 } },
      { content: "Boxes ready. " + "crate ".repeat(1000), usage: { input: 5300 } },
      { content: "The crate is checked.", usage: { input: 344 } },
      "The bell is still blue.",
    );
    await send(gateway, "Record the bell.");
    await send(gateway, "Label the crate.", thread.id);
    await send(gateway, "Pack the boxes.", thread.id);
    await send(gateway, "Verify the boxes.", thread.id);
    const window = await feed(gateway, thread.id);
    expect(window.items.map(({ role }) => role)).toEqual(["user", "assistant", "user", "assistant", "user", "seam", "assistant"]);
    expect(requestText(gateway)?.[0]).toContain("Answer the latest request");
    expect(requestText(gateway)).not.toContain("The crate is periwinkle.");
    expect(window.items.map(({ text }) => text)).toContain("The crate is periwinkle.");

    await send(gateway, "Check the bell.");
    expect(requestText(gateway)).toEqual([
      expect.stringContaining("\nRecord the bell."), "The bell is blue.", expect.stringContaining("\nCheck the bell."),
    ]);
    expect((await feed(gateway)).items.map(({ role }) => role)).toEqual(["user", "assistant", "user", "assistant"]);
  } finally {
    await gateway.close();
  }
}, 20_000);

it("keeps a reused tool call ID from attaching Main's file view to a thread", async () => {
  const release = deferred<void>();
  const gateway = await startDurableTestGateway({
    extraYaml: "toolDeferral: { enabled: false }",
    fixture: { extension: defineExtension({
      name: "view-isolation-fixture",
      tools: [defineTool({
        name: "inspect_labels", description: "Inspect paper labels.", parameters: { type: "object" },
        async execute() {
          await release.promise;
          return { output: [{ type: "text", text: "Labels inspected." }] };
        },
      })],
    }) },
  });
  try {
    const filename = await gateway.seedConversationFile("local", "orchard.txt", "Five pear crates.");
    gateway.script({ tool: "send_file", id: "reused", args: { path: filename } }, "Orchard file sent.",
      { tool: "inspect_labels", id: "reused" }, "Label inspection done.");
    await send(gateway, "Send the orchard file.");
    const mainAnswer = (await feed(gateway)).items.at(-1)!;
    const detail = await gateway.request("local", agent + "/feed/messages/" + mainAnswer.id);
    expect(await detail.json()).toMatchObject({
      toolCalls: [{ id: "reused", result: { view: { file: { filename: "orchard.txt" } } } }],
    });
    const thread = await create(gateway);
    const sending = send(gateway, "Inspect paper labels.", thread.id);
    const call = await vi.waitFor(async () => {
      const { live } = await feed(gateway, thread.id);
      const found = live?.toolCalls.find(({ id }) => id === "reused");
      expect(found).toMatchObject({ name: "inspect_labels", status: "running" });
      return found;
    });
    expect(call?.view).toBeUndefined();
    release.resolve();
    await sending;
  } finally {
    release.resolve();
    await gateway.close();
  }
}, 20_000);

it("leaves kept inputs archived at startup and runs them when reopened", async () => {
  // The run stays busy on purpose, so the rollback drain would otherwise wait its full 30 seconds.
  vi.stubEnv("YOPLAI_FLIP_DRAIN_MS", "100");
  const aborting = deferred<void>();
  const release = deferred<void>();
  const gateway = await startDurableTestGateway({
    extraYaml: "toolDeferral: { enabled: false }",
    fixture: { extension: defineExtension({
      name: "archive-kept-fixture",
      tools: [defineTool({
        name: "hold_inventory", description: "Hold the stockroom inventory.", parameters: { type: "object" },
        async execute(_args, _api, context) {
          context.abortSignal?.addEventListener("abort", () => aborting.resolve(), { once: true });
          await release.promise;
          return { output: [{ type: "text", text: "Inventory released." }] };
        },
      })],
    }) },
  });
  try {
    const thread = await create(gateway);
    const sessionId = "thread:" + thread.id;
    gateway.script({ tool: "hold_inventory", id: "inventory" }, "Main continued.", "The mint shelf is accounted for.");
    const running = await gateway.postMessage("local", "Hold the inventory.", { sessionId, clientSendId: "running" });
    expect(running.status).toBe(202);
    await vi.waitFor(async () => expect((await feed(gateway, thread.id)).live?.toolCalls).toContainEqual(
      expect.objectContaining({ id: "inventory", status: "running" }),
    ));
    const queued = await gateway.postMessage("local", "Remember to check the mint shelf.", { sessionId, clientSendId: "kept" });
    expect(queued.status).toBe(202);
    const stopping = post(gateway, agent + "/stop", { threadId: thread.id });
    await Promise.race([aborting.promise, stopping.then(() => { throw new Error("Stop completed before entering the tool."); })]);
    await gateway.setDurableMode("local", false);
    release.resolve();
    expect(await (await stopping).json()).toEqual({ status: "stopped" });
    await gateway.setDurableMode("local", true);
    const archived = await close(gateway, thread);
    expect(archived.closed).toBe(true);
    await gateway.restart();

    await send(gateway, "Use Main while the thread is archived.");
    expect((await feed(gateway)).items.at(-1)).toMatchObject({ role: "assistant", text: "Main continued." });
    expect((await feed(gateway, thread.id)).items.map(({ text }) => text)).not.toContain("Remember to check the mint shelf.");
    await reopen(gateway, thread.id);
    await send(gateway, "Continue the inventory.", thread.id);
    expect((await feed(gateway, thread.id)).items.at(-1)).toMatchObject({ role: "assistant", text: "The mint shelf is accounted for." });
    expect(requestText(gateway)).toContainEqual(expect.stringContaining("\nRemember to check the mint shelf."));
  } finally {
    release.resolve();
    await gateway.close();
  }
}, 20_000);

it("delivers Main and thread events to the owner's Main subscriber with separate session ids", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, tokensPerSecond: 45 });
  try {
    const thread = await create(gateway, {}, "alice");
    const alice = await gateway.subscribe("alice");
    const bob = await gateway.subscribe("bob");
    gateway.script("The packing bench is clear.", "The cedar box is finished.");
    await send(gateway, "Check the packing bench.", undefined, "alice");
    await vi.waitFor(() => {
      expect(alice.events).toContainEqual(expect.objectContaining({ type: "active_turn", sessionId: "durable-main" }));
      expect(alice.events).toContainEqual({ type: "history_updated", agentId: "pilot", sessionId: "durable-main" });
    });
    const threadSession = "thread:" + thread.id;
    await send(gateway, "Finish the cedar box.", thread.id, "alice");
    await vi.waitFor(() => {
      expect(alice.events).toContainEqual(expect.objectContaining({ type: "active_turn", sessionId: threadSession }));
      expect(alice.events).toContainEqual({ type: "history_updated", agentId: "pilot", sessionId: threadSession });
    });
    expect(bob.events.filter((event) => event.type === "active_turn" || event.type === "history_updated")).toEqual([]);
  } finally {
    await gateway.close();
  }
}, 20_000);

it("stops publishing a running thread to an owner who loses agent access", async () => {
  const release = deferred<void>();
  const gateway = await startDurableTestGateway({
    multiUser: true,
    extraYaml: "toolDeferral: { enabled: false }",
    fixture: { extension: defineExtension({
      name: "thread-access-fixture",
      tools: [defineTool({
        name: "hold_report", description: "Wait for the report", parameters: { type: "object" },
        async execute() {
          await release.promise;
          return { output: [{ type: "text", text: "The report is ready." }] };
        },
      })],
    }) },
  });
  const { resetSessionAutoTitleDepsForTests, setSessionAutoTitleDepsForTests } = await import("../maintenance/session-auto-title.js");
  const complete = vi.fn(async () => null);
  setSessionAutoTitleDepsForTests({ complete });
  try {
    const thread = await create(gateway, {}, "bob");
    const observer = await gateway.subscribe("bob");
    await observer.flush();
    gateway.script({ tool: "hold_report", id: "report" }, "The inventory report is ready.");
    const sessionId = "thread:" + thread.id;
    const sending = gateway.postMessage("bob", "Read the inventory report.", { sessionId, clientSendId: "report" });
    await vi.waitFor(() => expect(observer.events).toContainEqual(expect.objectContaining({
      type: "active_turn", sessionId, toolCalls: [expect.objectContaining({ id: "report", status: "running" })],
    })));
    const denied = await gateway.request("alice", "/api/admin/forks/pilot/visibility", {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: '{"public":false}',
    });
    expect(denied.status).toBe(200);
    await observer.flush();
    const before = observer.events.length;
    release.resolve();
    expect((await sending).status).toBe(202);
    // Title generation reads the persisted exchange after the thread settles.
    await vi.waitFor(() => expect(complete).toHaveBeenCalledWith(expect.objectContaining({
      sessionId, prompt: "User: Read the inventory report.\n\nAssistant: The inventory report is ready.",
    })));
    await observer.flush();
    expect(observer.events.slice(before).filter((event) => event.type === "active_turn" || event.type === "history_updated")).toEqual([]);
    expect((await gateway.request("bob", agent + "/feed?thread=" + thread.id)).status).toBe(403);
  } finally {
    release.resolve();
    await gateway.close();
    resetSessionAutoTitleDepsForTests();
  }
}, 20_000);

it("pages from a superseded close in both directions but still rejects it as an around target", async () => {
  const gateway = await startDurableTestGateway();
  try {
    gateway.script("Opening answer.", "Use the night train.", "Second answer.", "Third answer.", "Fourth answer.", "Use the ferry.");
    await send(gateway, "Open Main.");
    const thread = await create(gateway, { title: "Shipping" });
    await send(gateway, "Compare departure times.", thread.id);
    await idle(gateway, thread.id);
    const closed = await close(gateway, thread);
    const [, , oldClose] = (await feed(gateway)).items;
    expect(oldClose).toMatchObject({ role: "event", kind: "thread-closed" });
    for (const text of ["Second.", "Third.", "Fourth."]) await send(gateway, text);
    const reopened = await reopen(gateway, closed.id);
    await send(gateway, "Compare ferries.", thread.id);
    await idle(gateway, thread.id);
    await close(gateway, reopened);
    const page = async (query: string) => {
      const response = await gateway.request("local", agent + "/feed?limit=2&" + query);
      return { status: response.status, body: await response.json() as FeedWindow };
    };
    const all = (await feed(gateway)).items;
    expect(all.map(({ id }) => id)).not.toContain(oldClose!.id);
    const after = await page("after=" + oldClose!.id);
    expect(after.status).toBe(200);
    expect(after.body.items.map(({ text }) => text)).toEqual(["Second.", "Second answer."]);
    expect(after.body.hasBefore).toBe(true);
    const before = await page("before=" + oldClose!.id);
    expect(before.status).toBe(200);
    expect(before.body.items.map(({ text }) => text)).toEqual(["Open Main.", "Opening answer."]);
    expect(before.body.items).not.toContainEqual(expect.objectContaining({ id: oldClose!.id }));
    expect((await page("around=" + oldClose!.id)).status).toBe(404);
  } finally {
    await gateway.close();
  }
}, 30_000);

it("does not publish Main's answer as the conclusion of a fork whose first turn failed", async () => {
  const gateway = await startDurableTestGateway();
  try {
    gateway.script("Main's parent answer.", { errorMessage: "Provider is not configured: faux" });
    await send(gateway, "Plan the garden.");
    const answer = (await feed(gateway)).items.at(-1)!;
    const fork = await create(gateway, { messageId: answer.id });
    await send(gateway, "Continue in the fork.", fork.id);
    await idle(gateway, fork.id);
    await close(gateway, fork);
    const events = (await feed(gateway)).items.filter((item) => item.role === "event");
    expect(events).toMatchObject([{ kind: "thread-closed", text: "no conclusion" }]);
    const memory = await gateway.request("local", agent + "/memory");
    expect(memory.status).toBe(200);
    expect((await memory.json()).topics).toContainEqual(expect.objectContaining({
      kind: "digest", threadId: fork.id, note: "no conclusion",
    }));
  } finally {
    await gateway.close();
  }
}, 30_000);

it("hides legacy close notes of threads that never had an own user turn and keeps the rest", async () => {
  const gateway = await startDurableTestGateway();
  try {
    gateway.script("Main reply.", { errorMessage: "Provider is not configured: faux" }, "Later Main reply.");
    await send(gateway, "Open Main.");
    const empty = await create(gateway, { title: "Unused", messageId: (await feed(gateway)).items.at(-1)!.id });
    await close(gateway, empty);
    const failed = await create(gateway, { title: "Failed" });
    await send(gateway, "Try this.", failed.id);
    await idle(gateway, failed.id);
    const legacy = (thread: Thread, title: string, text: string) => gateway.writePassiveEntry("local", {
      kind: ThreadNoteEntry.kind,
      model: [{ role: "user", timestamp: Date.now(), content: `[thread "${title}" closed] ${text}` }],
    }, `thread-note:${thread.id}:1`);
    await legacy(empty, "Unused", "no conclusion");
    await legacy(failed, "Failed", "no conclusion");
    await gateway.writePassiveEntry("local", {
      kind: ThreadNoteEntry.kind,
      model: [{ role: "user", timestamp: Date.now(), content: '[thread "Orphan" closed] kept' }],
    }, "thread-note:unknown-thread:1");
    await send(gateway, "Continue Main.");
    const main = await feed(gateway);
    const answer = main.items.at(-1)!;
    expect(answer).toMatchObject({ role: "assistant", text: "Later Main reply." });
    const fork = await create(gateway, { messageId: answer.id });
    const closes = ({ items }: FeedWindow) => items.filter((item) => item.role === "event" && item.kind === "thread-closed");
    const expected = [
      expect.objectContaining({ title: "Failed", text: "no conclusion", closeKey: expect.any(String) }),
      expect.objectContaining({ title: "Orphan", text: "kept" }),
    ];
    expect(closes(main)).toEqual(expected);
    expect(closes(await feed(gateway, fork.id))).toEqual(expected);
  } finally {
    await gateway.close();
  }
}, 30_000);
