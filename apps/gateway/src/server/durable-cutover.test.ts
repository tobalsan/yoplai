import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { MattermostBot } from "../../../../packages/extensions/mattermost/src/bot.js";
import { ALICE, BOT, DM_CHANNEL, FakeMattermost, FakeSocketFactory, TOKEN } from "../../../../packages/extensions/mattermost/src/test-fakes.js";
import type { DmChannelInput, ExtensionContext, FeedWindow, JobTickInput, WebhookInput } from "@yoplai/shared";
import { afterEach, expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

const slackDm: DmChannelInput = {
  agentId: "pilot", owner: "local", surface: "slack", requestId: "slack:T-garden:D-orchard:Ev-1",
  actor: { surface: "slack", team: "T-garden", id: "U-gardener", name: "Morgan" },
  route: { sink: "slack", destination: { channel: "D-orchard" }, ingress: {
    surface: "slack", team: "T-garden", botKey: "pilot", channel: "D-orchard",
  } },
  text: "Check the seedlings.",
};

let close: (() => Promise<void>) | undefined;
const gates: Array<() => void> = [];
afterEach(async () => {
  // A failed assertion must not leave a paused fixture that blocks the shutdown.
  for (const open of gates.splice(0)) open();
  await close?.();
  close = undefined;
  vi.unstubAllEnvs();
});

async function startCutoverFixture(options: Parameters<typeof startDurableTestGateway>[0] = {}) {
  let ctx!: ExtensionContext;
  let postFile!: string;
  const accounts = new Map<string, string>();
  let ownerOverride: ((call: number) => string | undefined) | undefined;
  let resolutions = 0;
  const gateway: Awaited<ReturnType<typeof startDurableTestGateway>> = await startDurableTestGateway({
    ...options,
    startChannels(context, home) {
      ctx = context;
      postFile = path.join(home, "posts.jsonl");
      ctx.registerChannelOwnerResolver!("slack", ({ actor }) => ownerOverride?.(++resolutions) ?? accounts.get(actor.id) ?? "local");
      ctx.registerDeliverySink("slack", async ({ text }) => {
        await fs.appendFile(postFile, text + "\n");
        return { receipt: "123.456" };
      });
    },
  });
  close = gateway.close;
  if (options.multiUser) for (const user of ["alice", "bob"] as const) accounts.set("U-" + user, gateway.accountId(user));
  return {
    ...gateway,
    /** A DM of a named account on the multi-user gateway. */
    dm: (user: "alice" | "bob", event: string): DmChannelInput => ({
      ...slackDm, owner: gateway.accountId(user), requestId: `slack:T-garden:D-${user}:${event}`,
      actor: { ...slackDm.actor, id: "U-" + user, name: user },
      route: { ...slackDm.route, destination: { channel: "D-" + user }, ingress: { ...slackDm.route.ingress, channel: "D-" + user } },
    }),
    submit: (input: DmChannelInput = slackDm) => ctx.submitChannelInput!(input),
    /** Changes who owns the DM from the n-th owner lookup on, for events whose pairing changes mid-admission. */
    overrideOwner(override: (call: number) => string | undefined) { resolutions = 0; ownerOverride = override; },
    webhook: (input: WebhookInput) => ctx.submitWebhookInput!(input),
    jobTick: (input: JobTickInput) => ctx.runJobTick!(input),
    async posts() {
      const text = await fs.readFile(postFile, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      return text.split("\n").filter(Boolean);
    },
    async window(): Promise<FeedWindow> {
      return (await gateway.request("local", "/api/agents/pilot/feed")).json();
    },
  };
}

it("answers a Slack retry as a duplicate after the user is switched to Durable", async () => {
  const gateway = await startCutoverFixture({ enableDurableMode: false });
  expect(await gateway.submit()).toEqual({ status: "not_durable" });
  await gateway.setDurableMode("local", true);
  expect(await gateway.submit()).toEqual({ status: "admitted", duplicate: true });
  expect(gateway.callCount()).toBe(0);
  expect((await gateway.window()).items).toEqual([]);
  expect(await gateway.posts()).toEqual([]);
});

it("answers a Slack retry as a duplicate after the user is switched back to the old chat", async () => {
  const gateway = await startCutoverFixture();
  expect(await gateway.submit()).toMatchObject({ status: "admitted", duplicate: false });
  await vi.waitFor(async () => expect(await gateway.posts()).toEqual(["The seedlings are ready."]), 5000);
  await gateway.setDurableMode("local", false);
  expect(await gateway.submit()).toEqual({ status: "admitted", duplicate: true });
  expect(gateway.callCount()).toBe(1);
  expect(await gateway.posts()).toEqual(["The seedlings are ready."]);
});

it("keeps the pin over a gateway restart and still runs a distinct event with identical text", async () => {
  const gateway = await startCutoverFixture({ enableDurableMode: false });
  expect(await gateway.submit()).toEqual({ status: "not_durable" });
  await gateway.setDurableMode("local", true);
  await gateway.restart();
  expect(await gateway.submit()).toEqual({ status: "admitted", duplicate: true });
  expect(await gateway.submit({ ...slackDm, requestId: "slack:T-garden:D-orchard:Ev-2" })).toMatchObject({ status: "admitted", duplicate: false });
  await vi.waitFor(async () => expect(await gateway.posts()).toEqual(["The seedlings are ready."]), 5000);
  expect(gateway.callCount()).toBe(1);
  expect((await gateway.window()).items.filter((item) => item.role === "user")).toHaveLength(1);
});

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => { resolve = release; });
  gates.push(() => resolve());
  return { promise, resolve };
}

const settled = (promise: Promise<unknown>) => Promise.race([promise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 300))]);

async function durableModeOf(gateway: Awaited<ReturnType<typeof startCutoverFixture>>) {
  const response = await gateway.request("local", "/api/me/durable-mode?local=1");
  return (await response.json() as { enabled: boolean }).enabled;
}

it("waits for an admission in flight before the flip, then answers its retry as a duplicate", async () => {
  const paused = latch();
  const reached = latch();
  const gateway = await startCutoverFixture({
    async afterInputCommit() {
      reached.resolve();
      await paused.promise;
    },
  });
  const first = gateway.submit();
  await reached.promise;
  const flip = gateway.request("local", "/api/me/durable-mode", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: false }),
  });
  expect(await settled(flip)).toBe(false);
  expect(await durableModeOf(gateway)).toBe(true);
  paused.resolve();
  expect(await first).toMatchObject({ status: "admitted", duplicate: false });
  expect((await flip).status).toBe(200);
  expect(await durableModeOf(gateway)).toBe(false);
  expect(await gateway.submit()).toEqual({ status: "admitted", duplicate: true });
  expect(gateway.callCount()).toBe(1);
});

it("abandons the flip with 503 when an admission does not finish in time", async () => {
  vi.stubEnv("YOPLAI_FLIP_HOLD_MS", "300");
  const paused = latch();
  const reached = latch();
  const gateway = await startCutoverFixture({
    async afterInputCommit() {
      reached.resolve();
      await paused.promise;
    },
  });
  const first = gateway.submit();
  await reached.promise;
  const put = () => gateway.request("local", "/api/me/durable-mode", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: false }),
  });
  expect((await put()).status).toBe(503);
  expect(await durableModeOf(gateway)).toBe(true);
  paused.resolve();
  await first;
  expect((await put()).status).toBe(200);
  expect(await durableModeOf(gateway)).toBe(false);
});

it("holds an event that arrives during the flip and hands it to the new backend", async () => {
  const paused = latch();
  const reached = latch();
  const gateway = await startCutoverFixture({
    async afterInputCommit() {
      reached.resolve();
      await paused.promise;
    },
  });
  const first = gateway.submit();
  await reached.promise;
  const flip = gateway.request("local", "/api/me/durable-mode", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: false }),
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const during = gateway.submit({ ...slackDm, requestId: "slack:T-garden:D-orchard:Ev-2" });
  expect(await settled(during)).toBe(false);
  paused.resolve();
  await first;
  expect((await flip).status).toBe(200);
  expect(await during).toEqual({ status: "not_durable" });
  expect(gateway.callCount()).toBe(1);
});

it("holds a web send that arrives during the flip and runs it on the old chat after rollback", async () => {
  const paused = latch();
  const reached = latch();
  const gateway = await startCutoverFixture({
    legacyAnswer: "Legacy reply",
    async afterInputCommit() {
      reached.resolve();
      await paused.promise;
    },
  });
  const first = gateway.submit();
  await reached.promise;
  const flip = gateway.request("local", "/api/me/durable-mode", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: false }),
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const send = gateway.postMessage("local", "Water the ferns.", { clientSendId: "send-1" });
  expect(await settled(send)).toBe(false);
  paused.resolve();
  await first;
  expect((await flip).status).toBe(200);
  const response = await send;
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ payloads: [{ text: "Legacy reply" }] });
  expect(gateway.callCount()).toBe(1);
});

const putMode = (gateway: Awaited<ReturnType<typeof startCutoverFixture>>, enabled: boolean) =>
  gateway.request("local", "/api/me/durable-mode", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }),
  });

it("delivers a Durable answer that ends inside the drain window before the setting is written", async () => {
  const sending = latch();
  const gateway = await startCutoverFixture({ deliveryFixture: { beforeSend: () => sending.promise } });
  expect(await gateway.submit()).toMatchObject({ status: "admitted", duplicate: false });
  const flip = putMode(gateway, false);
  expect(await settled(flip)).toBe(false);
  expect(await durableModeOf(gateway)).toBe(true);
  sending.resolve();
  expect((await flip).status).toBe(200);
  expect(await durableModeOf(gateway)).toBe(false);
  await vi.waitFor(async () => expect(await gateway.posts()).toEqual(["The seedlings are ready."]), 5000);
});

it("ends a stuck drain at its bound and still completes the flip", async () => {
  vi.stubEnv("YOPLAI_FLIP_DRAIN_MS", "400");
  const sending = latch();
  const gateway = await startCutoverFixture({ deliveryFixture: { beforeSend: () => sending.promise } });
  await gateway.submit();
  const started = Date.now();
  const flip = await putMode(gateway, false);
  expect(flip.status).toBe(200);
  expect(Date.now() - started).toBeGreaterThanOrEqual(350);
  expect(await durableModeOf(gateway)).toBe(false);
  sending.resolve();
});

it("completes the flip at the bound with a Durable tool call still running, and admits nothing new to Durable", async () => {
  vi.stubEnv("YOPLAI_FLIP_DRAIN_MS", "400");
  const working = latch();
  const resume = latch();
  const gateway = await startCutoverFixture({
    legacyAnswer: "Legacy reply",
    fixture: { extension: defineExtension({
      name: "garden-survey",
      tools: [defineTool({
        name: "survey", description: "Finish the garden survey.", parameters: { type: "object" },
        async execute() {
          working.resolve();
          await resume.promise;
          return { output: [{ type: "text", text: "The survey is complete." }] };
        },
      })],
    }) },
  });
  gateway.script({ tool: "survey" }, "Both gardens are healthy.");
  await gateway.submit();
  await working.promise;
  const flip = await putMode(gateway, false);
  expect(flip.status).toBe(200);
  expect(await durableModeOf(gateway)).toBe(false);
  expect(await gateway.submit({ ...slackDm, requestId: "slack:T-garden:D-orchard:Ev-2" })).toEqual({ status: "not_durable" });
  expect(gateway.callCount()).toBe(1);
  resume.resolve();
});

it("lets a running legacy turn and its queued message finish on the old path, then flips to Durable", async () => {
  const running = latch();
  const finish = latch();
  const gateway = await startCutoverFixture({
    enableDurableMode: false,
    legacyAnswer: "Legacy reply",
    async legacyGate() {
      running.resolve();
      await finish.promise;
    },
  });
  const first = gateway.postMessage("local", "Water the ferns.", { sessionId: "garden" });
  await running.promise;
  const queued = await gateway.postMessage("local", "Then the beds.", { sessionId: "garden" });
  expect(await queued.json()).toMatchObject({ meta: { queued: true } });
  const flip = putMode(gateway, true);
  expect(await settled(flip)).toBe(false);
  expect(await durableModeOf(gateway)).toBe(false);
  finish.resolve();
  expect((await first).status).toBe(200);
  expect((await flip).status).toBe(200);
  expect(await durableModeOf(gateway)).toBe(true);
  const { messages } = await gateway.history("local", "?sessionId=garden&view=simple") as never;
  expect((messages as Array<{ role: string; content: string }>).filter((message) => message.role === "assistant").map((message) => message.content))
    .toEqual(["Legacy reply", "Legacy reply"]);
  expect(gateway.callCount()).toBe(0);
});

it("keeps one account's flip from delaying or rerouting another account's events", async () => {
  const paused = latch();
  const reached = latch();
  let pause = true;
  const gateway = await startCutoverFixture({
    multiUser: true,
    async afterInputCommit() {
      if (!pause) return;
      pause = false;
      reached.resolve();
      await paused.promise;
    },
  });
  const putAs = (user: "alice" | "bob", enabled: boolean) => gateway.request(user, "/api/me/durable-mode", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }),
  });
  const first = gateway.submit(gateway.dm("alice", "Ev-1"));
  await reached.promise;
  const aliceFlip = putAs("alice", false);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const bobEvent = gateway.submit(gateway.dm("bob", "Ev-1"));
  expect(await settled(bobEvent)).toBe(true);
  expect(await bobEvent).toMatchObject({ status: "admitted", duplicate: false });
  expect((await putAs("bob", false)).status).toBe(200);
  expect(await settled(aliceFlip)).toBe(false);
  paused.resolve();
  await first;
  expect((await aliceFlip).status).toBe(200);
  expect(await gateway.submit(gateway.dm("alice", "Ev-1"))).toEqual({ status: "admitted", duplicate: true });
  expect(await gateway.submit(gateway.dm("bob", "Ev-1"))).toEqual({ status: "admitted", duplicate: true });
  expect(await gateway.submit(gateway.dm("alice", "Ev-2"))).toEqual({ status: "not_durable" });
});

it("answers a retry as a duplicate in both directions on a multi-user gateway", async () => {
  const gateway = await startCutoverFixture({ multiUser: true });
  const putAs = (enabled: boolean) => gateway.request("alice", "/api/me/durable-mode", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }),
  });
  expect(await gateway.submit(gateway.dm("alice", "Ev-1"))).toMatchObject({ status: "admitted", duplicate: false });
  await gateway.waitForIdle("alice");
  await putAs(false);
  expect(await gateway.submit(gateway.dm("alice", "Ev-1"))).toEqual({ status: "admitted", duplicate: true });
  expect(await gateway.submit(gateway.dm("alice", "Ev-2"))).toEqual({ status: "not_durable" });
  await putAs(true);
  expect(await gateway.submit(gateway.dm("alice", "Ev-2"))).toEqual({ status: "admitted", duplicate: true });
  expect(gateway.callCount()).toBe(1);
});

it("leaves a pin when a failure comes after the input commit, so a retry after the flip is a duplicate", async () => {
  let fail = true;
  const gateway = await startCutoverFixture({
    afterInputCommit() {
      if (!fail) return;
      fail = false;
      throw new Error("Fixture stopped after the input commit.");
    },
  });
  await expect(gateway.submit()).rejects.toThrow();
  await gateway.waitForIdle("local");
  expect((await putMode(gateway, false)).status).toBe(200);
  expect(await gateway.submit()).toEqual({ status: "admitted", duplicate: true });
});

it("leaves no pin when a failure comes before the input commit, so the retry after the flip runs", async () => {
  const gateway = await startCutoverFixture();
  gateway.failBetweenCommits();
  await expect(gateway.submit()).rejects.toThrow();
  expect((await putMode(gateway, false)).status).toBe(200);
  expect(await gateway.submit()).toEqual({ status: "not_durable" });
});

it("pins a webhook delivery across the flip in both directions and gives a delivery without an id no dedupe", async () => {
  const gateway = await startCutoverFixture();
  const hook = (deliveryId?: string): WebhookInput => ({
    agentId: "pilot", owner: "local", name: "orchard-sensor", requestId: "req-" + (deliveryId ?? "none"), deliveryId, text: "Soil is dry.",
  });
  expect(await gateway.webhook(hook("d-1"))).toMatchObject({ status: "admitted", duplicate: false });
  expect(await gateway.webhook(hook())).toMatchObject({ status: "admitted", duplicate: false });
  await putMode(gateway, false);
  expect(await gateway.webhook(hook("d-1"))).toEqual({ status: "admitted", duplicate: true });
  expect(await gateway.webhook(hook())).toEqual({ status: "not_durable" });
  expect(await gateway.webhook(hook("d-2"))).toEqual({ status: "not_durable" });
  await putMode(gateway, true);
  expect(await gateway.webhook(hook("d-2"))).toEqual({ status: "admitted", duplicate: true });
});

it("does not let a long-running admitted job tick hold the flip", async () => {
  const working = latch();
  const resume = latch();
  const gateway = await startCutoverFixture({
    fixture: { extension: defineExtension({
      name: "garden-survey",
      tools: [defineTool({
        name: "survey", description: "Finish the garden survey.", parameters: { type: "object" },
        async execute() {
          working.resolve();
          await resume.promise;
          return { output: [{ type: "text", text: "The survey is complete." }] };
        },
      })],
    }) },
  });
  gateway.script({ tool: "survey" }, "Both gardens are healthy.");
  const tick = gateway.jobTick({ agentId: "pilot", owner: "local", jobId: "j-1", jobName: "Survey", tickTime: 1, prompt: "Survey.", signal: new AbortController().signal });
  await working.promise;
  const started = Date.now();
  expect((await putMode(gateway, false)).status).toBe(200);
  expect(Date.now() - started).toBeLessThan(3000);
  resume.resolve();
  await tick.catch(() => undefined);
});

it("runs a newer setting pulled from a linked gateway through the same drain", async () => {
  const sending = latch();
  const peer = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(request.method === "GET" ? JSON.stringify({ enabled: false, updatedAt: new Date(Date.now() + 60_000).toISOString() }) : "{}");
  }).listen(0, "127.0.0.1");
  await once(peer, "listening");
  const gateway = await startCutoverFixture({ deliveryFixture: { beforeSend: () => sending.promise } });
  try {
    const { getRemoteGatewayStore } = await import("../relay/state.js");
    getRemoteGatewayStore().save({ name: "peer", url: "http://127.0.0.1:" + (peer.address() as AddressInfo).port });
    await gateway.submit();
    const read = gateway.request("local", "/api/me/durable-mode");
    expect(await settled(read)).toBe(false);
    expect(await durableModeOf(gateway)).toBe(true);
    sending.resolve();
    expect(await (await read).json()).toMatchObject({ enabled: false });
    await vi.waitFor(async () => expect(await gateway.posts()).toEqual(["The seedlings are ready."]), 5000);
  } finally {
    peer.close();
  }
});

it("runs a real Mattermost DM once on the old chat and answers its retry after the switch to Durable as a duplicate", async () => {
  const server = new FakeMattermost();
  const http = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const headers = Object.fromEntries(
      Object.entries(req.headers).flatMap(([key, value]) => typeof value === "string" ? [[key, value]] : []),
    );
    const data = Buffer.concat(chunks);
    const body = headers["content-type"]?.startsWith("multipart/form-data")
      ? await new Response(data, { headers }).formData()
      : data.length ? data.toString() : undefined;
    const response = await server.fetch("http://localhost" + req.url, { method: req.method, headers, body });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(await response.text());
  }).listen(0, "127.0.0.1");
  await once(http, "listening");
  const listenUrl = "http://127.0.0.1:" + (http.address() as AddressInfo).port;
  const sockets = new FakeSocketFactory();
  let bot!: MattermostBot;
  let ingress!: ExtensionContext["submitChannelInput"];
  const requests: DmChannelInput[] = [];
  const gateway = await startDurableTestGateway({
    enableDurableMode: false,
    legacyAnswer: "Legacy reply",
    extraYaml: "codemode: true",
    async startChannels(ctx) {
      const { createMattermostBot } = await import("@yoplai/extension-mattermost");
      const registry = await import("../../../../packages/extensions/mattermost/src/bot-registry.js");
      const { createMattermostDeliverySink } = await import("../../../../packages/extensions/mattermost/src/agent-tools.js");
      const { setMattermostContext, clearMattermostContext } = await import("../../../../packages/extensions/mattermost/src/context.js");
      const submit = ctx.submitChannelInput!;
      ingress = submit;
      ctx.submitChannelInput = (input) => { if (input.owner !== undefined) requests.push(input); return submit(input); };
      setMattermostContext(ctx);
      bot = createMattermostBot(ctx.getAgents(), {
        token: TOKEN, url: listenUrl + "/", dm: { agent: "pilot", allowFrom: [ALICE.id] },
      }, { createSocket: sockets.create })!;
      const previousSockets = sockets.sockets.length;
      const started = bot.start();
      await vi.waitFor(() => expect(sockets.sockets).toHaveLength(previousSockets + 1));
      sockets.last().open();
      sockets.last().hello("garden-connection");
      await started;
      registry.registerComponentBot(bot);
      ctx.registerChannelOwnerResolver!("mattermost", registry.resolveMattermostDmOwner);
      ctx.registerDeliverySink("mattermost", createMattermostDeliverySink(ctx));
      return async () => {
        await bot.stop();
        registry.clearActiveBots();
        clearMattermostContext();
      };
    },
  });
  close = async () => { await gateway.close(); http.close(); };
  const post = server.addPost({ channel_id: DM_CHANNEL, user_id: ALICE.id, message: "Water the ferns." });
  const event = { event: "posted", data: { post: JSON.stringify(post), channel_type: "D", sender_name: "@alice" } };
  await bot.handleEvent(event);
  await vi.waitFor(() => expect(server.created()).toEqual([{ channel_id: DM_CHANNEL, message: "Legacy reply" }]));
  await gateway.setDurableMode("local", true);
  await bot.handleEvent(event);
  await gateway.restart();
  await bot.handleEvent(event);
  expect(await ingress!(requests[0]!)).toEqual({ status: "admitted", duplicate: true });
  // The first bot dedupes in memory, so only the restarted bot sends the retry to the gateway.
  expect(requests.map(({ requestId }) => requestId)).toEqual([`mm:${listenUrl}:${post.id}`, `mm:${listenUrl}:${post.id}`]);
  expect(gateway.callCount()).toBe(0);
  expect(server.created()).toEqual([{ channel_id: DM_CHANNEL, message: "Legacy reply" }]);
}, 15_000);

it("runs a paired account's real Mattermost DM once across a flip in both directions on a multi-user gateway", async () => {
  const peer = new FakeMattermost();
  const alice = { ...ALICE, email: "alice@example.test" };
  peer.users.set(alice.id, alice);
  peer.channelMembers.set(DM_CHANNEL, new Set([alice.id, BOT.id]));
  const server = "https://orchard.example.test";
  const sockets = new FakeSocketFactory();
  let bot!: MattermostBot;
  const requests: DmChannelInput[] = [];
  const gateway = await startDurableTestGateway({
    multiUser: true,
    legacyAnswer: "Legacy reply",
    async startChannels(ctx) {
      const { createMattermostBot } = await import("@yoplai/extension-mattermost");
      const registry = await import("../../../../packages/extensions/mattermost/src/bot-registry.js");
      const { createMattermostDeliverySink } = await import("../../../../packages/extensions/mattermost/src/agent-tools.js");
      const { setMattermostContext, clearMattermostContext } = await import("../../../../packages/extensions/mattermost/src/context.js");
      const submit = ctx.submitChannelInput!;
      ctx.submitChannelInput = (input) => { if (input.owner !== undefined) requests.push(input); return submit(input); };
      setMattermostContext(ctx);
      bot = createMattermostBot(ctx.getAgents(), { token: TOKEN, url: server, dm: { agent: "pilot" } }, {
        fetch: (url, init) => peer.fetch(url, init),
        createSocket: (...args) => {
          const socket = sockets.create(...args);
          queueMicrotask(() => { socket.open(); socket.hello("orchard-connection"); });
          return socket;
        },
      })!;
      await bot.start();
      registry.registerComponentBot(bot);
      ctx.registerChannelOwnerResolver!("mattermost", registry.resolveMattermostDmOwner);
      ctx.registerDeliverySink("mattermost", createMattermostDeliverySink(ctx));
      return async () => { await bot.stop(); registry.clearActiveBots(); clearMattermostContext(); };
    },
  });
  close = gateway.close;
  const { getSurfaceLinkService } = await import("@yoplai/shared");
  const link = await getSurfaceLinkService()!.issue({ surface: "mattermost", scope: server, externalId: ALICE.id, username: "alice" });
  const paired = await gateway.request("alice", new URL(link).pathname, { method: "POST", headers: { Origin: "http://localhost:3000" } });
  expect(paired.status).toBe(200);
  const putAs = (enabled: boolean) => gateway.request("alice", "/api/me/durable-mode", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }),
  });
  const dm = (message: string) => {
    const post = peer.addPost({ channel_id: DM_CHANNEL, user_id: ALICE.id, message });
    return { id: post.id, event: { event: "posted", data: { post: JSON.stringify(post), channel_type: "D", sender_name: "@alice" } } };
  };
  const aliceId = gateway.accountId("alice");

  // Durable first: one run and one reply. The retry reaches the gateway through a restarted bot after the rollback.
  const first = dm("Water the ferns.");
  await bot.handleEvent(first.event);
  await vi.waitFor(() => expect(peer.created()).toEqual([{ channel_id: DM_CHANNEL, message: "The seedlings are ready." }]), 5000);
  await gateway.waitForIdle("alice");
  expect((await putAs(false)).status).toBe(200);
  await gateway.restart();
  await bot.handleEvent(first.event);
  expect(requests.map(({ requestId, owner }) => [requestId, owner])).toEqual([
    [`mm:${server}:${first.id}`, aliceId], [`mm:${server}:${first.id}`, aliceId],
  ]);
  expect(gateway.callCount()).toBe(1);
  expect(peer.created()).toHaveLength(1);

  // Old chat next: one legacy reply. The retry after switching back on is a duplicate.
  const second = dm("Prune the roses.");
  await bot.handleEvent(second.event);
  await vi.waitFor(() => expect(peer.created()).toHaveLength(2), 5000);
  expect(peer.created()[1]).toEqual({ channel_id: DM_CHANNEL, message: "Legacy reply" });
  expect((await putAs(true)).status).toBe(200);
  await gateway.restart();
  await bot.handleEvent(second.event);
  expect(requests.map(({ requestId }) => requestId).slice(2)).toEqual([`mm:${server}:${second.id}`, `mm:${server}:${second.id}`]);
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(gateway.callCount()).toBe(1);
  expect(peer.created()).toHaveLength(2);
  const feed = await (await gateway.request("alice", "/api/agents/pilot/feed")).json() as FeedWindow;
  expect(feed.items.filter((item) => item.role === "user").map((item) => item.text)).toEqual(["Water the ferns."]);
  expect(feed.items.filter((item) => item.role === "assistant").map((item) => item.text)).toEqual(["The seedlings are ready."]);
}, 30_000);

it("pins the legacy handoff when pairing changes while the host admits, so the retry is a duplicate", async () => {
  const gateway = await startCutoverFixture();
  // The first lookup passes. The host's second check finds the DM no longer paired.
  gateway.overrideOwner((call) => call === 1 ? "local" : "someone-else");
  expect(await gateway.submit()).toEqual({ status: "not_durable" });
  gateway.overrideOwner(() => "local");
  expect(await gateway.submit()).toEqual({ status: "admitted", duplicate: true });
  expect(gateway.callCount()).toBe(0);
});
