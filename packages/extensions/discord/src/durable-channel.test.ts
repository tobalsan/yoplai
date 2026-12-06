import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DiscordExtensionConfigSchema, type AgentConfig, type ChannelCommand, type ChannelHistoryReader, type ChannelInput, type ChannelOwnerResolver, type ChannelPlaceVerifier, type ChannelVerifier, type DeliverySink, type DiscordConfig, type ExtensionContext } from "@yoplai/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDiscordBot, createDiscordComponentBot, type DiscordBot } from "./bot.js";
import { clearDiscordContext, setDiscordContext } from "./context.js";
import { discordExtension } from "./index.js";
import { FakeDiscord } from "./test-fakes.js";

let discord: FakeDiscord;
let bot: DiscordBot | null;
let home: string;
let extensionStarted = false;

vi.mock("./client.js", () => ({
  createCarbonClient: (...args: Parameters<FakeDiscord["connect"]>) => discord.connect(...args),
  getGatewayPlugin: () => undefined,
}));

afterEach(async () => {
  if (extensionStarted) await discordExtension.stop();
  extensionStarted = false;
  await bot?.stop();
  bot = null;
  clearDiscordContext();
  await fs.rm(home, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

async function start(overrides: Partial<ExtensionContext> = {}, settings: Partial<DiscordConfig> = {}, extension = false) {
  discord = new FakeDiscord();
  vi.stubGlobal("fetch", discord.fetch);
  home = await fs.mkdtemp(path.join(os.tmpdir(), "discord-durable-"));
  const submit = vi.fn(async (_input: ChannelInput) => ({ status: "admitted", duplicate: false }) as const);
  const run = vi.fn(async (_params: Parameters<ExtensionContext["runAgent"]>[0]) => ({}));
  const agent: AgentConfig = {
    id: "garden", name: "Garden", workspace: home, queueMode: "queue", model: { model: "fixture" },
    extensions: { discord: { token: "discord-test", applicationId: "901", dm: { allowFrom: ["morgan#0421"] }, ...settings } },
  };
  const ctx = {
    getConfig: () => ({}),
    getAgents: () => [agent],
    isAgentActive: () => true,
    getDataDir: () => home,
    subscribe: () => () => {},
    logger: { error: vi.fn(), warn: vi.fn() },
    submitChannelInput: submit,
    runAgent: run,
    ...overrides,
  } as unknown as ExtensionContext;
  if (extension) {
    extensionStarted = true;
    await discordExtension.start(ctx);
  } else {
    setDiscordContext(ctx);
    bot = await createDiscordBot(agent);
  }
  await discord.ready();
  return { agent, run, submit };
}

it("offers a Discord DM reply to the one allowed user's Main", async () => {
  const { run, submit } = await start();
  discord.channels.set("410", { id: "410", type: 1 });
  await discord.message({
    id: "411", type: 19, channel_id: "410", content: "Check the seedlings.",
    author: { id: "409", username: "morgan", discriminator: "0421" },
  });
  expect(submit).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({
    owner: "local", surface: "discord", requestId: "discord:@me:410:411", text: "Check the seedlings.",
    route: { sink: "discord", destination: { channel: "410" }, ingress: {
      surface: "discord", guild: "@me", botKey: "garden", channel: "410",
    } },
  }));
  expect(run).not.toHaveBeenCalled();
});

it("offers a mentioned thread message under its parent channel", async () => {
  const { run, submit } = await start();
  discord.channels.set("420", { id: "420", type: 11, parent_id: "415", guild_id: "401" });
  await discord.message({
    id: "421", type: 0, channel_id: "420", guild_id: "401", content: "<@900> Check the ferns.",
    author: { id: "409", username: "morgan" }, mentions: [{ id: "900" }],
  });
  expect(submit).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({
    kind: "channel", mentioned: true, requestId: "discord:401:415:421", text: "Check the ferns.",
    route: { sink: "discord", destination: { channel: "415" }, ingress: {
      surface: "discord", guild: "401", botKey: "garden", channel: "415", thread: "420",
    } },
  }));
  expect(run).not.toHaveBeenCalled();
});

it("sends the thread's starter message as the root, and still submits when there is none", async () => {
  const { submit } = await start();
  const reply = (thread: string, id: string) => {
    discord.channels.set(thread, { id: thread, type: 11, parent_id: "415", guild_id: "401" });
    return discord.message({
      id, type: 0, channel_id: thread, guild_id: "401", content: "<@900> yes go",
      author: { id: "409", username: "morgan" }, mentions: [{ id: "900" }],
    });
  };
  discord.resources.set("/channels/415/messages/420", {
    id: "420", channel_id: "415", content: "Nightly backup failed. Retry it?", author: { id: "900", username: "garden-bot", bot: true },
  });
  await reply("420", "421");
  expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
    text: "yes go", threadRoot: "Garden: Nightly backup failed. Retry it?",
  }));

  discord.resources.set("/channels/415/messages/430", {
    id: "430", channel_id: "415", content: "Check the ferns.", author: { id: "408", username: "reid" },
  });
  await reply("430", "431");
  expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ threadRoot: "reid: Check the ferns." }));

  await reply("440", "441");
  expect(submit).toHaveBeenCalledTimes(3);
  expect(submit.mock.lastCall?.[0]).toMatchObject({ text: "yes go" });
  expect(submit.mock.lastCall?.[0]).not.toHaveProperty("threadRoot");
});

it.each([
  ["live first", "stopped"],
  ["thread first", "stopped"],
  ["live first", "not_durable"],
  ["thread first", "not_durable"],
] as const)("handles a first-message stop once with %s and %s", async (order, status) => {
  const command = vi.fn(async (_input: ChannelCommand) => ({ status }));
  const submit = vi.fn(async () => ({ status: "not_durable" as const }));
  const { run } = await start({ submitChannelCommand: command, submitChannelInput: submit });
  discord.channels.set("420", { id: "420", type: 11, parent_id: "415", guild_id: "401" });
  const message = {
    id: "421", type: 0, channel_id: "420", guild_id: "401", content: "<@900> !stop",
    author: { id: "409", username: "morgan" }, mentions: [{ id: "900" }],
  };
  discord.threadMessages.set("420", [message]);
  const live = () => discord.message(message);
  const fetched = () => discord.thread({ id: "420", type: 11, parent_id: "415", guild_id: "401", newly_created: true });
  if (order === "thread first") {
    await fetched();
    expect(command).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  }
  await live();
  if (order === "live first") await fetched();
  expect(command).toHaveBeenCalledOnce();
  expect(command).toHaveBeenCalledWith(expect.objectContaining({
    kind: "channel", command: "stop",
    route: expect.objectContaining({ ingress: expect.objectContaining({ channel: "415", thread: "420" }) }),
  }));
  expect(run).toHaveBeenCalledTimes(status === "not_durable" ? 1 : 0);
  if (status === "stopped") expect(discord.posts).toContainEqual({ channel: "420", body: { content: "Stopped." } });
});

it.each([true, false])("handles a file-only DM when the download succeeds=%s", async (downloaded) => {
  const saved = { path: "/fixture/map.pdf", filename: "map.pdf", mimeType: "application/pdf", size: 3 };
  const save = vi.fn(async () => saved);
  const { run, submit } = await start({ saveMediaFile: save });
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => String(input).startsWith("https://discord.com/")
    ? discord.fetch(input, init) : new Response(downloaded ? "PDF" : "", { status: downloaded ? 200 : 404 }));
  discord.channels.set("410", { id: "410", type: 1 });
  await discord.message({
    id: "412", type: 0, channel_id: "410", content: "",
    author: { id: "409", username: "morgan", discriminator: "0421" },
    attachments: [{ filename: "map.pdf", url: "https://cdn.example.test/map.pdf", content_type: "application/pdf" }],
  });
  expect(run).not.toHaveBeenCalled();
  if (downloaded) {
    expect(save).toHaveBeenCalledWith(new Uint8Array([80, 68, 70]), "application/pdf", "map.pdf");
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ text: "", attachments: [saved] }));
  } else {
    expect(save).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(discord.posts).toContainEqual({ channel: "410", body: { content: "Could not process map.pdf: Download failed with 404" } });
  }
});

it("verifies a DM destination against Discord and sends a single reply with a receipt", async () => {
  let sink: DeliverySink | undefined;
  let owner: ChannelOwnerResolver | undefined;
  const { agent } = await start({
    registerDeliverySink: (_surface, registered) => { sink = registered; return () => { sink = undefined; }; },
    registerChannelOwnerResolver: (_surface, registered) => { owner = registered; return () => { owner = undefined; }; },
  }, {}, true);
  vi.stubGlobal("fetch", discord.fetch);
  const actor = { surface: "discord", guild: "@me", id: "409", name: "morgan#0421" } as const;
  const ingress = { surface: "discord", guild: "@me", channel: "410", botKey: "garden" } as const;
  const input = { agentId: "garden", actor, ingress, verifyDestination: true };
  for (const channel of [
    { id: "410", type: 3, recipients: [{ id: "409" }] },
    { id: "410", type: 1, recipients: [{ id: "408" }] },
  ]) {
    discord.channels.set("410", channel);
    expect(await owner?.(input)).toBeUndefined();
  }
  discord.channels.set("410", { id: "410", type: 1, recipients: [{ id: "409", username: "morgan", discriminator: "0421" }] });
  expect(await owner?.(input)).toBe("local");
  expect(await sink?.({ agent, destination: { channel: "410" }, text: "Water the ferns.", durable: { ingress } })).toEqual({ receipt: "980" });
  expect(discord.posts).toEqual([{ channel: "410", body: { content: "Water the ferns." } }]);

  if (!sink) throw new Error("Discord sink is unavailable");
  const root = { surface: "discord", guild: "401", channel: "415", replyUnder: "416", botKey: "garden" } as const;
  const feedUrl = "https://garden.example.test/chat/garden";
  await expect(sink({ agent, destination: { channel: "419" }, text: "Wrong channel.", durable: { ingress: root } })).rejects.toThrow("destination");
  await sink({ agent, destination: { channel: "415" }, text: "x".repeat(2100), durable: { ingress: root, feedUrl } });
  const tail = "\n\n[Read in web chat](https://garden.example.test/chat/garden)";
  expect(discord.posts[1]).toEqual({ channel: "415", body: {
    content: "x".repeat(2000 - tail.length - 1) + "…" + tail,
    message_reference: { message_id: "416" },
  } });
  await sink({ agent, destination: { channel: "415" }, text: "x".repeat(2100), durable: { ingress: { ...root, thread: "420" }, feedUrl } });
  expect(discord.posts[2]).toEqual({ channel: "420", body: { content: "x".repeat(1999) + "…" } });
  expect(discord.posts).toHaveLength(3);
});

const gardenMessage = {
  id: "421", type: 0, channel_id: "420", guild_id: "401", content: "<@900> Check the ferns.",
  author: { id: "409", username: "morgan" }, mentions: [{ id: "900" }],
};

it("admits a fetched public thread mention once when the live message also arrives", async () => {
  const { run, submit } = await start();
  discord.channels.set("420", { id: "420", type: 11, parent_id: "415", guild_id: "401" });
  discord.threadMessages.set("420", [gardenMessage]);
  await discord.thread({ id: "420", type: 11, parent_id: "415", guild_id: "401", newly_created: true });
  await discord.message(gardenMessage);
  expect(submit).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ mentioned: true, text: "Check the ferns." }));
  expect(run).not.toHaveBeenCalled();
});

it.each(["/stop", "!pair"])("leaves mentioned %s in a room-bound thread without a run or acknowledgement", async (text) => {
  const command = vi.fn();
  const submit = vi.fn(async () => ({ status: "ignored" as const }));
  const { run } = await start({
    submitChannelCommand: command, submitChannelInput: submit,
    isChannelBound: (address) => address.channelId === "415",
  });
  discord.channels.set("420", { id: "420", type: 11, parent_id: "415", guild_id: "401" });
  await discord.message({ ...gardenMessage, content: "<@900> " + text });
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ mentioned: false }));
  expect(command).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  expect(discord.posts).toEqual([]);
});

describe("Durable threadUnlock", () => {
  const guilds = (threadUnlock: boolean | undefined) => ({
    "401": { requireMention: true, reactionNotifications: "off" as const, channels: { "415": { enabled: true, threadUnlock } } },
  });
  const setup = async (threadUnlock: boolean | undefined, bound = false) => {
    const started = await start({ isChannelBound: () => bound }, { guilds: guilds(threadUnlock) });
    discord.channels.set("415", { id: "415", type: 0, guild_id: "401" });
    for (const thread of ["420", "430"]) {
      discord.channels.set(thread, { id: thread, type: 11, parent_id: "415", guild_id: "401" });
    }
    // 420 starts from the agent's own post, 430 from a human's.
    discord.resources.set("/channels/415/messages/420", {
      id: "420", channel_id: "415", content: "Nightly report", author: { id: "900", username: "garden-bot", bot: true },
    });
    discord.resources.set("/channels/415/messages/430", {
      id: "430", channel_id: "415", content: "Check the ferns.", author: { id: "408", username: "reid" },
    });
    let n = 500;
    const say = (thread: string, content: string, author: Record<string, unknown> = { id: "409", username: "morgan" }) =>
      discord.message({
        id: String(n++), type: 0, channel_id: thread, guild_id: "401", content, author,
        mentions: content.includes("<@900>") ? [{ id: "900" }] : [],
      });
    const mentioned = () => started.submit.mock.lastCall?.[0] && "mentioned" in started.submit.mock.lastCall[0]
      ? started.submit.mock.lastCall[0].mentioned : undefined;
    return { ...started, say, mentioned };
  };

  it("treats an untagged human reply under its own root as a mention", async () => {
    const { say, mentioned } = await setup(true);
    await say("420", "Which jobs?");
    expect(mentioned()).toBe(true);
  });

  it("treats an untagged reply as a mention after a mention was admitted in the thread", async () => {
    const { say, submit, mentioned } = await setup(true);
    await say("430", "<@900> look");
    await say("430", "and this");
    expect(submit.mock.lastCall?.[0]).toMatchObject({ text: "and this" });
    expect(mentioned()).toBe(true);
  });

  it("does not unlock the thread a human starts from an admitted top-level mention", async () => {
    const started = await setup(true);
    const { say, mentioned } = started;
    discord.channels.set("440", { id: "440", type: 11, parent_id: "415", guild_id: "401" });
    discord.resources.set("/channels/415/messages/440", {
      id: "440", channel_id: "415", content: "<@900> top-level", author: { id: "409", username: "morgan" },
    });
    await discord.message({
      id: "440", type: 0, channel_id: "415", guild_id: "401", content: "<@900> top-level",
      author: { id: "409", username: "morgan" }, mentions: [{ id: "900" }],
    });
    await say("440", "reply in the new thread");
    expect(started.submit.mock.lastCall?.[0]).toMatchObject({ text: "reply in the new thread" });
    expect(mentioned()).toBe(false);
  });

  it("keeps untagged replies under another author's root unmentioned", async () => {
    const { say, mentioned } = await setup(true);
    await say("430", "Follow-up");
    expect(mentioned()).toBe(false);
  });

  it.each([false, undefined])("keeps replies unmentioned when threadUnlock is %s", async (flag) => {
    const { say, mentioned } = await setup(flag);
    await say("420", "Follow-up");
    expect(mentioned()).toBe(false);
  });

  it("keeps a room-bound channel mention-only", async () => {
    const { say, mentioned } = await setup(true, true);
    await say("420", "Follow-up");
    expect(mentioned()).toBe(false);
  });

  it("does not unlock a thread from a mention the gateway ignored", async () => {
    const { say, submit, mentioned } = await setup(true);
    submit.mockResolvedValueOnce({ status: "ignored" } as never);
    await say("430", "<@900>");
    await say("430", "Follow-up");
    expect(mentioned()).toBe(false);
  });

  it("submits nothing for a bot reply under its own root", async () => {
    const { say, submit } = await setup(true);
    await say("420", "Bot follow-up", { id: "407", username: "other-bot", bot: true });
    expect(submit).not.toHaveBeenCalled();
  });
});

it("drops a message whose parent lookup failed, including from legacy history", async () => {
  const offer = vi.fn(async () => ({ status: "not_durable" as const }));
  const { run } = await start({ submitChannelInput: offer });
  await discord.message({ ...gardenMessage, content: "<@900> Unresolved message." });
  expect(offer).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  discord.channels.set("420", { id: "420", type: 11, parent_id: "415", guild_id: "401" });
  discord.channels.set("415", { id: "415", type: 0, guild_id: "401" });
  await discord.message({ ...gardenMessage, id: "422" });
  expect(run).toHaveBeenCalledOnce();
  expect(JSON.stringify(run.mock.calls[0][0].context)).not.toContain("Unresolved message.");
});

it.each([
  { reason: "unbound private thread", type: 12, bound: false, bot: false, legacy: true },
  { reason: "bound private thread", type: 12, bound: true, bot: false, legacy: false },
  { reason: "allowed bot in an unbound channel", type: 11, bound: false, bot: true, legacy: true },
  { reason: "allowed bot in a bound channel", type: 11, bound: true, bot: true, legacy: false },
])("keeps $reason out of Durable", async ({ type, bound, bot: botAuthor, legacy }) => {
  const { run, submit } = await start({ isChannelBound: (address) => bound && address.channelId === "415" }, { allowBots: true });
  discord.channels.set("420", { id: "420", type, parent_id: "415", guild_id: "401" });
  discord.channels.set("415", { id: "415", type: 0, guild_id: "401" });
  await discord.message({ ...gardenMessage, author: { ...gardenMessage.author, bot: botAuthor } });
  expect(submit).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledTimes(legacy ? 1 : 0);
});

it.each(["admitted", "not_durable"] as const)("leaves a disabled parent to the legacy thread gate with %s admission", async (status) => {
  const submit = vi.fn(async () => status === "admitted" ? ({ status, duplicate: false } as const) : ({ status } as const));
  const { run } = await start({ submitChannelInput: submit }, {
    guilds: { "401": { requireMention: true, reactionNotifications: "off", channels: { "415": { enabled: false } } } },
  });
  discord.channels.set("420", { id: "420", type: 11, parent_id: "415", guild_id: "401" });
  discord.channels.set("415", { id: "415", type: 0, guild_id: "401" });
  await discord.message(gardenMessage);
  expect(submit).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: "discord:420", message: "Check the ferns." }));
});

it("only starts Durable guild turns for mentions, including configured patterns", async () => {
  const submit = vi.fn(async (input: ChannelInput) => "mentioned" in input && input.mentioned
    ? ({ status: "not_durable" } as const) : ({ status: "ignored" } as const));
  const { run } = await start({ submitChannelInput: submit }, {
    mentionPatterns: ["^Garden:"],
    guilds: { "401": { requireMention: false, reactionNotifications: "off" } },
  });
  discord.channels.set("420", { id: "420", type: 11, parent_id: "415", guild_id: "401" });
  discord.channels.set("415", { id: "415", type: 0, guild_id: "401" });
  await discord.message({ ...gardenMessage, mentions: [], content: "Quiet fern talk." });
  expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ mentioned: false }));
  expect(run).not.toHaveBeenCalled();
  await discord.message({ ...gardenMessage, id: "422", mentions: [], content: "Garden: Check the ferns." });
  expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ mentioned: true, text: "Check the ferns." }));
  expect(run).toHaveBeenCalledOnce();
  expect(JSON.stringify(run.mock.calls[0][0].context)).not.toContain("Quiet fern talk.");
});

it("keeps the component bot out of a room-bound route", async () => {
  const { agent, run, submit } = await start({ isChannelBound: (address) => address.channelId === "415" });
  await bot?.stop();
  bot = await createDiscordComponentBot([agent], DiscordExtensionConfigSchema.parse({
    token: "fixture-component", applicationId: "900",
    channels: { "415": { agent: agent.id, requireMention: false } },
  }));
  await discord.ready();
  discord.channels.set("415", { id: "415", type: 0, guild_id: "401" });
  await discord.message({ ...gardenMessage, channel_id: "415" });
  expect(run).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});

it("leaves a group-shaped DM on legacy", async () => {
  const { run, submit } = await start();
  discord.channels.set("410", { id: "410", type: 3 });
  const message = {
    id: "411", type: 0, channel_id: "410", content: "Check the greenhouse.",
    author: { id: "409", username: "morgan", discriminator: "0421" },
  };
  await discord.message(message);
  expect(run).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();

});

it("surfaces a DM lookup outage and admits a later delivery of the same message", async () => {
  const { run, submit } = await start();
  const message = {
    id: "411", type: 0, channel_id: "410", content: "Check the greenhouse.",
    author: { id: "409", username: "morgan", discriminator: "0421" },
  };
  vi.stubGlobal("fetch", discord.fetch);
  discord.channels.set("410", { id: "410", type: 1 });
  discord.failures.set("/channels/410", 503);
  await expect(discord.message(message)).rejects.toThrow("503");
  expect(run).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  discord.failures.delete("/channels/410");
  await discord.message(message);
  expect(submit).toHaveBeenCalledOnce();
  expect(run).not.toHaveBeenCalled();
});

it("refuses a disabled DM at admission and destination verification", async () => {
  let owner: ChannelOwnerResolver | undefined;
  const { run, submit } = await start({
    registerDeliverySink: () => () => {},
    registerChannelOwnerResolver: (_surface, entry) => { owner = entry; return () => {}; },
  }, { dm: { enabled: false, allowFrom: ["409"], groupEnabled: false } }, true);
  const author = { id: "409", username: "morgan" };
  discord.channels.set("410", { id: "410", type: 1, recipients: [author] });
  vi.stubGlobal("fetch", discord.fetch);
  expect(owner).toBeTypeOf("function");
  expect(await owner?.({
    agentId: "garden", verifyDestination: true,
    actor: { surface: "discord", guild: "@me", id: "409", name: "morgan" },
    ingress: { surface: "discord", guild: "@me", channel: "410", botKey: "garden" },
  })).toBeUndefined();
  await discord.message({ id: "412", channel_id: "410", type: 0, author, content: "Check the greenhouse." });
  expect(run).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});

it("verifies the parent channel and filters thread history by its sender policy", async () => {
  let verify: ChannelPlaceVerifier | undefined;
  let bind: ChannelVerifier | undefined;
  let read: ChannelHistoryReader | undefined;
  await start({
    registerDeliverySink: () => () => {},
    registerChannelPlaceVerifier: (_surface, entry) => { verify = entry; return () => {}; },
    registerChannelVerifier: (_surface, entry) => { bind = entry; return () => {}; },
    registerChannelHistoryReader: (_surface, entry) => { read = entry; return () => {}; },
  }, {
    groupPolicy: "allowlist",
    guilds: { "401": { requireMention: true, reactionNotifications: "off", channels: { "415": { enabled: true, users: ["morgan"] } } } },
  }, true);
  vi.stubGlobal("fetch", discord.fetch);
  const ingress = { surface: "discord", guild: "401", channel: "415", thread: "420", botKey: "garden" } as const;
  const actor = { surface: "discord", guild: "401", id: "409", name: "morgan" } as const;
  const address = { surface: "discord", workspace: "401", channelId: "415", agentId: "garden" } as const;
  const member = (id: string) => ({ user: { id }, roles: [] });
  const parent = { id: "415", type: 0, guild_id: "401" };
  discord.channels.set("415", parent);
  discord.channels.set("420", { id: "420", type: 11, parent_id: "415", guild_id: "401" });
  discord.resources.set("/guilds/401", { id: "401", owner_id: "405", roles: [{ id: "401", permissions: "66560" }] });
  discord.resources.set("/guilds/401/members/900", member("900"));
  discord.resources.set("/guilds/401/members/409", member("409"));
  const channel = { agentId: "garden", ingress, actor, kind: "channel" } as const;
  expect(await verify?.(channel)).toBe(true);
  expect(await verify?.({ ...channel, command: true })).toBe(false);
  discord.resources.set("/channels/420/thread-members/409", { id: "420", user_id: "409" });
  expect(await verify?.({ ...channel, actor: { ...actor, name: "outside-allowlist" }, command: true })).toBe(true);
  expect(await bind?.(address)).toBe(true);
  expect(await bind?.({ ...address, owner: "account" })).toBe(false);
  expect(await bind?.({ ...address, channelId: "420" })).toBe(false);
  discord.channels.set("415", { ...parent, permission_overwrites: [{ id: "900", type: 1, deny: "65536", allow: "0" }] });
  expect(await bind?.(address)).toBe(false);
  discord.channels.set("415", parent);

  const message = (id: string, user: string, username: string, type = 0, second = "05") => ({
    id, author: { id: user, username }, content: `Garden note ${id}`, type, channel_id: "420",
    timestamp: `2026-11-30T00:00:${second}.000Z`,
  });
  discord.threadMessages.set("420", [
    message("425", "409", "morgan", 19), message("424", "407", "visitor"),
    message("423", "900", "garden-bot"), message("422", "409", "morgan", 18),
    message("421", "409", "morgan", 0, "01"),
  ]);
  const before = { id: "426", timestamp: Date.parse("2026-11-30T00:00:10Z") };
  expect(await read?.({ ...channel, before, notBefore: Date.parse("2026-11-30T00:00:02Z"), limit: 120 })).toEqual({
    messages: [{ id: "425", timestamp: Date.parse("2026-11-30T00:00:05Z"), author: "morgan", text: "Garden note 425" }],
    more: false,
  });
  expect(discord.requests).toContainEqual({ method: "GET", path: "/channels/420/messages?before=426&limit=100" });
});

describe("Durable working reaction", () => {
  const turn = () => {
    let settle!: () => void;
    const settled = new Promise<"done">((resolve) => { settle = () => resolve("done"); });
    return { settle, admission: { status: "admitted" as const, duplicate: false, settled } };
  };
  const eyes = encodeURIComponent("👀");
  const reactionCalls = () => discord.requests.filter(({ path }) => path.includes("/reactions/"));
  const channelPost = { id: "421", type: 0, channel_id: "420", guild_id: "401", content: "<@900> Check the ferns.",
    author: { id: "409", username: "morgan" }, mentions: [{ id: "900" }] };
  const dmPost = { id: "411", type: 19, channel_id: "410", content: "Check the seedlings.",
    author: { id: "409", username: "morgan", discriminator: "0421" } };

  it.each([
    ["channel", channelPost, { id: "420", type: 0, guild_id: "401" }],
    ["DM", dmPost, { id: "410", type: 1 }],
  ] as const)("puts the ack emoji on a %s message that starts a turn and removes it when the turn ends", async (_name, post, channel) => {
    const { settle, admission } = turn();
    await start({ submitChannelInput: vi.fn(async () => admission) });
    discord.channels.set(channel.id, channel);
    await discord.message(post);
    await vi.waitFor(() => expect(reactionCalls()).toEqual([
      { method: "PUT", path: `/channels/${post.channel_id}/messages/${post.id}/reactions/${eyes}/@me` },
    ]));
    settle();
    await vi.waitFor(() => expect(reactionCalls().map(({ method }) => method)).toEqual(["PUT", "DELETE"]));
  });

  it("uses the configured ackEmoji and adds nothing when acknowledgeMessages is false", async () => {
    const { settle, admission } = turn();
    await start({ submitChannelInput: vi.fn(async () => admission) }, { ackEmoji: "🌱" });
    discord.channels.set("420", { id: "420", type: 0, guild_id: "401" });
    await discord.message(channelPost);
    await vi.waitFor(() => expect(reactionCalls()[0]?.path).toContain(encodeURIComponent("🌱")));
    settle();
    await bot?.stop();
    bot = null;

    const quiet = turn();
    await start({ submitChannelInput: vi.fn(async () => quiet.admission) }, { acknowledgeMessages: false });
    discord.channels.set("420", { id: "420", type: 0, guild_id: "401" });
    await discord.message(channelPost);
    quiet.settle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reactionCalls()).toEqual([]);
  });

  it.each([
    ["channel", channelPost, { id: "420", type: 0, guild_id: "401" }],
    ["DM", dmPost, { id: "410", type: 1 }],
  ] as const)("adds no reaction to an ignored, duplicate or non-observed %s message", async (_name, post, channel) => {
    const submit = vi.fn()
      .mockResolvedValueOnce({ status: "ignored" })
      .mockResolvedValueOnce({ status: "admitted", duplicate: true })
      .mockResolvedValueOnce({ status: "admitted", duplicate: false });
    await start({ submitChannelInput: submit });
    discord.channels.set(channel.id, channel);
    for (const id of [post.id + "1", post.id + "2", post.id + "3"]) await discord.message({ ...post, id });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(submit).toHaveBeenCalledTimes(3);
    expect(reactionCalls()).toEqual([]);
  });

});
