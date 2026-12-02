import { expect, it, vi } from "vitest";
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
  const promise = new Promise<void>((release) => { resolve = release; });
  return { promise, resolve };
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

it("holds a new room mention until the run under review is done, instead of steering it into the run", async () => {
  const release = latch();
  const drafting = latch();
  const gateway = await startGateway();
  try {
    const room = await roomWith(gateway, "pilot");
    gateway.script(async () => { drafting.resolve(); await release.promise; return LONG; }, SHORT, "Figs need heat.");
    await say(gateway, room, "first", "@pilot What should we plant?");
    await drafting.promise;
    await say(gateway, room, "second", "@pilot And what about figs?");
    await new Promise((resolve) => setTimeout(resolve, 200));
    release.resolve();
    await vi.waitFor(async () => expect(await feedTexts(gateway, room)).toContain("pilot: Figs need heat."), { timeout: 10_000 });

    expect(await feedTexts(gateway, room)).toEqual([
      "Local user: @pilot What should we plant?", "Local user: @pilot And what about figs?",
      "pilot: " + SHORT, "pilot: Figs need heat.",
    ]);
    expect(gateway.callCount()).toBe(3);
    expect(lastUserInput(gateway, 1)).toContain("too_many_sentences");
    expect(userInputs(gateway, 1)).not.toContain("And what about figs?");
    expect(userInputs(gateway, 2)).toContain("And what about figs?");
  } finally {
    release.resolve();
    await gateway.close();
  }
}, 20_000);
