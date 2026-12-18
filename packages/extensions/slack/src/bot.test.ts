import { getMessageHandler, type MockSlackApp } from "./test-fakes.js";
import { GatewayConfigSchema, type AgentConfig, type FileAttachment, type SlackComponentConfig } from "@mage/shared";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAllHistory, getHistory, recordMessage } from "./utils/history.js";
import { clearActiveBots, registerActiveBot } from "./bot-registry.js";
import { createSlackThreadSessionBindingStore } from "./thread-session-bindings.js";
import { setSlackProgressStore, SlackProgressStore } from "./progress-store.js";

const failureCases = [
    ["rate_limit", "en", "The AI service is temporarily rate-limited. Please try again in a few minutes."],
    ["quota", "en", "The AI service quota for this workspace is exhausted. Your administrator has been notified."],
    ["overloaded", "en", "The AI service is temporarily rate-limited. Please try again in a few minutes."],
    ["tool_deadline", "en", "Sorry, this request took too long and was stopped. Partial changes may exist. Please try again or ask me to continue."],
    ["max_run_time", "en", "Sorry, this request took too long and was stopped. Partial changes may exist. Please try again or ask me to continue."],
    ["idle_timeout", "en", "Sorry, this request took too long and was stopped. Partial changes may exist. Please try again or ask me to continue."],
    ["generic", "en", "Something went wrong, please try again."],
    ["rate_limit", "fr", "Le service IA est temporairement saturé. Merci de réessayer dans quelques minutes."],
    ["quota", "fr", "Le quota du service IA pour cet espace est épuisé. Votre administrateur a été prévenu."],
    ["overloaded", "fr", "Le service IA est temporairement saturé. Merci de réessayer dans quelques minutes."],
    ["tool_deadline", "fr", "Désolé, cette demande a pris trop de temps et a été interrompue. Des modifications partielles peuvent exister. Réessayez ou demandez-moi de continuer."],
    ["max_run_time", "fr", "Désolé, cette demande a pris trop de temps et a été interrompue. Des modifications partielles peuvent exister. Réessayez ou demandez-moi de continuer."],
    ["idle_timeout", "fr", "Désolé, cette demande a pris trop de temps et a été interrompue. Des modifications partielles peuvent exister. Réessayez ou demandez-moi de continuer."],
    ["generic", "fr", "Une erreur est survenue, merci de réessayer."],
] as const;

type MockStreamEvent = {
  type: "thinking" | "done" | "error" | "file_output";
  data?: string;
  fileId?: string;
  filename?: string;
  mimeType?: string;
  size?: number;
  agentId: string;
  sessionId: string;
  sessionKey?: string;
  source?: string;
};

type SlackCommandCallback = (args: {
  command: { channel_id: string; user_id: string; text?: string };
  ack: () => Promise<unknown>;
  respond: (message: unknown) => Promise<unknown>;
}) => Promise<void>;

type SlackEventCallback = (args: {
  event: Record<string, unknown>;
  body?: Record<string, unknown>;
  client: MockSlackApp["client"];
}) => Promise<void>;

const apps: MockSlackApp[] = [];
const receivers: Array<Record<string, unknown>> = [];
const streamHandlers = vi.hoisted(
  () => [] as Array<(event: MockStreamEvent) => void | Promise<void>>
);
const pairing = vi.hoisted(() => ({
  resolve: vi.fn(),
  issue: vi.fn(),
  registerClient: vi.fn(),
  list: vi.fn(),
  enabled: false,
  baseUrl: "https://mage.test",
}));
vi.mock("./pairing.js", () => ({
  SlackPairingError: class extends Error {},
  getSlackPairingService: () => pairing.enabled ? pairing : undefined,
}));
const multiUser = vi.hoisted(() => ({
  runtime: null as { db: object } | null,
  accessByUser: new Set<string>(),
}));
vi.mock("@mage/extension-multi-user", () => ({
  getMultiUserRuntime: () => multiUser.runtime,
  getEligibleAccount: (_db: unknown, id: string) => ({ id, email: `${id}@example.test`, role: "user" }),
  hasAgentAccess: async (auth: { user: { id: string } }) => multiUser.accessByUser.has(auth.user.id),
}));
const mockLoggerWarn = vi.hoisted(() => vi.fn());

vi.mock("@slack/bolt", async () => (await import("./test-fakes.js")).fakeSlackBolt(apps, receivers));

const mockRunAgent = vi.fn();
const mockGetActiveRun = vi.fn();
let activeRunLookupAvailable = true;
const mockGetSessionEntry = vi.fn();
const mockEnsureSession = vi.fn();
const mockHasSession = vi.fn();
const mockResetSession = vi.fn();
const mockClearSessionEntry = vi.fn();
const mockDeleteSession = vi.fn();
const mockInvalidateHistoryCache = vi.fn();
const mockSaveMediaFile = vi.fn();
const mockReadMediaFile = vi.fn();
let dataDir = "";

vi.mock("./context.js", () => ({
  getSlackContext: vi.fn(() => ({
    getConfig: () => ({}),
    logger: { error: vi.fn(), warn: mockLoggerWarn },
    runAgent: mockRunAgent,
    getActiveRun: activeRunLookupAvailable ? mockGetActiveRun : undefined,
    resolveSessionId: mockGetSessionEntry,
    credentialConnect: {},
    saveMediaFile: mockSaveMediaFile,
    readMediaFile: mockReadMediaFile,
    getDataDir: () => dataDir,
    getSessionEntry: mockGetSessionEntry,
    ensureSession: mockEnsureSession,
    hasSession: mockHasSession,
    resetSession: mockResetSession,
    clearSessionEntry: mockClearSessionEntry,
    deleteSession: mockDeleteSession,
    invalidateHistoryCache: mockInvalidateHistoryCache,
    subscribe: (_event: string, handler: (payload: unknown) => void) => {
      const wrapped = (event: MockStreamEvent) => handler(event);
      streamHandlers.push(wrapped);
      return () => {
        const index = streamHandlers.indexOf(wrapped);
        if (index >= 0) streamHandlers.splice(index, 1);
      };
    },
  })),
  getSlackContextIfInitialized: vi.fn(() => ({
    getConfig: () => ({}),
    getDataDir: () => dataDir,
    getSessionEntry: mockGetSessionEntry,
  })),
}));

const agent: AgentConfig = {
  id: "main",
  name: "Main",
  workspace: "~/main",
  model: { provider: "anthropic", model: "claude" },
  queueMode: "queue",
};

const config: SlackComponentConfig = {
  token: "xoxb-test",
  appToken: "xapp-test",
  channels: {
    C1: {
      agent: "main",
      requireMention: false,
      reactionNotifications: "all",
    },
  },
  dm: { enabled: true, agent: "main" },
};

function useDiskMediaStorage(): void {
  mockSaveMediaFile.mockImplementation(
    async (data: Uint8Array, mimeType: string, filename = "file") => {
      const filePath = path.join(dataDir, filename);
      await fs.writeFile(filePath, data);
      return { path: filePath, mimeType, filename, size: data.byteLength };
    }
  );
}

function getEventHandler(
  app: MockSlackApp,
  name: "reaction_added" | "reaction_removed" | "app_mention"
): SlackEventCallback {
  const call = app.event.mock.calls.find(([eventName]) => eventName === name);
  return call?.[1] as SlackEventCallback;
}

function getCommandHandler(
  app: MockSlackApp,
  name: "/new" | "/stop" | "/help" | "/ping"
): SlackCommandCallback {
  const call = app.command.mock.calls.find(
    ([commandName]) => commandName === name
  );
  return call?.[1] as SlackCommandCallback;
}

describe("createSlackBot", () => {
  async function sendFiles(files: unknown[], text = ""): Promise<void> {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();
    await getMessageHandler(apps[0])({
      message: { ts: "1.1", thread_ts: "1.0", text, channel: "C1", user: "U1", channel_type: "channel", files },
      client: apps[0].client,
    });
  }

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "mage-slack-notes-"));
    apps.length = 0;
    receivers.length = 0;
    streamHandlers.length = 0;
    vi.clearAllMocks();
    pairing.enabled = false;
    clearAllHistory();
    mockGetSessionEntry.mockResolvedValue(undefined);
    activeRunLookupAvailable = true;
    mockGetActiveRun.mockResolvedValue(undefined);
    mockEnsureSession.mockResolvedValue({ sessionId: "session", updatedAt: 1 });
    mockHasSession.mockResolvedValue(true);
    mockResetSession.mockResolvedValue(undefined);
    mockClearSessionEntry.mockResolvedValue({
      sessionId: "session",
      updatedAt: 1,
      createdAt: 1,
    });
    mockDeleteSession.mockReturnValue(undefined);
    mockInvalidateHistoryCache.mockResolvedValue(undefined);
    mockSaveMediaFile.mockImplementation(
      async (data: Uint8Array, mimeType: string, filename?: string) => ({
        path: `/media/inbound/${filename ?? "file"}`,
        mimeType,
        filename,
        size: data.byteLength,
      })
    );
    mockReadMediaFile.mockResolvedValue({
      data: Buffer.from([4, 5, 6]),
      filename: "summary.pdf",
      mimeType: "application/pdf",
      size: 3,
    });
    mockRunAgent.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: { durationMs: 1, sessionId: "session" },
    });
    vi.unstubAllGlobals();
  });

  afterEach(async () => {
    clearActiveBots();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  it.each([
    { name: "default", groupDm: undefined, expected: "main" },
    { name: "selected", groupDm: { agent: "support" }, expected: "support" },
    { name: "unknown agent", groupDm: { agent: "missing" }, expected: undefined },
    { name: "disabled", groupDm: false as const, expected: undefined },
  ])("routes component group DMs with $name policy", async ({ groupDm, expected }) => {
    const { createSlackBot } = await import("./bot.js");
    const support = { ...agent, id: "support", name: "Support" };
    const bot = createSlackBot([agent, support], {
      ...config, channels: { G234: { agent: "support", users: ["U456"] } }, groupDm,
    })!;
    await bot.start();
    try {
      const app = apps[0];
      await getMessageHandler(app)({
        message: { ts: "1.1", text: "<@Ubot> hello", user: "U123", channel: "G234", channel_type: "mpim" },
        client: app.client,
      });
      if (expected) {
        expect(mockRunAgent).toHaveBeenCalledWith(expect.objectContaining({ agentId: expected }));
      } else {
        expect(mockRunAgent).not.toHaveBeenCalled();
      }
    } finally {
      await bot.stop();
    }
  });

  it("creates a Bolt Socket Mode app and registers handlers", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);

    expect(bot).not.toBeNull();
    expect(apps[0].config).toEqual({
      token: "xoxb-test",
      receiver: receivers[0],
    });
    expect(receivers[0]?.config).toEqual({
      appToken: "xapp-test",
      clientPingTimeout: 20000,
    });
    expect(apps[0].message).toHaveBeenCalledOnce();
    expect(apps[0].event).toHaveBeenCalledWith(
      "app_mention",
      expect.any(Function)
    );
    expect(apps[0].event).toHaveBeenCalledWith(
      "reaction_added",
      expect.any(Function)
    );
    expect(apps[0].event).toHaveBeenCalledWith(
      "reaction_removed",
      expect.any(Function)
    );
    expect(apps[0].command).toHaveBeenCalledTimes(4);
    expect(apps[0].command).toHaveBeenCalledWith("/stop", expect.any(Function));
    expect(apps[0].command).not.toHaveBeenCalledWith(
      "/abort",
      expect.any(Function)
    );
  });

  it("injects proactive DM notes once for user and IM-channel sends only", async () => {
    const { slackAgentTools } = await import("./agent-tools.js");
    const { createSlackBot } = await import("./bot.js");
    createSlackBot([agent], config);
    registerActiveBot("main", {
      agentId: "main",
      app: { client: apps[0].client },
      start: vi.fn(),
      stop: vi.fn(),
    } as never);
    const sendMessage = slackAgentTools().find(
      (tool) => tool.name === "slack.send_message"
    );
    if (!sendMessage) throw new Error("missing slack.send_message");

    await sendMessage.execute(
      { channel: "U1", text: "I sent the rollout details." },
      { agent, config: { extensions: { slack: config } } as never }
    );
    await sendMessage.execute(
      { channel: "D1", text: "I also sent the timeline." },
      { agent, config: { extensions: { slack: config } } as never }
    );
    await sendMessage.execute(
      { channel: "C1", text: "Channel-only update." },
      { agent, config: { extensions: { slack: config } } as never }
    );

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        thread_ts: "1.0",
        text: "What did you send in this thread?",
        channel: "D1",
        user: "U1",
        channel_type: "im",
      },
      client: apps[0].client,
    });
    expect(mockRunAgent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          blocks: expect.not.arrayContaining([
            expect.objectContaining({ type: "proactive_dm_notes" }),
          ]),
        }),
      })
    );

    await messageHandler({
      message: {
        ts: "1.2",
        text: "What did you send?",
        channel: "D1",
        user: "U1",
        channel_type: "im",
      },
      client: apps[0].client,
    });

    expect(mockRunAgent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          blocks: expect.arrayContaining([
            expect.objectContaining({
              type: "metadata",
              conversationType: "direct_message",
              conversationId: "D1",
            }),
            {
              type: "proactive_dm_notes",
              notes: [
                "I sent the rollout details.",
                "I also sent the timeline.",
              ],
            },
          ]),
        }),
      })
    );

    await messageHandler({
      message: {
        ts: "1.3",
        text: "And now?",
        channel: "D1",
        user: "U1",
        channel_type: "im",
      },
      client: apps[0].client,
    });
    expect(mockRunAgent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          blocks: expect.not.arrayContaining([
            expect.objectContaining({ type: "proactive_dm_notes" }),
          ]),
        }),
      })
    );
  });

  it("starts and stops the Bolt app", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();
    await bot?.stop();

    expect(apps[0].client.auth.test).toHaveBeenCalledOnce();
    expect(apps[0].start).toHaveBeenCalledOnce();
    expect(apps[0].stop).toHaveBeenCalledOnce();
  });

  it("logs progress recovery failures at startup and on the interval without stopping the bot", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config)!;
    const store = new SlackProgressStore(dataDir);
    const failure = new Error("progress read failed");
    const recover = vi.spyOn(store, "recoverTimedOut").mockRejectedValue(failure);
    const logError = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();
    setSlackProgressStore(store);
    try {
      await bot.start();
      expect(recover).toHaveBeenCalledOnce();
      expect(logError).toHaveBeenCalledWith(expect.stringContaining("Progress recovery error:"), failure);
      expect(streamHandlers.length).toBeGreaterThan(0);

      await vi.advanceTimersByTimeAsync(60_000);

      expect(recover).toHaveBeenCalledTimes(2);
      expect(logError).toHaveBeenCalledTimes(2);
      expect(logError).toHaveBeenLastCalledWith(expect.stringContaining("Progress recovery error:"), failure);
      expect(apps[0].stop).not.toHaveBeenCalled();
    } finally {
      await bot.stop();
      setSlackProgressStore(undefined);
      vi.useRealTimers();
      logError.mockRestore();
    }
  });

  it("offers a paired requester's DM after startup has learned the Slack workspace", async () => {
    const { createSlackBot } = await import("./bot.js");
    const { getSlackDeliveryOffer } = await import("./agent-tools.js");
    const bot = createSlackBot([agent], config)!;
    pairing.enabled = true;
    pairing.list.mockReturnValue([{ workspaceId: "T-known", slackUserId: "U-paired", pairedAt: 1 }]);
    apps[0].client.auth.test.mockResolvedValue({ user_id: "Ubot", team_id: "T-known" });
    await bot.start();
    registerActiveBot(agent.id, bot);
    try {
      const gateway = GatewayConfigSchema.parse({ version: 2, agents: [], extensions: {} });
      expect(await getSlackDeliveryOffer(agent, gateway, "requester")).toEqual({ label: "Slack", channel: true, dm: { user: "U-paired" } });
    } finally {
      await bot.stop();
    }
  });

  it("does not subscribe to broadcasts when Socket Mode startup fails", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    apps[0].start.mockRejectedValueOnce(new Error("connection failed"));

    await expect(bot?.start()).rejects.toThrow("connection failed");

    expect(streamHandlers).toHaveLength(0);
  });

  it("refuses a guest mention with one lookup and warning across both deliveries", async () => {
    const { createSlackBot } = await import("./bot.js");
    pairing.enabled = true;
    const bot = createSlackBot([agent], config)!;
    const app = apps[0];
    app.client.users.info.mockResolvedValue({ user: { team_id: "T1", is_restricted: true } });
    await bot.start();
    try {
      const event = { ts: "1.1", channel: "C1", channel_type: "channel", user: "UGUEST", text: "<@Ubot> hello" };
      const body = { team_id: "T1", event_id: "Ev1" };
      await Promise.all([
        getMessageHandler(app)({ message: event, client: app.client, body }),
        getEventHandler(app, "app_mention")({ event, client: app.client, body }),
      ]);
      expect(mockRunAgent).not.toHaveBeenCalled();
      expect(app.client.chat.postMessage).not.toHaveBeenCalled();
      expect(app.client.users.info.mock.calls).toEqual([[{ user: "UGUEST" }]]);
      expect(mockLoggerWarn.mock.calls).toEqual([[
        expect.stringContaining("[slack"),
        { user: "UGUEST", reason: "guest" },
      ]]);
    } finally {
      await bot.stop();
    }
  });

  it("refuses an external sender's slash command with an ephemeral response", async () => {
    const { createSlackBot } = await import("./bot.js");
    pairing.enabled = true;
    const bot = createSlackBot([agent], config)!;
    const app = apps[0];
    app.client.users.info.mockResolvedValue({ user: { team_id: "T2" } });
    await bot.start();
    try {
      const ack = vi.fn();
      const respond = vi.fn();
      await getCommandHandler(app, "/new")({ command: { channel_id: "D1", user_id: "U2" }, ack, respond });
      expect(ack).toHaveBeenCalledOnce();
      expect(mockClearSessionEntry).not.toHaveBeenCalled();
      expect(respond).toHaveBeenCalledWith({ text: "This Slack account cannot use this app.", response_type: "ephemeral" });
    } finally {
      await bot.stop();
    }
  });

  it.each(["reaction_added", "reaction_removed"] as const)("ignores %s from a shared channel", async (name) => {
    const { createSlackBot } = await import("./bot.js");
    pairing.enabled = true;
    const bot = createSlackBot([agent], config)!;
    const app = apps[0];
    await bot.start();
    try {
      await getEventHandler(app, name)({
        event: { reaction: "eyes", user: "U1", item: { type: "message", channel: "C1", ts: "1.1" } },
        body: { team_id: "T1", is_ext_shared_channel: true },
        client: app.client,
      });
      expect(mockRunAgent).not.toHaveBeenCalled();
      expect(app.client.users.info).not.toHaveBeenCalled();
    } finally {
      await bot.stop();
    }
  });

  it.each([
    { profile: { is_ultra_restricted: true }, reason: "guest" },
    { profile: { is_stranger: true }, reason: "external" },
    { profile: { team_id: "T2" }, reason: "external" },
    { profile: undefined, reason: "lookup_failed" },
  ])("ignores bang commands from a sender refused as $reason", async ({ profile, reason }) => {
    const { createSlackBot } = await import("./bot.js");
    pairing.enabled = true;
    const bot = createSlackBot([agent], config)!;
    const app = apps[0];
    if (profile) app.client.users.info.mockResolvedValue({ user: { team_id: "T1", ...profile } });
    else app.client.users.info.mockRejectedValue(new Error("Slack unavailable"));
    await bot.start();
    try {
      await getMessageHandler(app)({
        message: { ts: "1.1", channel: "D1", channel_type: "im", user: "U1", text: "!pair" },
        body: { team_id: "T1" },
        client: app.client,
      });
      expect(pairing.issue).not.toHaveBeenCalled();
      expect(app.client.chat.postEphemeral).not.toHaveBeenCalled();
      expect(mockRunAgent).not.toHaveBeenCalled();
      expect(mockLoggerWarn).toHaveBeenCalledWith(expect.stringContaining("[slack"), { user: "U1", reason });
    } finally {
      await bot.stop();
    }
  });

  it("fails closed when the workspace is unknown and admits a later verified sender", async () => {
    const { createSlackBot } = await import("./bot.js");
    pairing.enabled = true;
    pairing.resolve.mockReturnValue(undefined);
    const bot = createSlackBot([agent], config)!;
    const app = apps[0];
    app.client.auth.test.mockResolvedValue({ user_id: "Ubot" });
    await bot.start();
    const send = (ts: string) => getMessageHandler(app)({
      message: { ts, channel: "D1", channel_type: "im", user: "U1", text: "Hello" },
      client: app.client,
    });
    try {
      await send("1.1");
      expect(mockRunAgent).not.toHaveBeenCalled();
      expect(app.client.users.info).not.toHaveBeenCalled();
      expect(mockLoggerWarn).toHaveBeenCalledWith(expect.stringContaining("[slack"), { user: "U1", reason: "lookup_failed" });

      app.client.auth.test.mockResolvedValue({ user_id: "Ubot", team_id: "T1" });
      await send("1.2");
      expect(mockRunAgent).toHaveBeenCalledOnce();
    } finally {
      await bot.stop();
    }
  });

  it("times out a stalled sender lookup while another sender can proceed", async () => {
    const { createSlackBot } = await import("./bot.js");
    pairing.enabled = true;
    pairing.resolve.mockReturnValue(undefined);
    const bot = createSlackBot([agent], config)!;
    const app = apps[0];
    app.client.users.info.mockImplementationOnce(() => new Promise(() => {}));
    await bot.start();
    const reset = (user: string, channel: string, ts: string) => getMessageHandler(app)({
      message: { ts, channel, channel_type: "im", user, text: "!new" },
      client: app.client,
    });
    try {
      const stalled = reset("U1", "D1", "1.1");
      await reset("U2", "D2", "1.2");
      expect(mockClearSessionEntry.mock.calls).toEqual([["main", "slack:D2", undefined]]);
      await stalled;
      expect(mockClearSessionEntry).toHaveBeenCalledOnce();
      expect(mockLoggerWarn).toHaveBeenCalledWith(expect.stringContaining("[slack"), { user: "U1", reason: "lookup_failed" });
      await reset("U1", "D1", "1.3");
      expect(mockClearSessionEntry).toHaveBeenLastCalledWith("main", "slack:D1", undefined);
    } finally {
      await bot.stop();
    }
  }, 10_000);

  it("ignores a legacy message from an externally shared channel", async () => {
    const { createSlackBot } = await import("./bot.js");
    pairing.enabled = true;
    const bot = createSlackBot([agent], config)!;
    const app = apps[0];
    await bot.start();
    try {
      await getMessageHandler(app)({
        message: { ts: "1.1", channel: "C1", channel_type: "channel", user: "U1", text: "Hello" },
        body: { team_id: "T1", is_ext_shared_channel: true },
        client: app.client,
      });
      expect(mockRunAgent).not.toHaveBeenCalled();
      expect(app.client.users.info).not.toHaveBeenCalled();
    } finally {
      await bot.stop();
    }
  });

  it("uses main and only looks up the display name for a single-user DM", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config)!;
    const app = apps[0];
    app.client.users.info.mockResolvedValue({ user: { team_id: "T1", is_restricted: true } });
    await bot.start();
    try {
      await getMessageHandler(app)({
        message: { ts: "1.1", channel: "D1", channel_type: "im", user: "U1", text: "Hello" },
        client: app.client,
      });
      expect(mockRunAgent).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: "main" }));
      expect(app.client.users.info.mock.calls).toEqual([[{ user: "U1" }]]);
    } finally {
      await bot.stop();
    }
  });

  it("keeps each unpaired legacy DM and its session controls separate", async () => {
    const { createSlackBot } = await import("./bot.js");
    pairing.enabled = true;
    pairing.resolve.mockImplementation((_workspace: string, user: string) => user === "U3" ? "alice" : undefined);
    const bot = createSlackBot([agent], { ...config, dm: { ...config.dm!, reactionNotifications: "all" } })!;
    const app = apps[0];
    await bot.start();
    const send = (channel: string, user: string, text: string, ts: string) => getMessageHandler(app)({
      message: { ts, channel, channel_type: "im", user, text },
      client: app.client,
      body: { team_id: "T1" },
    });
    try {
      await send("D1", "U1", "Hello", "1.1");
      await send("D2", "U2", "Hello", "1.2");
      await send("D3", "U3", "Hello", "1.3");
      await getEventHandler(app, "reaction_added")({
        event: { reaction: "eyes", user: "U1", item: { type: "message", channel: "D1", ts: "1.1" } },
        body: { team_id: "T1" },
        client: app.client,
      });
      expect(mockRunAgent.mock.calls.map(([run]) => [run.sessionKey, run.userId])).toEqual([
        ["slack:D1", undefined], ["slack:D2", undefined], ["main", "alice"], ["slack:D1", undefined],
      ]);

      await send("D1", "U1", "!new", "2.1");
      const command = { channel_id: "D2", user_id: "U2" };
      const ack = vi.fn();
      const respond = vi.fn();
      await getCommandHandler(app, "/new")({ command, ack, respond });
      expect(mockClearSessionEntry.mock.calls).toEqual([
        ["main", "slack:D1", undefined], ["main", "slack:D2", undefined],
      ]);

      await send("D1", "U1", "!stop", "2.2");
      await getCommandHandler(app, "/stop")({ command, ack, respond });
      expect(mockRunAgent.mock.calls.slice(-2).map(([run]) => [run.sessionKey, run.message])).toEqual([
        ["slack:D1", "/stop"], ["slack:D2", "/stop"],
      ]);
    } finally {
      await bot.stop();
    }
  });

  it("resolves each sender independently in one shared thread, including unpaired senders", async () => {
    const { createSlackBot } = await import("./bot.js");
    pairing.enabled = true;
    pairing.resolve.mockImplementation((_workspace: string, user: string) =>
      user === "UA" ? "alice" : user === "UB" ? "bob" : undefined
    );
    const bot = createSlackBot([agent], { ...config, channels: { C1: { agent: "main" } } });
    apps[0].client.auth.test.mockResolvedValue({ user_id: "Ubot", team_id: "T1" });
    await bot?.start();
    const handler = getMessageHandler(apps[0]);
    for (const [index, user] of ["UA", "UB", "UC", "UA"].entries()) {
      await handler({
        message: { ts: `${index + 2}.1`, thread_ts: "1.1", channel: "C1", channel_type: "channel", user, text: "<@Ubot> do work" },
        client: apps[0].client,
      });
    }
    expect(mockRunAgent.mock.calls.map(([request]) => request.userId)).toEqual(["alice", "bob", undefined, "alice"]);
    expect(mockRunAgent.mock.calls.map(([request]) =>
      request.context.blocks.some((block: { type: string }) => block.type === "sender_identity")
    )).toEqual([false, false, true, false]);
    expect(pairing.resolve.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      ["T1", "UA"], ["T1", "UB"], ["T1", "UC"], ["T1", "UA"],
    ]);
    await bot?.stop();
  });

  it("issues !pair privately for the requesting Slack identity without running the agent", async () => {
    const { createSlackBot } = await import("./bot.js");
    pairing.enabled = true;
    pairing.issue.mockResolvedValue("https://mage.test/api/slack/pair/test-link");
    const bot = createSlackBot([agent], config);
    apps[0].client.auth.test.mockResolvedValue({ user_id: "Ubot", team_id: "T1" });
    await bot?.start();
    await getMessageHandler(apps[0])({
      message: { ts: "1.1", channel: "C1", user: "UA", text: "!pair", channel_type: "channel" },
      client: apps[0].client,
    });
    expect(pairing.issue).toHaveBeenCalledWith("T1", "UA", apps[0].client);
    expect(apps[0].client.chat.postEphemeral).toHaveBeenCalledWith(expect.objectContaining({ user: "UA", text: expect.stringContaining("https://mage.test/api/slack/pair/test-link") }));
    expect(mockRunAgent).not.toHaveBeenCalled();
    await bot?.stop();
  });

  it("lets slack.pair link the run's trusted sender via a reply placeholder and ignores invented args", async () => {
    const { createSlackBot } = await import("./bot.js");
    const { slackAgentTools } = await import("./agent-tools.js");
    const pairTool = slackAgentTools().find((t) => t.name === "slack.pair")!;
    pairing.enabled = true;
    pairing.resolve.mockReturnValue(undefined);
    pairing.issue.mockResolvedValue("https://mage.test/api/slack/pair/agent-link");
    mockGetSessionEntry.mockResolvedValue({ sessionId: "s1" });
    mockEnsureSession.mockResolvedValue({ sessionId: "s1", updatedAt: 1 });
    let toolResult: unknown;
    mockRunAgent.mockImplementationOnce(async () => {
      toolResult = await pairTool.execute({ channel: "UOTHER" }, { agent, config: {} as never, sessionId: "s1" });
      return { payloads: [{ text: "Open <slack-pair-link> to link." }], meta: { durationMs: 1, sessionId: "s1" } };
    });
    const bot = createSlackBot([agent], { ...config, channels: { C1: { agent: "main" } } });
    apps[0].client.auth.test.mockResolvedValue({ user_id: "Ubot", team_id: "T1" });
    await bot?.start();
    await getMessageHandler(apps[0])({
      message: { ts: "1.1", channel: "C1", user: "UC", text: "<@Ubot> check my email", channel_type: "channel" },
      client: apps[0].client,
    });
    expect(pairing.issue).toHaveBeenCalledWith("T1", "UC", apps[0].client);
    expect(toolResult).toMatchObject({ ok: true, link: "<slack-pair-link>" });
    expect(JSON.stringify(toolResult)).not.toContain("agent-link");
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringContaining("Open https://mage.test/api/slack/pair/agent-link to link."),
    }));
    expect(apps[0].client.chat.postEphemeral).not.toHaveBeenCalled();
    expect(await pairTool.execute({}, { agent, config: {} as never, sessionId: "s1" })).toMatchObject({ ok: false });
    await bot?.stop();
  });

  it.each([true, false])("substitutes or appends a credential tool link in the originating Slack reply (placeholder %s)", async (includePlaceholder) => {
    const { createSlackBot } = await import("./bot.js");
    const { createCredentialConnectLink, clearCredentialConnectRequests } = await import("./credential-connect.js");
    pairing.enabled = true;
    pairing.resolve.mockReturnValue(undefined);
    pairing.issue.mockResolvedValue("https://mage.test/api/slack/pair/agent-link");
    mockGetSessionEntry.mockResolvedValue({ sessionId: "s1" });
    mockEnsureSession.mockResolvedValue({ sessionId: "s1", updatedAt: 1 });
    mockRunAgent.mockImplementationOnce(async () => {
      const result = await createCredentialConnectLink({ agent, config: {} as never, sessionId: "s1" }, { kind: "oauth", provider: "google" });
      expect(result).toBe("<slack-pair-link>");
      return { payloads: [{ text: includePlaceholder ? "Connect <slack-pair-link>" : "Please connect your account." }], meta: { durationMs: 1, sessionId: "s1" } };
    });
    const bot = createSlackBot([agent], config);
    apps[0].client.auth.test.mockResolvedValue({ user_id: "Ubot", team_id: "T1" });
    await bot?.start();
    await getMessageHandler(apps[0])({ message: { ts: "1.1", channel: "C1", user: "UC", text: "send email", channel_type: "channel" }, client: apps[0].client });
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringMatching(/https:\/\/mage.test\/api\/slack\/connect\/[A-Za-z0-9_-]{43}/) }));
    expect(pairing.issue).toHaveBeenCalledWith("T1", "UC", apps[0].client);
    clearCredentialConnectRequests();
    await bot?.stop();
  });

  it("records history only after messages pass gating", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], {
      ...config,
      channels: { C1: { agent: "main" } },
    });
    await bot?.start();

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        text: "hello without mention",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
      },
      client: apps[0].client,
    });

    expect(getHistory("C1", 10)).toEqual([]);
    expect(mockRunAgent).not.toHaveBeenCalled();

    await messageHandler({
      message: {
        ts: "2.2",
        text: "<@Ubot> hello",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
      },
      client: apps[0].client,
    });

    expect(getHistory("C1", 10)).toEqual([
      expect.objectContaining({ author: "U1", content: "<@Ubot> hello" }),
    ]);
    expect(mockRunAgent).toHaveBeenCalledOnce();
  });

  it.each([
    [undefined, 1],
    [true, 2],
  ])("thread unlock follows threadUnlock=%s", async (threadUnlock, runs) => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], {
      ...config,
      channels: { C1: { agent: "main", threadUnlock } },
    });
    await bot?.start();

    const messageHandler = getMessageHandler(apps[0]);
    for (const [ts, text] of [
      ["1.0", "<@Ubot> start"],
      ["1.1", "follow-up without mention"],
    ]) {
      await messageHandler({
        message: { ts, thread_ts: "1.0", text, channel: "C1", user: "U1", channel_type: "channel" },
        client: apps[0].client,
      });
    }

    expect(mockRunAgent).toHaveBeenCalledTimes(runs);
    await bot?.stop();
  });

  it("top-level threadUnlock unlocks thread for channel without per-channel flag", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], {
      ...config,
      threadUnlock: true,
      channels: { C1: { agent: "main" } },
    });
    await bot?.start();

    const messageHandler = getMessageHandler(apps[0]);
    for (const [ts, text] of [
      ["1.0", "<@Ubot> start"],
      ["1.1", "follow-up without mention"],
    ]) {
      await messageHandler({
        message: {
          ts,
          thread_ts: "1.0",
          text,
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });
    }

    expect(mockRunAgent).toHaveBeenCalledTimes(2);
    await bot?.stop();
  });

  it("per-channel threadUnlock: false overrides top-level threadUnlock: true", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], {
      ...config,
      threadUnlock: true,
      channels: { C1: { agent: "main", threadUnlock: false } },
    });
    await bot?.start();

    const messageHandler = getMessageHandler(apps[0]);
    for (const [ts, text] of [
      ["1.0", "<@Ubot> start"],
      ["1.1", "follow-up without mention"],
    ]) {
      await messageHandler({
        message: {
          ts,
          thread_ts: "1.0",
          text,
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });
    }

    expect(mockRunAgent).toHaveBeenCalledTimes(1);
    await bot?.stop();
  });

  it("converts direct replies to Slack mrkdwn", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();
    mockRunAgent.mockResolvedValueOnce({
      payloads: [{ text: "**ok** [docs](https://example.com)" }],
      meta: { durationMs: 1, sessionId: "session" },
    });

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        text: "hello",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
      },
      client: apps[0].client,
    });

    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "*ok* <https://example.com|docs>",
      })
    );
  });

  it("resumes a bound thread session and delivers its reply once", async () => {
    const store = createSlackThreadSessionBindingStore(dataDir);
    store.setBinding({
      channelId: "C1",
      threadTs: "1.0",
      sessionId: "bound-session",
      agentId: "main",
    });
    store.close();
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], {
      ...config,
      channels: { C1: { agent: "main" } },
    });
    await bot?.start();

    await getMessageHandler(apps[0])({
      message: {
        ts: "1.1",
        thread_ts: "1.0",
        text: "follow up",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
      },
      client: apps[0].client,
    });

    expect(mockRunAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "bound-session",
        sessionKey: "slack:C1:1.0",
        background: true,
      })
    );
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledTimes(1);
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ thread_ts: "1.0", text: "ok" })
    );
  });

  it("carries Slack channel/thread/event identity for a threaded follow-up message", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();

    await getMessageHandler(apps[0])({
      message: {
        ts: "1.1",
        thread_ts: "1.0",
        text: "follow up",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
      },
      client: apps[0].client,
    });

    expect(mockRunAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        slackDelivery: { channel: "C1", threadTs: "1.0", eventId: "1.1" },
        origin: { sink: "slack", destination: { channel: "C1:1.0" } },
      })
    );
  });

  it.each(["always", "follow", "never"] as const)("keys opener and replies under threadPolicy %s", async (threadPolicy) => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], { ...config, channels: { C1: { agent: "main", requireMention: false, threadPolicy } } });
    await bot?.start();
    const handler = getMessageHandler(apps[0]);
    await handler({ message: { ts: "3.0", text: "open", channel: "C1", user: "U1", channel_type: "channel" }, client: apps[0].client });
    await handler({ message: { ts: "3.1", thread_ts: "3.0", text: "reply", channel: "C1", user: "U1", channel_type: "channel" }, client: apps[0].client });
    expect(mockRunAgent.mock.calls.map(([params]) => params.sessionKey)).toEqual([threadPolicy === "always" ? "slack:C1:3.0" : "slack:C1", "slack:C1:3.0"]);
  });

  it.each(["always", "follow", "never"] as const)("honors explicit binding owner under threadPolicy %s", async (threadPolicy) => {
    const store = createSlackThreadSessionBindingStore(dataDir);
    store.setBinding({ channelId: "C1", threadTs: "4.0", sessionId: "scheduled", agentId: "main", owner: "scheduler-owner", source: "agent" });
    store.close();
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], { ...config, channels: { C1: { agent: "main", threadPolicy } } });
    await bot?.start();
    await getMessageHandler(apps[0])({ message: { ts: "4.1", thread_ts: "4.0", text: "no mention needed", channel: "C1", user: "U1", channel_type: "channel" }, client: apps[0].client });
    expect(mockRunAgent).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "scheduled", sessionOwnerId: "scheduler-owner", userId: undefined }));
  });

  it.each([null, "opener"])("!stop resolves a bound session in owner %s's store", async (owner) => {
    const store = createSlackThreadSessionBindingStore(dataDir);
    store.setBinding({ channelId: "C1", threadTs: "4.0", sessionId: "bound", agentId: "main", owner, source: "inbound" });
    store.close();
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();
    await getMessageHandler(apps[0])({ message: { ts: "4.1", thread_ts: "4.0", text: "!stop", channel: "C1", user: "U1", channel_type: "channel" }, client: apps[0].client });
    expect(mockRunAgent).toHaveBeenCalledWith(expect.objectContaining({ message: "/stop", sessionId: "bound", sessionOwnerId: owner, userId: undefined }));
  });

  it("keeps bound replies in their thread when thread policy is never", async () => {
    const store = createSlackThreadSessionBindingStore(dataDir);
    store.setBinding({
      channelId: "C1",
      threadTs: "1.0",
      sessionId: "bound-session",
      agentId: "main",
    });
    store.close();
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], {
      ...config,
      channels: { C1: { agent: "main", threadPolicy: "never" } },
    });
    await bot?.start();

    await getMessageHandler(apps[0])({
      message: {
        ts: "1.1",
        thread_ts: "1.0",
        text: "follow up",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
      },
      client: apps[0].client,
    });

    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ thread_ts: "1.0" })
    );
  });

  it("repairs an unavailable binding before running and retains its owner", async () => {
    const store = createSlackThreadSessionBindingStore(dataDir);
    store.setBinding({ channelId: "C1", threadTs: "1.0", sessionId: "missing-session", agentId: "main", owner: "opener" });
    store.close();
    mockHasSession.mockResolvedValue(false);
    mockEnsureSession.mockResolvedValue({ sessionId: "new-session", updatedAt: 1 });
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], { ...config, channels: { C1: { agent: "main", threadPolicy: "never" } } });
    await bot?.start();
    await getMessageHandler(apps[0])({ message: { ts: "1.1", thread_ts: "1.0", text: "follow up", channel: "C1", user: "U1", channel_type: "channel" }, client: apps[0].client });
    expect(mockResetSession).toHaveBeenCalledWith("main", "missing-session", "opener");
    expect(mockEnsureSession).toHaveBeenCalledWith("main", "slack:C1:1.0", "opener");
    expect(mockRunAgent).toHaveBeenCalledOnce();
    expect(mockRunAgent).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "new-session", sessionOwnerId: "opener" }));
    const repaired = createSlackThreadSessionBindingStore(dataDir);
    expect(repaired.getBinding("C1", "1.0", "main")).toMatchObject({ sessionId: "new-session", owner: "opener", source: "agent" });
    repaired.close();
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({ thread_ts: "1.0", text: "ok" }));
  });

  it("does not auto-deliver after slack.send_message posts to the bound thread", async () => {
    const store = createSlackThreadSessionBindingStore(dataDir);
    store.setBinding({
      channelId: "C1",
      threadTs: "1.0",
      sessionId: "bound-session",
      agentId: "main",
    });
    store.close();
    mockRunAgent.mockImplementationOnce(async (params) => {
      params.onEvent?.({
        type: "tool_call",
        id: "tool-1",
        name: "slack.send_message",
        arguments: { channel: "C1", threadTs: "1.0" },
      });
      params.onEvent?.({
        type: "tool_result",
        id: "tool-1",
        name: "slack.send_message",
        content: '{"ok":true}',
        isError: false,
      });
      return {
        payloads: [{ text: "duplicate" }],
        meta: { durationMs: 1, sessionId: "bound-session" },
      };
    });
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();

    await getMessageHandler(apps[0])({
      message: {
        ts: "1.1",
        thread_ts: "1.0",
        text: "follow up",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
      },
      client: apps[0].client,
    });

    // The progress-milestone bubble for the slack.send_message tool call
    // still posts, but the agent's own reply payload must never be re-sent.
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledTimes(1);
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ thread_ts: "1.0", text: "Using Slack…" })
    );
    expect(apps[0].client.chat.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ text: "duplicate" })
    );
  });

  it("auto-delivers when a thread-targeted Slack tool call fails", async () => {
    const store = createSlackThreadSessionBindingStore(dataDir);
    store.setBinding({
      channelId: "C1",
      threadTs: "1.0",
      sessionId: "bound-session",
      agentId: "main",
    });
    store.close();
    mockRunAgent.mockImplementationOnce(async (params) => {
      params.onEvent?.({
        type: "tool_call",
        id: "tool-1",
        name: "slack.send_message",
        arguments: { channel: "C1", threadTs: "1.0" },
      });
      params.onEvent?.({
        type: "tool_result",
        id: "tool-1",
        name: "slack.send_message",
        content: "Slack API failed",
        isError: true,
      });
      return {
        payloads: [{ text: "fallback" }],
        meta: { durationMs: 1, sessionId: "bound-session" },
      };
    });
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();

    await getMessageHandler(apps[0])({
      message: {
        ts: "1.1",
        thread_ts: "1.0",
        text: "follow up",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
      },
      client: apps[0].client,
    });

    // One post is the progress-milestone bubble for the slack.send_message
    // tool call; the other is the actual fallback delivery.
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledTimes(2);
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ thread_ts: "1.0", text: "Using Slack…" })
    );
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ thread_ts: "1.0", text: "fallback" })
    );
  });

  it("shows a specific Slack error for container idle timeouts", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();
    mockRunAgent.mockRejectedValueOnce(
      new Error(
        "Container idle timed out after 300s without activity; last activity was history_tool_result 310s ago"
      )
    );

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        text: "hello",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
      },
      client: apps[0].client,
    });

    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Sorry, this request took too long and was stopped. Partial changes may exist. Please try again or ask me to continue.",
      })
    );
  });

  it("shows a specific Slack error for container max runtime", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();
    mockRunAgent.mockRejectedValueOnce(
      new Error("Container exceeded max runtime after 900s")
    );

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        text: "hello",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
      },
      client: apps[0].client,
    });

    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Sorry, this request took too long and was stopped. Partial changes may exist. Please try again or ask me to continue.",
      })
    );
  });

  it("keeps generic Slack error text for other errors", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();
    mockRunAgent.mockRejectedValueOnce(new Error("Unexpected failure"));

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        text: "hello",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
      },
      client: apps[0].client,
    });

    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Something went wrong, please try again.",
      })
    );
  });

  it.each(failureCases)("posts one %s failure in %s when an event is followed by rejection", async (kind, language, text) => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([{ ...agent, language }], config);
    await bot?.start();
    mockRunAgent.mockImplementationOnce(async (params: { onEvent?: (event: unknown) => void }) => {
      params.onEvent?.({ type: "error", kind, message: "secret provider request-id" });
      throw new Error("secret provider request-id");
    });
    await getMessageHandler(apps[0])({
      message: { ts: "1.1", text: "hello", channel: "C1", user: "U1", channel_type: "channel" },
      client: apps[0].client,
    });
    const failures = apps[0].client.chat.postMessage.mock.calls.filter(([message]) =>
      message.text === text
    );
    expect(failures).toHaveLength(1);
    expect(JSON.stringify(apps[0].client.chat.postMessage.mock.calls)).not.toContain("secret provider");
  });

  it("does not post a failure for an interrupted run", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();
    mockRunAgent.mockRejectedValueOnce(Object.assign(new Error("stopped"), { name: "AbortError" }));
    await getMessageHandler(apps[0])({
      message: { ts: "1.1", text: "hello", channel: "C1", user: "U1", channel_type: "channel" },
      client: apps[0].client,
    });
    expect(apps[0].client.chat.postMessage).not.toHaveBeenCalled();
  });

  it.each(["resolved", "rejected"])("does not post after an aborted done event (%s)", async (outcome) => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();
    mockRunAgent.mockImplementationOnce(async (params: { onEvent?: (event: unknown) => void }) => {
      params.onEvent?.({ type: "done", meta: { aborted: true } });
      if (outcome === "rejected") throw new Error("provider request interrupted");
      return { payloads: [], meta: { sessionId: "test-session", aborted: true } };
    });
    await getMessageHandler(apps[0])({
      message: { ts: "1.1", text: "hello", channel: "C1", user: "U1", channel_type: "channel" },
      client: apps[0].client,
    });
    expect(mockRunAgent).toHaveBeenCalledTimes(1);
    expect(apps[0].client.chat.postMessage).not.toHaveBeenCalled();
  });

  it("passes Slack file_share image files as agent attachments", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(new Uint8Array([1, 2, 3]), { status: 200 })
        )
    );
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        subtype: "file_share",
        text: "what is wrong?",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
        files: [
          {
            id: "F1",
            name: "screen.png",
            mimetype: "image/png",
            size: 3,
            url_private_download: "https://files.slack.test/screen.png",
          },
        ],
      },
      client: apps[0].client,
    });

    expect(mockSaveMediaFile).toHaveBeenCalledWith(
      Buffer.from([1, 2, 3]),
      "image/png",
      "screen.png"
    );
    expect(mockRunAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "what is wrong?",
        attachments: [
          {
            path: "/media/inbound/screen.png",
            mimeType: "image/png",
            filename: "screen.png",
            size: 3,
          },
        ],
      })
    );
  });

  it("invokes the agent for a file-only Slack message", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(new Uint8Array([1, 2, 3]), { status: 200 })
        )
    );
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
        files: [
          {
            id: "F1",
            name: "doc.pdf",
            mimetype: "application/pdf",
            size: 3,
            url_private_download: "https://files.slack.test/doc.pdf",
          },
        ],
      },
      client: apps[0].client,
    });

    expect(mockRunAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "",
        attachments: [expect.objectContaining({ filename: "doc.pdf" })],
      })
    );
  });

  it("passes downloaded Slack docx and xlsx files through the message handler", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(new Uint8Array([1, 2, 3]), { status: 200 })
        )
        .mockResolvedValueOnce(
          new Response(new Uint8Array([4, 5, 6, 7]), { status: 200 })
        )
    );
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        text: "read these",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
        files: [
          {
            id: "F1",
            name: "brief.docx",
            mimetype:
              "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            size: 3,
            url_private_download: "https://files.slack.test/brief.docx",
          },
          {
            id: "F2",
            name: "budget.xlsx",
            mimetype:
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            size: 4,
            url_private_download: "https://files.slack.test/budget.xlsx",
          },
        ],
      },
      client: apps[0].client,
    });

    expect(mockSaveMediaFile).toHaveBeenCalledWith(
      Buffer.from([1, 2, 3]),
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "brief.docx"
    );
    expect(mockSaveMediaFile).toHaveBeenCalledWith(
      Buffer.from([4, 5, 6, 7]),
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "budget.xlsx"
    );
    expect(mockRunAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "read these",
        attachments: [
          expect.objectContaining({ filename: "brief.docx" }),
          expect.objectContaining({ filename: "budget.xlsx" }),
        ],
      })
    );
  });

  it.each(["im", "thread"])("downloads the full markdown snippet in a %s", async (destination) => {
    useDiskMediaStorage();
    const body = Array.from({ length: 150 }, (_, index) => `Line ${index + 1}: complete brief`).join("\n");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        text: "read this",
        channel: destination === "im" ? "D1" : "C1",
        user: "U1",
        channel_type: destination === "im" ? "im" : "channel",
        ...(destination === "thread" ? { thread_ts: "1.0" } : {}),
        files: [
          {
            id: "F1",
            name: "brief.md",
            mode: "snippet",
            mimetype: "text/plain",
            preview: "Only the truncated preview",
            url_private_download: "https://files.slack.test/brief.md",
          },
        ],
      },
      client: apps[0].client,
    });

    expect(mockRunAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "read this",
        attachments: [expect.objectContaining({ filename: "brief.md", mimeType: "text/markdown" })],
      })
    );
    const attachment = mockRunAgent.mock.calls[0][0].attachments[0] as FileAttachment;
    expect(await fs.readFile(attachment.path, "utf8")).toBe(body);
  });

  it.each(["preferred", "fallback"])("downloads from the %s Slack private URL", async (choice) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"all":"rows"}'));
    vi.stubGlobal("fetch", fetchMock);
    await sendFiles([{
      name: "data.json", mimetype: "text/plain",
      url_private_download: choice === "preferred" ? "https://files.slack.test/download" : "",
      url_private: "https://files.slack.test/private",
    }]);
    expect(fetchMock).toHaveBeenCalledWith(
      `https://files.slack.test/${choice === "preferred" ? "download" : "private"}`,
      { headers: { Authorization: "Bearer xoxb-test" } }
    );
    expect(mockRunAgent).toHaveBeenCalledWith(expect.objectContaining({
      message: "", attachments: [expect.objectContaining({ filename: "data.json", mimeType: "application/json" })],
    }));
  });

  it.each([
    ["notes.txt", "hosted", "text/plain", "notes.txt"],
    ["data.csv", "hosted", "text/csv", "data.csv"],
    ["data.json", "hosted", "application/json", "data.json"],
    ["notes.markdown", "hosted", "text/markdown", "notes.markdown"],
    ["Untitled", "snippet", "text/plain", "Untitled.txt"],
    ["script.py", "snippet", "text/plain", "script.py.txt"],
    ["my notes", "snippet", "text/plain", "my notes.txt"],
    ["slides.pptx", "hosted", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "slides.pptx"],
    ["slides.ppt", "hosted", "application/vnd.ms-powerpoint", "slides.ppt"],
  ])("delivers complete %s files with a usable display name", async (name, mode, mimeType, filename) => {
    useDiskMediaStorage();
    const body = "first row\n  preserved spacing,é\nLAST ROW\n";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
    await sendFiles([{
      name, mode, filetype: "python", mimetype: name.startsWith("slides.") ? mimeType : "text/plain",
      preview: "truncated first row", url_private_download: "https://files.slack.test/full",
    }]);
    expect(mockRunAgent).toHaveBeenCalledWith(expect.objectContaining({
      message: "", attachments: [expect.objectContaining({ filename, mimeType })],
    }));
    const attachment = mockRunAgent.mock.calls[0][0].attachments[0] as FileAttachment;
    expect(await fs.readFile(attachment.path, "utf8")).toBe(body);
  });

  it.each([
    ["missing URL", "snippet", "Slack file is missing a download URL"],
    ["403", "snippet", "Slack download failed with 403"],
    ["save failure", "snippet", "storage unavailable"],
    ["403", "hosted", "Slack download failed with 403"],
  ])("marks the preview after %s (%s), while delivering another file", async (failure, mode, reason) => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url.endsWith("/bad") && failure === "403"
        ? new Response("forbidden", { status: 403 })
        : new Response("complete bytes")
    ));
    if (failure === "save failure") mockSaveMediaFile.mockRejectedValueOnce(new Error("storage unavailable"));
    await sendFiles([
      { name: "brief.md", mode, preview: "first lines only", url_private_download: failure === "missing URL" ? undefined : "https://files.slack.test/bad" },
      { name: "report.pdf", mimetype: "application/pdf", url_private_download: "https://files.slack.test/report.pdf" },
    ]);
    expect(mockRunAgent).toHaveBeenCalledWith(expect.objectContaining({
      message: "Snippet: brief.md (truncated preview; the full file could not be downloaded)\n```\nfirst lines only\n```",
      attachments: [expect.objectContaining({ filename: "report.pdf", mimeType: "application/pdf" })],
    }));
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      thread_ts: "1.0", text: `Could not process brief.md: ${reason}`,
    }));
  });

  it("posts only an error when a failed text-only message has no preview", async () => {
    await sendFiles([{ name: "notes.md", mode: "snippet" }]);
    expect(mockRunAgent).not.toHaveBeenCalled();
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      thread_ts: "1.0", text: "Could not process notes.md: Slack file is missing a download URL",
    }));
  });

  it("rejects an unsupported extension named like an object property without dropping other files", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("pdf bytes")));
    await sendFiles([
      { name: "payload.constructor", mimetype: "application/octet-stream" },
      { name: "report.pdf", mimetype: "application/pdf", url_private_download: "https://files.slack.test/report.pdf" },
    ]);
    expect(mockRunAgent).toHaveBeenCalledWith(expect.objectContaining({
      attachments: [expect.objectContaining({ filename: "report.pdf" })],
    }));
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      text: "Could not process payload.constructor: Unsupported file type application/octet-stream",
    }));
  });

  it.each(["snippet", "hosted"])("rejects oversized %s text files before downloading", async (mode) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await sendFiles([{
      name: "large.md", mode, size: 25 * 1024 * 1024 + 1,
      preview: "first lines", url_private_download: "https://files.slack.test/large.md",
    }]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockRunAgent).not.toHaveBeenCalled();
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      thread_ts: "1.0", text: "Could not process large.md: File exceeds the 25MB upload limit",
    }));
  });

  it("posts a threaded error for oversized Slack files", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
        files: [
          {
            id: "F1",
            name: "large.pdf",
            mimetype: "application/pdf",
            size: 26 * 1024 * 1024,
            url_private_download: "https://files.slack.test/large.pdf",
          },
        ],
      },
      client: apps[0].client,
    });

    expect(mockRunAgent).not.toHaveBeenCalled();
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        thread_ts: "1.1",
        text: expect.stringContaining("large.pdf"),
      })
    );
  });

  it("posts a threaded error for unsupported Slack files", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
        files: [
          {
            id: "F1",
            name: "archive.zip",
            mimetype: "application/zip",
            size: 3,
            url_private_download: "https://files.slack.test/archive.zip",
          },
        ],
      },
      client: apps[0].client,
    });

    expect(mockRunAgent).not.toHaveBeenCalled();
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        thread_ts: "1.1",
        text: expect.stringContaining("Unsupported file type"),
      })
    );
  });

  it("posts a threaded error for supported extensions with mismatched MIME", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
        files: [
          {
            id: "F1",
            name: "report.pdf",
            mimetype: "text/plain",
            size: 3,
            url_private_download: "https://files.slack.test/report.pdf",
          },
        ],
      },
      client: apps[0].client,
    });

    expect(mockRunAgent).not.toHaveBeenCalled();
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        thread_ts: "1.1",
        text: expect.stringContaining("Unsupported file type"),
      })
    );
  });

  it("posts a threaded error for Slack download failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("nope", { status: 403 }))
    );
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
        files: [
          {
            id: "F1",
            name: "screen.png",
            mimetype: "image/png",
            size: 3,
            url_private_download: "https://files.slack.test/screen.png",
          },
        ],
      },
      client: apps[0].client,
    });

    expect(mockRunAgent).not.toHaveBeenCalled();
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        thread_ts: "1.1",
        text: expect.stringContaining("Slack download failed with 403"),
      })
    );
  });

  it("continues with valid files when mixed Slack files include errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(new Uint8Array([1, 2, 3]), { status: 200 })
        )
    );
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        text: "use these",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
        files: [
          {
            id: "F1",
            name: "screen.png",
            mimetype: "image/png",
            size: 3,
            url_private_download: "https://files.slack.test/screen.png",
          },
          {
            id: "F2",
            name: "archive.zip",
            mimetype: "application/zip",
            size: 3,
            url_private_download: "https://files.slack.test/archive.zip",
          },
        ],
      },
      client: apps[0].client,
    });

    expect(mockRunAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "use these",
        attachments: [expect.objectContaining({ filename: "screen.png" })],
      })
    );
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("archive.zip"),
      })
    );
  });

  it("uploads agent file outputs to the originating Slack thread", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();
    mockRunAgent.mockImplementationOnce(async (params) => {
      params.onEvent?.({
        type: "file_output",
        fileId: "file-1",
        filename: "summary.pdf",
        mimeType: "application/pdf",
        size: 3,
      });
      return {
        payloads: [{ text: "done" }],
        meta: { durationMs: 1, sessionId: "session" },
      };
    });

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        text: "make a pdf",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
      },
      client: apps[0].client,
    });

    expect(mockReadMediaFile).toHaveBeenCalledWith("file-1");
    expect(apps[0].client.files.uploadV2).toHaveBeenCalledWith({
      channel_id: "C1",
      thread_ts: "1.1",
      file: Buffer.from([4, 5, 6]),
      filename: "summary.pdf",
      title: "summary.pdf",
    });
  });

  it("updates one threaded progress message for a lifecycle milestone and completion", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();
    mockRunAgent.mockImplementationOnce(async (params) => {
      params.onEvent?.({ type: "progress", label: "Checking files" });
      return { payloads: [{ text: "done" }], meta: { durationMs: 1, sessionId: "session" } };
    });
    await getMessageHandler(apps[0])({ message: { ts: "1.2", text: "work", channel: "C1", user: "U1", channel_type: "channel" }, client: apps[0].client });
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({ thread_ts: "1.2", text: "Checking files…" }));
    expect(apps[0].client.chat.delete).toHaveBeenCalledWith({ channel: "C1", ts: expect.any(String) });
    expect(apps[0].client.chat.update).not.toHaveBeenCalledWith(expect.objectContaining({ text: "Completed." }));
  });

  it("derives a progress milestone from a tool_call event", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();
    mockRunAgent.mockImplementationOnce(async (params) => {
      params.onEvent?.({ type: "tool_call", id: "1", name: "extract_document", arguments: {} });
      return { payloads: [{ text: "done" }], meta: { durationMs: 1, sessionId: "session" } };
    });
    await getMessageHandler(apps[0])({ message: { ts: "1.2", text: "work", channel: "C1", user: "U1", channel_type: "channel" }, client: apps[0].client });
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({ thread_ts: "1.2", text: "Reading documents…" }));
  });

  it("keeps the progress message on the same no-thread policy as the final reply", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], {
      ...config,
      channels: { C1: { agent: "main", requireMention: false, threadPolicy: "never" } },
    });
    await bot?.start();
    mockRunAgent.mockImplementationOnce(async (params) => {
      params.onEvent?.({ type: "progress", label: "Checking files" });
      return { payloads: [{ text: "done" }], meta: { durationMs: 1, sessionId: "session" } };
    });
    await getMessageHandler(apps[0])({ message: { ts: "1.2", text: "work", channel: "C1", user: "U1", channel_type: "channel" }, client: apps[0].client });

    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Checking files…" })
    );
    expect(apps[0].client.chat.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ thread_ts: expect.anything() })
    );
  });

  it("acknowledges five queued messages with one task reply and four hourglasses", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();
    const clock = vi.spyOn(Date, "now").mockReturnValue(180_000);
    mockGetActiveRun.mockResolvedValue({ startedAt: 60_000, taskTitle: "Review sales pipeline" });
    mockRunAgent.mockImplementation(async (params) => {
      for (const handler of [...streamHandlers]) {
        await handler({ type: "done", agentId: "main", sessionId: "session", sessionKey: params.sessionKey });
      }
      return {
      payloads: [{ text: "Message queued into current run" }],
      meta: { durationMs: 0, sessionId: "session", queued: true },
      };
    });

    try {
      for (const [ts, user] of [["1.1", "U1"], ["1.2", "U2"], ["1.3", "U1"], ["1.4", "U2"], ["1.5", "U1"]]) {
        await getMessageHandler(apps[0])({ message: { ts, thread_ts: "1.0", text: "follow up", channel: "C1", user, channel_type: "channel" }, client: apps[0].client });
      }
    } finally {
      clock.mockRestore();
    }
    expect(apps[0].client.chat.update).not.toHaveBeenCalled();
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledOnce();
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("Review sales pipeline"),
        thread_ts: "1.0",
      })
    );
    const text = apps[0].client.chat.postMessage.mock.calls[0][0].text;
    expect(text).toContain("2 minutes");
    expect(text).toContain("Your message is queued");
    expect(text).toContain("`!stop`");
    expect(apps[0].client.reactions.add.mock.calls.filter(([call]) => call.name === "hourglass_flowing_sand").map(([call]) => call)).toEqual([
      { channel: "C1", timestamp: "1.2", name: "hourglass_flowing_sand" },
      { channel: "C1", timestamp: "1.3", name: "hourglass_flowing_sand" },
      { channel: "C1", timestamp: "1.4", name: "hourglass_flowing_sand" },
      { channel: "C1", timestamp: "1.5", name: "hourglass_flowing_sand" },
    ]);
    expect(apps[0].client.reactions.remove.mock.calls.map(([call]) => call.timestamp)).toEqual(["1.1", "1.2", "1.3", "1.4", "1.5"]);
  });

  it("keeps task titles literal instead of interpreting Slack mentions", async () => {
    const { createSlackBot } = await import("./bot.js");
    createSlackBot([agent], config);
    mockGetActiveRun.mockResolvedValue({ startedAt: 60_000, taskTitle: "Review <pipeline> & <!channel>" });
    mockRunAgent.mockResolvedValue({ payloads: [], meta: { durationMs: 0, sessionId: "session", queued: true } });
    await getMessageHandler(apps[0])({ message: { ts: "1.1", thread_ts: "1.0", text: "follow up", channel: "C1", user: "U1", channel_type: "channel" }, client: apps[0].client });
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("Review &lt;pipeline&gt; &amp; &lt;!channel&gt;") }));
  });

  it("keeps a very long task title within one busy reply including the cancel hint", async () => {
    const { createSlackBot } = await import("./bot.js");
    createSlackBot([agent], config);
    mockGetActiveRun.mockResolvedValue({ startedAt: Date.now(), taskTitle: "Review quarterly report " + "details ".repeat(1000) });
    mockRunAgent.mockResolvedValue({ payloads: [], meta: { durationMs: 0, sessionId: "session", queued: true } });
    await getMessageHandler(apps[0])({ message: { ts: "1.1", thread_ts: "1.0", text: "follow up", channel: "C1", user: "U1", channel_type: "channel" }, client: apps[0].client });
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledOnce();
    const text = apps[0].client.chat.postMessage.mock.calls[0][0].text;
    expect(text).toContain("Review quarterly report");
    expect(text).toContain("Your message is queued");
    expect(text).toContain("`!stop`");
  });

  it("removes a published progress bubble before acknowledging queued work", async () => {
    const { createSlackBot } = await import("./bot.js");
    createSlackBot([agent], config);
    mockRunAgent.mockImplementationOnce(async (params) => {
      params.onEvent?.({ type: "progress", label: "Checking files" });
      return { payloads: [], meta: { durationMs: 0, sessionId: "session", queued: true } };
    });
    await getMessageHandler(apps[0])({ message: { ts: "1.2", thread_ts: "1.0", text: "follow up", channel: "C1", user: "U1", channel_type: "channel" }, client: apps[0].client });
    expect(apps[0].client.chat.delete).toHaveBeenCalledWith({ channel: "C1", ts: "reply-ts" });
    expect(apps[0].client.chat.update).not.toHaveBeenCalled();
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({ thread_ts: "1.0", text: expect.stringContaining("Your message is queued") }));
  });

  it.each(["absent", "idle", "failed"])("acknowledges queued messages when the host lookup is %s", async (lookup) => {
    const { createSlackBot } = await import("./bot.js");
    activeRunLookupAvailable = lookup !== "absent";
    if (lookup === "failed") mockGetActiveRun.mockRejectedValue(new Error("host unavailable"));
    createSlackBot([agent], config);
    mockRunAgent.mockResolvedValue({ payloads: [], meta: { durationMs: 0, sessionId: "session", queued: true } });
    for (const ts of ["1.1", "1.2"]) {
      await getMessageHandler(apps[0])({ message: { ts, thread_ts: "1.0", text: "follow up", channel: "C1", user: "U1", channel_type: "channel" }, client: apps[0].client });
    }
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledOnce();
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({ text: "I'm busy. Your message is queued. Send `!stop` to cancel.", thread_ts: "1.0" }));
    expect(apps[0].client.reactions.add).toHaveBeenCalledWith({ channel: "C1", timestamp: "1.2", name: "hourglass_flowing_sand" });
  });

  it("acknowledges separate DM conversations independently even when both use main", async () => {
    const { createSlackBot } = await import("./bot.js");
    createSlackBot([agent], config);
    mockGetActiveRun.mockResolvedValue({ startedAt: 60_000 });
    mockRunAgent.mockResolvedValue({ payloads: [], meta: { durationMs: 0, sessionId: "session", queued: true } });
    for (const [channel, user] of [["D1", "U1"], ["D2", "U2"]]) {
      await getMessageHandler(apps[0])({ message: { ts: "1.1", text: "follow up", channel, user, channel_type: "im" }, client: apps[0].client });
    }
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledTimes(2);
    expect(apps[0].client.chat.postMessage.mock.calls.map(([call]) => call.channel)).toEqual(["D1", "D2"]);
  });

  it.each([[15_000, "15 seconds"], [7_200_000, "2 hours"]])("shows elapsed time without a task and acknowledges the next run (%s ms)", async (elapsed, expected) => {
    const { createSlackBot } = await import("./bot.js");
    createSlackBot([agent], { ...config, channels: { C1: { agent: "main", requireMention: false, threadPolicy: "never" } } });
    const clock = vi.spyOn(Date, "now").mockReturnValue(10_000_000);
    mockGetActiveRun.mockResolvedValueOnce({ startedAt: 10_000_000 - Number(elapsed) })
      .mockResolvedValueOnce({ startedAt: 9_999_000 });
    mockRunAgent.mockResolvedValue({ payloads: [], meta: { durationMs: 0, sessionId: "session", queued: true } });
    try {
      for (const ts of ["1.1", "1.2"]) {
        await getMessageHandler(apps[0])({ message: { ts, text: "follow up", channel: "C1", user: "U1", channel_type: "channel" }, client: apps[0].client });
      }
    } finally {
      clock.mockRestore();
    }
    const messages = apps[0].client.chat.postMessage.mock.calls.map(([call]) => call);
    expect(messages).toHaveLength(2);
    expect(messages[0].text).toBe(`I'm busy (running for ${expected}). Your message is queued. Send \`!stop\` to cancel.`);
    expect(messages[1].text).toBe("I'm busy (running for 1 second). Your message is queued. Send `!stop` to cancel.");
    expect(messages.every((call) => call.thread_ts === undefined)).toBe(true);
  });

  it("keeps handling queued messages after Slack rejects an hourglass", async () => {
    const { createSlackBot } = await import("./bot.js");
    createSlackBot([agent], config);
    mockGetActiveRun.mockResolvedValue({ startedAt: 60_000 });
    mockRunAgent.mockResolvedValue({ payloads: [], meta: { durationMs: 0, sessionId: "session", queued: true } });
    apps[0].client.reactions.add.mockImplementation(async ({ name }) => {
      if (name === "hourglass_flowing_sand") throw new Error("missing_scope");
    });
    for (const ts of ["1.1", "1.2", "1.3"]) {
      await getMessageHandler(apps[0])({ message: { ts, thread_ts: "1.0", text: "follow up", channel: "C1", user: "U1", channel_type: "channel" }, client: apps[0].client });
    }
    expect(mockRunAgent).toHaveBeenCalledTimes(3);
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledOnce();
    expect(apps[0].client.reactions.add).toHaveBeenCalledWith({ channel: "C1", timestamp: "1.3", name: "hourglass_flowing_sand" });
  });

  it("blocks /new for users outside channel allowlist", async () => {
    const { createSlackBot } = await import("./bot.js");
    createSlackBot([agent], {
      ...config,
      channels: {
        C1: { agent: "main", requireMention: false, users: ["U1"] },
      },
    });

    const newHandler = getCommandHandler(apps[0], "/new");
    const ack = vi.fn().mockResolvedValue(undefined);
    const respond = vi.fn().mockResolvedValue(undefined);
    await newHandler({
      command: { channel_id: "C1", user_id: "U2", text: "" },
      ack,
      respond,
    });

    expect(ack).toHaveBeenCalledOnce();
    expect(mockRunAgent).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith({
      text: "No agent is configured for this Slack route.",
      response_type: "ephemeral",
    });
  });

  it("blocks /new for DM users outside allowFrom", async () => {
    const { createSlackBot } = await import("./bot.js");
    createSlackBot([agent], {
      ...config,
      dm: { enabled: true, agent: "main", allowFrom: ["U1"] },
    });

    const newHandler = getCommandHandler(apps[0], "/new");
    const ack = vi.fn().mockResolvedValue(undefined);
    const respond = vi.fn().mockResolvedValue(undefined);
    await newHandler({
      command: { channel_id: "D1", user_id: "U2", text: "" },
      ack,
      respond,
    });

    expect(ack).toHaveBeenCalledOnce();
    expect(mockRunAgent).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith({
      text: "No agent is configured for this Slack route.",
      response_type: "ephemeral",
    });
  });

  it("streams thinking into a thread and deletes it by default", async () => {
    vi.useFakeTimers();
    try {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], {
        ...config,
        showThinking: true,
      });
      await bot?.start();

      mockRunAgent.mockImplementationOnce(async (params) => {
        await Promise.all(
          streamHandlers.map((handler) =>
            handler({
              type: "thinking",
              data: "first thought",
              agentId: params.agentId,
              sessionId: "session",
              sessionKey: params.sessionKey,
              source: "slack",
            })
          )
        );
        // Advance past throttle interval so next update goes through
        vi.advanceTimersByTime(4000);
        await Promise.all(
          streamHandlers.map((handler) =>
            handler({
              type: "thinking",
              data: "wrong session",
              agentId: params.agentId,
              sessionId: "other-session",
              sessionKey: params.sessionKey,
              source: "slack",
            })
          )
        );
        vi.advanceTimersByTime(4000);
        await Promise.all(
          streamHandlers.map((handler) =>
            handler({
              type: "thinking",
              data: "second thought",
              agentId: params.agentId,
              sessionId: "session",
              sessionKey: params.sessionKey,
              source: "slack",
            })
          )
        );
        return {
          payloads: [{ text: "ok" }],
          meta: { durationMs: 1, sessionId: "session" },
        };
      });

      const messageHandler = getMessageHandler(apps[0]);
      await messageHandler({
        message: {
          ts: "1.1",
          text: "hello",
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });

      expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: "C1",
          text: "🧠 Thinking:\nfirst thought",
          thread_ts: "1.1",
        })
      );
      expect(apps[0].client.chat.update).toHaveBeenCalledWith({
        channel: "C1",
        ts: "reply-ts",
        text: "🧠 Thinking:\nfirst thoughtsecond thought",
        mrkdwn: true,
      });
      expect(apps[0].client.chat.delete).toHaveBeenCalledWith({
        channel: "C1",
        ts: "reply-ts",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for pending thinking post before cleanup deletes it", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], {
      ...config,
      showThinking: true,
    });
    await bot?.start();

    let resolvePost!: (value: { ts?: string }) => void;
    const pendingPost = new Promise<{ ts?: string }>((resolve) => {
      resolvePost = resolve;
    });
    apps[0].client.chat.postMessage.mockImplementationOnce(() => pendingPost);

    mockRunAgent.mockImplementationOnce(async (params) => {
      for (const handler of streamHandlers) {
        Promise.resolve(
          handler({
            type: "thinking",
            data: "racy",
            agentId: params.agentId,
            sessionId: "session",
            sessionKey: params.sessionKey,
            source: "slack",
          })
        ).catch(() => undefined);
      }
      for (const handler of streamHandlers) {
        Promise.resolve(
          handler({
            type: "done",
            agentId: params.agentId,
            sessionId: "session",
            sessionKey: params.sessionKey,
            source: "slack",
          })
        ).catch(() => undefined);
      }
      return {
        payloads: [{ text: "ok" }],
        meta: { durationMs: 1, sessionId: "session" },
      };
    });

    const messageHandler = getMessageHandler(apps[0]);
    const messagePromise = messageHandler({
      message: {
        ts: "1.1",
        text: "hello",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
      },
      client: apps[0].client,
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(apps[0].client.chat.delete).not.toHaveBeenCalled();

    resolvePost({ ts: "thinking-ts" });
    await messagePromise;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(apps[0].client.chat.delete).toHaveBeenCalledWith({
      channel: "C1",
      ts: "thinking-ts",
    });
  });

  it("overrides tentative session binding with runAgent sessionId", async () => {
    vi.useFakeTimers();
    try {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], {
        ...config,
        showThinking: true,
      });
      await bot?.start();

      apps[0].client.chat.postMessage.mockImplementation(async (message) => {
        if (message.text === "ok") {
          vi.advanceTimersByTime(4000);
          await Promise.all(
            streamHandlers.map((handler) =>
              handler({
                type: "thinking",
                data: "stale after result",
                agentId: "main",
                sessionId: "stale-session",
                sessionKey: "slack:C1",
                source: "slack",
              })
            )
          );
          vi.advanceTimersByTime(4000);
          await Promise.all(
            streamHandlers.map((handler) =>
              handler({
                type: "thinking",
                data: "correct after result",
                agentId: "main",
                sessionId: "correct-session",
                sessionKey: "slack:C1",
                source: "slack",
              })
            )
          );
        }
        return {
          ts: message.text?.includes("Thinking") ? "thinking-ts" : "reply-ts",
        };
      });

      mockRunAgent.mockImplementationOnce(async (params) => {
        await Promise.all(
          streamHandlers.map((handler) =>
            handler({
              type: "thinking",
              data: "tentative stale",
              agentId: params.agentId,
              sessionId: "stale-session",
              sessionKey: params.sessionKey,
              source: "slack",
            })
          )
        );
        return {
          payloads: [{ text: "ok" }],
          meta: { durationMs: 1, sessionId: "correct-session" },
        };
      });

      const messageHandler = getMessageHandler(apps[0]);
      await messageHandler({
        message: {
          ts: "1.1",
          text: "hello",
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });

      expect(apps[0].client.chat.update).toHaveBeenCalledWith({
        channel: "C1",
        ts: "thinking-ts",
        text: "🧠 Thinking:\ntentative stalecorrect after result",
        mrkdwn: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps thinking message when configured", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], {
      ...config,
      showThinking: true,
      deleteThinkingOnComplete: false,
    });
    await bot?.start();

    mockRunAgent.mockImplementationOnce(async (params) => {
      await Promise.all(
        streamHandlers.map((handler) =>
          handler({
            type: "thinking",
            data: "keep this",
            agentId: params.agentId,
            sessionId: "session",
            sessionKey: params.sessionKey,
            source: "slack",
          })
        )
      );
      return {
        payloads: [{ text: "ok" }],
        meta: { durationMs: 1, sessionId: "session" },
      };
    });

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        text: "hello",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
      },
      client: apps[0].client,
    });

    expect(apps[0].client.chat.delete).not.toHaveBeenCalled();
  });

  it("does not stream thinking unless showThinking is true", async () => {
    const { createSlackBot } = await import("./bot.js");
    const bot = createSlackBot([agent], config);
    await bot?.start();

    mockRunAgent.mockImplementationOnce(async (params) => {
      await Promise.all(
        streamHandlers.map((handler) =>
          handler({
            type: "thinking",
            data: "hidden",
            agentId: params.agentId,
            sessionId: "session",
            sessionKey: params.sessionKey,
            source: "slack",
          })
        )
      );
      return {
        payloads: [{ text: "ok" }],
        meta: { durationMs: 1, sessionId: "session" },
      };
    });

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        text: "hello",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
      },
      client: apps[0].client,
    });

    expect(apps[0].client.chat.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining("Thinking") })
    );
  });

  describe("bang commands", () => {
    it("handles !new by clearing session and responding ephemeral", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], config);
      await bot?.start();

      const messageHandler = getMessageHandler(apps[0]);
      await messageHandler({
        message: {
          ts: "1.1",
          text: "!new",
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });

      expect(mockClearSessionEntry).toHaveBeenCalledWith("main", "slack:C1", undefined);
      expect(mockDeleteSession).toHaveBeenCalledWith("main", "session");
      expect(mockInvalidateHistoryCache).toHaveBeenCalledWith(
        "main",
        "session", undefined
      );
      expect(mockRunAgent).not.toHaveBeenCalled();
      expect(apps[0].client.chat.postEphemeral).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: "C1",
          user: "U1",
          text: "Context cleared, new session started.",
        })
      );
    });

    it("handles !new with custom session key", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], config);
      await bot?.start();

      const messageHandler = getMessageHandler(apps[0]);
      await messageHandler({
        message: {
          ts: "1.1",
          text: "!new my-session",
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });

      expect(mockClearSessionEntry).toHaveBeenCalledWith("main", "my-session", undefined);
    });

    it("handles !stop by running /stop control command", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], config);
      await bot?.start();

      const messageHandler = getMessageHandler(apps[0]);
      await messageHandler({
        message: {
          ts: "1.1",
          text: "!stop",
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });

      expect(mockRunAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "/stop",
          sessionKey: "slack:C1",
          slackDelivery: { channel: "C1", threadTs: undefined, eventId: "1.1" },
        })
      );
      expect(mockClearSessionEntry).not.toHaveBeenCalled();
      expect(apps[0].client.chat.postEphemeral).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: "C1",
          user: "U1",
          text: "ok",
        })
      );
    });

    it("handles !stop with custom session key", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], config);
      await bot?.start();

      const messageHandler = getMessageHandler(apps[0]);
      await messageHandler({
        message: {
          ts: "1.1",
          text: "!stop custom",
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });

      expect(mockRunAgent).toHaveBeenCalledWith(
        expect.objectContaining({ message: "/stop", sessionKey: "custom" })
      );
    });

    it("does not treat mid-message !new as a bang command", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], config);
      await bot?.start();

      const messageHandler = getMessageHandler(apps[0]);
      await messageHandler({
        message: {
          ts: "1.1",
          text: "hey !new stuff",
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });

      expect(mockClearSessionEntry).not.toHaveBeenCalled();
      expect(mockRunAgent).toHaveBeenCalledWith(
        expect.objectContaining({ message: "hey !new stuff" })
      );
    });

    it("handles !new after mention stripping", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], {
        ...config,
        channels: { C1: { agent: "main" } },
      });
      await bot?.start();

      const messageHandler = getMessageHandler(apps[0]);
      await messageHandler({
        message: {
          ts: "1.1",
          text: "<@Ubot> !new",
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });

      expect(mockClearSessionEntry).toHaveBeenCalledWith("main", "slack:C1", undefined);
      expect(mockRunAgent).not.toHaveBeenCalled();
    });

    it("responds with error on !new failure", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], config);
      await bot?.start();
      mockClearSessionEntry.mockRejectedValueOnce(new Error("boom"));

      const messageHandler = getMessageHandler(apps[0]);
      await messageHandler({
        message: {
          ts: "1.1",
          text: "!new",
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });

      expect(apps[0].client.chat.postEphemeral).toHaveBeenCalledWith(
        expect.objectContaining({
          text: "Error: boom",
        })
      );
    });

    it("handles !new in DMs", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], config);
      await bot?.start();

      const messageHandler = getMessageHandler(apps[0]);
      await messageHandler({
        message: {
          ts: "1.1",
          text: "!new",
          channel: "D1",
          user: "U1",
          channel_type: "im",
        },
        client: apps[0].client,
      });

      expect(mockClearSessionEntry).toHaveBeenCalledWith("main", "main", undefined);
      expect(mockRunAgent).not.toHaveBeenCalled();
      expect(apps[0].client.chat.postEphemeral).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: "D1",
          user: "U1",
          text: "Context cleared, new session started.",
        })
      );
    });

    it("handles !new when requireMention is true and no mention present", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], {
        ...config,
        channels: { C1: { agent: "main" } }, // requireMention defaults to true
      });
      await bot?.start();

      const messageHandler = getMessageHandler(apps[0]);
      await messageHandler({
        message: {
          ts: "1.1",
          text: "!new",
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });

      expect(mockClearSessionEntry).toHaveBeenCalledWith("main", "slack:C1", undefined);
      expect(mockRunAgent).not.toHaveBeenCalled();
      expect(apps[0].client.chat.postEphemeral).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: "C1",
          user: "U1",
          text: "Context cleared, new session started.",
        })
      );
    });

    it("uses per-thread session key when thread_ts present", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], config);
      await bot?.start();

      const messageHandler = getMessageHandler(apps[0]);
      await messageHandler({
        message: {
          ts: "2.2",
          thread_ts: "1.1",
          text: "<@Ubot> reply",
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });

      expect(mockRunAgent).toHaveBeenCalledWith(
        expect.objectContaining({ sessionKey: "slack:C1:1.1" })
      );
    });

    it("isolates sibling threads in the same channel", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], config);
      await bot?.start();

      const messageHandler = getMessageHandler(apps[0]);
      await messageHandler({
        message: {
          ts: "2.2",
          thread_ts: "1.1",
          text: "thread A",
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });
      await messageHandler({
        message: {
          ts: "4.4",
          thread_ts: "3.3",
          text: "thread B",
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });

      const keys = mockRunAgent.mock.calls.map(
        ([params]) => (params as { sessionKey: string }).sessionKey
      );
      expect(keys).toEqual(["slack:C1:1.1", "slack:C1:3.3"]);
    });

    it("!new inside a thread clears the thread-scoped session", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], config);
      await bot?.start();

      const messageHandler = getMessageHandler(apps[0]);
      await messageHandler({
        message: {
          ts: "2.2",
          thread_ts: "1.1",
          text: "!new",
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });

      expect(mockClearSessionEntry).toHaveBeenCalledWith(
        "main",
        "slack:C1:1.1", undefined
      );
    });

    it("!new at top level still clears slack:C1", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], config);
      await bot?.start();

      const messageHandler = getMessageHandler(apps[0]);
      await messageHandler({
        message: {
          ts: "1.1",
          text: "!new",
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });

      expect(mockClearSessionEntry).toHaveBeenCalledWith("main", "slack:C1", undefined);
    });

    it("isolates thread history from channel history", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], config);
      await bot?.start();

      const messageHandler = getMessageHandler(apps[0]);
      await messageHandler({
        message: {
          ts: "1.1",
          text: "top",
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });
      await messageHandler({
        message: {
          ts: "2.2",
          thread_ts: "1.1",
          text: "in thread",
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });

      expect(getHistory("C1", 10)).toEqual([
        expect.objectContaining({ content: "top" }),
      ]);
      expect(getHistory("C1:1.1", 10)).toEqual([
        expect.objectContaining({ content: "in thread" }),
      ]);
    });

    it("DM threads still use main session key", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], config);
      await bot?.start();

      const messageHandler = getMessageHandler(apps[0]);
      await messageHandler({
        message: {
          ts: "2.2",
          thread_ts: "1.1",
          text: "hello",
          channel: "D1",
          user: "U1",
          channel_type: "im",
        },
        client: apps[0].client,
      });

      expect(mockRunAgent).toHaveBeenCalledWith(
        expect.objectContaining({ sessionKey: "main" })
      );
    });

    it("clearHistoryAfterReply scopes to the thread", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], {
        ...config,
        clearHistoryAfterReply: true,
      });
      await bot?.start();

      recordMessage(
        "C1",
        { author: "U1", content: "top-level", timestamp: 1 },
        50,
        "top"
      );

      const messageHandler = getMessageHandler(apps[0]);
      await messageHandler({
        message: {
          ts: "2.2",
          thread_ts: "1.1",
          text: "in thread",
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });

      expect(getHistory("C1", 10)).toEqual([
        expect.objectContaining({ content: "top-level" }),
      ]);
      expect(getHistory("C1:1.1", 10)).toEqual([]);
    });

    it("ignores !new from the bot itself", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], {
        ...config,
        channels: { C1: { agent: "main" } },
      });
      await bot?.start();

      const messageHandler = getMessageHandler(apps[0]);
      await messageHandler({
        message: {
          ts: "1.1",
          text: "!new",
          channel: "C1",
          user: "Ubot",
          channel_type: "channel",
        },
        client: apps[0].client,
      });

      expect(mockClearSessionEntry).not.toHaveBeenCalled();
      expect(mockRunAgent).not.toHaveBeenCalled();
    });
  });

  describe("reactions", () => {
    it("drops added and removed reactions by default", async () => {
      const { createSlackBot } = await import("./bot.js");
      const defaultConfig: SlackComponentConfig = {
        ...config,
        channels: { C1: { agent: "main", requireMention: false } },
      };
      const bot = createSlackBot([agent], defaultConfig);
      await bot?.start();

      for (const name of ["reaction_added", "reaction_removed"] as const) {
        await getEventHandler(
          apps[0],
          name
        )({
          event: {
            reaction: "eyes",
            user: "U1",
            item: { type: "message", channel: "C1", ts: "1.1" },
          },
          client: apps[0].client,
        });
      }

      expect(mockRunAgent).not.toHaveBeenCalled();
      expect(apps[0].client.conversations.history).not.toHaveBeenCalled();
    });

    it("looks up an own-mode reaction message once", async () => {
      const { createSlackBot } = await import("./bot.js");
      const ownConfig: SlackComponentConfig = {
        ...config,
        channels: {
          C1: {
            agent: "main",
            requireMention: false,
            reactionNotifications: "own",
          },
        },
      };
      const bot = createSlackBot([agent], ownConfig);
      await bot?.start();
      apps[0].client.conversations.history.mockResolvedValueOnce({
        messages: [{ ts: "2.2", thread_ts: "1.1", user: "Ubot" }],
      });

      await getEventHandler(
        apps[0],
        "reaction_added"
      )({
        event: {
          reaction: "eyes",
          user: "U1",
          item: { type: "message", channel: "C1", ts: "2.2" },
        },
        client: apps[0].client,
      });

      expect(apps[0].client.conversations.history).toHaveBeenCalledTimes(1);
      expect(mockRunAgent).toHaveBeenCalledWith(
        expect.objectContaining({ sessionKey: "slack:C1:1.1" })
      );
    });

    it("recognizes a bot_id-only own-mode message", async () => {
      const { createSlackBot } = await import("./bot.js");
      const ownConfig: SlackComponentConfig = {
        ...config,
        channels: {
          C1: { agent: "main", reactionNotifications: "own" },
        },
      };
      const bot = createSlackBot([agent], ownConfig);
      await bot?.start();
      apps[0].client.conversations.history.mockResolvedValueOnce({
        messages: [{ ts: "2.2", bot_id: "Bbot" }],
      });

      await getEventHandler(
        apps[0],
        "reaction_added"
      )({
        event: {
          reaction: "eyes",
          user: "U1",
          item: { type: "message", channel: "C1", ts: "2.2" },
        },
        client: apps[0].client,
      });

      expect(mockRunAgent).toHaveBeenCalledOnce();
    });

    it("drops the bot's own reaction in all mode", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], config);
      await bot?.start();

      await getEventHandler(
        apps[0],
        "reaction_added"
      )({
        event: {
          reaction: "thinking",
          user: "Ubot",
          item: { type: "message", channel: "C1", ts: "1.1" },
        },
        client: apps[0].client,
      });

      expect(mockRunAgent).not.toHaveBeenCalled();
    });

    it("scopes reaction session by thread_ts looked up via conversations.history", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], config);
      await bot?.start();

      apps[0].client.conversations.history.mockResolvedValueOnce({
        messages: [{ ts: "2.2", thread_ts: "1.1" }],
      });

      const reactionHandler = getEventHandler(apps[0], "reaction_added");
      await reactionHandler({
        event: {
          reaction: "eyes",
          user: "U1",
          item: { type: "message", channel: "C1", ts: "2.2" },
        },
        client: apps[0].client,
      });

      expect(apps[0].client.conversations.history).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: "C1",
          latest: "2.2",
          inclusive: true,
          limit: 1,
        })
      );
      expect(mockRunAgent).toHaveBeenCalledWith(
        expect.objectContaining({ sessionKey: "slack:C1:1.1" })
      );
    });

    it("scopes reaction by item.thread_ts when present and skips lookup", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], config);
      await bot?.start();

      const reactionHandler = getEventHandler(apps[0], "reaction_added");
      await reactionHandler({
        event: {
          reaction: "eyes",
          user: "U1",
          item: {
            type: "message",
            channel: "C1",
            ts: "2.2",
            thread_ts: "1.1",
          },
        },
        client: apps[0].client,
      });

      expect(apps[0].client.conversations.history).not.toHaveBeenCalled();
      expect(mockRunAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionKey: "slack:C1:1.1",
          slackDelivery: { channel: "C1", threadTs: "1.1", eventId: "2.2" },
          origin: { sink: "slack", destination: { channel: "C1:1.1" } },
        })
      );
    });

    it("scopes reaction on a thread parent by item.ts", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], config);
      await bot?.start();

      apps[0].client.conversations.history.mockResolvedValueOnce({
        messages: [{ ts: "1.1", reply_count: 3 }],
      });

      const reactionHandler = getEventHandler(apps[0], "reaction_added");
      await reactionHandler({
        event: {
          reaction: "eyes",
          user: "U1",
          item: { type: "message", channel: "C1", ts: "1.1" },
        },
        client: apps[0].client,
      });

      expect(mockRunAgent).toHaveBeenCalledWith(
        expect.objectContaining({ sessionKey: "slack:C1:1.1" })
      );
    });

    it("falls back to channel-only session for standalone reactions", async () => {
      const { createSlackBot } = await import("./bot.js");
      const bot = createSlackBot([agent], config);
      await bot?.start();

      apps[0].client.conversations.history.mockResolvedValueOnce({
        messages: [{ ts: "1.1" }],
      });

      const reactionHandler = getEventHandler(apps[0], "reaction_added");
      await reactionHandler({
        event: {
          reaction: "eyes",
          user: "U1",
          item: { type: "message", channel: "C1", ts: "1.1" },
        },
        client: apps[0].client,
      });

      expect(mockRunAgent).toHaveBeenCalledWith(
        expect.objectContaining({ sessionKey: "slack:C1" })
      );
    });
  });
});

describe.each(["component", "per-agent"] as const)("proactive DM routing (%s)", (mode) => {
  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "mage-slack-proactive-"));
    apps.length = 0;
    receivers.length = 0;
    streamHandlers.length = 0;
    vi.clearAllMocks();
    mockRunAgent.mockReset();
    pairing.enabled = false;
    multiUser.runtime = null;
    multiUser.accessByUser.clear();
    clearAllHistory();
    mockGetSessionEntry.mockResolvedValue(undefined);
    activeRunLookupAvailable = true;
    mockGetActiveRun.mockResolvedValue(undefined);
    mockEnsureSession.mockResolvedValue({ sessionId: "session", updatedAt: 1 });
    mockHasSession.mockResolvedValue(true);
    mockRunAgent.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: { durationMs: 1, sessionId: "session" },
    });
  });

  afterEach(async () => {
    clearActiveBots();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  async function startBot(dmOverrides: Partial<NonNullable<SlackComponentConfig["dm"]>> = {}) {
    const { createSlackBot, createSlackAgentBot } = await import("./bot.js");
    const dm = {
      enabled: true,
      agent: "main",
      allowFrom: ["Uhr"],
      proactiveReplies: { enabled: true, maxReplies: 1 },
      reactionNotifications: "all" as const,
      threadPolicy: "follow" as const,
      ...dmOverrides,
    };
    const bot = mode === "component"
      ? createSlackBot([agent], { ...config, dm })
      : createSlackAgentBot({ ...agent, extensions: { slack: { token: "xoxb-test", appToken: "xapp-test", dm } } });
    apps[0].client.auth.test.mockResolvedValue({ user_id: "Ubot", team_id: "T1" });
    await bot?.start();
    return bot;
  }

  async function trackMessages(messages: Array<[string, string]>) {
    const { createProactiveDmNoteStore } = await import("./proactive-dm-notes.js");
    const store = createProactiveDmNoteStore(dataDir);
    try {
      for (const [channel, ts] of messages) store.trackMessage("main", channel, ts);
    } finally {
      store.close();
    }
  }

  const send = (channel: string, user: string, ts: string, threadTs?: string, text = "hi") =>
    getMessageHandler(apps[0])({
      message: { ts, thread_ts: threadTs, text, channel, user, channel_type: "im" },
      client: apps[0].client,
    });

  const react = (channel: string, user: string, ts: string) =>
    getEventHandler(apps[0], "reaction_added")({
      event: { reaction: "thumbsup", user, item: { type: "message", channel, ts } },
      client: apps[0].client,
    });

  it("keeps each unpaired person's proactive replies in a stable D-channel session", async () => {
    await trackMessages([["D1", "1.0"], ["D1", "2.0"], ["D2", "3.0"]]);
    const bot = await startBot();
    await send("D1", "UA", "1.1", "1.0");
    await send("D2", "UB", "3.1", "3.0");
    await send("D1", "UA", "2.1", "2.0");
    expect(mockRunAgent.mock.calls.map(([run]) => [run.sessionKey, run.sessionOwnerId])).toEqual([
      ["slack:D1", null], ["slack:D2", null], ["slack:D1", null],
    ]);
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "D1", text: "ok", thread_ts: "2.0" })
    );
    await bot?.stop();
  });

  it("routes tracked proactive reactions with replies while allowlisted users keep main", async () => {
    await trackMessages([["D1", "1.0"]]);
    const bot = await startBot();
    apps[0].client.conversations.history.mockResolvedValue({
      messages: [{ ts: "1.0", user: "Ubot", text: "How are you?" }],
    });
    await send("D1", "UA", "1.1", "1.0");
    await react("D1", "UA", "1.0");
    await send("D1", "Uhr", "1.2", "1.0");
    await react("D1", "Uhr", "1.0");
    expect(mockRunAgent.mock.calls.map(([run]) => run.sessionKey)).toEqual([
      "slack:D1", "slack:D1", "main", "main",
    ]);
    expect(mockRunAgent.mock.calls[1][0].message).toContain("> How are you?");
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "D1", text: "ok", thread_ts: "1.0" })
    );
    await bot?.stop();
  });

  it.each([
    { requester: undefined, owner: null },
    { requester: "alice", owner: "alice" },
  ])("preserves requester ownership $owner and stored foreign bindings without routing through them", async ({ requester, owner }) => {
    await trackMessages([["D1", "1.0"]]);
    const store = createSlackThreadSessionBindingStore(dataDir);
    const binding = store.setBinding({
      channelId: "D1", threadTs: "1.0", agentId: "main",
      sessionId: "foreign-session", owner: "foreign-owner", source: "agent",
    });
    store.close();
    pairing.enabled = true;
    pairing.resolve.mockReturnValue(requester);
    const bot = await startBot();
    mockHasSession.mockResolvedValue(false);
    await send("D1", "UA", "1.1", "1.0");
    const run = mockRunAgent.mock.calls[0][0];
    expect(run).toMatchObject({ userId: requester, sessionOwnerId: owner, sessionKey: "slack:D1" });
    expect(run.sessionId).toBeUndefined();
    expect(mockResetSession).not.toHaveBeenCalled();
    const persisted = createSlackThreadSessionBindingStore(dataDir);
    try {
      expect(persisted.getBinding("D1", "1.0", "main")).toEqual(binding);
    } finally {
      persisted.close();
    }
    await react("D1", "UA", "1.0");
    expect(mockRunAgent).toHaveBeenLastCalledWith(expect.objectContaining({ userId: requester, sessionKey: "slack:D1" }));
    await bot?.stop();
  });

  it("keeps the proactive reply slot available after a guest replies", async () => {
    await trackMessages([["D1", "1.0"]]);
    pairing.enabled = true;
    pairing.resolve.mockReturnValue(undefined);
    const bot = await startBot();
    try {
      apps[0].client.users.info.mockResolvedValueOnce({ user: { team_id: "T1", is_restricted: true } });
      await send("D1", "UA", "1.1", "1.0");
      expect(mockRunAgent).not.toHaveBeenCalled();
      apps[0].client.users.info.mockResolvedValue({ user: { team_id: "T1" } });
      await send("D1", "UC", "1.2", "1.0");
      expect(mockRunAgent).toHaveBeenCalledOnce();
    } finally {
      await bot?.stop();
    }
  });

  describe("paired participants answering a tracked proactive DM", () => {
    // UA -> alice (no agent access), UB -> bob (has access), UC unpaired, Uhr -> hr (allowlisted, no access).
    async function startPairedBot() {
      await trackMessages([["D1", "1.0"]]);
      pairing.enabled = true;
      pairing.resolve.mockImplementation((_workspace: string, user: string) =>
        ({ UA: "alice", UB: "bob", Uhr: "hr" } as Record<string, string>)[user]
      );
      multiUser.runtime = { db: {} };
      multiUser.accessByUser.add("bob");
      return startBot();
    }
    const answers = {
      reaction: (user: string) => react("D1", user, "1.0"),
      "thread reply": (user: string) => send("D1", user, "1.1", "1.0"),
    };

    it.each(Object.keys(answers) as Array<keyof typeof answers>)(
      "runs a paired %s without agent access as the service actor and logs the fallback",
      async (kind) => {
        const bot = await startPairedBot();
        await answers[kind]("UA");
        expect(mockRunAgent).toHaveBeenCalledOnce();
        const run = mockRunAgent.mock.calls[0][0];
        expect(run.userId).toBeUndefined();
        expect(run.sessionKey).toBe("slack:D1");
        expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
          expect.objectContaining({ channel: "D1", text: "ok", thread_ts: "1.0" })
        );
        expect(mockLoggerWarn).toHaveBeenCalledWith(
          expect.stringContaining("service actor"),
          expect.objectContaining({ requesterId: "alice", agentId: "main", reason: "no agent access" })
        );
        await bot?.stop();
      }
    );

    it.each(Object.keys(answers) as Array<keyof typeof answers>)(
      "keeps a paired %s with agent access running as that user",
      async (kind) => {
        const bot = await startPairedBot();
        await answers[kind]("UB");
        expect(mockRunAgent).toHaveBeenCalledWith(expect.objectContaining({ userId: "bob", sessionKey: "slack:D1" }));
        expect(mockLoggerWarn).not.toHaveBeenCalled();
        await bot?.stop();
      }
    );

    it.each(Object.keys(answers) as Array<keyof typeof answers>)(
      "keeps an unpaired %s on the service actor",
      async (kind) => {
        const bot = await startPairedBot();
        await answers[kind]("UC");
        expect(mockRunAgent).toHaveBeenCalledOnce();
        expect(mockRunAgent.mock.calls[0][0]).toMatchObject({ userId: undefined, sessionKey: "slack:D1" });
        expect(mockLoggerWarn).not.toHaveBeenCalled();
        await bot?.stop();
      }
    );

    it.each(Object.keys(answers) as Array<keyof typeof answers>)(
      "keeps the hard access check for an allowlisted paired %s without access",
      async (kind) => {
        const bot = await startPairedBot();
        await answers[kind]("Uhr");
        expect(mockRunAgent).toHaveBeenCalledWith(expect.objectContaining({ userId: "hr", sessionKey: "main" }));
        expect(mockLoggerWarn).not.toHaveBeenCalled();
        await bot?.stop();
      }
    );

    it("logs a gateway access denial on a reaction as a warning with the reason", async () => {
      const bot = await startPairedBot();
      mockRunAgent.mockRejectedValue(new Error("Agent access denied"));
      await react("D1", "Uhr", "1.0");
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        expect.stringContaining("Reaction denied"),
        expect.objectContaining({ agentId: "main", slackUser: "Uhr", channel: "D1", reason: "Agent access denied" })
      );
      await bot?.stop();
    });

    it("still drops a top-level DM from a paired participant without access", async () => {
      const bot = await startPairedBot();
      await send("D1", "UA", "2.0");
      await react("D1", "UA", "9.9");
      expect(mockRunAgent).not.toHaveBeenCalled();
      await bot?.stop();
    });
  });

  it("acknowledges queued proactive replies without advertising disabled bang commands", async () => {
    await trackMessages([["D1", "1.0"]]);
    const bot = await startBot({ proactiveReplies: { enabled: true, maxReplies: 3 } });
    mockGetActiveRun.mockResolvedValue({ startedAt: 60_000, taskTitle: "Review sales pipeline" });
    mockRunAgent.mockResolvedValue({ payloads: [], meta: { durationMs: 0, sessionId: "session", queued: true } });
    await send("D1", "UA", "1.1", "1.0");
    await send("D1", "UA", "1.2", "1.0");
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledOnce();
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({ channel: "D1", thread_ts: "1.0", text: expect.stringContaining("Your message is queued") }));
    expect(apps[0].client.chat.postMessage.mock.calls[0][0].text).not.toContain("!stop");
    expect(apps[0].client.reactions.add).toHaveBeenCalledWith({ channel: "D1", timestamp: "1.2", name: "hourglass_flowing_sand" });
    for (const [run] of mockRunAgent.mock.calls) {
      await run.onDeferredResult({ result: { payloads: [], meta: { durationMs: 0, sessionId: "session" } } });
    }
    await bot?.stop();
  });

  it("keeps admission caps and treats bang text as an ordinary proactive reply", async () => {
    await trackMessages([["D1", "1.0"]]);
    const bot = await startBot();
    await send("D1", "UA", "2.0");
    await send("D1", "UA", "2.1", "9.9");
    await react("D1", "UA", "9.9");
    expect(mockRunAgent).not.toHaveBeenCalled();
    await send("D1", "UA", "2.2", "1.0", "!new");
    expect(mockRunAgent).toHaveBeenCalledWith(expect.objectContaining({
      message: "!new", sessionKey: "slack:D1",
    }));
    expect(mockResetSession).not.toHaveBeenCalled();
    expect(apps[0].client.chat.postEphemeral).not.toHaveBeenCalled();
    await send("D1", "UA", "2.3", "1.0");
    expect(mockRunAgent).toHaveBeenCalledTimes(1);
    await react("D1", "UA", "1.0");
    await react("D1", "UA", "1.0");
    expect(mockRunAgent).toHaveBeenCalledTimes(3);
    const respond = vi.fn().mockResolvedValue(undefined);
    await getCommandHandler(apps[0], "/new")({
      command: { channel_id: "D1", user_id: "UA" },
      ack: vi.fn().mockResolvedValue(undefined), respond,
    });
    expect(mockRunAgent).toHaveBeenCalledTimes(3);
    expect(respond).toHaveBeenCalledWith(expect.objectContaining({
      text: "No agent is configured for this Slack route.",
    }));
    await bot?.stop();
  });

  it("delivers deferred proactive replies and failures to the original thread", async () => {
    await trackMessages([["D1", "1.0"], ["D1", "2.0"]]);
    const bot = await startBot();
    mockRunAgent.mockResolvedValue({
      payloads: [], meta: { durationMs: 0, sessionId: "session", queued: true },
    });
    await send("D1", "UA", "1.1", "1.0");
    const first = mockRunAgent.mock.calls[0][0];
    expect(first.slackDelivery).toEqual({ channel: "D1", threadTs: "1.0", eventId: "1.1" });
    await first.onDeferredResult({ result: {
      payloads: [{ text: "deferred answer" }], meta: { durationMs: 1, sessionId: "session" },
    } });
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "D1", text: "deferred answer", thread_ts: "1.0" })
    );
    await send("D1", "UA", "2.1", "2.0");
    await mockRunAgent.mock.calls[1][0].onDeferredResult({ error: new Error("provider failed") });
    expect(apps[0].client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "D1", text: "Something went wrong, please try again.", thread_ts: "2.0" })
    );
    await bot?.stop();
  });

  it.each([false, true])("reacts to the inbound message and preserves it after thinking cleanup (background %s)", async (bound) => {
    if (bound) {
      const store = createSlackThreadSessionBindingStore(dataDir);
      store.setBinding({
        channelId: "D1", threadTs: "1.0", agentId: "main", sessionId: "session",
        owner: null, source: "agent",
      });
      store.close();
    }
    mockGetSessionEntry.mockResolvedValue({ sessionId: "session" });
    const bot = await startBot({ allowFrom: undefined });
    const { slackAgentTools } = await import("./agent-tools.js");
    const tool = slackAgentTools().find((tool) => tool.name === "slack.add_reaction")!;
    const reactions = new Set<string>();
    apps[0].client.reactions.add.mockImplementation(async ({ name }) => { reactions.add(name); return {}; });
    apps[0].client.reactions.remove.mockImplementation(async ({ name }) => { reactions.delete(name); return {}; });
    let toolResult: unknown;
    mockRunAgent.mockImplementationOnce(async (run) => {
      toolResult = await tool.execute({ name: "white_check_mark" }, {
        agent, config: {} as never, sessionId: "session",
        userId: run.userId, sessionOwnerId: run.sessionOwnerId, requesterId: run.requesterId,
      });
      return { payloads: [], meta: { durationMs: 1, sessionId: "session" } };
    });
    await send("D1", "UA", "1.1", "1.0");
    expect(toolResult).toEqual({ ok: true });
    expect(mockRunAgent.mock.calls[0][0].background).toBe(bound);
    expect(apps[0].client.reactions.add).toHaveBeenCalledWith({
      name: "white_check_mark", channel: "D1", timestamp: "1.1",
    });
    expect([...reactions]).toEqual(["white_check_mark"]);
    expect(apps[0].client.chat.postMessage).not.toHaveBeenCalled();
    await bot?.stop();
  });

  it("retains queued message targets until deferred completion and rejects overlapping senders", async () => {
    mockGetSessionEntry.mockResolvedValue({ sessionId: "session" });
    const bot = await startBot({ allowFrom: undefined });
    const { slackAgentTools } = await import("./agent-tools.js");
    const tool = slackAgentTools().find((tool) => tool.name === "slack.add_reaction")!;
    mockRunAgent.mockResolvedValue({ payloads: [], meta: { durationMs: 0, sessionId: "session", queued: true } });
    const context = { agent, config: {} as never, sessionId: "session", requesterId: "slack:T1:UA" };
    const reactToMessage = () => tool.execute({ name: "white_check_mark" }, context);
    const complete = (index: number) => mockRunAgent.mock.calls[index][0].onDeferredResult({ result: {
      payloads: [], meta: { durationMs: 1, sessionId: "session" },
    } });
    await send("D1", "UA", "1.1", "1.0");
    expect(await reactToMessage()).toEqual({ ok: true });
    await send("D1", "UA", "1.2", "1.0");
    const ambiguous = await reactToMessage();
    await complete(0);
    const remaining = await reactToMessage();
    await complete(1);
    const expired = await reactToMessage();
    expect(ambiguous).toMatchObject({ ok: false, error: expect.stringContaining("channel and timestamp") });
    expect(remaining).toEqual({ ok: true });
    expect(apps[0].client.reactions.add).toHaveBeenLastCalledWith({
      name: "white_check_mark", channel: "D1", timestamp: "1.2",
    });
    expect(expired).toMatchObject({ ok: false, error: expect.stringContaining("channel and timestamp") });
    await bot?.stop();
  });

  it("never borrows a queued message target for reaction or scheduled runs in the same session", async () => {
    mockGetSessionEntry.mockResolvedValue({ sessionId: "session" });
    const bot = await startBot({ allowFrom: undefined });
    const { slackAgentTools } = await import("./agent-tools.js");
    const tool = slackAgentTools().find((tool) => tool.name === "slack.add_reaction")!;
    mockRunAgent.mockResolvedValueOnce({ payloads: [], meta: { durationMs: 0, sessionId: "session", queued: true } });
    await send("D1", "UA", "1.1", "1.0");
    let reactionResult: unknown;
    mockRunAgent.mockImplementationOnce(async (run) => {
      reactionResult = await tool.execute({ name: "white_check_mark" }, {
        agent, config: {} as never, sessionId: "session", userId: run.userId, requesterId: run.requesterId,
      });
      return { payloads: [], meta: { durationMs: 1, sessionId: "session" } };
    });
    await react("D1", "UA", "1.0");
    const scheduledResult = await tool.execute({ name: "white_check_mark" }, {
      agent, config: {} as never, sessionId: "session",
    });
    await mockRunAgent.mock.calls[0][0].onDeferredResult({ result: {
      payloads: [], meta: { durationMs: 1, sessionId: "session" },
    } });
    expect(mockRunAgent.mock.calls[1][0].sessionKey).toBe("main");
    expect(reactionResult).toMatchObject({ ok: false, error: expect.stringContaining("channel and timestamp") });
    expect(scheduledResult).toMatchObject({ ok: false, error: expect.stringContaining("channel and timestamp") });
    expect(apps[0].client.reactions.add).not.toHaveBeenCalledWith(expect.objectContaining({ name: "white_check_mark" }));
    await bot?.stop();
  });
});

describe("createSlackAgentBot", () => {
  beforeEach(() => {
    apps.length = 0;
    streamHandlers.length = 0;
    vi.clearAllMocks();
    clearAllHistory();
    mockGetSessionEntry.mockResolvedValue(undefined);
    mockClearSessionEntry.mockResolvedValue({
      sessionId: "session",
      updatedAt: 1,
      createdAt: 1,
    });
    mockDeleteSession.mockReturnValue(undefined);
    mockInvalidateHistoryCache.mockResolvedValue(undefined);
    mockRunAgent.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: { durationMs: 1, sessionId: "session" },
    });
  });

  it("returns null when agent has no slack config", async () => {
    const { createSlackAgentBot } = await import("./bot.js");
    const localAgent = {
      id: "a1",
      name: "Agent",
      workspace: "~/ws",
      thinkLevel: "off",
      model: { provider: "test", model: "test" },
      queueMode: "queue",
    } as AgentConfig;

    expect(createSlackAgentBot(localAgent)).toBeNull();
  });

  it("returns null when token is missing", async () => {
    const { createSlackAgentBot } = await import("./bot.js");
    const localAgent = {
      id: "a1",
      name: "Agent",
      workspace: "~/ws",
      thinkLevel: "off",
      model: { provider: "test", model: "test" },
      queueMode: "queue",
      extensions: { slack: { appToken: "xapp-test" } },
    } as AgentConfig;

    expect(createSlackAgentBot(localAgent)).toBeNull();
  });

  it("returns null when appToken is missing", async () => {
    const { createSlackAgentBot } = await import("./bot.js");
    const localAgent = {
      id: "a1",
      name: "Agent",
      workspace: "~/ws",
      thinkLevel: "off",
      model: { provider: "test", model: "test" },
      queueMode: "queue",
      extensions: { slack: { token: "xoxb-test" } },
    } as AgentConfig;

    expect(createSlackAgentBot(localAgent)).toBeNull();
  });

  it('creates a bot with agent.id as agentId (not "slack")', async () => {
    const { createSlackAgentBot } = await import("./bot.js");
    const localAgent = {
      id: "a1",
      name: "Agent",
      workspace: "~/ws",
      thinkLevel: "off",
      model: { provider: "test", model: "test" },
      queueMode: "queue",
      extensions: { slack: { token: "xoxb-test", appToken: "xapp-test" } },
    } as AgentConfig;

    const bot = createSlackAgentBot(localAgent);

    expect(bot).not.toBeNull();
    expect(bot?.agentId).toBe("a1");
    expect(apps[0].config).toMatchObject({
      token: "xoxb-test",
      receiver: receivers[0],
    });
    expect(receivers[0]?.config).toMatchObject({
      appToken: "xapp-test",
      clientPingTimeout: 20000,
    });
    expect(apps[0].command).toHaveBeenCalledWith("/stop", expect.any(Function));
    expect(apps[0].command).not.toHaveBeenCalledWith(
      "/abort",
      expect.any(Function)
    );
  });

  it("routes all channels to the agent when no channels config", async () => {
    const { createSlackAgentBot } = await import("./bot.js");
    const localAgent = {
      id: "a1",
      name: "Agent",
      workspace: "~/ws",
      thinkLevel: "off",
      model: { provider: "test", model: "test" },
      queueMode: "queue",
      extensions: { slack: { token: "xoxb-test", appToken: "xapp-test" } },
    } as AgentConfig;

    const bot = createSlackAgentBot(localAgent);
    await bot?.start();

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        text: "<@Ubot> hello from random channel",
        channel: "C999",
        user: "U1",
        channel_type: "channel",
      },
      client: apps[0].client,
    });

    expect(mockRunAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "a1",
        sessionKey: "slack:C999:1.1",
        source: "slack",
      })
    );
  });

  it.each([
    { name: "default", groupDm: undefined, replies: [true, false] },
    { name: "disabled", groupDm: false as const, replies: [false, false] },
    { name: "listed", groupDm: { allow: ["G234"] }, replies: [true, false] },
    { name: "unlisted", groupDm: { allow: ["G456"] }, replies: [false, false] },
    { name: "empty allowlist", groupDm: { allow: [] }, replies: [false, false] },
    { name: "no mention required", groupDm: { requireMention: false }, replies: [true, true] },
    { name: "no mention required when listed", groupDm: { allow: ["G234"], requireMention: false }, replies: [true, true] },
  ])("routes group DM messages with $name policy", async ({ groupDm, replies }) => {
    const { createSlackAgentBot } = await import("./bot.js");
    const bot = createSlackAgentBot({
      ...agent,
      extensions: { slack: {
        token: "xoxb-test", appToken: "xapp-test", channels: { C1: {} }, groupDm,
      } },
    })!;
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "mage-slack-group-"));
    mockEnsureSession.mockResolvedValue({ sessionId: "session", updatedAt: 1 });
    await bot.start();
    try {
      const app = apps[0];
      const handle = getMessageHandler(app);
      for (const [index, text] of ["<@Ubot> hello", "hello"].entries()) {
        mockRunAgent.mockClear();
        await handle({
          message: { ts: `1.${index + 1}`, text, user: "U123", channel: "G234", channel_type: "mpim" },
          client: app.client,
        });
        expect(mockRunAgent).toHaveBeenCalledTimes(replies[index] ? 1 : 0);
      }
    } finally {
      await bot.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("creates a bot with channels config for per-agent filtering", async () => {
    const { createSlackAgentBot } = await import("./bot.js");
    const localAgent = {
      id: "a1",
      name: "Agent",
      workspace: "~/ws",
      model: { provider: "anthropic", model: "claude" },
      thinkLevel: "off" as const,
      queueMode: "queue" as const,
      extensions: {
        slack: {
          token: "xoxb-test",
          appToken: "xapp-test",
          channels: {
            C1: {
              agent: "a1",
              requireMention: false,
              reactionNotifications: "off",
            },
          },
        },
      },
    } as AgentConfig;

    const bot = createSlackAgentBot(localAgent);
    await bot?.start();

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        text: "ignored",
        channel: "C2",
        user: "U1",
        channel_type: "channel",
      },
      client: apps[0].client,
    });

    expect(mockRunAgent).not.toHaveBeenCalled();

    await messageHandler({
      message: {
        ts: "2.2",
        text: "handled",
        channel: "C1",
        user: "U1",
        channel_type: "channel",
      },
      client: apps[0].client,
    });

    expect(mockRunAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "a1",
        sessionKey: "slack:C1:2.2",
        source: "slack",
      })
    );
  });

  it("creates a bot with DM config", async () => {
    const { createSlackAgentBot } = await import("./bot.js");
    const localAgent = {
      id: "a1",
      name: "Agent",
      workspace: "~/ws",
      model: { provider: "anthropic", model: "claude" },
      thinkLevel: "off" as const,
      queueMode: "queue" as const,
      extensions: {
        slack: {
          token: "xoxb-test",
          appToken: "xapp-test",
          dm: { enabled: true },
        },
      },
    } as AgentConfig;

    const bot = createSlackAgentBot(localAgent);
    await bot?.start();

    const messageHandler = getMessageHandler(apps[0]);
    await messageHandler({
      message: {
        ts: "1.1",
        text: "hello dm",
        channel: "D1",
        user: "U1",
        channel_type: "im",
      },
      client: apps[0].client,
    });

    expect(mockRunAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "a1",
        sessionKey: "main",
        source: "slack",
      })
    );
  });

  it("admits non-allowlisted DM replies to proactive messages up to maxReplies", async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "mage-slack-replies-"));
    const { createSlackAgentBot } = await import("./bot.js");
    const { createProactiveDmNoteStore } = await import("./proactive-dm-notes.js");
    const store = createProactiveDmNoteStore(dataDir);
    store.trackMessage("a1", "D1", "1.0");
    store.close();
    const localAgent = {
      id: "a1",
      name: "Agent",
      workspace: "~/ws",
      model: { provider: "anthropic", model: "claude" },
      thinkLevel: "off" as const,
      queueMode: "queue" as const,
      extensions: {
        slack: {
          token: "xoxb-test",
          appToken: "xapp-test",
          dm: {
            enabled: true,
            allowFrom: ["Uhr"],
            proactiveReplies: { enabled: true, maxReplies: 1 },
            reactionNotifications: "all" as const,
          },
        },
      },
    } as AgentConfig;
    const bot = createSlackAgentBot(localAgent);
    await bot?.start();
    const send = (ts: string, threadTs?: string) =>
      getMessageHandler(apps[0])({
        message: { ts, thread_ts: threadTs, text: "hi", channel: "D1", user: "U9", channel_type: "im" },
        client: apps[0].client,
      });
    const react = (ts: string) =>
      getEventHandler(apps[0], "reaction_added")({
        event: { reaction: "thumbsup", user: "U9", item: { type: "message", channel: "D1", ts } },
        client: apps[0].client,
      });

    await send("2.0"); // top-level: ignored
    await send("2.1", "9.9"); // untracked thread: ignored
    expect(mockRunAgent).not.toHaveBeenCalled();

    apps[0].client.conversations.history.mockResolvedValueOnce({
      messages: [{ ts: "1.0", user: "Ubot", text: "Please confirm your start date." }],
    });
    await react("1.0"); // reaction on proactive message: runs, not counted
    expect(mockRunAgent).toHaveBeenCalledTimes(1);
    expect(mockRunAgent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionKey: "slack:D1",
        message: expect.stringContaining("> Please confirm your start date."),
      })
    );
    expect(apps[0].client.chat.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ channel: "D1", text: "ok", thread_ts: "1.0" })
    );
    await react("5.0"); // reaction elsewhere: ignored
    expect(mockRunAgent).toHaveBeenCalledTimes(1);

    await send("2.2", "1.0"); // first reply: runs
    expect(mockRunAgent).toHaveBeenCalledTimes(2);
    await send("2.3", "1.0"); // over maxReplies: ignored
    expect(mockRunAgent).toHaveBeenCalledTimes(2);
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  it("extensions.slack.threadUnlock unlocks threads in a listed channel", async () => {
    const { createSlackAgentBot } = await import("./bot.js");
    const localAgent = {
      id: "a1",
      name: "Agent",
      workspace: "~/ws",
      model: { provider: "anthropic", model: "claude" },
      thinkLevel: "off" as const,
      queueMode: "queue" as const,
      extensions: {
        slack: {
          token: "xoxb-test",
          appToken: "xapp-test",
          threadUnlock: true,
          channels: { C1: { reactionNotifications: "own" as const } },
        },
      },
    } as AgentConfig;
    const bot = createSlackAgentBot(localAgent);
    await bot?.start();
    for (const [ts, text] of [
      ["1.0", "<@Ubot> start"],
      ["1.1", "follow-up without mention"],
    ]) {
      await getMessageHandler(apps[0])({
        message: {
          ts,
          thread_ts: "1.0",
          text,
          channel: "C1",
          user: "U1",
          channel_type: "channel",
        },
        client: apps[0].client,
      });
    }
    expect(mockRunAgent).toHaveBeenCalledTimes(2);
    await bot?.stop();
  });
});
