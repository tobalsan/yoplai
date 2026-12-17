import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createConnection, createServer, type AddressInfo, type Socket } from "node:net";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { DEVICE_PROTOCOL_VERSION, parseDeviceLinkMessage, type DeviceLinkMessage, type FeedWindow } from "@mage/shared";
import { expect, vi } from "vitest";
import { WebSocket } from "ws";
import { createFileRemoteGatewayStore } from "../relay/store.js";
import { startDurableTestGateway } from "./durable-gateway.js";

type Gateway = Awaited<ReturnType<typeof startDurableTestGateway>>;
type Steps = Parameters<Gateway["script"]>;

/**
 * A dropped device link reconnects within milliseconds instead of backing off for seconds, and a gateway re-reads
 * its links four times a second. Both gateways read these at startup: the hub while it boots, the desktop child
 * from the environment it inherits.
 */
function fastDeviceLinks() {
  vi.stubEnv("MAGE_DEVICE_LINK_RECONNECT_MIN_MS", "100");
  vi.stubEnv("MAGE_DEVICE_LINK_RECONNECT_MAX_MS", "500");
  vi.stubEnv("MAGE_DEVICE_LINK_CHECK_MS", "250");
}

export function latch<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

export async function startDesktop(origin: string, key: string, linkName: string) {
  fastDeviceLinks();
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "mage-room-desktop-"));
  await fs.mkdir(path.join(home, ".mage"));
  const links = createFileRemoteGatewayStore(path.join(home, ".mage", "remote-gateways.json"));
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
      close, links, dataDir: path.join(home, ".mage"),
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

export async function deviceKey(hub: Gateway, user: "alice" | "bob") {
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

type LinkFixtureOptions = Pick<NonNullable<Parameters<typeof startDurableTestGateway>[0]>, "afterRoomCommit" | "fixture" | "startChannels">
  & { switchable?: boolean; lends?: boolean; linkName?: string; irisYaml?: string; irisFiles?: Record<string, Buffer> };

export async function linkedGateways(
  { switchable, lends = true, linkName = "ridge", irisYaml = "", irisFiles = {}, ...options }: LinkFixtureOptions = {},
) {
  fastDeviceLinks();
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

export function json(method: string, value: unknown): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) };
}

export async function offered(desktop: Awaited<ReturnType<typeof startDesktop>>, agentId = "iris@ridge") {
  await vi.waitFor(async () => {
    const result = await desktop.request("/api/rooms/borrowable-agents");
    expect(await result.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: agentId })]) });
  }, { timeout: 12_000, interval: 200 });
}

export async function threadRoom(desktop: Awaited<ReturnType<typeof startDesktop>>, agentIds = ["iris@ridge"]) {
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

export async function roomDevice(origin: string, agent: string, key?: string) {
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
