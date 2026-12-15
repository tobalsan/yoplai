import type { SubagentRun, WsSubagentChangedEvent } from "@yoplai/shared";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { fixtureRelease } from "../extensions/release-bundle.fixture.js";
import { createFileRemoteGatewayStore } from "./store.js";

/**
 * Real gateways run in separate processes with isolated homes. The remote has multi-user sign-in with a synthetic
 * email and password account. The local gateway has the relay. The test plays the browser: it signs in on the
 * remote, approves, and posts the callback to the local gateway. It copies no key by hand. Nothing here is a real
 * account, a real key, a browser, an external service, or a protected port.
 * A third gateway exercises direct links to a remote without sign-in.
 */

const fixture = fileURLToPath(new URL("./link-gateway.fixture.ts", import.meta.url));
const gatewayDir = fileURLToPath(new URL("../..", import.meta.url));
const catalogPath = "/api/admin/extension-catalog";
const fixtureVersion = "1.0.0";
const PASSWORD = "synthetic-password-for-isolated-test";

type Running = { child: ChildProcess; port: number; home: string; output: () => string };

let tmpDir: string;
let remote: Running;
let local: Running;
let plain: Running;
const started: Running[] = [];
let cookie: string;
let remoteBase: string;
/** The address that the local gateway links to. It forwards to the remote. */
let linkedRemote: string;
let catalog: Awaited<ReturnType<typeof startCatalog>>;
let forwarder: Awaited<ReturnType<typeof startForwarder>>;
let localBase: string;
let localStorePath: string;
let connectCli: typeof import("../cli/connect.js");

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

async function startGateway(name: string, mode: "remote" | "local", restartPort?: number): Promise<Running> {
  const port = restartPort ?? await freePort();
  const home = path.join(tmpDir, name);
  const child = spawn(process.execPath, ["--conditions=development", "--import", "tsx", fixture], {
    cwd: gatewayDir,
    detached: true,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env, FIXTURE_HOME: home, FIXTURE_PORT: String(port), FIXTURE_MODE: mode, FIXTURE_CATALOG_URL: mode === "remote" ? `${catalog.base}/catalog.json` : "", YOPLAI_HOME: "", NODE_ENV: "test" },
  });
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const running = { child, port, home, output: () => output };
  started.push(running);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${name} gateway did not start in time`)), 80_000);
    child.stdout?.on("data", () => {
      if (output.includes(`READY ${port}`)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`${name} gateway exited with ${code}`));
    });
  });
  // READY can arrive before the HTTP listener accepts connections.
  await until(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/capabilities`, {
        signal: AbortSignal.timeout(1_000),
      });
      await response.body?.cancel();
      return response.status === 200;
    } catch {
      return false;
    }
  });
  return running;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(read: () => Promise<T | undefined | false>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) throw new Error("condition not met in time");
    await sleep(200);
  }
}

const json = async <T = Record<string, unknown>>(response: Response) => (await response.json()) as T;

async function signUp(email: string): Promise<string> {
  const response = await fetch(`${remoteBase}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: remoteBase },
    body: JSON.stringify({ email, name: "Synthetic User", password: PASSWORD }),
  });
  expect(response.status).toBe(200);
  return response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
}

const startLink = (name = "hub", origin?: string, remoteAddress = linkedRemote) =>
  fetch(`${localBase}/api/relay/link/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify({ remote: remoteAddress, name }),
  });

type Attempt = { attemptId: string; controlToken: string; consentUrl: string };
const attemptStatus = async (attempt: Attempt) =>
  json<{ status: string }>(await fetch(`${localBase}/api/relay/link/status/${attempt.attemptId}`, { headers: { "x-link-control": attempt.controlToken } }));

/** What the browser does after the user clicks Approve or Refuse on the consent page of the remote. */
async function browser(consentUrl: string, action: "approve" | "deny", sessionCookie = cookie): Promise<{ status: number; body: Record<string, unknown> }> {
  const requestId = new URL(consentUrl).searchParams.get("request")!;
  // The consent page is on the origin that the local gateway linked to. The browser reaches the same remote.
  expect(new URL(consentUrl).origin).toBe(linkedRemote);
  return finishInBrowser(requestId, action, sessionCookie);
}

async function finishInBrowser(requestId: string, action: "approve" | "deny", sessionCookie = cookie): Promise<{ status: number; body: Record<string, unknown> }> {
  const view = await fetch(`${remoteBase}/api/auth/gateway-link/requests/${requestId}`, { headers: { Cookie: sessionCookie } });
  expect(view.status).toBe(200);
  const { nonce } = await json<{ nonce: string }>(view);
  const answered = await fetch(`${remoteBase}/api/auth/gateway-link/${action}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: sessionCookie, Origin: remoteBase },
    body: JSON.stringify({ requestId, nonce }),
  });
  expect(answered.status).toBe(200);
  const { redirectUrl } = await json<{ redirectUrl: string }>(answered);
  const target = new URL(redirectUrl);
  // The remote sends the browser to the local gateway, to its callback page, with the code in the fragment.
  expect(`${target.origin}${target.pathname}`).toBe(`http://127.0.0.1:${local.port}/api/relay/link/callback`);
  expect((await fetch(`${target.origin}${target.pathname}`)).status).toBe(200);
  const params = new URLSearchParams(target.hash.slice(1));
  const completed = await fetch(`${localBase}/api/relay/link/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${local.port}` },
    body: JSON.stringify(action === "approve" ? { code: params.get("code"), state: params.get("state") } : { error: params.get("error"), state: params.get("state") }),
  });
  return { status: completed.status, body: await json(completed) };
}

type Row = { name: string; remote: string; kind: string; account: string | null; deviceLabel: string | null; linkId: string | null; keyState: string; connection: string };
const rows = async () => (await json<{ gateways: Row[] }>(await fetch(`${localBase}/api/relay/link/metadata`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }))).gateways;

/** The key is read from the 0600 store of the local gateway, only to check that it works. The test prints it nowhere. */
async function storedKey(): Promise<string> {
  const saved = JSON.parse(await fs.readFile(localStorePath, "utf8")) as Array<{ name: string; token?: string }>;
  return saved.find((item) => item.name === "hub")!.token!;
}

const me = async (key: string) => (await fetch(`${remoteBase}/api/me`, { headers: { Authorization: `Bearer ${key}` } })).status;
const deviceStates = async () => json<Array<{ name: string; connected: boolean; status: string }>>(await fetch(`${localBase}/api/relay/device-links`));

const durableRoute = "/api/me/durable-mode";
const toggleDurable = (base: string, enabled: boolean, sessionCookie?: string) => fetch(base + durableRoute, {
  method: "PUT",
  headers: { "content-type": "application/json", ...(sessionCookie && { Cookie: sessionCookie }) },
  body: JSON.stringify({ enabled }),
});

beforeAll(async () => {
  // Real gateways reconnect and re-read their links sooner, so an outage costs milliseconds rather than seconds.
  vi.stubEnv("YOPLAI_DEVICE_LINK_RECONNECT_MIN_MS", "100");
  vi.stubEnv("YOPLAI_DEVICE_LINK_RECONNECT_MAX_MS", "500");
  vi.stubEnv("YOPLAI_DEVICE_LINK_CHECK_MS", "250");
  vi.stubEnv("YOPLAI_RELAY_LIST_TIMEOUT_MS", "1000");
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-link-http-"));
  catalog = await startCatalog();
  const gateways = [
    startGateway("remote", "remote"),
    startGateway("local", "local"),
    startGateway("plain", "local"),
  ] as const;
  // Let all startups settle so teardown sees every spawned gateway.
  await Promise.allSettled(gateways);
  [remote, local, plain] = await Promise.all(gateways);
  remoteBase = `http://127.0.0.1:${remote.port}`;
  localBase = `http://127.0.0.1:${local.port}`;
  localStorePath = path.join(local.home, ".yoplai", "remote-gateways.json");
  vi.stubEnv("YOPLAI_HOME", path.dirname(localStorePath));
  connectCli = await import("../cli/connect.js");
  forwarder = await startForwarder();
  linkedRemote = forwarder.base;
  cookie = await signUp("alice@example.test");
}, 120_000);

afterAll(async () => {
  forwarder?.close();
  catalog?.close();
  for (const { child } of started) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue;
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  await sleep(300);
  await fs.rm(tmpDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function startCatalog() {
  const state = { requests: 0 };
  const server = http.createServer((request, response) => {
    state.requests += 1;
    if (request.url === "/catalog.json") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(release.catalog));
    } else if (request.url === "/sample.tgz") {
      response.end(release.bundle);
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  const release = fixtureRelease(base, fixtureVersion);
  return { base, release, state, close: () => { server.closeAllConnections(); server.close(); } };
}

/**
 * A forwarder between the local gateway and the remote. The local gateway links to this address, so every request and
 * the device socket pass through it. It names a new client address on each request, as a reverse proxy does, so the
 * remote start limit of five a minute for each source does not stop a suite that links many times. It can also pass
 * a token request to the remote and then drop the answer, which is how a lost first exchange looks.
 */
async function startForwarder() {
  const state = { dropTokenAnswer: false, dropped: 0, catalogRequests: 0 };
  let counter = 0;
  const server = http.createServer((request, response) => {
    if (request.url === catalogPath || request.url?.startsWith(`${catalogPath}/`)) state.catalogRequests += 1;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      void (async () => {
        const headers: Record<string, string> = { accept: "application/json", "x-forwarded-for": `10.1.${(++counter >> 8) & 255}.${counter & 255}` };
        for (const name of ["content-type", "authorization"]) {
          const value = request.headers[name];
          if (typeof value === "string") headers[name] = value;
        }
        const upstream = await fetch(`${remoteBase}${request.url}`, {
          method: request.method,
          headers,
          body: request.method === "GET" || request.method === "HEAD" ? undefined : Buffer.concat(chunks),
          redirect: "manual",
        });
        if (state.dropTokenAnswer && request.url === "/api/auth/gateway-link/token") {
          state.dropped += 1;
          request.socket.destroy();
          return;
        }
        response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
        response.end(Buffer.from(await upstream.arrayBuffer()));
      })().catch(() => request.socket.destroy());
    });
  });
  // The device link is a WebSocket. The forwarder copies the upgrade request and then the bytes in both directions.
  server.on("upgrade", (request, socket, head) => {
    const upstream = net.connect(remote.port, "127.0.0.1", () => {
      const lines = [`${request.method} ${request.url} HTTP/1.1`];
      for (let i = 0; i < request.rawHeaders.length; i += 2) lines.push(`${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}`);
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    socket.on("close", () => upstream.destroy());
    upstream.on("close", () => socket.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    state,
    base: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

describe("browser link between two real gateways", () => {
  it("relays subagent progress and actions only to the linked owner", async () => {
    const ownerCookie = await signUp("survey-owner@example.test");
    const guestCookie = await signUp("survey-guest@example.test");
    const account = async (sessionCookie: string) =>
      (await json<{ user: { id: string } }>(await fetch(remoteBase + "/api/auth/get-session", {
        headers: { Cookie: sessionCookie },
      }))).user.id;
    const owner = await account(ownerCookie);
    const guest = await account(guestCookie);
    const remotePost = (pathname: string, sessionCookie: string, body: object, method = "POST") =>
      fetch(remoteBase + pathname, {
        method, headers: { Cookie: sessionCookie, "content-type": "application/json" }, body: JSON.stringify(body),
      });
    for (const id of [owner, guest]) {
      expect((await remotePost("/api/admin/users/" + id, cookie, { approved: true }, "PATCH")).status).toBe(200);
    }
    for (const [name, sessionCookie] of [["survey-owner", ownerCookie], ["survey-guest", guestCookie]]) {
      const response = await startLink(name);
      expect(response.status).toBe(201);
      const attempt = await json<Attempt>(response);
      expect(await browser(attempt.consentUrl, "approve", sessionCookie)).toMatchObject({ body: { status: "linked" } });
      expect((await toggleDurable(remoteBase, true, sessionCookie)).status).toBe(200);
    }
    const thread = await remotePost("/api/agents/pom/threads", ownerCookie, {});
    expect(thread.status).toBe(201);
    const { id: threadId } = await json<{ id: string }>(thread);
    const sockets: WebSocket[] = [];
    const subscribe = async (message: object) => {
      const ws = new WebSocket(localBase.replace("http:", "ws:") + "/ws");
      sockets.push(ws);
      const frames: WsSubagentChangedEvent[] = [];
      ws.on("message", (data) => frames.push(JSON.parse(data.toString())));
      await once(ws, "open");
      ws.send(JSON.stringify(message));
      return frames;
    };
    const route = (link: string) => localBase + "/api/agents/" + encodeURIComponent("pom@" + link) + "/subagents";
    try {
      const mainPage = await subscribe({ type: "subscribeFeed", agentId: "pom@survey-owner", limit: 20 });
      const threadPage = await subscribe({ type: "subscribe", agentId: "pom@survey-owner", sessionKey: "main",
        sessionId: "durable-main", deviceChat: "session:thread:" + threadId });
      const guestPage = await subscribe({ type: "subscribeFeed", agentId: "pom@survey-guest", limit: 20 });
      await vi.waitFor(() => {
        expect(mainPage).toContainEqual(expect.objectContaining({ type: "feed_snapshot" }));
        expect(guestPage).toContainEqual(expect.objectContaining({ type: "feed_snapshot" }));
      }, { timeout: 5000 });

      const started = once(remote.child, "message");
      remote.child.send({ subagentOwner: owner, threadId });
      const [run] = await started as [{ id: string }];
      const event = expect.objectContaining({ type: "subagent_changed", agentId: "pom@survey-owner", runId: run.id, status: "running" });
      await vi.waitFor(async () => {
        expect(mainPage.filter((frame) => frame.runId === run.id).length).toBeGreaterThan(1);
        expect(threadPage).toContainEqual(event);
        const response = await fetch(route("survey-owner") + "?conversation=thread:" + threadId);
        expect(response.status).toBe(200);
        expect(await json(response)).toMatchObject({
          items: [{ id: run.id, agentId: "pom@survey-owner", status: "running",
            updates: [{ text: "Running git status", kind: "tool" }] }],
        });
      }, { timeout: 5000 });
      expect(await json(await fetch(route("survey-owner") + "?conversation=main"))).toEqual({ items: [] });
      expect(await json(await fetch(route("survey-guest") + "?conversation=thread:" + threadId))).toEqual({ items: [] });
      const logs = await fetch(route("survey-owner") + "/" + run.id + "/logs?since=0");
      expect(logs.status).toBe(200);
      expect(await json(logs)).toMatchObject({ events: expect.arrayContaining([expect.objectContaining({ type: "item.started" })]) });
      expect((await fetch(route("survey-guest") + "/" + run.id + "/logs")).status).toBe(404);
      const stop = (link: string) => fetch(route(link) + "/" + run.id + "/interrupt", { method: "POST" });
      expect((await stop("survey-guest")).status).toBe(404);
      const stopped = await stop("survey-owner");
      expect(stopped.status).toBe(200);
      expect(await json<SubagentRun>(stopped)).toMatchObject({ status: "interrupted", agentId: "pom@survey-owner" });
      await vi.waitFor(() => expect(mainPage).toContainEqual(expect.objectContaining({ type: "subagent_changed", runId: run.id, status: "interrupted" })));
      expect(guestPage.filter((frame) => frame.type === "subagent_changed")).toEqual([]);
    } finally {
      for (const socket of sockets) socket.close();
      const store = createFileRemoteGatewayStore(localStorePath);
      for (const name of ["survey-owner", "survey-guest"]) {
        await connectCli.disconnectRemoteGateway(name, {}, store, { gatewayBase: localBase });
      }
    }
  }, 20_000);

  it("uses linked account access for room HTTP and WebSocket requests", async () => {
    const guestCookie = await signUp("room-guest@example.test");
    const { user: guest } = await json<{ user: { id: string } }>(await fetch(remoteBase + "/api/auth/get-session", {
      headers: { Cookie: guestCookie },
    }));
    expect((await fetch(remoteBase + "/api/admin/users/" + guest.id, {
      method: "PATCH", headers: { Cookie: cookie, "content-type": "application/json" },
      body: JSON.stringify({ approved: true }),
    })).status).toBe(200);
    const response = await startLink("room-guest");
    expect(response.status).toBe(201);
    const attempt = await json<Attempt>(response);
    expect(await browser(attempt.consentUrl, "approve", guestCookie)).toMatchObject({ body: { status: "linked" } });

    const create = await fetch(remoteBase + "/api/rooms", {
      method: "POST", headers: { Cookie: cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "Shared orchard" }),
    });
    expect(create.status).toBe(201);
    const { id } = await json<{ id: string }>(create);
    const raw = remoteBase + "/api/rooms/" + id;
    const roomId = id + "@room-guest";
    const linked = localBase + "/api/relay/gateways/room-guest/api/rooms/" + encodeURIComponent(roomId);
    const share = (shares: object[]) => fetch(raw + "/sharing", {
      method: "PATCH", headers: { Cookie: cookie, "content-type": "application/json" },
      body: JSON.stringify({ shares }),
    });
    try {
      expect((await fetch(linked)).status).toBe(404);
      expect((await share([{ kind: "user", id: guest.id, mode: "read" }])).status).toBe(200);
      expect(await json(await fetch(linked))).toMatchObject({ id: roomId, role: "read" });
      expect((await fetch(linked + "/notes", {
        method: "PUT", headers: { Origin: "http://127.0.0.1:" + (local.port + 1), "content-type": "application/json" },
        body: JSON.stringify({ text: "Attempt" }),
      })).status).toBe(403);

      const ws = new WebSocket(localBase.replace("http:", "ws:") + "/ws");
      try {
        const frames: unknown[] = [];
        ws.on("message", (data) => frames.push(JSON.parse(data.toString())));
        await once(ws, "open");
        ws.send(JSON.stringify({ type: "subscribeRoomFeed", roomId }));
        await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({ type: "feed_snapshot", roomId })));
        expect((await share([])).status).toBe(200);
        await vi.waitFor(() => expect(frames).toContainEqual({ type: "feed_end", roomId, reason: "forbidden" }));
        expect((await fetch(linked)).status).toBe(404);
      } finally {
        ws.close();
      }
    } finally {
      await fetch(raw, { method: "DELETE", headers: { Cookie: cookie } });
      createFileRemoteGatewayStore(localStorePath).remove("room-guest");
    }
  }, 20_000);

  it("advertises the link on both sides", async () => {
    expect(await json(await fetch(`${remoteBase}/api/capabilities`))).toMatchObject({ multiUser: true, gatewayLink: { version: 1, method: "loopback-pkce" } });
    expect(await json(await fetch(`${localBase}/api/capabilities`))).toMatchObject({ multiUser: false, relayLink: { available: true } });
  });

  it("links from the command line with a browser sign-in and no key copied by hand", async () => {
    const printed: string[] = [];
    const store = createFileRemoteGatewayStore(localStorePath);
    let browserDone: Promise<{ status: number; body: Record<string, unknown> }> | undefined;
    const linked = await connectCli.linkWithBrowser(linkedRemote, { name: "hub", openBrowser: true }, {
      gatewayBase: localBase,
      print: (line) => printed.push(line),
      open: (url) => {
        browserDone = browser(url, "approve");
      },
    });
    expect(linked).toEqual({ name: "hub" });
    expect((await browserDone)?.body).toEqual({ status: "linked" });
    expect(store.list()).toHaveLength(1);
    const [saved] = store.list();
    // The key is left out of the compared object, so a failure never prints it.
    const { token, ...visible } = saved;
    expect(token).toBeTruthy();
    expect(visible).toMatchObject({ name: "hub", url: linkedRemote, managed: { account: { email: "alice@example.test" } } });
    expect((await fs.stat(localStorePath)).mode & 0o777).toBe(0o600);
    // The printed text holds the consent address and no secret.
    expect(printed.join("\n")).toContain(`${linkedRemote}/gateway-link?request=`);
    expect(printed.join("\n").includes(token!)).toBe(false);
  });

  it("gives the local gateway a working key", async () => {
    const key = await storedKey();
    expect(key.startsWith("gl_")).toBe(true);
    expect(await me(key)).toBe(200);
    // The device link of the local gateway signs in to the remote with that key.
    const states = await until(async () => {
      const current = await deviceStates();
      return current.find((state) => state.name === "hub" && state.connected) ? current : false;
    });
    expect(states.find((state) => state.name === "hub")).toMatchObject({ connected: true, status: "connected" });
    // Remote agents show on the local gateway through the linked key.
    const agents = await json<Array<{ id: string }>>(await fetch(`${localBase}/api/agents`));
    expect(agents.map((agent) => agent.id)).toContain("pom@hub");
  });

  it("pushes Durable mode through the link key only to the consenting account", async () => {
    const bobCookie = await signUp("bob@example.test");
    const { user: bob } = await json<{ user: { id: string } }>(await fetch(remoteBase + "/api/auth/get-session", {
      headers: { Cookie: bobCookie },
    }));
    expect((await fetch(remoteBase + "/api/admin/users/" + bob.id, {
      method: "PATCH",
      headers: { "content-type": "application/json", Cookie: cookie },
      body: JSON.stringify({ approved: true }),
    })).status).toBe(200);
    const bobSave = await toggleDurable(remoteBase, false, bobCookie);
    expect(bobSave.status).toBe(200);
    const bobBefore = await json(bobSave);

    const result = await toggleDurable(localBase, true);
    expect(result.status).toBe(200);
    const saved = await json(result);
    expect(saved).toEqual({ enabled: true, updatedAt: expect.any(String) });
    const readRemote = async (sessionCookie: string) => {
      const response = await fetch(remoteBase + durableRoute, { headers: { Cookie: sessionCookie } });
      expect(response.status).toBe(200);
      return json(response);
    };
    expect(await readRemote(cookie)).toEqual(saved);
    expect(await readRemote(bobCookie)).toEqual(bobBefore);
  });

  it("shows the saved link after a reload, with key state apart from connection state, and no secret", async () => {
    const response = await fetch(`${localBase}/api/relay/link/metadata`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const text = await response.text();
    expect(text.includes(await storedKey())).toBe(false);
    const [row] = (JSON.parse(text) as { gateways: Row[] }).gateways;
    expect(row).toMatchObject({ name: "hub", remote: linkedRemote, kind: "browser", account: "alice@example.test", keyState: "active", connection: "connected" });
    expect(row.linkId).toBeTruthy();
    expect(row.deviceLabel).toBeTruthy();
  });

  it("refuses the callback origin for anything but the completion", async () => {
    const origin = `http://127.0.0.1:${local.port}`;
    expect((await startLink("other", origin)).status).toBe(403);
    expect((await fetch(`${localBase}/api/relay/link/metadata`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: "{}" })).status).toBe(403);
    expect((await fetch(`${localBase}/api/relay/link/disconnect`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ name: "hub" }) })).status).toBe(403);
    expect(await rows()).toHaveLength(1);
  });

  it("refuses a state that no attempt owns, and keeps the stored link", async () => {
    const before = await storedKey();
    const response = await fetch(`${localBase}/api/relay/link/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${local.port}` },
      body: JSON.stringify({ code: "synthetic-code", state: "s".repeat(43) }),
    });
    expect(response.status).toBe(404);
    expect((await storedKey()) === before).toBe(true);
  });

  it("ends a refused request as denied and keeps the stored link", async () => {
    const before = await storedKey();
    const attempt = await json<Attempt>(await startLink("hub"));
    expect((await browser(attempt.consentUrl, "deny")).body).toMatchObject({ status: "denied" });
    expect(await attemptStatus(attempt)).toMatchObject({ status: "denied" });
    expect((await storedKey()) === before).toBe(true);
    expect(await me(before)).toBe(200);
  });

  it("links again with a new key and the old key stops", async () => {
    const oldKey = await storedKey();
    const [before] = await rows();
    const attempt = await json<Attempt>(await startLink("hub"));
    expect((await browser(attempt.consentUrl, "approve")).body).toEqual({ status: "linked" });
    expect(await attemptStatus(attempt)).toMatchObject({ status: "linked" });
    const newKey = await storedKey();
    expect(newKey === oldKey).toBe(false);
    expect(await me(oldKey)).toBe(401);
    expect(await me(newKey)).toBe(200);
    const [after] = await rows();
    expect(after.linkId).toBe(before.linkId);
    await until(async () => (await deviceStates()).find((state) => state.name === "hub" && state.connected));
  });

  it("stops the device link when the owner revokes the key on the remote", async () => {
    const [row] = await rows();
    const key = await storedKey();
    const revoked = await fetch(`${remoteBase}/api/auth/gateway-link/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: remoteBase },
      body: JSON.stringify({ linkId: row.linkId }),
    });
    expect(revoked.status).toBe(200);
    expect(await me(key)).toBe(401);
    // The live socket closes, and the reconnect fails with a refused key.
    const state = await until(async () => {
      const current = (await deviceStates()).find((item) => item.name === "hub");
      return current && !current.connected && current.status === "unauthorized" ? current : false;
    }, 45_000);
    expect(state.status).toBe("unauthorized");
    expect((await rows())[0]).toMatchObject({ keyState: "rejected", connection: "unauthorized" });
  }, 60_000);

  it("links again after a revoke, then disconnects from the command line and revokes the key", async () => {
    const attempt = await json<Attempt>(await startLink("hub"));
    expect((await browser(attempt.consentUrl, "approve")).body).toEqual({ status: "linked" });
    const key = await storedKey();
    expect(await me(key)).toBe(200);
    const store = createFileRemoteGatewayStore(localStorePath);
    const message = await connectCli.disconnectRemoteGateway("hub", {}, store, { gatewayBase: localBase });
    expect(message).toContain("Revoked the key");
    expect(store.list()).toEqual([]);
    expect(await me(key)).toBe(401);
    // The device link manager reads the store every five seconds, so the link goes away within that time.
    await until(async () => (await deviceStates()).length === 0);
  }, 60_000);

  it("tells the user to revoke at the owner page after a lost first exchange, then links with a fresh start", async () => {
    forwarder.state.dropTokenAnswer = true;
    try {
      const first = await json<Attempt>(await startLink("lost"));
      const requestId = new URL(first.consentUrl).searchParams.get("request")!;
      // The remote makes the key, and the answer never reaches the local gateway.
      expect((await finishInBrowser(requestId, "approve")).body).toMatchObject({ status: "uncertain" });
      expect(forwarder.state.dropped).toBe(1);
      const status = await json<{ status: string; message: string; ownerPageUrl: string }>(
        await fetch(`${localBase}/api/relay/link/status/${first.attemptId}`, { headers: { "x-link-control": first.controlToken } })
      );
      expect(status).toMatchObject({ status: "uncertain", ownerPageUrl: `${linkedRemote}/account/gateway-links` });
      expect(status.message).toContain("/account/gateway-links");
      expect((JSON.parse(await fs.readFile(localStorePath, "utf8")) as Array<{ name: string }>).map((item) => item.name)).not.toContain("lost");

      // A fresh start repeats the instruction, and the remote consent page lists the key that nobody holds.
      const fresh = await json<Attempt & { recoveryNote?: string }>(await startLink("lost"));
      expect(fresh.recoveryNote).toContain("/account/gateway-links");
      const freshId = new URL(fresh.consentUrl).searchParams.get("request")!;
      const view = await json<{ sameDeviceLinks: Array<{ id: string; status: string }> }>(
        await fetch(`${remoteBase}/api/auth/gateway-link/requests/${freshId}`, { headers: { Cookie: cookie } })
      );
      const lost = view.sameDeviceLinks.filter((link) => link.status === "active");
      expect(lost).toHaveLength(1);

      // The owner revokes that link on the owner page, and the fresh start then links.
      const revoked = await fetch(`${remoteBase}/api/auth/gateway-link/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie, Origin: remoteBase },
        body: JSON.stringify({ linkId: lost[0].id }),
      });
      expect(revoked.status).toBe(200);
      forwarder.state.dropTokenAnswer = false;
      expect((await finishInBrowser(freshId, "approve")).body).toEqual({ status: "linked" });
      expect(await attemptStatus(fresh)).toMatchObject({ status: "linked" });
      const saved = JSON.parse(await fs.readFile(localStorePath, "utf8")) as Array<{ name: string; token: string }>;
      expect(await me(saved.find((item) => item.name === "lost")!.token)).toBe(200);
    } finally {
      forwarder.state.dropTokenAnswer = false;
    }
  }, 60_000);

  it("links a remote with no sign-in at once, with no key and no consent page", async () => {
    const plainBase = `http://127.0.0.1:${plain.port}`;
    const response = await startLink("open", undefined, plainBase);
    expect(response.status, response.status === 200 ? undefined : `${await response.text()}\n${plain.output()}`).toBe(200);
    expect(await json(response)).toEqual({ status: "linked", name: "open" });
    const saved = JSON.parse(await fs.readFile(localStorePath, "utf8")) as Array<{ name: string; url: string; token?: string; managed?: unknown }>;
    const open = saved.find((item) => item.name === "open");
    expect(open?.url).toBe(plainBase);
    expect(open?.token).toBeUndefined();
    expect(open?.managed).toBeUndefined();
    const status = await fetch(`${localBase}/api/relay/gateways/open/api/runtimes/status?refresh=1`);
    expect(status.status).toBe(200);
    expect(Array.isArray(await json(status))).toBe(true);
  }, 120_000);

  it("saves Durable mode while a gateway is offline and catches it up on reconnect", async () => {
    const plainBase = `http://127.0.0.1:${plain.port}`;
    await until(async () => (await deviceStates()).some((state) => state.name === "open" && state.connected));
    expect((await toggleDurable(localBase, false)).status).toBe(200);
    expect(await json(await fetch(plainBase + durableRoute + "?local=1"))).toMatchObject({ enabled: false });
    await json(await fetch(localBase + durableRoute));

    const exited = once(plain.child, "exit", { signal: AbortSignal.timeout(5_000) });
    process.kill(-plain.child.pid!, "SIGKILL");
    await exited;
    const saved = await toggleDurable(localBase, true);
    expect(saved.status).toBe(200);
    expect(await json(saved)).toMatchObject({ enabled: true, unsynced: ["open"] });
    expect(await json(await fetch(localBase + durableRoute))).toMatchObject({ enabled: true, unsynced: ["open"] });

    plain = await startGateway("plain", "local", plain.port);
    // Read only the remote before checking the device, so device GET cannot repair the setting.
    await until(async () => {
      const setting = await json(await fetch(plainBase + durableRoute + "?local=1"));
      return setting.enabled === true;
    }, 10_000);
    const synced = await json(await fetch(localBase + durableRoute));
    expect(synced).toMatchObject({ enabled: true });
    expect(synced).not.toHaveProperty("unsynced");
  }, 45_000);

  it("refuses a plain http address that is not a literal loopback address, before any request", async () => {
    const response = await startLink("bad", undefined, "http://localhost:9");
    expect(response.status).toBe(400);
    expect(await json(response)).toMatchObject({ error: "invalid_remote" });
  });

  it("allows linked administration only within the linked account's current role", async () => {
    const staffCookie = await signUp("harbor-admin@example.test");
    const memberCookie = await signUp("harbor-member@example.test");
    const accountId = async (sessionCookie: string) => {
      const session = await fetch(remoteBase + "/api/auth/get-session", { headers: { Cookie: sessionCookie } });
      return (await json<{ user: { id: string } }>(session)).user.id;
    };
    const staffId = await accountId(staffCookie);
    const memberId = await accountId(memberCookie);
    const users = "/api/admin/users";
    const teams = "/api/admin/teams";
    const management = "/api/admin/agent-management";
    const approveStaff = await fetch(remoteBase + users + "/" + staffId, {
      method: "PATCH", headers: { Cookie: cookie, "content-type": "application/json" },
      body: JSON.stringify({ approved: true, role: "admin" }),
    });
    expect(approveStaff.status).toBe(200);
    for (const [name, sessionCookie] of [["harbor-owner", cookie], ["harbor-admin", staffCookie], ["harbor-member", memberCookie]]) {
      const started = await startLink(name);
      expect(started.status).toBe(201);
      const attempt = await json<Attempt>(started);
      expect(await browser(attempt.consentUrl, "approve", sessionCookie)).toMatchObject({ body: { status: "linked" } });
    }
    const as = (name: string) => async (method: string, route: string, status: number, body?: object, headers?: Record<string, string>) => {
      const response = await fetch(`${localBase}/api/relay/gateways/harbor-${name}${route}`, {
        method, headers: { Origin: localBase, ...headers, ...(body ? { "content-type": "application/json" } : {}) },
        body: body && JSON.stringify(body),
      });
      expect(response.status, `${name}: ${method} ${route} — ${await response.clone().text()}`).toBe(status);
      return response;
    };
    const owner = as("owner");
    const admin = as("admin");
    const member = as("member");

    expect(await json(await owner("GET", users, 200))).toMatchObject({
      users: expect.arrayContaining([expect.objectContaining({ id: staffId, role: "admin" })]),
    });
    expect(await json(await owner("PATCH", users + "/" + memberId, 200, { approved: true }))).toMatchObject({
      user: { id: memberId, approved: true, role: "user" },
    });
    await admin("GET", users, 200);
    await admin("PATCH", users + "/" + memberId, 200, { approved: false });
    await owner("PATCH", users + "/" + memberId, 200, { approved: true });
    await admin("PATCH", users + "/" + memberId, 403, { role: "admin" });
    await owner("GET", users + "/no-team", 200);

    const { team } = await json<{ team: { id: string } }>(await owner("POST", teams, 201, { name: "Harbor crew" }));
    const teamAdmin = teams + "/" + team.id;
    const teamRead = "/api/teams/" + team.id;
    await owner("PATCH", teamAdmin, 200, { name: "Harbor watch" });
    await admin("PATCH", teamAdmin, 403, { name: "Other crew" });
    await owner("PUT", teamAdmin + "/members", 200, { mode: "list", userIds: [staffId] });
    expect(await json(await admin("GET", "/api/teams", 200))).toMatchObject({
      teams: expect.arrayContaining([expect.objectContaining({ id: team.id, name: "Harbor watch", canManage: true })]),
    });
    await admin("PATCH", teamAdmin, 200, { name: "Harbor pilots" });
    await admin("POST", teamAdmin + "/members/" + memberId, 200);
    expect(await json(await admin("GET", teamRead + "/members", 200))).toMatchObject({
      members: expect.arrayContaining([expect.objectContaining({ id: memberId })]),
    });
    await admin("DELETE", teamAdmin + "/members/" + memberId, 200);
    await owner("PATCH", "/api/admin/forks/pom/visibility", 200, { public: true });
    await owner("PUT", "/api/admin/forks/pom/teams", 200, { mode: "list", teamIds: [team.id] });
    expect(await json(await admin("GET", teamRead + "/agents", 200))).toMatchObject({
      teamId: team.id, forks: [expect.objectContaining({ forkAgentId: "pom", public: true })],
    });
    await owner("DELETE", teamAdmin + "/agents/pom", 200);
    expect(await json(await admin("GET", teamRead + "/agents", 200))).toMatchObject({ teamId: team.id, forks: [] });
    await admin("POST", teams, 403, { name: "Denied crew" });
    await admin("GET", teamAdmin + "/delete-preview", 403);
    await admin("DELETE", teamAdmin, 403);
    await admin("GET", management, 403);
    await admin("PUT", management, 403, { mode: "admin" });

    const subagents = "/api/admin/subagents";
    expect(await json(await owner("GET", subagents, 200))).toMatchObject({ available: true, builtinModels: true, profiles: [] });
    await owner("PUT", subagents + "/builtin-models", 200, { enabled: false });
    expect(await json(await owner("GET", subagents, 200))).toMatchObject({ builtinModels: false });
    await owner("PUT", subagents + "/builtin-models", 200, { enabled: true });
    const profiles = subagents + "/profiles";
    await owner("POST", profiles, 200, { profile: { name: "linked-scout", cli: "codex" } });
    await owner("PUT", profiles + "?name=linked-scout", 200, { profile: { name: "linked-review", cli: "codex" } });
    await owner("DELETE", profiles + "?name=linked-review", 200);
    expect(await json(await owner("GET", subagents, 200))).toMatchObject({ profiles: [] });
    await owner("GET", subagents + "/models", 200);
    await member("GET", subagents, 403);
    await member("PUT", subagents + "/builtin-models", 403, { enabled: false });

    const currentMode = await json<{ mode: string }>(await owner("GET", management, 200));
    expect(await json(await owner("PUT", management, 200, { mode: "admin" }))).toMatchObject({ mode: "admin" });
    expect(await json(await owner("GET", management, 200))).toMatchObject({ mode: "admin" });
    await owner("PUT", management, 200, { mode: currentMode.mode });

    const cliRuntimes = "/api/admin/cli-runtimes";
    await admin("GET", cliRuntimes, 403);
    await admin("PUT", cliRuntimes, 403, { level: "anyone", warningAccepted: true });
    expect(await json(await owner("GET", cliRuntimes, 200))).toEqual({ mode: "off", source: "default", locked: false });
    expect(await json(await owner("PUT", cliRuntimes, 409, { level: "admin" }))).toEqual({ error: "warning_required" });
    expect(await json(await owner("PUT", cliRuntimes, 200, { level: "admin", warningAccepted: true }))).toEqual({ mode: "admin", source: "ui", locked: false });
    expect(await json(await owner("GET", cliRuntimes, 200))).toMatchObject({ mode: "admin" });
    await owner("PUT", cliRuntimes, 200, { level: "off" });
    const cliStatus = "/api/runtimes/status";
    await owner("GET", cliStatus, 404);
    await owner("PUT", cliRuntimes, 200, { level: "superadmin", warningAccepted: true });
    expect(Array.isArray(await json(await owner("GET", cliStatus + "?refresh=1", 200)))).toBe(true);
    await admin("GET", cliStatus, 404);
    await member("GET", cliStatus, 404);
    await owner("PUT", cliRuntimes, 200, { level: "off" });

    await member("GET", users + "?role=superadmin", 403, undefined, {
      "x-yoplai-auth-context": Buffer.from(JSON.stringify({ user: { id: staffId, role: "superadmin" }, session: { id: "fixture", userId: staffId } })).toString("base64url"),
      "x-yoplai-role": "superadmin",
    });
    await member("PATCH", users + "/" + memberId, 403, { role: "superadmin" });
    await member("GET", users + "/no-team", 403);
    await member("POST", teams, 403, { name: "Denied crew" });
    await member("PATCH", teamAdmin, 403, { name: "Denied rename" });
    await member("DELETE", teamAdmin, 403);
    await member("GET", teamAdmin + "/delete-preview", 403);
    await member("PUT", teamAdmin + "/members", 403, { mode: "all" });
    await member("POST", teamAdmin + "/members/" + memberId, 403);
    await member("DELETE", teamAdmin + "/members/" + staffId, 403);
    await member("GET", management, 403);
    await member("GET", "/api/admin/cli-runtimes", 403);
    await member("PUT", management, 403, { mode: "admin" });
    await member("GET", teamRead + "/members", 200);
    await member("GET", teamRead + "/agents", 200);

    await owner("POST", "/api/admin/impersonate/start", 405, { targetUserId: memberId });
    expect(await json(await owner("PATCH", users + "/" + staffId, 200, { role: "user" }))).toMatchObject({
      user: { id: staffId, role: "user" },
    });
    await admin("GET", users, 403);
    await admin("PATCH", teamAdmin, 403, { name: "Denied after demotion" });
    await owner("GET", teamAdmin + "/delete-preview", 200);
    await owner("DELETE", teamAdmin, 200);
    await owner("GET", teamRead + "/members", 404);
  });

  it("uses the destination role for catalog requests and rejects a wrong origin before forwarding", async () => {
    const memberCookie = await signUp("member@example.test");
    for (const [name, sessionCookie] of [["catalog-admin", cookie], ["catalog-member", memberCookie]]) {
      const response = await startLink(name);
      expect(response.status).toBe(201);
      const attempt = await json<Attempt>(response);
      expect(await browser(attempt.consentUrl, "approve", sessionCookie)).toEqual({ status: 200, body: { status: "linked" } });
      expect(await attemptStatus(attempt)).toMatchObject({ status: "linked" });
    }

    const request = (name: string, method: string, suffix = "", origin?: string) =>
      fetch(`${localBase}/api/relay/gateways/${name}${catalogPath}${suffix}`, {
        method, headers: origin ? { Origin: origin } : undefined,
      });
    const admin = (method: string, suffix?: string, origin?: string) => request("catalog-admin", method, suffix, origin);
    const installed = path.join(remote.home, ".yoplai", "extensions", "sample");
    const readRecord = () => fs.readFile(path.join(installed, ".install.json"), "utf8");
    const liveRoute = () => fetch(`${remoteBase}/api/sample`, { headers: { Cookie: cookie } });

    const list = await admin("GET");
    expect(list.status).toBe(200);
    const available = { id: "sample", state: "available" };
    expect(await json(list)).toMatchObject({ entries: [available] });
    const refresh = await admin("POST", "/refresh");
    expect(refresh.status, await refresh.clone().text()).toBe(200);
    expect(await json(refresh)).toMatchObject({ entries: [available] });

    const beforeOrigin = forwarder.state.catalogRequests;
    const refusedOrigin = await admin("POST", "/sample/install", `http://127.0.0.1:${local.port + 2}`);
    expect(refusedOrigin.status).toBe(403);
    expect(forwarder.state.catalogRequests).toBe(beforeOrigin);
    await expect(fs.stat(installed)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await liveRoute()).status).toBe(404);

    const install = await admin("POST", "/sample/install", `http://127.0.0.1:${local.port + 1}`);
    expect(install.status, await install.clone().text()).toBe(200);
    expect(await json(install)).toMatchObject({ id: "sample", state: "installed" });
    const record = await readRecord();
    expect(JSON.parse(record)).toMatchObject({ id: "sample", version: fixtureVersion, sha256: catalog.release.entry.sha256 });
    const files = (await fs.readdir(installed)).sort();
    const bundle = await fs.readFile(path.join(installed, "index.js"), "utf8");
    const live = await liveRoute();
    expect(live.status).toBe(200);
    expect(await live.text()).toBe(fixtureVersion);

    const beforeMember = catalog.state.requests;
    const beforeMemberForwards = forwarder.state.catalogRequests;
    for (const [method, suffix] of [["GET", ""], ["POST", "/refresh"], ["POST", "/sample/install"], ["DELETE", "/sample"]]) {
      const refused = await request("catalog-member", method, suffix);
      expect(refused.status).toBe(403);
      expect(await json(refused)).toEqual({ error: "Only a superadmin can use the catalog." });
    }
    expect(catalog.state.requests).toBe(beforeMember);
    expect(forwarder.state.catalogRequests).toBe(beforeMemberForwards + 4);
    expect((await fs.readdir(installed)).sort()).toEqual(files);
    expect(await fs.readFile(path.join(installed, "index.js"), "utf8")).toBe(bundle);
    expect(await readRecord()).toBe(record);
    const unchanged = await liveRoute();
    expect(unchanged.status).toBe(200);
    expect(await unchanged.text()).toBe(fixtureVersion);

    const remove = await admin("DELETE", "/sample");
    expect(remove.status).toBe(200);
    expect(await json(remove)).toEqual({ ok: true });
    await expect(fs.stat(installed)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await liveRoute()).status).toBe(404);
  }, 30_000);

  it("restores mixed sidebar slots across a device restart and syncs an offline save on reconnect", async () => {
    const route = "/api/me/sidebar-order";
    const plainBase = `http://127.0.0.1:${plain.port}`;
    const save = async (agentIds: string[]) => {
      const response = await fetch(localBase + route, {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ agentIds }),
      });
      expect(response.status).toBe(200);
      return json(response);
    };
    const stop = async (gateway: Running) => {
      const exited = once(gateway.child, "exit", { signal: AbortSignal.timeout(5_000) });
      process.kill(-gateway.child.pid!, "SIGKILL");
      await exited;
    };

    createFileRemoteGatewayStore(localStorePath).remove("open");
    const linkName = "sidebar-peer";
    expect(await json(await startLink(linkName, undefined, plainBase))).toEqual({ status: "linked", name: linkName });
    await until(async () => (await deviceStates()).some((state) => state.name === linkName && state.connected));
    await stop(plain);

    const agentIds = ["pom@sidebar-peer", "pom"];
    const saved = await save(agentIds);
    expect(saved).toMatchObject({ agentIds, updatedAt: expect.any(String) });
    expect(await json(await fetch(localBase + route))).toEqual(saved);
    await stop(local);
    local = await startGateway("local", "local", local.port);
    expect(await json(await fetch(localBase + route))).toEqual(saved);

    plain = await startGateway("plain", "local", plain.port);
    const synced = await until(async () => {
      const peer = await json(await fetch(plainBase + route + "?local=1"));
      return peer.updatedAt === saved.updatedAt && peer;
    }, 10_000);
    expect(synced).toEqual({ agentIds: ["pom"], pinned: [], groups: [], updatedAt: saved.updatedAt });
    expect(await json(await fetch(localBase + route))).toEqual(saved);
  }, 45_000);
});
