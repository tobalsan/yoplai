import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseDeviceLinkMessage } from "@yoplai/shared";
import { clearConfigCacheForTests } from "../config/index.js";
import { lendingHome } from "../test-utils/lending-home.js";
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
    await fs.writeFile(path.join(process.env.YOPLAI_HOME!, "agents", "iris", "face.png"), "second image");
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
