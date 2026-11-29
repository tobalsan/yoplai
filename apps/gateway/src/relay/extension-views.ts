import { randomBytes } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { z } from "zod";
import { isExtensionPageUrl } from "@yoplai/shared";
import { EXTENSION_VIEW_NAMESPACE as NS, ownsExtensionViewPath } from "@yoplai/shared/secret-paths";
import { originalRequestPath } from "../server/request-target.js";
import { linkFingerprint } from "./dashboard-view-snapshots.js";
import {
  acquire, BodyTooLargeError, dashboardViewLimits, declaredLength, discard, LOCAL_HEADERS, localJson,
  mediaType, readBounded, readSmallBody, trustedUiRequest, withDeadline, type Fail,
} from "./dashboard-views.js";
import { fetchRemoteExact, isSafeRemotePath } from "./remote.js";
import { getLinkedGateways, isLoopbackForwardedFor, isRelayEnabled } from "./state.js";
import type { RemoteGateway } from "./store.js";

const TTL_MS = 8 * 60 * 60 * 1000;
const VIEW_LIMIT = 128;
const POST_DEADLINE_MS = 100_000;
const OPERATION_BYTES = 512 * 1024;
const JSON_BYTES = 1024 * 1024;
const PAGE_ROUTE = new RegExp(`^${NS}/([A-Za-z0-9_-]{43})(/x/.*)$`);
const OPERATION = /^[A-Za-z0-9_-]{1,64}$/;
const OPAQUE_CORS = { "Access-Control-Allow-Origin": "null", Vary: "Origin" };
const Prepare = z.object({ gateway: z.string(), extensionId: z.string().min(1), url: z.string().max(2048) }).strict();
const Release = z.object({ handle: z.string() }).strict();

type View = {
  gateway: string;
  link: string;
  origin: string;
  extensionId: string;
  pagePath: string;
  expiresAt: number;
};

const views = new Map<string, View>();
let cleanupTimer: NodeJS.Timeout | undefined;

function sweep(gateways = getLinkedGateways(), now = Date.now()): void {
  const links = new Map(gateways.map((gateway) => [gateway.name, linkFingerprint(gateway)]));
  let next = Infinity;
  for (const [handle, view] of views) {
    if (view.expiresAt <= now || links.get(view.gateway) !== view.link) views.delete(handle);
    else next = Math.min(next, view.expiresAt);
  }
  clearTimeout(cleanupTimer);
  cleanupTimer = Number.isFinite(next) ? setTimeout(sweep, Math.max(1, next - now)) : undefined;
  cleanupTimer?.unref();
}

const failJson: Fail = (status, error, extra, headers) => localJson(status, { error, ...extra }, headers);

function pageHeaders(origin?: string, handle?: string): Record<string, string> {
  const assets = origin ? ` ${origin}/d-assets/` : "";
  return {
    ...LOCAL_HEADERS,
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": [
      "sandbox allow-scripts allow-forms allow-downloads allow-modals allow-popups allow-popups-to-escape-sandbox",
      "default-src 'none'",
      `script-src 'unsafe-inline'${assets}`,
      `style-src 'unsafe-inline'${assets}`,
      `font-src data:${assets}`,
      "img-src data: blob:",
      `connect-src ${origin && handle ? `${origin}${NS}/${handle}/` : "'none'"}`,
      "frame-src 'none'",
      "worker-src 'none'",
      "base-uri 'none'",
      "object-src 'none'",
      "form-action 'none'",
      "frame-ancestors 'self'",
    ].join("; "),
  };
}

const statusMessages: Record<string, string> = {
  extension_view_expired: "This view expired. Reload to get a new view.",
  relay_unavailable: "Linked gateway views are unavailable in this app session.",
  gateway_offline: "The linked gateway is offline. Reload to try again.",
  remote_timeout: "The linked gateway took too long to respond. Reload to try again.",
  remote_unauthorized: "The linked gateway refused access. Check the gateway link and reload.",
  forbidden: "You don’t have access to this page on the linked gateway.",
  not_found: "The linked gateway couldn’t find this page.",
};

function pageFailure(headers: Record<string, string>): Fail {
  return (status, error, _extra, extraHeaders) => new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Extension view unavailable</title><p role="status" data-error="${error}">${statusMessages[error] ?? "The extension view is unavailable. Reload to try again."}</p></html>`,
    { status, headers: { ...headers, ...extraHeaders } },
  );
}

async function prepare(request: Request): Promise<Response> {
  const origin = trustedUiRequest(request);
  if (typeof origin !== "string") return origin;
  const body = await readSmallBody(request, "too_many_extension_view_requests");
  if (!Buffer.isBuffer(body)) return body;
  let input: z.infer<typeof Prepare>;
  try {
    input = Prepare.parse(JSON.parse(body.toString("utf8")));
    if (/[?#]/.test(input.url) || !isSafeRemotePath(input.url) || !isExtensionPageUrl(input.url, input.extensionId)) {
      return failJson(400, "invalid_extension_view_request");
    }
  } catch {
    return failJson(400, "invalid_extension_view_request");
  }
  const gateways = getLinkedGateways();
  const gateway = gateways.find((item) => item.name === input.gateway);
  if (!gateway) return failJson(404, "unknown_gateway");
  sweep(gateways);
  if (views.size >= VIEW_LIMIT) return failJson(429, "too_many_extension_views");
  const handle = randomBytes(32).toString("base64url");
  const expiresAt = Date.now() + TTL_MS;
  views.set(handle, { gateway: gateway.name, link: linkFingerprint(gateway), origin, extensionId: input.extensionId,
    pagePath: new URL(input.url, origin).pathname, expiresAt });
  if (!cleanupTimer) sweep(gateways);
  return localJson(201, { handle, pageUrl: `${NS}/${handle}${input.url}`, expiresAt: new Date(expiresAt).toISOString(), gateway: gateway.name });
}

async function releaseView(request: Request): Promise<Response> {
  const origin = trustedUiRequest(request);
  if (typeof origin !== "string") return origin;
  const body = await readSmallBody(request, "too_many_extension_view_requests");
  if (!Buffer.isBuffer(body)) return body;
  let handle: string;
  try {
    handle = Release.parse(JSON.parse(body.toString("utf8"))).handle;
  } catch {
    return failJson(400, "invalid_extension_view_request");
  }
  sweep();
  const view = views.get(handle);
  if (view && view.origin !== origin) return failJson(403, "forbidden");
  views.delete(handle);
  return localJson(200, { ok: true });
}

function remoteRefusal(response: Response, fail: Fail): Response | undefined {
  const status = response.status;
  if (status === 401 || status === 403 || status === 404) {
    discard(response.body);
    return fail(status, status === 401 ? "remote_unauthorized" : status === 403 ? "forbidden" : "not_found");
  }
  if (status >= 300 && status < 400) {
    discard(response.body);
    const location = response.headers.get("location");
    if (location) {
      try {
        if (new URL(location, response.url).pathname === "/login") return fail(401, "remote_unauthorized");
      } catch { /* An invalid location is refused below. */ }
    }
    return fail(502, "invalid_remote_response");
  }
  return undefined;
}

async function forwardView(request: Request, gateway: RemoteGateway, path: string, htmlHeaders?: Record<string, string>): Promise<Response> {
  const method = htmlHeaders ? "GET" : "POST";
  const fail = htmlHeaders ? pageFailure(htmlHeaders) : failJson;
  if (method === "POST" && (declaredLength(request.headers) ?? 0) > OPERATION_BYTES) {
    discard(request.body);
    return fail(413, "request_too_large");
  }
  const release = acquire(gateway.name);
  if (!release) {
    discard(request.body);
    return fail(429, "too_many_extension_view_requests", {}, { "Retry-After": "1" });
  }
  try {
    return await withDeadline(request, gateway, fail, async (signal) => {
      let body: Uint8Array<ArrayBuffer> | undefined;
      if (method === "POST") {
        try {
          body = new Uint8Array(await readBounded(request.body, OPERATION_BYTES, signal));
        } catch (error) {
          if (error instanceof BodyTooLargeError) return fail(413, "request_too_large");
          throw error;
        }
      }
      const accept = method === "GET" ? "text/html" : "application/json";
      const response = await fetchRemoteExact(gateway, path, {
        method, headers: method === "GET" ? { accept } : { accept, "content-type": "text/plain;charset=UTF-8" },
        body, signal, bearer: method === "GET",
      });
      const refusal = remoteRefusal(response, fail);
      if (refusal) return refusal;
      if ((method === "GET" && response.status !== 200) || mediaType(response.headers) !== accept) {
        discard(response.body);
        return fail(502, "invalid_remote_response");
      }
      const limit = method === "GET" ? dashboardViewLimits.htmlBytes : JSON_BYTES;
      if ((declaredLength(response.headers) ?? 0) > limit) {
        discard(response.body);
        throw new BodyTooLargeError();
      }
      const bytes = await readBounded(response.body, limit, signal);
      if (htmlHeaders) return new Response(new Uint8Array(bytes), { headers: htmlHeaders });
      try {
        return localJson(response.status, JSON.parse(bytes.toString("utf8")));
      } catch {
        return fail(502, "invalid_remote_response");
      }
    }, method === "POST" ? POST_DEADLINE_MS : undefined);
  } finally {
    release();
  }
}

function isNavigation(request: Request): boolean {
  const dest = request.headers.get("sec-fetch-dest");
  return dest === "iframe" || (dest === "document" && request.headers.get("sec-fetch-mode") === "navigate");
}

async function dispatchView(request: Request, handle: string, path: string): Promise<Response> {
  const method = request.method;
  if (method === "GET") {
    if (!isNavigation(request)) return failJson(403, "navigation_required");
  } else if (method === "POST") {
    if (request.headers.get("origin") !== "null") return failJson(403, "opaque_origin_required");
    if (mediaType(request.headers) !== "text/plain") return failJson(415, "text_plain_required");
  } else {
    return failJson(405, "method_not_allowed", {}, { Allow: "GET, POST" });
  }
  const view = views.get(handle);
  const gateway = view && getLinkedGateways().find((item) => item.name === view.gateway);
  if (!view || !gateway || view.expiresAt <= Date.now() || view.link !== linkFingerprint(gateway)) {
    views.delete(handle);
    const fail = method === "GET" ? pageFailure(pageHeaders(view?.origin, handle)) : failJson;
    return fail(410, "extension_view_expired");
  }
  if (method === "GET" && path === view.pagePath) return forwardView(request, gateway, view.pagePath, pageHeaders(view.origin, handle));
  if (method === "POST") {
    const prefix = `${view.pagePath.replace(/\/$/, "")}/`;
    if (path.startsWith(prefix)) {
      const operation = path.slice(prefix.length);
      if (OPERATION.test(operation)) return forwardView(request, gateway, prefix + operation);
    }
  }
  return failJson(404, "invalid_extension_view_route");
}

/** Check the original target too, so normalization cannot move a capability URL into another route. */
export function ownsExtensionViewRequest(c: Context, pathname: string): boolean {
  return ownsExtensionViewPath(pathname) || ownsExtensionViewPath(originalRequestPath(c) ?? "");
}

/** Owns the viewer namespace before global extension/relay routing. */
export function extensionViewHttp(): MiddlewareHandler {
  return async (c, next) => {
    const request = c.req.raw;
    const { pathname } = new URL(request.url);
    if (!ownsExtensionViewRequest(c, pathname)) return next();
    const hasQueryOrFragment = /[?#]/.test(request.url);
    const route = hasQueryOrFragment ? null : PAGE_ROUTE.exec(pathname);
    const opaquePost = route && request.method === "POST" && request.headers.get("origin") === "null";
    if (!isRelayEnabled() || !isLoopbackForwardedFor(request.headers.get("x-forwarded-for"))) {
      if (route && request.method === "GET" && isNavigation(request)) {
        const view = views.get(route[1]);
        if (view?.pagePath === route[2]) return pageFailure(pageHeaders(view.origin, route[1]))(403, "relay_unavailable");
      }
      return failJson(403, "relay_unavailable", {}, opaquePost ? OPAQUE_CORS : undefined);
    }
    if (hasQueryOrFragment) return failJson(404, "invalid_extension_view_route");
    if (pathname === NS || pathname === `${NS}/release`) {
      if (request.method !== "POST") return failJson(405, "method_not_allowed", {}, { Allow: "POST" });
      return pathname === NS ? prepare(request) : releaseView(request);
    }
    if (!route) return failJson(404, "invalid_extension_view_route");
    const response = await dispatchView(request, route[1], route[2]);
    if (opaquePost) for (const [name, value] of Object.entries(OPAQUE_CORS)) response.headers.set(name, value);
    return response;
  };
}
