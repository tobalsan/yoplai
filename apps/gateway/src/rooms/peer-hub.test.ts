import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseDeviceLinkMessage } from "@mage/shared";
import { clearConfigCacheForTests } from "../config/index.js";
import { lendingHome } from "../test-utils/lending-home.js";
import { LinkedRoomFiles } from "./linked-room-files.js";
import { PeerOfflineError, RoomPeerHub, roomCapabilities } from "./peer-hub.js";

it("rejects an unanswered room request when its connection drops", async () => {
  const hub = new RoomPeerHub();
  const connection = hub.connect({ key: "ridge#1", name: "ridge", userId: "local" }, () => true);
  const result = hub.request("ridge#1", { op: "room_run", roomId: "orchard" });
  const failure = expect(result).rejects.toBeInstanceOf(PeerOfflineError);

  connection.close();

  await failure;
  expect(hub.peers()).toEqual([]);
});

it("times out an unanswered request and still carries the next request", async () => {
  vi.useFakeTimers();
  try {
    let requestId: string | undefined;
    const hub = new RoomPeerHub();
    const connection = hub.connect({ key: "ridge#1", name: "ridge", userId: "local" }, (text) => {
      const request = parseDeviceLinkMessage(text);
      if (request?.type === "room") requestId = request.requestId;
      return true;
    });
    const frame = { op: "room_project", roomId: "orchard" };
    const timedOut = expect(hub.request("ridge#1", frame)).rejects.toBeInstanceOf(PeerOfflineError);
    await vi.runOnlyPendingTimersAsync();
    await timedOut;

    const result = hub.request("ridge#1", frame);
    connection.receive({ type: "room", requestId, payload: { kind: "result", value: "Sample instructions" } });
    await expect(result).resolves.toBe("Sample instructions");
  } finally { vi.useRealTimers(); }
});

it("offers an agent of an older gateway that sends only an id and a name", () => {
  const hub = new RoomPeerHub();
  hub.connect({ key: "ridge#1", name: "ridge", userId: "local", agents: [{ id: "iris", name: "Iris" }] }, () => true);
  expect(hub.borrowableAgents("local")).toEqual([{ id: "iris@ridge", name: "Iris" }]);
});

describe("what a borrowing gateway offers", () => {
  const offer = (agents: { id: string; name: string; avatar?: string; avatarVersion?: string }[]) => {
    const hub = new RoomPeerHub();
    hub.connect({ key: "ridge#1", name: "ridge", userId: "local", agents }, () => true);
    return hub.borrowableAgents("local");
  };

  it("points a stored image at the picker route, with the version and no bytes", () => {
    expect(offer([{ id: "iris", name: "Iris", avatarVersion: "17-5-90" }])).toEqual([
      { id: "iris@ridge", name: "Iris", avatar: "/api/rooms/borrowable-avatar?agent=iris%40ridge&v=17-5-90" },
    ]);
  });

  it("passes an inline avatar of an older gateway through", () => {
    expect(offer([
      { id: "iris", name: "Iris", avatar: "data:image/png;base64,AAAA" },
      { id: "fox", name: "Fox", avatar: "🦊" },
    ])).toEqual([
      { id: "iris@ridge", name: "Iris", avatar: "data:image/png;base64,AAAA" },
      { id: "fox@ridge", name: "Fox", avatar: "🦊" },
    ]);
  });
});

describe("what a lending gateway advertises", () => {
  const prevHome = process.env.MAGE_HOME;
  const homes: string[] = [];
  afterEach(async () => {
    clearConfigCacheForTests();
    if (prevHome === undefined) delete process.env.MAGE_HOME;
    else process.env.MAGE_HOME = prevHome;
    await Promise.all(homes.splice(0).map((home) => fs.rm(home, { recursive: true, force: true })));
  });
  const lend = async (agents: Parameters<typeof lendingHome>[0]) => {
    homes.push(await lendingHome(agents));
    return (await roomCapabilities(() => true)).agents?.sort((a, b) => a.id.localeCompare(b.id));
  };

  it("sends the role, else the description, and an emoji avatar", async () => {
    expect(await lend([
      { id: "iris", extraYaml: 'role: " Reads the mail "\ndescription: Ignored\navatar: "🦊"' },
      { id: "scout", extraYaml: "description: Scouts ahead\nrole: '   '" },
      { id: "plain" },
    ])).toEqual([
      { id: "iris", name: "iris", description: "Reads the mail", avatar: "🦊" },
      { id: "plain", name: "plain" },
      { id: "scout", name: "scout", description: "Scouts ahead" },
    ]);
  });

  it("advertises a stored image of up to 4 MiB as a version, never as bytes", async () => {
    const agents = await lend([
      { id: "small", extraYaml: "avatar: face.png", files: { "face.png": Buffer.from("tiny") } },
      { id: "photo", extraYaml: "avatar: photo.jpg", files: { "photo.jpg": Buffer.alloc(4 * 1024 * 1024) } },
    ]);
    expect(agents).toEqual([
      { id: "photo", name: "photo", avatarVersion: expect.stringMatching(/^[\w-]{1,40}$/) },
      { id: "small", name: "small", avatarVersion: expect.stringMatching(/^[\w-]{1,40}$/) },
    ]);
    expect(JSON.stringify(agents).length).toBeLessThan(500);
  });

  it("advertises no avatar for a file over 4 MiB, an unmapped type, or a missing file", async () => {
    const agents = await lend([
      { id: "big", extraYaml: "avatar: big.png", files: { "big.png": Buffer.alloc(4 * 1024 * 1024 + 1) } },
      { id: "icon", extraYaml: "avatar: face.ico", files: { "face.ico": Buffer.from("x") } },
      { id: "gone", extraYaml: "avatar: gone.png" },
    ]);
    expect(agents).toEqual([
      { id: "big", name: "big" }, { id: "gone", name: "gone" }, { id: "icon", name: "icon" },
    ]);
  });

  it("advertises a new version when the file changes", async () => {
    homes.push(await lendingHome([{ id: "iris", extraYaml: "avatar: face.png", files: { "face.png": "one" } }]));
    const [before] = (await roomCapabilities(() => true)).agents!;
    await fs.writeFile(path.join(process.env.MAGE_HOME!, "agents", "iris", "face.png"), "second image");
    const [after] = (await roomCapabilities(() => true)).agents!;
    expect(before?.avatarVersion).toBeTruthy();
    expect(after?.avatarVersion).toBeTruthy();
    expect(after?.avatarVersion).not.toBe(before?.avatarVersion);
  });

  it("keeps an http(s) avatar as is", async () => {
    expect(await lend([{ id: "iris", extraYaml: "avatar: https://example.com/iris.png" }])).toEqual([
      { id: "iris", name: "iris", avatar: "https://example.com/iris.png" },
    ]);
  });

  it("sends no avatar for a link that leaves the workspace", async () => {
    const outside = path.join(os.tmpdir(), `mage-outside-${process.pid}.png`);
    await fs.writeFile(outside, "secret");
    try {
      homes.push(await lendingHome([{ id: "iris", extraYaml: "avatar: face.png" }]));
      await fs.symlink(outside, path.join(process.env.MAGE_HOME!, "agents", "iris", "face.png"));
      const [agent] = (await roomCapabilities(() => true)).agents!;
      expect(agent).toEqual({ id: "iris", name: "iris" });
    } finally { await fs.rm(outside, { force: true }); }
  });
});

it("routes binary and text through the bound connection in both directions", async () => {
  const east = new RoomPeerHub();
  const west = new RoomPeerHub();
  const delivered: string[] = [];
  east.onBinary((peer, bytes) => { delivered.push(peer.key + ":" + bytes.toString()); });
  west.onBinary((peer, bytes) => { delivered.push(peer.key + ":" + bytes.toString()); });
  west.onFrame((peer, frame) => { delivered.push(peer.key + ":" + frame.op); });
  const a = east.connect({ key: "west", name: "west", userId: "local", files: true }, (text) => {
    const message = parseDeviceLinkMessage(text);
    if (message?.type !== "room") return false;
    b.receive(message);
    return true;
  }, async (bytes) => { b.receiveBinary(bytes); return true; });
  const b = west.connect({ key: "east", name: "east", userId: "local", files: true }, () => true,
    async (bytes) => { a.receiveBinary(bytes); return true; });
  const outbound = east.fileLink("west");
  await expect(outbound.binary(Buffer.from("first bytes"))).resolves.toBe(true);
  east.send("west", { op: "chat update" });
  await expect(outbound.binary(Buffer.from("more bytes"))).resolves.toBe(true);
  await expect(west.fileLink("east").binary(Buffer.from("reverse bytes"))).resolves.toBe(true);
  expect(delivered).toEqual(["east:first bytes", "east:chat update", "east:more bytes", "west:reverse bytes"]);

  east.connect({ key: "west", name: "west", userId: "local", files: true }, () => true);
  await expect(outbound.binary(Buffer.from("stale bytes"))).resolves.toBe(false);
  expect(delivered).toHaveLength(4);
});

it("holds linked attachments at 2 MiB until the host acknowledges disk writes", async () => {
  const hub = new RoomPeerHub();
  const files = new LinkedRoomFiles();
  const id = "39b68d3a-12f3-4753-b3f6-a379e0a1a1ac";
  const binding = { roomId: "92fad89d-bdc8-4cf4-8e69-472ada67e671", agent: "pilot", generation: 1 };
  let received = 0;
  let hold = true;
  const ack = () => files.ack({ op: "room_file_ack", transferId: id, written: received }, hub.fileLink("host").signal);
  const remote = hub.connect({ key: "host", name: "host", userId: "local", files: true }, (text) => {
    const msg = parseDeviceLinkMessage(text);
    if (msg?.type !== "room" || msg.payload.kind !== "frame") return false;
    const value = msg.payload.frame.op === "room_file_begin" ? { transferId: id } : "saved";
    remote.receive({ type: "room", requestId: msg.requestId, payload: { kind: "result", value } });
    return true;
  }, async (bytes) => {
    received += bytes.length - 16;
    if (!hold) ack();
    return true;
  });
  async function* bytes() {
    for (let index = 0; index < 12; index++) yield Buffer.alloc(256 * 1024, 17);
  }
  const done = files.attach(hub, "host", binding, { size: 3 * 1024 * 1024, bytes: bytes() }, "video.mp4", () => true);
  try {
    await vi.waitFor(() => expect(received).toBe(2097152));
    hold = false;
    ack();
    await expect(done).resolves.toBe("saved");
    expect(received).toBe(3145728);
  } finally {
    remote.close();
    await done.catch(() => {});
  }

  const send = vi.fn(() => true);
  const binary = vi.fn(async () => true);
  hub.connect({ key: "old", name: "old", userId: "local" }, send, binary);
  await expect(files.attach(hub, "old", binding, { size: 0, bytes: bytes() }, "video.mp4", () => true))
    .rejects.toThrow("The room's gateway must be updated to receive files from linked agents.");
  expect(binary).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("aborts an unacknowledged attachment while the peer remains available for text requests", async () => {
  vi.useFakeTimers();
  try {
    const hub = new RoomPeerHub();
    const files = new LinkedRoomFiles();
    const binding = { roomId: "92fad89d-bdc8-4cf4-8e69-472ada67e671", agent: "pilot", generation: 1 };
    const seen: string[] = [];
    const remote = hub.connect({ key: "host", name: "host", userId: "local", files: true }, (text) => {
      const request = parseDeviceLinkMessage(text);
      if (request?.type !== "room" || request.payload.kind !== "frame") return false;
      const { op } = request.payload.frame;
      seen.push(op);
      if (request.requestId) {
        const value = op === "room_file_begin" ? { transferId: "39b68d3a-12f3-4753-b3f6-a379e0a1a1ac" } : "Orchard instructions";
        remote.receive({ type: "room", requestId: request.requestId, payload: { kind: "result", value } });
      }
      return true;
    }, async () => true);
    async function* bytes() { yield Buffer.from("orchard"); }
    const attachment = files.attach(hub, "host", binding, { size: 7, bytes: bytes() }, "orchard.txt", () => true);
    const failure = expect(attachment).rejects.toThrow("Nothing was added. Try again.");
    await vi.advanceTimersByTimeAsync(30_001);
    await failure;
    expect(seen).toEqual(["room_file_begin", "room_file_abort"]);
    await expect(hub.request("host", { op: "room_project", ...binding })).resolves.toBe("Orchard instructions");
  } finally {
    vi.useRealTimers();
  }
});
