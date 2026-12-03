import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import type { Extension } from "@yoplai/shared";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

type Gateway = Awaited<ReturnType<typeof startDurableTestGateway>>;

const LONG = "Pears like sun. Apples like shade. Plums need water. Figs need heat. Cherries need frost. Quinces need space.";
const SHORT = "Plant pears first.";

async function post(gateway: Gateway, pathname: string, body: object) {
  const response = await gateway.request("local", pathname, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  expect(response.ok).toBe(true);
  return response.json();
}

async function roomWith(gateway: Gateway, ...agentIds: string[]) {
  const { id } = await post(gateway, "/api/chat-projects", { name: "Orchard" }) as { id: string };
  for (const agentId of agentIds) await post(gateway, `/api/rooms/${id}/agents`, { agentId });
  return `/api/rooms/${id}`;
}

const say = (gateway: Gateway, room: string, clientSendId: string, message: string) =>
  post(gateway, room + "/messages", { clientSendId, message });

async function feedTexts(gateway: Gateway, room: string) {
  const { items } = await (await gateway.request("local", room + "/feed")).json() as { items: { sender: string; text: string }[] };
  return items.map(({ sender, text }) => `${sender}: ${text}`);
}

function lastUserInput(gateway: Gateway, index: number) {
  const content = gateway.requests[index]?.messages.filter((item) => item.role === "user").at(-1)?.content;
  return typeof content === "string" ? content : content?.map((block) => block.type === "text" ? block.text : "").join("");
}

function latch() {
  let resolve!: () => void;
  let settled = false;
  const promise = new Promise<void>((release) => { resolve = () => { settled = true; release(); }; });
  return { promise, resolve, settled: () => settled };
}

function userInputs(gateway: Gateway, index: number) {
  return gateway.requests[index]?.messages.filter((item) => item.role === "user").map((item) =>
    typeof item.content === "string" ? item.content : item.content.map((block) => block.type === "text" ? block.text : "").join("")).join("\n\n");
}

async function startGateway(options: Parameters<typeof startDurableTestGateway>[0] = {}) {
  const { humanChatExtension } = await import("@yoplai/extension-human-chat");
  return startDurableTestGateway({ enableDurableMode: false, fixtureExtensions: [humanChatExtension], ...options });
}

it("sends an over-long room draft from an agent without human-chat config back once, before it posts", async () => {
  const gateway = await startGateway();
  try {
    const room = await roomWith(gateway, "pilot");
    gateway.script(LONG, SHORT);
    await say(gateway, room, "ask", "@pilot What should we plant?");
    await vi.waitFor(async () => expect(await feedTexts(gateway, room)).toContain("pilot: " + SHORT), { timeout: 10_000 });

    expect(await feedTexts(gateway, room)).toEqual(["Local user: @pilot What should we plant?", "pilot: " + SHORT]);
    expect(gateway.callCount()).toBe(2);
    expect(gateway.prompt(0)).toContain("at most 5 short sentences of at most 25 words");
    expect(lastUserInput(gateway, 0)).toContain("Reply on one topic, in at most 5 short sentences of at most 25 words each");
    expect(lastUserInput(gateway, 1)).toContain("too_many_sentences (6 sentences, max 5)");
    expect(gateway.offeredTools(0)).not.toContain("reply_mode");
    expect(gateway.prompt(0) + (lastUserInput(gateway, 1) ?? "")).not.toMatch(/long mode|topic plan/i);
  } finally {
    await gateway.close();
  }
}, 20_000);

it("judges a room draft by the agent's own limits and withholds reply_mode from a configured agent", async () => {
  const gateway = await startGateway({
    additionalAgents: [{ id: "scout", model: { provider: "faux", model: "fixture" }, extraYaml: "extensions: { human-chat: { max_sentences: 2 } }" }],
  });
  try {
    const room = await roomWith(gateway, "scout");
    gateway.script("Pears first. Then figs. Then plums.", "Pears first. Then figs.");
    await say(gateway, room, "ask", "@scout What should we plant?");
    await vi.waitFor(async () => expect(await feedTexts(gateway, room)).toContain("scout: Pears first. Then figs."), { timeout: 10_000 });

    expect(gateway.callCount()).toBe(2);
    expect(gateway.prompt(0)).toContain("at most 2 short sentences");
    expect(lastUserInput(gateway, 1)).toContain("too_many_sentences (3 sentences, max 2)");
    expect(gateway.offeredTools(0)).not.toContain("reply_mode");
  } finally {
    await gateway.close();
  }
}, 20_000);

it("changes nothing in a 1:1 chat for an agent without config, and keeps long mode for a configured one", async () => {
  const gateway = await startGateway({
    enableDurableMode: true,
    additionalAgents: [{ id: "scout", model: { provider: "faux", model: "fixture" }, extraYaml: "extensions: { human-chat: {} }" }],
  });
  try {
    gateway.script(LONG, LONG, SHORT);
    expect((await gateway.send("local", "What should we plant?", { clientSendId: "plain" })).status).toBe(202);
    expect((await gateway.waitForIdle("local")).items.at(-1)).toMatchObject({ role: "assistant", text: LONG });
    expect(gateway.callCount()).toBe(1);
    expect(gateway.prompt(0)).not.toContain("Chat replies");
    expect(lastUserInput(gateway, 0)).not.toContain("Reply on one topic");
    expect(gateway.offeredTools(0)).not.toContain("reply_mode");

    const response = await gateway.request("local", "/api/agents/scout/messages", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "What should we plant?", clientSendId: "configured" }),
    });
    expect(response.status).toBe(202);
    // Today's 1:1 behavior for a configured agent: the long draft is sent back for a rewrite.
    await vi.waitFor(() => expect(gateway.callCount()).toBe(3), { timeout: 10_000 });
    expect(gateway.prompt(1)).toContain("## Chat replies");
    expect(lastUserInput(gateway, 1)).toContain("declare long mode");
    expect(gateway.offeredTools(1)).toContain("reply_mode");
  } finally {
    await gateway.close();
  }
}, 20_000);

it("sends the draft unlinted when a room mention is already queued at the final answer, then answers that mention", async () => {
  const release = latch();
  const drafting = latch();
  const queued = latch();
  const gateway = await startGateway({ afterRoomCommit({ lastSeq }) { if (lastSeq === 2) queued.resolve(); } });
  try {
    const room = await roomWith(gateway, "pilot");
    gateway.script(async () => { drafting.resolve(); await release.promise; return LONG; }, "Figs need heat.");
    await say(gateway, room, "first", "@pilot What should we plant?");
    await drafting.promise;
    await say(gateway, room, "second", "@pilot And what about figs?");
    await queued.promise;
    release.resolve();
    await vi.waitFor(async () => expect(await feedTexts(gateway, room)).toContain("pilot: Figs need heat."), { timeout: 10_000 });

    expect(await feedTexts(gateway, room)).toEqual([
      "Local user: @pilot What should we plant?", "Local user: @pilot And what about figs?",
      "pilot: " + LONG, "pilot: Figs need heat.",
    ]);
    expect(gateway.callCount()).toBe(2);
    expect(userInputs(gateway, 1)).toContain("And what about figs?");
    expect(userInputs(gateway, 1)).not.toContain("too_many_sentences");
  } finally {
    release.resolve();
    await gateway.close();
  }
}, 20_000);

type User = Parameters<Gateway["request"]>[0];

async function postAs(gateway: Gateway, user: User, pathname: string, body: object) {
  const response = await gateway.request(user, pathname, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  expect(response.ok).toBe(true);
  return response.json();
}

async function feedAs(gateway: Gateway, user: User, room: string) {
  const { items } = await (await gateway.request(user, room + "/feed")).json() as { items: { sender: string; text: string }[] };
  return items.map(({ sender, text }) => `${sender}: ${text}`);
}

function heldTool(release: ReturnType<typeof latch>) {
  const running = latch();
  const fixture = { extension: defineExtension({
    name: "orchard-barrier",
    tools: [defineTool({
      name: "hold_orchard", description: "Wait for the orchard check.", parameters: { type: "object" },
      async execute() {
        running.resolve();
        await release.promise;
        return { output: [{ type: "text", text: "Orchard checked." }] };
      },
    })],
  }) };
  return { fixture, running: running.promise };
}

it("steers a running reviewed room agent with a message from each member at the next tool boundary", async () => {
  const release = latch();
  const tool = heldTool(release);
  const gateway = await startGateway({ multiUser: true, fixture: tool.fixture });
  try {
    const { id } = await postAs(gateway, "alice", "/api/chat-projects", { name: "Orchard" }) as { id: string };
    const room = `/api/rooms/${id}`;
    await postAs(gateway, "alice", room + "/agents", { agentId: "pilot" });
    await postAs(gateway, "alice", room + "/members", { userId: gateway.accountId("bob") });
    gateway.script({ tool: "hold_orchard" }, SHORT);
    await postAs(gateway, "alice", room + "/messages", { clientSendId: "ask", message: "@pilot Check the beds." });
    await tool.running;
    await postAs(gateway, "alice", room + "/messages", { clientSendId: "steer-a", message: "@pilot Start with the east bed." });
    await postAs(gateway, "bob", room + "/messages", { clientSendId: "steer-b", message: "@pilot Add one pear tree." });
    release.resolve();
    await vi.waitFor(async () => expect((await feedAs(gateway, "alice", room)).at(-1)).toBe("pilot: " + SHORT), { timeout: 10_000 });

    expect(gateway.callCount()).toBe(2);
    expect(userInputs(gateway, 1)).toContain("Start with the east bed.");
    expect(userInputs(gateway, 1)).toContain("Add one pear tree.");
  } finally {
    release.resolve();
    await gateway.close();
  }
}, 20_000);

it("holds a room mention while its agent's draft is being judged, then answers both once", async () => {
  const judging = latch();
  const verdict = latch();
  const delivered = latch();
  let deliveredEarly = false;
  let judged = 0;
  const gateway = await startGateway({
    reviewer: {
      begin() {}, end() {},
      async review() {
        if (judged++ > 0) return { ok: true };
        judging.resolve();
        await verdict.promise;
        return { ok: false, rewriteHint: "Say it in one sentence." };
      },
    },
    afterRoomCommit({ lastSeq }) {
      if (lastSeq !== 2) return;
      deliveredEarly = !verdict.settled();
      delivered.resolve();
    },
  });
  try {
    const room = await roomWith(gateway, "pilot");
    gateway.script(LONG, SHORT, "Figs need heat.");
    await say(gateway, room, "first", "@pilot What should we plant?");
    await judging.promise;
    await say(gateway, room, "second", "@pilot And what about figs?");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(gateway.callCount()).toBe(1);
    verdict.resolve();
    await delivered.promise;
    await vi.waitFor(async () => expect(await feedTexts(gateway, room)).toContain("pilot: Figs need heat."), { timeout: 10_000 });

    expect(deliveredEarly).toBe(false);
    expect(await feedTexts(gateway, room)).toEqual([
      "Local user: @pilot What should we plant?", "Local user: @pilot And what about figs?",
      "pilot: " + SHORT, "pilot: Figs need heat.",
    ]);
    expect(gateway.callCount()).toBe(3);
    expect(lastUserInput(gateway, 1)).toContain("Say it in one sentence.");
  } finally {
    verdict.resolve();
    await gateway.close();
  }
}, 20_000);

it("sends the draft unlinted when a mention commits between the draft and its verdict", async () => {
  const drafting = latch();
  const draftReady = latch();
  const paused = latch();
  const commit = latch();
  const gateway = await startGateway({
    async beforeRoomCommit({ lastSeq }) {
      if (lastSeq !== 2) return;
      paused.resolve();
      await commit.promise;
    },
  });
  try {
    const room = await roomWith(gateway, "pilot");
    gateway.script(async () => { drafting.resolve(); await draftReady.promise; return LONG; }, "Figs need heat.");
    await say(gateway, room, "first", "@pilot What should we plant?");
    await drafting.promise;
    // The second mention passes admission while the run is still generating, then stalls before it commits.
    await say(gateway, room, "second", "@pilot And what about figs?");
    await paused.promise;
    draftReady.resolve();
    await new Promise((resolve) => setTimeout(resolve, 300));
    commit.resolve();
    await vi.waitFor(async () => expect(await feedTexts(gateway, room)).toContain("pilot: Figs need heat."), { timeout: 10_000 });

    expect(await feedTexts(gateway, room)).toEqual([
      "Local user: @pilot What should we plant?", "Local user: @pilot And what about figs?",
      "pilot: " + LONG, "pilot: Figs need heat.",
    ]);
    expect(gateway.callCount()).toBe(2);
  } finally {
    draftReady.resolve();
    commit.resolve();
    await gateway.close();
  }
}, 20_000);

it("steers a running 1:1 agent under reply review with a second send at the next tool boundary", async () => {
  const release = latch();
  const tool = heldTool(release);
  const gateway = await startGateway({ enableDurableMode: true, fixture: tool.fixture, extraYaml: "extensions: { human-chat: {} }" });
  try {
    gateway.script({ tool: "hold_orchard" }, SHORT);
    expect((await gateway.postMessage("local", "Check the beds.", { clientSendId: "first" })).status).toBe(202);
    await tool.running;
    expect((await gateway.postMessage("local", "Start with the east bed.", { clientSendId: "steer" })).status).toBe(202);
    expect((await gateway.postMessage("local", "Add one pear tree.", { clientSendId: "steer-2" })).status).toBe(202);
    release.resolve();
    const feed = await gateway.waitForIdle("local");

    expect(gateway.callCount()).toBe(2);
    expect(userInputs(gateway, 1)).toContain("Start with the east bed.");
    expect(userInputs(gateway, 1)).toContain("Add one pear tree.");
    expect(feed.items.filter((item) => item.role === "assistant" && item.text).map((item) => item.text)).toEqual([SHORT]);
  } finally {
    release.resolve();
    await gateway.close();
  }
}, 20_000);

const assistantTexts = (feed: { items: { role: string; text: string }[] }) =>
  feed.items.filter((item) => item.role === "assistant" && item.text).map((item) => item.text);

it("holds a 1:1 send while the draft is being judged, then answers both once", async () => {
  const judging = latch();
  const verdict = latch();
  let judged = 0;
  const gateway = await startGateway({
    enableDurableMode: true,
    reviewer: {
      begin() {}, end() {},
      async review() {
        if (judged++ > 0) return { ok: true };
        judging.resolve();
        await verdict.promise;
        return { ok: false, rewriteHint: "Say it in one sentence." };
      },
    },
  });
  try {
    gateway.script(LONG, SHORT, "Figs need heat.");
    expect((await gateway.postMessage("local", "What should we plant?", { clientSendId: "first" })).status).toBe(202);
    await judging.promise;
    const second = gateway.postMessage("local", "And what about figs?", { clientSendId: "second" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(gateway.callCount()).toBe(1);
    verdict.resolve();
    expect((await second).status).toBe(202);
    await vi.waitFor(async () => expect(assistantTexts(await gateway.waitForIdle("local"))).toEqual([SHORT, "Figs need heat."]), { timeout: 10_000 });

    expect(gateway.callCount()).toBe(3);
    expect(lastUserInput(gateway, 1)).toContain("Say it in one sentence.");
  } finally {
    verdict.resolve();
    await gateway.close();
  }
}, 20_000);

it("sends a 1:1 draft unlinted when a steer is queued at the final answer, then answers the steer", async () => {
  const drafting = latch();
  const release = latch();
  const gateway = await startGateway({ enableDurableMode: true, extraYaml: "extensions: { human-chat: {} }" });
  try {
    gateway.script(async () => { drafting.resolve(); await release.promise; return LONG; }, "Figs need heat.");
    expect((await gateway.postMessage("local", "What should we plant?", { clientSendId: "first" })).status).toBe(202);
    await drafting.promise;
    expect((await gateway.postMessage("local", "And what about figs?", { clientSendId: "second" })).status).toBe(202);
    release.resolve();
    await vi.waitFor(async () => expect(assistantTexts(await gateway.waitForIdle("local"))).toEqual([LONG, "Figs need heat."]), { timeout: 10_000 });

    expect(gateway.callCount()).toBe(2);
    expect(userInputs(gateway, 1)).toContain("And what about figs?");
    expect(userInputs(gateway, 1)).not.toContain("too_many_sentences");
  } finally {
    release.resolve();
    await gateway.close();
  }
}, 20_000);

it("steers a running room agent with each member's message while another agent's draft is under review", async () => {
  const judging = latch();
  const verdict = latch();
  const release = latch();
  const tool = heldTool(release);
  const slowPilot: Extension = {
    id: "slow-pilot-reviewer", displayName: "Slow pilot reviewer", description: "", dependencies: [], routePrefixes: [],
    configSchema: z.object({}), validateConfig: () => ({ valid: true, errors: [] }), registerRoutes() {},
    async start() {}, async stop() {}, capabilities: () => [],
    reviewsReplies: (agent) => agent.id === "pilot",
    getReplyReviewer: (agent) => agent.id !== "pilot" ? undefined : {
      begin() {}, end() {},
      async review() { judging.resolve(); await verdict.promise; return { ok: true }; },
    },
  };
  const { humanChatExtension } = await import("@yoplai/extension-human-chat");
  const gateway = await startGateway({
    multiUser: true, fixture: tool.fixture,
    fixtureExtensions: [humanChatExtension, slowPilot],
    additionalAgents: [{ id: "scout", model: { provider: "faux", model: "fixture" } }],
  });
  try {
    const { id } = await postAs(gateway, "alice", "/api/chat-projects", { name: "Orchard" }) as { id: string };
    const room = `/api/rooms/${id}`;
    await postAs(gateway, "alice", room + "/agents", { agentId: "pilot" });
    await postAs(gateway, "alice", room + "/agents", { agentId: "scout" });
    await postAs(gateway, "alice", room + "/members", { userId: gateway.accountId("bob") });
    gateway.script("Pilot says plant pears.", { tool: "hold_orchard" }, "Scout says check the water.");
    await postAs(gateway, "alice", room + "/messages", { clientSendId: "pilot", message: "@pilot What should we plant?" });
    await judging.promise;
    await postAs(gateway, "alice", room + "/messages", { clientSendId: "scout", message: "@scout Check the beds." });
    await tool.running;
    await postAs(gateway, "alice", room + "/messages", { clientSendId: "steer-a", message: "@scout Start with the east bed." });
    await postAs(gateway, "bob", room + "/messages", { clientSendId: "steer-b", message: "@scout Add one pear tree." });
    release.resolve();
    await vi.waitFor(async () => expect(await feedAs(gateway, "alice", room)).toContain("scout: Scout says check the water."), { timeout: 10_000 });

    // Scout took both corrections at its next tool boundary while Pilot's verdict was still pending.
    expect(verdict.settled()).toBe(false);
    expect(userInputs(gateway, 2)).toContain("Start with the east bed.");
    expect(userInputs(gateway, 2)).toContain("Add one pear tree.");
    expect(await feedAs(gateway, "alice", room)).not.toContain("pilot: Pilot says plant pears.");
    verdict.resolve();
    await vi.waitFor(async () => expect(await feedAs(gateway, "alice", room)).toContain("pilot: Pilot says plant pears."), { timeout: 10_000 });
    expect(gateway.callCount()).toBe(3);
  } finally {
    release.resolve();
    verdict.resolve();
    await gateway.close();
  }
}, 20_000);

it("sends a rewritten room draft once when a mention is queued while it is generated, then answers that mention", async () => {
  const drafting = latch();
  const release = latch();
  const queued = latch();
  const gateway = await startGateway({ afterRoomCommit({ lastSeq }) { if (lastSeq === 2) queued.resolve(); } });
  try {
    const room = await roomWith(gateway, "pilot");
    gateway.script(LONG, async () => { drafting.resolve(); await release.promise; return LONG; }, "Figs need heat.");
    await say(gateway, room, "first", "@pilot What should we plant?");
    await drafting.promise;
    await say(gateway, room, "second", "@pilot And what about figs?");
    await queued.promise;
    release.resolve();
    await vi.waitFor(async () => expect(await feedTexts(gateway, room)).toContain("pilot: Figs need heat."), { timeout: 10_000 });

    expect(await feedTexts(gateway, room)).toEqual([
      "Local user: @pilot What should we plant?", "Local user: @pilot And what about figs?",
      "pilot: " + LONG, "pilot: Figs need heat.",
    ]);
    expect(gateway.callCount()).toBe(3);
    expect(lastUserInput(gateway, 1)).toContain("too_many_sentences");
  } finally {
    release.resolve();
    await gateway.close();
  }
}, 20_000);

it("keeps unmentioned room context sent during a reviewed run as context, without a new turn", async () => {
  const release = latch();
  const drafting = latch();
  const queued = latch();
  const gateway = await startGateway({ afterRoomCommit({ lastSeq }) { if (lastSeq === 2) queued.resolve(); } });
  try {
    const room = await roomWith(gateway, "pilot");
    gateway.script(async () => { drafting.resolve(); await release.promise; return SHORT; }, "Water the figs.");
    await say(gateway, room, "first", "@pilot What goes in bed one?");
    await drafting.promise;
    await say(gateway, room, "late", "The irrigation is on.");
    await queued.promise;
    release.resolve();
    await vi.waitFor(async () => expect(await feedTexts(gateway, room)).toContain("pilot: " + SHORT), { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(gateway.callCount()).toBe(1);

    await say(gateway, room, "second", "@pilot Check the water.");
    await vi.waitFor(async () => expect(await feedTexts(gateway, room)).toContain("pilot: Water the figs."), { timeout: 10_000 });
    expect(userInputs(gateway, 1)).toContain("The irrigation is on.");
  } finally {
    release.resolve();
    await gateway.close();
  }
}, 20_000);
