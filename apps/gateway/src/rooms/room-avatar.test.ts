import fs from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseDeviceLinkMessage } from "@yoplai/shared";
import { afterEach, expect, it } from "vitest";
import { clearConfigCacheForTests } from "../config/index.js";
import { lendingHome } from "../test-utils/lending-home.js";
import { LinkedRooms } from "./linked-rooms.js";
import { RoomPeerHub } from "./peer-hub.js";
import { RoomStore } from "./store.js";

const prevHome = process.env.YOPLAI_HOME;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  clearConfigCacheForTests();
  if (prevHome === undefined) delete process.env.YOPLAI_HOME;
  else process.env.YOPLAI_HOME = prevHome;
});

const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

/** The lending gateway, with a borrowing peer that may use the agents `allowed` names. Asks it for `agent`'s avatar. */
async function askForAvatar(agents: Parameters<typeof lendingHome>[0], agent: string, allowed = new Set(agents.map(({ id }) => id))) {
  const home = await lendingHome(agents);
  const dir = mkdtempSync(path.join(tmpdir(), "yoplai-room-avatar-"));
  const store = new RoomStore(dir);
  const hub = new RoomPeerHub();
  const rooms = new LinkedRooms(store, hub, {
    stopRoom: async () => undefined, cancelRoomMention: async () => undefined,
    roomRun: async () => undefined, roomDetail: async () => undefined,
  });
  cleanups.push(() => {
    rooms.close(); store.close();
    rmSync(dir, { recursive: true, force: true });
    return fs.rm(home, { recursive: true, force: true });
  });
  return new Promise<{ kind: string; value?: unknown; error?: string }>((resolve) => {
    const peer = { key: "ridge#1", name: "ridge", userId: "local", canAccessAgent: (id: string) => allowed.has(id) };
    const link = hub.connect(peer, (text) => {
      const message = parseDeviceLinkMessage(text);
      if (message?.type === "room" && message.payload.kind !== "frame") resolve(message.payload);
      return true;
    });
    link.receive({
      type: "room", requestId: "5d0a7d6a-6a86-4d49-9f46-0b8c2c0c3d11",
      payload: { kind: "frame", frame: { op: "room_avatar", agent } },
    });
  });
}

it("answers a room_avatar request with the stored image of a lent agent", async () => {
  const reply = await askForAvatar([{ id: "iris", extraYaml: "avatar: face.png", files: { "face.png": pixel } }], "iris");
  expect(reply).toEqual({
    kind: "result", value: { mime: "image/png", version: expect.stringMatching(/^[\w-]+$/), data: pixel.toString("base64") },
  });
});

it("refuses a room_avatar request for an agent the peer may not use", async () => {
  const reply = await askForAvatar([{ id: "iris", extraYaml: "avatar: face.png", files: { "face.png": pixel } }], "iris", new Set());
  expect(reply).toMatchObject({ kind: "error", error: expect.stringContaining("not available") });
});

it("refuses a room_avatar request when the agent has no usable image", async () => {
  const reply = await askForAvatar([{ id: "iris", extraYaml: "avatar: gone.png" }], "iris");
  expect(reply.kind).toBe("error");
});
