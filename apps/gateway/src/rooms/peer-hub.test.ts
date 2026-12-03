import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseDeviceLinkMessage } from "@yoplai/shared";
import { clearConfigCacheForTests, loadConfig } from "../config/index.js";
import { writeTestV3Config } from "../test-utils/v3-config.js";
import { PeerOfflineError, RoomPeerHub, roomCapabilities } from "./peer-hub.js";
import { INLINE_AVATAR_BYTES } from "../server/agent-avatar.js";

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

async function lendingHome(agents: { id: string; extraYaml?: string; files?: Record<string, Buffer | string> }[]) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-lend-"));
  await writeTestV3Config(home, { agents, extraConfig: { rooms: { lendAgents: true } } });
  for (const { id, files = {} } of agents) {
    for (const [name, data] of Object.entries(files)) await fs.writeFile(path.join(home, "agents", id, name), data);
  }
  process.env.YOPLAI_HOME = home;
  clearConfigCacheForTests();
  loadConfig();
  return home;
}

it("offers an agent of an older gateway that sends only an id and a name", () => {
  const hub = new RoomPeerHub();
  hub.connect({ key: "ridge#1", name: "ridge", userId: "local", agents: [{ id: "iris", name: "Iris" }] }, () => true);
  expect(hub.borrowableAgents("local")).toEqual([{ id: "iris@ridge", name: "Iris" }]);
});

describe("what a lending gateway advertises", () => {
  const prevHome = process.env.YOPLAI_HOME;
  const homes: string[] = [];
  afterEach(async () => {
    clearConfigCacheForTests();
    if (prevHome === undefined) delete process.env.YOPLAI_HOME;
    else process.env.YOPLAI_HOME = prevHome;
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

  it("inlines a small stored image as a data URL", async () => {
    const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const [agent] = (await lend([{ id: "iris", extraYaml: "avatar: face.png", files: { "face.png": pixel } }]))!;
    expect(agent.avatar).toBe(`data:image/png;base64,${pixel.toString("base64")}`);
  });

  it("sends no avatar for a file over INLINE_AVATAR_BYTES (128 KiB), an unmapped type, or a missing file", async () => {
    const agents = await lend([
      { id: "big", extraYaml: "avatar: big.png", files: { "big.png": Buffer.alloc(INLINE_AVATAR_BYTES + 1) } },
      { id: "edge", extraYaml: "avatar: edge.png", files: { "edge.png": Buffer.alloc(INLINE_AVATAR_BYTES) } },
      { id: "icon", extraYaml: "avatar: face.ico", files: { "face.ico": Buffer.from("x") } },
      { id: "gone", extraYaml: "avatar: gone.png" },
    ]);
    expect(agents?.map(({ id, avatar }) => [id, avatar?.startsWith("data:image/png;base64,")])).toEqual([
      ["big", undefined], ["edge", true], ["gone", undefined], ["icon", undefined],
    ]);
  });

  it("sends no avatar for a link that leaves the workspace", async () => {
    const outside = path.join(os.tmpdir(), `yoplai-outside-${process.pid}.png`);
    await fs.writeFile(outside, "secret");
    try {
      homes.push(await lendingHome([{ id: "iris", extraYaml: "avatar: face.png" }]));
      await fs.symlink(outside, path.join(process.env.YOPLAI_HOME!, "agents", "iris", "face.png"));
      const [agent] = (await roomCapabilities(() => true)).agents!;
      expect(agent).toEqual({ id: "iris", name: "iris" });
    } finally { await fs.rm(outside, { force: true }); }
  });
});
