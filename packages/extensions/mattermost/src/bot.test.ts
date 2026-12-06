import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GatewayConfigSchema, registerSurfaceLinkService, type RunAgentResult } from "@yoplai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMattermostAgentBot,
  createMattermostBot,
  type MattermostBot,
} from "./bot.js";
import { clearActiveBots, registerComponentBot, verifyMattermostChannel, readMattermostChannelHistory } from "./bot-registry.js";
import { clearMattermostContext, setMattermostContext } from "./context.js";
import { withThreadBindings } from "./thread-session-bindings.js";
import {
  ALICE,
  BOT,
  CHANNEL,
  DM_CHANNEL,
  FakeMattermost,
  FakeSocketFactory,
  OTHER_CHANNEL,
  TOKEN,
  buildFakeContext,
  flush,
} from "./test-fakes.js";

const URL_ = "https://chat.example.test";

function gatewayConfig(
  mattermost: Record<string, unknown> | undefined,
  agentExtra: Record<string, unknown> = {}
) {
  return GatewayConfigSchema.parse({
    version: 2,
    agents: [
      {
        id: "support",
        name: "Support",
        workspace: "~/support",
        model: { provider: "anthropic", model: "claude" },
        ...agentExtra,
      },
      {
        id: "sales",
        name: "Sales",
        workspace: "~/sales",
        model: { provider: "anthropic", model: "claude" },
      },
    ],
    extensions: mattermost ? { mattermost } : {},
  });
}

describe("Mattermost bot", () => {
  let dataDir: string;
  let server: FakeMattermost;
  let sockets: FakeSocketFactory;
  let bot: MattermostBot | null;
  let logs: string[];

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "yoplai-mattermost-bot-")
    );
    server = new FakeMattermost();
    sockets = new FakeSocketFactory();
    bot = null;
    logs = [];
    for (const level of ["log", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logs.push(
          args
            .map((a) =>
              a instanceof Error ? `${a.message} ${a.stack}` : String(a)
            )
            .join(" ")
        );
      });
    }
  });

  afterEach(async () => {
    await bot?.stop();
    clearMattermostContext();
    clearActiveBots();
    vi.restoreAllMocks();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  async function startComponent(
    channels: Record<string, unknown> = { [CHANNEL]: { agent: "support" } },
    extra: Record<string, unknown> = {},
    run?: Parameters<typeof buildFakeContext>[0]["run"]
  ) {
    const config = gatewayConfig({
      enabled: true,
      url: URL_,
      token: TOKEN,
      channels,
      dm: { agent: "sales" },
      ...extra,
    });
    const ctx = buildFakeContext({ config, dataDir, run });
    setMattermostContext(ctx);
    bot = createMattermostBot(config.agents, config.extensions!.mattermost!, {
      fetch: server.fetch,
      createSocket: sockets.create,
    });
    const started = bot!.start();
    await flush();
    sockets.last().open();
    sockets.last().hello("conn-1");
    await started;
    return ctx;
  }

  function userPost(message: string, extra: Record<string, unknown> = {}) {
    return server.addPost({
      channel_id: CHANNEL,
      user_id: ALICE.id,
      message,
      ...extra,
    });
  }

  async function reconnect(connectionId = "conn-2"): Promise<void> {
    await vi.advanceTimersByTimeAsync(1_200);
    sockets.last().open();
    sockets.last().hello(connectionId);
    await vi.advanceTimersByTimeAsync(0);
  }

  it("requires a real mention in a bound channel and suppresses bound commands", async () => {
    const ctx = await startComponent({ [CHANNEL]: { agent: "support", requireMention: false, threadUnlock: true } }, { allowBots: true });
    const submit = vi.fn().mockResolvedValue({ status: "ignored" });
    ctx.submitChannelInput = submit;
    ctx.isChannelBound = ({ channelId }) => channelId === CHANNEL;
    const root = userPost("Check the orchard", { create_at: 1795910401000 });
    const text = userPost("@yoplai Water the pears", { root_id: root.id, create_at: 1795910402000 });
    sockets.last().posted(root, 1);
    await flush();
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      mentioned: false, message: { id: root.id, timestamp: 1795910401000 },
    }));
    sockets.last().posted(text, 2);
    await flush();
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      agentId: "support", text: "Water the pears", mentioned: true,
      route: expect.objectContaining({ ingress: expect.objectContaining({ thread: root.id }) }),
    }));
    sockets.last().posted(userPost("@yoplai !new"), 3);
    await flush();
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ mentioned: false, text: "!new" }));
    sockets.last().posted(userPost("Unknown event type"), 4, { channel_type: "" });
    sockets.last().posted(userPost("@yoplai !pair", { user_id: "other-bot", props: { from_bot: "true" } }), 5);
    await flush();
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ mentioned: false, text: "!pair" }));
    expect(ctx.runs).toHaveLength(0);
    expect(server.created()).toEqual([]);
  });

  it("sends the thread root with author and text on a channel thread reply", async () => {
    const ctx = await startComponent({ [CHANNEL]: { agent: "support" } });
    const submit = vi.fn().mockResolvedValue({ status: "admitted", duplicate: false });
    ctx.submitChannelInput = submit;
    const botRoot = userPost("Nightly backup failed. Retry it?", { user_id: BOT.id, create_at: 1795910401000 });
    sockets.last().posted(userPost("@yoplai yes go", { root_id: botRoot.id, create_at: 1795910402000 }), 1);
    await flush();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      text: "yes go", threadRoot: "Support: Nightly backup failed. Retry it?",
    }));

    const aliceRoot = userPost("Check the orchard", { create_at: 1795910403000 });
    sockets.last().posted(userPost("@yoplai water the pears", { root_id: aliceRoot.id, create_at: 1795910404000 }), 2);
    await flush();
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      text: "water the pears", threadRoot: `${ALICE.username}: Check the orchard`,
    }));

    sockets.last().posted(userPost("@yoplai top level", { create_at: 1795910405000 }), 3);
    await flush();
    expect(submit.mock.lastCall?.[0]).not.toHaveProperty("threadRoot");
  });

  it("verifies private channel membership and imports only one bounded history page", async () => {
    await startComponent({ [CHANNEL]: { agent: "support", users: [ALICE.id] }, [OTHER_CHANNEL]: { agent: "sales" } });
    registerComponentBot(bot!);
    const channel = server.channels.get(CHANNEL)!;
    channel.type = "P";
    const members = new Set([ALICE.id, BOT.id]);
    server.channelMembers.set(CHANNEL, members);
    const unregister = registerSurfaceLinkService({
      baseUrl: "https://gateway.example.test",
      issue: vi.fn(), inspect: vi.fn(), redeem: vi.fn(), resolve: vi.fn(), unlink: vi.fn(),
      list: (owner) => owner === "local-alice"
        ? [{ id: "pair", linkedAt: 1, surface: "mattermost", scope: URL_, externalId: ALICE.id, username: ALICE.username }] : [],
    });
    try {
      const request = { surface: "mattermost", workspace: URL_, channelId: CHANNEL, agentId: "support", owner: "local-alice" } as const;
      expect(await verifyMattermostChannel(request)).toBe(true);
      members.delete(ALICE.id);
      expect(await verifyMattermostChannel(request)).toBe(false);
      expect(await verifyMattermostChannel({ ...request, owner: undefined })).toBe(true);
      members.add(ALICE.id);
      members.delete(BOT.id);
      expect(await verifyMattermostChannel(request)).toBe(false);
      members.add(BOT.id);
      const beforeRouting = server.requests.length;
      expect(await verifyMattermostChannel({ ...request, channelId: OTHER_CHANNEL })).toBe(false);
      expect(await verifyMattermostChannel({ ...request, channelId: "unconfigured" })).toBe(false);
      expect(server.requests).toHaveLength(beforeRouting);
      for (const type of ["D", "G"]) {
        channel.type = type;
        expect(await verifyMattermostChannel(request)).toBe(false);
      }
      channel.type = "P";
      channel.shared = true;
      expect(await verifyMattermostChannel(request)).toBe(false);
      expect(await verifyMattermostChannel({ ...request, owner: undefined, botKey: "component", verifyDestination: true })).toBe(false);
      channel.shared = false;

      const notBefore = 1795910400000;
      const root = userPost("Check the pears", { create_at: notBefore + 1 });
      const thread = userPost("The hose is ready", { create_at: notBefore + 2, root_id: root.id });
      userPost("Before binding", { create_at: notBefore - 1, update_at: notBefore + 2 });
      userPost("The bot's post", { create_at: notBefore + 2, user_id: BOT.id });
      userPost("Excluded sender", { create_at: notBefore + 2, user_id: "stranger" });
      const trigger = userPost("@yoplai Get the plan", { create_at: notBefore + 9 });
      const read = {
        agentId: "support", ingress: { surface: "mattermost", server: URL_, channel: CHANNEL, botKey: "component" } as const,
        notBefore, before: { id: trigger.id, timestamp: trigger.create_at }, limit: 2,
      };
      const before = server.requests.length;
      expect(await readMattermostChannelHistory(read)).toEqual({ more: true, messages: [
        { author: ALICE.id, text: "Check the pears", id: root.id, timestamp: root.create_at },
      ] });
      expect(server.requests.slice(before).map(({ path }) => path)).toEqual([`/channels/${CHANNEL}/posts?since=${notBefore}`]);
      expect(await readMattermostChannelHistory({ ...read, limit: 50, ingress: { ...read.ingress, thread: root.id } })).toEqual({
        more: false, messages: [
          { author: ALICE.id, text: "Check the pears", id: root.id, timestamp: root.create_at },
          { author: ALICE.id, text: "The hose is ready", id: thread.id, timestamp: thread.create_at },
        ],
      });
      const beforeFailure = server.requests.length;
      server.overrides.push({ match: (_method, path) => path.startsWith(`/channels/${CHANNEL}/posts`), reply: { status: 429 } });
      await expect(readMattermostChannelHistory(read)).rejects.toThrow("429");
      expect(server.requests).toHaveLength(beforeFailure + 1);
    } finally {
      unregister();
    }
  });

  it("answers a mention in a configured channel, in a thread under the post", async () => {
    const ctx = await startComponent();
    const post = userPost("@yoplai summarize the week");
    sockets.last().posted(post, 1, { mentions: JSON.stringify([BOT.id]) });
    await flush();

    expect(ctx.runs).toHaveLength(1);
    expect(ctx.runs[0]).toMatchObject({
      agentId: "support",
      message: "summarize the week",
      source: "mattermost",
      sessionKey: `mattermost:${CHANNEL}:${post.id}`,
      sessionId: expect.stringContaining(post.id),
    });
    expect(ctx.runs[0].context).toMatchObject({ kind: "mattermost" });
    expect(server.created()).toEqual([
      { channel_id: CHANNEL, message: "agent-ok", root_id: post.id },
    ]);
    const reactions = server.requests
      .filter((r) => r.path.includes("reactions"))
      .map(
        (r) =>
          `${r.method} ${r.method === "POST" ? (r.body as { emoji_name: string }).emoji_name : r.path.split("/").pop()}`
      );
    expect(reactions).toEqual([
      "POST eyes",
      "DELETE eyes",
      "POST white_check_mark",
    ]);
    expect(
      server.requests.some((r) => r.path === `/users/${BOT.id}/typing`)
    ).toBe(true);
  });

  it("ignores unconfigured channels, missing mentions, bots and itself", async () => {
    const ctx = await startComponent();
    sockets
      .last()
      .posted(
        server.addPost({
          channel_id: OTHER_CHANNEL,
          user_id: ALICE.id,
          message: "@yoplai hi",
        }),
        1
      );
    sockets.last().posted(userPost("no mention here"), 2);
    sockets
      .last()
      .posted(
        userPost("@yoplai from a bot", {
          user_id: "otherbot000000000000000001",
          props: { from_bot: "true" },
        }),
        3
      );
    sockets.last().posted(userPost("@yoplai my own", { user_id: BOT.id }), 4);
    sockets.last().message({ event: "typing", seq: 5, data: {} });
    await flush();
    expect(ctx.runs).toHaveLength(0);
    expect(server.created()).toHaveLength(0);
  });

  it("answers every post when requireMention is false", async () => {
    const ctx = await startComponent({
      [CHANNEL]: { agent: "support", requireMention: false },
    });
    sockets.last().posted(userPost("no mention needed"), 1);
    await flush();
    expect(ctx.runs.map((r) => r.message)).toEqual(["no mention needed"]);
  });

  it("keeps one durable session per thread", async () => {
    const ctx = await startComponent();
    const root = userPost("@yoplai start");
    sockets.last().posted(root, 1);
    await flush();
    const reply = userPost("@yoplai and then?", { root_id: root.id });
    sockets.last().posted(reply, 2);
    await flush();

    expect(ctx.runs).toHaveLength(2);
    expect(ctx.runs[1].sessionKey).toBe(ctx.runs[0].sessionKey);
    expect(ctx.runs[1].sessionId).toBe(ctx.runs[0].sessionId);
    expect(server.created().map((p) => p.root_id)).toEqual([root.id, root.id]);
    const binding = withThreadBindings(dataDir, (store) =>
      store.getBinding(root.id, "support")
    );
    expect(binding).toMatchObject({
      channelId: CHANNEL,
      sessionId: ctx.runs[0].sessionId,
      source: "inbound",
    });
  });

  it("rebinds a thread whose session has disappeared", async () => {
    const ctx = await startComponent();
    withThreadBindings(dataDir, (store) =>
      store.setBinding({
        channelId: CHANNEL,
        rootId: "gone0000000000000000000001",
        agentId: "support",
        sessionId: "deleted",
        source: "inbound",
      })
    );
    sockets
      .last()
      .posted(
        userPost("@yoplai again", { root_id: "gone0000000000000000000001" }),
        1
      );
    await flush();
    expect(ctx.runs[0].sessionId).not.toBe("deleted");
    expect(
      withThreadBindings(dataDir, (s) =>
        s.getBinding("gone0000000000000000000001", "support")
      )?.sessionId
    ).toBe(ctx.runs[0].sessionId);
  });

  it("lifts the mention requirement in a thread the agent started or unlocked", async () => {
    const ctx = await startComponent({
      [CHANNEL]: { agent: "support", threadUnlock: true },
    });
    const root = userPost("@yoplai start");
    sockets.last().posted(root, 1);
    await flush();
    sockets
      .last()
      .posted(userPost("follow-up without mention", { root_id: root.id }), 2);
    await flush();
    expect(ctx.runs.map((r) => r.message)).toEqual([
      "start",
      "follow-up without mention",
    ]);

    withThreadBindings(dataDir, (store) =>
      store.setBinding({
        channelId: CHANNEL,
        rootId: "agentroot00000000000000001",
        agentId: "support",
        sessionId: "s-agent",
        source: "agent",
      })
    );
    sockets
      .last()
      .posted(
        userPost("reply to the agent's thread", {
          root_id: "agentroot00000000000000001",
        }),
        3
      );
    await flush();
    expect(ctx.runs).toHaveLength(3);
  });

  it("answers untagged human replies under its own root with thread context and one session", async () => {
    const ctx = await startComponent({
      [CHANNEL]: { agent: "support", threadUnlock: true },
    });
    const root = server.addPost({
      id: "report000000000000000000001",
      channel_id: CHANNEL,
      user_id: BOT.id,
      message: "Scheduled report: seven requests resolved.",
      create_at: 1_700_000_000_000,
    });
    sockets.last().posted(userPost("Which requests?", { root_id: root.id }), 1);
    await flush();

    expect(ctx.runs).toHaveLength(1);
    expect(ctx.runs[0]).toMatchObject({
      agentId: "support",
      message: "Which requests?",
      sessionKey:
        "mattermost:chan00000000000000000000001:report000000000000000000001",
    });
    expect(ctx.runs[0].context).toMatchObject({
      kind: "mattermost",
      blocks: expect.arrayContaining([
        {
          type: "thread_starter",
          author: "@yoplai",
          content: "Scheduled report: seven requests resolved.",
          timestamp: 1_700_000_000_000,
        },
      ]),
    });
    expect(server.created()).toEqual([
      { channel_id: CHANNEL, message: "agent-ok", root_id: root.id },
    ]);

    sockets.last().posted(userPost("And next week?", { root_id: root.id }), 2);
    await flush();
    expect(ctx.runs.map((run) => run.message)).toEqual([
      "Which requests?",
      "And next week?",
    ]);
    expect(ctx.runs[1].sessionId).toBe(ctx.runs[0].sessionId);
    expect(server.created().map((post) => post.root_id)).toEqual([
      root.id,
      root.id,
    ]);
  });

  it.each([false, undefined])(
    "requires a mention under its own root when threadUnlock is %s",
    async (threadUnlock) => {
      const ctx = await startComponent({
        [CHANNEL]: { agent: "support", threadUnlock },
      });
      const root = userPost("Agent report", { user_id: BOT.id });
      sockets.last().posted(userPost("Follow-up", { root_id: root.id }), 1);
      await flush();
      expect(ctx.runs).toHaveLength(0);
      expect(server.created()).toHaveLength(0);
    }
  );

  it.each([
    { user_id: ALICE.id, props: {} },
    { user_id: "otherbot000000000000000001", props: { from_bot: "true" } },
  ])(
    "requires a mention under another author's root ($user_id)",
    async (author) => {
      const ctx = await startComponent({
        [CHANNEL]: { agent: "support", threadUnlock: true },
      });
      const root = userPost("Another author's report", author);
      sockets.last().posted(userPost("Follow-up", { root_id: root.id }), 1);
      await flush();
      expect(ctx.runs).toHaveLength(0);
      expect(server.created()).toHaveLength(0);
    }
  );

  describe("Durable threadUnlock", () => {
    const durable = async (threadUnlock: boolean | undefined, bound = false, allowBots = false) => {
      const ctx = await startComponent(
        { [CHANNEL]: { agent: "support", threadUnlock } },
        allowBots ? { allowBots } : {}
      );
      const submit = vi.fn().mockResolvedValue({ status: "admitted", duplicate: false });
      ctx.submitChannelInput = submit;
      ctx.isChannelBound = () => bound;
      registerComponentBot(bot!);
      return submit;
    };
    const post = (p: ReturnType<typeof userPost>) =>
      bot!.handleEvent({ event: "posted", data: { post: JSON.stringify(p), sender_name: "@alice", channel_type: "O" } });
    const lastMentioned = (submit: ReturnType<typeof vi.fn>) => submit.mock.lastCall?.[0].mentioned;

    it("treats an untagged human reply under its own root as a mention", async () => {
      const submit = await durable(true);
      const root = userPost("Scheduled report", { user_id: BOT.id });
      await post(userPost("Which requests?", { root_id: root.id }));
      expect(lastMentioned(submit)).toBe(true);
    });

    it("treats an untagged reply as a mention after a mention was admitted in the thread", async () => {
      const submit = await durable(true);
      const root = userPost("Question for nobody");
      await post(userPost("@yoplai look at this", { root_id: root.id }));
      await post(userPost("and this", { root_id: root.id }));
      expect(submit.mock.lastCall?.[0].text).toBe("and this");
      expect(lastMentioned(submit)).toBe(true);
      const top = userPost("@yoplai top level");
      await post(top);
      await post(userPost("reply to the top-level mention", { root_id: top.id }));
      expect(submit.mock.lastCall?.[0].text).toBe("reply to the top-level mention");
      expect(lastMentioned(submit)).toBe(true);
    });

    it("keeps untagged replies under another author's root unmentioned", async () => {
      const submit = await durable(true);
      const root = userPost("Human post");
      await post(userPost("Follow-up", { root_id: root.id }));
      expect(lastMentioned(submit)).toBe(false);
    });

    it.each([false, undefined])("keeps replies unmentioned when threadUnlock is %s", async (flag) => {
      const submit = await durable(flag);
      const root = userPost("Scheduled report", { user_id: BOT.id });
      await post(userPost("Follow-up", { root_id: root.id }));
      expect(lastMentioned(submit)).toBe(false);
    });

    it("keeps replies unmentioned on a room-bound channel", async () => {
      const submit = await durable(true, true);
      const root = userPost("Scheduled report", { user_id: BOT.id });
      await post(userPost("Follow-up", { root_id: root.id }));
      expect(lastMentioned(submit)).toBe(false);
    });

    it("does not unlock a thread from a mention the gateway ignored", async () => {
      const submit = await durable(true);
      submit.mockResolvedValueOnce({ status: "ignored" });
      const root = userPost("Human post");
      await post(userPost("@yoplai", { root_id: root.id }));
      await post(userPost("Follow-up", { root_id: root.id }));
      expect(lastMentioned(submit)).toBe(false);
    });

    it("never adds a synthetic mention for a bot under its own root", async () => {
      const submit = await durable(true, false, true);
      const root = userPost("Scheduled report", { user_id: BOT.id });
      await post(userPost("Bot follow-up", {
        root_id: root.id, user_id: "otherbot000000000000000001", props: { from_bot: "true" },
      }));
      if (submit.mock.calls.length) expect(lastMentioned(submit)).toBe(false);
    });
  });

  it("requires bots to mention even under its own root with threadUnlock", async () => {
    const ctx = await startComponent(
      { [CHANNEL]: { agent: "support", threadUnlock: true } },
      { allowBots: true }
    );
    const root = userPost("Agent report", { user_id: BOT.id });
    sockets.last().posted(
      userPost("Bot follow-up", {
        root_id: root.id,
        user_id: "otherbot000000000000000001",
        props: { from_bot: "true" },
      }),
      1
    );
    await flush();
    expect(ctx.runs).toHaveLength(0);
    expect(server.created()).toHaveLength(0);
  });

  it("accepts replies to agent-created threads even with threadUnlock disabled", async () => {
    const ctx = await startComponent({
      [CHANNEL]: { agent: "support", threadUnlock: false },
    });
    const root = userPost("Agent-created thread", { user_id: BOT.id });
    withThreadBindings(dataDir, (store) =>
      store.setBinding({
        channelId: CHANNEL,
        rootId: root.id,
        agentId: "support",
        sessionId: "s-agent",
        source: "agent",
      })
    );
    sockets.last().posted(userPost("Follow-up", { root_id: root.id }), 1);
    await flush();
    expect(ctx.runs.map((run) => run.message)).toEqual(["Follow-up"]);
    expect(server.created()).toEqual([
      { channel_id: CHANNEL, message: "agent-ok", root_id: root.id },
    ]);
  });

  it.each([404, 500])(
    "fails closed on root fetch %s and still accepts a later mention",
    async (status) => {
      const ctx = await startComponent({
        [CHANNEL]: { agent: "support", threadUnlock: true },
      });
      const root = userPost("Agent report", { user_id: BOT.id });
      server.overrides.push({
        match: (method, path) =>
          method === "GET" && path === `/posts/${root.id}`,
        reply: { status, body: { message: "Root unavailable" } },
      });
      sockets.last().posted(userPost("Follow-up", { root_id: root.id }), 1);
      await flush();
      expect(ctx.runs).toHaveLength(0);
      expect(server.created()).toHaveLength(0);

      sockets
        .last()
        .posted(userPost("@yoplai try again", { root_id: root.id }), 2);
      await flush();
      expect(ctx.runs.map((run) => run.message)).toEqual(["try again"]);
      expect(server.created()).toEqual([
        { channel_id: CHANNEL, message: "agent-ok", root_id: root.id },
      ]);
    }
  );

  it("routes DMs to the dm agent's main session and replies flat", async () => {
    const ctx = await startComponent();
    const dm = server.addPost({
      channel_id: DM_CHANNEL,
      user_id: ALICE.id,
      message: "hello there",
    });
    sockets.last().posted(dm, 1, { channel_type: "D" });
    await flush();
    expect(ctx.runs[0]).toMatchObject({
      agentId: "sales",
      sessionKey: "main",
      message: "hello there",
    });
    expect(ctx.runs[0].sessionId).toBeUndefined();
    expect(server.created()).toEqual([
      { channel_id: DM_CHANNEL, message: "agent-ok" },
    ]);
  });

  it("splits a long answer into several posts in the same thread", async () => {
    const long = "paragraph ".repeat(4_000);
    await startComponent(undefined, {}, () => ({
      payloads: [{ text: long }],
      meta: { durationMs: 1, sessionId: "s" },
    }));
    const post = userPost("@yoplai long please");
    sockets.last().posted(post, 1);
    await flush();
    const created = server.created();
    expect(created.length).toBeGreaterThan(2);
    expect(
      created.every((p) => p.root_id === post.id && p.message.length <= 15_000)
    ).toBe(true);
  });

  it("reports a failed run with ❌ and a message", async () => {
    await startComponent(undefined, {}, () => {
      throw new Error("provider exploded");
    });
    const post = userPost("@yoplai fail");
    sockets.last().posted(post, 1);
    await flush();
    expect(server.created()).toHaveLength(1);
    expect(server.created()[0].root_id).toBe(post.id);
    const lastReaction = server.requests
      .filter((r) => r.method === "POST" && r.path === "/reactions")
      .at(-1);
    expect((lastReaction?.body as { emoji_name: string }).emoji_name).toBe("x");
  });

  it("delivers a queued turn's answer when it comes back", async () => {
    let deferred:
      | ((outcome: { result: RunAgentResult }) => Promise<void> | void)
      | undefined;
    const ctx = await startComponent(undefined, {}, (params) => {
      deferred = params.onDeferredResult as typeof deferred;
      return {
        payloads: [{ text: "queued" }],
        meta: { durationMs: 0, sessionId: "s", queued: true },
      };
    });
    sockets.last().posted(userPost("@yoplai busy?"), 1);
    await flush();
    expect(ctx.runs).toHaveLength(1);
    expect(server.created()).toHaveLength(0);
    await deferred!({
      result: {
        payloads: [{ text: "late answer" }],
        meta: { durationMs: 1, sessionId: "s" },
      },
    });
    expect(server.created().map((p) => p.message)).toEqual(["late answer"]);
  });

  it("clears the thread's session on !new", async () => {
    const ctx = await startComponent();
    const root = userPost("@yoplai start");
    sockets.last().posted(root, 1);
    await flush();
    sockets.last().posted(userPost("@yoplai !new", { root_id: root.id }), 2);
    await flush();
    expect(ctx.runs).toHaveLength(1);
    expect(server.created().at(-1)?.message).toBe(
      "Context cleared, new session started."
    );
    expect(
      withThreadBindings(dataDir, (s) => s.getBinding(root.id, "support"))
    ).toMatchObject({ owner: null, source: "inbound" });
    expect(
      withThreadBindings(dataDir, (s) => s.getBinding(root.id, "support"))?.sessionId
    ).not.toBe(ctx.runs[0].sessionId);
  });

  it("hands inbound files to the agent and uploads files it produces", async () => {
    const ctx = await startComponent(undefined, {}, (params) => {
      params.onEvent?.({
        type: "file_output",
        fileId: "report",
        filename: "report.txt",
        mimeType: "text/plain",
        size: 3,
      });
      return {
        payloads: [{ text: "here it is" }],
        meta: { durationMs: 1, sessionId: "s" },
      };
    });
    const post = userPost("@yoplai read this", {
      file_ids: ["file00000000000000000000001", "file00000000000000000000002"],
      metadata: {
        files: [
          {
            id: "file00000000000000000000001",
            name: "notes.txt",
            extension: "txt",
            size: 2,
          },
          {
            id: "file00000000000000000000002",
            name: "tool.exe",
            extension: "exe",
            size: 2,
          },
        ],
      },
    });
    sockets.last().posted(post, 1);
    await flush();

    expect(ctx.runs[0].attachments).toEqual([
      {
        path: "/media/notes.txt",
        mimeType: "text/plain",
        filename: "notes.txt",
      },
    ]);
    const messages = server.created().map((p) => p.message);
    expect(messages).toContain(
      "Could not process tool.exe: Unsupported file type exe"
    );
    expect(
      server.requests.some((r) => r.method === "POST" && r.path === "/files")
    ).toBe(true);
    expect(
      server
        .created()
        .some((p) => p.file_ids?.length === 1 && p.root_id === post.id)
    ).toBe(true);
    expect(messages).toContain("here it is");
  });

  it("runs a post replayed after a resume only once", async () => {
    const ctx = await startComponent();
    const post = userPost("@yoplai once");
    sockets.last().posted(post, 1);
    sockets.last().posted(post, 1);
    await flush();
    expect(ctx.runs).toHaveLength(1);
  });

  it("shares only verified Mattermost DMs with a confirmed missing link and releases failed claims", async () => {
    const ctx = await startComponent();
    const config = ctx.getConfig();
    ctx.getConfig = () => ({ ...config, extensions: { ...config.extensions, multiUser: { enabled: true, sessionSecret: "mattermost-pairing-test-secret" } } });
    const submit = vi.fn().mockResolvedValue({ status: "admitted", duplicate: false });
    ctx.submitChannelInput = submit;
    const alice = { ...ALICE, email: "alice@example.test" };
    server.users.set(alice.id, alice);
    server.channelMembers.set(DM_CHANNEL, new Set([BOT.id, ALICE.id]));
    const channel = server.channels.get(DM_CHANNEL)!;
    const links = { baseUrl: "https://gateway.example.test",
      issue: vi.fn().mockResolvedValue("https://gateway.example.test/api/surface-links/pair/fixture"),
      inspect: vi.fn(), redeem: vi.fn(), resolve: vi.fn(), unlink: vi.fn(), list: vi.fn(),
    };
    let unregister = registerSurfaceLinkService(links);
    registerComponentBot(bot!);
    const event = (post: ReturnType<typeof userPost>) => bot!.handleEvent({ event: "posted", data: {
      post: JSON.stringify(post), channel_type: "D", sender_name: "@alice",
    } });
    const dmPost = (text = "Where are the pear trays?") => userPost(text, { channel_id: DM_CHANNEL });
    try {
      const first = dmPost();
      await event(first);
      expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
        kind: "dm", message: { id: first.id, timestamp: first.create_at }, requestId: `mm:${URL_}:${first.id}`,
      }));
      expect(ctx.runs).toHaveLength(0);

      await event(dmPost("!pair"));
      expect(links.issue).toHaveBeenCalledOnce();
      expect(submit).toHaveBeenCalledTimes(1);

      channel.type = "G";
      await event(dmPost());
      expect(ctx.runs).toHaveLength(1);
      expect(submit).toHaveBeenCalledTimes(1);
      channel.type = "D";

      unregister();
      await event(dmPost());
      expect(ctx.runs).toHaveLength(2);
      expect(submit).toHaveBeenCalledTimes(1);

      unregister = registerSurfaceLinkService(links);
      const failed = dmPost("Retry the peer check");
      links.resolve.mockImplementationOnce(() => { throw new Error("Pairing lookup failed"); });
      await expect(event(failed)).rejects.toThrow("Pairing lookup failed");
      expect(ctx.runs).toHaveLength(2);
      expect(submit).toHaveBeenCalledTimes(1);
      await event(failed);
      expect(submit).toHaveBeenCalledTimes(2);

      submit.mockResolvedValueOnce({ status: "not_durable" });
      await event(dmPost());
      expect(submit).toHaveBeenCalledTimes(3);
      expect(ctx.runs).toHaveLength(3);
    } finally {
      unregister();
    }
  });

  it("uses the DM route for unconfigured groups across live and reconnect events", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    try {
      const ctx = await startComponent({}, { dm: { agent: "sales", allowFrom: [ALICE.id] } });
      server.channels.get(CHANNEL)!.type = "G";
      registerComponentBot(bot!);
      const submit = vi.fn().mockResolvedValue({ status: "admitted", duplicate: false });
      const command = vi.fn().mockResolvedValue({ status: "stopped" });
      ctx.submitChannelInput = submit;
      ctx.submitChannelCommand = command;
      const first = userPost("@yoplai first group mention");
      sockets.last().posted(first, 1, { channel_type: "G" });
      await vi.advanceTimersByTimeAsync(0);
      expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
        kind: "group", agentId: "sales", text: "first group mention", mentioned: true,
      }));

      sockets.last().drop();
      const denied = userPost("Do not import my message", { user_id: "unlisted-user", create_at: Date.now() + 100 });
      const allowed = userPost("Use the blue canopy", { create_at: denied.create_at + 1 });
      const missed = userPost("@yoplai recovered group mention", { create_at: denied.create_at + 2 });
      await reconnect();
      const live = userPost("@yoplai next live group mention", { create_at: missed.create_at + 1 });
      sockets.last().posted(live, 2, { channel_type: "G" });
      await vi.advanceTimersByTimeAsync(0);
      const inputs = submit.mock.calls.map(([input]) => input);
      expect(inputs.filter(({ mentioned }) => mentioned).map(({ kind, text }) => [kind, text])).toEqual([
        ["group", "first group mention"], ["group", "recovered group mention"], ["group", "next live group mention"],
      ]);
      expect(await readMattermostChannelHistory({
        agentId: "sales", kind: "group", ingress: inputs[0].route.ingress,
        notBefore: first.create_at, after: { id: first.id, timestamp: first.create_at },
        before: { id: missed.id, timestamp: missed.create_at }, limit: 50,
      })).toEqual({ more: false, messages: [{ id: allowed.id, timestamp: allowed.create_at, author: "alice", text: "Use the blue canopy" }] });

      const stop = userPost("!stop", { user_id: "unlisted-user", root_id: first.id });
      sockets.last().posted(stop, 3, { channel_type: "G" });
      await vi.advanceTimersByTimeAsync(0);
      expect(command).toHaveBeenLastCalledWith(expect.objectContaining({
        kind: "group", command: "stop", actor: expect.objectContaining({ id: "unlisted-user" }),
        route: expect.objectContaining({ ingress: expect.objectContaining({ thread: first.id }) }),
      }));
      expect(server.created()).toEqual([{ channel_id: CHANNEL, root_id: first.id, message: "Stopped." }]);

      submit.mockResolvedValueOnce({ status: "not_durable" });
      sockets.last().posted(userPost("@yoplai no legacy fallback"), 4, { channel_type: "G" });
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.runs).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks current usernames when reading DM-served group history", async () => {
    const ctx = await startComponent({}, { dm: { agent: "sales", allowFrom: ["@alice", "reid"] } });
    server.channels.get(CHANNEL)!.type = "G";
    const reid = { id: "reid-user", username: "reid" };
    server.users.set(reid.id, reid);
    ctx.submitChannelInput = vi.fn().mockResolvedValue({ status: "admitted", duplicate: false });
    registerComponentBot(bot!);
    const first = userPost("@yoplai start the group", { create_at: 1000 });
    await bot!.handleEvent({ event: "posted", data: { post: JSON.stringify(first), sender_name: "@alice", channel_type: "G" } });
    server.users.set(ALICE.id, { ...ALICE, username: "renamed" });
    userPost("No longer allowed", { create_at: 1001 });
    const missed = userPost("Reid's missed update", { create_at: 1002, user_id: reid.id });
    const trigger = userPost("@yoplai catch me up", { create_at: 1003, user_id: reid.id });
    expect(await readMattermostChannelHistory({
      kind: "group", agentId: "sales", ingress: { surface: "mattermost", server: URL_, botKey: "component", channel: CHANNEL },
      after: { id: first.id, timestamp: first.create_at }, notBefore: first.create_at,
      before: { id: trigger.id, timestamp: trigger.create_at }, limit: 50,
    })).toEqual({ more: false, messages: [{ id: missed.id, timestamp: 1002, text: "Reid's missed update", author: "reid" }] });
  });

  it("classifies a configured group first seen during reconnect catch-up", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    try {
      const ctx = await startComponent({ [CHANNEL]: { agent: "support" } });
      server.channels.get(CHANNEL)!.type = "G";
      const submit = vi.fn().mockResolvedValue({ status: "admitted", duplicate: false });
      ctx.submitChannelInput = submit;
      sockets.last().drop();
      userPost("@yoplai found in catch-up");
      await reconnect();
      expect(submit).toHaveBeenCalledWith(expect.objectContaining({ kind: "group", agentId: "support", text: "found in catch-up" }));
      expect(ctx.runs).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("catches up missed posts over REST after a reconnect the server could not resume", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    try {
      const ctx = await startComponent();
      const seenBefore = userPost("@yoplai before the drop");
      sockets.last().posted(seenBefore, 1);
      await vi.advanceTimersByTimeAsync(0);
      sockets.last().drop();

      // Posted while disconnected: only REST can see it.
      const missed = userPost("@yoplai while you were away", {
        create_at: Date.now() + 500,
      });
      await reconnect();
      await vi.runOnlyPendingTimersAsync();

      expect(
        server.requests.some((r) =>
          r.path.startsWith(`/channels/${CHANNEL}/posts?since=`)
        )
      ).toBe(true);
      expect(ctx.runs.map((r) => r.message)).toEqual([
        "before the drop",
        "while you were away",
      ]);
      expect(ctx.runs[1].sessionKey).toBe(`mattermost:${CHANNEL}:${missed.id}`);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers recovered channel posts allowed by canonical username", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    try {
      const ctx = await startComponent({
        [CHANNEL]: { agent: "support", users: ["alice"] },
      });
      sockets.last().drop();
      userPost("@yoplai recovered by username");
      await reconnect();
      expect(ctx.runs.map((run) => run.message)).toEqual([
        "recovered by username",
      ]);
      expect(server.created().map((post) => post.message)).toEqual(["agent-ok"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers recovered DMs allowed by username", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    try {
      const ctx = await startComponent(undefined, {
        dm: { agent: "sales", allowFrom: ["alice"] },
      });
      sockets.last().posted(userPost("live dm", { channel_id: DM_CHANNEL }), 1, {
        channel_type: "D",
      });
      await vi.advanceTimersByTimeAsync(0);
      sockets.last().drop();
      userPost("recovered dm", { channel_id: DM_CHANNEL });
      await reconnect();
      expect(ctx.runs.map((run) => run.message)).toEqual([
        "live dm",
        "recovered dm",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a rejected recovered post available after username lookup recovers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    try {
      const ctx = await startComponent({
        [CHANNEL]: { agent: "support", users: ["alice"] },
      });
      sockets.last().drop();
      userPost("@yoplai retry the sender lookup");
      server.overrides.push({
        match: (method, path) => method === "GET" && path === `/users/${ALICE.id}`,
        reply: { status: 404 },
      });
      await reconnect();
      expect(ctx.runs).toHaveLength(0);
      expect(
        logs.some((line) => line.includes("Could not resolve sender username"))
      ).toBe(true);

      sockets.last().drop();
      await reconnect("conn-3");
      expect(ctx.runs.map((run) => run.message)).toEqual([
        "retry the sender lookup",
      ]);
      expect(server.created().map((post) => post.message)).toEqual(["agent-ok"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still accepts recovered id-authorized posts when username lookup fails", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    try {
      const ctx = await startComponent({
        [CHANNEL]: { agent: "support", users: [ALICE.id] },
      });
      sockets.last().drop();
      userPost("@yoplai allowed by id");
      server.overrides.push({
        match: (method, path) => method === "GET" && path === `/users/${ALICE.id}`,
        reply: { status: 404 },
      });
      await reconnect();
      expect(ctx.runs.map((run) => run.message)).toEqual(["allowed by id"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores recovered posts from a username outside the allowlist", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    try {
      const ctx = await startComponent({
        [CHANNEL]: { agent: "support", users: ["bob"] },
      });
      sockets.last().drop();
      userPost("@yoplai Alice is not Bob");
      await reconnect();
      expect(ctx.runs).toHaveLength(0);
      expect(server.created()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs overlapping live and recovered delivery only once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    try {
      const ctx = await startComponent({
        [CHANNEL]: { agent: "support", users: ["alice"] },
      });
      sockets.last().drop();
      const missed = userPost("@yoplai delivered both ways");
      await vi.advanceTimersByTimeAsync(1_200);
      sockets.last().open();
      sockets.last().hello("conn-2");
      sockets.last().posted(missed, 1);
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.runs.map((run) => run.message)).toEqual(["delivered both ways"]);
      expect(server.created().map((post) => post.message)).toEqual(["agent-ok"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers a post from the silent gap once after failed reconnect attempts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    vi.setSystemTime(1_000_000);
    try {
      const ctx = await startComponent();
      await vi.advanceTimersByTimeAsync(5_000);
      sockets.last().message({ event: "typing", seq: 1, data: {} });
      const missed = userPost("@yoplai during the silent gap", {
        create_at: 1_010_000,
      });
      await vi.advanceTimersByTimeAsync(85_000);
      expect(sockets.last().terminated).toBe(true);
      await vi.advanceTimersByTimeAsync(1_200);
      sockets.last().open();
      sockets.last().drop();
      await vi.advanceTimersByTimeAsync(2_400);
      sockets.last().open();
      sockets.last().hello("conn-2");
      await vi.advanceTimersByTimeAsync(0);

      expect(
        server.requests
          .filter((request) => request.path.includes("/posts?since="))
          .map((request) => request.path)
      ).toEqual([`/channels/${CHANNEL}/posts?since=1000000`]);
      sockets.last().posted(missed, 1);
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.runs.map((run) => run.message)).toEqual(["during the silent gap"]);
      expect(server.created().map((post) => post.message)).toEqual(["agent-ok"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps silent-gap catch-up to ten minutes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    vi.setSystemTime(1_000_000);
    try {
      const ctx = await startComponent();
      await vi.advanceTimersByTimeAsync(5_000);
      sockets.last().message({ event: "typing", seq: 1, data: {} });
      userPost("@yoplai too old", { create_at: 1_010_000 });
      userPost("@yoplai still fresh", { create_at: 1_704_000 });
      await vi.advanceTimersByTimeAsync(700_000);
      sockets.last().open();
      sockets.last().hello("conn-2");
      await vi.advanceTimersByTimeAsync(0);

      expect(
        server.requests
          .filter((request) => request.path.includes("/posts?since="))
          .map((request) => request.path)
      ).toEqual([`/channels/${CHANNEL}/posts?since=1105000`]);
      expect(ctx.runs.map((run) => run.message)).toEqual(["still fresh"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips REST catch-up after a successful socket resume", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    try {
      const ctx = await startComponent();
      sockets.last().drop();
      const missed = userPost("@yoplai replayed by the server");
      await reconnect("conn-1");
      expect(
        server.requests.some((request) => request.path.includes("/posts?since="))
      ).toBe(false);
      expect(ctx.runs).toHaveLength(0);
      sockets.last().posted(missed, 1);
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.runs.map((run) => run.message)).toEqual(["replayed by the server"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["shared", "per-agent"])(
    "explains a team URL when the %s bot starts",
    async (mode) => {
      const settings = { url: `${URL_}/finance`, token: TOKEN };
      const config =
        mode === "shared"
          ? gatewayConfig(settings)
          : gatewayConfig(undefined, { extensions: { mattermost: settings } });
      setMattermostContext(buildFakeContext({ config, dataDir }));
      const options = {
        fetch: async () =>
          new Response(`<!doctype html><html>${TOKEN}</html>`, {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
        createSocket: sockets.create,
      };
      bot =
        mode === "shared"
          ? createMattermostBot(
              config.agents,
              config.extensions!.mattermost!,
              options
            )
          : createMattermostAgentBot(config.agents[0], options);
      await expect(bot!.start()).rejects.toThrow(
        "Mattermost url returned HTML, not the API. Use the server root (e.g. https://chat.example.com), not a team URL; the team comes from the bot's team membership and channel IDs."
      );
      expect(logs.join("\n")).not.toContain(TOKEN);
    }
  );

  it("never writes the token to the logs, even when everything fails", async () => {
    server.overrides.push({
      match: () => true,
      reply: { status: 401, body: { message: "Invalid or expired session" } },
    });
    const config = gatewayConfig({
      enabled: true,
      url: URL_,
      token: TOKEN,
      channels: { [CHANNEL]: { agent: "support" } },
    });
    setMattermostContext(buildFakeContext({ config, dataDir }));
    bot = createMattermostBot(config.agents, config.extensions!.mattermost!, {
      fetch: server.fetch,
      createSocket: sockets.create,
    });
    await expect(bot!.start()).rejects.toThrow("401");

    // Now a run that fails after startup, with an error carrying the request.
    const ctx = await startComponent(undefined, {}, () => {
      throw new Error("upstream said no");
    });
    sockets.last().fail("Unexpected server response: 401");
    sockets.last().posted(userPost("@yoplai x"), 1);
    await flush();
    expect(ctx.runs.length).toBeLessThanOrEqual(1);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join("\n")).not.toContain(TOKEN);
  });

  it("unlocks its own root posts with a per-agent bot account", async () => {
    const agentBot = {
      id: "supportbot00000000000000001",
      username: "support-bot",
    };
    server.users.set(agentBot.id, agentBot);
    server.overrides.push({
      match: (method, path) => method === "GET" && path === "/users/me",
      reply: { body: agentBot },
    });
    const config = gatewayConfig(undefined, {
      extensions: { mattermost: {
        url: URL_,
        token: TOKEN,
        channels: { [CHANNEL]: { threadUnlock: true } },
      } },
    });
    const ctx = buildFakeContext({ config, dataDir });
    setMattermostContext(ctx);
    bot = createMattermostAgentBot(config.agents[0], {
      fetch: server.fetch,
      createSocket: sockets.create,
    });
    const started = bot!.start();
    await flush();
    sockets.last().open();
    sockets.last().hello("conn-1");
    await started;

    const root = userPost("Per-agent report", { user_id: agentBot.id });
    sockets.last().posted(userPost("Follow-up", { root_id: root.id }), 1);
    await flush();
    expect(ctx.runs.map((run) => [run.agentId, run.message])).toEqual([
      ["support", "Follow-up"],
    ]);
    expect(server.created()).toEqual([
      { channel_id: CHANNEL, message: "agent-ok", root_id: root.id },
    ]);
  });

  it("serves only the agent's own channels with a per-agent bot", async () => {
    const config = gatewayConfig(undefined, {
      extensions: { mattermost: {
        url: URL_,
        token: TOKEN,
        channels: { [CHANNEL]: { requireMention: false } },
      } },
    });
    const ctx = buildFakeContext({ config, dataDir });
    setMattermostContext(ctx);
    bot = createMattermostAgentBot(config.agents[0], {
      fetch: server.fetch,
      createSocket: sockets.create,
    });
    const started = bot!.start();
    await flush();
    sockets.last().open();
    sockets.last().hello("conn-1");
    await started;

    sockets.last().posted(userPost("hello support"), 1);
    sockets
      .last()
      .posted(
        server.addPost({
          channel_id: OTHER_CHANNEL,
          user_id: ALICE.id,
          message: "@yoplai elsewhere",
        }),
        2
      );
    sockets
      .last()
      .posted(
        server.addPost({
          channel_id: DM_CHANNEL,
          user_id: ALICE.id,
          message: "dm",
        }),
        3,
        { channel_type: "D" }
      );
    await flush();
    expect(ctx.runs.map((r) => [r.agentId, r.message])).toEqual([
      ["support", "hello support"],
    ]);
  });

  describe("Durable working reaction", () => {
    const reactionCalls = () => server.requests
      .filter((r) => r.path.includes("reactions"))
      .map((r) => `${r.method} ${r.method === "POST" ? (r.body as { emoji_name: string }).emoji_name : r.path.split("/").pop()}`);
    const turn = () => {
      let settle!: (outcome: "done" | "failed" | "stopped") => void;
      const settled = new Promise<"done" | "failed" | "stopped">((resolve) => { settle = resolve; });
      return { settle, admission: { status: "admitted" as const, duplicate: false, settled } };
    };

    it.each([["done", "POST white_check_mark"], ["stopped", "POST white_check_mark"], ["failed", "POST x"]] as const)(
      "puts 👀 on a channel post that starts a turn and swaps it when the turn %s", async (outcome, verdict) => {
        const ctx = await startComponent({ [CHANNEL]: { agent: "support" } });
        const { settle, admission } = turn();
        ctx.submitChannelInput = vi.fn().mockResolvedValue(admission);
        sockets.last().posted(userPost("@yoplai summarize the week"), 1);
        await flush();
        expect(reactionCalls()).toEqual(["POST eyes"]);
        settle(outcome);
        await flush();
        expect(reactionCalls()).toEqual(["POST eyes", "DELETE eyes", verdict]);
      });

    it("adds no reaction to a context-only, duplicate or non-observed channel post", async () => {
      const ctx = await startComponent({ [CHANNEL]: { agent: "support" } });
      const submit = vi.fn()
        .mockResolvedValueOnce({ status: "ignored" })
        .mockResolvedValueOnce({ status: "admitted", duplicate: true })
        .mockResolvedValueOnce({ status: "admitted", duplicate: false });
      ctx.submitChannelInput = submit;
      for (const id of [1, 2, 3]) {
        sockets.last().posted(userPost("@yoplai post " + id), id);
        await flush();
      }
      expect(submit).toHaveBeenCalledTimes(3);
      expect(reactionCalls()).toEqual([]);
    });

    it("adds no reaction when acknowledgeMessages is false", async () => {
      const ctx = await startComponent({ [CHANNEL]: { agent: "support" } }, { acknowledgeMessages: false });
      const { settle, admission } = turn();
      ctx.submitChannelInput = vi.fn().mockResolvedValue(admission);
      sockets.last().posted(userPost("@yoplai summarize the week"), 1);
      await flush();
      settle("done");
      await flush();
      expect(reactionCalls()).toEqual([]);
    });

    async function withDm(submit: ReturnType<typeof vi.fn>, run: (dm: (text: string) => Promise<void>) => Promise<void>) {
      const ctx = await startComponent();
      const config = ctx.getConfig();
      ctx.getConfig = () => ({ ...config, extensions: { ...config.extensions, multiUser: { enabled: true, sessionSecret: "mattermost-pairing-test-secret" } } });
      ctx.submitChannelInput = submit;
      const alice = { ...ALICE, email: "alice@example.test" };
      server.users.set(alice.id, alice);
      server.channelMembers.set(DM_CHANNEL, new Set([BOT.id, ALICE.id]));
      const unregister = registerSurfaceLinkService({
        baseUrl: "https://gateway.example.test", issue: vi.fn(), inspect: vi.fn(), redeem: vi.fn(), resolve: vi.fn(), unlink: vi.fn(), list: vi.fn(),
      });
      registerComponentBot(bot!);
      try {
        await run(async (text) => {
          const post = userPost(text, { channel_id: DM_CHANNEL });
          await bot!.handleEvent({ event: "posted", data: { post: JSON.stringify(post), channel_type: "D", sender_name: "@alice" } });
          await flush();
        });
      } finally {
        unregister();
      }
    }

    it("puts 👀 on a Durable DM post and swaps it when the turn ends", async () => {
      const { settle, admission } = turn();
      await withDm(vi.fn().mockResolvedValue(admission), async (dm) => {
        await dm("Where are the pear trays?");
        expect(reactionCalls()).toEqual(["POST eyes"]);
        settle("done");
        await flush();
        expect(reactionCalls()).toEqual(["POST eyes", "DELETE eyes", "POST white_check_mark"]);
      });
    });

    it("adds no reaction to an ignored, duplicate or non-observed DM post", async () => {
      const submit = vi.fn()
        .mockResolvedValueOnce({ status: "ignored" })
        .mockResolvedValueOnce({ status: "admitted", duplicate: true })
        .mockResolvedValueOnce({ status: "admitted", duplicate: false });
      await withDm(submit, async (dm) => {
        for (const text of ["one", "two", "three"]) await dm(text);
        expect(submit).toHaveBeenCalledTimes(3);
        expect(reactionCalls()).toEqual([]);
      });
    });
  });
});
