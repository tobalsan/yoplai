import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createSession, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentRuntime, ChannelHistoryRequest, ChannelInput, ChannelMessageInput, DeliverySink, ExtensionContext, FeedWindow } from "@yoplai/shared";
import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryDoc } from "../durable/memory.js";
import { ThreadMap } from "../durable/state.js";
import { durableStorePath } from "../durable/store-path.js";
import { claudeModel, stubMaintenanceProvider } from "../test-utils/maintenance-provider.js";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";
import { runtimeFixture } from "../test-utils/durable-runtime.js";

type Gateway = Awaited<ReturnType<typeof startDurableTestGateway>>;
type User = Parameters<Gateway["request"]>[0];

function json(method: "POST" | "PUT", body: object) {
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

async function createRoom(gateway: Gateway, owner: User) {
  const project = await gateway.request(owner, "/api/chat-projects", json("POST", { name: "Orchard" }));
  expect(project.ok).toBe(true);
  const { id } = await project.json() as { id: string };
  const room = "/api/rooms/" + id;
  expect((await gateway.request(owner, room + "/agents", json("POST", { agentId: "pilot" }))).ok).toBe(true);
  return { id, room, channels: room + "/channels" };
}

const channel = { surface: "slack", workspace: "T-orchard", channelId: "C-planning" } as const;
const discordChannel = { surface: "discord", workspace: "401", channelId: "415" } as const;
type TestChannel = typeof channel | typeof discordChannel;

describe("Room channel bindings", () => {
  let ctx!: ExtensionContext;
  let gateway: Gateway;
  beforeEach(async () => {
    gateway = await startDurableTestGateway({ multiUser: true, startChannels(context) { ctx = context; } });
    return () => gateway.close();
  });

  it("lets the owner manage verified bindings and lets room members list them", async () => {
    const alice = gateway.accountId("alice");
    ctx.registerChannelVerifier?.("slack", ({ owner, agentId, workspace, channelId }) =>
      owner === alice && agentId === "pilot" && workspace === "T-orchard" && channelId === "C-planning",
    );
    const { id, room, channels } = await createRoom(gateway, "alice");
    const other = await createRoom(gateway, "alice");
    expect((await gateway.request("alice", room + "/members", json("POST", { userId: gateway.accountId("bob") }))).ok).toBe(true);
    const bind = json("PUT", channel);
    expect((await gateway.request("bob", channels, bind)).status).toBe(403);
    expect((await gateway.request("carol", channels, bind)).status).toBe(404);
    expect((await gateway.request("carol", channels)).status).toBe(404);
    for (const channelId of ["D-private", "G-group", "C-bot-absent"]) {
      expect((await gateway.request("alice", channels, json("PUT", { ...channel, channelId }))).status).toBe(400);
    }

    const response = await gateway.request("alice", channels, bind);
    expect(response.status).toBe(200);
    const binding = await response.json() as { id: string };
    expect(binding).toMatchObject({ ...channel, roomId: id, boundBy: alice });
    expect(await (await gateway.request("alice", channels, bind)).json()).toEqual(binding);
    expect(await (await gateway.request("bob", channels)).json()).toEqual({ items: [binding] });
    expect((await gateway.request("alice", other.channels, bind)).status).toBe(409);
    const remove = { method: "DELETE" };
    expect((await gateway.request("bob", channels + "/" + binding.id, remove)).status).toBe(403);
    expect((await gateway.request("alice", channels + "/" + binding.id, remove)).status).toBe(200);
    expect(await (await gateway.request("bob", channels)).json()).toEqual({ items: [] });
    const rebound = await gateway.request("alice", channels, bind);
    expect(rebound.status).toBe(200);
    expect(await rebound.json()).not.toMatchObject({ id: binding.id });
    expect((await gateway.request("alice", "/api/chat-projects/" + id, remove)).status).toBe(200);
    expect((await gateway.request("alice", other.channels, bind)).status).toBe(200);
  });
});

function mention(timestamp: number, overrides: Partial<ChannelMessageInput> = {}, address: TestChannel = channel): ChannelMessageInput {
  const id = address.surface === "discord" ? String(timestamp) : (timestamp / 1000).toFixed(6);
  const place = address.surface === "slack" ? { surface: "slack", team: address.workspace } as const
    : { surface: "discord", guild: address.workspace } as const;
  return {
    agentId: "pilot", surface: address.surface, requestId: "event-orchard",
    message: { id, timestamp }, mentioned: true,
    actor: { ...place, id: "U-morgan", name: "Morgan" },
    route: { sink: address.surface, destination: { channel: address.channelId }, ingress: {
      ...place, botKey: "pilot", channel: address.channelId,
    } },
    text: "Check the pear trees.", ...overrides,
  };
}

async function channelGateway(options: Parameters<typeof startDurableTestGateway>[0] = {}, surface: TestChannel["surface"] = "slack") {
  let ctx!: ExtensionContext;
  const posts: Parameters<DeliverySink>[0][] = [];
  let verified = true;
  let now = Date.UTC(2026, 10, 29);
  const gateway = await startDurableTestGateway({
    now: () => now, ...options,
    async startChannels(context, home) {
      ctx = context;
      ctx.registerChannelVerifier?.(surface, () => verified);
      ctx.registerDeliverySink(surface, (post) => {
        posts.push(post);
        return Promise.resolve({ receipt: "orchard-receipt" });
      });
      return options.startChannels?.(context, home);
    },
  });
  return {
    ...gateway, posts,
    setVerified(value: boolean) { verified = value; },
    advance(ms = 1000) { return now += ms; },
    submit: (input: ChannelInput) => ctx.submitChannelInput!(input),
    async feed(user: User, room: string) {
      const response = await gateway.request(user, room + "/feed");
      expect(response.status).toBe(200);
      return (await response.json() as FeedWindow).items;
    },
  };
}

it.each([channel, discordChannel])("routes each mentioned $surface channel message once across retries and restart", async (address) => {
  const gateway = await channelGateway({ enableDurableMode: false }, address.surface);
  try {
    const { room, channels } = await createRoom(gateway, "local");
    const input = mention(gateway.advance(), {}, address);
    gateway.script("The seedlings are ready.", "Check again tomorrow.");
    expect(await gateway.submit(input)).toEqual({ status: "not_durable" });
    expect((await gateway.request("local", channels, json("PUT", address))).ok).toBe(true);
    expect(await gateway.submit({ ...input, mentioned: false })).toEqual({ status: "ignored" });
    expect(await gateway.submit({ ...input, agentId: "unknown" })).toEqual({ status: "ignored" });
    expect(await gateway.feed("local", room)).toEqual([]);
    expect(gateway.callCount()).toBe(0);

    expect(await gateway.submit(input)).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    expect(gateway.posts[0]).toMatchObject({ text: "The seedlings are ready.", durable: { ingress: {
      channel: address.channelId, replyUnder: input.message?.id,
    } } });
    expect(gateway.posts[0].durable?.feedUrl).toBeUndefined();
    expect(await gateway.submit({ ...input, requestId: "different-channel-event" })).toEqual({ status: "admitted", duplicate: true });
    await gateway.restart();
    expect(await gateway.submit(input)).toEqual({ status: "admitted", duplicate: true });
    await vi.waitFor(async () => expect(await gateway.feed("local", room)).toMatchObject([
      { role: "user", sender: "Morgan", surface: address.surface, text: "Check the pear trees." },
      { role: "assistant", text: "The seedlings are ready." },
    ]));
    expect(gateway.callCount()).toBe(1);
    expect(gateway.posts).toHaveLength(1);

    expect(await gateway.submit(mention(gateway.advance(), {}, address))).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(2));
    expect(gateway.callCount()).toBe(2);
  } finally {
    await gateway.close();
  }
});

function modelUserText(gateway: Gateway, call: number) {
  return JSON.stringify(gateway.requests[call]?.messages.filter(({ role }) => role === "user"));
}

it("imports missed messages only between admitted mentions and keeps them out of the room feed", async () => {
  const reads: ChannelHistoryRequest[] = [];
  const gateway = await channelGateway({
    startChannels(ctx) {
      ctx.registerChannelHistoryReader?.("slack", (read) => {
        reads.push(read);
        if (reads.length > 1) throw new Error("history unavailable");
        return {
          messages: [
            { id: "old", timestamp: read.notBefore - 1, author: "Jules", text: "PRE_BINDING" },
            { id: "missed-a", timestamp: read.before.timestamp - 300, author: "Jules", text: "The north bed needs water." },
            { id: "missed-b", timestamp: read.before.timestamp - 200, author: "Morgan", text: "The rain gauge is empty." },
            { id: "missed-c", timestamp: read.before.timestamp - 100, author: "Casey", text: "The hose is connected." },
          ],
          more: true,
        };
      });
    },
  });
  try {
    const { room, channels } = await createRoom(gateway, "local");
    expect((await gateway.request("local", channels, json("PUT", channel))).ok).toBe(true);
    gateway.script("First turn.", "Second turn.", "Third turn.", "Late turn.", "Fourth turn.");
    const first = mention(gateway.advance());
    const second = mention(gateway.advance());
    const late = mention(second.message.timestamp - 500, { message: { id: "late-distinct", timestamp: second.message.timestamp - 500 } });
    const third = mention(gateway.advance());
    const fourth = mention(gateway.advance());
    await gateway.submit(first);
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    expect(reads).toEqual([]);

    await gateway.submit(second);
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(2));
    expect(reads).toMatchObject([{ after: first.message, before: second.message, limit: 50 }]);
    expect(modelUserText(gateway, 1)).toContain("The north bed needs water.");
    expect(modelUserText(gateway, 1)).toContain("The rain gauge is empty.");
    expect(modelUserText(gateway, 1)).toContain("The hose is connected.");
    expect(modelUserText(gateway, 1)).toContain("more messages omitted");
    expect(modelUserText(gateway, 1)).not.toContain("PRE_BINDING");
    const feed = JSON.stringify(await gateway.feed("local", room));
    expect(feed).not.toContain("The north bed needs water.");
    expect(feed).not.toContain("more messages omitted");

    await gateway.submit(third);
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(3));
    expect(reads[1]).toMatchObject({ after: second.message, before: third.message });
    await gateway.submit(late);
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(4));
    expect(reads).toHaveLength(2);
    await gateway.submit(fourth);
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(5));
    expect(reads[2]).toMatchObject({ after: third.message, before: fourth.message });
  } finally {
    await gateway.close();
  }
});

const day = 24 * 60 * 60 * 1000;

function threadMention(timestamp: number, text: string) {
  const input = mention(timestamp, { text });
  return { ...input, route: { ...input.route, ingress: { ...input.route.ingress, thread: "1795910400.100000" } } };
}

it("keeps an idle bound-channel thread digest out of the room snapshot until backup resumes", async () => {
  const snapshotted = latch();
  const resumeBackup = latch();
  const archived = latch();
  const gateway = await channelGateway({
    threadSweepIntervalMs: 20,
    afterThreadArchive: archived.release,
    async afterBackupAgentSnapshots() {
      snapshotted.release();
      await resumeBackup.promise;
    },
  });
  let backup: Promise<Response> | undefined;
  try {
    const { id, room, channels } = await createRoom(gateway, "local");
    expect((await gateway.request("local", channels, json("PUT", channel))).ok).toBe(true);
    gateway.script("Three pears counted.");
    expect(await gateway.submit(threadMention(gateway.advance(), "Count the pears."))).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    backup = gateway.request("local", "/api/admin/durable/backup", { method: "POST" });
    await snapshotted.promise;
    gateway.advance(day);
    expect(await Promise.race([archived.promise.then(() => "archived"), delay(125, "held")])).toBe("held");
    expect(await gateway.feed("local", room)).toEqual([]);
    resumeBackup.release();
    const response = await backup;
    expect(response.status).toBe(200);
    expect((await response.json()).manifest.roomSequences).toContainEqual({ roomId: id, lastSeq: 0 });
    await vi.waitFor(async () => expect(await gateway.feed("local", room)).toMatchObject([
      { sender: "Thread digest", text: expect.stringContaining("Three pears counted.") },
    ]));
  } finally {
    resumeBackup.release();
    await backup?.catch(() => undefined);
    await gateway.close();
  }
}, 15_000);

it("keeps report origin out of a room thread shell and falls back to the owner's Main", async () => {
  let ctx!: ExtensionContext;
  const gateway = await channelGateway({
    extraYaml: "toolDeferral: { enabled: false }",
    startChannels(context) { ctx = context; },
    fixture: { extension: defineExtension({
      name: "report-origin-probe",
      tools: [defineTool({
        name: "check_report_origin", description: "Read the report origin in the shell.", parameters: { type: "object" },
        async execute(_args, api, context) {
          let output = "";
          const command = 'printf "origin=%s|%s|%s" "${YOPLAI_CONVERSATION_AGENT_ID-}" "${YOPLAI_CONVERSATION_OWNER_ID-}" "${YOPLAI_CONVERSATION_REF-}"';
          const result = await api.env?.exec(["/bin/sh", "-c", command], { onOutput: (text) => { output += text; } }, context);
          if (!result?.ok || result.value.exitCode !== 0) throw new Error("The report origin probe failed");
          return { output: [{ type: "text", text: output }] };
        },
      })],
    }) },
  });
  try {
    vi.stubEnv("YOPLAI_CONVERSATION_AGENT_ID", "stale-agent");
    vi.stubEnv("YOPLAI_CONVERSATION_OWNER_ID", "stale-owner");
    vi.stubEnv("YOPLAI_CONVERSATION_REF", "thread:stale");
    const { id, channels } = await createRoom(gateway, "local");
    expect((await gateway.request("local", channels, json("PUT", channel))).ok).toBe(true);
    gateway.script({ tool: "check_report_origin" }, "Room shell inspected.", "Private count received.");
    const input = threadMention(gateway.advance(), "Inspect report origin in this room.");
    expect(await gateway.submit(input)).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    const tools = gateway.requests[1]?.messages.filter(({ role }) => role === "toolResult");
    expect(JSON.stringify(tools)).toContain('"text":"origin=||"');

    const session = createSession(await openNodeSqliteStorage(durableStorePath(gateway.home, "pilot")));
    let threadId: string;
    try {
      const map = await session.snapshot(ThreadMap, BACKGROUND_CONTEXT);
      const entry = Object.entries(map?.threads ?? {}).find(([, thread]) => thread.roomId === id);
      if (!entry) throw new Error("Fixture room thread was not created");
      [threadId] = entry;
    } finally {
      await session.close(BACKGROUND_CONTEXT);
    }
    expect(await ctx.submitSubagentReport!({
      agentId: "pilot", owner: "local", label: "Survey", target: { threadId },
      requestId: "subagent:room:1", runId: "sar_room", status: "done", output: "Private count is six.",
      text: "Subagent Survey (sar_room) finished with status done.\n\nPrivate count is six.\n\nSee yoplai subagents status sar_room or yoplai subagents logs sar_room.",
    })).toMatchObject({ status: "admitted", duplicate: false });
    expect((await gateway.waitForIdle("local")).items).toMatchObject([
      { role: "event", kind: "subagent", label: "Survey", text: "Private count is six." },
      { role: "assistant", text: "Private count received." },
    ]);
    expect(gateway.posts).toHaveLength(1);
  } finally {
    await gateway.close();
  }
}, 20_000);

it("seeds a room thread once, reopens it on mention, and digests only into its room", async () => {
  const gateway = await channelGateway({ multiUser: true, threadSweepIntervalMs: 20 });
  try {
    const { room, channels } = await createRoom(gateway, "alice");
    expect((await gateway.request("alice", channels, json("PUT", channel))).ok).toBe(true);
    expect((await gateway.request("alice", room + "/messages", json("POST", {
      clientSendId: "pear-plan", message: "The pear plan is reserved for the north bed.",
    }))).ok).toBe(true);
    gateway.script("Water the pears.", "Mulch around the pears.");
    const first = threadMention(gateway.advance(), "What is the plan inside this thread?");
    expect(await gateway.submit(first)).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    expect(gateway.posts[0]).toMatchObject({ text: "Water the pears.", durable: { ingress: { thread: "1795910400.100000" } } });
    expect(await gateway.submit(first)).toEqual({ status: "admitted", duplicate: true });
    expect(modelUserText(gateway, 0)).toContain("The pear plan is reserved for the north bed.");
    expect(await gateway.feed("alice", room)).toMatchObject([{ text: "The pear plan is reserved for the north bed." }]);
    expect((await gateway.request("bob", room + "/feed")).status).toBe(404);
    expect(await (await gateway.request("alice", "/api/agents/pilot/threads")).json()).toEqual([]);

    gateway.advance(day);
    await vi.waitFor(async () => expect(await gateway.feed("alice", room)).toMatchObject([
      { text: "The pear plan is reserved for the north bed." },
      { sender: "Thread digest", text: expect.stringContaining("Water the pears.") },
    ]));
    expect(await gateway.submit(first)).toEqual({ status: "admitted", duplicate: true });
    expect(await gateway.submit({ ...threadMention(gateway.advance(), "Background in the thread."), mentioned: false }))
      .toEqual({ status: "ignored" });
    expect(await gateway.submit(threadMention(gateway.advance(), "What about mulch?"))).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(2));
    expect(modelUserText(gateway, 1)).toContain("What is the plan inside this thread?");
    gateway.advance(day);
    await vi.waitFor(async () => expect(await gateway.feed("alice", room)).toMatchObject([
      { text: "The pear plan is reserved for the north bed." },
      { sender: "Thread digest", text: expect.stringContaining("Water the pears.") },
      { sender: "Thread digest", text: expect.stringContaining("Mulch around the pears.") },
    ]));
    expect((await (await gateway.request("alice", "/api/agents/pilot/feed")).json()).items).toEqual([]);
    expect(gateway.callCount()).toBe(2);
  } finally {
    await gateway.close();
  }
});

it("shows a room thread's root on its first turn only", async () => {
  const gateway = await channelGateway({ multiUser: true });
  try {
    const { channels } = await createRoom(gateway, "alice");
    expect((await gateway.request("alice", channels, json("PUT", channel))).ok).toBe(true);
    gateway.script("Retrying.", "Retried again.");
    const reply = (text: string) => ({ ...threadMention(gateway.advance(), text), threadRoot: "Pilot: Nightly backup failed. Retry it?" });
    expect(await gateway.submit(reply("yes go"))).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    expect(modelUserText(gateway, 0)).toContain("Thread started from: Pilot: Nightly backup failed. Retry it?");
    expect(await gateway.submit(reply("and again"))).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(2));
    expect(modelUserText(gateway, 1).match(/Thread started from/g)).toHaveLength(1);
  } finally {
    await gateway.close();
  }
});

it("shows a human room-thread root once beside missed replies", async () => {
  const gateway = await channelGateway({
    startChannels(ctx) {
      ctx.registerChannelHistoryReader?.("slack", ({ ingress, before }) => ({
        messages: ingress.thread ? [
          { id: ingress.thread, timestamp: before.timestamp - 200, author: "Jules", text: "Ship the pear crates?" },
          { id: "missed-reply", timestamp: before.timestamp - 100, author: "Morgan", text: "Crates are packed." },
        ] : [],
        more: false,
      }));
    },
  });
  try {
    const { channels } = await createRoom(gateway, "local");
    expect((await gateway.request("local", channels, json("PUT", channel))).ok).toBe(true);
    gateway.script("Shipping.");
    const input = { ...threadMention(gateway.advance(), "yes go"), threadRoot: "Jules: Ship the pear crates?" };
    expect(await gateway.submit(input)).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    const text = modelUserText(gateway, 0);
    expect(text.match(/Ship the pear crates\?/g)).toHaveLength(1);
    expect(text).toContain("Thread started from: Jules: Ship the pear crates?");
    expect(text).toContain("Crates are packed.");
  } finally {
    await gateway.close();
  }
});

it("reads Discord thread history from the binding on the first mention and digests only to the room", async () => {
  const gateway = await channelGateway({
    threadSweepIntervalMs: 15,
    startChannels(ctx) {
      ctx.registerChannelHistoryReader?.("discord", ({ ingress, notBefore, before }) => ({
        messages: ingress.thread === "420" ? [
          { id: "421", timestamp: notBefore - 1, author: "Reid", text: "Old greenhouse note." },
          { id: "422", timestamp: before.timestamp - 1, author: "Reid", text: "The thermometer broke." },
        ] : [],
        more: false,
      }));
    },
  }, "discord");
  try {
    const { room, channels } = await createRoom(gateway, "local");
    expect((await gateway.request("local", channels, json("PUT", discordChannel))).status).toBe(200);
    gateway.script("Use the spare thermometer.");
    const root = mention(gateway.advance(), {}, discordChannel);
    const thread = {
      ...root, kind: "channel", text: "Which thermometer should we use?",
      route: { ...root.route, ingress: { ...root.route.ingress, thread: "420" } },
    } as const;
    expect(await gateway.submit({ ...thread, mentioned: false })).toEqual({ status: "ignored" });
    expect(await gateway.feed("local", room)).toEqual([]);
    expect(gateway.callCount()).toBe(0);
    expect(await gateway.submit(thread)).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    expect(gateway.posts[0]).toMatchObject({
      text: "Use the spare thermometer.",
      durable: { ingress: { surface: "discord", guild: "401", channel: "415", thread: "420" } },
    });
    expect(gateway.posts[0].durable?.feedUrl).toBeUndefined();
    expect(modelUserText(gateway, 0)).toContain("Reid: The thermometer broke.");
    expect(modelUserText(gateway, 0)).not.toContain("Old greenhouse note.");
    expect(await gateway.feed("local", room)).toEqual([]);

    gateway.advance(day);
    await vi.waitFor(async () => expect(await gateway.feed("local", room)).toMatchObject([
      { sender: "Thread digest", text: expect.stringContaining("Use the spare thermometer.") },
    ]));
    expect((await (await gateway.request("local", "/api/agents/pilot/feed")).json()).items).toEqual([]);
  } finally {
    await gateway.close();
  }
});

function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

it.each(["removed binding", "recreated binding", "removed agent", "provider refusal", "private DM"] as const)(
  "drops a queued reply for %s",
  async (reason) => {
    const beforeSend = vi.fn();
    const send = latch();
    const gateway = await channelGateway({
      deliveryFixture: { async beforeSend() { beforeSend(); await send.promise; } },
      startChannels(ctx) {
        ctx.registerChannelOwnerResolver?.("slack", ({ verifyDestination, ingress }) =>
          verifyDestination && ingress.channel === channel.channelId ? undefined : "local");
      },
    });
    try {
      const { room, channels } = await createRoom(gateway, "local");
      const response = await gateway.request("local", channels, json("PUT", channel));
      expect(response.ok).toBe(true);
      const { id } = await response.json() as { id: string };
      const input = mention(gateway.advance());
      if (reason === "private DM") {
        const { agentId, actor, route } = input;
        expect(await gateway.submit({ agentId, actor, route, owner: "local", surface: "slack", requestId: "private", text: "Private orchard wish." }))
          .toMatchObject({ status: "admitted", duplicate: false });
      } else {
        expect(await gateway.submit(input)).toMatchObject({ status: "admitted", duplicate: false });
      }
      await vi.waitFor(() => expect(beforeSend).toHaveBeenCalled());
      if (reason === "removed binding" || reason === "recreated binding") {
        expect((await gateway.request("local", channels + "/" + id, { method: "DELETE" })).ok).toBe(true);
      }
      if (reason === "recreated binding") {
        expect((await gateway.request("local", channels, json("PUT", channel))).ok).toBe(true);
      }
      if (reason === "removed agent") {
        expect((await gateway.request("local", room + "/agents/pilot", { method: "DELETE" })).ok).toBe(true);
      }
      if (reason === "provider refusal") gateway.setVerified(false);
      send.release();
      await vi.waitFor(async () => expect(await (await gateway.request("local", "/api/admin/durable/delivery")).json())
        .toMatchObject({ pending: 0, uncertain: 0 }));
      expect(gateway.posts).toEqual([]);
      if (reason === "private DM") {
        expect(await gateway.feed("local", room)).toEqual([]);
        expect((await (await gateway.request("local", "/api/agents/pilot/feed")).json()).items)
          .toMatchObject([{ text: "Private orchard wish." }, { text: "The seedlings are ready." }]);
      }
    } finally {
      send.release();
      await gateway.close();
    }
  },
);

it.each(["restart", "agent rejoin", "binding removal"] as const)("preserves history staging correctly across %s", async (interruption) => {
  let pause = true;
  const entered = vi.fn();
  const released = latch();
  const marker = "A rare variety grows by the north fence.";
  const gateway = await channelGateway({
    async beforeRoomCommit({ lastSeq }, signal) {
      if (!pause || lastSeq < 3) return;
      entered();
      if (!signal.aborted) await Promise.race([once(signal, "abort"), released.promise]);
    },
    startChannels(ctx) {
      ctx.registerChannelHistoryReader?.("slack", ({ before }) => ({
        messages: [{ id: "orchard-history", timestamp: before.timestamp - 100, author: "Jules", text: marker }], more: false,
      }));
    },
  });
  try {
    gateway.script("First reply.", "Second reply.");
    const { room, channels } = await createRoom(gateway, "local");
    const bound = await gateway.request("local", channels, json("PUT", channel));
    expect(bound.ok).toBe(true);
    const { id } = await bound.json() as { id: string };
    await gateway.submit(mention(gateway.advance(), { text: "First question." }));
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    await vi.waitFor(async () => expect(await gateway.feed("local", room)).toHaveLength(2));
    await gateway.submit(mention(gateway.advance(), { text: "Second question." }));
    await vi.waitFor(() => expect(entered).toHaveBeenCalled());
    expect(await gateway.feed("local", room)).toHaveLength(3);
    expect(gateway.callCount()).toBe(1);
    pause = false;
    if (interruption === "restart") {
      await gateway.restart();
      await vi.waitFor(() => expect(gateway.posts).toHaveLength(2));
      expect(modelUserText(gateway, 1)).toContain(marker);
    } else if (interruption === "binding removal") {
      expect((await gateway.request("local", channels + "/" + id, { method: "DELETE" })).ok).toBe(true);
      released.release();
      await vi.waitFor(async () => expect((await gateway.feed("local", room)).at(-1)).toMatchObject({ text: "Second reply." }));
      expect(modelUserText(gateway, 1)).not.toContain(marker);
      expect(gateway.posts).toHaveLength(1);
    } else {
      expect((await gateway.request("local", room + "/agents/pilot", { method: "DELETE" })).ok).toBe(true);
      expect((await gateway.request("local", room + "/agents", json("POST", { agentId: "pilot" }))).ok).toBe(true);
      released.release();
      expect((await gateway.request("local", room + "/messages", json("POST", {
        clientSendId: "after-rejoin", message: "@pilot What is the harvest plan?",
      }))).ok).toBe(true);
      await vi.waitFor(async () => expect((await gateway.feed("local", room)).at(-1)).toMatchObject({ text: "Second reply." }));
      expect(modelUserText(gateway, 1)).not.toContain(marker);
      expect(gateway.posts).toHaveLength(1);
    }
  } finally {
    released.release();
    await gateway.close();
  }
}, 10_000);

it("keeps the newest cursor when two history reads finish in reverse order", async () => {
  const release = latch();
  const olderRead = vi.fn();
  const reads: ChannelHistoryRequest[] = [];
  const gateway = await channelGateway({
    startChannels(ctx) {
      ctx.registerChannelHistoryReader?.("slack", async (read) => {
        reads.push(read);
        const older = reads.length === 1;
        if (older) {
          olderRead();
          await release.promise;
        }
        return { more: false, messages: [{
          id: "history-" + read.before.id, timestamp: read.before.timestamp - 100, author: "Morgan",
          text: older ? "Context returned by the late fetch." : "Context returned by the newest fetch.",
        }] };
      });
    },
  });
  try {
    const { room, channels } = await createRoom(gateway, "local");
    expect((await gateway.request("local", channels, json("PUT", channel))).ok).toBe(true);
    gateway.script("First reply.", "Newer reply.", "Older reply.", "Last reply.");
    await gateway.submit(mention(gateway.advance(), { text: "First question." }));
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    const earlier = mention(gateway.advance(), { text: "Earlier question." });
    const later = mention(gateway.advance(), { text: "Later question." });
    const pending = gateway.submit(earlier);
    await vi.waitFor(() => expect(olderRead).toHaveBeenCalled());
    expect(await gateway.submit(later)).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(2));
    release.release();
    expect(await pending).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(3));
    expect(modelUserText(gateway, 1)).toContain("Context returned by the newest fetch.");
    expect(modelUserText(gateway, 2)).not.toContain("Context returned by the late fetch.");
    expect(modelUserText(gateway, 2)).toContain("Earlier question.");
    await gateway.submit(mention(gateway.advance()));
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(4));
    expect(reads[2]?.after).toEqual(later.message);
    expect(await gateway.feed("local", room)).toHaveLength(8);
  } finally {
    release.release();
    await gateway.close();
  }
});

it("seeds a fresh thread after rejoining while keeping the binding's history cursor", async () => {
  const reads: ChannelHistoryRequest[] = [];
  const gateway = await channelGateway({
    startChannels(ctx) {
      ctx.registerChannelHistoryReader?.("slack", (read) => {
        reads.push(read);
        return { messages: [], more: false };
      });
    },
  });
  try {
    const { room, channels } = await createRoom(gateway, "local");
    expect((await gateway.request("local", channels, json("PUT", channel))).ok).toBe(true);
    gateway.script("First generation answer.", "Second generation answer.");
    const first = threadMention(gateway.advance(), "Private to the first thread generation.");
    await gateway.submit(first);
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    expect((await gateway.request("local", room + "/agents/pilot", { method: "DELETE" })).ok).toBe(true);
    expect((await gateway.request("local", room + "/agents", json("POST", { agentId: "pilot" }))).ok).toBe(true);
    const second = threadMention(gateway.advance(), "Question for the new generation.");
    expect(await gateway.submit(first)).toEqual({ status: "admitted", duplicate: true });
    await gateway.submit(second);
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(2));
    expect(modelUserText(gateway, 1)).not.toContain("Private to the first thread generation.");
    expect(reads[1]?.after).toEqual(first.message);
  } finally {
    await gateway.close();
  }
});

it("discards a closed room thread's pending memory after the agent is removed and rejoined", async () => {
  const gateway = await channelGateway({ threadSweepIntervalMs: 20, keeper: { idleMs: 450 } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue('{"topics":[]}');
  try {
    const { id, room, channels } = await createRoom(gateway, "local");
    expect((await gateway.request("local", channels, json("PUT", channel))).ok).toBe(true);
    gateway.script("The first generation finished the count.");
    await gateway.submit(threadMention(gateway.advance(), "Count the first generation's pears."));
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    gateway.advance(day);
    const read = async () => {
      const session = createSession(await openNodeSqliteStorage(durableStorePath(gateway.home, "pilot")));
      try {
        return Object.values((await session.snapshot(MemoryDoc, "room:" + id, BACKGROUND_CONTEXT))?.sources ?? {});
      } finally {
        await session.close(BACKGROUND_CONTEXT);
      }
    };
    const last = await vi.waitFor(async () => {
      const sources = await read();
      expect(sources).toMatchObject([{ through: null, last: expect.any(Number) }]);
      return sources[0]!.last;
    });
    expect((await gateway.request("local", room + "/agents/pilot", { method: "DELETE" })).ok).toBe(true);
    expect((await gateway.request("local", room + "/agents", json("POST", { agentId: "pilot" }))).ok).toBe(true);
    await vi.waitFor(async () => expect(await read()).toMatchObject([{ through: last, last }]));
    expect(complete).not.toHaveBeenCalled();
    expect(await gateway.feed("local", room)).toMatchObject([{ sender: "Thread digest", text: expect.stringContaining("finished the count") }]);
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("keeper batch line: a room batch with no readable entries logs skipped_empty with zero sizes and no model", async () => {
  const gateway = await channelGateway({ threadSweepIntervalMs: 20, keeper: { idleMs: 450 } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue('{"topics":[]}');
  const log = vi.spyOn(console, "log");
  const lines = () => log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('"msg":"Durable memory keeper batch"')).map((line) => JSON.parse(line));
  try {
    const { room, channels } = await createRoom(gateway, "local");
    expect((await gateway.request("local", channels, json("PUT", channel))).ok).toBe(true);
    gateway.script("Counted.");
    await gateway.submit(threadMention(gateway.advance(), "Count the pears."));
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    gateway.advance(day);
    expect((await gateway.request("local", room + "/agents/pilot", { method: "DELETE" })).ok).toBe(true);
    expect((await gateway.request("local", room + "/agents", json("POST", { agentId: "pilot" }))).ok).toBe(true);
    await vi.waitFor(() => expect(lines()).toHaveLength(1));
    const [line] = lines();
    expect(line).toMatchObject({
      outcome: "skipped_empty", memoryBytes: 0, transcriptBytes: 0, topicsDropped: 0, added: [], resolved: [], dropped: [], notesChanged: 0,
    });
    expect(line.sources).toHaveLength(1);
    expect(line).not.toHaveProperty("model");
    expect(line).not.toHaveProperty("clipWidth");
    expect(complete).not.toHaveBeenCalled();
  } finally {
    await gateway.close();
    complete.mockRestore();
    log.mockRestore();
  }
}, 20_000);

it("retires a channel thread after its room is deleted without leaving a Main note", async () => {
  const archived = vi.fn();
  const noted = vi.fn();
  const gateway = await channelGateway({ threadSweepIntervalMs: 20, afterThreadArchive: archived, afterThreadNote: noted });
  try {
    const { id, room, channels } = await createRoom(gateway, "local");
    expect((await gateway.request("local", channels, json("PUT", channel))).ok).toBe(true);
    await gateway.submit(threadMention(gateway.advance(), "Check the pears."));
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    expect((await gateway.request("local", "/api/chat-projects/" + id, { method: "DELETE" })).ok).toBe(true);
    gateway.advance(day);
    await vi.waitFor(() => expect(archived).toHaveBeenCalledTimes(1));
    await gateway.restart();
    gateway.advance(day);
    expect((await gateway.request("local", room + "/feed")).status).toBe(404);
    expect((await (await gateway.request("local", "/api/agents/pilot/feed")).json()).items).toEqual([]);
    expect(archived).toHaveBeenCalledTimes(1);
    expect(noted).not.toHaveBeenCalled();
  } finally {
    await gateway.close();
  }
});

it("keeps thread scope and the history lower bound on the room that owned each binding", async () => {
  const gateway = await channelGateway({
    threadSweepIntervalMs: 20,
    startChannels(ctx) {
      const history: { id: string; timestamp: number; author: string; text: string }[] = [];
      ctx.registerChannelHistoryReader?.("slack", (read) => {
        history.push({ id: "context-" + read.before.id, timestamp: read.before.timestamp - 100, author: "Morgan",
          text: history.length ? "New binding context." : "Previous binding context." });
        return { messages: history, more: false };
      });
    },
  });
  try {
    const first = await createRoom(gateway, "local");
    const second = await createRoom(gateway, "local");
    const bound = await gateway.request("local", first.channels, json("PUT", channel));
    expect(bound.ok).toBe(true);
    const { id } = await bound.json() as { id: string };
    gateway.script("Conclusion in the original room.", "Conclusion in the new room.");
    const original = threadMention(gateway.advance(), "A question in the original room.");
    await gateway.submit(original);
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    expect(modelUserText(gateway, 0)).toContain("Previous binding context.");

    expect((await gateway.request("local", first.channels + "/" + id, { method: "DELETE" })).ok).toBe(true);
    gateway.advance();
    expect((await gateway.request("local", second.channels, json("PUT", channel))).ok).toBe(true);
    expect(await gateway.submit(original)).toEqual({ status: "ignored" });
    expect(await gateway.submit({ ...original, route: { ...original.route, ingress: { ...original.route.ingress, thread: undefined } } }))
      .toEqual({ status: "ignored" });
    await gateway.submit(threadMention(gateway.advance(), "Continue in the new room."));
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(2));
    expect(modelUserText(gateway, 1)).toContain("New binding context.");
    expect(modelUserText(gateway, 1)).not.toMatch(/Previous binding context|original room/);
    gateway.advance(day);
    await vi.waitFor(async () => {
      expect(await gateway.feed("local", first.room)).toMatchObject([{ text: expect.stringContaining("Conclusion in the original room.") }]);
      expect(await gateway.feed("local", second.room)).toMatchObject([{ text: expect.stringContaining("Conclusion in the new room.") }]);
    });
  } finally {
    await gateway.close();
  }
});

it("gives one batched answer to every mentioned destination", async () => {
  const ready = vi.fn();
  const resume = latch();
  const gateway = await channelGateway({
    async afterRoomCommit({ lastSeq }) {
      if (lastSeq === 1) { ready(); await resume.promise; }
    },
  });
  try {
    const { room, channels } = await createRoom(gateway, "local");
    expect((await gateway.request("local", channels, json("PUT", channel))).ok).toBe(true);
    const one = mention(gateway.advance(), { text: "Check the pears." });
    const two = mention(gateway.advance(), { text: "Include the nursery." });
    expect((await gateway.request("local", room + "/messages", json("POST", {
      clientSendId: "planting-note", message: "The orchard opened today.",
    }))).ok).toBe(true);
    await vi.waitFor(() => expect(ready).toHaveBeenCalled());
    await gateway.submit(one);
    await gateway.submit(two);
    resume.release();
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(2));
    expect(gateway.posts.map(({ durable, text }) => [durable?.ingress.replyUnder, text])).toEqual([
      [one.message.id, "The seedlings are ready."],
      [two.message.id, "The seedlings are ready."],
    ]);
    expect(gateway.callCount()).toBe(1);
    expect(modelUserText(gateway, 0)).toMatch(/Check the pears.*Include the nursery/);
    await vi.waitFor(async () => expect(await gateway.feed("local", room)).toHaveLength(4));
  } finally {
    resume.release();
    await gateway.close();
  }
});

it("lets each room bot answer the same platform message once", async () => {
  const gateway = await channelGateway({ additionalAgents: [{ id: "scout", model: { provider: "faux", model: "fixture" } }] });
  try {
    const { room, channels } = await createRoom(gateway, "local");
    expect((await gateway.request("local", room + "/agents", json("POST", { agentId: "scout" }))).ok).toBe(true);
    expect((await gateway.request("local", channels, json("PUT", channel))).ok).toBe(true);
    gateway.script("The orchard is ready.", "The nursery is ready.");
    const input = mention(gateway.advance(), { text: "Check both plots." });
    const scout = { ...input, agentId: "scout", route: { ...input.route, ingress: { ...input.route.ingress, botKey: "scout" } } };
    expect(await gateway.submit(input)).toMatchObject({ status: "admitted", duplicate: false });
    expect(await gateway.submit(scout)).toMatchObject({ status: "admitted", duplicate: false });
    expect(await gateway.submit(scout)).toEqual({ status: "admitted", duplicate: true });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(2));
    expect(gateway.posts.map(({ agent }) => agent.id).sort()).toEqual(["pilot", "scout"]);
    expect(gateway.callCount()).toBe(2);
    await vi.waitFor(async () => {
      const items = await gateway.feed("local", room);
      expect(items.filter(({ role }) => role === "user").map(({ text }) => text)).toEqual(["Check both plots.", "Check both plots."]);
      expect(items.filter(({ role }) => role === "assistant")).toHaveLength(2);
    });
  } finally {
    await gateway.close();
  }
});

it("keeps imported channel text out of memory-keeper inputs", async () => {
  const marker = "Nursery ledger is held by Morgan.";
  const gateway = await channelGateway({
    keeper: { idleMs: 60_000, turns: 1 },
    startChannels(ctx) {
      ctx.registerChannelHistoryReader?.("slack", ({ before }) => ({
        messages: [{ id: "nursery-ledger", timestamp: before.timestamp - 100, author: "Morgan", text: marker }], more: false,
      }));
    },
  });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue('{"topics":[]}');
  try {
    const { channels } = await createRoom(gateway, "local");
    expect((await gateway.request("local", channels, json("PUT", channel))).ok).toBe(true);
    gateway.script("First reply.", "Second reply.");
    await gateway.submit(mention(gateway.advance(), { text: "Question one." }));
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    await gateway.submit(mention(gateway.advance(), { text: "Question two." }));
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(2));
    expect(modelUserText(gateway, 1)).toContain(marker);
    await vi.waitFor(() => {
      const prompt = complete.mock.calls.find(([{ prompt }]) => prompt.includes("Question two."))?.[0].prompt;
      expect(prompt).toContain("Second reply.");
      expect(prompt).not.toContain(marker);
    });
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
});

it("delivers a shared thread answer to a new binding when a fresh mention steered the run", async () => {
  const working = vi.fn();
  const resume = latch();
  const gateway = await channelGateway({
    fixture: { extension: defineExtension({
      name: "orchard-survey",
      tools: [defineTool({
        name: "survey", description: "Survey the orchard.", parameters: { type: "object" },
        async execute() {
          working();
          await resume.promise;
          return { output: [{ type: "text", text: "Survey complete." }] };
        },
      })],
    }) },
  });
  try {
    const { channels } = await createRoom(gateway, "local");
    const original = await gateway.request("local", channels, json("PUT", channel));
    expect(original.ok).toBe(true);
    const { id } = await original.json() as { id: string };
    gateway.script({ tool: "survey" }, "Both plots are ready.");
    await gateway.submit(threadMention(gateway.advance(), "Survey the orchard."));
    await vi.waitFor(() => expect(working).toHaveBeenCalled());
    expect((await gateway.request("local", channels + "/" + id, { method: "DELETE" })).ok).toBe(true);
    gateway.advance();
    expect((await gateway.request("local", channels, json("PUT", channel))).ok).toBe(true);
    expect(await gateway.submit(threadMention(gateway.advance(), "Include the east plot."))).toMatchObject({ status: "admitted", duplicate: false });
    resume.release();
    await vi.waitFor(() => expect(gateway.posts).toMatchObject([{ text: "Both plots are ready." }]));
    expect(modelUserText(gateway, 1)).toContain("Include the east plot.");
  } finally {
    resume.release();
    await gateway.close();
  }
});

it("ignores top-level and threaded channel mentions while the room is archived", async () => {
  const gateway = await channelGateway();
  try {
    const { room, channels } = await createRoom(gateway, "local");
    expect((await gateway.request("local", channels, json("PUT", channel))).ok).toBe(true);
    expect((await gateway.request("local", room + "/archive", { method: "PUT" })).ok).toBe(true);
    gateway.script("Back again.");
    expect(await gateway.submit(mention(gateway.advance(), { text: "Water the pears." }))).toEqual({ status: "ignored" });
    expect(await gateway.submit(threadMention(gateway.advance(), "Water the pears in a thread."))).toEqual({ status: "ignored" });
    expect(await gateway.feed("local", room)).toEqual([]);
    expect(gateway.callCount()).toBe(0);

    expect((await gateway.request("local", room + "/archive", { method: "DELETE" })).ok).toBe(true);
    expect(await gateway.submit(mention(gateway.advance(), { text: "Water the pears." }))).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
  } finally {
    await gateway.close();
  }
});

it("renews a CLI session in a room-backed channel thread from its own feed, with one notice in that feed", async () => {
  const seen: { native: unknown; message: string }[] = [];
  const run: AgentRuntime["run"] = async (params) => {
    seen.push({ native: await params.host.sessionMeta.read("native"), message: params.message });
    await params.host.sessionMeta.write("native", "handle-" + seen.length);
    params.onHistoryEvent({ type: "meta", usage: { input: 160_000, output: 1, totalTokens: 160_001 }, timestamp: Date.now() });
    return { text: "Thread answer " + seen.length + "." };
  };
  const gateway = await channelGateway({ extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)] });
  try {
    const { id, channels } = await createRoom(gateway, "local");
    expect((await gateway.request("local", channels, json("PUT", channel))).ok).toBe(true);
    await gateway.submit(threadMention(gateway.advance(), "Count the pear crates."));
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    await gateway.submit(threadMention(gateway.advance(), "Now the plum crates."));
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(2));
    expect(seen[1].native).toBeUndefined();
    expect(seen[1].message).toMatch(/\[m_\d+\] user[^\n]*\n[^\n]*Count the pear crates\./);
    expect(seen[1].message).toMatch(/\[m_\d+\] assistant[^\n]*\n[^\n]*Thread answer 1\./);
    expect(seen[1].message.match(/Now the plum crates\./g)).toHaveLength(1);

    const session = createSession(await openNodeSqliteStorage(durableStorePath(gateway.home, "pilot")));
    try {
      // A bound-channel thread has no public feed route (it answers 404), so read its stored notice entry.
      const [conversationId] = Object.values((await session.snapshot(ThreadMap, BACKGROUND_CONTEXT))?.threads ?? {})
        .filter((thread) => thread.roomId === id).map((thread) => thread.conversationId);
      const db = new Database(durableStorePath(gateway.home, "pilot"), { readonly: true });
      try {
        const { notices } = db.prepare("select count(*) as notices from entries where conversation_id = ? and record like ?")
          .get(conversationId, '%"yoplai.session-renewed"%') as { notices: number };
        expect(notices).toBe(1);
      } finally {
        db.close();
      }
    } finally {
      await session.close(BACKGROUND_CONTEXT);
    }
  } finally {
    await gateway.close();
  }
}, 40_000);

it("carries the room's Memory into a renewed room-backed channel thread session", async () => {
  const onBatch = vi.fn();
  const seen: { native: unknown; message: string }[] = [];
  const run: AgentRuntime["run"] = async (params) => {
    seen.push({ native: await params.host.sessionMeta.read("native"), message: params.message });
    await params.host.sessionMeta.write("native", "handle-" + seen.length);
    params.onHistoryEvent({ type: "meta", usage: { input: 160_000, output: 1, totalTokens: 160_001 }, timestamp: Date.now() });
    return { text: "Thread answer " + seen.length + "." };
  };
  const gateway = await channelGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)],
    extraConfig: { maintenance: claudeModel }, keeper: { turns: 1, onBatch },
  });
  const provider = await stubMaintenanceProvider('{"topics":[{"kind":"open","title":"Quince grafting","note":"Grafting waits for frost."}]}');
  try {
    await gateway.seedModelKeys({ anthropic: "fixture-maintenance-key" });
    const { room, channels } = await createRoom(gateway, "local");
    expect((await gateway.request("local", channels, json("PUT", channel))).ok).toBe(true);
    expect((await gateway.request("local", room + "/messages", json("POST", { message: "@pilot Remember quince grafting", clientSendId: "room-first" }))).ok).toBe(true);
    await vi.waitFor(() => expect(onBatch).toHaveBeenCalledWith("committed"));
    await gateway.submit(threadMention(gateway.advance(), "Count the pear crates."));
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    await gateway.submit(threadMention(gateway.advance(), "Now the plum crates."));
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(2));
    const renewed = seen.find(({ message }) => message.includes("Now the plum crates."))!;
    expect(renewed.native).toBeUndefined();
    expect(renewed.message).toMatch(/\[m_\d+\] user/);
    expect(renewed.message).toContain("Quince grafting");
    expect(renewed.message).toContain("Grafting waits for frost.");
  } finally {
    provider.restore();
    await gateway.close();
  }
}, 40_000);
