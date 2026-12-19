import { allowsCatalogWriteOrigin, ownsExtensionCatalogPath } from "../server/extension-catalog-policy.js";
import { OAuthAuthorizationStartSchema } from "@mage/shared";
import { isSupportedRemoteAgentId, splitGatewaySuffix } from "@mage/shared/agent-id-wire";
import { decodeSkillId } from "@mage/shared/skill-id-wire";
import { isSafeChatProjectId } from "../chat-projects/store.js";
import { getAgent } from "../config/index.js";
import { MAX_UPLOAD_SIZE_BYTES } from "../media/upload.js";
import { allowedCorsOrigins } from "../server/origins.js";
import { isLoopbackForwardedFor, isRelayEnabled, isTrustedRequest, resolveRemoteAgent } from "./state.js";
import { fetchRemote, isSafeRemotePath, remoteHttpUrl } from "./remote.js";
import type { RemoteGateway } from "./store.js";

/**
 * `multipart` bounds the whole envelope before parsing or forwarding, with the skills limit as the default.
 * `bodyless` marks a write that must carry no body.
 * `json` marks a global write whose JSON body the relay reads within the 1 MiB bound before it forwards. */
type Rule = { methods: string[]; path: RegExp; agent?: "path" | "query" | "body"; json?: true | "optional"; multipart?: true | number; bodyless?: boolean };
const rules: Rule[] = [
  { methods: ["GET"], path: /^\/api\/agent-management\/(?:permissions|models)$/ },
  { methods: ["POST"], path: /^\/api\/agent-management\/agents$/, json: true, multipart: true },
  { methods: ["GET"], path: /^\/api\/agents\/[^/]+\/settings$/, agent: "path" },
  { methods: ["PATCH"], path: /^\/api\/agents\/[^/]+\/settings$/, agent: "path", json: true, multipart: true },
  { methods: ["PUT"], path: /^\/api\/agents\/[^/]+\/settings\/(?:agent-skills|user-skills)$/, agent: "path", json: true },
  { methods: ["PUT"], path: /^\/api\/agents\/[^/]+\/settings\/avatar$/, agent: "path", json: true, multipart: true },
  { methods: ["DELETE"], path: /^\/api\/agents\/[^/]+\/settings\/avatar$/, agent: "path", json: true },

  { methods: ["GET"], path: /^\/api\/agents\/[^/]+(?:\/(?:extensions|connections|webhooks|dashboards|avatar))?$/, agent: "path" },
  { methods: ["PATCH"], path: /^\/api\/agents\/[^/]+\/(?:extensions|webhooks)\/[^/]+$/, agent: "path" },
  { methods: ["POST"], path: /^\/api\/agents\/[^/]+\/webhooks$/, agent: "path" },
  { methods: ["DELETE"], path: /^\/api\/agents\/[^/]+\/webhooks\/[^/]+$/, agent: "path", bodyless: true },
  { methods: ["POST"], path: /^\/api\/agents\/[^/]+\/webhooks\/[^/]+\/rotate$/, agent: "path", bodyless: true },
  { methods: ["DELETE"], path: /^\/api\/agents\/[^/]+\/(?:extensions\/[^/]+\/credentials|connections\/[^/]+\/[^/]+)$/, agent: "path" },
  { methods: ["GET"], path: /^\/api\/oauth\/[^/]+\/status$/, agent: "query" },
  { methods: ["POST"], path: /^\/api\/oauth\/[^/]+\/disconnect$/, agent: "query" },
  { methods: ["GET", "POST"], path: /^\/api\/mcp\/servers(?:\/config)?$/, agent: "query" },
  { methods: ["GET"], path: /^\/api\/mcp\/servers\/personal-status$/, agent: "query" },
  { methods: ["POST"], path: /^\/api\/mcp\/servers\/(?:remove|shared|label|icon\/refresh)$/, agent: "query" },
  { methods: ["GET"], path: /^\/api\/mcp\/oauth\/status$/, agent: "query" },
  { methods: ["POST"], path: /^\/api\/mcp\/oauth\/disconnect$/, agent: "query" },
  { methods: ["GET"], path: /^\/api\/schedules$/, agent: "query" },
  { methods: ["POST"], path: /^\/api\/schedules$/, agent: "body" },
  { methods: ["PATCH", "DELETE"], path: /^\/api\/schedules\/[^/]+\/[^/]+$/, agent: "path" },
  { methods: ["POST"], path: /^\/api\/schedules\/[^/]+\/[^/]+\/run$/, agent: "path" },
  { methods: ["GET"], path: /^\/api\/schedules\/[^/]+\/[^/]+\/runs(?:\/[^/]+\/trace)?$/, agent: "path" },
  { methods: ["GET"], path: /^\/api\/(?:agents|mcp\/catalog|schedule-alerts|dashboards(?:\/recipients)?|teams|admin\/forks|top-extensions|admin\/top-extensions|capabilities)$/ },
  { methods: ["GET"], path: /^\/api\/me\/teams$/ },
  { methods: ["GET"], path: /^\/api\/me\/profile\/photo$/ },
  // Global extension and MCP catalog administration. The remote checks its own superadmin policy.
  { methods: ["GET"], path: /^\/api\/admin\/extension-catalog$/ },
  { methods: ["POST"], path: /^\/api\/admin\/extension-catalog\/refresh$/, bodyless: true },
  { methods: ["POST"], path: /^\/api\/admin\/extension-catalog\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/install$/, bodyless: true },
  { methods: ["GET"], path: /^\/api\/admin\/extension-catalog\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/runtime$/ },
  { methods: ["PUT"], path: /^\/api\/admin\/extension-catalog\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/runtime$/, json: true },
  { methods: ["DELETE"], path: /^\/api\/admin\/extension-catalog\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, bodyless: true },
  { methods: ["PUT"], path: /^\/api\/admin\/top-extensions$/, json: true },
  { methods: ["POST"], path: /^\/api\/mcp\/catalog$/, json: true },
  { methods: ["POST"], path: /^\/api\/mcp\/catalog\/update$/, json: true },
  { methods: ["POST"], path: /^\/api\/mcp\/catalog\/(?:remove|icon\/refresh)$/ },
  // Skills. Skill IDs are opaque and belong to one gateway. `/api/skills/import` is not here: its bearer is an import
  // token, never the linked bearer. Each method and path is exact, and the remote keeps its role and owner policy.
  { methods: ["GET"], path: /^\/api\/skills$/ },
  { methods: ["POST"], path: /^\/api\/skills$/, multipart: true },
  { methods: ["GET"], path: /^\/api\/skills\/recipients$/ },
  { methods: ["GET"], path: /^\/api\/skills\/import-token$/ },
  { methods: ["POST"], path: /^\/api\/skills\/import-token$/, bodyless: true },
  { methods: ["DELETE"], path: /^\/api\/skills\/import-token\/[^/]+$/, bodyless: true },
  { methods: ["GET"], path: /^\/api\/skills\/(?!import$)[^/]+$/ },
  { methods: ["DELETE"], path: /^\/api\/skills\/(?!import$)[^/]+$/, bodyless: true },
  { methods: ["PUT"], path: /^\/api\/skills\/[^/]+\/content$/, multipart: true },
  { methods: ["PUT"], path: /^\/api\/skills\/[^/]+\/(?:shares|system|owner|admin)$/, json: true },
  { methods: ["GET"], path: /^\/api\/admin\/skills$/ },
  { methods: ["GET"], path: /^\/api\/skills\/[^/]+\/(?:default|versions)$/ },
  { methods: ["POST"], path: /^\/api\/skills\/[^/]+\/default$/, bodyless: true },
  { methods: ["POST"], path: /^\/api\/skills\/[^/]+\/versions\/[^/]+\/restore$/, bodyless: true },
  // Skill object alias for IDs that the generic path guard cannot carry, such as a nested agent skill. `W` is one canonical
  // wire ID segment (`v1_` and base64url). The relay validates it before it forwards, and the remote decodes it once.
  // The alias covers object operations only. Collections, import tokens, import, and version IDs keep their routes above.
  { methods: ["GET"], path: /^\/api\/skill-ids\/[^/]+$/ },
  { methods: ["DELETE"], path: /^\/api\/skill-ids\/[^/]+$/, bodyless: true },
  { methods: ["PUT"], path: /^\/api\/skill-ids\/[^/]+\/content$/, multipart: true },
  { methods: ["PUT"], path: /^\/api\/skill-ids\/[^/]+\/(?:shares|system|owner|admin)$/, json: true },
  { methods: ["GET"], path: /^\/api\/skill-ids\/[^/]+\/(?:default|versions)$/ },
  { methods: ["POST"], path: /^\/api\/skill-ids\/[^/]+\/default$/, bodyless: true },
  { methods: ["POST"], path: /^\/api\/skill-ids\/[^/]+\/versions\/[^/]+\/restore$/, bodyless: true },
  // Slack pairing management. Both identifiers stay opaque and unchanged. The remote authenticates the linked bearer and
  // owns the pairings of that account. Token redemption and credential connection routes are not here.
  { methods: ["GET"], path: /^\/api\/slack\/pairings$/ },
  { methods: ["DELETE"], path: /^\/api\/slack\/pairings\/[^/]+\/[^/]+$/, bodyless: true },
  // Threadit and Mattermost account links. The remote authenticates the linked bearer. The pair and redeem routes are not here.
  { methods: ["GET"], path: /^\/api\/surface-links$/ },
  { methods: ["GET"], path: /^\/api\/artifacts$/ },
  { methods: ["DELETE"], path: /^\/api\/surface-links\/[^/]+$/, bodyless: true },
  { methods: ["PUT", "DELETE"], path: /^\/api\/dashboards\/[^/]+\/pin$/ },
  { methods: ["PATCH"], path: /^\/api\/dashboards\/[^/]+\/sharing$/ },
  { methods: ["POST"], path: /^\/api\/dashboards\/[^/]+\/claim$/ },
  { methods: ["DELETE"], path: /^\/api\/dashboards\/[^/]+$/ },
  { methods: ["GET"], path: /^\/api\/rooms(?:\/[^/]+)?$/ },
  { methods: ["POST"], path: /^\/api\/rooms$/, json: true },
  { methods: ["GET"], path: /^\/api\/rooms\/[^/]+\/(?:instructions|notes|channels|files|feed|agent-avatar)$/ },
  { methods: ["GET"], path: /^\/api\/rooms\/[^/]+\/(?:files\/[^/]+|feed\/messages\/[^/]+|agents\/[^/]+\/run)$/ },
  { methods: ["GET"], path: /^\/api\/rooms\/[^/]+\/threads(?:\/[^/]+\/(?:feed|agents\/[^/]+\/run)|\/[^/]+\/feed\/messages\/[^/]+)?$/ },
  { methods: ["PUT"], path: /^\/api\/rooms\/[^/]+\/(?:instructions|notes|channels|read)$/, json: true },
  { methods: ["PATCH"], path: /^\/api\/rooms\/[^/]+\/sharing$/, json: true },
  { methods: ["POST"], path: /^\/api\/rooms\/[^/]+\/(?:members|agents|messages)$/, json: true },
  { methods: ["POST"], path: /^\/api\/rooms\/[^/]+\/files$/, multipart: MAX_UPLOAD_SIZE_BYTES + 64 * 1024 },
  { methods: ["POST"], path: /^\/api\/rooms\/[^/]+\/agents\/[^/]+\/stop$/, json: "optional" },
  { methods: ["POST"], path: /^\/api\/rooms\/[^/]+\/threads$/, json: "optional" },
  { methods: ["POST"], path: /^\/api\/rooms\/[^/]+\/threads\/[^/]+\/(?:messages|close)$/, json: true },
  { methods: ["POST"], path: /^\/api\/rooms\/[^/]+\/threads\/[^/]+\/agents\/[^/]+\/stop$/, json: "optional" },
  { methods: ["POST"], path: /^\/api\/rooms\/[^/]+\/threads\/[^/]+\/reopen$/, bodyless: true },
  { methods: ["PUT", "DELETE"], path: /^\/api\/rooms\/[^/]+\/(?:pin|archive)$/, bodyless: true },
  { methods: ["DELETE"], path: /^\/api\/rooms\/[^/]+(?:\/(?:channels|members|agents|files)\/[^/]+|\/messages\/[^/]+\/mentions\/[^/]+|\/threads\/[^/]+\/messages\/[^/]+\/mentions\/[^/]+)?$/, bodyless: true },
  // Linked administration runs as the key's account. The remote authorizes every operation.
  { methods: ["GET"], path: /^\/api\/admin\/users(?:\/no-team)?$/ },
  { methods: ["PATCH"], path: /^\/api\/admin\/users\/[^/]+$/, json: true },
  { methods: ["POST"], path: /^\/api\/admin\/teams$/, json: true },
  { methods: ["PATCH"], path: /^\/api\/admin\/teams\/[^/]+$/, json: true },
  { methods: ["DELETE"], path: /^\/api\/admin\/teams\/[^/]+$/, bodyless: true },
  { methods: ["GET"], path: /^\/api\/admin\/teams\/[^/]+\/delete-preview$/ },
  { methods: ["PUT"], path: /^\/api\/admin\/teams\/[^/]+\/members$/, json: true },
  { methods: ["POST", "DELETE"], path: /^\/api\/admin\/teams\/[^/]+\/members\/[^/]+$/, bodyless: true },
  { methods: ["GET"], path: /^\/api\/teams\/[^/]+\/(?:members|agents)$/ },
  { methods: ["GET"], path: /^\/api\/admin\/agent-management$/ },
  { methods: ["PUT"], path: /^\/api\/admin\/agent-management$/, json: true },
  { methods: ["GET"], path: /^\/api\/admin\/cli-runtimes$/ },
  { methods: ["PUT"], path: /^\/api\/admin\/cli-runtimes$/, json: true },
  { methods: ["GET"], path: /^\/api\/admin\/subagents(?:\/models)?$/ },
  { methods: ["PUT"], path: /^\/api\/admin\/subagents\/builtin-models$/, json: true },
  { methods: ["POST", "PUT"], path: /^\/api\/admin\/subagents\/profiles$/, json: true },
  { methods: ["DELETE"], path: /^\/api\/admin\/subagents\/profiles$/, bodyless: true },
  // Server CLIs: the remote enforces superadmin and the setting. A single-user remote answers without sign-in.
  { methods: ["GET"], path: /^\/api\/runtimes\/status$/ },
  { methods: ["PUT"], path: /^\/api\/admin\/forks\/[^/]+\/teams$/ },
  { methods: ["PATCH"], path: /^\/api\/admin\/forks\/[^/]+\/visibility$/ },
  { methods: ["DELETE"], path: /^\/api\/admin\/teams\/[^/]+\/agents\/[^/]+$/ },
];

export type ConfigurationForward = (request: Request, gateway: RemoteGateway, path: string, agentDetail?: boolean) => Promise<Response>;
const fail = (error: string, status = 400) => Response.json({ error }, { status });
/**
 * The Node adapter of Hono replaces the global Response class when the server starts.
 * Then a Response from `Response.json()` is not an `instanceof` the global class.
 * Check the class tag, which both kinds of Response share.
 */
export const isResponse = (value: unknown): value is Response => Object.prototype.toString.call(value) === "[object Response]";
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** Provider state stays remote. The local server never fetches this URL. */
export function safeAuthorizationUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || /[\s\p{Cc}\\]/u.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash || ["code", "access_token", "refresh_token", "client_secret", "authorization"].some((key) => url.searchParams.has(key))) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

/**
 * True when an authorization URL carries the linked bearer, in plain text or behind percent escapes (also
 * repeated ones, and a malformed escape). Core OAuth start and MCP add both use it.
 */
function carriesLinkedBearer(gateway: RemoteGateway, authorizationUrl: string): boolean {
  if (!gateway.token) return false;
  let text = authorizationUrl;
  for (let pass = 0; pass < 4; pass += 1) {
    if (text.includes(gateway.token)) return true;
    const decoded = text.replace(/%([0-9a-f]{2})/gi, (_escape, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    if (decoded === text) return false;
    text = decoded;
  }
  return text.includes(gateway.token);
}

function originError(request: Request): Response | undefined {
  const origin = request.headers.get("origin");
  if (!origin || !allowedCorsOrigins().includes(origin)) return fail("untrusted_origin", 403);
}

function browserStartError(request: Request): Response | undefined {
  const denied = originError(request);
  if (denied) return denied;
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return fail("json_required", 415);
}

async function hasBodyBytes(request: Request): Promise<boolean> {
  const reader = request.body?.getReader();
  if (!reader) return false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return false;
      if (value.byteLength > 0) {
        void reader.cancel().catch(() => {});
        return true;
      }
    }
  } catch {
    return true;
  } finally {
    reader.releaseLock();
  }
}

function jsonBody(request: Pick<Request, "body" | "signal">): Promise<Record<string, unknown> | Response>;
function jsonBody(request: Pick<Request, "body" | "signal">, allowEmpty: boolean): Promise<Record<string, unknown> | Response | undefined>;
async function jsonBody(request: Pick<Request, "body" | "signal">, allowEmpty = false): Promise<Record<string, unknown> | Response | undefined> {
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Cancel the owned stream without waiting for its source to finish cancellation.
  const cancel = () => { void reader?.cancel().catch(() => undefined); };
  request.signal.addEventListener("abort", cancel, { once: true });
  try {
    request.signal.throwIfAborted();
    while (reader) {
      const { done, value } = await reader.read();
      request.signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > 1024 * 1024) {
        cancel();
        return fail("configuration_body_too_large", 413);
      }
      if (value.byteLength) chunks.push(value);
    }
  } catch {
    cancel();
    return fail("configuration_body_read_failed");
  } finally {
    request.signal.removeEventListener("abort", cancel);
    reader?.releaseLock();
  }
  if (!size && allowEmpty) return;
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString());
    return isRecord(value) ? value : fail("invalid_configuration_body");
  } catch {
    return fail("invalid_configuration_body");
  }
}

/** The whole multipart envelope of a skill upload, boundary and headers included, may hold at most this many bytes. */
export const SKILL_UPLOAD_LIMIT = 25 * 1024 * 1024;
const MULTIPART_TYPE = /^multipart\/form-data;\s*boundary=(?:"([^"\r\n]{1,70})"|([0-9A-Za-z'()+_,\-./:=?]{1,70}))$/i;

/**
 * Reads the whole upload before any forward. It counts bytes while it reads, so an oversized or chunked body stops at the
 * limit. A bad length, a body that is not multipart, a read that fails, and an abort all end before the remote sees a byte.
 * The returned request keeps the original content type, so the boundary of the header and the body stay equal.
 */
async function multipartUpload(request: Request, limit: number, family: "room" | "skill"): Promise<Request | Response> {
  const type = request.headers.get("content-type") ?? "";
  const match = MULTIPART_TYPE.exec(type.trim());
  if (!match) return fail("multipart_required", 415);
  const boundary = match[1] ?? match[2];
  const declared = request.headers.get("content-length");
  if (declared !== null && !/^\d+$/.test(declared)) return fail("invalid_content_length");
  if (declared !== null && Number(declared) > limit) return fail(family + "_upload_too_large", 413);
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Cancel the owned stream without waiting for its source to finish cancellation.
  const cancel = () => { void reader?.cancel().catch(() => undefined); };
  request.signal.addEventListener("abort", cancel, { once: true });
  try {
    request.signal.throwIfAborted();
    while (reader) {
      const { done, value } = await reader.read();
      request.signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        cancel();
        return fail(family + "_upload_too_large", 413);
      }
      if (value.byteLength) chunks.push(value);
    }
  } catch {
    cancel();
    return fail(family + "_upload_read_failed");
  } finally {
    request.signal.removeEventListener("abort", cancel);
    reader?.releaseLock();
  }
  if (declared !== null && Number(declared) !== size) return fail("invalid_content_length");
  const bytes = Buffer.concat(chunks);
  // A multipart body opens with its first delimiter and closes with the final delimiter.
  const opening = Buffer.from(`--${boundary}`);
  const closing = Buffer.from(`--${boundary}--`);
  const tail = bytes.subarray(Math.max(0, bytes.length - closing.length - 4)).toString("latin1").replace(/[\r\n\t ]+$/, "");
  if (!bytes.subarray(0, opening.length).equals(opening) || !tail.endsWith(closing.toString("latin1"))) return fail("invalid_multipart");
  // Parse the whole bounded envelope before any forward. A part with a malformed header or a broken inner structure
  // stops here. The parse only validates. The forwarded body is still the original bytes with the original boundary.
  const parsed = await new Response(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length), { headers: { "content-type": type.trim() } }).formData().then(() => true, () => false);
  if (!parsed) return fail("invalid_multipart");
  const headers = new Headers(request.headers);
  // The new body has a known length. The old framing headers must not reach the remote request.
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  return new Request(request.url, { method: request.method, headers, body: new Uint8Array(bytes), signal: request.signal });
}

function withJson(request: Request, body: Record<string, unknown>): Request {
  const headers = new Headers(request.headers);
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  return new Request(request.url, { method: request.method, headers, body: JSON.stringify(body), signal: request.signal });
}

function selectedAgent(value: string, gateway: RemoteGateway, gateways: RemoteGateway[]): string | undefined {
  const target = resolveRemoteAgent(value, gateways);
  if (target.gateway) return target.gateway === gateway.name ? target.agentId : undefined;
  // An exact local ID with a relay suffix must not select a remote agent.
  if (getAgent(value) && gateways.some((item) => value.endsWith(`@${item.name}`))) return undefined;
  return value;
}

async function startOAuth(request: Request, gateways: RemoteGateway[]): Promise<Response> {
  if (request.method !== "POST") return fail("method_not_allowed", 405);
  const denied = browserStartError(request);
  if (denied) return denied;
  const input = await jsonBody(request);
  if (isResponse(input)) return input;
  if (Object.keys(input).some((key) => !["gateway", "agentId", "kind", "provider", "server", "scope", "scopes"].includes(key))) return fail("invalid_oauth_start");
  const gateway = gateways.find((item) => item.name === input.gateway);
  if (!gateway) return fail("unknown_gateway", 404);
  if (typeof input.agentId !== "string" || !input.agentId || !["personal", "team"].includes(String(input.scope))) return fail("invalid_oauth_start");
  const agent = selectedAgent(input.agentId, gateway, gateways);
  if (!agent) return fail("invalid_remote_agent");
  const query = new URLSearchParams({ agent, scope: String(input.scope) });
  let path: string;
  if (input.kind === "core" && typeof input.provider === "string" && /^[A-Za-z0-9_-]+$/.test(input.provider)) {
    path = `/api/oauth/${encodeURIComponent(input.provider)}/authorize`;
    if (input.scopes !== undefined) {
      if (!Array.isArray(input.scopes) || input.scopes.some((scope) => typeof scope !== "string")) return fail("invalid_oauth_scopes");
      query.set("scopes", input.scopes.join(","));
    }
  } else if (input.kind === "mcp" && typeof input.server === "string" && input.server.trim()) {
    path = "/api/mcp/oauth/authorize";
    query.set("server", input.server);
  } else return fail("invalid_oauth_target");
  try {
    const core = input.kind === "core";
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
    const response = await fetchRemote(gateway, `${path}?${query}`, {
      headers: core ? { accept: "application/json" } : undefined,
      signal,
    });
    if ([401, 403, 404].includes(response.status)) {
      if (core && response.status === 404 && response.headers.get("content-type")?.split(";")[0].trim() === "application/json") {
        const result = await jsonBody({ body: response.body, signal });
        if (!isResponse(result) && result.error === "unknown_provider") return fail("unknown_remote_provider", 404);
      } else {
        void response.body?.cancel().catch(() => undefined);
      }
      return fail("remote_oauth_denied", response.status);
    }
    let location: unknown;
    if (core) {
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => undefined);
        return fail("unexpected_oauth_redirect", 502);
      }
      if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
        void response.body?.cancel().catch(() => undefined);
        return fail("remote_oauth_start_failed", 502);
      }
      const result = await jsonBody({ body: response.body, signal });
      const parsed = OAuthAuthorizationStartSchema.safeParse(result);
      if (!parsed.success || parsed.data.provider !== input.provider) return fail("remote_oauth_start_failed", 502);
      location = parsed.data.authorizationUrl;
    } else {
      location = response.headers.get("location");
      void response.body?.cancel().catch(() => undefined);
      if (![302, 303].includes(response.status) || !location) return fail("remote_oauth_start_failed", 502);
    }
    const authorizationUrl = safeAuthorizationUrl(location);
    if (!authorizationUrl || carriesLinkedBearer(gateway, authorizationUrl)) return fail("unsafe_authorization_url", 502);
    const target = new URL(authorizationUrl);
    if (target.origin === new URL(gateway.url).origin) return fail("unexpected_oauth_redirect", 502);
    return Response.json({ authorizationUrl }, { headers: { "cache-control": "no-store" } });
  } catch {
    return fail("gateway_offline", 502);
  }
}

export const GATEWAY_LIST_PATH = "/api/relay/gateways";

/**
 * The configured gateway names, for the gateway choice of global pages. It lists every link,
 * also a link with no visible agent or a gateway that is offline. It never returns a URL, a token,
 * or any other field of the store. A disabled relay is an explicit refusal, not an empty list.
 */
function gatewayList(request: Request, gateways: RemoteGateway[]): Response {
  if (request.method !== "GET") return Response.json({ error: "method_not_allowed" }, { status: 405, headers: { allow: "GET", "cache-control": "no-store" } });
  if (!isTrustedRequest(request.headers.get("origin"), request.headers.get("x-forwarded-for"))) return fail("untrusted_origin", 403);
  if (!isRelayEnabled()) return fail("relay_unavailable", 403);
  return Response.json({ gateways: gateways.map((gateway) => ({ name: gateway.name })) }, { headers: { "cache-control": "no-store" } });
}

/**
 * Only this table adds configuration routes to the relay. Object IDs stay unchanged.
 * A returned Request holds the rebuilt body for a local handler.
 */
export async function relayConfiguration(request: Request, gateways: RemoteGateway[], forward: ConfigurationForward): Promise<Response | Request | null> {
  const url = new URL(request.url);
  if (url.pathname === GATEWAY_LIST_PATH) return gatewayList(request, gateways);
  const prefix = /^\/api\/relay\/gateways\/([^/]+)(\/.*)?$/.exec(url.pathname);
  const isStart = url.pathname === "/api/relay/oauth/start";
  const path = prefix ? prefix[2] ?? "" : url.pathname;
  // The agent relay owns deletion, including cleanup of the device's sidebar layout.
  if (!prefix && request.method === "DELETE" && /^\/api\/agents\/[^/]+$/.test(path)) return null;
  const rule = rules.find((item) => item.path.test(path) && item.methods.includes(request.method)) ?? rules.find((item) => item.path.test(path));
  const authorize = /^\/api\/(?:oauth\/[^/]+|mcp\/oauth)\/authorize$/.test(path);
  if (!prefix && !isStart && !rule && !authorize) return null;
  // A request for the named gateway and the OAuth start need a safe path now. An unprefixed request stays local unless it
  // resolves to a remote agent below, and the same check then runs before any forward.
  const unsafePath = !isSafeRemotePath(url.pathname);
  if (unsafePath && (prefix || isStart || authorize)) return fail("invalid_remote_path");
  const origin = request.headers.get("origin");
  const forwardedFor = request.headers.get("x-forwarded-for");
  const trusted = ownsExtensionCatalogPath(path) && request.method !== "GET"
    ? allowsCatalogWriteOrigin(origin) && isLoopbackForwardedFor(forwardedFor)
    : isTrustedRequest(origin, forwardedFor);
  if (prefix || isStart) {
    if (!trusted || gateways.length === 0) return fail("relay_unavailable", 403);
    if (isStart) return startOAuth(request, gateways);
  }
  if (!prefix && gateways.length === 0) return null;
  let gateway = prefix ? gateways.find((item) => item.name === decodeURIComponent(prefix[1])) : undefined;
  if (prefix && !gateway) return fail("unknown_gateway", 404);
  if (prefix && (!rule || !rule.methods.includes(request.method))) return fail("relay_route_not_allowed", 405);
  const agentKind = rule?.agent ?? (authorize ? "query" : undefined);
  let body: Record<string, unknown> | undefined;
  let value: string | undefined;
  if (agentKind === "path") value = decodeURIComponent(path.split("/")[3]);
  if (agentKind === "query") {
    if (url.searchParams.getAll("agent").length > 1) return fail("invalid_remote_agent");
    value = url.searchParams.get("agent") ?? undefined;
  }
  if (agentKind === "body") {
    const input = await jsonBody(request);
    if (isResponse(input)) return input;
    body = input;
    request = withJson(request, body);
    value = typeof body?.agentId === "string" ? body.agentId : undefined;
  }
  let agent: string | undefined;
  if (value) {
    const target = resolveRemoteAgent(value, gateways);
    if (!prefix && !target.gateway) {
      if (getAgent(value) || !value.includes("@")) return body ? request : null;
      return fail("unknown_gateway", 404);
    }
    gateway ??= gateways.find((item) => item.name === target.gateway);
    if (gateway) agent = selectedAgent(value, gateway, gateways);
  }
  if (!gateway) return body ? request : null;
  if (unsafePath) return fail("invalid_remote_path");
  if (!trusted) return fail("untrusted_origin", 403);
  if (rule && !rule.methods.includes(request.method)) return fail("relay_route_not_allowed", 405);
  if (authorize) return fail("use_oauth_start", 405);
  if (agentKind && !agent) return fail("invalid_remote_agent");
  // A malformed or noncanonical wire ID stops here, before any body is read and before any upstream request.
  const wireId = /^\/api\/skill-ids\/([^/]+)/.exec(path)?.[1];
  if (wireId !== undefined && decodeSkillId(wireId) === undefined) return fail("invalid_skill_id");
  let remotePath = path;
  if (agentKind === "path") {
    const segments = path.split("/");
    segments[3] = encodeURIComponent(agent!);
    remotePath = segments.join("/");
  }
  if (agentKind === "query") url.searchParams.set("agent", agent!);
  if (agentKind === "body") request = withJson(request, { ...body, agentId: agent });
  const roomRoute = path === "/api/rooms" || path.startsWith("/api/rooms/");
  const gatewayName = gateway.name;
  const gatewayNames = gateways.map(({ name }) => name);
  const roomAgent = (id: string) => {
    const target = splitGatewaySuffix(id, [gatewayName]);
    if (isSupportedRemoteAgentId(target.agentId)) return target.agentId;
  };
  if (roomRoute && path !== "/api/rooms/recipients" && path !== "/api/rooms/borrowable-agents" && path !== "/api/rooms/borrowable-avatar") {
    const segments = path.split("/");
    if (segments[3]) {
      const target = splitGatewaySuffix(decodeURIComponent(segments[3]), gatewayNames);
      if ((target.gateway && target.gateway !== gateway.name) || !isSafeChatProjectId(target.agentId)) {
        return fail("invalid_remote_room");
      }
      segments[3] = target.agentId;
    }
    // Thread paths carry the thread ID before the same agent segments. Thread and message IDs are opaque.
    const agentIndex = segments[4] === "agents" ? 5 : segments[6] === "mentions" ? 7
      : segments[4] === "threads" ? (segments[6] === "agents" ? 7 : segments[8] === "mentions" ? 9 : undefined) : undefined;
    if (agentIndex !== undefined && segments[agentIndex]) {
      const id = roomAgent(decodeURIComponent(segments[agentIndex]));
      if (!id) return fail("invalid_remote_agent");
      segments[agentIndex] = encodeURIComponent(id);
    }
    remotePath = segments.join("/");
  }
  const multipart = rule?.multipart && (!rule.json || /^multipart\/form-data\s*;/i.test(request.headers.get("content-type") ?? ""));
  if (rule?.json && !multipart) {
    const optional = rule.json === "optional";
    if (!optional) {
      const denied = browserStartError(request);
      if (denied) return denied;
    }
    const input = await jsonBody(request, optional);
    if (isResponse(input)) return input;
    if (!input) {
      request = new Request(request.url, { method: request.method, headers: request.headers, signal: request.signal });
    } else {
      if (optional) {
        const denied = browserStartError(request);
        if (denied) return denied;
      }
      if (roomRoute) {
        if (typeof input.agentId === "string") {
          const id = roomAgent(input.agentId);
          if (!id) return fail("invalid_remote_agent");
          input.agentId = id;
        }
        if (Array.isArray(input.agentIds)) {
          const ids = input.agentIds.map((id: unknown) => typeof id === "string" ? roomAgent(id) : undefined);
          if (ids.some((id) => !id)) return fail("invalid_remote_agent");
          input.agentIds = ids;
        }
      }
      request = withJson(request, input);
    }
  }
  if (multipart) {
    const denied = originError(request);
    if (denied) return denied;
    const limit = typeof rule?.multipart === "number" ? rule.multipart : SKILL_UPLOAD_LIMIT;
    const upload = await multipartUpload(request, limit, roomRoute ? "room" : "skill");
    if (isResponse(upload)) return upload;
    request = upload;
  }
  if (rule?.bodyless) {
    if (request.headers.has("transfer-encoding") || (request.headers.get("content-length") ?? "0") !== "0") return fail("body_not_allowed");
    if ((ownsExtensionCatalogPath(path) || roomRoute) && request.body) {
      // The Node adapter supplies a stream even for a write with no body.
      if (await hasBodyBytes(request)) return fail("body_not_allowed");
      request = new Request(request.url, { method: request.method, headers: request.headers, signal: request.signal });
    }
  }
  const mcpAdd = request.method === "POST" && path === "/api/mcp/servers";
  if (mcpAdd) {
    const denied = browserStartError(request);
    if (denied) return denied;
    const input = await jsonBody(request);
    if (isResponse(input)) return input;
    if (!["personal", "team"].includes(String(input.credentialScope))) return fail("invalid_credential_scope");
    delete input.returnTo;
    request = withJson(request, input);
  }
  const response = await forward(request, gateway, `${remotePath}${url.search}`, request.method === "GET" && /^\/api\/agents\/[^/]+$/.test(path));
  if (mcpAdd && response.ok) {
    let result: unknown;
    try { result = await response.json(); }
    catch { return fail("invalid_mcp_add_response", 502); }
    if (!isRecord(result)) return fail("invalid_mcp_add_response", 502);
    if (result.authorizationUrl !== undefined) {
      const authorizationUrl = safeAuthorizationUrl(result.authorizationUrl);
      if (!authorizationUrl || new URL(authorizationUrl).origin === new URL(gateway.url).origin || carriesLinkedBearer(gateway, authorizationUrl)) return fail("unsafe_authorization_url", 502);
      result.authorizationUrl = authorizationUrl;
    }
    return Response.json(result, { status: response.status, headers: response.headers });
  }
  // A new import token is a secret of the account on the remote. It never lands in a cache.
  if (request.method === "POST" && path === "/api/skills/import-token") {
    const headers = new Headers(response.headers);
    headers.set("cache-control", "no-store");
    return new Response(response.body, { status: response.status, headers });
  }
  return response;
}

export function configurationRedirect(gateway: RemoteGateway, location: string, pathAndQuery: string): string | undefined {
  try {
    const base = new URL(gateway.url);
    const target = new URL(location, remoteHttpUrl(gateway, pathAndQuery));
    if (target.origin !== base.origin || target.username || target.password || !isSafeRemotePath(target.pathname)) return undefined;
    if (!rules.some((rule) => rule.methods.includes("GET") && rule.path.test(target.pathname))) return undefined;
    return `/api/relay/gateways/${encodeURIComponent(gateway.name)}${target.pathname}${target.search}${target.hash}`;
  } catch {
    return undefined;
  }
}
