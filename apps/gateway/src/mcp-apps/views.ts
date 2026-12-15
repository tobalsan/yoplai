import * as viewContext from "./view-context.js";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { Readable } from "node:stream";
import { serve } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { DURABLE_MAIN_SESSION_ID, type GatewayConfig } from "@mage/shared";
import { durableModeFor } from "../durable-mode/resolve.js";
import { isSafeSessionId } from "../history/sessions.js";
import { readMcpAppRecord } from "./capture.js";
import { createFileAppProvider, fileResourceDomains, fileViewerMeta } from "./file-provider.js";
import { fileViewerHtml } from "./file-viewer-page.js";
import { getMediaFileMetadata, resolveMediaFilePath } from "../media/metadata.js";
import { logInfo, logWarn } from "../logging.js";
import { accessLogger } from "../server/access-log.js";
import { fetchRemoteWithRedirects } from "../relay/remote.js";
import { getLinkedGateways, resolveRemoteAgent } from "../relay/state.js";
import type { RemoteGateway } from "../relay/store.js";
import type { ExtensionRuntime } from "../extensions/runtime.js";

type SessionScope = { agentId: string; sessionId: string; ownerUserId?: string | null };
type TicketScope = SessionScope & { appsOrigin: string; chatOrigin: string; expiresAt: number };
type ViewTicket = TicketScope & { kind: "view"; html: string; policy: string };
type LinkedFile = {
  gateway: Pick<RemoteGateway, "name" | "url" | "generation">;
  agentId: string;
  filename: string;
  mimeType: string;
};
type FileTicket = TicketScope & { kind: "file"; fileId: string; linked?: LinkedFile };
type Ticket = ViewTicket | FileTicket;
const tickets = new Map<string, Ticket>();
const pendingViews = new Set<SessionScope & { revoked: boolean }>();
let listener: ReturnType<typeof serve> | undefined;
let listening = false;
const DEFAULT_CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; connect-src 'none'; frame-src 'none'; base-uri 'self'; object-src 'none'";

export function appsAvailable(): boolean {
  return listening;
}

export function revokeMcpAppSession(scope: SessionScope): void {
  viewContext.clearSession(scope);
  for (const pending of pendingViews) {
    if (pending.agentId === scope.agentId && pending.sessionId === scope.sessionId && (pending.ownerUserId ?? null) === (scope.ownerUserId ?? null)) pending.revoked = true;
  }
  for (const [id, ticket] of tickets) {
    if (ticket.agentId === scope.agentId && ticket.sessionId === scope.sessionId && (ticket.ownerUserId ?? null) === (scope.ownerUserId ?? null)) tickets.delete(id);
  }
}

/** `onBindError` runs when the listener fails. The packaged app uses it to stop, because Apps views need the port. */
export function startAppsListener(config: GatewayConfig, host: string, onBindError?: (error: Error) => void): () => void {
  listening = false;
  const app = new Hono();
  app.use("*", accessLogger());
  for (const kind of ["sandbox", "content"] as const) {
    app.get(`/${kind}/:ticket`, (c) => {
      const ticket = tickets.get(c.req.param("ticket"));
      if (!ticket || ticket.kind !== "view" || ticket.expiresAt <= Date.now() || new URL(c.req.url).host !== new URL(ticket.appsOrigin).host) return c.notFound();
      c.header("Cache-Control", "no-store");
      c.header("X-Content-Type-Options", "nosniff");
      c.header("Referrer-Policy", "no-referrer");
      c.header("Content-Type", "text/html; charset=utf-8");
      if (kind === "content") {
        c.header("Content-Security-Policy", `${ticket.policy}; frame-ancestors ${ticket.chatOrigin} ${ticket.appsOrigin}`);
        c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
        return c.body(ticket.html);
      }
      c.header("Content-Security-Policy", `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'self'; frame-ancestors ${ticket.chatOrigin}`);
      return c.body(bootstrapPage(ticket, c.req.param("ticket")));
    });
  }
  app.get("/open/:ticket", async (c) => {
    const ticket = tickets.get(c.req.param("ticket"));
    if (!ticket || ticket.kind !== "file" || ticket.expiresAt <= Date.now() || new URL(c.req.url).host !== new URL(ticket.appsOrigin).host) return c.notFound();
    let response: ReturnType<typeof fileResponse>;
    let body: ReadableStream;
    if (ticket.linked) {
      response = fileResponse(ticket.linked);
      if (!response) return c.notFound();
      const stream = await streamLinkedFile(ticket.agentId, ticket.fileId, ticket.linked, c.req.raw.signal);
      if (!stream) return c.notFound();
      body = stream;
    } else {
      let file;
      try {
        const metadata = await getMediaFileMetadata(ticket.fileId);
        if (!metadata || metadata.agentId !== ticket.agentId) return c.notFound();
        response = fileResponse(metadata);
        if (!response) return c.notFound();
        file = await fs.open(await resolveMediaFilePath(metadata), "r");
        const stat = await file.stat();
        if (!stat.isFile()) { await file.close(); return c.notFound(); }
        c.header("Content-Length", String(stat.size));
        body = Readable.toWeb(file.createReadStream()) as ReadableStream;
      } catch { await file?.close(); return c.notFound(); }
    }
    c.header("Content-Type", response.contentType);
    c.header("Content-Security-Policy", response.policy);
    if (response.contentType === "application/pdf") c.header("Content-Disposition", "inline");
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    return c.body(body);
  });
  const server = serve({
    fetch: (request) => request.method === "GET" ? app.fetch(request) : new Response("Not Found", { status: 404 }),
    hostname: host, port: config.apps?.port ?? 4001,
  });
  listener = server;
  server.once("listening", () => { if (listener === server) listening = true; });
  server.on("error", (error) => {
    if (listener === server) listening = false;
    logWarn("MCP Apps listener unavailable", { outcome: "unavailable" });
    onBindError?.(error);
  });
  return () => {
    if (listener === server) { listening = false; listener = undefined; }
    tickets.clear();
    server.close();
  };
}

async function streamLinkedFile(agentId: string, fileId: string, linked: LinkedFile, signal: AbortSignal): Promise<ReadableStream | null> {
  const gateways = getLinkedGateways();
  const target = resolveRemoteAgent(agentId, gateways);
  const gateway = gateways.find(({ name }) => name === target.gateway);
  if (!gateway || gateway.name !== linked.gateway.name || gateway.url !== linked.gateway.url ||
    gateway.generation !== linked.gateway.generation || target.agentId !== linked.agentId) return null;
  try {
    const response = await fetchRemoteWithRedirects(gateway, `/api/media/download/${encodeURIComponent(fileId)}`, "download", { signal });
    if (response.ok) return response.body;
    await response.body?.cancel();
  } catch { /* The file or gateway is no longer reachable. */ }
  return null;
}

function bootstrapPage(ticket: ViewTicket, id: string): string {
  const chatOrigin = JSON.stringify(ticket.chatOrigin).replaceAll("<", "\\u003c");
  const contentUrl = JSON.stringify(`${ticket.appsOrigin}/content/${id}`).replaceAll("<", "\\u003c");
  return `<!doctype html><html><head><meta charset="utf-8"><title>MCP App sandbox</title><style>html,body,iframe{width:100%;height:100%;border:0;margin:0;display:block}body{overflow:hidden}</style></head><body><script>
(() => {
  'use strict';
  const chatOrigin = ${chatOrigin};
  const contentUrl = ${contentUrl};
  const appsOrigin = new URL(contentUrl).origin;
  if (parent === window || location.origin === chatOrigin) return;
  let inner;
  addEventListener('message', event => {
    const message = event.data;
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') return;
    const sandboxMessage = typeof message.method === 'string' && message.method.startsWith('ui/notifications/sandbox-');
    if (event.source === parent && event.origin === chatOrigin) {
      if (message.method === 'ui/notifications/sandbox-resource-ready') {
        if (inner) return;
        inner = document.createElement('iframe');
        inner.title = 'MCP App content';
        inner.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
        inner.src = contentUrl;
        document.body.append(inner);
      } else if (inner && !sandboxMessage) {
        inner.contentWindow.postMessage(message, appsOrigin);
      }
    } else if (inner && event.source === inner.contentWindow && event.origin === appsOrigin && !sandboxMessage) {
      parent.postMessage(message, chatOrigin);
    }
  });
  parent.postMessage({jsonrpc:'2.0', method:'ui/notifications/sandbox-proxy-ready', params:{}}, chatOrigin);
})();
</script></body></html>`;
}

function appsOrigin(config: GatewayConfig, chatOrigin: string): string | undefined {
  const chat = new URL(chatOrigin);
  const loopback = (hostname: string) => ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  // Local default: the other loopback host, as Dar does. tldraw treats `*.localhost` as production and stops rendering without a license.
  const port = config.apps?.port ?? 4001;
  const localDefault = chat.hostname === "localhost" || chat.hostname.endsWith(".localhost") ? `http://127.0.0.1:${port}`
    : ["127.0.0.1", "[::1]"].includes(chat.hostname) ? `http://localhost:${port}` : undefined;
  const candidate = config.apps?.origin ?? localDefault;
  if (!candidate || !/^https?:\/\/[^/?#]+$/i.test(candidate)) return undefined;
  try {
    const url = new URL(candidate);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash || url.hostname === chat.hostname) return undefined;
    if (url.protocol !== "https:" && !loopback(url.hostname) && !url.hostname.endsWith(".localhost")) return undefined;
    return url.origin;
  } catch { return undefined; }
}

async function ticketOrigin(config: GatewayConfig, c: Context): Promise<{ chatOrigin: string; origin: string } | { reason: string; status: 200 | 403 }> {
  const chatOrigin = c.req.header("Origin");
  const { getTrustedOrigins, getMultiUserRuntime } = await import("@mage/extension-multi-user");
  if (!chatOrigin || !getTrustedOrigins(config).includes(chatOrigin)) return { reason: "untrusted_origin", status: 403 };
  const cookiePolicy = getMultiUserRuntime()?.auth.options?.advanced;
  if (cookiePolicy?.crossSubDomainCookies?.enabled || cookiePolicy?.defaultCookieAttributes?.domain || Object.values(cookiePolicy?.cookies ?? {}).some((cookie) => cookie.attributes?.domain)) return { reason: "unsafe_cookie_domain", status: 200 };
  const origin = appsOrigin(config, chatOrigin);
  if (!origin || !appsAvailable()) return { reason: "apps_unavailable", status: 200 };
  return { chatOrigin, origin };
}

function storeTicket(ticket: Ticket): string {
  for (const [id, entry] of tickets) if (entry.expiresAt <= Date.now()) tickets.delete(id);
  if (tickets.size >= 512) { const oldest = tickets.keys().next().value; if (oldest) tickets.delete(oldest); }
  const id = randomBytes(32).toString("hex");
  tickets.set(id, ticket);
  return id;
}

function fileResponse(file: { filename: string; mimeType: string }): { contentType: string; policy: string } | undefined {
  let mime = file.mimeType?.split(";")[0].trim().toLowerCase();
  if (!mime || mime === "application/octet-stream") {
    const ext = file.filename.split(".").at(-1)?.toLowerCase() ?? "";
    const types: Record<string, string> = { pdf: "application/pdf", html: "text/html", htm: "text/html", md: "text/markdown", markdown: "text/markdown", json: "application/json", csv: "text/csv", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
    mime = types[ext] || (/^(txt|log|[cm]?[jt]sx?|py|rb|sh|bash|css|xml|ya?ml|toml|sql|rs|go|java|c|cpp|h)$/.test(ext) ? "text/plain" : "application/octet-stream");
  }
  if (mime === "text/html" || mime === "application/xhtml+xml") {
    const resources = fileResourceDomains.join(" ");
    return { contentType: "text/html", policy: `default-src 'none'; script-src 'unsafe-inline' ${resources}; style-src 'unsafe-inline' ${resources}; img-src data: ${resources}; font-src ${resources}; media-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox` };
  }
  if (mime === "application/pdf") return { contentType: mime, policy: "default-src 'none'; frame-ancestors 'none'; sandbox" };
  if (mime === "image/svg+xml") return { contentType: mime, policy: "default-src 'none'; style-src 'unsafe-inline'; sandbox" };
  if (/^image\/(png|jpeg|gif|webp)$/.test(mime)) return { contentType: mime, policy: "default-src 'none'; img-src 'self'" };
  if (mime === "text/markdown") return;
  if (mime.startsWith("text/") || /^(application\/(json|javascript|x-javascript|xml|yaml|x-yaml|sql|toml|x-sh|typescript))$/.test(mime) || /\+(json|xml)$/.test(mime)) return { contentType: "text/plain; charset=utf-8", policy: "default-src 'none'" };
}

type Csp = { connectDomains: string[]; resourceDomains: string[]; frameDomains: string[]; baseUriDomains: string[] };

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function viewPolicy(meta: unknown): { csp: Csp; policy: string; prefersBorder: boolean } {
  const ui = object(object(meta).ui);
  const declared = object(ui.csp);
  const csp: Csp = { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] };
  for (const key of Object.keys(csp) as Array<keyof Csp>) {
    const values = declared[key];
    if (!Array.isArray(values)) continue;
    for (const value of values) {
      let approved: string | undefined;
      try {
        // Scheme sources for document-created resources (for example, tldraw imports its code from blob: URLs).
        if (key === "resourceDomains" && (value === "blob:" || value === "data:")) approved = value;
        else if (typeof value === "string" && /^[a-z]+:\/\/[^/?#]+$/.test(value) && !/[\s*'";\\]/.test(value)) {
          const url = new URL(value);
          const validProtocol = ["https:", "wss:"].includes(url.protocol) || (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname) && /:[0-9]+$/.test(value));
          if (validProtocol && !url.username && !url.password && url.hostname) approved = value;
        }
      } catch { /* Invalid declared origins are discarded. */ }
      if (approved) {
        if (!csp[key].includes(approved)) csp[key].push(approved);
      } else logWarn("MCP Apps invalid CSP origin", { directive: key, outcome: "dropped" });
    }
  }
  let policy = DEFAULT_CSP;
  if (Object.values(csp).some((values) => values.length)) {
    const resources = csp.resourceDomains.length ? ` ${csp.resourceDomains.join(" ")}` : "";
    policy = `default-src 'none'; script-src 'self' 'unsafe-inline'${resources}; style-src 'self' 'unsafe-inline'${resources}; img-src 'self' data:${resources}; media-src 'self' data:${resources}`;
    if (resources) policy += `; font-src 'self'${resources}`;
    policy += `; connect-src ${csp.connectDomains.join(" ") || "'none'"}; frame-src ${csp.frameDomains.join(" ") || "'none'"}; base-uri ${csp.baseUriDomains.join(" ") || "'self'"}; object-src 'none'`;
  }
  return { csp, policy, prefersBorder: ui.prefersBorder === true };
}

function issueView(
  scope: SessionScope,
  toolCallId: string,
  authorization: { chatOrigin: string; origin: string },
  data: { server: string; tool: string; args: unknown; result: unknown },
  content: { html: string; meta: unknown },
) {
  const { chatOrigin, origin } = authorization;
  const { csp, policy, prefersBorder } = viewPolicy(content.meta);
  const id = storeTicket({ ...scope, kind: "view", chatOrigin, appsOrigin: origin, html: content.html, policy, expiresAt: Date.now() + 3600_000 });
  logInfo("MCP Apps CSP", { viewer: scope.ownerUserId ?? null, agent: scope.agentId, session: scope.sessionId, toolCall: toolCallId, server: data.server, csp, policy });
  return { available: true, sandboxUrl: `${origin}/sandbox/${id}`, appsOrigin: origin, server: data.server, toolName: data.tool, args: data.args, result: data.result, csp, prefersBorder };
}

function appHtml(contents: unknown): { html: string; meta: unknown } | undefined {
  if (!Array.isArray(contents) || contents.length !== 1) return;
  const content = object(contents[0]);
  if (content.mimeType !== "text/html;profile=mcp-app") return;
  const maxHtmlBytes = 5 * 1024 * 1024;
  let html = typeof content.text === "string" ? content.text : undefined;
  if (html === undefined && typeof content.blob === "string" && content.blob.length <= Math.ceil(maxHtmlBytes / 3) * 4 && content.blob.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(content.blob)) {
    const bytes = Buffer.from(content.blob, "base64");
    if (bytes.byteLength <= maxHtmlBytes) html = bytes.toString("utf8");
  }
  if (html === undefined || Buffer.byteLength(html) > maxHtmlBytes) return;
  return { html, meta: content._meta };
}

/** Only the local viewer bundle is eligible. The linked gateway still authorizes and serves file reads. */
export async function createRelayedFileView(
  config: GatewayConfig,
  c: Context,
  scope: SessionScope,
  toolCallId: string,
  data: unknown,
): Promise<Response | undefined> {
  const record = object(data);
  const uri = object(object(record.result).structuredContent).uri;
  if (record.server !== "yoplai" || typeof uri !== "string" || !/^yoplai-file:\/\/[^/]+$/.test(uri)) return;
  const authorization = await ticketOrigin(config, c);
  if ("reason" in authorization) {
    if (authorization.status === 403) return c.json({ error: authorization.reason }, 403);
    return c.json({ available: false, reason: authorization.reason });
  }
  if (c.req.raw.signal.aborted) return c.json({ available: false, reason: "aborted" });
  return c.json(issueView(scope, toolCallId, authorization, {
    server: record.server, tool: typeof record.tool === "string" ? record.tool : "send_file",
    args: record.args, result: record.result,
  }, { html: fileViewerHtml, meta: fileViewerMeta }));
}

/** Issue a local file URL for a record already authorized by the linked gateway. */
export async function createRelayedFileOpen(
  getConfig: () => GatewayConfig,
  c: Context,
  scope: SessionScope,
  source: { gateway: RemoteGateway; agentId: string },
  readData: () => Promise<unknown>,
): Promise<Response | undefined> {
  const pending = { ...scope, revoked: false };
  pendingViews.add(pending);
  try {
    const record = object(await readData());
    const { uri, filename, mimeType } = object(object(record.result).structuredContent);
    if (record.server !== "yoplai" || typeof uri !== "string" || !/^yoplai-file:\/\/[^/]+$/.test(uri)) return;
    const authorization = await ticketOrigin(getConfig(), c);
    if ("reason" in authorization) {
      if (authorization.status === 403) return c.json({ error: authorization.reason }, 403);
      return c.json({ available: false, reason: authorization.reason });
    }
    if (typeof filename !== "string" || typeof mimeType !== "string") return c.json({ available: false, reason: "file_unavailable" });
    if (!fileResponse({ filename, mimeType })) return c.json({ available: false, reason: "unsupported_type" });
    if (pending.revoked) return c.json({ available: false, reason: "session_deleted" });
    if (c.req.raw.signal.aborted) return c.json({ available: false, reason: "aborted" });
    const { chatOrigin, origin } = authorization;
    const { name, url, generation } = source.gateway;
    const id = storeTicket({
      ...scope, kind: "file", chatOrigin, appsOrigin: origin, expiresAt: Date.now() + 3600_000,
      fileId: uri.slice("yoplai-file://".length),
      linked: { gateway: { name, url, generation }, agentId: source.agentId, filename, mimeType },
    });
    return c.json({ url: `${origin}/open/${id}` });
  } finally {
    pendingViews.delete(pending);
  }
}

/** Check the chat origin before reading HTML from the linked gateway. */
export async function createRelayedMcpView(
  config: GatewayConfig,
  c: Context,
  scope: SessionScope,
  toolCallId: string,
  data: unknown,
  readResource: (uri: string) => Promise<unknown>,
): Promise<Response | undefined> {
  const { server, tool, resourceUri, args, result } = object(data);
  // Stored core views keep their server identity across upgrades.
  if (typeof server !== "string" || server === "yoplai" || typeof tool !== "string" || typeof resourceUri !== "string") return;
  const authorization = await ticketOrigin(config, c);
  if ("reason" in authorization) {
    if (authorization.status === 403) return c.json({ error: authorization.reason }, 403);
    return c.json({ available: false, reason: authorization.reason });
  }
  if (c.req.raw.signal.aborted) return c.json({ available: false, reason: "aborted" });
  const rpc = await readResource(resourceUri);
  if (c.req.raw.signal.aborted) return c.json({ available: false, reason: "aborted" });
  if (rpc === undefined) return;
  const response = object(rpc);
  if (response.jsonrpc !== "2.0" || response.id !== 1 || "error" in response) {
    const { reason } = object(object(response.error).data);
    return c.json({ available: false, reason: typeof reason === "string" ? reason : "upstream" });
  }
  const content = appHtml(object(response.result).contents);
  if (!content) return c.json({ available: false, reason: "invalid_resource" });
  return c.json(issueView(scope, toolCallId, authorization, { server, tool, args, result }, content));
}

async function readJson(request: Request, maxBytes: number, signal?: AbortSignal): Promise<unknown> {
  signal?.throwIfAborted();
  if (Number(request.headers.get("content-length")) > maxBytes) throw new RangeError("request_too_large");
  const reader = request.body?.getReader();
  if (!reader) return null;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new RangeError("request_too_large");
      }
      chunks.push(value);
    }
  } finally { signal?.removeEventListener("abort", cancel); reader.releaseLock(); }
  signal?.throwIfAborted();
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function mcpError(error: unknown): { reason: string; authorizeUrl?: string } {
  const shaped = object(error);
  const reasons = ["unknown_agent", "unknown_server", "unknown_tool", "not_app_visible", "not_connected", "needs_reconnect", "timeout", "aborted", "upstream", "too_large"];
  if (shaped.name === "McpAppsError" && typeof shaped.reason === "string" && reasons.includes(shaped.reason)) {
    return { reason: shaped.reason, ...(typeof shaped.authorizeUrl === "string" ? { authorizeUrl: shaped.authorizeUrl } : {}) };
  }
  return { reason: "upstream" };
}

async function deadline<T>(requestSignal: AbortSignal, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const stopped = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
  });
  const abort = (reason: "timeout" | "aborted") => controller.abort(Object.assign(new Error("MCP Apps request failed"), { name: "McpAppsError", reason }));
  const onAbort = () => abort("aborted");
  const timer = setTimeout(() => abort("timeout"), 30_000);
  requestSignal.addEventListener("abort", onAbort, { once: true });
  if (requestSignal.aborted) onAbort();
  try {
    return await Promise.race([stopped, Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return operation(controller.signal);
    })]);
  } finally {
    clearTimeout(timer);
    requestSignal.removeEventListener("abort", onAbort);
  }
}

export function createMcpAppRoutes(deps: {
  getConfig: () => GatewayConfig;
  getRuntime: () => ExtensionRuntime;
  getUserId: (c: Context) => Promise<string | undefined>;
  resolveHistoryFile: (params: { userId?: string; agentId: string; sessionId: string }) => Promise<string | null>;
}): Hono {
  const app = new Hono();
  app.post("/agents/:agentId/sessions/:sessionId/mcp-apps/:toolCallId/:operation", async (c) => {
    const startedAt = Date.now();
    const agentId = c.req.param("agentId"), toolCallId = c.req.param("toolCallId");
    const requestedSessionId = c.req.param("sessionId");
    const operation = c.req.param("operation");
    let pending: (SessionScope & { revoked: boolean }) | undefined;
    const audit: Record<string, unknown> = { viewer: null, agent: agentId, session: requestedSessionId, toolCall: toolCallId, server: null, method: operation, tool: null, resource: null, outcome: "not_found" };
    try {
      const userId = await deps.getUserId(c);
      audit.viewer = userId ?? null;
      const main = requestedSessionId === "main" || requestedSessionId === DURABLE_MAIN_SESSION_ID;
      const thread = requestedSessionId.startsWith("thread:");
      const durable = (main || thread) &&
        await durableModeFor(userId, deps.getConfig().agents.find((agent) => agent.id === agentId));
      if ((requestedSessionId === DURABLE_MAIN_SESSION_ID || thread) && !durable) return c.json({ error: "not_found" }, 404);
      const sessionId = durable && main ? DURABLE_MAIN_SESSION_ID : requestedSessionId;
      audit.session = sessionId;
      if (operation === "view" || operation === "open" || operation === "rpc") {
        pending = { agentId, sessionId, ownerUserId: userId, revoked: false };
        pendingViews.add(pending);
      }
      if (!isSafeSessionId(sessionId) || (!durable && !await deps.resolveHistoryFile({ userId, agentId, sessionId }))) return c.json({ error: "not_found" }, 404);
      const record = await readMcpAppRecord({ agentId, sessionId, ownerUserId: userId }, toolCallId);
      if (!record) return c.json({ error: "not_found" }, 404);
      Object.assign(audit, { server: record.server, tool: record.tool, resource: record.resourceUri });
      if (operation === "data") {
        audit.outcome = "ok";
        return c.json({ server: record.server, tool: record.tool, resourceUri: record.resourceUri, args: record.args, result: record.result });
      }
      const mcpApps = record.server === "yoplai" ? createFileAppProvider(record)
        : deps.getRuntime().getLoadedExtensions().find((extension) => extension.mcpApps)?.mcpApps;
      if (operation === "log") {
        let body: unknown;
        try { body = await deadline(c.req.raw.signal, (signal) => readJson(c.req.raw, 4096, signal)); }
        catch (error) { audit.outcome = "invalid_log"; return c.json({ error: "invalid_log" }, error instanceof RangeError ? 413 : 400); }
        const event = object(body);
        if (typeof event.level !== "string" || !["debug", "info", "notice", "warning", "warn", "error", "critical", "alert", "emergency"].includes(event.level) || typeof event.message !== "string" || event.message.length > 500) {
          audit.outcome = "invalid_log";
          return c.json({ error: "invalid_log" }, 400);
        }
        Object.assign(audit, { outcome: "ok", appLevel: event.level, message: event.message.replace(/\p{Cc}/gu, " ") });
        return c.json({ ok: true });
      }
      if (operation === "rpc") {
        let id: string | number | null = null;
        const response = (code: number, message: string, outcome: string) => {
          audit.outcome = outcome;
          return c.json({ jsonrpc: "2.0", id, error: { code, message } });
        };
        try {
          return await deadline(c.req.raw.signal, async (signal) => {
            const body = await readJson(c.req.raw, 1024 * 1024, signal);
            const request = object(body);
            if (typeof request.id === "string" || typeof request.id === "number" || request.id === null) id = request.id;
            if (Array.isArray(body) || request.jsonrpc !== "2.0" || !("id" in request) || (request.id !== null && typeof request.id !== "string" && typeof request.id !== "number") || typeof request.method !== "string") return response(-32600, "Invalid Request", "invalid_request");
            audit.method = request.method;
            if (request.method === "ui/update-model-context") {
              if (record.server === "yoplai") return response(-32601, "Method not found", "method_not_found");
              audit.size = 0;
              const params = object(request.params);
              if (params !== request.params || (params.content !== undefined && !Array.isArray(params.content)) || (params.structuredContent !== undefined && object(params.structuredContent) !== params.structuredContent)) return response(-32602, "Invalid params", "invalid_params");
              const text: string[] = [];
              for (const block of params.content as unknown[] ?? []) {
                const content = object(block);
                if (typeof content.type !== "string" || (content.type === "text" && typeof content.text !== "string")) return response(-32602, "Invalid params", "invalid_params");
                if (content.type === "text") {
                  if (typeof content.text === "string" && content.text.trim()) text.push(content.text.trim());
                  continue;
                }
                const resource = object(content.resource);
                const valid = ((content.type === "image" || content.type === "audio") && typeof content.data === "string" && typeof content.mimeType === "string") ||
                  (content.type === "resource_link" && typeof content.uri === "string" && typeof content.name === "string") ||
                  (content.type === "resource" && typeof resource.uri === "string" && (typeof resource.text === "string" || typeof resource.blob === "string"));
                if (!valid) return response(-32602, "Invalid params", "invalid_params");
              }
              if (params.structuredContent) text.push(JSON.stringify(params.structuredContent));
              const value = text.join("\n\n");
              const size = Buffer.byteLength(value, "utf8");
              audit.size = size;
              if (size > 16 * 1024) return response(-32602, "Context exceeds 16 KiB", "too_large");
              const scope = { agentId, sessionId, ownerUserId: userId };
              const viewKey = record.server + "\n" + record.resourceUri;
              if (pending?.revoked) return response(-32000, "Session deleted", "session_deleted");
              signal.throwIfAborted();
              if (value) viewContext.set(scope, viewKey, value);
              else viewContext.clear(scope, viewKey);
              Object.assign(audit, { size, outcome: value ? "set" : "cleared" });
              return c.json({ jsonrpc: "2.0", id, result: {} });
            }
            if (!["tools/call", "resources/read"].includes(request.method)) return response(-32601, "Method not found", "method_not_found");
            const params = object(request.params);
            if (request.method === "tools/call" && (typeof params.name !== "string" || !params.name || (params.arguments !== undefined && (params.arguments === null || typeof params.arguments !== "object" || Array.isArray(params.arguments))))) return response(-32602, "Invalid params", "invalid_params");
            if (request.method === "resources/read" && (typeof params.uri !== "string" || !params.uri)) return response(-32602, "Invalid params", "invalid_params");
            if (!mcpApps) throw Object.assign(new Error("MCP Apps unavailable"), { name: "McpAppsError", reason: "not_connected" });
            signal.throwIfAborted();
            const context = { agentId, ...(userId ? { userId } : {}), signal };
            Object.assign(audit, request.method === "tools/call" ? { tool: params.name, resource: null } : { tool: null, resource: params.uri });
            const result = request.method === "tools/call"
              ? await mcpApps.callTool(context, record.server, params.name as string, object(params.arguments))
              : await mcpApps.readResource(context, record.server, params.uri as string);
            audit.outcome = "ok";
            return c.json({ jsonrpc: "2.0", id, result });
          });
        } catch (error) {
          if (error instanceof RangeError) { audit.outcome = "request_too_large"; return c.json({ error: "request_too_large" }, 413); }
          if (error instanceof SyntaxError) return response(-32700, "Parse error", "parse_error");
          const data = mcpError(error);
          audit.outcome = data.reason;
          return c.json({ jsonrpc: "2.0", id, error: { code: -32000, message: "MCP Apps request failed", data } });
        }
      }
      if (operation !== "view" && operation !== "open") return c.notFound();
      const unavailable = (reason: string) => { audit.outcome = reason; return c.json({ available: false, reason }); };
      const authorization = await ticketOrigin(deps.getConfig(), c);
      if ("reason" in authorization) {
        if (authorization.status === 403) { audit.outcome = authorization.reason; return c.json({ error: authorization.reason }, 403); }
        return unavailable(authorization.reason);
      }
      const { chatOrigin, origin } = authorization;
      if (operation === "open") {
        const uri = object(record.result.structuredContent).uri;
        if (record.server !== "yoplai" || typeof uri !== "string" || !/^yoplai-file:\/\/[^/]+$/.test(uri)) return unavailable("file_unavailable");
        const fileId = uri.slice("yoplai-file://".length);
        const metadata = await getMediaFileMetadata(fileId).catch(() => null);
        if (!metadata || metadata.agentId !== record.agentId) return unavailable("file_unavailable");
        if (!fileResponse(metadata)) return unavailable("unsupported_type");
        if (pending?.revoked) return unavailable("session_deleted");
        if (c.req.raw.signal.aborted) return unavailable("aborted");
        const id = storeTicket({ kind: "file", agentId, sessionId, ownerUserId: userId, chatOrigin, appsOrigin: origin, fileId, expiresAt: Date.now() + 3600_000 });
        audit.outcome = "ok";
        return c.json({ url: `${origin}/open/${id}` });
      }
      if (!mcpApps) return unavailable("not_connected");
      let contents;
      try {
        ({ contents } = await deadline(c.req.raw.signal, (signal) => mcpApps.readResource({ agentId, ...(userId ? { userId } : {}), signal }, record.server, record.resourceUri)));
      } catch (error) { return unavailable(mcpError(error).reason); }
      const content = appHtml(contents);
      if (!content) return unavailable("invalid_resource");
      if (pending?.revoked) return unavailable("session_deleted");
      if (c.req.raw.signal.aborted) return unavailable("aborted");
      audit.outcome = "ok";
      return c.json(issueView({ agentId, sessionId, ownerUserId: userId }, toolCallId, authorization, record, content));
    } finally {
      if (pending) pendingViews.delete(pending);
      logInfo("MCP Apps operation", { ...audit, duration: Date.now() - startedAt });
    }
  });
  return app;
}
