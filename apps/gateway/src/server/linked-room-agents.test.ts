import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createConnection, createServer, type AddressInfo, type Socket } from "node:net";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { TranscriptContext } from "@earendil-works/pi-ai-durable";
import { DEVICE_PROTOCOL_VERSION, parseDeviceLinkMessage, type DeviceLinkMessage, type FeedWindow } from "@yoplai/shared";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createFileRemoteGatewayStore } from "../relay/store.js";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";
import { runtimeFixture } from "../test-utils/durable-runtime.js";
import { writeTestAgent } from "../test-utils/v3-config.js";

type Gateway = Awaited<ReturnType<typeof startDurableTestGateway>>;
type Steps = Parameters<Gateway["script"]>;

function latch<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function startDesktop(origin: string, key: string, linkName: string) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-room-desktop-"));
  await fs.mkdir(path.join(home, ".yoplai"));
  const links = createFileRemoteGatewayStore(path.join(home, ".yoplai", "remote-gateways.json"));
  links.save({ name: linkName, url: origin, token: key });
  const child = spawn(process.execPath, ["--conditions=development", "--import", "tsx",
    fileURLToPath(new URL("../relay/remote-gateway.fixture.ts", import.meta.url))], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env, FIXTURE_HOME: home, FIXTURE_AGENTS: "pilot,scout,Iris", FIXTURE_LEND_ROOMS: "1",
      FIXTURE_REPLY: "Checked by the local pilot." },
  });
  const exited = once(child, "exit");
  const close = async () => {
    if (child.connected) child.disconnect();
    child.kill("SIGTERM");
    const deadline = setTimeout(() => child.kill("SIGKILL"), 4_000);
    try { await exited; }
    finally {
      clearTimeout(deadline);
      await fs.rm(home, { recursive: true, force: true });
    }
  };
  try {
    let output = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      for (const line of chunk.toString().split("\n")) if (line.startsWith("[rooms]")) console.warn(line);
    });
    const port = await new Promise<number>((resolve, reject) => {
      child.stdout?.on("data", (chunk: Buffer) => {
        output += chunk.toString();
        const match = /PORT (\d+)/.exec(output);
        if (match) resolve(Number(match[1]));
      });
      void exited.then(() => reject(new Error("Room desktop exited before listening: " + output)), reject);
    });
    const loadScript = async (script: Steps, gate?: string) => {
      const answer = once(child, "message", { signal: AbortSignal.timeout(3_000) });
      child.send({ script, gate });
      await answer;
    };
    return {
      close, links,
      request: (pathname: string, init?: RequestInit) => fetch("http://127.0.0.1:" + port + pathname, init),
      script: (...script: Steps) => loadScript(script),
      async callCount() {
        const answer = once(child, "message", { signal: AbortSignal.timeout(3_000) });
        child.send({ count: true });
        return (await answer)[0].count as number;
      },
      async pauseAfter(...script: Steps) {
        const gate = path.join(home, randomUUID());
        await loadScript(script, gate);
        return () => fs.writeFile(gate, "");
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function switchableLink(target: URL) {
  let online = true;
  let swallowing = false;
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    if (!online) { client.destroy(); return; }
    const upstream = createConnection({ host: "127.0.0.1", port: Number(target.port) });
    sockets.add(client);
    sockets.add(upstream);
    const forward = (from: Socket, to: Socket) => from.on("data", (chunk) => { if (!swallowing) to.write(chunk); });
    forward(client, upstream);
    forward(upstream, client);
    const close = () => {
      for (const socket of [client, upstream]) {
        sockets.delete(socket);
        socket.destroy();
      }
    };
    for (const socket of [client, upstream]) {
      socket.on("error", close);
      socket.on("close", close);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    setOnline(value: boolean) {
      online = value;
      if (!online) for (const socket of sockets) socket.destroy();
    },
    /** Reads and discards what either side sends while the connection stays up, so frames sent now are lost. */
    swallow(value: boolean) { swallowing = value; },
    setTarget(value: URL) { target = value; },
    close: () => { server.close(); for (const socket of sockets) socket.destroy(); },
  };
}

async function deviceKey(hub: Gateway, user: "alice" | "bob") {
  const origin = new URL((await hub.request(user, "/health")).url).origin;
  const response = await hub.request(user, "/api/auth/api-key/create", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ name: "Orchard desktop" }),
  });
  expect(response.status).toBe(200);
  const { key } = await response.json() as { key: string };
  return { origin, key };
}

type LinkFixtureOptions = Pick<NonNullable<Parameters<typeof startDurableTestGateway>[0]>, "afterRoomCommit" | "fixture">
  & { switchable?: boolean; lends?: boolean; linkName?: string; irisYaml?: string; irisFiles?: Record<string, Buffer> };

async function linkedGateways(
  { switchable, lends = true, linkName = "ridge", irisYaml = "", irisFiles = {}, ...options }: LinkFixtureOptions = {},
) {
  const hub = await startDurableTestGateway({
    multiUser: true,
    extraConfig: lends ? { rooms: { lendAgents: true } } : {},
    ...options,
    fixtureExtensions: async () => [(await import("../session-history/index.js")).sessionHistoryExtension],
    additionalAgents: [{
      id: "iris", name: "Iris", model: { provider: "faux", model: "fixture" }, extraYaml: "toolDeferral: { enabled: false }\n" + irisYaml,
    }],
  });
  for (const [name, data] of Object.entries(irisFiles)) await fs.writeFile(path.join(hub.home, "agents", "iris", name), data);
  let desktop: Awaited<ReturnType<typeof startDesktop>> | undefined;
  let transport: Awaited<ReturnType<typeof switchableLink>> | undefined;
  try {
    const { origin, key } = await deviceKey(hub, "alice");
    transport = switchable ? await switchableLink(new URL(origin)) : undefined;
    desktop = await startDesktop(transport?.url ?? origin, key, linkName);
    return { hub, desktop, links: desktop.links, transport };
  } catch (error) {
    await desktop?.close();
    transport?.close();
    await hub.close();
    throw error;
  }
}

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

function json(method: string, value: unknown): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) };
}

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

async function offered(desktop: Awaited<ReturnType<typeof startDesktop>>, agentId = "iris@ridge") {
  await vi.waitFor(async () => {
    const result = await desktop.request("/api/rooms/borrowable-agents");
    expect(await result.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: agentId })]) });
  }, { timeout: 12_000, interval: 200 });
}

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

it("lets a different room member address two agents on the dialling gateway", async () => {
  const { hub, desktop } = await linkedGateways({ linkName: "orchard-desktop" });
  const pilot = "pilot@orchard-desktop";
  const scout = "scout@orchard-desktop";
  try {
    await vi.waitFor(async () => {
      const offer = await hub.request("alice", "/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([
        { id: pilot, name: "pilot" }, { id: scout, name: "scout" },
      ]) });
    }, { timeout: 12_000, interval: 200 });
    expect(await (await hub.request("bob", "/api/rooms/borrowable-agents")).json()).toEqual({ items: [] });
    expect((await hub.request("bob", "/api/rooms", json("POST", { name: "Unavailable", agentIds: [scout] }))).status).toBe(400);
    const relayCatalog = await desktop.request("/api/relay/gateways/orchard-desktop/api/rooms/borrowable-agents");
    expect(await relayCatalog.json()).toMatchObject({ items: expect.arrayContaining([
      { id: scout + "@orchard-desktop", name: "scout" },
    ]) });

    const created = await hub.request("alice", "/api/rooms", json("POST", { name: "Picking crew", agentIds: [pilot, scout] }));
    expect(created.status).toBe(201);
    const { id } = await created.json() as { id: string };
    const room = "/api/rooms/" + id;
    expect((await hub.request("alice", room + "/members", json("POST", {
      userId: hub.accountId("bob"), mode: "write",
    }))).status).toBe(200);
    await vi.waitFor(async () => {
      const detail = await hub.request("bob", room);
      expect(await detail.json()).toMatchObject({ agents: [
        expect.objectContaining({ id: pilot }), expect.objectContaining({ id: scout }),
      ] });
    });
    const data = new FormData();
    data.set("file", new File(["Store the apples in crate seven."], "picking.txt", { type: "text/plain" }));
    const uploaded = await hub.request("alice", room + "/files", { method: "POST", body: data });
    const { id: fileId } = await uploaded.json() as { id: string };
    expect(uploaded.status).toBe(201);
    await desktop.script({ tool: "room_file_read", args: { fileId } }, "Pilot has the crate instructions.", "Scout has the room message.");
    expect((await desktop.request(room)).status).toBe(404);

    for (const [agent, answer] of [["pilot", "Pilot has the crate instructions."], ["scout", "Scout has the room message."]]) {
      const message = await hub.request("bob", room + "/messages", json("POST", {
        clientSendId: "ask-" + agent, message: "@" + agent + " check the picking plan.",
      }));
      expect(message.status).toBe(200);
      const written = await vi.waitFor(async () => {
        const feed = await hub.request("bob", room + "/feed");
        const { items } = await feed.json() as FeedWindow;
        const written = items.find((item) => item.text === answer);
        expect(written).toMatchObject({ role: "assistant", sender: agent, text: answer });
        return written!;
      }, { timeout: 12_000, interval: 200 });
      if (agent === "pilot") {
        expect(written).toMatchObject({ toolCallCount: 1 });
        const detail = await hub.request("bob", room + "/feed/messages/" + written.id);
        expect(await detail.json()).toMatchObject({ toolCalls: [{
          name: "room_file_read", isError: false, result: { text: "Store the apples in crate seven." },
        }] });
      }
    }
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 35_000);

it("forwards status, stop, cancel and traces to the borrowed agent's gateway", async () => {
  const { hub, desktop } = await linkedGateways();
  const agentId = "scout@orchard-desktop";
  try {
    await vi.waitFor(async () => {
      const offer = await hub.request("alice", "/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: agentId })]) });
    }, { timeout: 12_000, interval: 200 });
    const creation = await hub.request("alice", "/api/rooms", json("POST", { name: "Harvest stop", agentIds: [agentId] }));
    expect(creation.status).toBe(201);
    const { id } = await creation.json() as { id: string };
    const room = "/api/rooms/" + id;
    for (const user of ["bob", "carol"] as const) {
      expect((await hub.request("alice", room + "/members", json("POST", { userId: hub.accountId(user), mode: "write" }))).status).toBe(200);
    }
    await vi.waitFor(async () => {
      const detail = await hub.request("bob", room);
      expect(await detail.json()).toMatchObject({ agents: [expect.objectContaining({ id: agentId })] });
    });
    const release = await desktop.pauseAfter([{ thinking: "Reviewing the fruit ledger." }, { tool: "room_files_list" }]);
    const ask = async (who: "bob" | "carol", clientSendId: string, message: string) => {
      const response = await hub.request(who, room + "/messages", json("POST", { clientSendId, message }));
      expect(response.status).toBe(200);
      return await response.json() as { id: string };
    };
    const feed = async () => await (await hub.request("bob", room + "/feed")).json() as FeedWindow;
    const runPath = room + "/agents/" + encodeURIComponent(agentId);
    try {
      await ask("bob", "active", "@scout inspect the ledger.");
      const working = await vi.waitFor(async () => {
        const run = (await feed()).roomRuns?.[0];
        expect(run).toMatchObject({ agentId, messageId: "r_1", startedBy: { id: hub.accountId("bob") } });
        return run!;
      }, { timeout: 4_000, interval: 150 });
      await vi.waitFor(async () => {
        const trace = await hub.request("bob", runPath + "/run");
        expect(trace.status).toBe(200);
        expect(JSON.stringify(await trace.json())).toContain("Reviewing the fruit ledger.");
      });
      const queued = await ask("carol", "queued", "@scout count the green apples.");
      const cancel = room + "/messages/" + queued.id + "/mentions/" + encodeURIComponent(agentId);
      expect((await hub.request("carol", cancel, { method: "DELETE" })).status).toBe(200);
      await vi.waitFor(async () => expect((await feed()).items).toContainEqual(expect.objectContaining({
        id: queued.id, mentions: [{ agentId, state: "ended" }],
      })));
      const stop = json("POST", { runId: working.runId });
      expect((await hub.request("carol", runPath + "/stop", stop)).status).toBe(403);
      expect(await (await hub.request("alice", runPath + "/stop", stop)).json()).toEqual({ status: "stopped" });
      await vi.waitFor(async () => expect((await feed()).roomRuns).toEqual([]));
    } finally {
      await release();
    }

    await desktop.script([{ thinking: "The harvest is accounted for." }, { tool: "room_files_list" }], "Final harvest review.");
    await ask("bob", "complete", "@scout finish the harvest review.");
    const answer = await vi.waitFor(async () => {
      const answer = (await feed()).items.find((item) => item.text === "Final harvest review.");
      expect(answer).toBeDefined();
      return answer!;
    });
    const detail = await hub.request("bob", room + "/feed/messages/" + answer.id);
    expect(await detail.json()).toMatchObject({
      reasoning: ["The harvest is accounted for."], toolCalls: [expect.objectContaining({ name: "room_files_list" })],
    });
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 35_000);

it("forwards status, stop, cancel and traces of a thread run to the agent's gateway", async () => {
  const { hub, desktop } = await linkedGateways();
  const agentId = "scout@orchard-desktop";
  try {
    await vi.waitFor(async () => {
      const offer = await hub.request("alice", "/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: agentId })]) });
    }, { timeout: 12_000, interval: 200 });
    const creation = await hub.request("alice", "/api/rooms", json("POST", { name: "Thread stop", agentIds: [agentId] }));
    expect(creation.status).toBe(201);
    const room = "/api/rooms/" + (await creation.json()).id;
    for (const user of ["bob", "carol"] as const) {
      expect((await hub.request("alice", room + "/members", json("POST", { userId: hub.accountId(user), mode: "write" }))).status).toBe(200);
    }
    await vi.waitFor(async () => {
      expect(await (await hub.request("bob", room)).json()).toMatchObject({ agents: [expect.objectContaining({ id: agentId })] });
    });
    const thread = await (await hub.request("bob", room + "/threads", json("POST", {}))).json() as { id: string };
    const path = room + "/threads/" + thread.id;
    const release = await desktop.pauseAfter([{ thinking: "Reviewing the thread ledger." }, { tool: "room_files_list" }]);
    const ask = async (who: "bob" | "carol", clientSendId: string, message: string) => {
      const response = await hub.request(who, path + "/messages", json("POST", { clientSendId, message }));
      expect(response.status).toBe(200);
      return await response.json() as { id: string };
    };
    const feed = async () => await (await hub.request("bob", path + "/feed")).json() as FeedWindow;
    const runPath = path + "/agents/" + encodeURIComponent(agentId);
    try {
      await ask("bob", "active", "@scout inspect the ledger.");
      const working = await vi.waitFor(async () => {
        const run = (await feed()).roomRuns?.[0];
        expect(run).toMatchObject({ agentId, messageId: "t_1", startedBy: { id: hub.accountId("bob") } });
        return run!;
      }, { timeout: 4_000, interval: 150 });
      expect((await feed()).items.find((item) => item.id === "t_1")).toMatchObject({ mentions: [{ agentId, state: "working" }] });
      expect((await (await hub.request("bob", room + "/feed")).json() as FeedWindow).roomRuns).toEqual([]);
      await vi.waitFor(async () => {
        const trace = await hub.request("bob", runPath + "/run");
        expect(trace.status).toBe(200);
        expect(JSON.stringify(await trace.json())).toContain("Reviewing the thread ledger.");
      });
      const queued = await ask("carol", "queued", "@scout count the green apples.");
      expect((await feed()).roomQueued).toEqual([{ agentId, messageId: queued.id }]);
      const cancel = path + "/messages/" + queued.id + "/mentions/" + encodeURIComponent(agentId);
      expect((await hub.request("bob", cancel, { method: "DELETE" })).status).toBe(403);
      expect((await hub.request("carol", cancel, { method: "DELETE" })).status).toBe(200);
      await vi.waitFor(async () => expect((await feed()).items).toContainEqual(expect.objectContaining({
        id: queued.id, mentions: [{ agentId, state: "ended" }],
      })));
      const stop = json("POST", { runId: working.runId });
      expect((await hub.request("carol", runPath + "/stop", stop)).status).toBe(403);
      expect(await (await hub.request("alice", runPath + "/stop", stop)).json()).toEqual({ status: "stopped" });
      await vi.waitFor(async () => expect((await feed()).roomRuns).toEqual([]));
    } finally {
      await release();
    }

    await desktop.script([{ thinking: "The thread harvest is accounted for." }, { tool: "room_files_list" }], "Final thread review.");
    await ask("bob", "complete", "@scout finish the harvest review.");
    const answer = await vi.waitFor(async () => {
      const answer = (await feed()).items.find((item) => item.text === "Final thread review.");
      expect(answer).toBeDefined();
      return answer!;
    });
    const detail = await hub.request("bob", path + "/feed/messages/" + answer.id);
    expect(await detail.json()).toMatchObject({
      reasoning: ["The thread harvest is accounted for."], toolCalls: [expect.objectContaining({ name: "room_files_list" })],
    });
    expect((await (await hub.request("bob", room + "/feed")).json() as FeedWindow).items).toEqual([]);
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 35_000);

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

it("delivers offline text as context and retries an answer after the connection returns", async () => {
  const { hub, desktop, transport } = await linkedGateways({ switchable: true });
  try {
    await vi.waitFor(async () => {
      const offer = await desktop.request("/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: "iris@ridge" })]) });
    }, { timeout: 12_000, interval: 200 });
    const creation = await desktop.request("/api/rooms", json("POST", { name: "Orchard watch", agentIds: ["iris@ridge"] }));
    expect(creation.status).toBe(201);
    const { id } = await creation.json() as { id: string };
    const room = "/api/rooms/" + id;
    const present = async (count: number) => vi.waitFor(async () => {
      const detail = await desktop.request(room);
      expect((await detail.json()).agents).toHaveLength(count);
    }, { timeout: 8_000, interval: 150 });
    const feed = async () => await (await desktop.request(room + "/feed")).json() as FeedWindow;
    const post = async (clientSendId: string, message: string) => {
      const response = await desktop.request(room + "/messages", json("POST", { clientSendId, message }));
      expect(response.status).toBe(200);
      return await response.json() as { id: string };
    };
    await present(1);

    transport!.setOnline(false);
    await present(0);
    expect(await (await desktop.request(room)).json()).toMatchObject({ hasAgents: true, agents: [] });
    const missed = await post("missed", "@iris the east trees now have nine pears.");
    expect((await feed()).items.find((item) => item.id === missed.id)).not.toHaveProperty("mentions");
    const stop = await desktop.request(room + "/agents/iris%40ridge/stop", json("POST", {}));
    expect(stop.status).toBe(409);
    expect(await stop.json()).toEqual({ error: "Agent's gateway is offline" });

    transport!.setOnline(true);
    await present(1);
    expect(hub.callCount()).toBe(0);
    const started = latch();
    const finish = latch();
    hub.script(async () => {
      started.resolve();
      await finish.promise;
      return "Nine pears confirmed.";
    });
    try {
      await post("fresh", "@iris confirm the latest count.");
      await started.promise;
      expect(JSON.stringify(hub.requests.at(-1)?.messages)).toContain("the east trees now have nine pears.");
      transport!.setOnline(false);
      await present(0);
      finish.resolve();
      // This call completes while the host is unreachable through the device link.
      await vi.waitFor(async () => expect((await feed()).roomRuns).toEqual([]));
      expect((await feed()).items).not.toContainEqual(expect.objectContaining({ text: "Nine pears confirmed." }));
      transport!.setOnline(true);
      await present(1);
      await vi.waitFor(async () => expect((await feed()).items).toContainEqual(expect.objectContaining({ text: "Nine pears confirmed." })));
      expect((await feed()).items.filter((item) => item.text === "Nine pears confirmed.")).toHaveLength(1);
      expect(hub.callCount()).toBe(1);
    } finally { finish.resolve(); }
  } finally {
    transport?.close();
    await desktop.close();
    await hub.close();
  }
}, 35_000);

async function threadRoom(desktop: Awaited<ReturnType<typeof startDesktop>>, agentIds = ["iris@ridge"]) {
  await offered(desktop);
  const creation = await desktop.request("/api/rooms", json("POST", { name: "Orchard thread link", agentIds }));
  expect(creation.status).toBe(201);
  const room = "/api/rooms/" + (await creation.json()).id;
  const present = (count: number) => vi.waitFor(async () => {
    expect((await (await desktop.request(room)).json()).agents).toHaveLength(count);
  }, { timeout: 8_000, interval: 150 });
  await present(agentIds.length);
  const thread = await (await desktop.request(room + "/threads", json("POST", {}))).json() as { id: string };
  const path = room + "/threads/" + thread.id;
  const feed = async () => await (await desktop.request(path + "/feed")).json() as FeedWindow;
  const post = async (clientSendId: string, message: string) => {
    const response = await desktop.request(path + "/messages", json("POST", { clientSendId, message }));
    expect(response.status).toBe(200);
    return await response.json() as { id: string };
  };
  const answered = (text: string) => vi.waitFor(async () => expect((await feed()).items).toContainEqual(
    expect.objectContaining({ role: "assistant", text }),
  ), { timeout: 12_000, interval: 200 });
  return { room, path, thread: thread.id, present, feed, post, answered };
}

it("delivers thread text posted during an outage in order, as context, and starts no new run", async () => {
  const { hub, desktop, transport } = await linkedGateways({ switchable: true });
  try {
    const { present, feed, post, answered } = await threadRoom(desktop);
    hub.script("First thread answer.", "Fresh thread answer.");
    await post("first", "@iris first thread question.");
    await answered("First thread answer.");

    transport!.setOnline(false);
    await present(0);
    await post("note-1", "Second note about the east trees.");
    await post("note-2", "Third note about the west trees.");
    const missed = await post("missed", "@iris please count them.");
    expect((await feed()).items.find((item) => item.id === missed.id)).not.toHaveProperty("mentions");

    transport!.setOnline(true);
    await present(1);
    expect(hub.callCount()).toBe(1);
    await post("fresh", "@iris what is the total?");
    await answered("Fresh thread answer.");
    const seen = JSON.stringify(hub.requests.at(-1)?.messages);
    const order = ["Second note about the east trees.", "Third note about the west trees.", "@iris please count them.", "@iris what is the total?"]
      .map((text) => seen.lastIndexOf(text));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(hub.callCount()).toBe(2);
    expect((await feed()).items.filter((item) => item.role === "assistant")).toHaveLength(2);
  } finally {
    transport?.close();
    await desktop.close();
    await hub.close();
  }
}, 40_000);

it("publishes a thread answer finished during an outage exactly once after the link returns", async () => {
  const { hub, desktop, transport } = await linkedGateways({ switchable: true });
  try {
    const { present, feed, post, answered } = await threadRoom(desktop);
    const started = latch();
    const finish = latch();
    hub.script(async () => {
      started.resolve();
      await finish.promise;
      return "Nine pears confirmed in the thread.";
    });
    try {
      await post("ask", "@iris confirm the latest count.");
      await started.promise;
      transport!.setOnline(false);
      await present(0);
      finish.resolve();
      await vi.waitFor(async () => expect((await feed()).roomRuns).toEqual([]));
      expect((await feed()).items).not.toContainEqual(expect.objectContaining({ text: "Nine pears confirmed in the thread." }));
      transport!.setOnline(true);
      await present(1);
      await answered("Nine pears confirmed in the thread.");
      const { items } = await feed();
      expect(items.filter((item) => item.text === "Nine pears confirmed in the thread.")).toHaveLength(1);
      expect(items.find((item) => item.id === "t_1")).toMatchObject({ mentions: [{ agentId: "iris@ridge", state: "replied" }] });
      expect(hub.callCount()).toBe(1);
    } finally { finish.resolve(); }
  } finally {
    transport?.close();
    await desktop.close();
    await hub.close();
  }
}, 40_000);

it("starts a thread mention whose row frame was lost, once, after the link returns and with no other post", async () => {
  const { hub, desktop, transport } = await linkedGateways({ switchable: true });
  try {
    const { present, feed, post, answered } = await threadRoom(desktop);
    hub.script("Lost-frame thread answer.", "Unexpected second answer.");
    transport!.swallow(true);
    const asked = await post("lost", "@iris count the pears in the thread.");
    expect((await feed()).items.find((item) => item.id === asked.id)).toMatchObject({ mentions: [{ agentId: "iris@ridge", state: "received" }] });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(hub.callCount()).toBe(0);

    for (let reconnects = 0; reconnects < 2; reconnects++) {
      transport!.setOnline(false);
      transport!.swallow(false);
      await present(0);
      transport!.setOnline(true);
      await present(1);
      await answered("Lost-frame thread answer.");
      await vi.waitFor(async () => expect((await feed()).items.find((item) => item.id === asked.id))
        .toMatchObject({ mentions: [{ agentId: "iris@ridge", state: "replied" }] }));
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(hub.callCount()).toBe(1);
    expect((await feed()).items.filter((item) => item.role === "assistant")).toHaveLength(1);
  } finally {
    transport?.close();
    await desktop.close();
    await hub.close();
  }
}, 40_000);

it("answers a fresh thread mention once after the agent was removed and added again", async () => {
  const { hub, desktop } = await linkedGateways();
  try {
    await offered(desktop);
    const creation = await desktop.request("/api/rooms", json("POST", { name: "Orchard re-add", agentIds: ["iris@ridge"] }));
    const room = "/api/rooms/" + (await creation.json()).id;
    const present = (count: number) => vi.waitFor(async () => {
      expect((await (await desktop.request(room)).json()).agents).toHaveLength(count);
    }, { timeout: 8_000, interval: 150 });
    await present(1);
    // The room log runs ahead of the thread log, so a wrong thread cursor would skip the fresh mention.
    for (const n of [1, 2, 3]) {
      expect((await desktop.request(room + "/messages", json("POST", { clientSendId: "room-" + n, message: "Room note " + n + "." }))).status).toBe(200);
    }
    const thread = await (await desktop.request(room + "/threads", json("POST", {}))).json() as { id: string };
    const path = room + "/threads/" + thread.id;
    const feed = async () => await (await desktop.request(path + "/feed")).json() as FeedWindow;
    const answered = (text: string) => vi.waitFor(async () => expect((await feed()).items).toContainEqual(
      expect.objectContaining({ role: "assistant", text }),
    ), { timeout: 12_000, interval: 200 });
    hub.script("First answer before the re-add.", "Second answer after the re-add.");
    await desktop.request(path + "/messages", json("POST", { clientSendId: "q1", message: "@iris first question." }));
    await answered("First answer before the re-add.");

    expect((await desktop.request(room + "/agents/iris%40ridge", { method: "DELETE" })).status).toBe(200);
    await present(0);
    expect((await desktop.request(room + "/agents", json("POST", { agentId: "iris@ridge" }))).status).toBe(200);
    await present(1);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(hub.callCount()).toBe(1);

    await desktop.request(path + "/messages", json("POST", { clientSendId: "q2", message: "@iris second question." }));
    await answered("Second answer after the re-add.");
    const { items } = await feed();
    expect(items.filter((item) => item.role === "assistant").map((item) => item.text)).toEqual([
      "First answer before the re-add.", "Second answer after the re-add.",
    ]);
    expect(items.find((item) => item.id === "t_1")).toMatchObject({ mentions: [{ agentId: "iris@ridge", state: "replied" }] });
    expect(hub.callCount()).toBe(2);
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 40_000);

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

it("reconciles both gateway roles when a link is recreated under the same name", async () => {
  const { hub, desktop, links } = await linkedGateways();
  const hubRequest = (pathname: string, init?: RequestInit) => hub.request("alice", pathname, init);
  const scope = "/api/rooms";
  try {
    await vi.waitFor(async () => {
      const offer = await desktop.request(scope + "/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: "iris@ridge" })]) });
    }, { timeout: 12_000, interval: 200 });
    const create = async (request: typeof hubRequest, name: string, agentId: string) => {
      const response = await request(scope, json("POST", { name, agentIds: [agentId] }));
      expect(response.status).toBe(201);
      return scope + "/" + (await response.json()).id;
    };
    const studioRoom = await create(hubRequest, "Picking notes", "scout@orchard-desktop");
    const desktopRoom = await create(desktop.request, "Packing notes", "iris@ridge");
    const presence = async (request: typeof hubRequest, room: string, ids: string[]) => vi.waitFor(async () => {
      const { agents } = await (await request(room)).json() as { agents: { id: string }[] };
      expect(agents.map(({ id }) => id)).toEqual(ids);
    }, { timeout: 9_000, interval: 200 });
    const studioPresent = (ids: string[]) => presence(hubRequest, studioRoom, ids);
    const desktopPresent = (ids: string[]) => presence(desktop.request, desktopRoom, ids);
    await studioPresent(["scout@orchard-desktop"]);
    await desktopPresent(["iris@ridge"]);
    const answer = async (clientSendId: string, reply: string) => {
      await desktop.script(reply);
      expect((await hubRequest(studioRoom + "/messages", json("POST", { clientSendId, message: "@scout inspect the orchard." }))).status).toBe(200);
      await vi.waitFor(async () => {
        const feed = await (await hubRequest(studioRoom + "/feed")).json() as FeedWindow;
        expect(feed.items).toContainEqual(expect.objectContaining({ role: "assistant", text: reply }));
      }, { timeout: 5000, interval: 50 });
    };
    await answer("first", "First orchard inspection completed.");
    const release = await desktop.pauseAfter();
    expect((await hubRequest(studioRoom + "/messages", json("POST", {
      clientSendId: "before-link-change", message: "@scout begin a second inspection.",
    }))).status).toBe(200);
    await vi.waitFor(async () => {
      const feed = await (await hubRequest(studioRoom + "/feed")).json() as FeedWindow;
      expect(feed.roomRuns).toMatchObject([{ agentId: "scout@orchard-desktop", messageId: "r_3" }]);
    });
    const saved = links.list().find(({ name }) => name === "ridge")!;
    expect(links.remove("ridge")).toBe(true);
    await studioPresent([]);
    await desktopPresent([]);
    expect(links.save(saved)).toBe(true);

    await studioPresent(["scout@orchard-desktop"]);
    await desktopPresent([]);
    await release();
    const rebuilt = await (await hubRequest(studioRoom + "/feed")).json() as FeedWindow;
    expect(rebuilt.items).toContainEqual(expect.objectContaining({
      id: "r_3", mentions: [{ agentId: "scout@orchard-desktop", state: "ended" }],
    }));
    expect(await desktop.callCount()).toBe(2);
    expect((await desktop.request(desktopRoom + "/agents", json("POST", { agentId: "iris@ridge" }))).status).toBe(200);
    await desktopPresent(["iris@ridge"]);
    await answer("second", "Second orchard inspection completed.");
    expect(await desktop.callCount()).toBe(3);
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 35_000);

it("retries after a host restart and keeps a colliding local agent out of borrowed dispatch", async () => {
  const { hub, desktop, transport } = await linkedGateways({ switchable: true });
  const agentId = "scout@orchard-desktop";
  const request = (pathname: string, init?: RequestInit) => hub.request("alice", pathname, init);
  try {
    await vi.waitFor(async () => {
      const offer = await request("/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: agentId })]) });
    }, { timeout: 12_000, interval: 200 });
    const creation = await request("/api/rooms", json("POST", { name: "Restart check", agentIds: [agentId] }));
    expect(creation.status).toBe(201);
    const room = "/api/rooms/" + (await creation.json()).id;
    const present = async () => vi.waitFor(async () => {
      expect(await (await request(room)).json()).toMatchObject({
        agents: [{ id: agentId, name: "scout", borrowed: true }],
      });
    }, { timeout: 9_000, interval: 200 });
    const feed = async () => await (await request(room + "/feed")).json() as FeedWindow;
    const send = async (clientSendId: string) => {
      expect((await request(room + "/messages", json("POST", { clientSendId, message: "@scout check the bins." }))).status).toBe(200);
    };
    await present();

    const release = await desktop.pauseAfter();
    try {
      await send("before-restart");
      await vi.waitFor(async () => expect((await feed()).roomRuns).toMatchObject([{ agentId, messageId: "r_1" }]));
      const local = await writeTestAgent(hub.home, { id: agentId, name: "Host duplicate", model: { provider: "faux", model: "fixture" } });
      const configFile = path.join(hub.home, "yoplai.json");
      const config = JSON.parse(await fs.readFile(configFile, "utf8")) as { agents: string[] };
      config.agents.push(local);
      await fs.writeFile(configFile, JSON.stringify(config));

      transport!.setOnline(false);
      await hub.restart("fixture");
      transport!.setTarget(new URL((await request("/health")).url));
      await release();
      transport!.setOnline(true);
      await present();
      await vi.waitFor(async () => expect((await feed()).items).toContainEqual(
        expect.objectContaining({ text: "The fixture continued.", sender: "scout" }),
      ));
    } finally { await release(); }

    await desktop.script("The linked gateway handled the next request.");
    await send("after-restart");
    await vi.waitFor(async () => expect((await feed()).items).toContainEqual(
      expect.objectContaining({ text: "The linked gateway handled the next request.", sender: "scout" }),
    ));
    expect(hub.callCount()).toBe(0);
    expect(await desktop.callCount()).toBe(2);

    const other = await request("/api/rooms", json("POST", { name: "Duplicate alias", agentIds: [agentId] }));
    expect(other.status).toBe(409);
  } finally {
    transport?.close();
    await desktop.close();
    await hub.close();
  }
}, 35_000);

async function roomDevice(origin: string, agent: string, key?: string) {
  const socket = new WebSocket(origin.replace(/^http/, "ws") + "/ws/device", {
    headers: key ? { Authorization: "Bearer " + key } : undefined,
  });
  const messages: DeviceLinkMessage[] = [];
  socket.on("message", (raw) => {
    const message = parseDeviceLinkMessage(raw.toString());
    if (message) messages.push(message);
    if (message?.type === "room" && message.payload.kind === "frame" && message.payload.frame.op === "room_attach_check") {
      socket.send(JSON.stringify({ type: "room", requestId: message.requestId, payload: { kind: "result", value: true } }));
    }
  });
  await once(socket, "open", { signal: AbortSignal.timeout(3_000) });
  const send = (value: unknown) => socket.send(JSON.stringify(value));
  send({
    type: "hello", protocolVersion: DEVICE_PROTOCOL_VERSION, deviceName: "orchard-desktop",
    rooms: { agents: [{ id: agent, name: agent }] },
  });
  const hello = await vi.waitFor(() => {
    const frame = messages.find((message) => message.type === "hello");
    expect(frame).toBeDefined();
    return frame!;
  });
  return {
    hello,
    send,
    close: () => socket.terminate(),
    async waitForFrame(op: string) {
      return vi.waitFor(() => {
        const message = messages.find((message) => message.type === "room" &&
          message.payload.kind === "frame" && message.payload.frame.op === op);
        if (message?.type !== "room") throw new Error("Missing room frame: " + op);
        return message;
      });
    },
    async request(frame: { op: string; [key: string]: unknown }) {
      const requestId = randomUUID();
      send({ type: "room", requestId, payload: { kind: "frame", frame } });
      return await vi.waitFor(() => {
        const response = messages.find((message) => message.type === "room" && message.requestId === requestId);
        if (response?.type !== "room") throw new Error("Missing room response");
        return response.payload;
      });
    },
  };
}

it("restricts room traffic to the authenticated member binding and current generation", async () => {
  const { hub, desktop } = await linkedGateways();
  const sockets: Awaited<ReturnType<typeof roomDevice>>[] = [];
  const agentId = "scout@orchard-desktop";
  try {
    await vi.waitFor(async () => {
      const offer = await hub.request("alice", "/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: agentId })]) });
    }, { timeout: 12_000, interval: 200 });
    const creation = await hub.request("alice", "/api/rooms", json("POST", { name: "Private ledger", agentIds: [agentId] }));
    expect(creation.status).toBe(201);
    const { id } = await creation.json() as { id: string };
    const room = "/api/rooms/" + id;
    expect((await hub.request("alice", room + "/messages", json("POST", {
      clientSendId: "private", message: "There are twelve apples in the private ledger.",
    }))).status).toBe(200);

    const bob = await deviceKey(hub, "bob");
    const other = await roomDevice(bob.origin, "porter", bob.key);
    sockets.push(other);
    expect(await (await hub.request("bob", "/api/rooms/borrowable-agents")).json()).toEqual({
      items: [{ id: "porter@orchard-desktop", name: "porter" }],
    });
    const pull = { op: "room_pull", roomId: id, agent: "scout", generation: 1, after: 0, through: 1 };
    expect(await other.request(pull)).toMatchObject({ kind: "error", error: "Linked room membership is unavailable" });
    expect(await other.request({ op: "room_project", roomId: id, agent: "scout", generation: 1 })).toMatchObject({
      kind: "error", error: "Linked room membership is unavailable",
    });

    const desktopOrigin = new URL((await desktop.request("/health")).url).origin;
    const anonymous = await roomDevice(desktopOrigin, "untrusted");
    sockets.push(anonymous);
    expect(anonymous.hello.rooms).toBeUndefined();
    const desktopOffer = await desktop.request("/api/rooms/borrowable-agents");
    expect(await desktopOffer.json()).not.toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ name: "untrusted" })]) });

    const alice = await deviceKey(hub, "alice");
    const owner = await roomDevice(alice.origin, "scout", alice.key);
    sockets.push(owner);
    expect(await owner.request(pull)).toMatchObject({
      kind: "result", value: { rows: [{ id: "r_1", text: "There are twelve apples in the private ledger." }] },
    });
    expect((await hub.request("alice", room + "/agents/" + encodeURIComponent(agentId), { method: "DELETE" })).status).toBe(200);
    expect(await owner.request(pull)).toMatchObject({ kind: "error", error: "Linked room membership is unavailable" });
    expect((await hub.request("alice", room + "/agents", json("POST", { agentId }))).status).toBe(200);
    expect(await owner.request(pull)).toMatchObject({ kind: "error", error: "Linked room membership is unavailable" });
    expect(await owner.request({ ...pull, generation: 2 })).toMatchObject({
      kind: "result", value: { rows: [{ id: "r_1", text: "There are twelve apples in the private ledger." }] },
    });
  } finally {
    for (const socket of sockets) socket.close();
    await desktop.close();
    await hub.close();
  }
}, 30_000);

it("releases a mirror ID when its first backfill is rejected", async () => {
  const home = await startDurableTestGateway({ multiUser: true, extraConfig: { rooms: { lendAgents: true } } });
  const sockets: Awaited<ReturnType<typeof roomDevice>>[] = [];
  try {
    const alice = await deviceKey(home, "alice");
    const first = await roomDevice(alice.origin, "scout", alice.key);
    sockets.push(first);
    const roomId = randomUUID();
    const attach = { op: "room_attach", roomId, agent: "pilot", memberId: "pilot@home", generation: 1 };
    const attached = first.request({ ...attach, owner: "alice", joinSeq: 1 });
    const pull = await first.waitForFrame("room_pull");
    first.send({ type: "room", requestId: pull.requestId, payload: { kind: "error", error: "Room removed during backfill" } });
    expect(await attached).toEqual({ kind: "error", error: "Room removed during backfill" });

    const bob = await deviceKey(home, "bob");
    const second = await roomDevice(bob.origin, "guide", bob.key);
    sockets.push(second);
    expect(await second.request({ ...attach, owner: "bob", joinSeq: 0 })).toEqual({ kind: "result" });
    expect((await second.waitForFrame("room_ready")).payload).toMatchObject({
      frame: { roomId, agent: "pilot", seq: 0 },
    });
  } finally {
    for (const socket of sockets) socket.close();
    await home.close();
  }
});

it("does not offer or attach agents from a gateway with lending disabled", async () => {
  const { hub, desktop } = await linkedGateways({ lends: false });
  try {
    await vi.waitFor(async () => {
      const offer = await hub.request("alice", "/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: "scout@orchard-desktop" })]) });
    }, { timeout: 12_000, interval: 200 });
    expect(await (await desktop.request("/api/rooms/borrowable-agents")).json()).toEqual({ items: [] });
    expect((await desktop.request("/api/rooms", json("POST", { name: "Unlisted", agentIds: ["iris@ridge"] }))).status).toBe(400);
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 30_000);

it("restores the same running agent and steers it with the offline context", async () => {
  const gap = latch();
  const began = latch();
  const finish = latch();
  const { hub, desktop, transport } = await linkedGateways({
    switchable: true,
    afterRoomCommit({ lastSeq }) { if (lastSeq === 2) gap.resolve(); },
    fixture: { extension: defineExtension({
      name: "orchard-steering-fixture",
      tools: [defineTool({
        name: "wait_for_harvest", description: "Wait for the orchard check.", parameters: { type: "object" },
        async execute() {
          began.resolve();
          await finish.promise;
          return { output: [{ type: "text", text: "Harvest check ready." }] };
        },
      })],
    }) },
  });
  try {
    await vi.waitFor(async () => {
      const offer = await desktop.request("/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: "iris@ridge" })]) });
    }, { timeout: 12_000, interval: 200 });
    const creation = await desktop.request("/api/rooms", json("POST", { name: "Orchard steering", agentIds: ["iris@ridge"] }));
    expect(creation.status).toBe(201);
    const room = "/api/rooms/" + (await creation.json()).id;
    const present = async (count: number) => vi.waitFor(async () => {
      expect((await (await desktop.request(room)).json()).agents).toHaveLength(count);
    }, { timeout: 8_000, interval: 150 });
    const feed = async () => await (await desktop.request(room + "/feed")).json() as FeedWindow;
    const post = async (clientSendId: string, message: string) => {
      expect((await desktop.request(room + "/messages", json("POST", { clientSendId, message }))).status).toBe(200);
    };
    await present(1);
    hub.script({ tool: "wait_for_harvest" }, "Counted again with the note about the west trees.");
    await post("start", "@iris count the harvest.");
    await began.promise;
    const running = await vi.waitFor(async () => {
      const run = (await feed()).roomRuns?.[0];
      expect(run).toMatchObject({ agentId: "iris@ridge", messageId: "r_1" });
      return run!;
    });

    transport!.setOnline(false);
    await present(0);
    expect((await feed()).roomRuns).toEqual([]);
    await post("steer", "Count the west trees first.");
    transport!.setOnline(true);
    await present(1);
    await vi.waitFor(async () => expect((await feed()).roomRuns).toEqual([running]));
    await gap.promise;
    finish.resolve();

    await vi.waitFor(async () => expect((await feed()).items).toContainEqual(
      expect.objectContaining({ text: "Counted again with the note about the west trees." }),
    ), { timeout: 5_000 });
    expect(JSON.stringify(hub.requests.at(-1)?.messages)).toContain("Count the west trees first.");
  } finally {
    finish.resolve();
    transport?.close();
    await desktop.close();
    await hub.close();
  }
}, 30_000);

it("checks case-insensitive raw IDs in mixed room creation and either add order", async () => {
  const { hub, desktop, transport } = await linkedGateways({ switchable: true });
  const remote = "Iris@orchard-desktop";
  const request = (path: string, options?: RequestInit) => hub.request("alice", path, options);
  try {
    await vi.waitFor(async () => {
      const offer = await request("/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: remote })]) });
    }, { timeout: 12_000, interval: 200 });
    const create = (agentIds: string[]) => request("/api/rooms", json("POST", { name: "Check raw IDs", agentIds }));
    expect((await create(["iris", remote])).status).toBe(409);
    const localFirst = await create(["iris"]);
    expect(localFirst.status).toBe(201);
    const localRoom = "/api/rooms/" + (await localFirst.json()).id;
    expect((await request(localRoom + "/agents", json("POST", { agentId: remote }))).status).toBe(409);

    const borrowedFirst = await create([remote]);
    expect(borrowedFirst.status).toBe(201);
    const borrowedRoom = "/api/rooms/" + (await borrowedFirst.json()).id;
    await vi.waitFor(async () => expect(await (await request(borrowedRoom)).json()).toMatchObject({
      agents: [expect.objectContaining({ id: remote })],
    }));
    expect((await request(borrowedRoom + "/agents", json("POST", { agentId: "iris" }))).status).toBe(409);
    transport!.setOnline(false);
    await vi.waitFor(async () => expect(await (await request(borrowedRoom)).json()).toMatchObject({ agents: [] }));
    expect((await request(borrowedRoom + "/agents", json("POST", { agentId: "iris" }))).status).toBe(409);
  } finally {
    transport?.close();
    await desktop.close();
    await hub.close();
  }
}, 25_000);

it("detaches a removed agent and a deleted room after their home reconnects", async () => {
  const { hub, desktop, transport } = await linkedGateways({ switchable: true });
  const iris = latch<AbortSignal>();
  const pilot = latch<AbortSignal>();
  const hold = (start: typeof iris) => async (_model: string, signal?: AbortSignal) => {
    if (!signal) throw new Error("Missing model abort signal");
    start.resolve(signal);
    return await new Promise<string>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  try {
    await vi.waitFor(async () => {
      const offer = await desktop.request("/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([
        expect.objectContaining({ id: "iris@ridge" }), expect.objectContaining({ id: "pilot@ridge" }),
      ]) });
    }, { timeout: 12_000, interval: 200 });
    const create = async (name: string, agentIds: string[]) => {
      const response = await desktop.request("/api/rooms", json("POST", { name, agentIds }));
      expect(response.status).toBe(201);
      return "/api/rooms/" + (await response.json()).id;
    };
    const kept = await create("Keep the log", ["iris@ridge", "pilot@ridge"]);
    const deleted = await create("Delete the log", ["pilot@ridge"]);
    const present = async (room: string, ids: string[]) => vi.waitFor(async () => {
      const { agents } = await (await desktop.request(room)).json() as { agents: { id: string }[] };
      expect(agents.map(({ id }) => id)).toEqual(ids);
    }, { timeout: 8_000, interval: 150 });
    await present(kept, ["iris@ridge", "pilot@ridge"]);
    await present(deleted, ["pilot@ridge"]);

    hub.script(hold(iris), hold(pilot));
    const post = async (room: string, clientSendId: string, message: string) => {
      expect((await desktop.request(room + "/messages", json("POST", { clientSendId, message }))).status).toBe(200);
    };
    await post(kept, "remove", "@iris start the inventory.");
    const irisRun = await iris.promise;
    await post(deleted, "delete", "@pilot start the inspection.");
    const pilotRun = await pilot.promise;
    transport!.setOnline(false);
    await present(kept, []);
    expect((await desktop.request(kept + "/agents/iris%40ridge", { method: "DELETE" })).status).toBe(200);
    expect((await desktop.request(deleted, { method: "DELETE" })).status).toBe(200);

    transport!.setOnline(true);
    await present(kept, ["pilot@ridge"]);
    await vi.waitFor(() => {
      expect(irisRun.aborted).toBe(true);
      expect(pilotRun.aborted).toBe(true);
    });
    hub.script("The remaining member completed the inventory.");
    await post(kept, "retained", "@pilot complete the inventory.");
    await vi.waitFor(async () => {
      const { items } = await (await desktop.request(kept + "/feed")).json() as FeedWindow;
      expect(items.filter(({ role }) => role === "assistant")).toMatchObject([
        { text: "The remaining member completed the inventory.", sender: "pilot" },
      ]);
    });
    expect((await desktop.request(deleted)).status).toBe(404);
  } finally {
    transport?.close();
    await desktop.close();
    await hub.close();
  }
}, 35_000);

it("opens the same agent for local rooms after its home restarts offline", async () => {
  const { hub, desktop, transport } = await linkedGateways({ switchable: true });
  const began = latch();
  try {
    await vi.waitFor(async () => {
      const offer = await desktop.request("/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: "iris@ridge" })]) });
    }, { timeout: 12_000, interval: 200 });
    const creation = await desktop.request("/api/rooms", json("POST", { name: "Borrowed restart", agentIds: ["iris@ridge"] }));
    expect(creation.status).toBe(201);
    const room = "/api/rooms/" + (await creation.json()).id;
    await vi.waitFor(async () => expect(await (await desktop.request(room)).json()).toMatchObject({
      agents: [expect.objectContaining({ id: "iris@ridge" })],
    }));
    const replyToRoom = (_model: string, _signal: AbortSignal | undefined, request: TranscriptContext) =>
      JSON.stringify(request.messages).includes("check the local notes")
      ? "Local work still runs." : "Recovered borrowed work.";
    hub.script(async (_model, signal) => {
      began.resolve();
      if (signal && !signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return "Borrowed recovery checkpoint.";
    }, replyToRoom, replyToRoom, replyToRoom);
    expect((await desktop.request(room + "/messages", json("POST", { clientSendId: "borrowed", message: "@iris check the crop." }))).status).toBe(200);
    await began.promise;
    transport!.setOnline(false);
    await hub.restart();
    const local = await hub.request("alice", "/api/rooms", json("POST", { name: "Local work", agentIds: ["iris"] }));
    expect(local.status).toBe(201);
    const localRoom = "/api/rooms/" + (await local.json()).id;
    expect((await hub.request("alice", localRoom + "/messages", json("POST", {
      clientSendId: "local", message: "@iris check the local notes.",
    }))).status).toBe(200);
    await vi.waitFor(async () => {
      const feed = await (await hub.request("alice", localRoom + "/feed")).json() as FeedWindow;
      expect(feed.items).toContainEqual(expect.objectContaining({ role: "assistant", text: "Local work still runs." }));
    }, { timeout: 6_000, interval: 100 });
  } finally {
    transport?.close();
    await desktop.close();
    await hub.close();
  }
}, 30_000);
