import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentConfig, ExtensionContext } from "@yoplai/shared";
import { clearActiveBots } from "./bot-registry.js";
import { createSlackBot } from "./bot.js";
import { clearSlackContext, setSlackContext } from "./context.js";
import { getMessageHandler, type MockSlackApp } from "./test-fakes.js";

const { apps } = vi.hoisted(() => ({ apps: [] as MockSlackApp[] }));
vi.mock("@slack/bolt", async () => (await import("./test-fakes.js")).fakeSlackBolt(apps));

const orchard: AgentConfig = {
  id: "orchard", name: "Orchard", workspace: "/tmp/orchard", workspaceDir: "/tmp/orchard",
  model: { provider: "faux", model: "fixture" }, queueMode: "queue",
};
const channelId = "C-planning";
const team = "T-orchard";
const OWN_ROOT = "1795910400.100000";
const HUMAN_ROOT = "1795910400.200000";

afterEach(() => {
  apps.length = 0;
  clearActiveBots();
  clearSlackContext();
});

async function setup(opts: { threadUnlock?: boolean; bound?: boolean } = {}) {
  const submit = vi.fn().mockResolvedValue({ status: "admitted", duplicate: false });
  setSlackContext({
    getConfig: () => ({ agents: [orchard] }), subscribe: () => () => {}, logger: { error: vi.fn(), warn: vi.fn() },
    submitChannelInput: submit, isChannelBound: () => opts.bound === true,
  } as unknown as ExtensionContext);
  const bot = createSlackBot([orchard], { token: "test-bot", appToken: "test-app", channels: {
    [channelId]: { agent: orchard.id, requireMention: true, threadUnlock: opts.threadUnlock, users: ["U-morgan"] },
  } })!;
  const app = apps[0];
  app.client.auth.test.mockResolvedValue({ team_id: team, user_id: "Ubot", bot_id: "Bbot" });
  app.client.conversations.history.mockImplementation(async ({ latest }: { latest: string }) => ({
    messages: [latest === OWN_ROOT
      ? { ts: OWN_ROOT, user: "Ubot", bot_id: "Bbot", text: "Nightly report" }
      : { ts: latest, user: "U-iris", text: "Human post" }],
  }));
  await bot.start();
  let n = 0;
  const say = (text: string, thread: string, extra: Record<string, unknown> = {}) => {
    n += 1;
    return getMessageHandler(app)({
      message: { ts: `1795910500.${String(n).padStart(6, "0")}`, thread_ts: thread, channel: channelId, channel_type: "channel", user: "U-morgan", text, ...extra },
      client: app.client, body: { team_id: team, event_id: `Ev-${n}` },
    });
  };
  const mentioned = () => submit.mock.lastCall?.[0].mentioned;
  const lastText = () => submit.mock.lastCall?.[0].text;
  return { bot, submit, say, mentioned, lastText };
}

describe("Durable threadUnlock", () => {
  it("treats an untagged human reply under its own root as a mention", async () => {
    const { bot, say, mentioned } = await setup({ threadUnlock: true });
    try {
      await say("Which jobs?", OWN_ROOT);
      expect(mentioned()).toBe(true);
    } finally { await bot.stop(); }
  });

  it("treats an untagged reply as a mention after a mention was admitted in the thread", async () => {
    const { bot, say, mentioned, lastText } = await setup({ threadUnlock: true });
    try {
      await say("<@Ubot> look", HUMAN_ROOT);
      await say("and this", HUMAN_ROOT);
      expect(lastText()).toBe("and this");
      expect(mentioned()).toBe(true);
      const top = "1795910600.000000";
      await getMessageHandler(apps[0])({
        message: { ts: top, channel: channelId, channel_type: "channel", user: "U-morgan", text: "<@Ubot> top-level" },
        client: apps[0].client, body: { team_id: team, event_id: "Ev-top" },
      });
      await say("reply under the mention", top);
      expect(lastText()).toBe("reply under the mention");
      expect(mentioned()).toBe(true);
    } finally { await bot.stop(); }
  });

  it("keeps replies under another author's root unmentioned", async () => {
    const { bot, say, mentioned } = await setup({ threadUnlock: true });
    try {
      await say("Follow-up", HUMAN_ROOT);
      expect(mentioned()).toBe(false);
    } finally { await bot.stop(); }
  });

  it.each([false, undefined])("keeps replies unmentioned when threadUnlock is %s", async (threadUnlock) => {
    const { bot, say, mentioned } = await setup({ threadUnlock });
    try {
      await say("Follow-up", OWN_ROOT);
      expect(mentioned()).toBe(false);
    } finally { await bot.stop(); }
  });

  it("keeps replies unmentioned on a room-bound channel", async () => {
    const { bot, say, mentioned } = await setup({ threadUnlock: true, bound: true });
    try {
      await say("Follow-up", OWN_ROOT);
      expect(mentioned()).toBe(false);
    } finally { await bot.stop(); }
  });

  it("does not unlock a thread from a mention the gateway ignored", async () => {
    const { bot, submit, say, mentioned } = await setup({ threadUnlock: true });
    try {
      submit.mockResolvedValueOnce({ status: "ignored" });
      await say("<@Ubot>", HUMAN_ROOT);
      await say("Follow-up", HUMAN_ROOT);
      expect(mentioned()).toBe(false);
    } finally { await bot.stop(); }
  });

  it("keeps a bang command under its own root unmentioned", async () => {
    const { bot, say, mentioned, lastText } = await setup({ threadUnlock: true });
    try {
      await say("!x", OWN_ROOT);
      expect(lastText()).toBe("!x");
      expect(mentioned()).toBe(false);
    } finally { await bot.stop(); }
  });

  it("submits nothing for a bot reply under its own root", async () => {
    const { bot, submit, say } = await setup({ threadUnlock: true });
    try {
      await say("Bot follow-up", OWN_ROOT, { user: "U-otherbot", bot_id: "Bother" });
      expect(submit).not.toHaveBeenCalled();
    } finally { await bot.stop(); }
  });
});
