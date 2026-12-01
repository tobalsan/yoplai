import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { FakeDiscord } from "../../../../packages/extensions/discord/src/test-fakes.js";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

let discord: FakeDiscord;

vi.mock("../../../../packages/extensions/discord/src/client.js", () => ({
  createCarbonClient: (...args: Parameters<FakeDiscord["connect"]>) => discord.connect(...args),
  getGatewayPlugin: () => undefined,
}));

const feed = "/api/agents/pilot/feed";
const scope = "https://discord.com";
const agents = `
extensions:
  discord:
    token: fixture-discord-token
    applicationId: "901"
`;

async function startDiscordGateway(multiUser: boolean, dmSettings = "", onDelivery?: () => void) {
  discord = new FakeDiscord();
  const fetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    typeof input === "string" && input.startsWith(scope + "/api/v10/") ? discord.fetch(input, init) : fetch(input, init));
  return startDurableTestGateway({
    multiUser, legacyAnswer: "Legacy greenhouse answer.",
    extraYaml: agents + dmSettings,
    deliveryFixture: onDelivery ? { async beforeSend() { onDelivery(); } } : undefined,
    async startChannels(ctx) {
      const { discordExtension } = await import("@yoplai/extension-discord");
      await discordExtension.start(ctx);
      await discord.ready();
      return () => discordExtension.stop();
    },
  });
}

function directMessage(id: string, user: { id: string; username: string }, channel: string, content: string) {
  return discord.message({ id, channel_id: channel, author: user, type: 0, timestamp: new Date().toISOString(), content });
}

it("isolates verified unpaired DMs and digests each into its linked Main only on the next paired DM", async () => {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  let awaitOldDelivery = false;
  const oldDelivery = vi.fn();
  const gateway = await startDiscordGateway(true, "", () => {
    if (awaitOldDelivery) oldDelivery();
  });
  const { getSurfaceLinkService, registerSurfaceIdentityProvider } = await import("@yoplai/shared");
  const alice = { id: "409", username: "morgan" };
  const bob = { id: "408", username: "reid" };
  const identities = new Map([[alice.id, { ...alice, email: "alice@example.test" }], [bob.id, { ...bob, email: "bob@example.test" }]]);
  const unregister = registerSurfaceIdentityProvider({
    surface: "discord", scope,
    async lookup(id) {
      const user = identities.get(id);
      if (!user) throw new Error("Unknown Discord fixture user");
      return { username: user.username, email: user.email, isAgent: false };
    },
  });
  discord.channels.set("410", { id: "410", type: 1, recipients: [alice] });
  discord.channels.set("420", { id: "420", type: 1, recipients: [bob] });
  const main = async (user: "alice" | "bob") => (await gateway.request(user, feed)).json();
  async function pair(user: "alice" | "bob", identity: typeof alice) {
    const url = await getSurfaceLinkService()!.issue({
      surface: "discord", scope, externalId: identity.id, username: identity.username,
    });
    const redeemed = await gateway.request(user, new URL(url).pathname, {
      method: "POST", headers: { Origin: "http://localhost:3000" },
    });
    expect(redeemed.status).toBe(200);
  }
  try {
    const posts = discord.posts;
    gateway.script("Save the scarlet tulips.", "Plant the blue irises.", async (_model, signal) => {
      await Promise.race([hold, once(signal!, "abort")]);
      signal?.throwIfAborted();
      return "Plant the irises after the frost.";
    }, "Count the tulips.", "Keep the current plan.", "Water the irises.", "The tulips are ready.", "The irises are ready.");
    await directMessage("411", alice, "410", "Which flowers should I save?");
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    await directMessage("421", bob, "420", "Which bulbs should I plant?");
    await vi.waitFor(() => expect(posts).toHaveLength(2));
    expect(posts).toEqual([
      { channel: "410", body: { content: "Save the scarlet tulips." } },
      { channel: "420", body: { content: "Plant the blue irises." } },
    ]);
    expect(JSON.stringify(gateway.requests[1]?.messages)).not.toContain("scarlet tulips");
    expect(await main("alice")).toMatchObject({ items: [] });
    expect(await main("bob")).toMatchObject({ items: [] });
    await directMessage("425", bob, "420", "Hold the iris plan.");
    await vi.waitFor(() => expect(gateway.callCount()).toBe(3));
    await pair("alice", alice);
    await pair("bob", bob);
    expect(await main("alice")).toMatchObject({ items: [] });
    expect(await main("bob")).toMatchObject({ items: [] });

    await directMessage("412", alice, "410", "What should I count?");
    await vi.waitFor(() => expect(posts).toHaveLength(3));
    const alicePrompt = JSON.stringify(gateway.requests.at(-1)?.messages);
    expect(alicePrompt).toContain("Save the scarlet tulips.");
    expect(alicePrompt).not.toContain("Plant the blue irises.");
    await directMessage("422", bob, "420", "Keep going while the other turn runs.");
    await vi.waitFor(() => expect(posts).toHaveLength(4));
    expect(JSON.stringify(gateway.requests.at(-1)?.messages)).not.toContain("Plant the blue irises.");
    expect(posts.at(-1)?.body).toEqual({ content: "Keep the current plan." });
    awaitOldDelivery = true;
    release();
    await vi.waitFor(() => expect(oldDelivery).toHaveBeenCalledOnce());
    await vi.waitFor(async () => {
      expect(await (await gateway.request("alice", "/api/admin/durable/delivery")).json()).toMatchObject({ pending: 0 });
    });
    awaitOldDelivery = false;
    expect(posts).toHaveLength(4);

    await directMessage("423", bob, "420", "What should I water?");
    await vi.waitFor(() => expect(posts).toHaveLength(5));
    const bobPrompt = JSON.stringify(gateway.requests.at(-1)?.messages);
    expect(bobPrompt).toContain("Plant the irises after the frost.");
    expect(bobPrompt).not.toContain("Save the scarlet tulips.");
    expect(await main("alice")).toMatchObject({ items: [
      { role: "event", kind: "thread-closed", surface: "discord", title: "Which flowers should I save?", text: "Save the scarlet tulips." },
      { role: "user", surface: "discord", text: "What should I count?" },
      { role: "assistant", text: "Count the tulips." },
    ] });
    expect(await main("bob")).toMatchObject({ items: [
      { role: "user", surface: "discord", text: "Keep going while the other turn runs." },
      { role: "assistant", text: "Keep the current plan." },
      { role: "event", kind: "thread-closed", surface: "discord", title: "Which bulbs should I plant?", text: "Plant the irises after the frost." },
      { role: "user", surface: "discord", text: "What should I water?" },
      { role: "assistant", text: "Water the irises." },
    ] });
    await gateway.restart();
    await directMessage("412", alice, "410", "What should I count?");
    await directMessage("413", alice, "410", "Check again.");
    await vi.waitFor(() => expect(posts).toHaveLength(6));
    expect(JSON.stringify(gateway.requests.at(-1)?.messages).match(/Save the scarlet tulips\./g)).toHaveLength(1);
    await directMessage("424", bob, "420", "Check the irises again.");
    await vi.waitFor(() => expect(posts).toHaveLength(7));
    expect(gateway.callCount()).toBe(8);
    expect(JSON.stringify(gateway.requests.at(-1)?.messages).match(/Plant the irises after the frost\./g)).toHaveLength(1);

    const json = (method: string, body: object) => ({
      method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const project = await gateway.request("alice", "/api/chat-projects", json("POST", { name: "Greenhouse" }));
    expect(project.status).toBe(201);
    const { id } = await project.json();
    expect((await gateway.request("alice", `/api/rooms/${id}/agents`, json("POST", { agentId: "pilot" }))).status).toBe(200);
    discord.channels.set("510", { id: "510", guild_id: "501", type: 0, permission_overwrites: [] });
    discord.resources.set("/guilds/501", { id: "501", owner_id: "508", roles: [{ id: "501", permissions: "66560" }] });
    discord.resources.set("/guilds/501/members/900", { roles: [], user: { id: "900" } });
    const binding = await gateway.request("alice", `/api/rooms/${id}/channels`, json("PUT", {
      surface: "discord", workspace: "501", channelId: "510",
    }));
    expect(binding.status).toBe(400);
    expect(await binding.json()).toEqual({ error: "Channel could not be verified" });
  } finally {
    release();
    unregister();
    await gateway.close();
    vi.unstubAllGlobals();
  }
}, 15_000);

it("stops a Discord DM Main turn and replies to continuity commands in the same DM", async () => {
  const gateway = await startDiscordGateway(false, `    dm:\n      allowFrom: ["409"]\n`);
  const user = { id: "409", username: "morgan" };
  discord.channels.set("410", { id: "410", type: 1, recipients: [user] });
  try {
    gateway.script(async (_model, signal) => {
      if (signal && !signal.aborted) await once(signal, "abort");
      signal?.throwIfAborted();
      return "The first answer should stay stopped.";
    }, "The greenhouse is open.");
    await directMessage("411", user, "410", "Hold the inventory.");
    await vi.waitFor(() => expect(gateway.callCount()).toBe(1));
    await directMessage("412", user, "410", "!stop");
    await directMessage("413", user, "410", "/new");
    await directMessage("414", user, "410", "/compact");
    expect(gateway.callCount()).toBe(1);
    await directMessage("415", user, "410", "Try again.");
    await vi.waitFor(() => expect(discord.posts).toEqual([
      { channel: "410", body: { content: "Stopped." } },
      { channel: "410", body: { content: "This conversation is continuous, so there is nothing to reset or compact." } },
      { channel: "410", body: { content: "This conversation is continuous, so there is nothing to reset or compact." } },
      { channel: "410", body: { content: "The greenhouse is open." } },
    ]));
    expect(await (await gateway.request("local", feed)).json()).toMatchObject({ items: [
      { role: "user", text: "Hold the inventory.", surface: "discord" },
      { role: "user", text: "Try again.", surface: "discord" },
      { role: "assistant", text: "The greenhouse is open." },
    ] });
  } finally {
    await gateway.close();
    vi.unstubAllGlobals();
  }
}, 15_000);
