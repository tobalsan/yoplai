import type { ChannelCommand, ChannelInput, ChannelMessageInput, DeliverySink, ExtensionContext } from "@mage/shared";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

const feed = "/api/agents/pilot/feed";
const threads = "/api/agents/pilot/threads";

function dm(user: string, text: string, id = "100.000001"): ChannelMessageInput {
  const channel = `D-${user}`;
  return {
    kind: "dm", agentId: "pilot", surface: "slack", requestId: `slack:T-garden:${channel}:${id}`,
    actor: { surface: "slack", team: "T-garden", id: user, name: user },
    route: { sink: "slack", destination: { channel }, ingress: { surface: "slack", team: "T-garden", botKey: "garden-bot", channel } },
    message: { id, timestamp: Number(id) * 1000 }, mentioned: false, text,
  };
}

async function startSharedGateway(options: Parameters<typeof startDurableTestGateway>[0] = {}) {
  let ctx!: ExtensionContext;
  const posts: Parameters<DeliverySink>[0][] = [];
  const gateway = await startDurableTestGateway({
    ...options,
    async startChannels(context, home) {
      ctx = context;
      for (const surface of ["slack", "discord"] as const) {
        ctx.registerChannelPlaceVerifier?.(surface, ({ kind, actor, ingress }) =>
          kind !== "dm" || ingress.channel === `D-${actor.id}` ||
          (ingress.botKey === "garden-relay" && ingress.channel === `D-${actor.id}-relay`));
        ctx.registerDeliverySink(surface, async (post) => {
          posts.push(post);
          return { receipt: String(posts.length) };
        });
      }
      return options.startChannels?.(context, home);
    },
  });
  return { ...gateway, posts, submit: (input: ChannelInput) => ctx.submitChannelInput!(input), command: (input: ChannelCommand) => ctx.submitChannelCommand!(input) };
}

describe("Unpaired DM continuity", () => {
  let gateway: Awaited<ReturnType<typeof startSharedGateway>>;
  beforeAll(async () => {
    gateway = await startSharedGateway({ multiUser: true, enableDurableMode: false });
    return () => gateway.close();
  });

  it("keeps unpaired senders' model context and replies in their own DMs across restart", async () => {
    const iris = dm("U-iris", "My code word is buttercup.");
    const reid = dm("U-reid", "Is my parcel ready?");
    const bridged = dm("U-iris", "Please remind me on this bot.", "100.000002");
    bridged.route.destination.channel = "D-U-iris-relay";
    bridged.route.ingress = { ...bridged.route.ingress, botKey: "garden-relay", channel: "D-U-iris-relay" };
    gateway.script("Buttercup recorded.", "Your parcel is ready.", "Buttercup, as noted.");
    expect(await gateway.submit(iris)).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    expect(await gateway.submit(reid)).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(2));
    expect(gateway.posts).toMatchObject([
      { destination: { channel: "D-U-iris" }, text: "Buttercup recorded." },
      { destination: { channel: "D-U-reid" }, text: "Your parcel is ready." },
    ]);
    const reidContext = JSON.stringify(gateway.requests[1]?.messages);
    expect(reidContext).toContain("[from U-reid via slack]");
    expect(reidContext).toContain("Is my parcel ready?");
    expect(reidContext).not.toContain("buttercup");
    expect(reidContext).not.toContain("Buttercup recorded.");

    expect(await gateway.submit(bridged)).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(3));
    expect(gateway.posts[2]).toMatchObject({
      destination: { channel: "D-U-iris-relay" }, text: "Buttercup, as noted.",
      durable: { ingress: { botKey: "garden-relay" } },
    });
    expect(JSON.stringify(gateway.requests[2]?.messages)).toContain("My code word is buttercup.");

    await gateway.restart();
    expect(await gateway.submit(iris)).toEqual({ status: "admitted", duplicate: true });
    expect(await gateway.submit(reid)).toEqual({ status: "admitted", duplicate: true });
    expect(await gateway.submit(bridged)).toEqual({ status: "admitted", duplicate: true });
    expect(gateway.callCount()).toBe(3);
    expect(gateway.posts).toHaveLength(3);
    for (const user of ["alice", "bob"] as const) {
      await gateway.setDurableMode(user, true);
      const main = await gateway.request(user, feed);
      expect(main.status).toBe(200);
      expect(await main.json()).toMatchObject({ items: [] });
      const list = await gateway.request(user, threads);
      expect(list.status).toBe(200);
      expect(await list.json()).toEqual([]);
    }
  });
});

it("answers an unpaired DM thread in place and digests it into the DM after 24 hours", async () => {
  let now = Date.UTC(2026, 10, 28);
  let releaseNote!: () => void;
  const noteWritten = new Promise<void>((resolve) => { releaseNote = resolve; });
  const gateway = await startSharedGateway({
    enableDurableMode: false, now: () => now, threadSweepIntervalMs: 15, afterThreadNote: releaseNote,
  });
  try {
    const child = dm("U-iris", "Where should I plant the cherry tree?");
    child.route.ingress.thread = "99.000001";
    child.threadRoot = "A new cherry tree";
    gateway.script("Plant it by the stone wall.", "The stone wall is sunny.");
    expect(await gateway.submit(child)).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    expect(gateway.posts[0]).toMatchObject({ durable: { ingress: { thread: "99.000001" } }, text: "Plant it by the stone wall." });
    expect(JSON.stringify(gateway.requests[0]?.messages)).toContain("Thread started from: A new cherry tree");

    now += 24 * 60 * 60 * 1000;
    await noteWritten;
    expect(await gateway.submit(dm("U-iris", "Is that spot sunny?", "101.000001"))).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(2));
    const parent = JSON.stringify(gateway.requests[1]?.messages);
    expect(parent).toContain("closed] Plant it by the stone wall.");
    expect(parent).not.toContain("Thread started from: A new cherry tree");
  } finally {
    await gateway.close();
  }
});

it("digests the unpaired DM into the paired Main once, closing its open child first", async () => {
  const { ALICE, BOT, DM_CHANNEL, FakeMattermost, FakeSocketFactory, TOKEN } =
    await import("../../../../packages/extensions/mattermost/src/test-fakes.js");
  const peer = new FakeMattermost();
  const alice = { ...ALICE, email: "alice@example.test" };
  peer.users.set(alice.id, alice);
  peer.channelMembers.set(DM_CHANNEL, new Set([alice.id, BOT.id]));
  let beforeDelivery = false;
  let failPairingAfterNote = false;
  let holdVerification = false;
  let releaseVerification!: () => void;
  const verification = new Promise<void>((resolve) => { releaseVerification = resolve; });
  let verifying = false;
  const server = "https://orchard.example.test";
  const sockets = new FakeSocketFactory();
  let resolveOwner!: import("@mage/shared").ChannelOwnerResolver;
  const posts: Parameters<DeliverySink>[0][] = [];
  const gateway = await startSharedGateway({
    multiUser: true,
    afterThreadNote() {
      if (!failPairingAfterNote) return;
      failPairingAfterNote = false;
      throw new Error("Gateway stopped after the pairing note");
    },
    deliveryFixture: { async beforeSend() { holdVerification = beforeDelivery; beforeDelivery = false; } },
    async startChannels(ctx) {
      const { createMattermostBot } = await import("@mage/extension-mattermost");
      const registry = await import("../../../../packages/extensions/mattermost/src/bot-registry.js");
      const { setMattermostContext, clearMattermostContext } = await import("../../../../packages/extensions/mattermost/src/context.js");
      setMattermostContext(ctx);
      const bot = createMattermostBot(ctx.getAgents(), { token: TOKEN, url: server, dm: { agent: "pilot" } }, {
        fetch: async (url, init) => {
          if (holdVerification && url.endsWith("/channels/" + DM_CHANNEL)) {
            holdVerification = false;
            verifying = true;
            await verification;
          }
          return peer.fetch(url, init);
        },
        createSocket: (...args) => {
          const socket = sockets.create(...args);
          queueMicrotask(() => { socket.open(); socket.hello("orchard-connection"); });
          return socket;
        },
      })!;
      await bot.start();
      registry.registerComponentBot(bot);
      resolveOwner = registry.resolveMattermostDmOwner;
      ctx.registerChannelOwnerResolver!("mattermost", resolveOwner);
      ctx.registerChannelPlaceVerifier?.("mattermost", registry.verifyMattermostPlace);
      ctx.registerDeliverySink("mattermost", async (post) => {
        posts.push(post);
        return { receipt: String(posts.length) };
      });
      return async () => { await bot.stop(); registry.clearActiveBots(); clearMattermostContext(); };
    },
  });
  const input = (id: string, text: string, thread?: string): ChannelMessageInput => ({
    kind: "dm", agentId: "pilot", surface: "mattermost", requestId: "mm:" + id, text,
    message: { id, timestamp: Date.now() }, mentioned: false,
    actor: { surface: "mattermost", server, id: ALICE.id, name: "Alice" },
    route: { sink: "mattermost", destination: { channel: DM_CHANNEL }, ingress: {
      surface: "mattermost", server, botKey: "component", channel: DM_CHANNEL, ...(thread && { thread }),
    } },
  });
  async function submit(incoming: ChannelMessageInput, count: number) {
    const { agentId, actor, route } = incoming;
    const owner = await resolveOwner({ agentId, actor, ingress: route.ingress });
    const result = owner
      ? await gateway.submit({ agentId, owner, actor, route, surface: incoming.surface, requestId: incoming.requestId, text: incoming.text })
      : await gateway.submit(incoming);
    expect(result).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(posts).toHaveLength(count));
  }
  async function pair(user: "alice" | "bob" = "alice") {
    const { getSurfaceLinkService } = await import("@mage/shared");
    const link = await getSurfaceLinkService()!.issue({ surface: "mattermost", scope: server, externalId: ALICE.id, username: "alice" });
    const redeemed = await gateway.request(user, new URL(link).pathname, {
      method: "POST", headers: { Origin: "http://localhost:3000" },
    });
    expect(redeemed.status).toBe(200);
  }
  async function unpair() {
    const { links } = await (await gateway.request("alice", "/api/surface-links")).json();
    expect(links).toHaveLength(1);
    const response = await gateway.request("alice", "/api/surface-links/" + links[0].id, {
      method: "DELETE", headers: { Origin: "http://localhost:3000" },
    });
    expect(response.status).toBe(200);
  }
  function mainNotes() {
    return gateway.requests.at(-1)?.messages.filter(({ role }) => role === "user")
      .map(({ content }) => content).filter((content) => typeof content === "string" && content.startsWith("[thread "));
  }
  try {
    gateway.script("Keep the apricot seedlings.\nStore them indoors.", "Move the fig tree.", "Revisit the seedlings.", "The private thread answer.", "After restart.");
    await submit(input("apr-1", "What should I keep?"), 1);
    await submit(input("apr-2", "What about the fig tree?", "apr-1"), 2);
    await pair();
    expect((await (await gateway.request("alice", feed)).json()).items).toEqual([]);

    await submit(input("apr-3", "Remind me what to keep."), 3);
    expect(mainNotes()).toEqual(['[thread "What should I keep?" closed] Keep the apricot seedlings.']);
    expect(JSON.stringify(gateway.requests.at(-1)?.messages)).not.toContain("Move the fig tree.");
    expect((await (await gateway.request("alice", feed)).json()).items).toMatchObject([
      { role: "event", kind: "thread-closed", surface: "mattermost", title: "What should I keep?", text: "Keep the apricot seedlings." },
      { role: "user", text: "Remind me what to keep." },
      { role: "assistant", text: "Revisit the seedlings." },
    ]);
    const { items } = await (await gateway.request("alice", feed)).json();
    expect(items[0]).not.toHaveProperty("threadId");

    await submit(input("apr-4", "Paired reply in the same thread.", "apr-1"), 4);
    expect(JSON.stringify(gateway.requests.at(-1)?.messages)).not.toContain("What about the fig tree?");
    expect(await (await gateway.request("alice", threads)).json()).toMatchObject([{ title: "Paired reply in the same thread." }]);
    await gateway.restart();
    await submit(input("apr-5", "One more Main question."), 5);
    const firstNote = '[thread "What should I keep?" closed] Keep the apricot seedlings.';
    expect(mainNotes()).toEqual([firstNote]);

    await unpair();
    gateway.script("The slate tiles arrived.", "Paired again.", "Restored after second pairing.");
    await submit(input("apr-6", "A fresh, unpaired question.", "apr-1"), 6);
    expect(JSON.stringify(gateway.requests.at(-1)?.messages)).not.toContain("What about the fig tree?");
    expect(JSON.stringify(gateway.requests.at(-1)?.messages)).not.toContain("Paired reply in the same thread.");
    await pair();
    await submit(input("apr-7", "Use my new context."), 7);
    const secondNote = '[thread "Direct message" closed] The slate tiles arrived.';
    expect(mainNotes()).toEqual([firstNote, secondNote]);
    await gateway.restart();
    await submit(input("apr-8", "Read the two handoffs."), 8);
    expect(mainNotes()).toEqual([firstNote, secondNote]);

    await unpair();
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    try {
      gateway.script(async (_model, signal) => {
        await Promise.race([waiting, once(signal!, "abort")]);
        signal?.throwIfAborted();
        return "The busy shared answer.";
      }, "Main kept going.", "Main caught up.");
      const before = gateway.callCount();
      expect(await gateway.submit(input("apr-9", "Hold this shared turn."))).toMatchObject({ status: "admitted", duplicate: false });
      await vi.waitFor(() => expect(gateway.callCount()).toBe(before + 1));
      await pair();
      await submit(input("apr-10", "Pair while the DM is busy."), 9);
      expect(mainNotes()).toEqual([firstNote, secondNote]);
      release();
      await vi.waitFor(async () => {
        expect(await (await gateway.request("alice", "/api/admin/durable/delivery")).json()).toMatchObject({ pending: 0 });
      });
      await submit(input("apr-11", "Retry the deferred digest."), 10);
      expect(mainNotes()).toEqual([firstNote, secondNote, '[thread "Hold this shared turn." closed] The busy shared answer.']);
      expect((await (await gateway.request("bob", feed)).json()).items).toEqual([]);
    } finally {
      release();
    }

    await unpair();
    beforeDelivery = true;
    gateway.script("A shared answer awaiting destination verification.");
    expect(await gateway.submit(input("apr-12", "Answer before I pair again."))).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(verifying).toBe(true));
    await pair();
    releaseVerification();
    await vi.waitFor(async () => {
      expect(await (await gateway.request("alice", "/api/admin/durable/delivery")).json()).toMatchObject({ pending: 0 });
    });
    expect(posts).toHaveLength(10);

    failPairingAfterNote = true;
    await expect(submit(input("apr-13", "Race with a restart."), 11)).rejects.toThrow("Gateway stopped after the pairing note");
    const relinked = { ...alice, email: "bob@example.test" };
    peer.users.set(alice.id, relinked);
    await pair("bob");
    await gateway.restart();
    gateway.script("Bob's own Main.");
    await submit(input("apr-14", "This is now Bob's linked account."), 11);
    expect(mainNotes()).toEqual([]);
  } finally {
    releaseVerification();
    await gateway.close();
  }
}, 15_000);

function mention(kind: "channel" | "group", text: string, timestamp: number, thread?: string, surface: "slack" | "discord" = "slack"): ChannelMessageInput {
  const channel = surface === "discord" ? "415" : kind === "channel" ? "C-orchard" : "G-orchard";
  const id = surface === "discord" ? String(timestamp) : (timestamp / 1000).toFixed(6);
  const place = surface === "discord" ? { surface, guild: "401" } as const : { surface, team: "T-garden" } as const;
  return {
    kind, agentId: "pilot", surface, requestId: surface === "discord" ? `discord:401:${channel}:${id}` : `slack:T-garden:${channel}:${id}`,
    actor: { ...place, id: "U-iris", name: "Iris" },
    route: { sink: surface, destination: { channel }, ingress: {
      ...place, botKey: "garden-bot", channel, ...(thread ? { thread } : surface === "discord" ? { replyUnder: id } : {}),
    } },
    message: { id, timestamp }, mentioned: true, text,
  };
}

it("delivers an image from a Slack channel mention and deduplicates a second delivery", async () => {
  const gateway = await startSharedGateway();
  try {
    const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=";
    const inbound = join(gateway.home, "media", "inbound");
    const path = join(inbound, "trellis.png");
    await mkdir(inbound, { recursive: true });
    await writeFile(path, Buffer.from(pixel, "base64"));
    const input = {
      ...mention("channel", "Check this trellis.", Date.UTC(2026, 10, 29)),
      attachments: [{ path, mimeType: "image/png", filename: "trellis.png" }],
    };
    gateway.script("The trellis is ready.");
    expect(await gateway.submit(input)).toMatchObject({ status: "admitted", duplicate: false });
    expect(await gateway.submit(input)).toEqual({ status: "admitted", duplicate: true });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    expect(gateway.requests).toHaveLength(1);
    expect(gateway.requests[0]?.messages.filter(({ role }) => role === "user").at(-1)?.content).toEqual(expect.arrayContaining([
      { type: "text", text: expect.stringContaining("Check this trellis.") },
      { type: "image", mimeType: "image/png", data: pixel },
    ]));
  } finally { await gateway.close(); }
});

it("admits an attachment-only Slack group mention and inlines the document", async () => {
  const gateway = await startSharedGateway();
  try {
    const inbound = join(gateway.home, "media", "inbound");
    const path = join(inbound, "garden.txt");
    await mkdir(inbound, { recursive: true });
    await writeFile(path, "Set aside two bags of peat.");
    gateway.script("I read the garden note.");
    expect(await gateway.submit({
      ...mention("group", "", Date.UTC(2026, 10, 29)),
      attachments: [{ path, mimeType: "text/plain", filename: "garden.txt" }],
    })).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    expect(JSON.stringify(gateway.requests[0]?.messages.filter(({ role }) => role === "user"))).toContain("Set aside two bags of peat.");
  } finally { await gateway.close(); }
});

it.each(["slack", "discord"] as const)("sets the first %s mention as the history floor even when it was in a thread", async (surface) => {
  const now = Date.UTC(2026, 10, 29);
  const channel = (text: string, timestamp: number, thread?: string) => mention("channel", text, timestamp, thread, surface);
  const thread = surface === "discord" ? "420" : "98.000001";
  const first = channel("Check the thread plan.", now, thread);
  const read = vi.fn<import("@mage/shared").ChannelHistoryReader>();
  const messages = [
    { id: "old", timestamp: now - 1, author: "Reid", text: "Old agenda." },
    { id: "quiet", timestamp: now + 1, author: "Reid", text: "Live edit: two trellises." },
  ];
  read.mockImplementation(() => ({ messages, more: false }));
  const gateway = await startSharedGateway({
    startChannels(ctx) { ctx.registerChannelHistoryReader?.(surface, read); },
  });
  try {
    gateway.script("Thread acknowledged.", "Two trellises.", "Still two.", "Continue without the reader.");
    expect(await gateway.submit({ ...channel("Before the bot.", now - 1), mentioned: false })).toEqual({ status: "ignored" });
    expect(await gateway.submit(first)).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    expect(read).not.toHaveBeenCalled();

    expect(await gateway.submit({ ...channel("Original, before edit.", now + 1), mentioned: false })).toEqual({ status: "ignored" });
    expect(gateway.callCount()).toBe(1);
    expect(await gateway.submit(channel("How many trellises?", now + 2))).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(2));
    const root = JSON.stringify(gateway.requests[1]?.messages);
    expect(root).toContain("Missed channel messages");
    expect(root).toContain("Reid: Live edit: two trellises.");
    expect(root).not.toContain("Original, before edit.");
    expect(root).not.toContain("Old agenda.");
    expect(root).not.toContain("Check the thread plan.");
    expect(gateway.posts[0]).toMatchObject({ durable: { ingress: { thread } }, text: "Thread acknowledged." });
    expect(gateway.posts[1]).toMatchObject({
      destination: { channel: surface === "discord" ? "415" : "C-orchard" }, text: "Two trellises.",
    });
    expect(gateway.posts[1]?.durable?.ingress.thread).toBeUndefined();

    await gateway.restart();
    expect(await gateway.submit(channel("Still two?", now + 3))).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(3));
    const restarted = JSON.stringify(gateway.requests[2]?.messages);
    expect(restarted.match(/Live edit: two trellises/g)).toHaveLength(1);
    expect(restarted).not.toContain("Old agenda.");

    read.mockRejectedValueOnce(new Error("History unavailable"));
    expect(await gateway.submit(channel("Continue?", now + 4))).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(4));
    expect(gateway.posts[3]?.text).toBe("Continue without the reader.");
  } finally {
    await gateway.close();
  }
});

it.each(["slack", "discord"] as const)("shows a %s channel thread's root on its first turn only, even with missed messages", async (surface) => {
  const now = Date.UTC(2026, 11, 3);
  const thread = surface === "discord" ? "420" : "98.000001";
  const root = "Pilot: Nightly backup failed. Retry it?";
  const read = vi.fn<import("@mage/shared").ChannelHistoryReader>();
  read.mockImplementation(({ ingress }) => ({
    messages: ingress.thread ? [{ id: "r1", timestamp: now + 2, author: "Reid", text: "Retry sounds right." }] : [],
    more: false,
  }));
  const gateway = await startSharedGateway({ startChannels(ctx) { ctx.registerChannelHistoryReader?.(surface, read); } });
  try {
    gateway.script("Main acknowledged.", "Retrying.", "Retried again.");
    expect(await gateway.submit(mention("channel", "Hello agent.", now, undefined, surface))).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));

    const reply = (text: string, timestamp: number) => ({ ...mention("channel", text, timestamp, thread, surface), threadRoot: root });
    expect(await gateway.submit(reply("yes go", now + 3))).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(2));
    const first = JSON.stringify(gateway.requests[1]?.messages);
    expect(first.match(/Thread started from: Pilot: Nightly backup failed\. Retry it\?/g)).toHaveLength(1);
    expect(first).toContain("yes go");
    expect(first).toContain("Reid: Retry sounds right.");

    expect(await gateway.submit(reply("and again", now + 4))).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(3));
    expect(JSON.stringify(gateway.requests[2]?.messages).match(/Thread started from/g)).toHaveLength(1);
  } finally {
    await gateway.close();
  }
});

it("digests an idle Discord thread into the channel parent and keeps Main separate", async () => {
  let now = Date.UTC(2026, 10, 29);
  let written!: () => void;
  const digest = new Promise<void>((resolve) => { written = resolve; });
  const gateway = await startSharedGateway({ now: () => now, threadSweepIntervalMs: 15, afterThreadNote: written });
  try {
    gateway.script("Use the raised bed.", "Water at sunrise.", "Main is ready.", "The raised bed is sunny.");
    const child = mention("channel", "Where do the ferns go?", ++now, "420", "discord");
    await gateway.submit(child);
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    const channel = mention("channel", "When should I water?", ++now, undefined, "discord");
    await gateway.submit(channel);
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(2));
    expect(gateway.posts).toMatchObject([
      { durable: { ingress: { guild: "401", channel: "415", thread: "420" } }, text: "Use the raised bed." },
      { durable: { ingress: { guild: "401", channel: "415", replyUnder: channel.message.id } }, text: "Water at sunrise." },
    ]);
    expect(gateway.posts[0].durable?.feedUrl).toBeUndefined();
    expect(JSON.stringify(gateway.requests.at(-1)?.messages)).not.toContain("Use the raised bed.");

    now += 24 * 60 * 60 * 1000 + 1;
    await digest;
    expect((await gateway.send("local", "Open my Main.", { clientSendId: "main-fern-check" })).status).toBe(202);
    expect((await (await gateway.request("local", feed)).json()).items).toMatchObject([
      { text: "Open my Main." }, { text: "Main is ready." },
    ]);
    expect(JSON.stringify(gateway.requests.at(-1)?.messages)).not.toContain("Use the raised bed.");
    await gateway.submit(mention("channel", "Is that place sunny?", ++now, undefined, "discord"));
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(3));
    const prompt = JSON.stringify(gateway.requests.at(-1)?.messages);
    expect(prompt).toContain("closed] Use the raised bed.");
    expect(prompt).toContain("Water at sunrise.");
    expect(prompt).not.toContain("Open my Main.");
  } finally {
    await gateway.close();
  }
});

it("digests group threads into the group and links only paired members' Mains", async () => {
  let now = Date.UTC(2026, 10, 29);
  let owners: string[] = [];
  let attempts = 0;
  let available = false;
  const gateway = await startSharedGateway({
    multiUser: true, now: () => now, threadSweepIntervalMs: 20,
    startChannels(ctx) {
      ctx.registerChannelParticipants?.("slack", () => {
        attempts++;
        if (!available) throw new Error("Membership temporarily unavailable");
        return [
          { id: "U-iris", owner: owners[0] },
          { id: "U-reid", owner: owners[1] },
          { id: "U-unpaired" },
        ];
      });
    },
  });
  try {
    owners = [gateway.accountId("alice"), gateway.accountId("bob")];
    gateway.script("Alice remembers.", "Bob remembers.", "We chose blue.", "The group can reopen.", "The group chose blue.", "Sure, Alice.", "Sure, Bob.", "Sure, Carol.");
    await gateway.setDurableMode("carol", true);
    expect((await gateway.send("alice", "My private favorite is olive.", { clientSendId: "favorite-alice" })).status).toBe(202);
    expect((await gateway.send("bob", "My private favorite is fuchsia.", { clientSendId: "favorite-bob" })).status).toBe(202);
    expect(await gateway.submit(mention("group", "Which color for the shed?", now, "99.000003"))).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(1));
    const childContext = JSON.stringify(gateway.requests.at(-1)?.messages);
    expect(childContext).not.toContain("My private favorite");
    expect(gateway.posts[0]?.durable?.ingress.thread).toBe("99.000003");

    now += 24 * 60 * 60 * 1000;
    await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(1));
    expect(await gateway.submit(mention("group", "One more question in the thread.", now + 1, "99.000003")))
      .toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(2));
    expect(gateway.posts[1]).toMatchObject({ text: "The group can reopen." });
    const beforeLookup = attempts;
    available = true;
    await vi.waitFor(() => expect(attempts).toBeGreaterThan(beforeLookup));
    await gateway.restart();
    expect(await gateway.submit(mention("group", "Remind the group.", now + 2))).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toHaveLength(3));
    const parentContext = JSON.stringify(gateway.requests.at(-1)?.messages);
    expect(parentContext.match(/closed\] We chose blue\./g)).toHaveLength(1);
    expect(parentContext).not.toContain("My private favorite");

    for (const user of ["alice", "bob", "carol"] as const) {
      expect((await gateway.send(user, "What changed?", { clientSendId: "group-check" })).status).toBe(202);
      const messages = gateway.requests.at(-1)?.messages;
      const notes = messages?.filter(({ role, content }) => role === "user" &&
        content === '[group DM thread "Which color for the shed?" closed] We chose blue.');
      expect(notes).toHaveLength(user === "carol" ? 0 : 1);
      const { items } = await (await gateway.request(user, feed)).json() as import("@mage/shared").FeedWindow;
      const events = items.filter((item) => item.role === "event" && item.kind === "thread-closed");
      if (user === "carol") {
        expect(events).toHaveLength(0);
      } else {
        expect(events).toMatchObject([{ kind: "thread-closed", group: true, surface: "slack", title: "Which color for the shed?", text: "We chose blue." }]);
        expect(events[0]).not.toHaveProperty("threadId");
      }
    }
    expect(gateway.posts).toHaveLength(3);
    const groupEvents = async () => {
      const window = await (await gateway.request("alice", feed)).json() as import("@mage/shared").FeedWindow;
      return window.items.filter((item) => item.role === "event" && item.kind === "thread-closed").filter((item) => item.group);
    };
    const [first] = await groupEvents();
    expect(first?.closeKey).toEqual(expect.any(String));
    now += 24 * 60 * 60 * 1000;
    await vi.waitFor(async () => {
      const events = await groupEvents();
      expect(events).toMatchObject([{ closeKey: first?.closeKey, text: "The group can reopen." }]);
      expect(events[0]).not.toHaveProperty("threadId");
    });
  } finally {
    await gateway.close();
  }
}, 12_000);

it.each([
  { surface: "slack", kind: "group" },
  { surface: "discord", kind: "channel" },
] as const)("lets a second member stop the active $surface $kind turn and acknowledges continuity commands", async ({ surface, kind }) => {
  const gateway = await startSharedGateway();
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  try {
    gateway.script(async (_model, signal) => {
      await Promise.race([once(signal!, "abort"), finished]);
      signal?.throwIfAborted();
      return "The turn finished without a stop.";
    }, "The next question is answered.");
    const input = mention(kind, "Write a planting plan.", Date.UTC(2026, 10, 29), undefined, surface);
    expect(await gateway.submit(input)).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.callCount()).toBe(1));
    const command = {
      kind, agentId: input.agentId, route: input.route,
      actor: { ...input.actor, id: "U-reid", name: "Reid" },
    } as const;
    expect(await gateway.command({ ...command, command: "ignored" })).toEqual({ status: "ignored" });
    expect(await gateway.command({ ...command, command: "stop" })).toEqual({ status: "stopped" });
    expect(await gateway.command({ ...command, command: "stop" })).toEqual({ status: "already_finished" });
    expect(await gateway.submit(mention(kind, "Try a shorter plan.", input.message.timestamp + 1, undefined, surface))).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.posts).toMatchObject([{ text: "The next question is answered." }]));
  } finally {
    finish();
    await gateway.close();
  }
});

it.each(["pending", "sending"] as const)("recovers a shared reply interrupted in %s without double posting", async (stage) => {
  let paused = true;
  let interrupted = false;
  const pauseDelivery = async (signal: AbortSignal) => {
    if (!paused) return;
    interrupted = true;
    if (!signal.aborted) await once(signal, "abort");
  };
  const gateway = await startSharedGateway({
    deliveryFixture: stage === "pending" ? { beforeSend: pauseDelivery } : { afterSend: pauseDelivery },
  });
  async function deliveryMetrics() {
    return (await gateway.request("local", "/api/admin/durable/delivery")).json();
  }
  try {
    const input = dm("U-alder", "Did the trays arrive?");
    gateway.script("They arrived yesterday.");
    expect(await gateway.submit(input)).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(interrupted).toBe(true));
    expect(gateway.posts).toHaveLength(stage === "pending" ? 0 : 1);
    paused = false;
    await gateway.restart();
    await vi.waitFor(async () => {
      expect(await deliveryMetrics()).toMatchObject({ pending: 0, uncertain: stage === "sending" ? 1 : 0 });
      expect(gateway.posts).toMatchObject([{ destination: { channel: "D-U-alder" }, text: "They arrived yesterday." }]);
    });
    expect(await gateway.submit(input)).toEqual({ status: "admitted", duplicate: true });
    expect(gateway.callCount()).toBe(1);
  } finally {
    await gateway.close();
  }
});
