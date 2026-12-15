import type { RemoteGateway } from "./store.js";
import { isCarriedPathSegment } from "@mage/shared/agent-id-wire";
import { addGatewaySuffix } from "./agent-id.js";
import { envLimit } from "../config/limits.js";

export const LIST_TIMEOUT_MS = 3000;
/** The list deadline in use; `MAGE_RELAY_LIST_TIMEOUT_MS` overrides the starting value for tests and operators. */
export const listTimeoutMs = () => envLimit("MAGE_RELAY_LIST_TIMEOUT_MS", LIST_TIMEOUT_MS);

function withBearer(gateway: RemoteGateway, headers?: HeadersInit): Headers {
  const result = new Headers(headers);
  result.delete("authorization");
  result.delete("proxy-authorization");
  result.delete("cookie");
  result.delete("host");
  result.delete("origin");
  result.delete("referer");
  for (const name of [...result.keys()]) {
    // Strip both sets of local identity headers before contacting a linked gateway.
    if (name.startsWith("x-mage-") || name.startsWith("x-yoplai-") || name.startsWith("x-forwarded-") || name === "forwarded") result.delete(name);
  }
  if (gateway.token) result.set("authorization", `Bearer ${gateway.token}`);
  return result;
}

export function isSafeRemotePath(pathAndQuery: string): boolean {
  const path = pathAndQuery.split("?")[0];
  if (!path.startsWith("/") || path.startsWith("//") || /[\\#\s\p{Cc}]/u.test(path)) return false;
  try {
    const parts = path.split("/");
    const isMcpAppPath = parts.length === 9 && parts[1] === "api" && parts[2] === "agents"
      && parts[3] && parts[4] === "sessions" && parts[5] && parts[6] === "mcp-apps" && parts[8];
    return parts.every((part, index) => {
      const decoded = decodeURIComponent(part);
      // A nested Code Mode call ID contains a slash but travels as one encoded segment.
      if (isMcpAppPath && index === 7) return decoded.split("/").every(isCarriedPathSegment);
      return isCarriedPathSegment(decoded);
    });
  } catch {
    return false;
  }
}

export function remoteHttpUrl(gateway: RemoteGateway, pathAndQuery: string): string {
  const base = new URL(gateway.url);
  if (!isSafeRemotePath(pathAndQuery)) throw new Error("Invalid remote path");
  const target = new URL(`${gateway.url.replace(/\/+$/, "")}${pathAndQuery}`);
  if (target.origin !== base.origin || target.username || target.password) throw new Error("Invalid remote origin");
  return target.href;
}

export function remoteWsUrl(gateway: RemoteGateway): string {
  return remoteHttpUrl(gateway, "/ws").replace(/^http/i, "ws");
}

export function remoteDeviceUrl(gateway: RemoteGateway): string {
  return remoteHttpUrl(gateway, "/ws/device").replace(/^http/i, "ws");
}

export function remoteWsHeaders(gateway: RemoteGateway): Record<string, string> {
  return Object.fromEntries(withBearer(gateway).entries());
}

export const FIRST_RESPONSE_TIMEOUT_MS = 30_000;

export class RemoteFirstResponseTimeout extends Error {
  constructor() { super("Remote gateway did not send response headers in time"); }
}

/** The deadline covers the wait for the response headers only. A streamed body can run longer. */
export async function fetchRemote(
  gateway: RemoteGateway,
  pathAndQuery: string,
  init: RequestInit & { duplex?: "half" } = {},
  firstResponseTimeoutMs = FIRST_RESPONSE_TIMEOUT_MS,
): Promise<Response> {
  const deadline = new AbortController();
  const signal = init.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(new RemoteFirstResponseTimeout()), firstResponseTimeoutMs);
  try {
    return await fetch(remoteHttpUrl(gateway, pathAndQuery), {
      ...init,
      redirect: "manual",
      headers: withBearer(gateway, init.headers),
      signal,
    });
  } catch (error) {
    if (signal.reason instanceof RemoteFirstResponseTimeout) throw signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One remote call with exactly the headers that the caller names. It adds the
 * linked bearer only when asked, never follows a redirect, and leaves the
 * deadline to the caller, who owns the signal for the whole body read.
 */
export function fetchRemoteExact(
  gateway: RemoteGateway,
  pathAndQuery: string,
  init: RequestInit & { bearer: boolean }
): Promise<Response> {
  const { bearer, ...rest } = init;
  const headers = new Headers(rest.headers);
  for (const name of ["authorization", "proxy-authorization", "cookie", "host", "origin", "referer", "forwarded"]) headers.delete(name);
  for (const name of [...headers.keys()]) if (name.startsWith("x-forwarded-")) headers.delete(name);
  if (bearer && gateway.token) headers.set("authorization", `Bearer ${gateway.token}`);
  return fetch(remoteHttpUrl(gateway, pathAndQuery), { ...rest, redirect: "manual", headers });
}

export class UnsafeRemoteRedirectError extends Error {
  constructor() { super("Unsafe remote redirect"); }
}

type RedirectFamily = "upload" | "download" | "agent-list";

/** Only replay buffered uploads. Other callers use GET without a body. */
export async function fetchRemoteWithRedirects(
  gateway: RemoteGateway,
  pathAndQuery: string,
  family: RedirectFamily,
  init: RequestInit = {}
): Promise<Response> {
  const initialPath = pathAndQuery.split("?")[0].replace(/\/$/, "");
  const base = new URL(gateway.url);
  const basePath = base.pathname.replace(/\/+$/, "");
  const seen = new Set<string>();
  let currentPath = pathAndQuery;
  for (let hop = 0; ; hop++) {
    const current = remoteHttpUrl(gateway, currentPath);
    if (seen.has(current)) throw new UnsafeRemoteRedirectError();
    seen.add(current);
    const response = await fetchRemote(gateway, currentPath, init);
    if (response.status < 300 || response.status >= 400) return response;
    void response.body?.cancel().catch(() => undefined);
    const location = response.headers.get("location");
    const allowedStatus = family === "upload" ? [307, 308] : [301, 302, 303, 307, 308];
    if (!allowedStatus.includes(response.status) || !location || hop >= 5 || /[\s\p{Cc}\\]/u.test(location)) throw new UnsafeRemoteRedirectError();
    // Check the raw path before URL parsing can remove traversal segments.
    const rawPath = location.replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i, "");
    if (!isSafeRemotePath(rawPath.startsWith("/") ? rawPath : `/${rawPath}`)) throw new UnsafeRemoteRedirectError();
    let target: URL;
    try { target = new URL(location, current); }
    catch { throw new UnsafeRemoteRedirectError(); }
    if (target.origin !== base.origin || target.username || target.password || target.hash) throw new UnsafeRemoteRedirectError();
    if (!target.pathname.startsWith(`${basePath}/`)) throw new UnsafeRemoteRedirectError();
    const routePath = target.pathname.slice(basePath.length);
    const path = routePath.replace(/\/$/, "");
    const allowedPath = family === "download"
      ? /^\/api\/media\/download\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(path)
      : family === "upload" ? path === "/api/media/upload" : path === initialPath;
    if (!allowedPath || !isSafeRemotePath(target.pathname)) throw new UnsafeRemoteRedirectError();
    currentPath = `${routePath}${target.search}`;
  }
}

/** Fetch JSON from a remote gateway. Returns null when it does not answer in time or answers with an error. */
export async function fetchRemoteJson<T>(
  gateway: RemoteGateway,
  pathAndQuery: string
): Promise<T | null> {
  try {
    const response = await fetchRemoteWithRedirects(gateway, pathAndQuery, "agent-list", {
      signal: AbortSignal.timeout(listTimeoutMs()),
    });
    if (!response.ok) return null;
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

/** Add the gateway suffix to the agent ID fields of a JSON body. */
export function suffixAgentIds(value: unknown, gatewayName: string): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => suffixAgentIds(item, gatewayName));
  }
  if (!value || typeof value !== "object") return value;
  const record = { ...(value as Record<string, unknown>) };
  if (typeof record.agentId === "string") {
    record.agentId = addGatewaySuffix(record.agentId, gatewayName);
  }
  for (const key of ["items", "owned", "shared", "dashboard"]) {
    if (record[key] && typeof record[key] === "object") record[key] = suffixAgentIds(record[key], gatewayName);
  }
  if (typeof record.avatar === "string") {
    record.avatar = suffixAvatarUrl(record.avatar, gatewayName);
  }
  return record;
}

export function suffixRoomFields(value: unknown, gatewayName: string, summary = false): unknown {
  if (Array.isArray(value)) return value.map((item) => suffixRoomFields(item, gatewayName, summary));
  if (!value || typeof value !== "object") return value;
  const record = { ...value as Record<string, unknown> };
  if (summary && typeof record.id === "string") record.id = addGatewaySuffix(record.id, gatewayName);
  if (typeof record.roomId === "string") record.roomId = addGatewaySuffix(record.roomId, gatewayName);
  if (typeof record.agentId === "string") record.agentId = addGatewaySuffix(record.agentId, gatewayName);
  if (summary && Array.isArray(record.agents)) record.agents = suffixRoomFields(record.agents, gatewayName, true);
  // Thread descriptions name agents by `id`. A user author keeps the remote account ID.
  if (Array.isArray(record.workingAgents)) record.workingAgents = record.workingAgents.map((agent: unknown) =>
    agent && typeof agent === "object" && typeof (agent as { id?: unknown }).id === "string"
      ? { ...agent, id: addGatewaySuffix((agent as { id: string }).id, gatewayName) } : agent);
  if (Array.isArray(record.participants)) record.participants = record.participants.map((person: unknown) =>
    person && typeof person === "object" && (person as { kind?: unknown }).kind === "agent" && typeof (person as { id?: unknown }).id === "string"
      ? { ...person, id: addGatewaySuffix((person as { id: string }).id, gatewayName) } : person);
  for (const key of ["items", "upsert", "roomRuns", "roomQueued", "mentions"]) {
    if (Array.isArray(record[key])) record[key] = suffixRoomFields(record[key], gatewayName, key === "items" && summary);
  }
  return record;
}

/** Avatar files live on the remote gateway, so the URL names the suffixed agent. */
export function suffixAvatarUrl(avatar: string, gatewayName: string): string {
  return avatar.replace(
    /^\/api\/agents\/([^/?#]+)\/avatar(\?v=[^#]*)?$/,
    (_match, id: string, query: string | undefined) =>
      `/api/agents/${encodeURIComponent(addGatewaySuffix(decodeURIComponent(id), gatewayName))}/avatar${query ?? ""}`
  );
}
