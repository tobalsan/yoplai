import { once } from "node:events";
import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { ArtifactItem } from "@mage/shared";
import { writeTestV3Config } from "../test-utils/v3-config.js";

// Pom approved real HTTP for auth, isolation, merging, search, counts, and pagination in ALG-1059.
type Account = { id: string; cookie: string };
let home: string;
let origin: string;
let server: ReturnType<typeof import("./index.js").startServer>;
let stopAuth: (() => Promise<void>) | undefined;

async function request(url: string, account?: Account, body?: unknown) {
  return fetch(origin + url, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(account && { Cookie: account.cookie }), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function signUp(name: string): Promise<Account> {
  const response = await request("/api/auth/sign-up/email", undefined, {
    name, email: name + "@example.test", password: "artifacts-test-password",
  });
  expect(response.status).toBe(200);
  const { user } = await response.json() as { user: { id: string } };
  return { id: user.id, cookie: response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ") };
}

async function list(account: Account, query = "") {
  const response = await request("/api/artifacts" + query, account);
  expect(response.status).toBe(200);
  return await response.json() as { items: ArtifactItem[]; total: number; agentTotal: number; nextCursor: string | null };
}

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "mage-artifacts-"));
  vi.stubEnv("MAGE_HOME", home);
  vi.stubEnv("MAGE_DESKTOP", undefined);
  await writeTestV3Config(home, {
    agents: [{ id: "artist" }, { id: "restricted" }],
    extensions: { multiUser: { enabled: true, autoApprove: true, emailAndPassword: { enabled: true }, sessionSecret: "artifacts-fixture-session-secret" } },
    extraConfig: { agents: "agents/*" },
  });
  vi.resetModules();
  const { loadConfig } = await import("../config/index.js");
  const { createExtensionContext } = await import("../extensions/context.js");
  const { getExtensionRuntime } = await import("../extensions/registry.js");
  const { multiUserExtension } = await import("@mage/extension-multi-user");
  const runtime = getExtensionRuntime();
  runtime.load([multiUserExtension]);
  await multiUserExtension.start(createExtensionContext(loadConfig()));
  stopAuth = () => multiUserExtension.stop();
  const { api } = await import("./api.core.js");
  multiUserExtension.registerRoutes(api);
  server = (await import("./index.js")).startServer(0, "127.0.0.1", runtime);
  if (!server.listening) await once(server, "listening");
  origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}, 30_000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await stopAuth?.();
  vi.unstubAllEnvs();
  if (home) await fs.rm(home, { recursive: true, force: true, maxRetries: 3 });
});

it("lists only authorized artifacts, enriches titles, and keeps search counts independent of the page", async () => {
  const admin = await signUp("admin");
  const alice = await signUp("alice");
  const bob = await signUp("bob");
  const { getMultiUserRuntime } = await import("@mage/extension-multi-user");
  getMultiUserRuntime()!.forks.setTeams("restricted", { mode: "list", teamIds: [] }, admin.id);
  getMultiUserRuntime()!.forks.setPublic("artist", true, admin.id);
  const { DurableModeStore } = await import("../durable-mode/store.js");
  await new DurableModeStore(home, alice.id).set(true);

  async function thread(title?: string) {
    const response = await request("/api/agents/artist/threads", alice, title ? { title } : {});
    expect(response.status).toBe(201);
    return (await response.json() as { id: string }).id;
  }
  const titled = await thread("Launch checklist");
  const untitled = await thread();
  const { captureMageView, captureSendFile } = await import("../mcp-apps/capture.js");
  const file = (userId: string, toolCallId: string, sessionId: string, agentId = "artist") => captureSendFile(
    { userId, agentId, sessionId, toolCallId }, {},
    { fileId: toolCallId, filename: toolCallId + ".txt", mimeType: "text/plain", size: 12, title: toolCallId },
  );
  const clock = vi.spyOn(Date, "now");
  try {
    clock.mockReturnValue(10);
    await file(alice.id, "draft", "thread:" + titled);
    clock.mockReturnValue(20);
    await file(alice.id, "untitled", "thread:" + untitled);
    await file(alice.id, "denied", "main", "restricted");
    await file(bob.id, "private-to-bob", "main");
    clock.mockReturnValue(30);
    await captureMageView({ userId: alice.id, agentId: "artist", sessionId: "thread:" + titled, toolCallId: "draw" },
      { server: "canvas", tool: "draw", resourceUri: "ui://canvas/draw" }, {}, { content: [] });
  } finally { clock.mockRestore(); }

  const { RoomStore } = await import("../rooms/store.js");
  const rooms = new RoomStore(home);
  const room = await rooms.create(admin.id, "Shared library", []);
  try {
    await rooms.projects(admin.id).addFile(room.id, {
      id: "room-notes", name: "notes.txt", mimeType: "text/plain", size: 5, createdAt: 1,
    }, Buffer.from("notes"));
    rooms.replaceShares(room.id, [{ kind: "user", id: alice.id, mode: "read" }]);

    expect((await request("/api/artifacts")).status).toBe(401);
    expect((await request("/api/artifacts?agentId=restricted", alice)).status).toBe(403);
    const first = await list(alice, "?limit=2");
    expect(first).toMatchObject({ total: 4, agentTotal: 3, items: [{ kind: "app" }, { kind: "file", title: "untitled" }] });
    expect(first.items[1]).not.toHaveProperty("threadTitle");
    expect(first.nextCursor).toBeTruthy();
    expect(await list(alice, "?limit=2&cursor=" + first.nextCursor)).toMatchObject({
      total: 4, items: [
        { kind: "file", title: "draft", threadTitle: "Launch checklist", recordId: expect.any(String), toolCallId: "draft" },
        { kind: "room-file", roomId: room.id, roomName: "Shared library", fileId: "room-notes" },
      ],
    });
    expect(await list(alice, "?agentId=artist")).toMatchObject({ total: 3, agentTotal: 3 });
    expect(await list(alice, "?agentId=artist&q=LAUNCH&limit=1")).toMatchObject({
      total: 2, agentTotal: 3, items: [{ kind: "app", title: "draw" }],
    });
    expect(await list(alice, "?kind=app&q=canvas")).toMatchObject({ total: 1, items: [{ title: "draw" }] });
    expect(await list(alice, "?kind=file&q=draft.txt")).toMatchObject({ total: 1, items: [{ title: "draft" }] });
    expect(await list(alice, "?roomId=" + room.id)).toMatchObject({ total: 1, items: [{ kind: "room-file" }] });
    expect(await list(bob)).toMatchObject({ total: 1, agentTotal: 1, items: [{ title: "private-to-bob" }] });
    expect(await list(bob, "?roomId=" + room.id)).toMatchObject({ total: 0, items: [] });
    await new DurableModeStore(home, alice.id).set(false);
    expect(await list(alice, "?agentId=artist&q=LAUNCH")).toMatchObject({ total: 2, agentTotal: 3 });
    rooms.replaceShares(room.id, []);
    expect(await list(alice, "?roomId=" + room.id)).toMatchObject({ total: 0, items: [] });
  } finally { rooms.close(); }
}, 30_000);
