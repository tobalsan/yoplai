import fs from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { defineExtension, defineTask, GenerationTask, hook, hookTask } from "@earendil-works/pi-durable";
import type { ExtensionContext } from "@yoplai/shared";
import { expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

const route = "/api/me/agent-activity";

it("preserves sidebar fields from linked gateways and still accepts older peers", async () => {
  const gateway = await startDurableTestGateway();
  const at = 4_102_444_800_000;
  const legacy = { running: true, lastResponseAt: at, excerpt: "You: Inspect the soil", unread: true };
  const updated = {
    running: false, lastResponseAt: at, lastMessageAt: at, excerpt: "Inspect the soil", ownExcerpt: true,
    threadReply: { thread: "Nursery", text: "The soil is ready.", at }, unread: false,
  };
  const peer = createServer((request, response) => {
    if (request.url === "/api/me/agent-activity?local=1") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ agents: { legacy, updated } }));
    } else response.writeHead(404).end();
  });
  try {
    await new Promise<void>((resolve) => peer.listen(0, "127.0.0.1", resolve));
    const { port } = peer.address() as AddressInfo;
    const { getRemoteGatewayStore } = await import("../relay/state.js");
    const links = getRemoteGatewayStore();
    links.save({ name: "studio", url: "http://127.0.0.1:" + port });
    try {
      const { agents } = await (await gateway.request("local", route)).json();
      expect(agents["legacy@studio"]).toEqual({ ...legacy, unread: false });
      expect(agents["updated@studio"]).toEqual({ ...updated, unread: true });
    } finally {
      links.remove("studio");
    }
  } finally {
    await new Promise<void>((resolve) => peer.close(() => resolve()));
    await gateway.close();
  }
}, 15_000);

it("keeps the previous unread reply until the new turn settles", async () => {
  let release!: () => void;
  let held = new Promise<void>((resolve) => { release = resolve; });
  const task = defineTask<null, { phase: "waiting" }, null>({
    name: "pause-after-reply", version: 1,
    initial: () => ({ phase: "waiting" }),
    phases: {
      async waiting(_task, runtime, context) {
        await held;
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
      },
    },
    async abort(_task, runtime, context) {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });
  const gateway = await startDurableTestGateway({
    fixture: { extension: defineExtension({
      name: "sidebar-after-run", tasks: [task],
      hooks: [hook(GenerationTask, { afterRun: () => ({ tasks: [hookTask(task, null)] }) })],
    }) },
  });
  const activity = async () => (await (await gateway.request("local", route)).json()).agents.pilot;
  try {
    expect(await activity()).toMatchObject({ lastResponseAt: 0, unread: false });
    gateway.script("The nursery has three beds.");
    expect((await gateway.postMessage("local", "Inspect the nursery", { clientSendId: "nursery" })).status).toBe(202);
    const working = await vi.waitFor(async () => {
      const current = await activity();
      expect(current.lastResponseAt).toBeGreaterThan(0);
      expect(current).toMatchObject({ running: true, unread: false, replies: { main: 0 } });
      return current;
    });
    release();
    await vi.waitFor(async () => expect(await activity()).toMatchObject({
      running: false, lastResponseAt: working.lastResponseAt, unread: true,
    }));
    expect((await activity()).replies.main).toBeGreaterThanOrEqual(working.lastResponseAt);

    const threads = "/api/agents/pilot/threads";
    const created = await gateway.request("local", threads, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "Orchard" }),
    });
    expect(created.status).toBe(201);
    const orchard = await created.json();
    gateway.script("The orchard has six trees.");
    expect((await gateway.send("local", "Check the orchard", {
      sessionId: "thread:" + orchard.id, clientSendId: "orchard",
    })).status).toBe(202);
    const orchardAt = (await activity()).lastResponseAt;
    expect(orchardAt).toBeGreaterThan(working.lastResponseAt);

    held = new Promise<void>((resolve) => { release = resolve; });
    gateway.script("The nursery now has four beds.");
    expect((await gateway.postMessage("local", "Count again", { clientSendId: "nursery-again" })).status).toBe(202);
    await vi.waitFor(async () => {
      const current = await activity();
      expect(current.lastResponseAt).toBeGreaterThan(orchardAt);
      expect(current).toMatchObject({ running: true, settledResponseAt: orchardAt, unread: true });
    });

    const focus = "/api/me/agent-focus?agentId=pilot";
    expect(await (await gateway.request("local", focus)).json()).toEqual({ thread: orchard.id });
    expect(await (await gateway.request("local", focus + "&local=1")).json()).toMatchObject({
      replies: { main: working.lastResponseAt, threads: { [orchard.id]: orchardAt } },
    });
    expect(await activity()).toMatchObject({ unread: true, settledResponseAt: orchardAt });
  } finally {
    release();
    await gateway.close();
  }
}, 15_000);

it("shows live Main and its reply to the owner, and keeps the read mark across requests", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, extraYaml: "toolDeferral: { enabled: false }" });
  const activity = async () => {
    const response = await gateway.request("alice", route);
    expect(response.status).toBe(200);
    return (await response.json()).agents.pilot;
  };
  const mark = (seenAt: number) => gateway.request("alice", "/api/me/agent-read", {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agentId: "pilot", seenAt }),
  });
  try {
    expect((await gateway.request("local", route)).status).toBe(401);
    expect((await mark(0)).status).toBe(200);
    expect(await activity()).toEqual({ running: false, lastResponseAt: 0, replies: { main: 0, threads: {} }, excerpt: "", unread: false });
    gateway.script({ tool: "bash", id: "count", args: { command: "sleep 0.8; echo 2" } }, "Two   basil plants.\nWater daily.");
    const send = gateway.send("alice", "Count the basil plants", { clientSendId: "count-basil" });
    await vi.waitFor(async () => expect(await activity()).toMatchObject({ running: true }));
    expect((await send).status).toBe(202);
    const result = await activity();
    expect(result).toEqual({ running: false, lastResponseAt: expect.any(Number), replies: { main: expect.any(Number), threads: {} }, lastMessageAt: expect.any(Number), excerpt: "Two basil plants. Water daily.", unread: true });
    expect(result.lastResponseAt).toBeGreaterThan(0);
    expect(result.replies.main).toBeGreaterThanOrEqual(result.lastResponseAt);
    expect((await mark(result.lastResponseAt)).status).toBe(200);
    expect((await mark(0)).status).toBe(200);
    await gateway.restart();
    expect(await activity()).toEqual({ ...result, unread: false });
    expect(await (await gateway.request("bob", route)).json()).toEqual({
      agents: { pilot: { running: false, lastResponseAt: 0, replies: { main: 0, threads: {} }, excerpt: "", unread: false } },
    });
  } finally {
    await gateway.close();
  }
}, 15_000);

it("pushes Main activity to the owner's status socket without an open conversation", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, extraYaml: "toolDeferral: { enabled: false }" });
  try {
    const owner = await gateway.socket("alice");
    const other = await gateway.socket("bob");
    for (const socket of [owner, other]) {
      socket.send({ type: "subscribeStatus" });
      await socket.flush();
    }
    const nudges = () => owner.events.filter(({ type }) => type === "agent_activity");
    gateway.script({ tool: "bash", id: "count", args: { command: "sleep 0.8; echo 2" } }, "Two basil plants.");
    const send = gateway.send("alice", "Count the plants", { clientSendId: "status-main" });
    await vi.waitFor(async () => {
      expect(nudges()).toContainEqual({ type: "agent_activity", agentId: "pilot" });
      const { agents } = await (await gateway.request("alice", route)).json();
      expect(agents.pilot.running).toBe(true);
    });
    const whileRunning = nudges().length;
    expect((await send).status).toBe(202);
    await vi.waitFor(async () => {
      expect(nudges().length).toBeGreaterThan(whileRunning);
      const { agents } = await (await gateway.request("alice", route)).json();
      expect(agents.pilot).toMatchObject({ running: false, excerpt: "Two basil plants." });
    });
    await other.flush();
    expect(other.events).not.toContainEqual({ type: "agent_activity", agentId: "pilot" });
  } finally {
    await gateway.close();
  }
}, 15_000);

it("observes channel and private-thread turns, then removes a closed thread from activity", async () => {
  let channels!: ExtensionContext;
  const gateway = await startDurableTestGateway({
    startChannels(ctx) {
      channels = ctx;
      ctx.registerChannelOwnerResolver!("slack", () => "local");
      ctx.registerDeliverySink("slack", async () => ({ receipt: "123.456" }));
    },
  });
  const activity = async () => (await (await gateway.request("local", route)).json()).agents.pilot;
  const post = (path: string, body: object) => gateway.request("local", path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  let releaseMain!: (text: string) => void;
  const mainAnswer = new Promise<string>((resolve) => { releaseMain = resolve; });
  let releaseThread!: (text: string) => void;
  const threadAnswer = new Promise<string>((resolve) => { releaseThread = resolve; });
  const threads = "/api/agents/pilot/threads";
  try {
    expect(await activity()).toMatchObject({ lastResponseAt: 0, unread: false });
    const status = await gateway.socket();
    status.send({ type: "subscribeStatus" });
    await status.flush();
    const nudges = () => status.events.filter(({ type }) => type === "agent_activity");
    gateway.script(() => mainAnswer);
    expect(await channels.submitChannelInput!({
      agentId: "pilot", owner: "local", surface: "slack", requestId: "slack:orchard:first",
      actor: { surface: "slack", team: "T-orchard", id: "U-worker", name: "Morgan" },
      route: { sink: "slack", destination: { channel: "D-orchard" }, ingress: {
        surface: "slack", team: "T-orchard", botKey: "pilot", channel: "D-orchard",
      } },
      text: "Count the pears.",
    })).toMatchObject({ status: "admitted" });
    await vi.waitFor(async () => {
      expect(nudges()).toContainEqual({ type: "agent_activity", agentId: "pilot" });
      expect(await activity()).toMatchObject({ running: true, excerpt: "Count the pears.", ownExcerpt: true });
    });
    releaseMain("Four pears.\nThe count is final.");
    await vi.waitFor(async () => {
      expect(await activity()).toMatchObject({ running: false, excerpt: "Four pears. The count is final.", unread: true });
    });
    const main = await activity();
    const feed = await (await gateway.request("local", "/api/agents/pilot/feed")).json();
    const mainReply = feed.items.find((item: { role: string }) => item.role === "assistant");
    expect((await post(threads, { title: "Fork", messageId: mainReply.id })).status).toBe(201);
    expect(await activity()).not.toHaveProperty("threadReply");

    const created = await post(threads, { title: "Apples" });
    expect(created.status).toBe(201);
    const thread = await created.json();
    status.events.length = 0;
    gateway.script(() => threadAnswer);
    const turn = gateway.send("local", "Count the apples.", { sessionId: "thread:" + thread.id, clientSendId: "count-apples" });
    await vi.waitFor(async () => {
      expect(nudges()).toContainEqual({ type: "agent_activity", agentId: "pilot" });
      expect(await activity()).toMatchObject({
        running: true, workingThread: "Apples", excerpt: "Four pears. The count is final.", unread: true,
        // A running thread reports no finished reply, so its tab cannot light up when the run starts.
        replies: { main: main.replies.main, threads: expect.objectContaining({ [thread.id]: 0 }) },
      });
    });
    const inFlight = nudges().length;
    releaseThread("Six apples.");
    expect((await turn).status).toBe(202);
    await vi.waitFor(async () => {
      expect(nudges().length).toBeGreaterThan(inFlight);
      const summary = await activity();
      expect(summary).toMatchObject({ running: false, excerpt: "Four pears. The count is final." });
      expect(summary.lastResponseAt).toBeGreaterThan(main.lastResponseAt);
      expect(summary.replies.main).toBe(main.replies.main);
      expect(summary.replies.threads[thread.id]).toBeGreaterThanOrEqual(summary.threadReply.at);
      expect(summary.threadReply).toEqual({ thread: "Apples", text: "Six apples.", at: summary.lastResponseAt });
      expect(summary.lastMessageAt).toBe(summary.threadReply.at);
    });
    const beforeClose = nudges().length;
    expect((await post(threads + "/" + thread.id + "/close", { generation: thread.generation })).status).toBe(200);
    await vi.waitFor(async () => {
      expect(nudges().length).toBeGreaterThan(beforeClose);
      const summary = await activity();
      expect(summary).toMatchObject({ running: false, lastResponseAt: main.lastResponseAt });
      expect(summary).not.toHaveProperty("threadReply");
    });
  } finally {
    releaseMain("Released.");
    releaseThread("Released.");
    await gateway.close();
  }
}, 15_000);

it("reports the most recently active of two working web threads", async () => {
  const gateway = await startDurableTestGateway();
  let settle!: (text: string) => void;
  const answer = new Promise<string>((resolve) => { settle = resolve; });
  const activity = async () => (await (await gateway.request("local", route)).json()).agents.pilot;
  async function createThread(title: string) {
    const response = await gateway.request("local", "/api/agents/pilot/threads", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title }),
    });
    expect(response.status).toBe(201);
    return (await response.json()).id;
  }
  try {
    const orchard = await createThread("Orchard");
    const nursery = await createThread("Nursery");
    gateway.script(() => answer, () => answer);
    const first = gateway.send("local", "Inspect the nursery beds.", { sessionId: "thread:" + nursery, clientSendId: "nursery-first" });
    await vi.waitFor(async () => expect(await activity()).toMatchObject({ running: true, workingThread: "Nursery" }));
    const second = gateway.send("local", "Inspect the orchard rows.", { sessionId: "thread:" + orchard, clientSendId: "orchard-second" });
    await vi.waitFor(async () => expect(await activity()).toMatchObject({ running: true, workingThread: "Orchard" }));
    settle("Inspection complete.");
    expect((await first).ok).toBe(true);
    expect((await second).ok).toBe(true);
  } finally {
    settle("Released.");
    await gateway.close();
  }
}, 15_000);

it("finds the last reply behind unanswered inputs and leaves pre-upgrade replies read", async () => {
  const gateway = await startDurableTestGateway();
  try {
    gateway.script("Only the first request has an answer.");
    expect((await gateway.send("local", "First request", { clientSendId: "answered" })).status).toBe(202);
    const response = await gateway.request("local", route);
    const initial = (await response.json()).agents.pilot;
    expect(initial).toMatchObject({ excerpt: "Only the first request has an answer.", unread: false });
    expect(initial.lastResponseAt).toBeGreaterThan(0);

    const longText = "# Latest   **unanswered**\ninput " + "x".repeat(150);
    for (let i = 0; i < 22; i++) {
      gateway.script({ errorMessage: "Provider is not configured: faux" });
      const failed = await gateway.send("local", i === 21 ? longText + "\nSecond line." : "Unanswered request " + i, { clientSendId: "unanswered-" + i });
      expect(failed.status).toBe(202);
    }
    const after = (await (await gateway.request("local", route)).json()).agents.pilot;
    expect(after).toEqual({
      running: false,
      excerpt: "Latest unanswered input " + "x".repeat(96),
      ownExcerpt: true,
      lastResponseAt: initial.lastResponseAt,
      replies: { main: initial.replies.main, threads: {} },
      lastMessageAt: expect.any(Number),
      unread: false,
    });
  } finally {
    await gateway.close();
  }
}, 20_000);

it.each(["", "Attached file(s)."])("shows a file-only Main input (%j) as a sent attachment", async (message) => {
  const gateway = await startDurableTestGateway();
  try {
    const inbound = path.join(gateway.home, "media", "inbound");
    await fs.mkdir(inbound, { recursive: true });
    const file = path.join(inbound, "orchard.csv");
    await fs.writeFile(file, "fruit,count\npear,3\n");
    gateway.script({ errorMessage: "Provider is not configured: faux" });
    const response = await gateway.send("local", message, {
      clientSendId: "orchard-file",
      attachments: [{ path: file, mimeType: "text/csv", filename: "orchard.csv" }],
    });
    expect(response.status).toBe(202);
    const { agents } = await (await gateway.request("local", route)).json();
    expect(agents.pilot).toMatchObject({ ownExcerpt: true, excerpt: "Sent orchard.csv" });
  } finally {
    await gateway.close();
  }
}, 15_000);

it("keeps background jobs out of sidebar activity even past the message budget", async () => {
  let channels!: ExtensionContext;
  const gateway = await startDurableTestGateway({ startChannels(ctx) { channels = ctx; } });
  let release!: (answer: string) => void;
  const answer = new Promise<string>((resolve) => { release = resolve; });
  try {
    const activity = async () => (await (await gateway.request("local", route)).json()).agents.pilot;
    expect(await activity()).toEqual({ running: false, excerpt: "", lastResponseAt: 0, replies: { main: 0, threads: {} }, unread: false });
    gateway.script("The green crates are empty.", () => answer, ...Array<string>(200).fill("Three pear crates."));
    expect((await gateway.send("local", "Check the green crates.", { clientSendId: "green-crates" })).status).toBe(202);
    const before = await activity();
    expect(before).toMatchObject({ running: false, excerpt: "The green crates are empty.", lastResponseAt: expect.any(Number) });
    const status = await gateway.socket();
    status.send({ type: "subscribeStatus" });
    await status.flush();
    const runTick = (offset: number) => channels.runJobTick!({
      agentId: "pilot", owner: "local", jobId: "orchard", jobName: "Orchard inventory",
      tickTime: 1_790_000_000_000 + offset, prompt: "Count the pear crates.", signal: new AbortController().signal,
    });
    const tick = runTick(0);
    await vi.waitFor(() => expect(gateway.callCount()).toBe(2));
    expect(await activity()).toEqual(before);
    await status.flush();
    expect(status.events).not.toContainEqual({ type: "agent_activity", agentId: "pilot" });
    release("Three pear crates.");
    expect(await tick).toMatchObject({ status: "done" });
    expect(await activity()).toEqual(before);
    for (let i = 1; i <= 200; i++) {
      expect(await runTick(i)).toMatchObject({ status: "done" });
    }
    expect(await activity()).toEqual(before);
  } finally {
    release("Released.");
    await gateway.close();
  }
}, 45_000);

it("persists read marks even for an agent ID that is also a JavaScript property name", async () => {
  const gateway = await startDurableTestGateway({
    additionalAgents: [{ id: "__proto__", model: { provider: "faux", model: "fixture" } }],
  });
  const get = async () => {
    const response = await gateway.request("local", route);
    expect(response.ok).toBe(true);
    const { agents } = await response.json();
    expect(Object.hasOwn(agents, "__proto__")).toBe(true);
    return agents["__proto__"];
  };
  const request = (body: object, method = "POST") =>
    ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    const mark = 4_102_444_800_000;
    expect((await gateway.request("local", "/api/me/agent-read", request({ agentId: "__proto__", seenAt: mark }, "PUT"))).ok).toBe(true);
    expect(await get()).toMatchObject({ unread: false, excerpt: "" });
    gateway.script("The special-ID agent answered.");
    expect((await gateway.request("local", "/api/agents/__proto__/messages", request({
      message: "Confirm this reply.", clientSendId: "special-id",
    }))).ok).toBe(true);
    await vi.waitFor(async () => expect(await get()).toMatchObject({ unread: false, excerpt: "The special-ID agent answered." }));
  } finally {
    await gateway.close();
  }
}, 15_000);
