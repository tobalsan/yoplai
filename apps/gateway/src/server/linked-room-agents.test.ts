import path from "node:path";
import fs from "node:fs/promises";
import type { FeedWindow } from "@mage/shared";
import { expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";
import { runtimeFixture } from "../test-utils/durable-runtime.js";
import { deviceKey, json, latch, linkedGateways, offered, startDesktop, threadRoom } from "../test-utils/linked-rooms.js";

it("lists lending agents across the real device link", async () => {
  const { hub, desktop } = await linkedGateways();
  try {
    await vi.waitFor(async () => {
      const response = await desktop.request("/api/rooms/borrowable-agents");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        items: expect.arrayContaining([{ id: "iris@ridge", name: "Iris" }]),
      });
    }, { timeout: 12_000, interval: 200 });
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 30_000);

it("shows a borrowed agent's description and avatar in the offer and in room detail", async () => {
  const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  // A stored photo over the old 128 KiB inline cap: PNG signature, then filler the lender must not send inline.
  const photo = Buffer.concat([pixel, Buffer.alloc(300 * 1024, 7)]);
  const { hub, desktop } = await linkedGateways({ irisYaml: "role: Checks the beds\navatar: face.png", irisFiles: { "face.png": photo } });
  try {
    const offered = await vi.waitFor(async () => {
      const response = await desktop.request("/api/rooms/borrowable-agents");
      const items = (await response.json() as { items: { id: string; avatar: string }[] }).items;
      expect(items).toContainEqual(expect.objectContaining({ id: "iris@ridge" }));
      return items.find(({ id }) => id === "iris@ridge")!;
    }, { timeout: 12_000, interval: 200 });
    expect(offered).toEqual({
      id: "iris@ridge", name: "Iris", description: "Checks the beds",
      avatar: expect.stringMatching(/^\/api\/rooms\/borrowable-avatar\?agent=iris%40ridge&v=[\w-]+$/),
    });

    const creation = await desktop.request("/api/rooms", json("POST", { name: "Beds", agentIds: ["iris@ridge"] }));
    const { id } = await creation.json() as { id: string };
    const detailResponse = await desktop.request("/api/rooms/" + id);
    const detailText = await detailResponse.text();
    expect(detailText.length).toBeLessThan(2_000);
    const detail = JSON.parse(detailText) as { agents: unknown[] };
    expect(detail.agents).toEqual([{
      id: "iris@ridge", name: "Iris", description: "Checks the beds", borrowed: true,
      avatar: expect.stringMatching(new RegExp(`^/api/rooms/${id}/agent-avatar\\?agent=iris%40ridge&v=[\\w-]+$`)),
    }]);

    for (const url of [offered.avatar, (detail.agents[0] as { avatar: string }).avatar]) {
      const image = await desktop.request(url);
      expect(image.status).toBe(200);
      expect(image.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await image.arrayBuffer()).equals(photo)).toBe(true);
    }

    // The lender's file disappears while linked: the old URL answers 404 and the page keeps the default image.
    await fs.rm(path.join(hub.home, "agents", "iris", "face.png"));
    const gone = await desktop.request(offered.avatar);
    expect([gone.status, gone.headers.get("cache-control")]).toEqual([404, "no-store"]);
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 30_000);

it("carries a ribbon choice across the device link and into a room", async () => {
  const avatar = "ribbon:v1:round:happy:coral";
  const { hub, desktop } = await linkedGateways({ irisYaml: `avatar: ${avatar}` });
  try {
    await vi.waitFor(async () => {
      const response = await desktop.request("/api/rooms/borrowable-agents");
      expect(await response.json()).toMatchObject({ items: expect.arrayContaining([{ id: "iris@ridge", name: "Iris", avatar }]) });
    }, { timeout: 12_000, interval: 200 });
    const creation = await desktop.request("/api/rooms", json("POST", { name: "Ribbon room", agentIds: ["iris@ridge"] }));
    expect(creation.status).toBe(201);
    const { id } = await creation.json() as { id: string };
    expect(await (await desktop.request("/api/rooms/" + id)).json()).toMatchObject({
      agents: [{ id: "iris@ridge", name: "Iris", avatar, borrowed: true }],
    });
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 30_000);

it("keeps extension runtime agents local when they cannot use shared room tools", async () => {
  const hub = await startDurableTestGateway({
    multiUser: true,
    extraConfig: { rooms: { lendAgents: true } },
    additionalAgents: [{ id: "harbor", model: { provider: "echo", model: "fixture" }, extraYaml: "sdk: echo" }],
    fixtureExtensions: [runtimeFixture(async () => ({ text: "Harbor is ready." }))],
  });
  let desktop: Awaited<ReturnType<typeof startDesktop>> | undefined;
  try {
    expect(await (await hub.request("alice", "/api/agents/harbor")).json()).toHaveProperty("durable", true);
    const { origin, key } = await deviceKey(hub, "alice");
    const peer = await startDesktop(origin, key, "ridge");
    desktop = peer;
    const agents = await vi.waitFor(async () => {
      const response = await peer.request("/api/rooms/borrowable-agents");
      const result = await response.json();
      expect(result.items).toContainEqual({ id: "pilot@ridge", name: "pilot" });
      return result.items;
    }, { timeout: 12_000, interval: 200 });
    expect(agents).toEqual([{ id: "pilot@ridge", name: "pilot" }]);
    const creation = await peer.request("/api/rooms", json("POST", { name: "Harbor review", agentIds: ["harbor@ridge"] }));
    expect(creation.status).toBe(400);
  } finally {
    await desktop?.close();
    await hub.close();
  }
}, 30_000);

it("puts a local answer and a borrowed answer in the same room feed", async () => {
  const { hub, desktop } = await linkedGateways();
  try {
    hub.script("Checked by the linked iris.");
    await vi.waitFor(async () => {
      const result = await desktop.request("/api/rooms/borrowable-agents");
      expect(await result.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: "iris@ridge" })]) });
    }, { timeout: 12_000, interval: 200 });

    const creation = await desktop.request("/api/rooms", json("POST", {
      name: "Orchard review", agentIds: ["pilot", "iris@ridge"],
    }));
    expect(creation.status).toBe(201);
    const { id } = await creation.json() as { id: string };
    const room = "/api/rooms/" + id;

    await vi.waitFor(async () => {
      const detail = await desktop.request(room);
      expect(await detail.json()).toMatchObject({ agents: expect.arrayContaining([expect.objectContaining({ id: "iris@ridge", name: "Iris" })]) });
    });
    const message = await desktop.request(room + "/messages", json("POST", {
      clientSendId: "orchard-review", message: "@pilot and @iris please check the harvest.",
    }));
    expect(message.status).toBe(200);

    await vi.waitFor(async () => {
      const feed = await desktop.request(room + "/feed");
      expect(await feed.json()).toMatchObject({ items: expect.arrayContaining([
        expect.objectContaining({ role: "assistant", text: "Checked by the local pilot." }),
        expect.objectContaining({ role: "assistant", text: "Checked by the linked iris." }),
      ]) });
    }, { timeout: 12_000, interval: 200 });
    const window = await (await desktop.request(room + "/feed")).json() as FeedWindow;
    const borrowed = window.items.find((item) => item.role === "assistant" && item.text === "Checked by the linked iris.")!;
    const detail = await (await desktop.request(room + "/feed/messages/" + borrowed.id)).json();
    expect(detail).not.toHaveProperty("parts");
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 30_000);

it("answers in the thread feed, not the room feed, for an agent from a linked gateway", async () => {
  const { hub, desktop } = await linkedGateways();
  try {
    await offered(desktop);
    const creation = await desktop.request("/api/rooms", json("POST", { name: "Orchard threads", agentIds: ["pilot", "iris@ridge"] }));
    const { id } = await creation.json() as { id: string };
    const room = "/api/rooms/" + id;
    await vi.waitFor(async () => expect((await (await desktop.request(room)).json()).agents).toHaveLength(2));
    const thread = await (await desktop.request(room + "/threads", json("POST", {}))).json() as { id: string };
    const path = room + "/threads/" + thread.id;
    const threadFeed = async () => await (await desktop.request(path + "/feed")).json() as FeedWindow;
    hub.script("The linked iris checked the beds.");

    const asked = await (await desktop.request(path + "/messages", json("POST", { clientSendId: "remote-ask", message: "@iris what about the beds?" }))).json() as { id: string };
    await vi.waitFor(async () => {
      const { items } = await threadFeed();
      expect(items).toContainEqual(expect.objectContaining({ role: "assistant", sender: "Iris", text: "The linked iris checked the beds." }));
      expect(items.find((item) => item.id === asked.id)).toMatchObject({ mentions: [{ agentId: "iris@ridge", state: "replied" }] });
    }, { timeout: 12_000, interval: 200 });
    expect((await threadFeed()).items.map((item) => (item as { sender?: string }).sender)).not.toContain("System");
    expect((await (await desktop.request(room + "/feed")).json() as FeedWindow).items).toEqual([]);

    await desktop.script("Checked by the local pilot.");
    await desktop.request(path + "/messages", json("POST", { clientSendId: "local-ask", message: "@pilot and the shed?" }));
    await vi.waitFor(async () => expect((await threadFeed()).items).toContainEqual(
      expect.objectContaining({ role: "assistant", sender: "pilot", text: "Checked by the local pilot." }),
    ), { timeout: 12_000, interval: 200 });
    expect(hub.callCount()).toBe(1);
    const list = await (await desktop.request(room + "/threads")).json() as { items: { replyCount: number }[] };
    expect(list.items[0]).toMatchObject({ replyCount: 4 });
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 30_000);

it("gives a borrowed agent host history, instructions, files and notes", async () => {
  const { hub, desktop } = await linkedGateways();
  try {
    await vi.waitFor(async () => {
      const result = await desktop.request("/api/rooms/borrowable-agents");
      expect(await result.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: "iris@ridge" })]) });
    }, { timeout: 25_000, interval: 200 });
    const creation = await desktop.request("/api/rooms", json("POST", { name: "Orchard files" }));
    expect(creation.status).toBe(201);
    const { id } = await creation.json() as { id: string };
    const room = "/api/rooms/" + id;
    const early = await desktop.request(room + "/messages", json("POST", {
      clientSendId: "earlier", message: "Earlier harvest count is six.",
    }));
    expect(early.status).toBe(200);
    expect((await desktop.request(room + "/instructions", json("PUT", { text: "Check the fruit count." }))).status).toBe(200);
    expect((await desktop.request(room + "/notes", json("PUT", { text: "Forecast due Friday." }))).status).toBe(200);
    const upload = new FormData();
    upload.set("file", new File(["Six pears."], "forecast.txt", { type: "text/plain" }));
    const uploaded = await desktop.request(room + "/files", { method: "POST", body: upload });
    expect(uploaded.status).toBe(201);
    const { id: fileId } = await uploaded.json() as { id: string };

    expect((await desktop.request(room + "/agents", json("POST", { agentId: "iris@ridge" }))).status).toBe(200);
    await vi.waitFor(async () => {
      const detail = await desktop.request(room);
      expect(await detail.json()).toMatchObject({ agents: [expect.objectContaining({ id: "iris@ridge" })] });
    });
    hub.script(
      { tool: "session_history", args: { action: "read", from: "r_1", to: "r_1" } },
      { tool: "room_file_read", args: { fileId } },
      { tool: "room_file_create", args: { name: "review.txt", text: "Harvest verified." } },
      { tool: "room_file_update", args: { fileId, text: "Seven pears." } },
      { tool: "room_file_read", args: { fileId } },
      { tool: "room_notes_append", args: { text: "Updated the forecast." } },
      { tool: "room_file_create", args: { name: "too-large.txt", text: '"'.repeat(5 * 1024 * 1024) } },
      "Filed the harvest review.",
    );
    expect((await desktop.request(room + "/messages", json("POST", {
      clientSendId: "review", message: "@iris please update the forecast.",
    }))).status).toBe(200);
    await vi.waitFor(async () => {
      const feed = await desktop.request(room + "/feed");
      expect(await feed.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ text: "Filed the harvest review." })]) });
    }, { timeout: 25_000, interval: 200 });

    expect(hub.prompt(0)).toEqual(expect.stringContaining("Check the fruit count."));
    expect(hub.prompt(0)).toEqual(expect.stringContaining("Forecast due Friday."));
    expect(hub.prompt(0)).toEqual(expect.stringContaining("Six pears."));
    const results = new Map(hub.requests.flatMap(({ messages }) => messages.flatMap((message) =>
      message.role === "toolResult" ? [[message.toolCallId, {
        name: message.toolName, isError: message.isError,
        text: message.content.map((block) => block.type === "text" ? block.text : "").join(""),
      }] as const] : [])));
    expect([...results.values()]).toMatchObject([
      { name: "session_history", isError: false, text: expect.stringContaining("Earlier harvest count is six.") },
      { name: "room_file_read", isError: false, text: "Six pears." },
      { name: "room_file_create", isError: false, text: expect.stringContaining("review.txt") },
      { name: "room_file_update", isError: false, text: expect.stringContaining("forecast.txt") },
      { name: "room_file_read", isError: false, text: "Seven pears." },
      { name: "room_notes_append", isError: false },
      { name: "room_file_create", isError: true, text: expect.stringContaining("9 MiB") },
    ]);
    const { items } = await (await desktop.request(room + "/files")).json() as { items: { id: string; name: string }[] };
    const review = items.find(({ name }) => name === "review.txt");
    expect(review).toBeDefined();
    expect(await (await desktop.request(room + "/files/" + review!.id)).text()).toBe("Harvest verified.");
    expect(await (await desktop.request(room + "/files/" + fileId)).text()).toBe("Seven pears.");
    expect(await (await desktop.request(room + "/notes")).json()).toMatchObject({ text: expect.stringContaining("Updated the forecast.") });
    expect(items.some(({ name }) => name === "too-large.txt")).toBe(false);
    const digest = await hub.appendLinkedDigest(id, "iris", "The north trees are in bloom.");
    expect(digest.row).toMatchObject({ id: "r_4", seq: 4, text: "The north trees are in bloom." });
    await hub.appendLinkedDigest(id, "iris", "A retry must keep the original digest.");
    const hostFeed = await (await desktop.request(room + "/feed")).json() as FeedWindow;
    expect(digest.feed.items.map(({ id }) => id)).toEqual(["r_1", "r_2", "r_3", "r_4"]);
    expect(hostFeed.items.filter((item) => item.role === "user" && item.sender === "Thread digest")).toMatchObject([
      { id: "r_4", text: "The north trees are in bloom." },
    ]);
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 45_000);

it("seeds a thread opened from a linked agent's room answer with that answer", async () => {
  const { hub, desktop } = await linkedGateways();
  try {
    await offered(desktop);
    const creation = await desktop.request("/api/rooms", json("POST", { name: "Orchard seed", agentIds: ["iris@ridge"] }));
    const room = "/api/rooms/" + (await creation.json()).id;
    await vi.waitFor(async () => expect((await (await desktop.request(room)).json()).agents).toHaveLength(1));
    hub.script("The east trees have nine pears.", "Nine pears, as I said, and the beds are watered.");
    await desktop.request(room + "/messages", json("POST", { clientSendId: "count", message: "@iris how many pears are on the east trees?" }));
    const answer = await vi.waitFor(async () => {
      const found = ((await (await desktop.request(room + "/feed")).json()) as FeedWindow).items.find((item) => item.role === "assistant");
      expect(found).toBeDefined();
      return found!;
    }, { timeout: 12_000, interval: 200 });

    const thread = await (await desktop.request(room + "/threads", json("POST", { messageId: answer.id }))).json() as { id: string };
    const path = room + "/threads/" + thread.id;
    await desktop.request(path + "/messages", json("POST", { clientSendId: "follow-up", message: "@iris and the beds?" }));
    await vi.waitFor(async () => expect(((await (await desktop.request(path + "/feed")).json()) as FeedWindow).items).toContainEqual(
      expect.objectContaining({ role: "assistant", text: "Nine pears, as I said, and the beds are watered." }),
    ), { timeout: 12_000, interval: 200 });

    const seen = JSON.stringify(hub.requests.at(-1)?.messages);
    expect(seen).toContain("The east trees have nine pears.");
    expect(seen).toContain("how many pears are on the east trees?");
    expect(seen).toContain("and the beds?");
    expect(hub.callCount()).toBe(2);
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 30_000);

it("keeps close, reopen and the digest with the host while an agent from a linked gateway answers in the thread", async () => {
  const { hub, desktop } = await linkedGateways();
  try {
    const { room, path, thread, feed, post, answered } = await threadRoom(desktop);
    const roomFeed = async () => (await (await desktop.request(room + "/feed")).json() as FeedWindow).items;
    hub.script("The east trees have nine pears.", "The west trees have six pears.");
    await post("first", "@iris count the east trees.");
    await answered("The east trees have nine pears.");

    const closed = await desktop.request(path + "/close", json("POST", { generation: 1 }));
    expect(closed.status).toBe(200);
    expect(await closed.json()).toMatchObject({ id: thread, closed: true });
    const digests = (await roomFeed()).filter((item) => item.text.startsWith("[thread"));
    expect(digests).toMatchObject([{ text: expect.stringContaining("The east trees have nine pears.") }]);

    await post("second", "@iris count the west trees.");
    await answered("The west trees have six pears.");
    expect(await (await desktop.request(room + "/threads")).json()).toMatchObject({ items: [{ id: thread, closed: false, generation: 2, replyCount: 4 }] });
    expect((await roomFeed()).filter((item) => item.text.startsWith("[thread"))).toHaveLength(1);
    expect((await feed()).items.filter((item) => item.role === "assistant")).toHaveLength(2);
    expect(hub.callCount()).toBe(2);
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 40_000);

it("attaches GIF, HTML and a full-size MP4 from the borrowed agent's gateway", async () => {
  const fixtures = {
    "orchard.gif": Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"),
    "orchard.html": Buffer.from("<p>Harvest notes.</p>".padEnd(500 * 1024, " ")),
    "orchard.mp4": Buffer.alloc(25 * 1024 * 1024, 0x7b),
  };
  const { hub, desktop } = await linkedGateways({ irisFiles: fixtures });
  try {
    await offered(desktop);
    const creation = await desktop.request("/api/rooms", json("POST", { name: "Orchard files", agentIds: ["iris@ridge"] }));
    expect(creation.status).toBe(201);
    const { id } = await creation.json() as { id: string };
    const room = "/api/rooms/" + id;
    hub.script(...Object.keys(fixtures).map((path) => ({ tool: "room_file_attach", args: { path } })), "Shared orchard files.");
    expect((await desktop.request(room + "/messages", json("POST", {
      clientSendId: "attach", message: "@iris please share the orchard files.",
    }))).status).toBe(200);
    await vi.waitFor(async () => {
      const feed = await desktop.request(room + "/feed");
      expect(await feed.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ text: "Shared orchard files." })]) });
    }, { timeout: 25_000, interval: 200 });
    const files = room + "/files";
    const { items } = await (await desktop.request(files)).json() as { items: { id: string; name: keyof typeof fixtures }[] };
    expect(items).toMatchObject([
      { name: "orchard.gif", mimeType: "image/gif", size: 42, extracted: false },
      { name: "orchard.html", mimeType: "text/html", size: 512000, extracted: true },
      { name: "orchard.mp4", mimeType: "video/mp4", size: 26214400, extracted: false },
    ]);
    for (const file of items) {
      const downloaded = await desktop.request(files + "/" + file.id);
      expect(downloaded.status).toBe(200);
      expect(Buffer.from(await downloaded.arrayBuffer()).equals(fixtures[file.name])).toBe(true);
    }
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 45_000);

it("delivers room chat mid-attachment and retries cleanly after a disconnect", async () => {
  const movie = Buffer.alloc(25 * 1024 * 1024, 0x7b);
  const { hub, desktop, transport } = await linkedGateways({ switchable: true, irisFiles: { "orchard.mp4": movie } });
  const firstChunk = latch();
  const release = latch();
  const currentLink = hub.roomPeers.fileLink.bind(hub.roomPeers);
  const pause = vi.spyOn(hub.roomPeers, "fileLink").mockImplementation((key) => {
    const link = currentLink(key);
    return {
      ...link,
      async binary(bytes) {
        const accepted = await link.binary(bytes);
        firstChunk.resolve();
        await release.promise;
        return accepted;
      },
    };
  });
  try {
    await offered(desktop);
    const creation = await desktop.request("/api/rooms", json("POST", { name: "Orchard files", agentIds: ["iris@ridge"] }));
    expect(creation.status).toBe(201);
    const { id } = await creation.json() as { id: string };
    const room = "/api/rooms/" + id;
    const { ChatProjectStore } = await import("../chat-projects/store.js");
    const directory = path.dirname(new ChatProjectStore(desktop.dataDir).filesDirectory(id));
    const entries = async () => (await fs.readdir(directory, { recursive: true })).sort();
    const before = await entries();
    const attach = { tool: "room_file_attach", args: { path: "orchard.mp4" } };
    hub.script(attach, "Attachment attempt ended.");
    const post = (clientSendId: string, message: string) => desktop.request(room + "/messages", json("POST", { clientSendId, message }));
    expect((await post("attach", "@iris share the recording.")).status).toBe(200);
    await firstChunk.promise;
    expect((await post("during", "The harvest starts Tuesday.")).status).toBe(200);
    await vi.waitFor(() => {
      expect(hub.roomMessage(id, "r_2")?.detail).toMatchObject({ text: "The harvest starts Tuesday." });
    });
    expect(await (await desktop.request(room + "/files")).json()).toEqual({ items: [] });

    transport!.setOnline(false);
    await vi.waitFor(() => expect(hub.roomPeers.peers()).toHaveLength(0));
    release.resolve();
    await vi.waitFor(() => {
      const results = hub.requests.flatMap(({ messages }) => messages).filter((message) => message.role === "toolResult");
      expect(results).toContainEqual(expect.objectContaining({
        toolName: "room_file_attach", isError: true, content: [expect.objectContaining({ text: expect.stringContaining("Nothing was added. Try again.") })],
      }));
    });
    expect(await (await desktop.request(room + "/files")).json()).toEqual({ items: [] });

    await vi.waitFor(async () => expect(await entries()).toEqual(before));
    pause.mockRestore();
    transport!.setOnline(true);
    await offered(desktop);
    hub.script(attach, "Recording shared.");
    expect((await post("retry", "@iris retry the recording.")).status).toBe(200);
    await vi.waitFor(async () => {
      const { items } = await (await desktop.request(room + "/files")).json() as { items: { id: string; name: string }[] };
      expect(items).toMatchObject([{ id: expect.any(String), name: "orchard.mp4", size: 26214400 }]);
    }, { timeout: 15_000, interval: 200 });
  } finally {
    release.resolve();
    pause.mockRestore();
    await desktop.close();
    transport?.close();
    await hub.close();
  }
}, 40_000);

it("attaches from the dialing gateway to a room host that lends no agents", async () => {
  const { hub, desktop } = await linkedGateways({ lends: false });
  try {
    const bytes = "Picked six pears.";
    await fs.writeFile(path.join(desktop.dataDir, "agents", "scout", "summary.txt"), bytes);
    const agentId = "scout@orchard-desktop";
    await vi.waitFor(async () => {
      const offer = await hub.request("alice", "/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: agentId })]) });
    }, { timeout: 12_000, interval: 200 });
    const creation = await hub.request("alice", "/api/rooms", json("POST", { name: "Orchard files", agentIds: [agentId] }));
    expect(creation.status).toBe(201);
    const { id } = await creation.json() as { id: string };
    const room = "/api/rooms/" + id;
    await desktop.script({ tool: "room_file_attach", args: { path: "summary.txt" } }, "Summary attached.");
    expect((await hub.request("alice", room + "/messages", json("POST", {
      clientSendId: "attach", message: "@scout please attach the summary.",
    }))).status).toBe(200);
    await vi.waitFor(async () => {
      const { items } = await (await hub.request("alice", room + "/files")).json() as { items: { id: string }[] };
      expect(items).toMatchObject([{ name: "summary.txt", mimeType: "text/plain", size: 17, extracted: true }]);
      expect(await (await hub.request("alice", room + "/files/" + items[0]!.id)).text()).toBe(bytes);
    }, { timeout: 15_000, interval: 200 });
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 35_000);
