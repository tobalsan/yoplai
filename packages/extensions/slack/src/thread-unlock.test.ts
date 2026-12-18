import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentConfig, ExtensionContext } from "@mage/shared";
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
  vi.unstubAllGlobals();
  apps.length = 0;
  clearActiveBots();
  clearSlackContext();
});

async function setup(opts: { threadUnlock?: boolean; bound?: boolean } = {}) {
  const submit = vi.fn().mockResolvedValue({ status: "admitted", duplicate: false });
  const runAgent = vi.fn().mockResolvedValue({ payloads: [], meta: { sessionId: "fixture" } });
  const saveMediaFile = vi.fn(async (bytes: Uint8Array, mimeType: string, filename: string) => ({
    path: `/media/${filename}`, mimeType, filename, size: bytes.byteLength,
  }));
  setSlackContext({
    saveMediaFile, runAgent,
    getConfig: () => ({ agents: [orchard] }), subscribe: () => () => {}, logger: { error: vi.fn(), warn: vi.fn() },
    submitChannelInput: submit, isChannelBound: () => opts.bound === true,
  } as unknown as ExtensionContext);
  const bot = createSlackBot([orchard], { token: "test-bot", appToken: "test-app", channels: {
    [channelId]: { agent: orchard.id, requireMention: true, threadUnlock: opts.threadUnlock, threadPolicy: "never", users: ["U-morgan"] },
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
  const say = (text: string, thread: string | undefined, extra: Record<string, unknown> = {}) => {
    n += 1;
    return getMessageHandler(app)({
      message: { ts: `1795910500.${String(n).padStart(6, "0")}`, thread_ts: thread, channel: channelId, channel_type: "channel", user: "U-morgan", text, ...extra },
      client: app.client, body: { team_id: team, event_id: `Ev-${n}` },
    });
  };
  const mentioned = () => submit.mock.lastCall?.[0].mentioned;
  const lastText = () => submit.mock.lastCall?.[0].text;
  return { bot, submit, say, mentioned, lastText, saveMediaFile, runAgent };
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

const image = {
  id: "F-image", name: "screen.png", mimetype: "image/png", size: 3,
  url_private_download: "https://files.slack.test/screen.png",
};
const savedImage = { path: "/media/screen.png", mimeType: "image/png", filename: "screen.png", size: 3 };

function stubDownload() {
  const fetch = vi.fn(async () => new Response(new Uint8Array([1, 2, 3])));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

it("forwards a channel mention and its image to Durable", async () => {
  const fetch = stubDownload();
  const { bot, submit, say, saveMediaFile } = await setup();
  try {
    await say("<@Ubot> check this", undefined, { files: [image] });
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ text: "check this", attachments: [savedImage] }));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(saveMediaFile).toHaveBeenCalledWith(Buffer.from([1, 2, 3]), "image/png", "screen.png");
  } finally { await bot.stop(); }
});

const mentionTs = "1795910600.000000";

function deliverMention(app: MockSlackApp, delivery: "message" | "app_mention", files: Record<string, unknown>[]) {
  const event = { ts: mentionTs, channel: channelId, channel_type: "channel", user: "U-morgan", text: "<@Ubot> review", files };
  const envelope = { client: app.client, body: { team_id: team, event_id: `Ev-${delivery}` } };
  if (delivery === "message") return getMessageHandler(app)({ ...envelope, message: event });
  const handler = app.event.mock.calls.find(([type]) => type === "app_mention")?.[1];
  return handler({ ...envelope, event }) as Promise<void>;
}

it.each(["message", "app_mention", "concurrent"] as const)("shares one download across dual delivery (%s first)", async (order) => {
  const fetch = stubDownload();
  const { bot, submit, saveMediaFile } = await setup();
  const message = () => deliverMention(apps[0], "message", [image]);
  const mention = () => deliverMention(apps[0], "app_mention", [image]);
  try {
    if (order === "concurrent") await Promise.all([message(), mention()]);
    else if (order === "message") { await message(); await mention(); }
    else { await mention(); await message(); }
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(saveMediaFile).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(2);
    for (const [input] of submit.mock.calls) {
      expect(input).toMatchObject({
        requestId: "slack:T-orchard:C-planning:1795910600.000000", text: "review", attachments: [savedImage],
      });
    }
  } finally { await bot.stop(); }
});

it.each(["message", "app_mention"] as const)("reuses the attachment when %s falls back to legacy", async (delivery) => {
  const fetch = stubDownload();
  const { bot, submit, runAgent, saveMediaFile } = await setup();
  submit.mockResolvedValue({ status: "not_durable" });
  try {
    await deliverMention(apps[0], delivery, [image]);
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({ message: "review", attachments: [savedImage] }));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(saveMediaFile).toHaveBeenCalledTimes(1);
  } finally { await bot.stop(); }
});

it("forwards a group DM mention and its document to Durable", async () => {
  const fetch = stubDownload();
  const { bot, submit, say } = await setup();
  const document = { id: "F-pdf", name: "plan.pdf", mimetype: "application/pdf", size: 3, url_private: "https://files.slack.test/plan.pdf" };
  try {
    await say("<@Ubot> review the plan", undefined, { channel: "G-planning", channel_type: "mpim", files: [document] });
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      kind: "group", text: "review the plan", attachments: [{ path: "/media/plan.pdf", mimeType: "application/pdf", filename: "plan.pdf", size: 3 }],
    }));
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally { await bot.stop(); }
});

it.each([
  ["mention with no other text", "<@Ubot>", undefined, "<@Ubot>"],
  ["file-only unlocked reply", "", OWN_ROOT, ""],
  ["unlocked reply with text", "And this", OWN_ROOT, "And this"],
] as const)("forwards attachments on a %s", async (_scenario, text, thread, expectedText) => {
  stubDownload();
  const { bot, submit, say } = await setup({ threadUnlock: true });
  try {
    await say(text, thread, { files: [image] });
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ mentioned: true, text: expectedText, attachments: [savedImage] }));
  } finally { await bot.stop(); }
});

it.each([
  { scenario: "unmentioned channel", text: "Chatter" },
  { scenario: "unmentioned group DM", text: "Chatter", extra: { channel: "G-planning", channel_type: "mpim" } },
  { scenario: "room-bound channel", text: "<@Ubot> look", bound: true },
  { scenario: "externally shared channel", text: "<@Ubot> look", extra: { is_ext_shared_channel: true } },
  { scenario: "bang command", text: "<@Ubot> !new" },
  { scenario: "bot author", text: "<@Ubot> look", extra: { bot_id: "B-other" } },
])("skips attachment collection for $scenario", async ({ text, bound, extra }) => {
  const fetch = stubDownload();
  const { bot, submit, say, saveMediaFile } = await setup({ bound });
  try {
    await say(text, undefined, { ...extra, files: [image] });
    expect(fetch).not.toHaveBeenCalled();
    expect(saveMediaFile).not.toHaveBeenCalled();
    for (const [input] of submit.mock.calls) expect(input.attachments).toBeUndefined();
  } finally { await bot.stop(); }
});

it.each([
  [{ id: "F-bad", name: "script.exe", mimetype: "application/x-msdownload" }, "Unsupported file type application/x-msdownload"],
  [{ ...image, size: 26 * 1024 * 1024 }, "File exceeds the 25MB upload limit"],
] as const)("posts one threaded file error on dual delivery (%s)", async (file, reason) => {
  const fetch = stubDownload();
  const { bot, saveMediaFile } = await setup();
  const app = apps[0];
  try {
    await Promise.all([deliverMention(app, "app_mention", [file]), deliverMention(app, "message", [file])]);
    expect(fetch).not.toHaveBeenCalled();
    expect(saveMediaFile).not.toHaveBeenCalled();
    expect(app.client.chat.postMessage).toHaveBeenCalledTimes(1);
    expect(app.client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      channel: channelId, thread_ts: mentionTs, text: `Could not process ${file.name}: ${reason}`,
    }));
  } finally { await bot.stop(); }
});

it("forwards a marked preview after a download failure and still handles the next reply", async () => {
  const fetch = stubDownload();
  fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const { bot, submit, say, saveMediaFile } = await setup({ threadUnlock: true });
  const snippet = { id: "F-notes", name: "notes.txt", url_private: "https://files.slack.test/notes.txt", preview: "Inspect the north trellis." };
  try {
    await say("", OWN_ROOT, { files: [snippet] });
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      text: "", attachments: [],
      attachmentPreview: "Snippet: notes.txt (truncated preview; the full file could not be downloaded)\n```\nInspect the north trellis.\n```",
    }));
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      channel: channelId, thread_ts: OWN_ROOT, text: "Could not process notes.txt: Slack download failed with 503",
    }));
    await say("Try this too", OWN_ROOT, { files: [image] });
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ text: "Try this too", attachments: [savedImage] }));
    expect(saveMediaFile).toHaveBeenCalledTimes(1);
  } finally { await bot.stop(); }
});

it("retries collection after a transient failure posting a file error", async () => {
  const { bot, submit } = await setup();
  const app = apps[0];
  const invalid = { id: "F-bad", name: "script.exe", mimetype: "application/x-msdownload" };
  app.client.chat.postMessage.mockRejectedValueOnce(new Error("Slack unavailable"));
  try {
    await expect(deliverMention(app, "message", [invalid])).rejects.toThrow("Slack unavailable");
    await deliverMention(app, "app_mention", [invalid]);
    expect(app.client.chat.postMessage).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ text: "review", attachments: [] }));
  } finally { await bot.stop(); }
});
