import fs from "node:fs/promises";
import { get, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { GatewayConfigSchema, type Extension } from "@yoplai/shared";
import { z } from "zod";
import { writeTestV3Config } from "../test-utils/v3-config.js";

const NS = "/api/relay/extension-views";
const PAGE = "/x/interview/guide/form-one";
const UI = "http://127.0.0.1:3000";
const BEARER = "fixture-linked-bearer";
const UI_HEADERS = { origin: UI, "content-type": "application/json", "sec-fetch-site": "same-origin" };
const NAVIGATION = { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" };
const OPAQUE = { origin: "null", "content-type": "text/plain;charset=UTF-8" };
const originalRequest = globalThis.Request;
const originalResponse = globalThis.Response;

let home: string;
let localServer: Server | undefined;
let remoteServer: Server | undefined;
let local: string;
let remote: string;
let relay: typeof import("../relay/state.js");
let pageCount: number;
let submitted: string | undefined;
let pageReply: (() => Response | Promise<Response>) | undefined;
let assistPause: (() => Promise<void>) | undefined;
const calls: Array<{ method: string; path: string; authorization: string | null; cookie: string | null; forwarded: string | null }> = [];

async function listen(fetch: (request: Request) => Response | Promise<Response>): Promise<{ server: Server; url: string }> {
  const { serve } = await import("@hono/node-server");
  const server = serve({ fetch, hostname: "127.0.0.1", port: 0 }) as Server;
  if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "extension-views-http-"));
  vi.stubEnv("YOPLAI_HOME", home);
  await writeTestV3Config(home, { agents: [{ id: "local" }] });
  vi.resetModules();

  const { ExtensionRuntime } = await import("../extensions/runtime.js");
  const { createExtensionPageRoutes } = await import("../extensions/page-routes.js");
  const config = GatewayConfigSchema.parse({ agents: [] });
  const runtime = new ExtensionRuntime();
  const interview: Extension = {
    id: "interview", displayName: "Interview", description: "Fixture", dependencies: [], routePrefixes: [],
    configSchema: z.object({}), validateConfig: () => ({ valid: true, errors: [] }),
    registerRoutes() {}, async start() {}, async stop() {}, capabilities: () => [],
    tokenAuthenticatedRoutes: ["load", "draft", "submit", "assist"].map((op) => ({ method: "POST", path: `/guide/form-one/${op}` })),
    registerPageRoutes(app) {
      app.get("/guide/form-one", (c) => pageReply?.() ?? c.html(`<h1>Project choices</h1><p>fixture-form-token-${++pageCount}</p>`, 200, {
        "access-control-allow-origin": "*", "set-cookie": "fixture=remote", "x-remote-header": BEARER,
      }));
      app.post("/guide/form-one/private", (c) => c.json({ private: true }));
      for (const op of ["load", "draft", "submit", "assist"]) {
        app.post(`/guide/form-one/${op}`, async (c) => {
          const body = await c.req.json<{ token?: string; answer?: string }>();
          if (pageCount === 0 || body.token !== `fixture-form-token-${pageCount}`) return c.json({ error: "invalid_token" }, 401);
          if (op === "assist") await assistPause?.();
          if (op === "submit") submitted = body.answer;
          return c.json({ ok: true, operation: op }, 200, { "access-control-allow-origin": "*", "set-cookie": "fixture=remote", "x-remote-header": BEARER });
        });
      }
    },
  };
  runtime.publish([interview, { ...interview, id: "multiUser", registerPageRoutes: undefined }]);
  const remoteApp = new Hono().route("/x", createExtensionPageRoutes({
    getRuntime: () => runtime,
    getConfig: () => config,
    authenticate: async (request) => request.headers.get("authorization") === `Bearer ${BEARER}` || request.headers.get("cookie") === "fixture=owner" ? { user: { id: "owner" } } : null,
  }));
  ({ server: remoteServer, url: remote } = await listen((request) => {
    calls.push({ method: request.method, path: new URL(request.url).pathname, authorization: request.headers.get("authorization"),
      cookie: request.headers.get("cookie"), forwarded: request.headers.get("x-forwarded-for") });
    return remoteApp.fetch(request);
  }));

  relay = await import("../relay/state.js");
  const { app } = await import("./index.js");
  ({ server: localServer, url: local } = await listen(app.fetch));
});

afterAll(async () => {
  for (const server of [localServer, remoteServer]) {
    if (!server) continue;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  Object.defineProperty(globalThis, "Request", { value: originalRequest });
  Object.defineProperty(globalThis, "Response", { value: originalResponse });
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

beforeEach(() => {
  relay.configureRelay("127.0.0.1", false);
  relay.getRemoteGatewayStore().remove("fixture");
  relay.getRemoteGatewayStore().save({ name: "fixture", url: remote, token: BEARER });
  calls.length = 0;
  pageCount = 0;
  submitted = undefined;
  pageReply = undefined;
  assistPause = undefined;
});

const prepare = (url = PAGE, headers: Record<string, string> = UI_HEADERS, gateway = "fixture") =>
  fetch(`${local}${NS}`, { method: "POST", headers, body: JSON.stringify({ gateway, extensionId: "interview", url }) });

async function openView() {
  const response = await prepare();
  expect(response.status).toBe(201);
  return await response.json() as { handle: string; pageUrl: string; expiresAt: string; gateway: string };
}

const page = (url: string, headers: Record<string, string> = NAVIGATION) => fetch(`${local}${url}`, { headers, redirect: "manual" });
const post = (url: string, body: Record<string, unknown> = {}, headers: Record<string, string> = OPAQUE) =>
  fetch(`${local}${url}`, { method: "POST", headers, body: JSON.stringify(body), redirect: "manual" });

function rawGet(target: string, headers: Record<string, string>) {
  return new Promise<Response>((resolve, reject) => {
    const { hostname, port } = new URL(local);
    get({ hostname, port, path: target, headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve(new Response(new Uint8Array(Buffer.concat(chunks)), {
        status: response.statusCode,
        headers: response.headers as Record<string, string>,
      })));
      response.on("error", reject);
    }).on("error", reject);
  });
}

async function expectError(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

it("prepares locally and loads a fresh sandboxed extension page on every navigation", async () => {
  const before = Date.now();
  const opened = await openView();
  expect(opened.handle).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(opened.gateway).toBe("fixture");
  expect(opened.pageUrl).toBe(`${NS}/${opened.handle}/x/interview/guide/form-one`);
  expect(Date.parse(opened.expiresAt)).toBeGreaterThanOrEqual(before + 28_800_000);
  expect(Date.parse(opened.expiresAt)).toBeLessThanOrEqual(Date.now() + 28_800_000);
  expect(JSON.stringify(opened)).not.toContain(BEARER);
  expect(calls).toEqual([]);

  const response = await page(opened.pageUrl, { ...NAVIGATION, cookie: "local=fixture", "x-forwarded-for": "127.0.0.1" });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(response.headers.get("content-security-policy")).toBe([
    "sandbox allow-scripts allow-forms allow-downloads allow-modals allow-popups allow-popups-to-escape-sandbox",
    "default-src 'none'", `script-src 'unsafe-inline' ${UI}/d-assets/`, `style-src 'unsafe-inline' ${UI}/d-assets/`,
    `font-src data: ${UI}/d-assets/`, "img-src data: blob:", `connect-src ${UI}${NS}/${opened.handle}/`,
    "frame-src 'none'", "worker-src 'none'", "base-uri 'none'", "object-src 'none'", "form-action 'none'", "frame-ancestors 'self'",
  ].join("; "));
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  for (const header of ["set-cookie", "access-control-allow-origin", "access-control-allow-credentials", "x-remote-header"]) {
    expect(response.headers.has(header)).toBe(false);
  }
  const html = await response.text();
  expect(html).toContain("fixture-form-token-1");
  expect(html + JSON.stringify([...response.headers])).not.toContain(BEARER);
  expect(await (await page(opened.pageUrl)).text()).toContain("fixture-form-token-2");
  expect(calls).toEqual(Array.from({ length: 2 }, () => ({
    method: "GET", path: "/x/interview/guide/form-one", authorization: `Bearer ${BEARER}`, cookie: null, forwarded: null,
  })));
});

it("forwards form operations with the form token and strips linked and browser credentials", async () => {
  const { pageUrl } = await openView();
  const html = await (await page(pageUrl)).text();
  const token = /fixture-form-token-\d+/.exec(html)?.[0];
  expect(token).toBe("fixture-form-token-1");
  const headers = { ...OPAQUE, authorization: `Bearer ${BEARER}`, cookie: "fixture=owner", "x-forwarded-for": "127.0.0.1" };

  for (const op of ["load", "draft", "submit"]) {
    const response = await post(`${pageUrl}/${op}`, { token, answer: "Pilot" }, headers);
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("null");
    expect(response.headers.get("vary")).toBe("Origin");
    expect(response.headers.get("access-control-allow-credentials")).toBeNull();
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("x-remote-header")).toBeNull();
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ ok: true, operation: op });
    expect(body + JSON.stringify([...response.headers])).not.toContain(BEARER);
  }
  expect(submitted).toBe("Pilot");
  await expectError(await post(`${pageUrl}/draft`), 401, "remote_unauthorized");
  await expectError(await post(`${pageUrl}/private`, { token }, headers), 401, "remote_unauthorized");
  expect(calls.slice(1)).toEqual(["load", "draft", "submit", "draft", "private"].map((op) => ({
    method: "POST", path: `/x/interview/guide/form-one/${op}`, authorization: null, cookie: null, forwarded: null,
  })));
});

it("releases only from the issuing origin and treats another release as success", async () => {
  const { handle, pageUrl } = await openView();
  await expectError(await post(`${NS}/release`, { handle }, { ...UI_HEADERS, origin: "http://localhost:3000" }), 403, "forbidden");
  expect((await page(pageUrl)).status).toBe(200);
  expect((await post(`${NS}/release`, { handle }, UI_HEADERS)).status).toBe(200);
  expect((await post(`${NS}/release`, { handle }, UI_HEADERS)).status).toBe(200);
  const expired = await page(pageUrl);
  expect(expired.status).toBe(410);
  expect(expired.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
  expect(await expired.text()).toContain("This view expired. Reload to get a new view.");
  await expectError(await post(`${pageUrl}/draft`), 410, "extension_view_expired");
  expect(calls).toHaveLength(1);
});

it("confines dispatch to the prepared page and a single operation segment", async () => {
  const { handle, pageUrl } = await openView();
  for (const url of [
    "/x/another/form-one", "/x/interview/../another/form-one", "/x/interview/guide/%2e%2e/form-one",
    "/x/interview/guide%2fform-one", "/x/interview/guide/form-one?q=1", "/x/interview/guide/form-one#part", "/api/agents",
  ]) await expectError(await prepare(url), 400, "invalid_extension_view_request");

  for (const url of [
    `${NS}/${handle}/x/interview/guide/form-two`,
    `${NS}/${handle}/x/another/guide/form-one`,
    `${NS}/${handle}/api/agents`,
    `${pageUrl}/../other`, `${pageUrl}/%2e%2e/other`, `${pageUrl}/%2Fdraft`, `${pageUrl}/%252Fdraft`,
    `${pageUrl}/draft/extra`, `${pageUrl}/${"x".repeat(65)}`, `${pageUrl}/draft?x=1`,
  ]) {
    await expectError(await post(url), 404, "invalid_extension_view_route");
  }
  await expectError(await page(`${pageUrl}/load`), 404, "invalid_extension_view_route");
  for (const url of [`/API/relay/Extension-Views/${handle}${PAGE}`, `/api//relay//extension-views/${handle}${PAGE}`, `/api/relay%2Fextension%252Dviews/${handle}${PAGE}`]) {
    const refusal = await page(url, { ...NAVIGATION, origin: UI });
    await expectError(refusal, 404, "invalid_extension_view_route");
    expect(refusal.headers.has("access-control-allow-origin")).toBe(false);
  }
  expect(calls).toEqual([]);

  const navigation = await rawGet(`${pageUrl}/../form-one`, { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" });
  expect(navigation.status).toBe(200);
  expect(calls.map(({ path }) => path)).toEqual(["/x/interview/guide/form-one"]);
});

it("redacts and refuses a raw viewer target that normalizes outside the namespace", async () => {
  const { handle } = await openView();
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    const refusal = await rawGet(`${NS}/../${handle}/unmatched`, { origin: UI });
    expect(refusal.headers.has("access-control-allow-origin")).toBe(false);
    await expectError(refusal, 404, "invalid_extension_view_route");
    expect(log.mock.calls).toEqual([[expect.stringMatching(/^--> GET \/api\/relay\/extension-views\/\[redacted\] 404 \d+ms$/)]]);
    expect(calls).toEqual([]);
  } finally {
    log.mockRestore();
  }
});

it("refuses browser requests that fail origin, method, format, navigation or relay checks", async () => {
  const { pageUrl } = await openView();
  await expectError(await prepare(PAGE, { ...UI_HEADERS, origin: "https://foreign.example.test" }), 403, "untrusted_origin");
  await expectError(await prepare(PAGE, { ...UI_HEADERS, "sec-fetch-site": "same-site" }), 403, "same_origin_required");
  await expectError(await prepare(PAGE, { ...UI_HEADERS, "content-type": "text/plain" }), 415, "json_required");
  await expectError(await prepare(PAGE, UI_HEADERS, "missing"), 404, "unknown_gateway");
  await expectError(await post(`${pageUrl}/draft`, {}, { ...OPAQUE, origin: UI }), 403, "opaque_origin_required");
  await expectError(await post(`${pageUrl}/draft`, {}, { ...OPAQUE, "content-type": "application/json" }), 415, "text_plain_required");
  await expectError(await page(pageUrl, {}), 403, "navigation_required");
  await expectError(await fetch(`${local}${pageUrl}`, { method: "PUT" }), 405, "method_not_allowed");
  const relayBlocked = await page(pageUrl, { ...NAVIGATION, "x-forwarded-for": "192.0.2.5" });
  expect(relayBlocked.status).toBe(403);
  expect(relayBlocked.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
  expect(await relayBlocked.text()).toContain("Linked gateway views are unavailable in this app session.");
  relay.configureRelay("127.0.0.1", true);
  await expectError(await prepare(), 403, "relay_unavailable");
  const operationBlocked = await post(`${pageUrl}/draft`);
  expect(operationBlocked.headers.get("access-control-allow-origin")).toBe("null");
  await expectError(operationBlocked, 403, "relay_unavailable");
  expect(calls).toEqual([]);
});

it("expires unknown handles, elapsed views, and links saved with a new generation", async () => {
  const elapsed = await openView();
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(elapsed.expiresAt));
  try {
    await expectError(await post(`${elapsed.pageUrl}/load`), 410, "extension_view_expired");
  } finally {
    clock.mockRestore();
  }
  const oldLink = await openView();
  const store = relay.getRemoteGatewayStore();
  store.remove("fixture");
  store.save({ name: "fixture", url: remote, token: BEARER });
  expect((await page(oldLink.pageUrl)).status).toBe(410);
  expect((await page(`${NS}/${"z".repeat(43)}${PAGE}`)).status).toBe(410);
  expect(calls).toEqual([]);
});

it("caps the store at 128 views and makes room when one is released", async () => {
  const first = await openView();
  for (let i = 1; i < 128; i++) {
    const response = await prepare();
    expect(response.status).toBe(201);
    await response.json();
  }
  await expectError(await prepare(), 429, "too_many_extension_views");
  expect((await post(`${NS}/release`, { handle: first.handle }, UI_HEADERS)).status).toBe(200);
  expect((await prepare()).status).toBe(201);
  expect(calls).toEqual([]);
});

it("returns sandboxed status pages for login redirects, forbidden pages, other redirects and offline gateways", async () => {
  const { pageUrl } = await openView();
  for (const [reply, status, message] of [
    [() => new Response(null, { status: 302, headers: { location: "/login?returnTo=fixture" } }), 401, "remote_unauthorized"],
    [() => new Response("private", { status: 403 }), 403, "forbidden"],
    [() => new Response(null, { status: 302, headers: { location: "/elsewhere" } }), 502, "invalid_remote_response"],
  ] as const) {
    pageReply = reply;
    const response = await page(pageUrl);
    expect(response.status).toBe(status);
    expect(response.headers.has("location")).toBe(false);
    expect(response.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
    expect(await response.text()).toContain(`data-error="${message}"`);
  }
  expect(calls.map(({ path }) => path)).toEqual(Array(3).fill("/x/interview/guide/form-one"));
  const offline = await listen(() => new Response(null));
  await new Promise<void>((resolve) => offline.server.close(() => resolve()));
  relay.getRemoteGatewayStore().save({ name: "fixture", url: offline.url, token: BEARER });
  const unavailable = await page((await openView()).pageUrl);
  expect(unavailable.status).toBe(502);
  expect(await unavailable.text()).toContain("The linked gateway is offline.");
});

it("lets assist outlast the page deadline and recovers from a stalled page", async () => {
  const { pageUrl } = await openView();
  await (await page(pageUrl)).text();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const assisting = deferred<void>();
    assistPause = () => new Promise<void>((resolve) => {
      setTimeout(resolve, 35_000);
      assisting.resolve();
    });
    const assist = post(`${pageUrl}/assist`, { token: "fixture-form-token-1" });
    await assisting.promise;
    await vi.advanceTimersByTimeAsync(35_000);
    const reply = await assist;
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ ok: true, operation: "assist" });

    const loading = deferred<void>();
    const stalled = deferred<Response>();
    pageReply = () => { loading.resolve(); return stalled.promise; };
    const pending = page(pageUrl);
    await loading.promise;
    await vi.advanceTimersByTimeAsync(30_000);
    const expired = await pending;
    expect(expired.status).toBe(504);
    expect(await expired.text()).toContain("The linked gateway took too long to respond.");
    stalled.resolve(new Response(null));
    pageReply = undefined;
    expect((await page(pageUrl)).status).toBe(200);
  } finally {
    vi.useRealTimers();
  }
});
