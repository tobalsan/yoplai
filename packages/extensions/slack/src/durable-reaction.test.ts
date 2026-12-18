import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentConfig, ExtensionContext } from "@mage/shared";
import { clearActiveBots, registerComponentBot } from "./bot-registry.js";
import { createSlackBot } from "./bot.js";
import { clearSlackContext, setSlackContext } from "./context.js";
import { SlackPairingService, setSlackPairingService } from "./pairing.js";
import { getMessageHandler, type MockSlackApp } from "./test-fakes.js";

const { apps } = vi.hoisted(() => ({ apps: [] as MockSlackApp[] }));
vi.mock("@slack/bolt", async () => (await import("./test-fakes.js")).fakeSlackBolt(apps));

const orchard: AgentConfig = {
  id: "orchard", name: "Orchard", workspace: "/tmp/orchard", workspaceDir: "/tmp/orchard",
  model: { provider: "faux", model: "fixture" }, queueMode: "queue",
};
const team = "T-orchard";

afterEach(() => {
  apps.length = 0;
  clearActiveBots();
  setSlackPairingService(undefined);
  clearSlackContext();
});

function turn() {
  let settle!: (outcome: "done" | "failed" | "stopped") => void;
  const settled = new Promise<"done" | "failed" | "stopped">((resolve) => { settle = resolve; });
  return { settle, admission: { status: "admitted" as const, duplicate: false, settled } };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function reactions(app: MockSlackApp) {
  return [
    ...app.client.reactions.add.mock.calls.map(([call]) => `add ${call.name} ${call.timestamp}`),
    ...app.client.reactions.remove.mock.calls.map(([call]) => `remove ${call.name} ${call.timestamp}`),
  ];
}

describe("Durable working reaction", () => {
  async function channelBot(submit: ReturnType<typeof vi.fn>, command?: ReturnType<typeof vi.fn>) {
    setSlackContext({
      getConfig: () => ({ agents: [orchard] }), subscribe: () => () => {}, logger: { error: vi.fn(), warn: vi.fn() },
      submitChannelInput: submit, submitChannelCommand: command, isChannelBound: () => false,
    } as unknown as ExtensionContext);
    const bot = createSlackBot([orchard], { token: "test-bot", appToken: "test-app", channels: {
      "C-planning": { agent: orchard.id, requireMention: true, users: ["U-morgan"] },
    } })!;
    const app = apps[0];
    app.client.auth.test.mockResolvedValue({ team_id: team, user_id: "Ubot", bot_id: "Bbot" });
    await bot.start();
    const say = (ts: string) => getMessageHandler(app)({
      message: { ts, channel: "C-planning", channel_type: "channel", user: "U-morgan", text: "<@Ubot> check the pears" },
      client: app.client, body: { team_id: team, event_id: "Ev-" + ts },
    });
    return { bot, app, say };
  }

  it("puts thinking_face on a channel post that starts a turn and removes it when the turn ends", async () => {
    const { settle, admission } = turn();
    const { bot, app, say } = await channelBot(vi.fn().mockResolvedValue(admission));
    try {
      await say("1.1");
      await flush();
      expect(reactions(app)).toEqual(["add thinking_face 1.1"]);
      settle("failed");
      await flush();
      expect(reactions(app)).toEqual(["add thinking_face 1.1", "remove thinking_face 1.1"]);
    } finally { await bot.stop(); }
  });

  it("adds no reaction to an ignored, duplicate or non-observed channel post", async () => {
    const submit = vi.fn()
      .mockResolvedValueOnce({ status: "ignored" })
      .mockResolvedValueOnce({ status: "admitted", duplicate: true })
      .mockResolvedValueOnce({ status: "admitted", duplicate: false });
    const { bot, app, say } = await channelBot(submit);
    try {
      for (const ts of ["1.1", "1.2", "1.3"]) await say(ts);
      await flush();
      expect(submit).toHaveBeenCalledTimes(3);
      expect(reactions(app)).toEqual([]);
    } finally { await bot.stop(); }
  });

  it("refuses guest channel mentions and commands before Durable submission", async () => {
    const submit = vi.fn().mockResolvedValue({ status: "ignored" });
    const command = vi.fn().mockResolvedValue({ status: "ignored" });
    const { bot, app, say } = await channelBot(submit, command);
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "slack-durable-admission-"));
    const pairing = new SlackPairingService(directory, "https://gateway.example.test");
    setSlackPairingService(pairing);
    app.client.users.info.mockResolvedValue({ user: { team_id: team, is_restricted: true } });
    try {
      await say("1.1");
      await getMessageHandler(app)({
        message: { ts: "1.2", channel: "C-planning", channel_type: "channel", user: "U-morgan", text: "!stop" },
        client: app.client, body: { team_id: team, event_id: "Ev-1.2" },
      });
      expect(submit).not.toHaveBeenCalled();
      expect(command).not.toHaveBeenCalled();
    } finally {
      await bot.stop();
      pairing.close();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  async function withDm(submit: ReturnType<typeof vi.fn>, run: (app: (typeof apps)[number], dm: (ts: string) => Promise<void>) => Promise<void>) {
    const direct = "D-orchard";
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "slack-durable-reaction-"));
    setSlackContext({
      getConfig: () => ({ agents: [orchard], extensions: { multiUser: { enabled: true } } }),
      getDataDir: () => directory, subscribe: () => () => {},
      logger: { warn: vi.fn(), error: vi.fn() }, submitChannelInput: submit,
    } as unknown as ExtensionContext);
    const peer = createServer((request, response) => {
      response.setHeader("content-type", "application/json");
      const body = request.url === "/conversations.info" ? { channel: { id: direct, is_im: true, user: "U-iris" } } : { user: { name: "Iris" } };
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
    setSlackPairingService(new SlackPairingService(directory, "https://gateway.example.test"));
    try {
      await run(app, async (ts) => {
        await getMessageHandler(app)({
          message: { channel: direct, channel_type: "im", user: "U-iris", ts, text: "Where are the pear trays?" },
          body: { team_id: team, event_id: "Ev-" + ts }, client: app.client,
        });
      });
    } finally {
      await bot.stop();
      peer.close();
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  it("refuses a guest DM before the Durable handoff", async () => {
    const submit = vi.fn().mockResolvedValue({ status: "ignored" });
    await withDm(submit, async (app, dm) => {
      app.client.users.info.mockResolvedValue({ user: { team_id: team, is_ultra_restricted: true } });
      await dm("1.1");
      expect(submit).not.toHaveBeenCalled();
      expect(reactions(app)).toEqual([]);
    });
  });

  it("puts thinking_face on a Durable DM post and removes it when the turn ends", async () => {
    const { settle, admission } = turn();
    await withDm(vi.fn().mockResolvedValue(admission), async (app, dm) => {
      await dm("101.000000");
      await flush();
      expect(reactions(app)).toEqual(["add thinking_face 101.000000"]);
      settle("done");
      await flush();
      expect(reactions(app)).toEqual(["add thinking_face 101.000000", "remove thinking_face 101.000000"]);
    });
  });

  it("adds no reaction to an ignored, duplicate or non-observed DM post", async () => {
    const submit = vi.fn()
      .mockResolvedValueOnce({ status: "ignored" })
      .mockResolvedValueOnce({ status: "admitted", duplicate: true })
      .mockResolvedValueOnce({ status: "admitted", duplicate: false });
    await withDm(submit, async (app, dm) => {
      for (const ts of ["101.000000", "102.000000", "103.000000"]) await dm(ts);
      await flush();
      expect(submit).toHaveBeenCalledTimes(3);
      expect(reactions(app)).toEqual([]);
    });
  });
});
