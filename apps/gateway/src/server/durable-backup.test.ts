import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ChannelMessageInput, ExtensionContext, FeedWindow } from "@yoplai/shared";
import { expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";
import { channelInput, feed, latch, mainFeed, post, restore, takeBackup, backupRoute, createRoom } from "../test-utils/durable-backup.js";

it("refuses a second opener in process and releases the home on shutdown", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const { startServer } = await import("./index.js");
    let duplicate: ReturnType<typeof startServer> | undefined;
    try {
      expect(() => { duplicate = startServer(0, "127.0.0.1"); }).toThrow(/Another gateway \(pid \d+\) holds /);
    } finally {
      const server = duplicate;
      if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await gateway.restart();
    expect((await gateway.request("local", "/health")).status).toBe(200);
  } finally {
    await gateway.close();
  }
}, 15_000);


it("backs up active and closed agent stores, the room store and conversation file bytes", async () => {
  const gateway = await startDurableTestGateway({ additionalAgents: [{ id: "spare", model: { provider: "faux", model: "fixture" } }] });
  try {
    gateway.script("The seedlings are ready.", "Catalogue recorded.");
    expect((await gateway.send("local", "Count the seedlings.", { clientSendId: "seed-count" })).status).toBe(202);
    expect((await gateway.request("local", "/api/agents/spare/messages", post({
      message: "Keep the catalogue.", clientSendId: "catalogue",
    }))).status).toBe(202);
    await vi.waitFor(async () => expect((await feed(gateway, "/api/agents/spare/feed")).at(-1)?.role).toBe("assistant"));
    gateway.setSingleAgentMode("pilot");
    await gateway.restart();
    expect((await gateway.request("local", backupRoute, {
      method: "POST", headers: { Origin: "https://orchard.example.test" },
    })).status).toBe(403);
    const file = await gateway.seedConversationFile("local", "seed-count.txt", "Basil: 14\n");
    const outside = path.join(gateway.home, "orchard-plan.txt");
    await fs.writeFile(outside, "Other orchard data.\n");
    const symlink = path.join(path.dirname(file), "orchard-link.txt");
    await fs.symlink(outside, symlink);
    const response = await gateway.request("local", backupRoute, { method: "POST" });
    expect(response.status, await response.clone().text()).toBe(200);
    const { folder, manifest } = await response.json();
    const root = path.join(gateway.home, "backups", folder);
    expect(manifest).toMatchObject({
      at: expect.any(String),
      gatewayVersion: expect.any(String),
      durableVersion: expect.any(String),
      agents: [
        { id: "pilot", store: "agents/pilot/durable/agent.sqlite" },
        { id: "spare", store: "agents/spare/durable/agent.sqlite" },
      ],
    });
    expect(JSON.parse(await fs.readFile(path.join(root, "manifest.json"), "utf8"))).toEqual(manifest);
    expect((await fs.stat(path.join(root, "agents/pilot/durable/agent.sqlite"))).size).toBeGreaterThan(0);
    expect((await fs.stat(path.join(root, "rooms.sqlite"))).size).toBeGreaterThan(0);
    expect(await fs.readFile(path.join(root, path.relative(gateway.home, file)), "utf8")).toBe("Basil: 14\n");
    await expect(fs.lstat(path.join(root, path.relative(gateway.home, symlink)))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await gateway.close();
  }
}, 15_000);

it("restores the saved feed and attachment bytes, and keeps newer files and stores aside", async () => {
  const gateway = await startDurableTestGateway({ additionalAgents: [{ id: "spare", model: { provider: "faux", model: "fixture" } }] });
  try {
    expect((await gateway.send("local", "Basil inventory.", { clientSendId: "before" })).status).toBe(202);
    const file = await gateway.seedConversationFile("local", "inventory.txt", "Basil: 14\n");
    const response = await gateway.request("local", backupRoute, { method: "POST" });
    expect(response.status).toBe(200);
    const { folder } = await response.json();
    const root = path.join(gateway.home, "backups", folder);
    const metrics = async () => (await (await gateway.request("local", "/api/ops/metrics")).json()).metrics;
    expect(await metrics()).toEqual([
      { id: "queue_age_seconds", agentId: "*", value: 0 },
      { id: "uncertain_deliveries", agentId: "*", value: 0 },
    ]);
    await expect(restore(gateway.home, root)).rejects.toThrow(/Another gateway \(pid \d+\) holds /);

    await fs.writeFile(file, "Mint: 21\n");
    gateway.script("Mint delivered.");
    expect((await gateway.send("local", "Mint inventory.", { clientSendId: "after" })).status).toBe(202);
    expect((await gateway.request("local", "/api/agents/spare/messages", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Later store.", clientSendId: "later" }),
    })).status).toBe(202);

    await gateway.restart(undefined, async () => { await restore(gateway.home, root); });
    expect(await metrics()).toContainEqual({ id: "restore_outcome", agentId: "*", value: 1, at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) });
    const feed = await (await gateway.request("local", "/api/agents/pilot/feed")).json() as FeedWindow;
    expect(feed.items.map(({ text }) => text)).toEqual(["Basil inventory.", "The seedlings are ready."]);
    expect(await fs.readFile(file, "utf8")).toBe("Basil: 14\n");
    const spare = path.join(gateway.home, "agents/spare/durable");
    expect(await fs.readdir(spare)).toEqual([expect.stringMatching(/^agent\.sqlite\.pre-restore-/)]);
    const liveDir = path.join(gateway.home, "conversation-files");
    const aside = (await fs.readdir(gateway.home)).find((name) => name.startsWith("conversation-files.pre-restore-"));
    expect(aside).toBeDefined();
    expect(await fs.readFile(path.join(gateway.home, aside!, path.relative(liveDir, file)), "utf8")).toBe("Mint: 21\n");
  } finally {
    await gateway.close();
  }
}, 35_000);

it("refuses incomplete and incompatible backups and reports the failed restore after startup", async () => {
  const gateway = await startDurableTestGateway();
  try {
    expect((await gateway.send("local", "Log the basil.", { clientSendId: "log" })).status).toBe(202);
    const { root, manifest } = await takeBackup(gateway);
    const incomplete = await fs.mkdtemp(path.join(gateway.home, "backups", "incomplete-"));
    await fs.writeFile(path.join(root, "manifest.json"), JSON.stringify({ ...manifest, durableVersion: "0.0.0" }));
    await gateway.restart(undefined, async () => {
      await expect(restore(gateway.home, incomplete)).rejects.toThrow("Incomplete backup: manifest.json is missing.");
      await expect(restore(gateway.home, root)).rejects.toThrow(/Backup Pi Durable version 0\.0\.0 does not match installed version/);
    });
    expect((await feed(gateway)).map(({ text }) => text)).toEqual(["Log the basil.", "The seedlings are ready."]);
    const { metrics } = await (await gateway.request("local", "/api/ops/metrics")).json();
    expect(metrics).toContainEqual({ id: "restore_outcome", agentId: "*", value: 0, at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) });
  } finally {
    await gateway.close();
  }
}, 30_000);

it("restricts backup to a superadmin and restores each account's private feed and project files", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    expect((await gateway.request("bob", backupRoute, { method: "POST" })).status).toBe(403);
    expect((await gateway.request("bob", "/api/ops/metrics")).status).toBe(403);
    gateway.script("Basil counted.", "Mint counted.", "New basil count.");
    expect((await gateway.send("alice", "My basil.", { clientSendId: "basil" })).status).toBe(202);
    expect((await gateway.send("bob", "My mint.", { clientSendId: "mint" })).status).toBe(202);
    const project = await gateway.request("alice", "/api/chat-projects", post({ name: "Basil inventory" }));
    expect(project.status).toBe(201);
    const { id } = await project.json();
    const files = `/api/chat-projects/${id}/files`;
    const body = new FormData();
    body.append("file", new File(["Basil trays: 17\n"], "inventory.txt", { type: "text/plain" }));
    const upload = await gateway.request("alice", files, { method: "POST", body });
    expect(upload.status).toBe(201);
    const file = await upload.json();
    const { root } = await takeBackup(gateway, "alice");
    expect((await gateway.request("alice", files + "/" + file.id, { method: "DELETE" })).ok).toBe(true);
    expect((await gateway.send("alice", "New count.", { clientSendId: "new" })).status).toBe(202);
    await gateway.restart(undefined, async () => { await restore(gateway.home, root); });
    expect((await feed(gateway, mainFeed, "alice")).map(({ text }) => text)).toEqual(["My basil.", "Basil counted."]);
    expect((await feed(gateway, mainFeed, "bob")).map(({ text }) => text)).toEqual(["My mint.", "Mint counted."]);
    const list = await gateway.request("alice", files);
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ items: [{ id: file.id, name: "inventory.txt" }] });
    expect((await gateway.request("bob", files)).status).toBe(404);
    expect(await fs.readFile(path.join(gateway.home, "sessions", "users", gateway.accountId("alice"), "chat-projects", id, "files", file.id), "utf8"))
      .toBe("Basil trays: 17\n");
  } finally {
    await gateway.close();
  }
}, 25_000);


it("replays the saved room backlog once in order and removes post-backup channel activity", async () => {
  let context!: ExtensionContext;
  const posts: string[] = [];
  const reachedFanout = latch();
  const releaseFanout = latch();
  let pauseFanout = false;
  const gateway = await startDurableTestGateway({
    async beforeRoomFanout() {
      if (!pauseFanout) return;
      reachedFanout.release();
      await releaseFanout.promise;
    },
    startChannels(ctx) {
      context = ctx;
      ctx.registerChannelVerifier?.("slack", () => true);
      ctx.registerDeliverySink("slack", async ({ text }) => {
        posts.push(text);
        return { receipt: "pear-channel-receipt" };
      });
    },
  });
  try {
    const { id, route } = await createRoom(gateway);
    const roomFeed = route + "/feed";
    const say = async (clientSendId: string, message: string) => {
      expect((await gateway.request("local", route + "/messages", post({ clientSendId, message }))).ok).toBe(true);
    };
    const roomTexts = async () => (await feed(gateway, roomFeed)).map(({ text }) => text);
    const channel = { surface: "slack", workspace: "garden", channelId: "seed-count" };
    expect((await gateway.request("local", route + "/channels", { ...post(channel), method: "PUT" })).ok).toBe(true);
    gateway.script("Three pear trees.", "The fourth is ready.", "I saw both notes.");
    await say("prior", "@pilot Count the pear trees.");
    await vi.waitFor(async () => expect(await roomTexts()).toEqual(["@pilot Count the pear trees.", "Three pear trees."]));

    pauseFanout = true;
    await say("first", "The south bed is ready.");
    await vi.waitFor(async () => expect(await Promise.race([reachedFanout.promise.then(() => "held"), delay(50, "open")])).toBe("held"));
    await say("second", "The north bed is next.");
    const { root, manifest } = await takeBackup(gateway);
    expect(manifest.roomSequences).toContainEqual({ roomId: id, lastSeq: 4 });
    expect(manifest.watermarks).toContainEqual(expect.objectContaining({ agentId: "pilot", roomId: id, delivered: expect.any(Number) }));
    expect(manifest.watermarks.find((row: { agentId: string; roomId: string }) => row.roomId === id && row.agentId === "pilot").delivered)
      .toBeLessThan(3);

    pauseFanout = false;
    releaseFanout.release();
    const message: ChannelMessageInput = {
      ...channelInput, owner: undefined, requestId: "room-channel-later", message: { id: "pear-count", timestamp: Date.now() },
      mentioned: true, text: "Count the fourth tree.",
    };
    expect(await context.submitChannelInput!(message)).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(posts).toEqual(["The fourth is ready."]));

    await gateway.restart(undefined, async () => { await restore(gateway.home, root); });
    expect(await roomTexts()).toEqual([
      "@pilot Count the pear trees.", "Three pear trees.", "The south bed is ready.", "The north bed is next.",
    ]);
    await say("later-web", "@pilot Read both bed notes.");
    await vi.waitFor(async () => expect((await roomTexts()).at(-1)).toBe("I saw both notes."));
    expect(gateway.callCount()).toBe(3);
    const prompt = gateway.requests.at(-1)?.messages
      .filter(({ role }) => role === "user").map(({ content }) => typeof content === "string" ? content :
        content.map((part) => part.type === "text" ? part.text : "").join("")).join("\n") ?? "";
    expect(prompt.match(/The south bed is ready\.|The north bed is next\./g)).toEqual([
      "The south bed is ready.", "The north bed is next.",
    ]);
    expect(posts).toEqual(["The fourth is ready."]);
  } finally {
    releaseFanout.release();
    await gateway.close();
  }
}, 25_000);

it("deduplicates a bound-channel reply when a restored backlog forms a shorter room batch", async () => {
  let context!: ExtensionContext;
  const posts: string[] = [];
  const fanout = latch();
  const held = latch();
  let pauseFanout = false;
  const gateway = await startDurableTestGateway({
    async beforeRoomFanout() {
      if (!pauseFanout) return;
      held.release();
      await fanout.promise;
    },
    startChannels(ctx) {
      context = ctx;
      ctx.registerChannelVerifier?.("slack", () => true);
      ctx.registerDeliverySink("slack", async ({ text }) => {
        posts.push(text);
        return { receipt: "room-basil-receipt" };
      });
    },
  });
  try {
    const { route } = await createRoom(gateway);
    const roomFeed = route + "/feed";
    const channel = { surface: "slack", workspace: "garden", channelId: "seed-count" };
    expect((await gateway.request("local", route + "/channels", { ...post(channel), method: "PUT" })).ok).toBe(true);
    gateway.script("Four trays counted.", "Four trays counted.");
    pauseFanout = true;
    expect(await context.submitChannelInput!({
      ...channelInput, owner: undefined, mentioned: true, message: { id: "room-basil", timestamp: Date.now() },
    })).toMatchObject({ status: "admitted", duplicate: false });
    await held.promise;
    const { root } = await takeBackup(gateway);
    expect((await gateway.request("local", "/api/agents/pilot/threads", post({}))).status).toBe(201);
    expect((await gateway.request("local", route + "/messages", post({
      clientSendId: "later-context", message: "There is a fifth tray in the shed.",
    }))).ok).toBe(true);
    pauseFanout = false;
    fanout.release();
    await vi.waitFor(() => expect(posts).toEqual(["Four trays counted."]));
    await gateway.restart(undefined, async () => { await restore(gateway.home, root); });
    await vi.waitFor(async () => {
      expect((await feed(gateway, roomFeed)).map(({ text }) => text)).toEqual([
        "Check the seedlings.", "Four trays counted.",
      ]);
      const delivery = await gateway.request("local", "/api/admin/durable/delivery");
      expect(await delivery.json()).toMatchObject({ pending: 0, uncertain: 0 });
    }, { timeout: 5000 });
    expect(gateway.callCount()).toBe(2);
    expect(posts).toEqual(["Four trays counted."]);
  } finally {
    fanout.release();
    await gateway.close();
  }
}, 25_000);

it("replays a saved thread mention even when the agent had no store or root room events", async () => {
  const gateway = await startDurableTestGateway({ additionalAgents: [{ id: "spare", model: { provider: "faux", model: "fixture" } }] });
  try {
    gateway.setSingleAgentMode("pilot");
    const { route } = await createRoom(gateway);
    expect((await gateway.request("local", route + "/agents", post({ agentId: "spare" }))).ok).toBe(true);
    const create = await gateway.request("local", route + "/threads", post({}));
    expect(create.status).toBe(201);
    const { id } = await create.json();
    const thread = route + "/threads/" + id;
    expect((await gateway.request("local", thread + "/messages", post({
      message: "@spare Count the trays.", clientSendId: "thread-only",
    }))).ok).toBe(true);
    expect(await feed(gateway, route + "/feed")).toEqual([]);
    const { root, manifest } = await takeBackup(gateway);
    expect(manifest.agents).not.toContainEqual(expect.objectContaining({ id: "spare" }));
    await gateway.restart(undefined, async () => {
      await restore(gateway.home, root);
      gateway.setSingleAgentMode(null);
    });
    await vi.waitFor(async () => expect((await feed(gateway, thread + "/feed")).map(({ text }) => text)).toEqual([
      "@spare Count the trays.", "The seedlings are ready.",
    ]), { timeout: 5000 });
    expect(gateway.callCount()).toBe(1);
  } finally {
    await gateway.close();
  }
}, 20_000);
