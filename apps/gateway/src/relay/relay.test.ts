import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import type { WsFeedMessage, WsRoomFeedMessage } from "@yoplai/shared";
import { writeTestV3Config } from "../test-utils/v3-config.js";
import { connectRemoteGateway } from "../cli/connect.js";
import { createFileRemoteGatewayStore } from "./store.js";
import { configureRelay, getLinkedGateways } from "./state.js";
import { FIRST_RESPONSE_TIMEOUT_MS, fetchRemote } from "./remote.js";
import type { SidebarOrder } from "../durable-mode/sidebar-order-store.js";

type WsEvent = { type: string; agentId?: string; data?: string; message?: string };

const fixture = fileURLToPath(new URL("./remote-gateway.fixture.ts", import.meta.url));
const gatewayDir = fileURLToPath(new URL("../..", import.meta.url));

async function startRemoteGateway(home: string, turnGate?: string): Promise<{ child: ChildProcess; port: number }> {
  const child = spawn(
    process.execPath,
    ["--conditions=development", "--import", "tsx", fixture],
    {
      cwd: gatewayDir,
      detached: true,
      env: { ...process.env, FIXTURE_HOME: home, FIXTURE_AGENTS: "pom,twin", FIXTURE_LABEL: "remote", FIXTURE_TURN_GATE: turnGate },
    }
  );
  const port = await new Promise<number>((resolve, reject) => {
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const match = /PORT (\d+)/.exec(output);
      if (match) resolve(Number(match[1]));
    });
    child.once("exit", () => reject(new Error(`remote gateway exited: ${output}`)));
  });
  return { child, port };
}


type Recorded = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };

/** A fake remote gateway that records HTTP requests and chat WebSocket traffic. */
async function startFakeGateway(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, recorded: Recorded) => void = (_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end("{}");
  },
  upgradeGate?: Promise<void>
) {
  const requests: Recorded[] = [];
  const socketMessages: Array<{ type?: string; agentId?: string }> = [];
  const sockets: WebSocket[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const recorded = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString() };
      requests.push(recorded);
      handler(req, res, recorded);
    });
  });
  const wss = new WebSocketServer({
    server,
    path: "/ws",
    verifyClient: upgradeGate ? (_info, done) => void upgradeGate.then(() => done(true)) : undefined,
  });
  let upgradeAttempts = 0;
  server.on("upgrade", (request) => {
    if (request.url === "/ws") upgradeAttempts += 1;
  });
  wss.on("connection", (socket) => {
    sockets.push(socket);
    socket.on("message", (raw) => socketMessages.push(JSON.parse(raw.toString()) as { type?: string; agentId?: string }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    socketMessages,
    sockets,
    upgradeAttempts: () => upgradeAttempts,
    close: () => {
      for (const socket of sockets) socket.terminate();
      server.closeAllConnections();
      server.close();
    },
  };
}

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("desktop relay: chat relay", () => {
  let tmpDir: string;
  let remote: { child: ChildProcess; port: number };
  let localServer: ReturnType<typeof import("../server/index.js").startServer>;
  let localBase: string;
  let localAppsPort: number;
  let remoteBase: string;
  let saveGateway: (gateway: { name: string; url: string; token?: string }) => void;
  let removeGateway: (name: string) => boolean;
  const previousEnv = { ...process.env };

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-relay-"));
    remote = await startRemoteGateway(path.join(tmpDir, "remote"));
    remoteBase = `http://127.0.0.1:${remote.port}`;

    const localHome = path.join(tmpDir, "local");
    process.env.YOPLAI_HOME = path.join(localHome, ".yoplai");
    process.env.HOME = localHome;
    // A stalled remote is cut off after 1 s instead of 3 s; the tests assert the cut-off, not the default.
    process.env.YOPLAI_RELAY_LIST_TIMEOUT_MS = "1000";
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    localAppsPort = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    await writeTestV3Config(process.env.YOPLAI_HOME, {
      agents: [{ id: "local" }, { id: "twin" }, { id: "pom@loc" }],
      extraConfig: { apps: { port: localAppsPort } },
    });
    vi.resetModules();
    const { piAdapter } = await import("../sdk/pi/adapter.js");
    piAdapter.run = async (params) => {
      const text = `local answers ${params.agentId}: ${params.message}`;
      params.onHistoryEvent({ type: "user", text: params.message, timestamp: Date.now() });
      params.onEvent({ type: "text", data: text });
      params.onHistoryEvent({ type: "assistant_text", text, timestamp: Date.now() });
      params.onHistoryEvent({ type: "turn_end", timestamp: Date.now() });
      return { text };
    };
    const state = await import("./state.js");
    saveGateway = (gateway) => state.getRemoteGatewayStore().save(gateway);
    removeGateway = (name) => state.getRemoteGatewayStore().remove(name);
    saveGateway({ name: "ams", url: remoteBase });
    const { startServer } = await import("../server/index.js");
    localServer = startServer(0, "127.0.0.1");
    await new Promise<void>((resolve) => localServer.once("listening", () => resolve()));
    localBase = `http://127.0.0.1:${(localServer.address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => localServer?.close(() => resolve()));
    if (remote?.child.pid) process.kill(-remote.child.pid, "SIGTERM");
    process.env = previousEnv;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function chat(base: string, agentId: string, message: string, sessionKey = "main"): Promise<WsEvent[]> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
      const events: WsEvent[] = [];
      ws.on("open", () => ws.send(JSON.stringify({ type: "send", agentId, sessionKey, message })));
      ws.on("message", (raw) => {
        const event = JSON.parse(raw.toString()) as WsEvent;
        events.push(event);
        if (event.type === "done" || event.type === "error") {
          ws.close();
          resolve(events);
        }
      });
      ws.on("error", reject);
    });
  }

  async function history(agentId: string, sessionKey = "main"): Promise<string> {
    const response = await fetch(
      `${localBase}/api/agents/${encodeURIComponent(agentId)}/history?view=full&sessionKey=${sessionKey}`
    );
    expect(response.status).toBe(200);
    return JSON.stringify(await response.json());
  }

  async function durableSetting(base: string, setting?: { enabled: boolean; updatedAt?: string }, suffix = "", origin?: string) {
    const response = await fetch(base + "/api/me/durable-mode" + suffix, {
      method: setting ? "PUT" : "GET",
      headers: { ...(setting && { "content-type": "application/json" }), ...(origin && { Origin: origin }) },
      body: setting ? JSON.stringify(setting) : undefined,
      signal: AbortSignal.timeout(7_000),
    });
    expect(response.status).toBe(200);
    return response.json();
  }

  async function sidebarOrder(base: string, order?: SidebarOrder, localOnly = false) {
    const response = await fetch(base + "/api/me/sidebar-order" + (localOnly ? "?local=1" : ""), {
      ...(order && { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(order) }),
      signal: AbortSignal.timeout(7_000),
    });
    expect(response.status).toBe(200);
    return response.json();
  }

  it("pushes only each linked gateway's raw IDs and keeps exact local IDs on the device", async () => {
    const peer = await startFakeGateway();
    saveGateway({ name: "loc", url: peer.url });
    try {
      const agentIds = ["twin@ams", "pom@loc", "pilot@loc", "local", "pom@ams", "orphan@unlinked"];
      const saved = await sidebarOrder(localBase, { agentIds });
      expect(saved).toEqual({
        agentIds: ["twin@ams", "pom@loc", "pilot@loc", "local", "pom@ams"],
        pinned: [], groups: [],
        updatedAt: expect.any(String),
      });
      expect(await sidebarOrder(remoteBase, undefined, true))
        .toEqual({ agentIds: ["twin", "pom"], pinned: [], groups: [], updatedAt: saved.updatedAt });
      expect(peer.requests.filter(({ method }) => method === "PUT").map(({ url, body }) => [url, JSON.parse(body)]))
        .toEqual([["/api/me/sidebar-order", { agentIds: ["pilot"], pinned: [], groups: [], updatedAt: saved.updatedAt }]]);
      expect(await sidebarOrder(localBase, undefined, true))
        .toEqual({ agentIds: ["pom@loc", "local"], pinned: [], groups: [], updatedAt: saved.updatedAt });
    } finally {
      removeGateway("loc");
      peer.close();
    }
  });

  it("keeps remote agent layout references on rejection and removes them after a forwarded delete", async () => {
    let status = 403;
    const peer = await startFakeGateway((request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.method === "DELETE") {
        response.writeHead(status).end(JSON.stringify({ message: status === 409 ? "Choose a different main agent." : "Forbidden" }));
      } else if (request.url === "/api/agents") response.end(JSON.stringify([{ id: "scout", canDelete: true }]));
      else response.end("{}");
    });
    saveGateway({ name: "trashlink", url: peer.url });
    try {
      const agents = await (await fetch(localBase + "/api/agents")).json();
      expect(agents).toContainEqual(expect.objectContaining({ id: "scout@trashlink", canDelete: true }));
      const layout = {
        agentIds: ["local", "scout@trashlink"], pinned: ["scout@trashlink"],
        groups: [{ id: "work", name: "Work", agentIds: ["local", "scout@trashlink"] }],
      };
      const url = localBase + "/api/agents/scout%40trashlink";
      const denied = await fetch(url, { method: "DELETE", headers: { Origin: "http://localhost:1" } });
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ error: "untrusted_origin" });
      for (const rejected of [403, 409, 200, 404]) {
        status = rejected;
        await sidebarOrder(localBase, layout);
        const response = await fetch(url, { method: "DELETE" });
        expect(response.status).toBe(rejected);
        if (rejected === 409) expect(await response.json()).toMatchObject({ message: "Choose a different main agent." });
        const saved = await sidebarOrder(localBase);
        expect(saved.agentIds).toContain("local");
        if (rejected === 403 || rejected === 409) {
          expect(saved.agentIds).toContain("scout@trashlink");
          expect(saved).toMatchObject({ pinned: layout.pinned, groups: layout.groups });
        } else {
          expect(saved.agentIds).not.toContain("scout@trashlink");
          expect(saved).toMatchObject({ pinned: [], groups: [{ id: "work", name: "Work", agentIds: ["local"] }] });
        }
      }
      expect(peer.requests.filter(({ method }) => method === "DELETE").map(({ url }) => url))
        .toEqual(Array(4).fill("/api/agents/scout"));
    } finally {
      removeGateway("trashlink");
      peer.close();
    }
  }, 15_000);

  it("reconciles a reciprocal peer's unpin and group changes after its push at the same timestamp", async () => {
    const { getLinkedGateways } = await import("./state.js");
    const { SidebarOrderStore } = await import("../durable-mode/sidebar-order-store.js");
    const { sidebarOrderSync } = await import("../durable-mode/sidebar-order-sync.js");
    const offline = await startFakeGateway((_request, response) => response.writeHead(503).end());
    const remoteLinks = createFileRemoteGatewayStore(path.join(tmpDir, "remote", ".yoplai", "remote-gateways.json"));
    remoteLinks.save({ name: "device", url: localBase });
    saveGateway({ name: "offline", url: offline.url });
    try {
      await sidebarOrder(localBase, {
        agentIds: ["local", "pom@ams", "pilot@offline"],
        pinned: ["pom@ams", "local", "pilot@offline"],
        groups: [
          { id: "work", name: "Work", agentIds: ["local", "pom@ams", "pilot@offline"] },
          { id: "removed", name: "Remove me", agentIds: ["twin"] },
          { id: "home", name: "Home", agentIds: [] },
        ],
      });
      expect(await sidebarOrder(remoteBase, undefined, true)).toMatchObject({
        pinned: ["pom"],
        groups: [
          { id: "work", name: "Work", agentIds: ["pom"] },
          { id: "removed", name: "Remove me", agentIds: [] },
          { id: "home", name: "Home", agentIds: [] },
        ],
      });
      const peer = await sidebarOrder(remoteBase, {
        agentIds: ["pom", "twin", "local@device"],
        pinned: ["local@device"],
        groups: [
          { id: "home", name: "Home", agentIds: [] },
          { id: "work", name: "Research", agentIds: ["local@device"] },
          { id: "new", name: "New", agentIds: [] },
        ],
      });
      const before = await sidebarOrder(localBase, undefined, true);
      expect(before.updatedAt).toBe(peer.updatedAt);
      expect(before.pinned).toEqual(["local"]);
      const gateway = getLinkedGateways().find((link) => link.name === "ams")!;
      const store = new SidebarOrderStore(path.join(tmpDir, "local", ".yoplai"));
      await sidebarOrderSync.reconcile(store, { gateway, force: true });
      const merged = await sidebarOrder(localBase);
      expect(merged.updatedAt).toBe(peer.updatedAt);
      expect(merged.pinned).toEqual(["local", "pilot@offline"]);
      expect(merged.groups).toEqual([
        { id: "home", name: "Home", agentIds: [] },
        { id: "work", name: "Research", agentIds: ["local", "pilot@offline"] },
        { id: "new", name: "New", agentIds: [] },
      ]);
    } finally {
      remoteLinks.remove("device");
      removeGateway("offline");
      offline.close();
    }
  }, 12_000);

  it.each([
    { first: "north" as const, day: "2030-07-01" },
    { first: "south" as const, day: "2030-07-02" },
  ])("merges both remote orders when $first responds first", async ({ first, day }) => {
    const updates = {
      north: { agentIds: ["B", "A"], updatedAt: day + "T12:02:00.000Z" },
      south: { agentIds: ["Y", "X"], updatedAt: day + "T12:01:00.000Z" },
    };
    const pending = new Map<string, http.ServerResponse>();
    const peer = (name: keyof typeof updates) => startFakeGateway((request, response) => {
      if (request.method === "GET") pending.set(name, response);
      else response.writeHead(500).end();
    });
    const [north, south] = await Promise.all([peer("north"), peer("south")]);
    saveGateway({ name: "north", url: north.url });
    saveGateway({ name: "south", url: south.url });
    const reply = (name: keyof typeof updates) => {
      pending.get(name)?.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(updates[name]));
    };
    const readDevice = async () => {
      const response = await fetch(localBase + "/api/me/sidebar-order", { headers: { Origin: "https://example.test" } });
      expect(response.status).toBe(200);
      return response.json();
    };
    try {
      const updatedAt = day + "T12:00:00.000Z";
      const deviceOrder = ["A@north", "local", "X@south", "B@north", "twin", "Y@south"];
      expect(await sidebarOrder(localBase, { agentIds: deviceOrder, updatedAt })).toMatchObject({ updatedAt });
      const reconcile = sidebarOrder(localBase);
      await vi.waitFor(() => expect([...pending.keys()].sort()).toEqual(["north", "south"]));
      reply(first);
      const intermediate = first === "north"
        ? ["B@north", "local", "X@south", "A@north", "twin", "Y@south"]
        : ["A@north", "local", "Y@south", "B@north", "twin", "X@south"];
      await vi.waitFor(async () => expect((await readDevice()).agentIds.filter((id: string) => deviceOrder.includes(id))).toEqual(intermediate));
      reply(first === "north" ? "south" : "north");
      const result = await reconcile;
      const merged = ["B@north", "local", "Y@south", "A@north", "twin", "X@south"];
      expect(result.agentIds.filter((id: string) => merged.includes(id))).toEqual(merged);
      expect(result.updatedAt).toBe(updatedAt);
      await sidebarOrder(localBase);
      for (const peer of [north, south]) {
        expect(peer.requests.map(({ method, url }) => [method, url])).toEqual([["GET", "/api/me/sidebar-order?local=1"]]);
      }
    } finally {
      removeGateway("north");
      removeGateway("south");
      north.close();
      south.close();
    }
  }, 10_000);

  it.each([
    { replacementRead: true, day: "2030-07-03" },
    { replacementRead: false, day: "2030-07-04" },
  ])("ignores a retired link's late reply (replacement read started: $replacementRead)", async ({ replacementRead, day }) => {
    let pending: http.ServerResponse | undefined;
    const oldPeer = await startFakeGateway((_request, response) => { pending = response; });
    const newPeer = await startFakeGateway((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        agentIds: ["C", "B", "A"], updatedAt: day + "T12:02:00.000Z",
      }));
    });
    saveGateway({ name: "studio", url: oldPeer.url });
    try {
      const original = await sidebarOrder(localBase, {
        agentIds: ["A@studio", "local", "B@studio", "C@studio"], updatedAt: day + "T12:00:00.000Z",
      });
      const oldRead = sidebarOrder(localBase);
      await vi.waitFor(() => expect(pending).toBeDefined());
      saveGateway({ name: "studio", url: newPeer.url });
      const latest = replacementRead ? await sidebarOrder(localBase) : original;
      if (replacementRead) {
        const mixedIds = latest.agentIds.filter((id: string) => id.endsWith("@studio") || id === "local");
        expect(mixedIds).toEqual(["C@studio", "local", "B@studio", "A@studio"]);
      }
      pending?.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        agentIds: ["B", "A", "C"], updatedAt: day + "T12:01:00.000Z",
      }));
      await oldRead;
      const current = await fetch(localBase + "/api/me/sidebar-order", { headers: { Origin: "https://example.test" } });
      expect(current.status).toBe(200);
      expect(await current.json()).toEqual(latest);
    } finally {
      removeGateway("studio");
      oldPeer.close();
      newPeer.close();
    }
  });

  it("keeps a saved sidebar order when a linked gateway stalls", async () => {
    const stalled = await startFakeGateway((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write("{");
    });
    saveGateway({ name: "stalled", url: stalled.url });
    try {
      const start = performance.now();
      const saved = await sidebarOrder(localBase, { agentIds: ["local", "pilot@stalled", "twin"] });
      expect(performance.now() - start).toBeLessThan(5_000);
      expect(stalled.requests.filter(({ url }) => url === "/api/me/sidebar-order").map(({ method }) => method)).toEqual(["PUT"]);
      expect(saved.agentIds.filter((id: string) => ["local", "pilot@stalled", "twin"].includes(id)))
        .toEqual(["local", "pilot@stalled", "twin"]);
      expect(await sidebarOrder(localBase)).toEqual(saved);
      expect(performance.now() - start).toBeLessThan(8_000);
    } finally {
      removeGateway("stalled");
      stalled.close();
    }
  }, 12_000);

  it("keeps conflicting Durable settings when the timestamps are both missing or equal", async () => {
    await fs.writeFile(path.join(tmpDir, "local", ".yoplai", "durable-mode.json"), '{"enabled":true}');
    await fs.writeFile(path.join(tmpDir, "remote", ".yoplai", "durable-mode.json"), '{"enabled":false}');
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-06-01T11:00:00.000Z"));
    try {
      expect(await durableSetting(localBase)).toEqual({ enabled: true });
      expect(await durableSetting(remoteBase, undefined, "?local=1")).toEqual({ enabled: false });

      await durableSetting(localBase, { enabled: true, updatedAt: "2030-06-01T11:00:00.000Z" });
      await durableSetting(remoteBase, { enabled: false, updatedAt: "2030-06-01T11:00:00.000Z" });
      vi.setSystemTime(new Date("2030-06-01T11:01:00.000Z"));
      expect(await durableSetting(localBase)).toEqual({ enabled: true, updatedAt: "2030-06-01T11:00:00.000Z" });
      expect(await durableSetting(remoteBase, undefined, "?local=1")).toEqual({ enabled: false, updatedAt: "2030-06-01T11:00:00.000Z" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("pushes the device's Durable mode toggle to a linked single-user gateway", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-06-01T12:00:00.000Z"));
    try {
      expect(await durableSetting(localBase, { enabled: true })).toEqual({ enabled: true, updatedAt: "2030-06-01T12:00:00.000Z" });
      expect(await durableSetting(remoteBase, undefined, "?local=1")).toEqual({ enabled: true, updatedAt: "2030-06-01T12:00:00.000Z" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconciles the newest Durable mode change in either direction", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-06-01T13:00:00.000Z"));
    try {
      await durableSetting(localBase, { enabled: true, updatedAt: "2030-06-01T12:01:00.000Z" });
      await durableSetting(remoteBase, { enabled: false, updatedAt: "2030-06-01T12:02:00.000Z" });
      expect(await durableSetting(localBase)).toEqual({ enabled: false, updatedAt: "2030-06-01T12:02:00.000Z" });

      await durableSetting(localBase, { enabled: true, updatedAt: "2030-06-01T12:03:00.000Z" });
      expect(await durableSetting(localBase, { enabled: false, updatedAt: "2030-06-01T12:02:00.000Z" }))
        .toEqual({ enabled: true, updatedAt: "2030-06-01T12:03:00.000Z" });
      vi.setSystemTime(new Date("2030-06-01T13:01:00.000Z"));
      expect(await durableSetting(localBase)).toEqual({ enabled: true, updatedAt: "2030-06-01T12:03:00.000Z" });
      expect(await durableSetting(remoteBase, undefined, "?local=1")).toEqual({ enabled: true, updatedAt: "2030-06-01T12:03:00.000Z" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not contact a downstream gateway for peer reads, copied settings, or untrusted requests", async () => {
    const downstream = await startFakeGateway();
    saveGateway({ name: "downstream", url: downstream.url });
    try {
      const copied = { enabled: true, updatedAt: "2030-06-01T15:00:00.000Z" };
      expect(await durableSetting(localBase, copied)).toEqual(copied);
      expect(await durableSetting(localBase, undefined, "?local=1")).toEqual(copied);
      const externalOrigin = "https://example.test";
      expect(await durableSetting(localBase, undefined, "", externalOrigin)).toEqual(copied);
      expect(await durableSetting(localBase, { enabled: false }, "", externalOrigin))
        .toEqual({ enabled: false, updatedAt: expect.any(String) });
      expect(downstream.requests).toHaveLength(0);
    } finally {
      removeGateway("downstream");
      downstream.close();
    }
  });

  it("reports a linked gateway whose Durable mode response body stalls", async () => {
    const stalled = await startFakeGateway((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write("{");
    });
    saveGateway({ name: "stalled", url: stalled.url });
    try {
      const start = performance.now();
      expect(await durableSetting(localBase, { enabled: true })).toEqual({
        enabled: true, updatedAt: expect.any(String), unsynced: ["stalled"],
      });
      expect(performance.now() - start).toBeLessThan(5_000);
      expect(stalled.requests.map(({ method }) => method)).toEqual(["PUT"]);
      expect(await durableSetting(localBase, undefined, "", "https://example.test"))
        .toEqual({ enabled: true, updatedAt: expect.any(String) });
    } finally {
      removeGateway("stalled");
      stalled.close();
    }
  }, 10_000);

  it("picks up remote Durable mode changes after the one-minute reconcile throttle", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-06-01T14:00:00.000Z"));
    try {
      await durableSetting(localBase, { enabled: true, updatedAt: "2030-06-01T13:59:00.000Z" });
      expect(await durableSetting(localBase)).toEqual({ enabled: true, updatedAt: "2030-06-01T13:59:00.000Z" });
      await durableSetting(remoteBase, { enabled: false, updatedAt: "2030-06-01T14:00:01.000Z" });
      vi.setSystemTime(new Date("2030-06-01T14:00:59.000Z"));
      expect(await durableSetting(localBase)).toEqual({ enabled: true, updatedAt: "2030-06-01T13:59:00.000Z" });
      vi.setSystemTime(new Date("2030-06-01T14:01:00.000Z"));
      expect(await durableSetting(localBase)).toEqual({ enabled: false, updatedAt: "2030-06-01T14:00:01.000Z" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a failed Durable mode push while a newer reconcile is pending", async () => {
    let pendingPush: http.ServerResponse | undefined;
    let pendingRead: http.ServerResponse | undefined;
    const remote = await startFakeGateway((request, response) => {
      if (request.method === "PUT") pendingPush = response;
      if (request.method === "GET") pendingRead = response;
    });
    saveGateway({ name: "overlap", url: remote.url });
    try {
      const push = durableSetting(localBase, { enabled: false });
      await vi.waitFor(() => expect(pendingPush).toBeDefined());
      const reconcile = durableSetting(localBase);
      await vi.waitFor(() => expect(pendingRead).toBeDefined());

      pendingPush?.writeHead(503).end();
      const saved = await push;
      pendingRead?.writeHead(503).end();
      expect(await reconcile).toMatchObject({ enabled: false, unsynced: ["overlap"] });
      expect(saved).toMatchObject({ enabled: false, unsynced: ["overlap"] });
    } finally {
      removeGateway("overlap");
      remote.close();
    }
  });

  it("lists remote agents with a suffix and a gateway field", async () => {
    const agents = (await (await fetch(`${localBase}/api/agents`)).json()) as Array<{ id: string; gateway?: string }>;
    expect(agents.map((agent) => agent.id).sort()).toEqual(["local", "pom@ams", "pom@loc", "twin", "twin@ams"]);
    expect(agents.find((agent) => agent.id === "pom@ams")?.gateway).toBe("ams");
    expect(agents.find((agent) => agent.id === "local")?.gateway).toBeUndefined();
    const { statuses } = (await (await fetch(`${localBase}/api/agents/status`)).json()) as {
      statuses: Record<string, string>;
    };
    expect(Object.keys(statuses).sort()).toEqual(["local", "pom@ams", "pom@loc", "twin", "twin@ams"]);
  });

  it("returns the stream events and the answer of the remote gateway", async () => {
    const events = await chat(localBase, "pom@ams", "hello");
    expect(events.find((event) => event.type === "text")?.data).toBe("remote answers pom: hello");
    expect(events.some((event) => event.type === "done")).toBe(true);
  });

  it("loads the history and the session list of a remote chat", async () => {
    await chat(localBase, "pom@ams", "remember this", "history-key");
    expect(await history("pom@ams", "history-key")).toContain("remote answers pom: remember this");
    const { items } = (await (await fetch(`${localBase}/api/agents/sessions`)).json()) as {
      items: Array<{ agentId: string }>;
    };
    expect(items.map((item) => item.agentId)).toContain("pom@ams");
  });

  it("keeps two agents with the same id on the two gateways apart", async () => {
    await chat(localBase, "twin", "one", "twin-key");
    await chat(localBase, "twin@ams", "two", "twin-key");
    const localHistory = await history("twin", "twin-key");
    const remoteHistory = await history("twin@ams", "twin-key");
    expect(localHistory).toContain("local answers twin: one");
    expect(localHistory).not.toContain("remote answers");
    expect(remoteHistory).toContain("remote answers twin: two");
    expect(remoteHistory).not.toContain("local answers");
  });

  it("keeps local agents and the lists working while a remote gateway is offline", async () => {
    saveGateway({ name: "dead", url: "http://127.0.0.1:1" });
    try {
      const agents = (await (await fetch(`${localBase}/api/agents`)).json()) as Array<{ id: string }>;
      expect(agents.map((agent) => agent.id)).toContain("local");
      expect(agents.map((agent) => agent.id)).toContain("pom@ams");
      expect(agents.some((agent) => agent.id.endsWith("@dead"))).toBe(false);
      const events = await chat(localBase, "local", "still here");
      expect(events.find((event) => event.type === "text")?.data).toBe("local answers local: still here");
    } finally {
      removeGateway("dead");
    }
  });

  it("uploads to the remote gateway and downloads from it", async () => {
    const form = new FormData();
    form.set("file", new File(["remote file body"], "note.txt", { type: "text/plain" }));
    const upload = await fetch(`${localBase}/api/media/upload?agentId=pom%40ams`, { method: "POST", body: form });
    expect(upload.status).toBe(200);
    const uploaded = (await upload.json()) as { filename: string };
    const fileId = uploaded.filename.replace(/\.txt$/, "");
    const direct = await fetch(`${remoteBase}/api/media/download/${fileId}`);
    expect(await direct.text()).toBe("remote file body");
    const viaLocal = await fetch(`${localBase}/api/media/download/${fileId}`);
    expect(viaLocal.status).toBe(200);
    expect(await viaLocal.text()).toBe("remote file body");
  });

  it("serves an image uploaded through the relay as an <img> source, again on a later load", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const form = new FormData();
    form.set("file", new File([png], "tile.png", { type: "image/png" }));
    const upload = await fetch(`${localBase}/api/media/upload?agentId=pom%40ams`, { method: "POST", body: form });
    expect(upload.status).toBe(200);
    const fileId = ((await upload.json()) as { filename: string }).filename.replace(/\.png$/, "");
    for (const load of ["first", "after reload"]) {
      const response = await fetch(`${localBase}/api/media/download/${fileId}`);
      expect(response.status, load).toBe(200);
      expect(response.headers.get("content-type"), load).toBe("image/png");
      expect(Buffer.from(await response.arrayBuffer()).equals(png), load).toBe(true);
    }
  });

  it("sends an uploaded image in a linked chat, reloads the feed, and downloads by the id on that message", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const stored = new Map<string, Buffer>();
    const sent: Array<{ text: string; attachments: Array<{ path: string; mimeType: string; filename: string }> }> = [];
    const peer = await startFakeGateway((req, res, recorded) => {
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && req.url?.startsWith("/api/media/upload")) {
        const id = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";
        stored.set(id, png);
        res.end(JSON.stringify({ filename: `${id}.png`, path: `/inbound/${id}.png`, mimeType: "image/png" }));
      } else if (req.url?.startsWith("/api/agents/pom/feed")) {
        res.end(JSON.stringify({ items: sent.map((m, i) => ({
          id: `u${i}`, role: "user", text: m.text,
          attachments: m.attachments.map((a) => ({
            filename: a.filename, mimeType: a.mimeType, fileId: a.path.split("/").pop()!.replace(/\.[^.]+$/, ""),
          })),
        })) }));
      } else if (req.url?.startsWith("/api/media/download/")) {
        const body = stored.get(req.url.split("/").pop()!);
        if (!body) { res.statusCode = 404; res.end("{}"); return; }
        res.setHeader("content-type", "image/png");
        res.end(body);
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
      void recorded;
    });
    saveGateway({ name: "pic", url: peer.url });
    try {
      const form = new FormData();
      form.set("file", new File([png], "tile.png", { type: "image/png" }));
      const upload = await fetch(`${localBase}/api/media/upload?agentId=pom%40pic`, { method: "POST", body: form });
      expect(upload.status).toBe(200);
      const uploaded = (await upload.json()) as { path: string; mimeType: string; filename: string };
      const ws = new WebSocket(`${localBase.replace("http", "ws")}/ws`);
      await new Promise<void>((resolve) => ws.once("open", () => resolve()));
      ws.send(JSON.stringify({
        type: "send", agentId: "pom@pic", sessionKey: "pic-key", message: "Attached file(s).",
        attachments: [{ path: uploaded.path, mimeType: uploaded.mimeType, filename: "tile.png" }],
      }));
      await waitFor(() => peer.socketMessages.some((m) => m.type === "send"));
      const forwarded = peer.socketMessages.find((m) => m.type === "send") as unknown as {
        message: string; attachments: typeof sent[number]["attachments"];
      };
      sent.push({ text: forwarded.message, attachments: forwarded.attachments });
      ws.close();
      for (const load of ["first", "after reload"]) {
        const feed = await (await fetch(localBase + "/api/agents/pom%40pic/feed")).json();
        const attachment = feed.items[0].attachments[0];
        expect(attachment.filename, load).toBe("tile.png");
        const response = await fetch(`${localBase}/api/media/download/${attachment.fileId}`);
        expect(response.status, load).toBe(200);
        expect(Buffer.from(await response.arrayBuffer()).equals(png), load).toBe(true);
      }
    } finally {
      removeGateway("pic");
      peer.close();
    }
  });

  it("sends history_updated with the suffix to a subscriber of a remote chat", async () => {
    const ws = new WebSocket(`${localBase.replace("http", "ws")}/ws`);
    const updated = new Promise<WsEvent>((resolve) => {
      ws.on("message", (raw) => {
        const event = JSON.parse(raw.toString()) as WsEvent;
        if (event.type === "history_updated") resolve(event);
      });
    });
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));
    ws.send(JSON.stringify({ type: "subscribe", agentId: "pom@ams", sessionKey: "sub-key" }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    await chat(localBase, "pom@ams", "ping", "sub-key");
    expect((await updated).agentId).toBe("pom@ams");
    ws.close();
  });

  it("closes the page socket when the remote socket closes during a run", async () => {
    const flaky = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    flaky.on("connection", (socket) => socket.on("message", () => socket.close()));
    await new Promise<void>((resolve) => flaky.once("listening", () => resolve()));
    saveGateway({ name: "flaky", url: `http://127.0.0.1:${(flaky.address() as AddressInfo).port}` });
    try {
      const ws = new WebSocket(`${localBase.replace("http", "ws")}/ws`);
      const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
      await new Promise<void>((resolve) => ws.once("open", () => resolve()));
      ws.send(JSON.stringify({ type: "send", agentId: "x@flaky", sessionKey: "main", message: "hi" }));
      await closed;
    } finally {
      removeGateway("flaky");
      flaky.close();
    }
  });


  function openPage(base: string, origin?: string, headers?: Record<string, string>): Promise<WebSocket> {
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws`, { ...(origin ? { origin } : {}), headers });
    return new Promise((resolve, reject) => {
      ws.once("open", () => resolve(ws));
      ws.once("error", reject);
    });
  }

  async function withFakeGateway<T>(
    name: string,
    handler: Parameters<typeof startFakeGateway>[0],
    run: (fake: Awaited<ReturnType<typeof startFakeGateway>>) => Promise<T>,
    token?: string
  ): Promise<T> {
    const fake = await startFakeGateway(handler);
    saveGateway({ name, url: fake.url, ...(token ? { token } : {}) });
    try {
      return await run(fake);
    } finally {
      removeGateway(name);
      fake.close();
    }
  }

  it("forwards a gateway-issued token for a thread message and preserves other message bodies", async () => {
    await withFakeGateway("thread-peer", undefined, async (fake) => {
      const { getDeviceTurns } = await import("./device-turns.js");
      const url = `${localBase}/api/agents/pom%40thread-peer/messages`;
      const send = async (body: string) => {
        const response = await fetch(url, {
          method: "POST", headers: { "content-type": "application/json" }, body,
        });
        expect(response.status).toBe(200);
      };
      await send(JSON.stringify({ sessionId: "thread:x", message: "Check the orchard", deviceTurnToken: "page-supplied" }));
      const forwarded = fake.requests[0];
      expect(forwarded?.url).toBe("/api/agents/pom/messages");
      const body = JSON.parse(forwarded.body);
      expect(body).toMatchObject({ sessionId: "thread:x", message: "Check the orchard", deviceTurnToken: expect.any(String) });
      expect(body.deviceTurnToken).not.toBe("page-supplied");
      expect(getDeviceTurns().find(body.deviceTurnToken)).toMatchObject({
        gateway: "thread-peer", agentId: "pom", chat: "session:thread:x", page: undefined,
      });

      for (const raw of ['{ "message": "Check Main" }', '{ "sessionId": "thread:x", "message": "/stop" }']) {
        await send(raw);
        expect(fake.requests.at(-1)?.body).toBe(raw);
      }
    });
  });

  it("refuses an oversized linked message before forwarding any request", async () => {
    await withFakeGateway("thread-peer", undefined, async (fake) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode('{"sessionId":"thread:x","message":"'));
          const chunk = new Uint8Array(1024 * 1024).fill(97);
          for (let i = 0; i < 26; i++) controller.enqueue(chunk);
          controller.enqueue(encoder.encode('"}'));
          controller.close();
        },
      });
      const response = await fetch(`${localBase}/api/agents/pom%40thread-peer/messages`, {
        method: "POST", headers: { "content-type": "application/json" }, body, duplex: "half",
      } as RequestInit);
      expect(response.status).toBe(413);
      expect(fake.requests).toEqual([]);
    });
  });

  const fileViewPath = "/api/agents/pom%40file/sessions/chat-one/mcp-apps/call-one/view";
  const fileDataPath = "/api/agents/pom/sessions/chat-one/mcp-apps/call-one/data";
  const fileResult = {
    content: [{ type: "text", text: "File sent to user" }],
    structuredContent: { uri: "yoplai-file://example", filename: "report.html", mimeType: "text/html", size: 24 },
  };

  const sentFileId = "fb76b434-7ed5-4c89-afdf-706d690f23aa";
  const sentFileBytes = "<h1>Harbor report</h1>";
  const sentFileRecord = {
    server: "yoplai", tool: "send_file", args: {},
    result: { structuredContent: {
      uri: `yoplai-file://${sentFileId}`, filename: "harbor.html", mimeType: "text/html", size: 22,
    } },
  };

  it.each(["call-one", "script-1%2F1"])("opens linked sent file %s on the local apps listener", async (callId) => {
    const remotePath = `/api/agents/harbor/sessions/chat-one/mcp-apps/${callId}`;
    const remoteOpen: Array<{ origin: string | null; status: number; body: unknown }> = [];
    await withFakeGateway("file", (req, res) => {
      if (req.url === `/api/media/download/${sentFileId}` && req.headers.authorization === "Bearer fixture-link") {
        res.setHeader("content-type", "application/octet-stream");
        res.end(sentFileBytes);
      } else if (req.url === remotePath + "/data") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(sentFileRecord));
      } else if (req.url === remotePath + "/open") {
        const trusted = req.headers.origin === "https://chat.remote.example";
        const body = trusted ? { url: "https://apps.remote.example/open/example" } : { error: "untrusted_origin" };
        res.statusCode = trusted ? 200 : 403;
        remoteOpen.push({ origin: req.headers.origin ?? null, status: res.statusCode, body });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(body));
      } else {
        res.statusCode = 404;
        res.end();
      }
    }, async () => {
      const response = await fetch(localBase + `/api/agents/harbor%40file/sessions/chat-one/mcp-apps/${callId}/open`, {
        method: "POST", headers: { Origin: "http://localhost:3000" },
      });
      const issued = await response.json();
      expect(response.status, `Remote /open: ${JSON.stringify(remoteOpen)}`).toBe(200);
      const url = new URL(issued.url);
      expect(url.origin).toBe(`http://127.0.0.1:${localAppsPort}`);
      expect(url.pathname).toMatch(/^\/open\/[0-9a-f]{64}$/);
      const opened = await fetch(url);
      expect(opened.status).toBe(200);
      expect(opened.headers.get("content-type")).toBe("text/html");
      expect(opened.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
      expect(await opened.text()).toBe(sentFileBytes);
      expect(remoteOpen).toEqual([]);
    }, "fixture-link");
  });

  it("rejects untrusted origins locally for opening a linked file", async () => {
    await withFakeGateway("file", (req, res) => {
      if (req.url?.endsWith("/data")) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(sentFileRecord));
      } else {
        res.statusCode = 404;
        res.end();
      }
    }, async (fake) => {
      for (const origin of ["https://untrusted.example", "http://localhost:9876"]) {
        const response = await fetch(localBase + "/api/agents/harbor%40file/sessions/chat-one/mcp-apps/call-one/open", {
          method: "POST", headers: { Origin: origin },
        });
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: "untrusted_origin" });
      }
      expect(fake.requests.map(({ url }) => url)).toEqual(["/api/agents/harbor/sessions/chat-one/mcp-apps/call-one/data"]);
    });
  });

  it.each([
    ["a non-file record", 200, { server: "boards", tool: "create_board", result: {} }],
    ["missing data", 404, { error: "record_not_found" }],
  ])("forwards the original open when the linked gateway returns %s", async (_name, dataStatus, data) => {
    const remotePath = "/api/agents/harbor/sessions/chat-one/mcp-apps/call-one";
    await withFakeGateway("file", (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === remotePath + "/data") {
        res.statusCode = dataStatus;
        res.end(JSON.stringify(data));
      } else {
        res.statusCode = 404;
        res.end('{"error":"cannot_open"}');
      }
    }, async () => {
      const response = await fetch(localBase + "/api/agents/harbor%40file/sessions/chat-one/mcp-apps/call-one/open", {
        method: "POST", headers: { Origin: "http://localhost:3000" },
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "cannot_open" });
    });
  });

  it.each(["view", "open"])("refuses a malformed linked %s session path without contacting the remote", async (operation) => {
    await withFakeGateway("file", undefined, async (fake) => {
      const response = await fetch(localBase + `/api/agents/harbor%40file/sessions/invalid%ZZ/mcp-apps/call-one/${operation}`, {
        method: "POST", headers: { Origin: "http://localhost:3000" },
      });
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ error: "gateway_offline", gateway: "file" });
      expect(fake.requests).toEqual([]);
    });
  });

  it("issues a local sandbox ticket for a linked gateway's sent file", async () => {
    await withFakeGateway("file", (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && req.url === fileDataPath) {
        res.end(JSON.stringify({ server: "yoplai", tool: "send_file", args: {}, result: fileResult }));
      } else {
        res.statusCode = 403;
        res.end(JSON.stringify({ error: "untrusted_origin" }));
      }
    }, async (fake) => {
      const response = await fetch(localBase + fileViewPath, { method: "POST", headers: { Origin: "http://localhost:3000" } });
      expect(response.status).toBe(200);
      const view = await response.json();
      const appsOrigin = `http://127.0.0.1:${localAppsPort}`;
      expect(view).toMatchObject({
        available: true, appsOrigin, server: "yoplai", toolName: "send_file", args: {}, result: fileResult, prefersBorder: true,
      });
      const sandbox = new URL(view.sandboxUrl);
      expect(sandbox.origin).toBe(appsOrigin);
      expect(sandbox.pathname).toMatch(/^\/sandbox\/[0-9a-f]{64}$/);
      expect((await fetch(sandbox)).status).toBe(200);
      const content = await fetch(new URL(sandbox.pathname.replace("/sandbox/", "/content/"), sandbox));
      expect(content.headers.get("content-security-policy")).toContain("frame-ancestors http://localhost:3000 " + appsOrigin);
      expect(content.headers.get("content-security-policy")).toContain("https://cdn.jsdelivr.net");
      expect(await content.text()).toContain("<title>File viewer</title>");
      expect(fake.requests.map(({ method, url, headers }) => [method, url, headers.origin])).toEqual([["POST", fileDataPath, undefined]]);
    });
  });

  it("issues a local sandbox ticket for a linked gateway's nested sent file", async () => {
    const viewPath = "/api/agents/pom%40file/sessions/chat-one/mcp-apps/script-1%2F1/view";
    const dataPath = "/api/agents/pom/sessions/chat-one/mcp-apps/script-1%2F1/data";
    await withFakeGateway("file", (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && req.url === dataPath) {
        res.end(JSON.stringify({ server: "yoplai", tool: "send_file", args: {}, result: fileResult }));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    }, async (fake) => {
      const response = await fetch(localBase + viewPath, { method: "POST", headers: { Origin: "http://localhost:3000" } });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ available: true, server: "yoplai" });
      expect(fake.requests.map(({ method, url }) => [method, url])).toEqual([["POST", dataPath]]);
    });
  });

  it("reads a linked gateway's nested sent file through RPC", async () => {
    const remotePath = "/api/agents/pom/sessions/chat-one/mcp-apps/script-1%2F1/rpc";
    const uri = "yoplai-file://example";
    const request = { jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri } };
    const result = { contents: [{ uri, mimeType: "text/html", text: "<h1>Nested report</h1>" }] };
    await withFakeGateway("file", (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && req.url === remotePath) {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    }, async (fake) => {
      const response = await fetch(localBase + "/api/agents/pom%40file/sessions/chat-one/mcp-apps/script-1%2F1/rpc", {
        method: "POST", headers: { Origin: "http://localhost:3000", "content-type": "application/json" },
        body: JSON.stringify(request),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, result });
      expect(fake.requests.map(({ method, url, body }) => [method, url, JSON.parse(body)])).toEqual([
        ["POST", remotePath, request],
      ]);
    });
  });

  it("rejects untrusted origins locally for a linked file view", async () => {
    await withFakeGateway("file", (_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ server: "yoplai", tool: "send_file", args: {}, result: fileResult }));
    }, async (fake) => {
      for (const origin of ["http://localhost:9876", "https://untrusted.example"]) {
        const response = await fetch(localBase + fileViewPath, { method: "POST", headers: { Origin: origin } });
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: "untrusted_origin" });
      }
      expect(fake.requests.map(({ url, headers }) => [url, headers.origin])).toEqual([[fileDataPath, undefined]]);
    });
  });

  it.each([
    ["a non-file result", { server: "yoplai", tool: "dashboard_link", resourceUri: "ui://yoplai/dashboard", args: {}, result: { structuredContent: { uri: "ui://dashboard/example" } } }],
    ["an older gateway without server identity", { args: {}, result: fileResult }],
    ["a file-shaped result from another server", { server: "example", tool: "send_file", args: {}, result: fileResult }],
  ])("relays the original view for %s", async (_name, data) => {
    const remoteError = { error: "untrusted_origin" };
    await withFakeGateway("file", (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === fileDataPath) res.end(JSON.stringify(data));
      else {
        res.statusCode = 403;
        res.end(JSON.stringify(remoteError));
      }
    }, async (fake) => {
      const response = await fetch(localBase + fileViewPath, { method: "POST", headers: { Origin: "http://localhost:3000" } });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(remoteError);
      expect(fake.requests.map(({ method, url, headers }) => [method, url, headers.origin])).toEqual([
        ["POST", fileDataPath, undefined],
        ["POST", "/api/agents/pom/sessions/chat-one/mcp-apps/call-one/view", undefined],
      ]);
    });
  });

  it.each(["view", "open"])("falls back to the remote %s when stored data stops streaming", async (operation) => {
    await withFakeGateway("file", (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === fileDataPath) res.write('{"server":');
      else {
        res.statusCode = 403;
        res.end('{"error":"untrusted_origin"}');
      }
    }, async (fake) => {
      const pending = fetch(localBase + fileViewPath.replace(/view$/, operation), {
        method: "POST", headers: { Origin: "http://localhost:3000" }, signal: AbortSignal.timeout(6000),
      });
      await waitFor(() => fake.requests.length === 1);
      expect((await fetch(localBase + "/health")).status).toBe(200);
      const response = await pending;
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "untrusted_origin" });
    });
  }, 7000);

  const linkedAppPath = "/api/agents/example%40widgets/sessions/chat-one/mcp-apps/call-one";
  const remoteAppPath = "/api/agents/example/sessions/chat-one/mcp-apps/call-one";
  const widgetData = {
    server: "example", tool: "show_board", resourceUri: "ui://example/board",
    args: { board: 1 }, result: { content: [{ type: "text", text: "Board created" }] },
  };

  it("serves a linked MCP app from the local apps origin with its declared content policy", async () => {
    const html = "<!doctype html><title>Example board</title>";
    await withFakeGateway("widgets", (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === remoteAppPath + "/data") res.end(JSON.stringify(widgetData));
      else if (req.url === remoteAppPath + "/rpc") res.end(JSON.stringify({
        jsonrpc: "2.0", id: 1, result: { contents: [{
          uri: "ui://example/board", mimeType: "text/html;profile=mcp-app", text: html,
          _meta: { ui: { csp: { connectDomains: ["https://board.example"] }, prefersBorder: true } },
        }] },
      }));
      else {
        res.statusCode = 403;
        res.end('{"error":"untrusted_origin"}');
      }
    }, async (fake) => {
      const response = await fetch(localBase + linkedAppPath + "/view", {
        method: "POST", headers: { Origin: "http://localhost:3000" },
      });
      expect(response.status).toBe(200);
      const view = await response.json();
      const appsOrigin = `http://127.0.0.1:${localAppsPort}`;
      expect(view).toMatchObject({
        available: true, appsOrigin, server: "example", toolName: "show_board", args: { board: 1 },
        result: { content: [{ type: "text", text: "Board created" }] },
        csp: { connectDomains: ["https://board.example"] }, prefersBorder: true,
      });
      const sandboxUrl = new URL(view.sandboxUrl);
      expect(sandboxUrl.origin).toBe(appsOrigin);
      expect(sandboxUrl.pathname).toMatch(/^\/sandbox\/[0-9a-f]{64}$/);
      const sandbox = await fetch(sandboxUrl);
      expect(sandbox.status).toBe(200);
      const sandboxPolicy = sandbox.headers.get("content-security-policy");
      expect(sandboxPolicy).toContain("frame-ancestors http://localhost:3000");
      expect(sandboxPolicy).not.toContain("https://board.example");
      const content = await fetch(new URL(sandboxUrl.pathname.replace("/sandbox/", "/content/"), sandboxUrl));
      expect(content.status).toBe(200);
      expect(content.headers.get("content-security-policy")).toContain("connect-src https://board.example");
      expect(await content.text()).toBe(html);
      expect(fake.requests.map(({ method, url, headers }) => [method, url, headers.origin])).toEqual([
        ["POST", remoteAppPath + "/data", undefined],
        ["POST", remoteAppPath + "/rpc", undefined],
      ]);
      expect(fake.requests[1].headers["content-type"]).toBe("application/json");
      expect(JSON.parse(fake.requests[1].body)).toEqual({
        jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "ui://example/board" },
      });
    });
  });

  it.each([
    ["the upstream reason", { error: { code: -32000, message: "Read failed", data: { reason: "not_connected" } } }, "not_connected"],
    ["a generic upstream reason", { error: { code: -32000, message: "Read failed" } }, "upstream"],
    ["an invalid resource reason", { result: { contents: [{ mimeType: "text/html", text: "<h1>Board</h1>" }] } }, "invalid_resource"],
  ])("returns %s for an unavailable linked MCP app", async (_name, rpc, reason) => {
    await withFakeGateway("widgets", (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === remoteAppPath + "/data") res.end(JSON.stringify(widgetData));
      else res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, ...rpc }));
    }, async (fake) => {
      const response = await fetch(localBase + linkedAppPath + "/view", {
        method: "POST", headers: { Origin: "http://localhost:3000" },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ available: false, reason });
      expect(fake.requests.map(({ url }) => url)).toEqual([remoteAppPath + "/data", remoteAppPath + "/rpc"]);
    });
  });

  it("rejects untrusted chat origins before reading the linked MCP resource", async () => {
    await withFakeGateway("widgets", (_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(widgetData));
    }, async (fake) => {
      for (const origin of ["https://untrusted.example", "http://localhost:9876"]) {
        const response = await fetch(localBase + linkedAppPath + "/view", {
          method: "POST", headers: { Origin: origin },
        });
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: "untrusted_origin" });
      }
      expect(fake.requests.map(({ url }) => url)).toEqual([remoteAppPath + "/data"]);
    });
  });

  it.each([
    ["an older linked gateway", { server: "example", tool: "show_board", args: {}, result: {} }, ["/data", "/view"]],
    ["a disconnected resource read", widgetData, ["/data", "/rpc", "/view"]],
  ])("forwards the original view after %s", async (_name, data, operations) => {
    await withFakeGateway("widgets", (req, res) => {
      if (req.url === remoteAppPath + "/rpc") {
        req.socket.destroy();
        return;
      }
      res.setHeader("content-type", "application/json");
      if (req.url === remoteAppPath + "/data") res.end(JSON.stringify(data));
      else {
        res.statusCode = 403;
        res.end('{"error":"untrusted_origin"}');
      }
    }, async (fake) => {
      const response = await fetch(localBase + linkedAppPath + "/view", {
        method: "POST", headers: { Origin: "http://localhost:3000" },
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "untrusted_origin" });
      expect(fake.requests.map(({ url }) => url)).toEqual(operations.map((operation) => remoteAppPath + operation));
    });
  });

  it("forwards a linked MCP app's model context to the same remote session", async () => {
    const update = JSON.stringify({
      jsonrpc: "2.0", id: "edit", method: "ui/update-model-context",
      params: { content: [{ type: "text", text: "Added a node to the board" }] },
    });
    await withFakeGateway("widgets", (_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end('{"jsonrpc":"2.0","id":"edit","result":{}}');
    }, async (fake) => {
      const response = await fetch(localBase + linkedAppPath + "/rpc", {
        method: "POST", headers: { Origin: "http://localhost:3000", "content-type": "application/json" }, body: update,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ jsonrpc: "2.0", id: "edit", result: {} });
      expect(fake.requests.map(({ method, url, body }) => [method, url, body])).toEqual([
        ["POST", remoteAppPath + "/rpc", update],
      ]);
    });
  });

  it("refuses to relay for a page of another site and relays for a loopback page", async () => {
    const list = async (origin?: string) =>
      ((await (await fetch(`${localBase}/api/agents`, { headers: origin ? { origin } : {} })).json()) as Array<{ id: string }>).map((agent) => agent.id);
    expect(await list("https://evil.example")).not.toContain("pom@ams");
    expect(await list("http://localhost:5173")).toContain("pom@ams");
    expect(await list()).toContain("pom@ams");
    const evilPage = await openPage(localBase, "https://evil.example");
    const reply = new Promise<WsEvent>((resolve) => evilPage.once("message", (raw) => resolve(JSON.parse(raw.toString()) as WsEvent)));
    evilPage.send(JSON.stringify({ type: "send", agentId: "pom@ams", sessionKey: "main", message: "hi" }));
    expect((await reply).message).toBe("Agent not found");
    evilPage.close();
    const loopbackPage = await openPage(localBase, "http://127.0.0.1:5173");
    const loopbackEvents = await new Promise<WsEvent[]>((resolve) => {
      const events: WsEvent[] = [];
      loopbackPage.on("message", (raw) => {
        events.push(JSON.parse(raw.toString()) as WsEvent);
        if (events.at(-1)?.type === "done") resolve(events);
      });
      loopbackPage.send(JSON.stringify({ type: "send", agentId: "pom@ams", sessionKey: "main", message: "origin" }));
    });
    loopbackPage.close();
    expect(loopbackEvents.find((event) => event.type === "text")?.data).toBe("remote answers pom: origin");
  });

  it("refuses to forward an upload for a page of another site", async () => {
    await withFakeGateway("origin-up", undefined, async (fake) => {
      const form = new FormData();
      form.set("file", new File(["x"], "note.txt", { type: "text/plain" }));
      await fetch(`${localBase}/api/media/upload?agentId=pom%40origin-up`, { method: "POST", body: form, headers: { origin: "https://evil.example" } });
      expect(fake.requests).toEqual([]);
    });
  });

  it("does not start the relay when Tailscale serve is on", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      configureRelay("127.0.0.1", false, true);
      expect(getLinkedGateways()).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Tailscale serve"));
    } finally {
      warn.mockRestore();
      configureRelay("127.0.0.1", false);
    }
  });

  it("does not start the relay for a host name that starts with 127.", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      configureRelay("127.evil.example", false);
      expect(getLinkedGateways()).toEqual([]);
    } finally {
      warn.mockRestore();
      configureRelay("127.0.0.1", false);
    }
  });

  it("delivers an unsubscribe that a page sends while the remote socket connects", async () => {
    let openUpgrade!: () => void;
    const gate = new Promise<void>((resolve) => { openUpgrade = resolve; });
    const fake = await startFakeGateway(undefined, gate);
    saveGateway({ name: "race", url: fake.url });
    try {
      const ws = await openPage(localBase);
      ws.send(JSON.stringify({ type: "subscribe", agentId: "x@race", sessionKey: "race" }));
      await waitFor(() => fake.upgradeAttempts() === 1);
      ws.send(JSON.stringify({ type: "unsubscribe" }));
      await new Promise<void>((resolve) => { ws.once("pong", () => resolve()); ws.ping(); });
      expect(fake.socketMessages).toEqual([]);
      openUpgrade();
      await waitFor(() => fake.socketMessages.length === 2);
      expect(fake.socketMessages.map((message) => message.type)).toEqual(["subscribe", "unsubscribe"]);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      ws.close();
    } finally {
      removeGateway("race");
      fake.close();
    }
  });

  it("sends unsubscribe to a remote gateway when the page subscribes to another agent", async () => {
    await withFakeGateway("rec", undefined, async (fake) => {
      const ws = await openPage(localBase);
      ws.send(JSON.stringify({ type: "subscribe", agentId: "x@rec", sessionKey: "main" }));
      await waitFor(() => fake.socketMessages.length === 1);
      ws.send(JSON.stringify({ type: "subscribe", agentId: "pom@ams", sessionKey: "main" }));
      await waitFor(() => fake.socketMessages.some((message) => message.type === "unsubscribe"));
      ws.send(JSON.stringify({ type: "subscribe", agentId: "x@rec", sessionKey: "main" }));
      ws.send(JSON.stringify({ type: "subscribe", agentId: "local", sessionKey: "main" }));
      await waitFor(() => fake.socketMessages.filter((message) => message.type === "unsubscribe").length === 2);
      ws.close();
    });
  });

  it("drops the local subscription when the page subscribes to a remote agent", async () => {
    const ws = await openPage(localBase);
    const updates: WsEvent[] = [];
    ws.on("message", (raw) => {
      const event = JSON.parse(raw.toString()) as WsEvent;
      if (event.type === "history_updated") updates.push(event);
    });
    const control = await openPage(localBase);
    const controlUpdates: WsEvent[] = [];
    control.on("message", (raw) => {
      const event = JSON.parse(raw.toString()) as WsEvent;
      if (event.type === "history_updated") controlUpdates.push(event);
    });
    ws.send(JSON.stringify({ type: "subscribe", agentId: "local", sessionKey: "one-sub" }));
    control.send(JSON.stringify({ type: "subscribe", agentId: "local", sessionKey: "one-sub" }));
    ws.send(JSON.stringify({ type: "subscribe", agentId: "pom@ams", sessionKey: "one-sub" }));
    // The control page proves that the gateway sent the update. Chat again until its subscription is active.
    for (let attempt = 0; controlUpdates.length === 0; attempt += 1) {
      if (attempt > 40) throw new Error("control page got no update");
      await chat(localBase, "local", "no echo", "one-sub");
      await sleep(25);
    }
    expect(updates).toEqual([]);
    ws.close();
    control.close();
  });

  it("keeps the page socket open while a status gateway is offline or closes its socket", async () => {
    saveGateway({ name: "dead", url: "http://127.0.0.1:1" });
    try {
      await withFakeGateway("closer", undefined, async (fake) => {
        const ws = await openPage(localBase);
        ws.send(JSON.stringify({ type: "subscribeStatus" }));
        await waitFor(() => fake.socketMessages.length === 1);
        fake.sockets[0]?.close();
        await sleep(500);
        expect(ws.readyState).toBe(WebSocket.OPEN);
        ws.close();
      });
    } finally {
      removeGateway("dead");
    }
  });

  it("subscribes again to a remote status link that closed and keeps delivering to the same page", async () => {
    await withFakeGateway("flaky", undefined, async (fake) => {
      const ws = await openPage(localBase);
      const statuses: WsEvent[] = [];
      ws.on("message", (raw) => {
        const event = JSON.parse(raw.toString()) as WsEvent;
        if (event.type === "status" && event.agentId?.endsWith("@flaky")) statuses.push(event);
      });
      ws.send(JSON.stringify({ type: "subscribeStatus" }));
      await waitFor(() => fake.socketMessages.length === 1);
      fake.sockets[0]?.close();
      await waitFor(() => fake.sockets.length === 2, 5000);
      await waitFor(() => fake.socketMessages.length === 2);
      expect(fake.socketMessages[1]).toMatchObject({ type: "subscribeStatus" });
      fake.sockets[1]?.send(JSON.stringify({ type: "status", agentId: "pom", status: "idle" }));
      await waitFor(() => statuses.length === 1);
      expect(statuses[0]?.agentId).toBe("pom@flaky");
      expect(ws.readyState).toBe(WebSocket.OPEN);
      ws.close();
    });
  });

  it("keeps opening a status link again after more than five failed attempts", async () => {
    let upgrades = 0;
    const wss = new WebSocketServer({ noServer: true });
    const server = http.createServer();
    server.on("upgrade", (req, socket, head) => {
      upgrades += 1;
      if (upgrades <= 7) socket.destroy();
      else
        wss.handleUpgrade(req, socket, head, (upstream) => {
          upstream.send(JSON.stringify({ type: "status", agentId: "pom", status: "idle" }));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    saveGateway({ name: "outage", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    const sent: string[] = [];
    const page = { readyState: WebSocket.OPEN, send: (data: string) => sent.push(data), close: vi.fn() } as unknown as WebSocket;
    const { RelayWsBridge } = await import("./ws.js");
    const bridge = new RelayWsBridge(page, undefined, () => {}, 200, 5);
    try {
      bridge.handle(JSON.stringify({ type: "subscribeStatus" }));
      await waitFor(() => sent.some((raw) => raw.includes("pom@outage")), 4000);
      expect(upgrades).toBeGreaterThan(7);
      expect(page.close).not.toHaveBeenCalled();
    } finally {
      bridge.close();
      removeGateway("outage");
      server.closeAllConnections();
      server.close();
    }
  });

  it("does not open a status link again after the page unsubscribes", async () => {
    await withFakeGateway("quiet", undefined, async (fake) => {
      const ws = await openPage(localBase);
      ws.send(JSON.stringify({ type: "subscribeStatus" }));
      await waitFor(() => fake.socketMessages.length === 1);
      ws.send(JSON.stringify({ type: "unsubscribeStatus" }));
      await waitFor(() => fake.socketMessages.length === 2);
      fake.sockets[0]?.close();
      await sleep(1600);
      ws.close();
      expect(fake.sockets).toHaveLength(1);
    });
  });

  it("sends the status message of a remote gateway with the suffix", async () => {
    const ws = await openPage(localBase);
    const status = new Promise<WsEvent>((resolve) => {
      ws.on("message", (raw) => {
        const event = JSON.parse(raw.toString()) as WsEvent;
        if (event.type === "status" && event.agentId === "pom@ams") resolve(event);
      });
    });
    ws.send(JSON.stringify({ type: "subscribeStatus" }));
    await sleep(300);
    await chat(localBase, "pom@ams", "status please", "status-key");
    expect((await status).agentId).toBe("pom@ams");
    ws.close();
  });

  it("refuses a send when the page reaches the pending-turn limit", async () => {
    const stall = net.createServer(() => {});
    await new Promise<void>((resolve) => stall.listen(0, "127.0.0.1", resolve));
    saveGateway({ name: "stall", url: `http://127.0.0.1:${(stall.address() as AddressInfo).port}` });
    try {
      const ws = await openPage(localBase);
      const refused = new Promise<Record<string, unknown>>((resolve) => ws.once("message", raw => resolve(JSON.parse(raw.toString()))));
      for (let i = 0; i < 21; i++) {
        ws.send(JSON.stringify({ type: "send", agentId: "x@stall", sessionKey: "main", message: `m${i}` }));
      }
      expect(await refused).toMatchObject({ type: "error", message: "Too many pending device turns. Try again after a turn ends." });
      ws.close();
    } finally {
      removeGateway("stall");
      stall.close();
    }
  });

  it("closes the page socket when the remote socket does not connect in time", async () => {
    const stall = net.createServer(() => {});
    await new Promise<void>((resolve) => stall.listen(0, "127.0.0.1", resolve));
    saveGateway({ name: "slow", url: `http://127.0.0.1:${(stall.address() as AddressInfo).port}` });
    const { RelayWsBridge } = await import("./ws.js");
    const closed = new Promise<void>((resolve) => {
      const page = { readyState: WebSocket.OPEN, send: vi.fn(), close: resolve } as unknown as WebSocket;
      const bridge = new RelayWsBridge(page, undefined, () => {}, 200);
      bridge.handle(JSON.stringify({ type: "send", agentId: "x@slow", sessionKey: "main", message: "hi" }));
    });
    try {
      await closed;
    } finally {
      removeGateway("slow");
      stall.close();
    }
  });

  it("sends the bearer token and drops Origin, Referer, and cookies for a remote gateway", async () => {
    await withFakeGateway(
      "hdr",
      (req, res) => {
        if (req.headers.authorization !== "Bearer test-bearer") {
          res.statusCode = 401;
          res.end();
          return;
        }
        res.setHeader("content-type", "application/json");
        res.setHeader("set-cookie", "session=remote; Path=/");
        res.end(JSON.stringify({ messages: [] }));
      },
      async (fake) => {
        const response = await fetch(`${localBase}/api/agents/pom%40hdr/history`, {
          headers: { origin: "http://localhost:5173", referer: "http://localhost:5173/", cookie: "local=1" },
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("set-cookie")).toBeNull();
        const seen = fake.requests[0]?.headers;
        expect(seen?.authorization).toBe("Bearer test-bearer");
        expect(seen?.origin).toBeUndefined();
        expect(seen?.referer).toBeUndefined();
        expect(seen?.cookie).toBeUndefined();
      },
      "test-bearer"
    );
  });

  it("answers a HEAD request and a 204 without a body, and keeps an error object as it is", async () => {
    await withFakeGateway(
      "body",
      (req, res) => {
        if (req.url?.includes("/missing")) {
          res.statusCode = 404;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: "Agent not found" }));
          return;
        }
        if (req.method === "DELETE") {
          res.statusCode = 204;
          res.setHeader("content-type", "application/json");
          res.end();
          return;
        }
        res.setHeader("content-type", "application/json");
        res.setHeader("content-length", "11");
        res.end(req.method === "HEAD" ? undefined : '{"a":"bbbb"}');
      },
      async () => {
        const head = await fetch(`${localBase}/api/agents/pom%40body/history`, { method: "HEAD" });
        expect(head.status).toBe(200);
        const noContent = await fetch(`${localBase}/api/agents/pom%40body/sessions/abc`, { method: "DELETE" });
        expect(noContent.status).toBe(204);
        const missing = await fetch(`${localBase}/api/agents/missing%40body`);
        expect(missing.status).toBe(404);
        expect(await missing.json()).toEqual({ error: "Agent not found" });
      }
    );
  });

  it("stops a run on a remote agent", async () => {
    await withFakeGateway("stopper", undefined, async (fake) => {
      const response = await fetch(`${localBase}/api/agents/pom%40stopper/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "/abort", sessionKey: "main" }),
      });
      expect(response.status).toBe(200);
      expect(fake.requests[0]).toMatchObject({ method: "POST", url: "/api/agents/pom/messages" });
      expect(JSON.parse(fake.requests[0]?.body ?? "{}")).toMatchObject({ message: "/abort" });
    });
  });

  it("distinguishes a linked agent's first-response timeout from an offline gateway", async () => {
    let arrived!: () => void;
    await withFakeGateway("silent", () => arrived(), async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        async function afterDeadline(route: string, init?: RequestInit) {
          const received = new Promise<void>((resolve) => { arrived = resolve; });
          const response = fetch(localBase + route, init);
          await received;
          await vi.advanceTimersByTimeAsync(FIRST_RESPONSE_TIMEOUT_MS);
          return response;
        }

        const send = await afterDeadline("/api/agents/pom%40silent/messages", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "Check the stock." }),
        });
        expect(send.status).toBe(504);
        expect(send.headers.get("retry-after")).toBe("5");
        expect(await send.json()).toEqual({ error: "remote_timeout", gateway: "silent" });

        const settings = await afterDeadline("/api/agents/pom%40silent/settings");
        expect(settings.status).toBe(502);
        expect(await settings.json()).toEqual({ error: "gateway_offline", gateway: "silent" });
      } finally {
        vi.useRealTimers();
      }
    });

    saveGateway({ name: "offline", url: "http://127.0.0.1:1" });
    try {
      const feed = await fetch(localBase + "/api/agents/pom%40offline/feed");
      expect(feed.status).toBe(502);
      expect(await feed.json()).toEqual({ error: "gateway_offline", gateway: "offline" });
    } finally {
      removeGateway("offline");
    }
  });

  it("delivers a durable thread reply after the relay's first-response deadline", async () => {
    const gate = path.join(tmpDir, "release-thread-reply");
    const slow = await startRemoteGateway(path.join(tmpDir, "slow-remote"), gate);
    const upstream = `http://127.0.0.1:${slow.port}`;
    const linkedAgent = localBase + "/api/agents/pom%40slow-thread";
    const jsonPost = (body: object): RequestInit => ({
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    saveGateway({ name: "slow-thread", url: upstream });
    try {
      await durableSetting(upstream, { enabled: true }, "?local=1");
      const created = await fetch(linkedAgent + "/threads", jsonPost({ title: "Orchard inventory" }));
      expect(created.status).toBe(201);
      const { id } = await created.json();
      const feedPath = "/feed?thread=" + id;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const send = fetch(linkedAgent + "/messages", jsonPost({
        sessionId: "thread:" + id, clientSendId: "orchard-inventory", message: "Count the crates.",
      }));
      try {
        await vi.waitFor(async () => {
          const response = await fetch(upstream + "/api/agents/pom" + feedPath);
          expect((await response.json()).live).toBeTruthy();
        });
        await vi.advanceTimersByTimeAsync(FIRST_RESPONSE_TIMEOUT_MS);
        expect((await send).status).toBe(202);
      } finally {
        vi.useRealTimers();
      }

      await fs.writeFile(gate, "release");
      await vi.waitFor(async () => {
        const response = await fetch(linkedAgent + feedPath);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          live: null,
          items: [
            { role: "user", text: "Count the crates." },
            { role: "assistant", text: "The linked orchard has three crates." },
          ],
        });
      });
    } finally {
      removeGateway("slow-thread");
      if (slow.child.pid) process.kill(-slow.child.pid, "SIGTERM");
    }
  }, 20_000);

  it("renames a session of a remote agent", async () => {
    await chat(localBase, "pom@ams", "rename me", "rename-key");
    const { items } = (await (await fetch(`${localBase}/api/agents/sessions/search?q=rename%20me`)).json()) as {
      items: Array<{ agentId: string; sessionId: string }>;
    };
    const session = items.find((item) => item.agentId === "pom@ams");
    expect(session).toBeDefined();
    const renamed = await fetch(`${localBase}/api/agents/pom%40ams/sessions/${session?.sessionId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Renamed remotely" }),
    });
    expect(renamed.status).toBe(200);
    const after = (await (await fetch(`${localBase}/api/agents/sessions`)).json()) as { items: Array<{ sessionId: string; title?: string }> };
    expect(after.items.find((item) => item.sessionId === session?.sessionId)?.title).toBe("Renamed remotely");
  });

  it("finds a session of a remote agent in the search", async () => {
    await chat(localBase, "pom@ams", "zebra-needle", "search-key");
    const { items } = (await (await fetch(`${localBase}/api/agents/sessions/search?q=zebra-needle`)).json()) as {
      items: Array<{ agentId: string }>;
    };
    expect(items.map((item) => item.agentId)).toContain("pom@ams");
  });

  it("keeps the title-first order and the 50 result limit in a merged search", async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ agentId: "a", sessionId: `s${i}`, match: "text", lastActivity: 1000 + i }));
    const items = [...many, { agentId: "a", sessionId: "title-hit", match: "title", lastActivity: 1 }];
    await withFakeGateway(
      "many",
      (_req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ items }));
      },
      async () => {
        const result = (await (await fetch(`${localBase}/api/agents/sessions/search?q=x`)).json()) as {
          items: Array<{ sessionId: string }>;
        };
        expect(result.items).toHaveLength(50);
        expect(result.items[0]?.sessionId).toBe("title-hit");
      }
    );
  });

  it("relays the remote agent IDs that the transport carries and refuses the others", async () => {
    const supported = ["plain", "a@b", "with space", "ünï-日本", "a.b"];
    const refused = ["a%b", "a%2Fb", "a?b", "a#b", "a/b", "a\\b", ".", "..", "a\nb"];
    await withFakeGateway(
      "ids",
      (req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(req.url === "/api/agents" ? JSON.stringify([...supported, ...refused].map((id) => ({ id, name: id }))) : "{}");
      },
      async (fake) => {
        const listed = (await (await fetch(`${localBase}/api/agents`)).json()) as Array<{ id: string; gateway?: string }>;
        expect(listed.filter((agent) => agent.gateway === "ids").map((agent) => agent.id).sort()).toEqual(
          supported.map((id) => `${id}@ids`).sort()
        );

        for (const id of supported) {
          fake.requests.length = 0;
          const response = await fetch(`${localBase}/api/agents/${encodeURIComponent(`${id}@ids`)}/history?view=full&sessionKey=main`);
          expect(response.status, id).toBe(200);
          expect(fake.requests.map((request) => request.url), id).toEqual([
            `/api/agents/${encodeURIComponent(id)}/history?view=full&sessionKey=main`,
          ]);
        }

        for (const id of refused) {
          fake.requests.length = 0;
          const response = await fetch(`${localBase}/api/agents/${encodeURIComponent(`${id}@ids`)}/history?view=full&sessionKey=main`);
          expect(response.status, id).toBe(404);
          expect(fake.requests, id).toEqual([]);
        }

        // A chat message to an ID that HTTP cannot carry stays local too, so the transports agree.
        const events = await chat(localBase, "a%b@ids", "hi");
        expect(events.at(-1)?.type).toBe("error");
        expect(fake.socketMessages).toEqual([]);
      }
    );
  });

  it("prefers a local agent whose id ends with a gateway suffix", async () => {
    saveGateway({ name: "loc", url: remoteBase });
    try {
      const events = await chat(localBase, "pom@loc", "hi");
      expect(events.find((event) => event.type === "text")?.data).toBe("local answers pom@loc: hi");
      const agents = (await (await fetch(`${localBase}/api/agents`)).json()) as Array<{ id: string; gateway?: string }>;
      const matching = agents.filter((agent) => agent.id === "pom@loc");
      expect(matching).toHaveLength(1);
      expect(matching[0]?.gateway).toBeUndefined();
    } finally {
      removeGateway("loc");
    }
  });

  it("refuses a too large upload before it reaches the remote gateway", async () => {
    await withFakeGateway("big", undefined, async (fake) => {
      const form = new FormData();
      form.set("file", new File([new Uint8Array(26 * 1024 * 1024)], "big.txt", { type: "text/plain" }));
      const response = await fetch(`${localBase}/api/media/upload?agentId=pom%40big`, { method: "POST", body: form });
      expect(response.status).toBe(413);
      expect(fake.requests).toEqual([]);
    });
  });

  it("stops a forwarded upload when the page request aborts", async () => {
    let closed = false;
    await withFakeGateway(
      "hang-up",
      (_req, res) => {
        res.on("close", () => {
          closed = true;
        });
      },
      async (fake) => {
        const controller = new AbortController();
        const form = new FormData();
        form.set("file", new File(["x"], "note.txt", { type: "text/plain" }));
        const pending = fetch(`${localBase}/api/media/upload?agentId=pom%40hang-up`, { method: "POST", body: form, signal: controller.signal }).catch(() => null);
        await waitFor(() => fake.requests.length === 1);
        controller.abort();
        await pending;
        await waitFor(() => closed);
      }
    );
  });

  it("stops a download fallback when the page request aborts", async () => {
    let closed = false;
    await withFakeGateway(
      "hang-down",
      (_req, res) => {
        res.on("close", () => {
          closed = true;
        });
      },
      async (fake) => {
        const controller = new AbortController();
        const pending = fetch(`${localBase}/api/media/download/11111111-1111-4111-8111-111111111111`, { signal: controller.signal }).catch(() => null);
        await waitFor(() => fake.requests.some((request) => request.url.includes("/download/")));
        controller.abort();
        await pending;
        await waitFor(() => closed);
      }
    );
  });

  it("gives the first response a deadline and lets a streamed body run on", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      signals.push(init.signal as AbortSignal);
      return Promise.resolve(new Response("ok"));
    });
    try {
      await fetchRemote({ name: "x", url: "http://127.0.0.1:1" }, "/a");
      await vi.advanceTimersByTimeAsync(FIRST_RESPONSE_TIMEOUT_MS + 1000);
      expect(signals[0]?.aborted).toBe(false);
      let pendingSignal: AbortSignal | undefined;
      vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
        pendingSignal = init.signal as AbortSignal;
        return new Promise<Response>(() => {});
      });
      void fetchRemote({ name: "x", url: "http://127.0.0.1:1" }, "/b");
      await vi.advanceTimersByTimeAsync(FIRST_RESPONSE_TIMEOUT_MS + 1000);
      expect(pendingSignal?.aborted).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("does not start the relay when the UI listens on a non-loopback address", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      configureRelay("127.0.0.1", false, false, "0.0.0.0");
      expect(getLinkedGateways()).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("the UI listens on 0.0.0.0"));
    } finally {
      warn.mockRestore();
      configureRelay("127.0.0.1", false);
    }
  });

  it("drops a remote session and a remote search hit whose id belongs to a local agent", async () => {
    const items = [
      { agentId: "pom", sessionId: "clash", match: "title", lastActivity: 5 },
      { agentId: "other", sessionId: "fine", match: "title", lastActivity: 4 },
    ];
    await withFakeGateway(
      "loc",
      (_req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ items }));
      },
      async () => {
        for (const url of ["/api/agents/sessions", "/api/agents/sessions/search?q=x"]) {
          const result = (await (await fetch(`${localBase}${url}`)).json()) as { items: Array<{ sessionId: string }> };
          const ids = result.items.map((item) => item.sessionId);
          expect(ids).toContain("fine");
          expect(ids).not.toContain("clash");
        }
      }
    );
  });

  it("drops a remote status event whose id belongs to a local agent", async () => {
    await withFakeGateway("loc", undefined, async (fake) => {
      const ws = await openPage(localBase);
      const seen: string[] = [];
      const other = new Promise<void>((resolve) => {
        ws.on("message", (raw) => {
          const event = JSON.parse(raw.toString()) as WsEvent;
          if (event.type !== "status" || !event.agentId) return;
          seen.push(event.agentId);
          if (event.agentId === "other@loc") resolve();
        });
      });
      ws.send(JSON.stringify({ type: "subscribeStatus" }));
      await waitFor(() => fake.sockets.length > 0 && fake.socketMessages.length > 0);
      fake.sockets[0]?.send(JSON.stringify({ type: "status", agentId: "pom", status: "running" }));
      fake.sockets[0]?.send(JSON.stringify({ type: "status", agentId: "other", status: "running" }));
      await other;
      expect(seen).toEqual(["other@loc"]);
      ws.close();
    });
  });

  /** A multipart body with no Content-Length: a file, then endless padding. `given` counts the bytes that the source gave. */
  function endlessUpload(): { body: ReadableStream<Uint8Array>; given: () => number } {
    const encoder = new TextEncoder();
    const pad = new Uint8Array(1024 * 1024).fill(97);
    let given = 0;
    let first = true;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = first
          ? encoder.encode('--B\r\nContent-Disposition: form-data; name="file"; filename="note.txt"\r\nContent-Type: text/plain\r\n\r\nx\r\n--B\r\nContent-Disposition: form-data; name="pad"\r\n\r\n')
          : pad;
        first = false;
        given += chunk.length;
        controller.enqueue(chunk);
      },
    });
    return { body, given: () => given };
  }

  it("refuses a remote upload over the byte limit with no Content-Length and stops the read near the limit", async () => {
    await withFakeGateway("chunky", undefined, async (fake) => {
      const source = endlessUpload();
      const response = await fetch(`${localBase}/api/media/upload?agentId=pom%40chunky`, {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=B" },
        body: source.body,
        duplex: "half",
      } as RequestInit);
      expect(response.status).toBe(413);
      expect(fake.requests).toEqual([]);
      expect(source.given()).toBeLessThan(40 * 1024 * 1024);
    });
  });

  it("sends the agent id of a remote upload to the remote gateway with no suffix", async () => {
    await withFakeGateway("plain-up", undefined, async (fake) => {
      const form = new FormData();
      form.set("file", new File(["small"], "note.txt", { type: "text/plain" }));
      const response = await fetch(`${localBase}/api/media/upload?agentId=pom%40plain-up`, { method: "POST", body: form });
      expect(response.status).toBe(200);
      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]?.body).toMatch(/name="agentId"\r\n\r\npom\r\n/);
    });
  });

  it("passes a local upload over the relay limit to the local route", async () => {
    await withFakeGateway("local-big", undefined, async (fake) => {
      const form = new FormData();
      form.set("file", new File(["local file"], "note.txt", { type: "text/plain" }));
      form.set("pad", "a".repeat(28 * 1024 * 1024));
      const response = await fetch(`${localBase}/api/media/upload?agentId=local`, { method: "POST", body: form });
      expect(response.status).toBe(200);
      expect(fake.requests).toEqual([]);
    });
  });

  it("sends an upload to the local route when the file text names a remote agent and there is no query parameter", async () => {
    await withFakeGateway("text-up", undefined, async (fake) => {
      const form = new FormData();
      form.set("file", new File(['name="agentId"\r\n\r\npom@text-up\r\n'], "note.txt", { type: "text/plain" }));
      const response = await fetch(`${localBase}/api/media/upload`, { method: "POST", body: form });
      expect(response.status).toBe(200);
      expect(fake.requests).toEqual([]);
    });
  });

  it("does not relay for a request that a proxy forwarded for a client outside loopback", async () => {
    const list = async (forwardedFor: string) =>
      ((await (await fetch(`${localBase}/api/agents`, { headers: { "x-forwarded-for": forwardedFor } })).json()) as Array<{ id: string }>).map((agent) => agent.id);
    expect(await list("192.168.1.20")).not.toContain("pom@ams");
    expect(await list("127.0.0.1, 10.0.0.5")).not.toContain("pom@ams");
    expect(await list("127.0.0.1")).toContain("pom@ams");
    expect(await list("::ffff:127.0.0.1")).toContain("pom@ams");
    expect(await list("::1")).toContain("pom@ams");
    const outside = await fetch(`${localBase}/api/agents/pom%40ams/history?view=full`, { headers: { "x-forwarded-for": "192.168.1.20" } });
    const unknown = await fetch(`${localBase}/api/agents/nobody%40ams/history?view=full`, { headers: { "x-forwarded-for": "192.168.1.20" } });
    expect(outside.status).toBe(unknown.status);
    const page = await openPage(localBase, undefined, { "x-forwarded-for": "192.168.1.20" });
    const reply = new Promise<WsEvent>((resolve) => page.once("message", (raw) => resolve(JSON.parse(raw.toString()) as WsEvent)));
    page.send(JSON.stringify({ type: "send", agentId: "pom@ams", sessionKey: "main", message: "hi" }));
    expect((await reply).message).toBe("Agent not found");
    page.close();
  });

  it("does not close the page when a remote socket closes after the page left its chat", async () => {
    await withFakeGateway("left", undefined, async (fake) => {
      const ws = await openPage(localBase);
      ws.send(JSON.stringify({ type: "subscribe", agentId: "x@left", sessionKey: "main" }));
      await waitFor(() => fake.sockets.length === 1 && fake.socketMessages.length === 1);
      ws.send(JSON.stringify({ type: "unsubscribe" }));
      await waitFor(() => fake.socketMessages.length === 2);
      const remoteClosed = new Promise<void>((resolve) => fake.sockets[0]?.once("close", () => resolve()));
      fake.sockets[0]?.close();
      await remoteClosed;
      await new Promise<void>((resolve) => { ws.once("pong", () => resolve()); ws.ping(); });
      expect(ws.readyState).toBe(WebSocket.OPEN);
      ws.close();
    });
  });

  it("cancels the body of a refused download before it asks the next gateway", async () => {
    let refusedClosed = false;
    await withFakeGateway(
      "refuse",
      (_req, res) => {
        res.on("close", () => {
          refusedClosed = true;
        });
        res.writeHead(404, { "content-type": "text/plain" });
        res.write("not here");
      },
      async () => {
        const response = await fetch(`${localBase}/api/media/download/22222222-2222-4222-8222-222222222222`);
        expect(response.status).toBe(404);
        await waitFor(() => refusedClosed);
      }
    );
  });

  it("saves the store file with mode 0600 when an old temp file has a wider mode", async () => {
    const dir = path.join(tmpDir, "mode-store");
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, "remote-gateways.json");
    await fs.writeFile(`${file}.${process.pid}.tmp`, "old", { mode: 0o644 });
    createFileRemoteGatewayStore(file).save({ name: "a", url: "http://127.0.0.1:1", token: "t" });
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    createFileRemoteGatewayStore(file).remove("a");
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });

  it("does not start the relay on a non-loopback address without multi-user mode", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      configureRelay("0.0.0.0", false);
      expect(getLinkedGateways()).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("not a loopback address"));
    } finally {
      warn.mockRestore();
      configureRelay("127.0.0.1", false);
    }
  });

  it("saves a linked gateway with file mode 0600", async () => {
    const file = path.join(tmpDir, "store", "remote-gateways.json");
    const gateway = await connectRemoteGateway(remoteBase, { name: "ams2", token: "secret-token" }, createFileRemoteGatewayStore(file));
    expect(gateway.name).toBe("ams2");
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(await fs.readFile(file, "utf8")) as Array<{ name: string; token?: string }>;
    expect(saved).toEqual([expect.objectContaining({ name: "ams2", token: "secret-token" })]);
  });

  it("names the gateway after the host of the URL by default", async () => {
    const store = createFileRemoteGatewayStore(path.join(tmpDir, "default-name.json"));
    const gateway = await connectRemoteGateway(remoteBase, { token: "default-name-token" }, store);
    expect(gateway.name).toBe("127.0.0.1");
  });

  it("gives a clear error for a wrong token and saves nothing", async () => {
    const refusing = http.createServer((_req, res) => {
      res.statusCode = 401;
      res.end("{}");
    });
    await new Promise<void>((resolve) => refusing.listen(0, "127.0.0.1", resolve));
    const file = path.join(tmpDir, "refused.json");
    try {
      const url = `http://127.0.0.1:${(refusing.address() as AddressInfo).port}`;
      await expect(
        connectRemoteGateway(url, { token: "wrong" }, createFileRemoteGatewayStore(file))
      ).rejects.toThrow(/refused the token/);
      await expect(fs.stat(file)).rejects.toThrow();
    } finally {
      refusing.close();
    }
  });

  it("aggregates linked activity and delivers qualified status nudges for supported, unshadowed IDs", async () => {
    const oldReply = { running: false, lastResponseAt: 1, excerpt: "Old linked answer", unread: true };
    let linkedReply: typeof oldReply & { lastResponseThread?: string } = oldReply;
    let stall = false;
    const peer = await startFakeGateway((req, res) => {
      if (stall && req.url?.startsWith("/api/me/agent-activity")) return;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ agents: {
        pom: oldReply, twin: linkedReply, "bad/id": oldReply,
        invalid: { ...oldReply, lastResponseAt: 8_640_000_000_000_001 },
      } }));
    });
    saveGateway({ name: "loc", url: peer.url, token: "activity-fixture-token" });
    const route = "/api/me/agent-activity";
    const get = async (suffix = "", headers?: HeadersInit) => {
      const response = await fetch(localBase + route + suffix, { headers, signal: AbortSignal.timeout(6_500) });
      expect(response.status).toBe(200);
      return (await response.json()).agents;
    };
    const page = await openPage(localBase);
    const events: WsEvent[] = [];
    page.on("message", (raw) => events.push(JSON.parse(raw.toString()) as WsEvent));
    try {
      await durableSetting(localBase, { enabled: true }, "?local=1");
      expect(await get("?local=1")).toHaveProperty("local");
      expect(peer.requests.filter(({ url }) => url?.startsWith(route))).toEqual([]);
      expect(await get("", { Origin: "https://untrusted.example.test" })).not.toHaveProperty("twin@loc");
      expect(peer.requests.filter(({ url }) => url?.startsWith(route))).toEqual([]);
      const agents = await get();
      expect(agents["twin@loc"]).toEqual({ ...oldReply, unread: false });
      expect(agents["pom@loc"]).toMatchObject({ excerpt: "" });
      expect(agents).not.toHaveProperty("bad/id@loc");
      expect(agents).not.toHaveProperty("invalid@loc");
      expect(peer.requests).toContainEqual(expect.objectContaining({
        url: route + "?local=1",
        headers: expect.objectContaining({ authorization: "Bearer activity-fixture-token" }),
      }));

      page.send(JSON.stringify({ type: "subscribeStatus" }));
      await waitFor(() => peer.socketMessages.some(({ type }) => type === "subscribeStatus"));
      for (const agentId of ["pom", "twin"]) {
        peer.sockets[0].send(JSON.stringify({ type: "agent_activity", agentId }));
      }
      await waitFor(() => events.some(({ agentId }) => agentId === "twin@loc"));
      expect(events).toContainEqual({ type: "agent_activity", agentId: "twin@loc" });
      expect(events).not.toContainEqual({ type: "agent_activity", agentId: "pom@loc" });
      linkedReply = { ...oldReply, lastResponseAt: 4_102_444_800_000, lastResponseThread: "orchard", unread: false };
      expect((await get())["twin@loc"]).toEqual({ ...linkedReply, unread: true });
      expect((await fetch(localBase + "/api/me/agent-read", {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentId: "twin@loc", seenAt: 4_102_444_800_000 }),
      })).status).toBe(200);
      expect((await get())["twin@loc"]).toEqual(linkedReply);
      expect(peer.requests.some(({ url }) => url === "/api/me/agent-read")).toBe(false);
      stall = true;
      expect(await get()).not.toHaveProperty("twin@loc");
      stall = false;
      expect((await get())["twin@loc"]).toEqual(linkedReply);
      peer.close();
      expect(await get()).toHaveProperty("local");
      expect(await get()).not.toHaveProperty("twin@loc");
    } finally {
      page.close();
      peer.close();
      removeGateway("loc");
      await durableSetting(localBase, { enabled: false }, "?local=1");
    }
  }, 15_000);

  it("delivers a live Main reply from a linked gateway to an existing feed subscriber", async () => {
    await durableSetting(remoteBase, { enabled: true }, "?local=1");
    const page = await openPage(localBase);
    const frames: WsFeedMessage[] = [];
    page.on("message", (raw) => frames.push(JSON.parse(raw.toString()) as WsFeedMessage));
    try {
      page.send(JSON.stringify({ type: "subscribeFeed", agentId: "pom@ams", limit: 50 }));
      await waitFor(() => frames.some((frame) => frame.type === "feed_snapshot" && frame.agentId === "pom@ams"));
      page.send(JSON.stringify({
        type: "send", agentId: "pom@ams", sessionId: "durable-main", sessionKey: "rotated-key",
        clientSendId: "linked-live-reply", message: "How many crates?",
      }));
      await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({
        type: "feed_delta", agentId: "pom@ams",
        upsert: expect.arrayContaining([expect.objectContaining({
          role: "assistant", text: "The linked orchard has three crates.",
        })]),
      })), { timeout: 5_000 });
    } finally {
      page.close();
      await durableSetting(remoteBase, { enabled: false }, "?local=1");
    }
  }, 15_000);

  it("carries qualified room IDs across the relay and preserves room file downloads", async () => {
    const remote = await startRemoteGateway(path.join(tmpDir, "rooms"), path.join(tmpDir, "room-turn-gate"));
    saveGateway({ name: "orchard", url: "http://127.0.0.1:" + remote.port });
    const origin = "http://localhost:3000";
    const relay = localBase + "/api/relay/gateways/orchard";
    const json = (body: object) => ({
      method: "POST", headers: { "content-type": "application/json", Origin: origin }, body: JSON.stringify(body),
    });
    let page: WebSocket | undefined;
    try {
      const created = await fetch(relay + "/api/rooms", json({ name: "Remote orchard", agentIds: ["pom@orchard"] }));
      expect(created.status).toBe(201);
      const { id } = await created.json() as { id: string };
      expect(id).toMatch(/@orchard$/);
      const localId = id.slice(0, -"@orchard".length);
      const localRoom = localBase + "/api/rooms/" + localId;
      // Seed an existing local project with the same raw ID as the remote room.
      const projectDir = path.join(tmpDir, "local", ".yoplai", "chat-projects", localId);
      await fs.mkdir(projectDir, { recursive: true });
      await fs.writeFile(path.join(projectDir, "project.json"),
        JSON.stringify({ id: localId, name: "Local orchard", createdAt: 1, updatedAt: 1 }));
      expect((await fetch(localRoom)).status).toBe(200);
      const localList = await (await fetch(localBase + "/api/rooms")).json();
      expect(localList.items).toContainEqual(expect.objectContaining({ id: localId, name: "Local orchard" }));
      const remoteList = await (await fetch(relay + "/api/rooms")).json();
      expect(remoteList.items).toContainEqual(expect.objectContaining({ id, name: "Remote orchard" }));
      const listed = remoteList.items.find((item: { id: string }) => item.id === id);
      const remoteRoom = relay + "/api/rooms/" + encodeURIComponent(listed.id);
      const detail = await (await fetch(remoteRoom)).json();
      expect(detail).toMatchObject({ id, agents: [{ id: "pom@orchard", name: "pom" }] });

      page = await openPage(localBase);
      const frames: WsRoomFeedMessage[] = [];
      page.on("message", (raw) => frames.push(JSON.parse(raw.toString()) as WsRoomFeedMessage));
      page.send(JSON.stringify({ type: "subscribeRoomFeed", roomId: localId }));
      await waitFor(() => frames.some((item) => item.type === "feed_snapshot" && item.roomId === localId));
      page.send(JSON.stringify({ type: "subscribeRoomFeed", roomId: detail.id }));
      await waitFor(() => frames.some((item) => item.type === "feed_snapshot" && item.roomId === id));
      expect((await fetch(localRoom + "/messages", json({ clientSendId: "local", message: "Local pears only" }))).status).toBe(200);
      const send = (clientSendId: string) => fetch(remoteRoom + "/messages", json({
        clientSendId, message: "@pom Check the remote crates.",
      }));
      expect((await send("remote-first")).status).toBe(200);
      const working = await vi.waitFor(() => {
        const candidate = frames.find((frame) => frame.type === "feed_delta" && frame.roomRuns?.length);
        expect(candidate).toMatchObject({ roomId: id, roomRuns: [{ agentId: detail.agents[0].id, messageId: "r_1" }] });
        if (candidate?.type === "feed_delta") return candidate.roomRuns![0];
        throw new Error("Missing working frame");
      });
      const stop = remoteRoom + "/agents/" + encodeURIComponent(working.agentId) + "/stop";
      expect(await (await fetch(stop, json({ runId: working.runId }))).json()).toEqual({ status: "stopped" });
      expect((await send("remote-second")).status).toBe(200);
      await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({
        roomRuns: [expect.objectContaining({ messageId: "r_2" })],
      })));
      expect(await (await fetch(stop, { method: "POST", headers: { Origin: origin } })).json()).toEqual({ status: "stopped" });

      for (const [filename, type, bytes] of [
        ["payload.json", "application/json", new TextEncoder().encode('{ "agentId": "pom", "items": [] }\n')],
        ["pixels.png", "image/png", Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x00, 0xff)],
        ["max.txt", "text/plain", new Uint8Array(25 * 1024 * 1024).fill(0x61)],
      ] as const) {
        const body = new FormData();
        body.set("file", new Blob([bytes], { type }), filename);
        const upload = await fetch(remoteRoom + "/files", { method: "POST", headers: { Origin: origin }, body });
        expect(upload.status).toBe(201);
        const { id: fileId } = await upload.json() as { id: string };
        const download = await fetch(remoteRoom + "/files/" + fileId);
        expect(download.status).toBe(200);
        expect(download.headers.get("content-disposition")).toContain(filename);
        expect(Buffer.from(await download.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
      }
      expect(frames.filter((item) => item.roomId === localId)).toHaveLength(1);
      expect((await fetch(remoteRoom, { method: "DELETE", headers: { Origin: origin } })).status).toBe(200);
      await waitFor(() => frames.some((item) => item.type === "feed_end" && item.roomId === id && item.reason === "forbidden"));
      expect((await fetch(localRoom)).status).toBe(200);
    } finally {
      page?.close();
      removeGateway("orchard");
      if (remote.child.pid) process.kill(-remote.child.pid, "SIGTERM");
    }
  }, 30_000);

  it("runs, queues, cancels and stops a linked room thread with qualified agent IDs", async () => {
    const remote = await startRemoteGateway(path.join(tmpDir, "thread-rooms"), path.join(tmpDir, "thread-turn-gate"));
    saveGateway({ name: "orchard", url: "http://127.0.0.1:" + remote.port });
    const origin = "http://localhost:3000";
    const relay = localBase + "/api/relay/gateways/orchard";
    const json = (body: object, method = "POST") => ({
      method, headers: { "content-type": "application/json", Origin: origin }, body: JSON.stringify(body),
    });
    let page: WebSocket | undefined;
    try {
      const { id } = await (await fetch(relay + "/api/rooms", json({ name: "Remote orchard", agentIds: ["pom@orchard"] }))).json() as { id: string };
      const room = relay + "/api/rooms/" + encodeURIComponent(id);
      const created = await fetch(room + "/threads", { method: "POST", headers: { Origin: origin } });
      expect(created.status).toBe(201);
      const thread = await created.json() as { id: string };
      const threadPath = room + "/threads/" + thread.id;
      expect((await (await fetch(room + "/threads")).json()).items).toMatchObject([{ id: thread.id, closed: false }]);

      page = await openPage(localBase);
      const frames: WsRoomFeedMessage[] = [];
      page.on("message", (raw) => frames.push(JSON.parse(raw.toString()) as WsRoomFeedMessage));
      page.send(JSON.stringify({ type: "subscribeRoomFeed", roomId: id, threadId: thread.id }));
      await waitFor(() => frames.some((item) => item.type === "feed_snapshot" && item.roomId === id && item.threadId === thread.id));

      const post = (clientSendId: string, message: string) => fetch(threadPath + "/messages", json({ clientSendId, message }));
      expect((await post("first", "@pom Check the remote crates.")).status).toBe(200);
      const working = await vi.waitFor(() => {
        const candidate = frames.find((frame) => frame.type === "feed_delta" && frame.roomRuns?.length);
        expect(candidate).toMatchObject({ roomId: id, threadId: thread.id, roomRuns: [{ agentId: "pom@orchard", messageId: "t_1" }] });
        if (candidate?.type === "feed_delta") return candidate.roomRuns![0];
        throw new Error("Missing working frame");
      });
      const agent = encodeURIComponent(working.agentId);
      expect(await (await fetch(threadPath + "/agents/" + agent + "/run")).json()).toMatchObject({ runId: working.runId });

      expect((await post("second", "@pom Count them twice.")).status).toBe(200);
      await vi.waitFor(async () => expect((await (await fetch(threadPath + "/feed")).json()).roomQueued)
        .toEqual([{ agentId: "pom@orchard", messageId: "t_2" }]));
      expect((await fetch(threadPath + "/messages/t_2/mentions/" + agent, { method: "DELETE", headers: { Origin: origin } })).status).toBe(200);
      expect((await (await fetch(threadPath + "/feed")).json()).roomQueued).toEqual([]);
      expect(await (await fetch(threadPath + "/agents/" + agent + "/stop", json({ runId: working.runId }))).json()).toEqual({ status: "stopped" });
      await vi.waitFor(async () => expect((await (await fetch(threadPath + "/feed")).json()).roomRuns).toEqual([]));
      expect((await fetch(room + "/feed").then((response) => response.json())).items).toEqual([]);
      expect(frames.every((item) => item.roomId === id && item.threadId === thread.id)).toBe(true);
    } finally {
      page?.close();
      removeGateway("orchard");
      if (remote.child.pid) process.kill(-remote.child.pid, "SIGTERM");
    }
  }, 30_000);

  it("forwards each room thread route with the room and agent IDs unqualified", async () => {
    await withFakeGateway("fake", undefined, async (fake) => {
      const origin = "http://localhost:3000";
      const relay = localBase + "/api/relay/gateways/fake/api/rooms/orchard%40fake";
      const send = (method: string, path: string, body?: object) => fetch(relay + path, {
        method, headers: { Origin: origin, ...(body && { "content-type": "application/json" }) }, ...(body && { body: JSON.stringify(body) }),
      });
      const thread = "/threads/th-1";
      const calls: [string, string, object | undefined, string][] = [
        ["POST", "/threads", {}, "/api/rooms/orchard/threads"],
        ["POST", "/threads", { messageId: "r_1" }, "/api/rooms/orchard/threads"],
        ["GET", "/threads", undefined, "/api/rooms/orchard/threads"],
        ["GET", thread + "/feed?limit=20", undefined, "/api/rooms/orchard/threads/th-1/feed?limit=20"],
        ["GET", thread + "/feed/messages/t_1", undefined, "/api/rooms/orchard/threads/th-1/feed/messages/t_1"],
        ["POST", thread + "/messages", { clientSendId: "one", message: "@pom hi" }, "/api/rooms/orchard/threads/th-1/messages"],
        ["POST", thread + "/close", { generation: 1 }, "/api/rooms/orchard/threads/th-1/close"],
        ["POST", thread + "/reopen", undefined, "/api/rooms/orchard/threads/th-1/reopen"],
        ["POST", thread + "/agents/pom%40fake/stop", { runId: "run-1" }, "/api/rooms/orchard/threads/th-1/agents/pom/stop"],
        ["POST", thread + "/agents/pom%40fake/stop", undefined, "/api/rooms/orchard/threads/th-1/agents/pom/stop"],
        ["GET", thread + "/agents/pom%40fake/run", undefined, "/api/rooms/orchard/threads/th-1/agents/pom/run"],
        ["DELETE", thread + "/messages/t_2/mentions/pom%40fake", undefined, "/api/rooms/orchard/threads/th-1/messages/t_2/mentions/pom"],
      ];
      for (const [method, path, body, forwarded] of calls) {
        const response = await send(method, path, body);
        expect([method + " " + path, response.status]).toEqual([method + " " + path, 200]);
        expect(fake.requests.at(-1)).toMatchObject({ method, url: forwarded });
      }
      const forwardedBodies = fake.requests.map(({ body }) => body);
      expect(forwardedBodies.filter(Boolean).map((body) => JSON.parse(body))).toEqual(
        calls.flatMap(([, , body]) => body ? [body] : []),
      );
    });
  });

  it("qualifies agent IDs in linked thread descriptions and keeps user IDs", async () => {
    const thread = {
      id: "th-1", title: "Pears", preview: "Done.", closed: false, generation: 1, working: true, replyCount: 3,
      startedBy: { id: "u-1", name: "bob" },
      participants: [{ id: "pom", name: "Pom", kind: "agent" }, { id: "u-1", name: "bob", kind: "user" }],
      workingAgents: [{ id: "pom", name: "Pom" }],
    };
    await withFakeGateway("fake", (_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ items: [thread] }));
    }, async () => {
      const response = await fetch(localBase + "/api/relay/gateways/fake/api/rooms/orchard%40fake/threads");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ items: [{
        ...thread,
        participants: [{ id: "pom@fake", name: "Pom", kind: "agent" }, { id: "u-1", name: "bob", kind: "user" }],
        workingAgents: [{ id: "pom@fake", name: "Pom" }],
      }] });
    });
  });

  it("keeps a late frame of one linked room feed from updating or ending another", async () => {
    await withFakeGateway("fake", undefined, async (fake) => {
      const page = await openPage(localBase);
      const frames: Array<Record<string, unknown>> = [];
      page.on("message", (raw) => frames.push(JSON.parse(raw.toString()) as Record<string, unknown>));
      try {
        const subscribe = (threadId?: string) => page.send(JSON.stringify({ type: "subscribeRoomFeed", roomId: "orchard@fake", ...(threadId && { threadId }) }));
        const frame = (type: string, text: string, threadId?: string) => fake.sockets[0]!.send(JSON.stringify({
          type, roomId: "orchard", ...(threadId && { threadId }), seq: 1, hasBefore: false, live: null, items: [{ id: "x", role: "user", text }], upsert: [{ id: "x", role: "user", text }],
          ...(type === "feed_end" && { reason: "forbidden" }),
        }));
        const texts = () => frames.flatMap((item) => (item.items ?? item.upsert ?? []) as { text: string }[]).map(({ text }) => text);

        subscribe("th-a");
        await waitFor(() => fake.socketMessages.length === 1);
        expect(fake.socketMessages[0]).toEqual({ type: "subscribeRoomFeed", roomId: "orchard", threadId: "th-a" });
        frame("feed_snapshot", "A first", "th-a");
        await waitFor(() => texts().includes("A first"));
        expect(frames[0]).toMatchObject({ roomId: "orchard@fake", threadId: "th-a" });

        subscribe("th-b");
        await waitFor(() => fake.socketMessages.length === 2);
        frame("feed_delta", "A late", "th-a");
        frame("feed_end", "A ended", "th-a");
        frame("feed_delta", "Room late");
        frame("feed_snapshot", "B first", "th-b");
        await waitFor(() => texts().includes("B first"));
        expect(texts()).toEqual(["A first", "B first"]);
        expect(frames.some((item) => item.type === "feed_end")).toBe(false);

        subscribe();
        await waitFor(() => fake.socketMessages.length === 3);
        expect(fake.socketMessages[2]).toEqual({ type: "subscribeRoomFeed", roomId: "orchard" });
        frame("feed_delta", "B late", "th-b");
        frame("feed_snapshot", "Room first");
        await waitFor(() => texts().includes("Room first"));
        expect(texts()).toEqual(["A first", "B first", "Room first"]);
        expect(frames.at(-1)).toMatchObject({ roomId: "orchard@fake" });
        expect(frames.at(-1)).not.toHaveProperty("threadId");
      } finally {
        page.close();
      }
    });
  });
});
