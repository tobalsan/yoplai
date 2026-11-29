import type { ExtensionContext } from "@yoplai/shared";
import { expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

const route = "/api/me/agent-activity";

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
    expect(await activity()).toEqual({ running: false, lastResponseAt: 0, excerpt: "", unread: false });
    gateway.script({ tool: "bash", id: "count", args: { command: "sleep 0.8; echo 2" } }, "Two   basil plants.\nWater daily.");
    const send = gateway.send("alice", "Count the basil plants", { clientSendId: "count-basil" });
    await vi.waitFor(async () => expect(await activity()).toMatchObject({ running: true }));
    expect((await send).status).toBe(200);
    const result = await activity();
    expect(result).toEqual({ running: false, lastResponseAt: expect.any(Number), excerpt: "Two basil plants.", unread: true });
    expect(result.lastResponseAt).toBeGreaterThan(0);
    expect((await mark(result.lastResponseAt)).status).toBe(200);
    expect((await mark(0)).status).toBe(200);
    await gateway.restart();
    expect(await activity()).toEqual({ ...result, unread: false });
    expect(await (await gateway.request("bob", route)).json()).toEqual({
      agents: { pilot: { running: false, lastResponseAt: 0, excerpt: "", unread: false } },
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
    expect((await send).status).toBe(200);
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
      expect(await activity()).toMatchObject({ running: true, excerpt: "You: Count the pears." });
    });
    releaseMain("Four pears.\nThe count is final.");
    await vi.waitFor(async () => {
      expect(await activity()).toMatchObject({ running: false, excerpt: "Four pears.", unread: true });
    });
    const main = await activity();

    const created = await post(threads, { title: "Apples" });
    expect(created.status).toBe(201);
    const thread = await created.json();
    status.events.length = 0;
    gateway.script(() => threadAnswer);
    const turn = gateway.send("local", "Count the apples.", { sessionId: "thread:" + thread.id, clientSendId: "count-apples" });
    await vi.waitFor(async () => {
      expect(nudges()).toContainEqual({ type: "agent_activity", agentId: "pilot" });
      expect(await activity()).toMatchObject({ running: true, excerpt: "Four pears." });
    });
    const inFlight = nudges().length;
    releaseThread("Six apples.");
    expect((await turn).status).toBe(200);
    await vi.waitFor(async () => {
      expect(nudges().length).toBeGreaterThan(inFlight);
      const summary = await activity();
      expect(summary).toMatchObject({ running: false, excerpt: "Four pears." });
      expect(summary.lastResponseAt).toBeGreaterThan(main.lastResponseAt);
    });
    const beforeClose = nudges().length;
    expect((await post(threads + "/" + thread.id + "/close", { generation: thread.generation })).status).toBe(200);
    await vi.waitFor(async () => {
      expect(nudges().length).toBeGreaterThan(beforeClose);
      expect(await activity()).toMatchObject({ running: false, lastResponseAt: main.lastResponseAt });
    });
  } finally {
    releaseMain("Released.");
    releaseThread("Released.");
    await gateway.close();
  }
}, 15_000);

it("finds the last reply behind unanswered inputs and leaves pre-upgrade replies read", async () => {
  const gateway = await startDurableTestGateway();
  try {
    gateway.script("Only the first request has an answer.");
    expect((await gateway.send("local", "First request", { clientSendId: "answered" })).status).toBe(200);
    const response = await gateway.request("local", route);
    const initial = (await response.json()).agents.pilot;
    expect(initial).toMatchObject({ excerpt: "Only the first request has an answer.", unread: false });
    expect(initial.lastResponseAt).toBeGreaterThan(0);

    const longText = "Latest   unanswered input " + "x".repeat(150);
    for (let i = 0; i < 22; i++) {
      gateway.script({ errorMessage: "Provider is not configured: faux" });
      const failed = await gateway.send("local", i === 21 ? longText + "\nSecond line." : "Unanswered request " + i, { clientSendId: "unanswered-" + i });
      expect(failed.ok).toBe(false);
    }
    const after = (await (await gateway.request("local", route)).json()).agents.pilot;
    expect(after).toEqual({
      running: false,
      excerpt: "You: Latest unanswered input " + "x".repeat(91),
      lastResponseAt: initial.lastResponseAt,
      unread: false,
    });
  } finally {
    await gateway.close();
  }
}, 20_000);

it("keeps a background job out of the running state and reply timestamp", async () => {
  let channels!: ExtensionContext;
  const gateway = await startDurableTestGateway({ startChannels(ctx) { channels = ctx; } });
  let release!: (answer: string) => void;
  const answer = new Promise<string>((resolve) => { release = resolve; });
  try {
    const status = await gateway.socket();
    status.send({ type: "subscribeStatus" });
    await status.flush();
    const activity = async () => (await (await gateway.request("local", route)).json()).agents.pilot;
    expect(await activity()).toEqual({ running: false, excerpt: "", lastResponseAt: 0, unread: false });
    gateway.script(() => answer);
    const tick = channels.runJobTick!({
      agentId: "pilot", owner: "local", jobId: "orchard", jobName: "Orchard inventory",
      tickTime: 1_790_000_000_000, prompt: "Count the pear crates.", signal: new AbortController().signal,
    });
    await vi.waitFor(() => expect(gateway.callCount()).toBe(1));
    expect(await activity()).toEqual({ running: false, excerpt: "", lastResponseAt: 0, unread: false });
    await status.flush();
    expect(status.events).not.toContainEqual({ type: "agent_activity", agentId: "pilot" });
    release("Three pear crates.");
    expect(await tick).toMatchObject({ status: "done" });
    await vi.waitFor(async () => expect(await activity()).toEqual({
      running: false, excerpt: "You: Orchard inventory completed: Three pear crates.", lastResponseAt: 0, unread: false,
    }));
  } finally {
    release("Released.");
    await gateway.close();
  }
}, 15_000);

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
    expect(await get()).toMatchObject({ unread: false, excerpt: "The special-ID agent answered." });
  } finally {
    await gateway.close();
  }
}, 15_000);
