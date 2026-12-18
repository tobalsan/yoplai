import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { clearActiveBots, registerComponentBot, verifySlackChannel, readSlackChannelHistory } from "./bot-registry.js";
import { SlackPairingService, setSlackPairingService } from "./pairing.js";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentConfig, ExtensionContext } from "@mage/shared";
import { getMessageHandler, type MockSlackApp } from "./test-fakes.js";
import { createSlackAgentBot, createSlackBot } from "./bot.js";
import { clearSlackContext, setSlackContext } from "./context.js";

const { apps } = vi.hoisted(() => ({ apps: [] as MockSlackApp[] }));
vi.mock("@slack/bolt", async () => (await import("./test-fakes.js")).fakeSlackBolt(apps));

const orchard: AgentConfig = {
  id: "orchard", name: "Orchard", workspace: "/tmp/orchard", workspaceDir: "/tmp/orchard",
  model: { provider: "faux", model: "fixture" }, queueMode: "queue",
};
const channelId = "C-planning";
const team = "T-orchard";

afterEach(() => {
  apps.length = 0;
  clearActiveBots();
  setSlackPairingService(undefined);
  clearSlackContext();
});

it("submits both channel event types with real mention gating and suppresses bound commands and reactions", async () => {
  const submit = vi.fn().mockResolvedValue({ status: "ignored" });
  const run = vi.fn();
  setSlackContext({
    getConfig: () => ({ agents: [orchard] }), runAgent: run, subscribe: () => () => {}, logger: { error: vi.fn() },
    submitChannelInput: submit, isChannelBound: ({ channelId: id }: { channelId: string }) => id === channelId,
  } as unknown as ExtensionContext);
  const bot = createSlackBot([orchard], { token: "test-bot", appToken: "test-app", channels: {
    [channelId]: { agent: orchard.id, requireMention: false, threadUnlock: true, users: ["U-morgan"] },
  } })!;
  const app = apps[0];
  app.client.auth.test.mockResolvedValue({ team_id: team, user_id: "Ubot", bot_id: "Bbot" });
  await bot.start();
  try {
    const body = { team_id: team, event_id: "Ev-message" };
    const base = { ts: "1795910401.000000", channel: channelId, channel_type: "channel", user: "U-morgan", username: "Morgan" };
    await getMessageHandler(app)({ message: { ...base, text: "Check the pears" }, client: app.client, body });
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ mentioned: false, text: "Check the pears" }));
    const event = app.event.mock.calls.find(([name]) => name === "app_mention")?.[1];
    await event({ event: { ...base, thread_ts: "1795910400.100000", text: "<@Ubot> Water the pears" }, client: app.client, body: { ...body, event_id: "Ev-mention" } });
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      mentioned: true, text: "Water the pears", message: { id: "1795910401.000000", timestamp: 1795910401000 },
      route: expect.objectContaining({ ingress: expect.objectContaining({ thread: "1795910400.100000" }) }),
    }));
    await getMessageHandler(app)({ message: { ...base, user: "U-stranger", text: "<@Ubot> Check" }, client: app.client, body });
    expect(submit).toHaveBeenCalledTimes(2);
    await getMessageHandler(app)({ message: { ...base, text: "<@Ubot> !stop" }, client: app.client, body });
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ mentioned: false }));
    await getMessageHandler(app)({
      message: {
        ...base, ts: "1795910402.000000", text: "<@Ubot> !pair",
        files: [{ id: "F-ignored", name: "orchard.txt", mimetype: "text/plain", url_private: "https://example.test/fixture" }],
      }, client: app.client,
      body: { ...body, event_id: "Ev-pair" },
    });
    expect(app.client.chat.postEphemeral).toHaveBeenCalledWith(expect.objectContaining({
      channel: channelId, user: "U-morgan", text: expect.stringContaining("Account pairing requires"),
    }));
    expect(submit).toHaveBeenCalledTimes(3);
    const reaction = app.event.mock.calls.find(([name]) => name === "reaction_added")?.[1];
    await reaction({ event: { user: "U-morgan", reaction: "thumbsup", item: { type: "message", channel: channelId, ts: base.ts } }, client: app.client });
    expect(run).not.toHaveBeenCalled();
    expect(app.client.chat.postMessage).not.toHaveBeenCalled();
  } finally {
    await bot.stop();
  }
});

it("sends a channel thread's root with author and text, and still submits when the root cannot be fetched", async () => {
  const submit = vi.fn().mockResolvedValue({ status: "admitted", duplicate: false });
  setSlackContext({
    getConfig: () => ({ agents: [orchard] }), subscribe: () => () => {}, logger: { error: vi.fn(), warn: vi.fn() },
    submitChannelInput: submit,
  } as unknown as ExtensionContext);
  const bot = createSlackBot([orchard], { token: "test-bot", appToken: "test-app", channels: {
    [channelId]: { agent: orchard.id, requireMention: false },
  } })!;
  const app = apps[0];
  app.client.auth.test.mockResolvedValue({ team_id: team, user_id: "Ubot", bot_id: "Bbot" });
  await bot.start();
  try {
    const reply = (thread: string, ts: string) => getMessageHandler(app)({
      message: { ts, thread_ts: thread, channel: channelId, channel_type: "channel", user: "U-morgan", text: "yes go" },
      client: app.client, body: { team_id: team, event_id: `Ev-${ts}` },
    });
    app.client.conversations.history.mockResolvedValueOnce({
      messages: [{ ts: "1795910400.100000", user: "Ubot", bot_id: "Bbot", text: "Nightly backup failed. Retry it?" }],
    });
    await reply("1795910400.100000", "1795910401.000000");
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      text: "yes go", threadRoot: "Orchard: Nightly backup failed. Retry it?",
    }));

    app.client.conversations.history.mockResolvedValueOnce({
      messages: [{ ts: "1795910400.200000", user: "U-iris", text: "Check the orchard" }],
    });
    await reply("1795910400.200000", "1795910402.000000");
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ threadRoot: "U-iris: Check the orchard" }));

    app.client.conversations.history.mockRejectedValueOnce(new Error("missing_scope"));
    await reply("1795910400.300000", "1795910403.000000");
    expect(submit).toHaveBeenCalledTimes(3);
    expect(submit.mock.lastCall?.[0]).toMatchObject({ text: "yes go" });
    expect(submit.mock.lastCall?.[0]).not.toHaveProperty("threadRoot");
  } finally {
    await bot.stop();
  }
});

it("verifies the linked owner, channel and bot with Slack and filters one history page", async () => {
  let channel: Record<string, unknown> = { id: channelId, is_channel: true, is_private: true, is_member: true };
  let members = ["Ubot", "U-morgan"];
  const history = [
    { ts: "1795910405.000000", user: "U-morgan", text: "Trigger" },
    { ts: "1795910404.000000", user: "U-morgan", text: "Thread reply", thread_ts: "1795910403.000000" },
    { ts: "1795910403.000000", user: "U-morgan", text: "Pears are ripe", thread_ts: "1795910403.000000" },
    { ts: "1795910402.900000", user: "Ubot", bot_id: "Bbot", text: "Own answer" },
    { ts: "1795910402.800000", user: "U-stranger", text: "Excluded sender" },
    { ts: "1795910402.000000", user: "U-morgan", text: "Pick pears" },
    { ts: "1795910399.000000", user: "U-morgan", text: "Before binding" },
  ];
  const calls: string[] = [];
  const server = createServer((request, response) => {
    const method = request.url ?? "";
    calls.push(method);
    const body = method.startsWith("/conversations.info") ? { channel }
      : method.startsWith("/conversations.members") ? { members }
        : method.startsWith("/conversations.history") ? { messages: history, has_more: true }
          : method.startsWith("/conversations.replies") ? { messages: [...history].reverse() } : {};
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true, ...body }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "slack-room-channel-"));
  const pairing = new SlackPairingService(directory, "https://gateway.example.test");
  setSlackPairingService(pairing);
  const pairingClient = { users: { info: async ({ user }: { user: string }) =>
    ({ ok: true, user: { id: user, profile: { email: "morgan@example.test" } } }) } };
  const link = await pairing.issue(team, "U-morgan", pairingClient);
  await pairing.redeem(new URL(link).pathname.split("/").at(-1)!, { id: "local-morgan", email: "morgan@example.test" });

  setSlackContext({ getConfig: () => ({ agents: [orchard] }), subscribe: () => () => {} } as unknown as ExtensionContext);
  const other = { ...orchard, id: "other" };
  const bot = createSlackBot([orchard, other], { token: "test-bot", appToken: "test-app", channels: {
    [channelId]: { agent: orchard.id, users: ["U-morgan"] },
    "C-other": { agent: other.id },
  } })!;
  const app = apps[0];
  app.client.slackApiUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/";
  app.client.auth.test.mockResolvedValue({ team_id: team, user_id: "Ubot", bot_id: "Bbot" });
  await bot.start();
  registerComponentBot(bot);
  try {
    const request = { surface: "slack", workspace: team, channelId, agentId: orchard.id, owner: "local-morgan" } as const;
    expect(await verifySlackChannel(request)).toBe(true);
    members = ["Ubot"];
    expect(await verifySlackChannel(request)).toBe(false);
    expect(await verifySlackChannel({ ...request, owner: undefined })).toBe(true);
    members.push("U-morgan");
    channel.is_member = false;
    expect(await verifySlackChannel(request)).toBe(false);
    channel.is_member = true;
    const beforeRouting = calls.length;
    expect(await verifySlackChannel({ ...request, channelId: "C-not-configured" })).toBe(false);
    expect(await verifySlackChannel({ ...request, channelId: "C-other" })).toBe(false);
    expect(calls).toHaveLength(beforeRouting);
    for (const flag of ["is_im", "is_mpim", "is_ext_shared", "is_ext_ws_shared"]) {
      channel = { ...channel, [flag]: true };
      expect(await verifySlackChannel(request)).toBe(false);
      expect(await verifySlackChannel({ ...request, owner: undefined, botKey: "component", verifyDestination: true })).toBe(false);
      delete channel[flag];
    }

    const read = {
      agentId: orchard.id,
      ingress: { surface: "slack", team, channel: channelId, botKey: "component" } as const,
      notBefore: 1795910400000, before: { id: "1795910405.000000", timestamp: 1795910405000 }, limit: 50,
    };
    const callCount = calls.length;
    expect(await readSlackChannelHistory(read)).toEqual({ more: true, messages: [
      { author: "U-morgan", text: "Pick pears", id: "1795910402.000000", timestamp: 1795910402000 },
      { author: "U-morgan", text: "Pears are ripe", id: "1795910403.000000", timestamp: 1795910403000 },
    ] });
    expect(calls.slice(callCount)).toEqual(["/conversations.history"]);
    expect(await readSlackChannelHistory({ ...read, ingress: { ...read.ingress, thread: "1795910403.000000" } }))
      .toMatchObject({ more: false, messages: [{ text: "Pears are ripe" }, { text: "Thread reply" }] });
  } finally {
    await bot.stop();
    server.close();
    pairing.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it("uses the Slack event workspace for bound admission when startup identity lookup fails", async () => {
  const submit = vi.fn().mockResolvedValue({ status: "ignored" });
  const run = vi.fn();
  setSlackContext({
    getConfig: () => ({ agents: [orchard] }), runAgent: run, subscribe: () => () => {}, logger: { error: vi.fn() },
    submitChannelInput: submit, isChannelBound: ({ workspace }: { workspace: string }) => workspace === team,
  } as unknown as ExtensionContext);
  const bot = createSlackBot([orchard], { token: "test-bot", appToken: "test-app", channels: {
    [channelId]: { agent: orchard.id, requireMention: false },
  } })!;
  const app = apps[0];
  app.client.auth.test.mockRejectedValue(new Error("Slack unavailable"));
  await bot.start();
  try {
    const message = { ts: "1795910401.000000", channel: channelId, channel_type: "channel", user: "U-morgan", text: "Wait for me." };
    await getMessageHandler(app)({ message, body: { team_id: team }, client: app.client });
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      mentioned: false, actor: expect.objectContaining({ team }),
    }));
    expect(run).not.toHaveBeenCalled();
  } finally {
    await bot.stop();
  }
});

it("classifies untyped mentions once per place and applies private channel routes", async () => {
  const submit = vi.fn().mockResolvedValue({ status: "ignored" });
  setSlackContext({
    getConfig: () => ({ agents: [orchard] }), subscribe: () => () => {},
    logger: { error: vi.fn() }, submitChannelInput: submit,
  } as unknown as ExtensionContext);
  const lookups: string[] = [];
  const peer = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const id = new URLSearchParams(Buffer.concat(chunks).toString()).get("channel") ?? "";
    lookups.push(id);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(id === "G-unavailable"
      ? { ok: false, error: "missing_scope" }
      : { ok: true, channel: { id, is_mpim: id === "G-group" } }));
  }).listen(0, "127.0.0.1");
  await once(peer, "listening");
  const bot = createSlackAgentBot({
    ...orchard, extensions: { slack: {
      token: "test-bot", appToken: "test-app", channels: { "G-listed": {}, "G-unavailable": {} },
    } },
  })!;
  const app = apps[0];
  app.client.slackApiUrl = "http://127.0.0.1:" + (peer.address() as AddressInfo).port + "/";
  app.client.auth.test.mockResolvedValue({ team_id: team, user_id: "Ubot", bot_id: "Bbot" });
  await bot.start();
  try {
    const mention = app.event.mock.calls.find(([name]) => name === "app_mention")?.[1];
    let sequence = 0;
    for (const [channel, kind] of [
      ["G-group", "group"], ["G-group", "group"], ["G-unlisted", undefined],
      ["G-listed", "channel"], ["G-unavailable", "channel"],
    ] as const) {
      submit.mockClear();
      await mention({
        event: { channel, ts: `1795910401.00000${++sequence}`, user: "U-iris", username: "Iris", text: "<@Ubot> hello" },
        client: app.client, body: { team_id: team, event_id: `Ev-${sequence}` },
      });
      if (kind) expect(submit).toHaveBeenCalledWith(expect.objectContaining({ kind, mentioned: true }));
      else expect(submit).not.toHaveBeenCalled();
    }
    expect(lookups).toEqual(["G-group", "G-unlisted", "G-listed", "G-unavailable"]);
  } finally {
    await bot.stop();
    peer.close();
  }
});

it("routes a group mention by message timestamp and sends text and native stops to the group", async () => {
  const group = "G-orchard";
  const support = { ...orchard, id: "support", name: "Support" };
  const submit = vi.fn().mockResolvedValue({ status: "admitted", duplicate: false });
  const command = vi.fn().mockResolvedValue({ status: "stopped" });
  const run = vi.fn();
  setSlackContext({
    getConfig: () => ({ agents: [orchard, support] }), runAgent: run, subscribe: () => () => {}, logger: { error: vi.fn() },
    submitChannelInput: submit, submitChannelCommand: command,
  } as unknown as ExtensionContext);
  const peer = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    const data = request.url === "/conversations.history"
      ? { messages: [{ ts: "1795910400.000000", user: "U-reid", text: "The pears are ready" }] }
      : request.url === "/conversations.members"
        ? { members: ["Ubot", "U-iris", "U-reid"] }
        : { channel: { id: group, is_mpim: true } };
    response.end(JSON.stringify({ ok: true, ...data }));
  }).listen(0, "127.0.0.1");
  await once(peer, "listening");
  const bot = createSlackBot([orchard, support], { token: "test-bot", appToken: "test-app", groupDm: { allow: [group] }, channels: {
    [group]: { agent: support.id, users: ["U-iris"] },
  } })!;
  const app = apps[0];
  app.client.slackApiUrl = "http://127.0.0.1:" + (peer.address() as AddressInfo).port + "/";
  app.client.auth.test.mockResolvedValue({ team_id: team, user_id: "Ubot", bot_id: "Bbot" });
  await bot.start();
  try {
    const base = { ts: "1795910401.000000", channel: group, channel_type: "mpim", user: "U-iris", username: "Iris" };
    const body = { team_id: team, event_id: "Ev-group" };
    await getMessageHandler(app)({ message: { ...base, text: "<@Ubot> Check the pears" }, client: app.client, body });
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: "group", mentioned: true, requestId: "slack:T-orchard:G-orchard:1795910401.000000",
    }));

    const mention = app.event.mock.calls.find(([name]) => name === "app_mention")?.[1];
    await mention({ event: { ...base, channel_type: undefined, text: "<@Ubot> Check the pears" }, client: app.client, body: { ...body, event_id: "Ev-mention" } });
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: "group", requestId: "slack:T-orchard:G-orchard:1795910401.000000",
    }));

    await getMessageHandler(app)({ message: { ...base, user: "U-reid", ts: "1795910402.000000", thread_ts: base.ts, text: "!stop" },
      client: app.client, body: { ...body, event_id: "Ev-text-stop" } });
    expect(command).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: "group", command: "stop", actor: expect.objectContaining({ id: "U-reid" }),
      route: expect.objectContaining({ ingress: expect.objectContaining({ thread: base.ts }) }),
    }));
    expect(app.client.chat.postMessage).toHaveBeenLastCalledWith({ channel: group, thread_ts: base.ts, text: "Stopped." });

    const native = app.command.mock.calls.find(([name]) => name === "/stop")?.[1];
    const respond = vi.fn();
    await native({ command: { team_id: team, channel_id: group, user_id: "U-reid" }, ack: vi.fn(), respond });
    expect(command).toHaveBeenLastCalledWith(expect.objectContaining({
      agentId: "orchard", kind: "group", command: "stop", route: { sink: "slack", destination: { channel: group }, ingress: {
        surface: "slack", team, botKey: "component", channel: group,
      } },
    }));
    expect(respond).toHaveBeenCalledWith({ text: "Stopped.", response_type: "ephemeral" });
    const ingress = { surface: "slack", team, botKey: "component", channel: group } as const;
    const target = { agentId: orchard.id, ingress };
    expect(await bot.verifyPlace({
      ...target, kind: "group", actor: { surface: "slack", team, id: "U-reid", name: "Reid" },
    })).toBe(true);
    expect(await bot.participants(target)).toEqual([{ id: "U-iris" }, { id: "U-reid" }]);
    expect(await bot.readChannelHistory({
      ...target, kind: "group",
      notBefore: 1795910399000, before: { id: base.ts, timestamp: 1795910401000 }, limit: 10,
    })).toEqual({
      messages: [{ id: "1795910400.000000", timestamp: 1795910400000, author: "U-reid", text: "The pears are ready" }],
      more: false,
    });
    expect(run).not.toHaveBeenCalled();
  } finally {
    await bot.stop();
    peer.close();
  }
});

it("shares only verified Slack DMs with a confirmed missing link and releases failed claims", async () => {
  const direct = "D-orchard";
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "slack-shared-channel-"));
  const pairing = new SlackPairingService(directory, "https://gateway.example.test");
  const submit = vi.fn().mockResolvedValue({ status: "admitted", duplicate: false });
  const run = vi.fn().mockResolvedValue({ payloads: [{ text: "Legacy reply" }], meta: { sessionId: "legacy", durationMs: 1 } });
  setSlackContext({
    getConfig: () => ({ agents: [orchard], extensions: { multiUser: { enabled: true } } }),
    getDataDir: () => directory, runAgent: run, subscribe: () => () => {},
    logger: { warn: vi.fn(), error: vi.fn() }, submitChannelInput: submit,
  } as unknown as ExtensionContext);
  let peerId = "U-iris";
  const peer = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    const body = request.url === "/conversations.info" ? { channel: { id: direct, is_im: true, user: peerId } }
      : { user: { name: "Iris" } };
    response.end(JSON.stringify({ ok: true, ...body }));
  }).listen(0, "127.0.0.1");
  await once(peer, "listening");
  const bot = createSlackBot([orchard], { token: "test-bot", appToken: "test-app", dm: { agent: orchard.id } })!;
  const app = apps[0];
  app.client.slackApiUrl = "http://127.0.0.1:" + (peer.address() as AddressInfo).port + "/";
  app.client.auth.test.mockResolvedValue({ team_id: team, user_id: "Ubot", bot_id: "Bbot" });
  await bot.start();
  app.client.users.info.mockResolvedValue({ user: { team_id: team } });
  registerComponentBot(bot);
  const send = (ts: string, text = "Where are the pear trays?") => getMessageHandler(app)({
    message: { channel: direct, channel_type: "im", user: "U-iris", ts, text },
    body: { team_id: team, event_id: "Ev-" + ts }, client: app.client,
  });
  try {
    setSlackPairingService(pairing);
    await send("101.000000");
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: "dm", requestId: "slack:T-orchard:D-orchard:Ev-101.000000", message: { id: "101.000000", timestamp: 101000 },
    }));
    expect(run).not.toHaveBeenCalled();

    await send("102.000000", "!pair");
    expect(submit).toHaveBeenCalledTimes(1);

    peerId = "U-reid";
    await send("103.000000");
    expect(run).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);
    peerId = "U-iris";
    setSlackPairingService(undefined);
    await send("104.000000");
    expect(run).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenCalledTimes(1);

    setSlackPairingService(pairing);
    vi.spyOn(pairing, "resolve").mockImplementationOnce(() => { throw new Error("Pairing lookup failed"); });
    await expect(send("105.000000")).rejects.toThrow("Pairing lookup failed");
    expect(run).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenCalledTimes(1);
    await send("105.000000");
    expect(submit).toHaveBeenCalledTimes(2);

    submit.mockResolvedValueOnce({ status: "not_durable" });
    await send("106.000000");
    expect(submit).toHaveBeenCalledTimes(3);
    expect(run).toHaveBeenCalledTimes(3);
  } finally {
    await bot.stop();
    peer.close();
    pairing.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});
