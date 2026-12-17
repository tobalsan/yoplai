import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDeviceLinkMessage } from "@mage/shared";
import { afterEach, expect, it, vi } from "vitest";
import { LinkedRooms } from "./linked-rooms.js";
import { RoomPeerHub, type RoomPeer } from "./peer-hub.js";
import { RoomStore } from "./store.js";

// The gateway's lend-agents setting and agent registry are the only things replaced: frames, stores and hubs are real.
vi.mock("./peer-hub.js", async (original) => ({ ...await original<typeof import("./peer-hub.js")>(), canLendAgent: async () => true }));

const owner = { id: "owner", name: "Owner" };
const roomA = "44b72d06-5079-4583-a48b-b6df072843be";
const roomB = "9a1e0b1c-52de-4a41-8f3c-0d3c3a5f8d11";
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

/** A host gateway and the home gateway of its agent `iris`, joined by in-memory wires that can drop host frames. */
function linkedPair() {
  const controls = {
    stopRoom: async () => undefined, cancelRoomMention: async () => undefined,
    roomRun: async () => undefined, roomDetail: async () => undefined,
  };
  const side = () => {
    const dir = mkdtempSync(join(tmpdir(), "mage-thread-replication-"));
    const store = new RoomStore(dir);
    const hub = new RoomPeerHub();
    const rooms = new LinkedRooms(store, hub, controls);
    cleanups.push(() => { rooms.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
    return { store, hub };
  };
  const host = side();
  const home = side();
  const wires = { dropHostFrames: (_op: string) => false };
  let links: { close(): void }[] = [];
  const deliver = (receive: () => ((message: never) => void) | undefined, drop?: (op: string) => boolean) => (text: string) => {
    const message = parseDeviceLinkMessage(text);
    if (message?.type !== "room" || (message.payload.kind === "frame" && drop?.(message.payload.frame.op))) return true;
    queueMicrotask(() => receive()?.(message as never));
    return true;
  };
  const connect = () => {
    const at: { host?: (message: never) => void; home?: (message: never) => void } = {};
    const homePeer: RoomPeer = { key: "home#1", name: "home", userId: "local", agents: [{ id: "iris", name: "Iris" }], canAccessAgent: () => true };
    const hostPeer: RoomPeer = { key: "host#1", name: "host", userId: "local", canAccessAgent: () => true };
    const hostSide = host.hub.connect(homePeer, deliver(() => at.home, (op) => wires.dropHostFrames(op)));
    const homeSide = home.hub.connect(hostPeer, deliver(() => at.host));
    at.host = (message) => hostSide.receive(message);
    at.home = (message) => homeSide.receive(message);
    links.push(hostSide, homeSide);
  };
  const disconnect = () => { for (const link of links) link.close(); links = []; };
  cleanups.push(disconnect);
  return { host, home, wires, connect, disconnect };
}

async function hostedThread(pair: ReturnType<typeof linkedPair>, roomId = roomA) {
  const { host } = pair;
  host.store.ensureRoom(roomId, "local", Date.now());
  host.store.addAgent(roomId, { id: "iris@home", peer: "home#1" });
  const thread = host.store.createThread(roomId, owner)!;
  return thread.id;
}

const mention = (pair: ReturnType<typeof linkedPair>, threadId: string, clientSendId: string, text = "@iris please count the pears.") =>
  pair.host.store.append(roomA, clientSendId, owner, text, { kind: "user" }, threadId).row;

it("starts the agent's thread mention once after a lost row frame and keeps it single across reconnects", async () => {
  const pair = linkedPair();
  const { host, home } = pair;
  pair.connect();
  const threadId = await hostedThread(pair);
  await vi.waitFor(() => expect(host.store.agentsForRoom(roomA)).toEqual(["iris@home"]));

  pair.wires.dropHostFrames = (op) => op === "room_thread_log";
  const asked = mention(pair, threadId, "lost");
  expect(asked.mentions).toEqual(["iris@home"]);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(home.store.pendingThreads("iris")).toEqual([]);

  pair.wires.dropHostFrames = () => false;
  for (let reconnects = 0; reconnects < 2; reconnects++) {
    pair.disconnect();
    pair.connect();
    await vi.waitFor(() => expect(home.store.pendingThreads("iris")).toEqual([{ roomId: roomA, threadId }]));
    await vi.waitFor(() => expect(host.store.agentsForRoom(roomA)).toEqual(["iris@home"]));
    const rows = home.store.events(roomA, 0, 99, threadId);
    expect(rows.map(({ id, text, mentions }) => [id, text, mentions])).toEqual([["t_1", "@iris please count the pears.", ["iris"]]]);
    expect(rows[0]!.mentionStates).toEqual([{ agentId: "iris", state: "received" }]);
  }
  expect(host.store.events(roomA, 0, 99, threadId)[0]!.mentionStates).toEqual([{ agentId: "iris@home", state: "received" }]);
});

it("keeps an answered thread mention replied on both gateways through reconnects", async () => {
  const pair = linkedPair();
  const { host, home } = pair;
  pair.connect();
  const threadId = await hostedThread(pair);
  await vi.waitFor(() => expect(host.store.agentsForRoom(roomA)).toEqual(["iris@home"]));
  mention(pair, threadId, "ask");
  await vi.waitFor(() => expect(home.store.pendingThreads("iris")).toHaveLength(1));

  const answer = await home.store.appendFromAgent(roomA, "iris", "answer-1", { id: "iris", name: "Iris" },
    "Nine pears.", { kind: "agent", agentId: "iris", ref: { conversationId: 1, answerId: 1 }, replyTo: ["t_1"] }, threadId);
  expect(answer).toMatchObject({ id: "t_2", agentId: "iris@home" });
  expect(home.store.pendingThreads("iris")).toEqual([]);

  for (let reconnects = 0; reconnects < 2; reconnects++) {
    pair.disconnect();
    pair.connect();
    await vi.waitFor(() => expect(host.store.agentsForRoom(roomA)).toEqual(["iris@home"]));
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  for (const [store, agent] of [[host.store, "iris@home"], [home.store, "iris"]] as const) {
    const rows = store.events(roomA, 0, 99, threadId);
    expect(rows.map(({ id }) => id)).toEqual(["t_1", "t_2"]);
    expect(rows[0]!.mentionStates).toEqual([{ agentId: agent, state: "replied", replyId: "t_2" }]);
  }
  expect(host.store.events(roomA, 0, 99, threadId)[1]).toMatchObject({ agentId: "iris@home", authorKind: "agent" });
  expect(home.store.pendingThreads("iris")).toEqual([]);
});

it("refuses a thread that belongs to another room, on the host and on the replica", async () => {
  const refused = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const pair = linkedPair();
  const { host, home } = pair;
  pair.connect();
  const threadA = await hostedThread(pair);
  const threadB = await hostedThread(pair, roomB);
  await vi.waitFor(() => expect(host.store.agentsForRoom(roomB)).toEqual(["iris@home"]));
  mention(pair, threadA, "ask-a");
  host.store.append(roomB, "ask-b", owner, "@iris room B ask.", { kind: "user" }, threadB);
  await vi.waitFor(() => expect(home.store.events(roomB, 0, 99, threadB)).toHaveLength(1));
  const binding = { roomId: roomA, agent: "iris", generation: 1 };

  await expect(home.hub.request("host#1", { op: "room_pull", ...binding, threadId: threadB, after: 0, through: 1 }))
    .rejects.toThrow("thread is unavailable");
  await expect(home.hub.request("host#1", {
    op: "room_append", ...binding, threadId: threadB, producerId: "stray", text: "Wrong room.", author: { id: "iris", name: "Iris" },
    metadata: { kind: "agent", agentId: "iris", ref: { conversationId: 1, answerId: 1 } },
  })).rejects.toThrow("thread is unavailable");
  expect(host.store.events(roomB, 0, 99, threadB)).toHaveLength(1);

  const stray = { ...host.store.events(roomB, 0, 99, threadB)[0]!, roomId: roomA, seq: 2, id: "t_2", producerId: "stray:2" };
  host.hub.send("home#1", {
    op: "room_thread_log", ...binding, memberId: "iris@home", joinSeq: 0, row: stray,
    thread: { ...host.store.mirrorThread(roomB, threadB)! },
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(home.store.events(roomB, 0, 99, threadB)).toHaveLength(1);
  expect(home.store.thread(roomA, threadB)).toBeUndefined();
  expect(refused).toHaveBeenCalledWith("[rooms] Linked room notification failed", "room_thread_log", expect.any(Error));
  refused.mockRestore();
});

it("keeps room file references on live room rows and thread rows caught up after reconnect", async () => {
  const pair = linkedPair();
  const { host, home } = pair;
  pair.connect();
  const threadId = await hostedThread(pair);
  await vi.waitFor(() => expect(host.store.agentsForRoom(roomA)).toEqual(["iris@home"]));

  host.store.append(roomA, "live-file", owner, "@iris See the map", {
    kind: "user", attachments: [{ fileId: "map-id", filename: "map.png", mimeType: "image/png" }],
  });
  await vi.waitFor(() => expect(home.store.events(roomA, 0, 99)[0]?.attachments).toEqual([
    { fileId: "map-id", filename: "map.png", mimeType: "image/png" },
  ]));

  pair.disconnect();
  host.store.append(roomA, "missed-file", owner, "@iris See the notes", {
    kind: "user", attachments: [{ fileId: "notes-id", filename: "notes.md", mimeType: "text/markdown" }],
  }, threadId);
  pair.connect();
  await vi.waitFor(() => expect(home.store.events(roomA, 0, 99, threadId)[0]?.attachments).toEqual([
    { fileId: "notes-id", filename: "notes.md", mimeType: "text/markdown" },
  ]));
});
