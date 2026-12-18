import { RoomStore } from "../rooms/store.js";
import { acquireHomeLock, type HomeLock } from "../durable-mode/home-lock.js";
import { assertRestoreComplete } from "../durable-mode/restore.js";
import { ownsExtensionCatalogPath } from "./extension-catalog-policy.js";
import { createInstructionWriter } from "../desktop/agent-instructions.js";
import { createAgentRoutes } from "../desktop/agent-create.js";
import { desktopSetupGuard } from "../desktop/guard.js";
import { createDesktopSetupRoutes } from "../desktop/setup.js";
import { serve } from "@hono/node-server";
import path from "node:path";
import { Hono } from "hono";
import { startAppsListener } from "../mcp-apps/views.js";
import { closeRuntimeToolServer } from "../runtime-tools/server.js";
import { startUiListener } from "./ui-listener.js";
import { logError } from "../logging.js";
import { OpsMetrics } from "./ops-metrics.js";
import { cors } from "hono/cors";
import { readEnv, resolveBindHost, resolveHomeDir, withLegacyEnv } from "@mage/shared";
import type { GatewayBindMode, GatewayConfig } from "@mage/shared";
import { api, dashboardSessionExists, modelAccess } from "./api.core.js";
import { internalTools } from "./internal-tools.js";
import { startConfiguredInternalSocket } from "./internal-socket.js";
import {
  cleanupOrphanContainers,
  ensureAgentImage,
  ensureNetwork,
} from "../agents/container.js";
import { getActiveAgents, loadConfig } from "../config/index.js";
import { agentEventBus } from "../agents/index.js";
import { getCurrentInnerApi, getExtensionRuntime } from "../extensions/registry.js";
import type { ExtensionRuntime } from "../extensions/runtime.js";
import { DurableWeb } from "../durable/web.js";
import type { DurableHostOptions } from "../durable/host.js";
import { WsBroker, type WsBrokerAuthAdapter } from "./ws-broker.js";
import { accessLogger } from "./access-log.js";
import { allowedCorsOrigins } from "./origins.js";
import { relayConfigurationHttp, relayHttp } from "../relay/http.js";
import { GATEWAY_LIST_PATH } from "../relay/configuration.js";
import { relayDeviceApi } from "../relay/device-routes.js";
import { dashboardViewHttp, ownsDashboardViewPath } from "../relay/dashboard-views.js";
import { extensionViewHttp, ownsExtensionViewRequest } from "../relay/extension-views.js";
import { relayLinkApi } from "../relay/link-routes.js";
import { ownsLinkPath } from "@mage/shared/secret-paths";
import { startDeviceLinks } from "../relay/device-links.js";
import { configureRelay, setGatewayListener } from "../relay/state.js";
import { isSkillImportToken } from "../skills/import-tokens.js";
import { getAgent, CONFIG_DIR } from "../config/index.js";
import { createDashboardAssetRoutes, createDashboardRoutes } from "../canvas/routes.js";
import { getDashboardRegistry } from "../canvas/store.js";
import { resolveDashboardHttpActor, listDashboardRecipients, dashboardOwnerName, authenticateDashboardRequest } from "../canvas/http-auth.js";
import { createExtensionPageRoutes } from "../extensions/page-routes.js";

type RequestAuthContext =
  import("@mage/extension-multi-user").RequestAuthContext;

const app = new Hono();
// Refuse this namespace before CORS or authentication can answer a normalized alias.
app.use("*", async (c, next) => {
  if (!currentExtensionRuntime().isEnabled("multiUser")) return next();
  const { rejectBetterAuthAdminRoute } = await loadMultiUserMiddlewareModule();
  return rejectBetterAuthAdminRoute(new URL(c.req.url).pathname, true) ?? next();
});
app.use("/api/*", async (c, next) => {
  const bearer = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
  if (bearer && isSkillImportToken(bearer) && !(c.req.method === "POST" && c.req.path === "/api/skills/import")) return c.json({ error: "unauthorized" }, 401);
  await next();
});
let activeExtensionRuntime: ExtensionRuntime | undefined;

function currentExtensionRuntime(): ExtensionRuntime {
  return activeExtensionRuntime ?? getExtensionRuntime();
}

type MultiUserMiddlewareModule = typeof import("@mage/extension-multi-user");

let multiUserMiddlewareModulePromise: Promise<MultiUserMiddlewareModule> | null =
  null;

function loadMultiUserMiddlewareModule(): Promise<MultiUserMiddlewareModule> {
  multiUserMiddlewareModulePromise ??= import("@mage/extension-multi-user");
  return multiUserMiddlewareModulePromise;
}

function isExtensionEnabled(
  config: GatewayConfig,
  extensionId: string,
  runtime: ExtensionRuntime
): boolean {
  return runtime.isEnabled(extensionId, config);
}

const globalCors = cors({
  // Reflect only known origins. `credentials: true` is incompatible with a
  // wildcard, and the web client calls the API with `credentials: "include"`.
  origin: (origin) => (allowedCorsOrigins().includes(origin) ? origin : null),
  credentials: true,
});
// The viewer and browser link routes answer CORS themselves.
app.use("*", (c, next) => {
  const pathname = new URL(c.req.url).pathname;
  if (pathname === "/api/agents" && c.req.method === "POST") return next();
  return ownsDashboardViewPath(pathname) || ownsExtensionViewRequest(c, pathname) || ownsLinkPath(pathname) || pathname === "/api/desktop-setup" || pathname === "/api/model-access" || pathname.startsWith("/api/model-access/") ? next() : globalCors(c, next);
});
app.use("*", accessLogger());
// The mounts match every path so encoded and mixed-case viewer targets get local refusals.
app.use("*", dashboardViewHttp());
app.use("*", extensionViewHttp());
app.route("/internal", internalTools);
app.route("/x", createExtensionPageRoutes({
  getRuntime: currentExtensionRuntime,
  getConfig: loadConfig,
  async authenticate(request) {
    if (!currentExtensionRuntime().isEnabled("multiUser")) return {};
    return authenticateDashboardRequest(request);
  },
}));
app.route("/d-assets", createDashboardAssetRoutes(loadConfig));
app.route(
  "/d",
  createDashboardRoutes({
    getConfig: loadConfig,
    getAgent,
    resolveActor: resolveDashboardHttpActor,
    listRecipients: listDashboardRecipients,
    getOwnerName: dashboardOwnerName,
    sessionExists: dashboardSessionExists,
    registry: getDashboardRegistry(
      path.join(CONFIG_DIR, "canvas", "registry.json")
    ),
    async authenticate(request) {
      if (!currentExtensionRuntime().isEnabled("multiUser")) return {};
      return authenticateDashboardRequest(request);
    },
    async hasAgentAccess(auth, agentId) {
      if (!currentExtensionRuntime().isEnabled("multiUser")) return true;
      const { hasAgentAccess } = await loadMultiUserMiddlewareModule();
      return hasAgentAccess(auth as RequestAuthContext, agentId);
    },
  })
);
// The link namespace answers before the extension gate. It owns every spelling of its path and refuses what no route owns.
app.use("*", relayLinkApi());
const setupGuard = desktopSetupGuard(
  () => currentExtensionRuntime().isEnabled("multiUser"),
  () => loadConfig().ui?.port ?? 3000
);
app.use("/api/desktop-setup/*", setupGuard);
app.route("/api/desktop-setup", createDesktopSetupRoutes(CONFIG_DIR));
app.use("/api/model-access/*", setupGuard);
app.route("/api/model-access", modelAccess.routes);
app.on("POST", "/api/agents", setupGuard);
app.route("/api/agents", createAgentRoutes(CONFIG_DIR, modelAccess.listModels, createInstructionWriter(modelAccess.getAuth)));
const configurationRelay = relayConfigurationHttp();
app.use("/api/*", (c, next) => {
  // Local multi-user mode keeps the relay off. Only the gateway list answers there, with an explicit refusal.
  if (currentExtensionRuntime().isEnabled("multiUser") && c.req.path !== GATEWAY_LIST_PATH) return next();
  return configurationRelay(c, next);
});
// Core routes under multi-user prefixes (`/api/me`, `/api/admin`) that a single-user gateway also serves.
// Exact paths only: anything below them stays behind the multi-user extension.
const localProfilePaths = new Set(["/api/me/profile", "/api/me/profile/photo"]);
const singleUserCorePaths = new Set([
  ...localProfilePaths,
  "/api/me/main-agent", "/api/me/durable-mode", "/api/me/sidebar-order", "/api/me/agent-activity", "/api/me/agent-read", "/api/me/agent-focus",
  "/api/admin/top-extensions", "/api/admin/model-quota", "/api/admin/agent-management", "/api/admin/cli-runtimes",
  "/api/admin/subagents", "/api/admin/subagents/models", "/api/admin/subagents/builtin-models", "/api/admin/subagents/profiles",
  "/api/admin/durable/delivery", "/api/admin/durable/backup", "/api/admin/skills",
]);
app.use("/api/*", async (c, next) => {
  let config: GatewayConfig;
  try {
    config = loadConfig();
  } catch {
    await next();
    return;
  }

  const path = c.req.path;
  if (localProfilePaths.has(path) && currentExtensionRuntime().isEnabled("multiUser")) return c.notFound();
  const runtime = currentExtensionRuntime();
  for (const matcher of runtime.getRouteMatchers()) {
    // These core routes are also available without multi-user.
    if (matcher.extension === "multiUser" && (singleUserCorePaths.has(path) || ownsExtensionCatalogPath(path))) continue;
    if (!matcher.matches(path)) continue;
    if (isExtensionEnabled(config, matcher.extension, runtime)) break;
    if (matcher.allowWhenDisabled && runtime.isEnabled(matcher.extension))
      break;
    return c.json(
      {
        error: "extension_disabled",
        extension: matcher.extension,
      },
      404
    );
  }

  await next();
});
app.use("/api/*", async (c, next) => {
  if (!currentExtensionRuntime().isEnabled("multiUser")) {
    await next();
    return;
  }

  const { createAuthMiddleware } = await loadMultiUserMiddlewareModule();
  return createAuthMiddleware()(c, next);
});
app.use("/api/*", async (c, next) => {
  if (!currentExtensionRuntime().isEnabled("multiUser")) {
    await next();
    return;
  }

  const { getRequestAuthContext, hasActiveImpersonation } =
    await loadMultiUserMiddlewareModule();
  const pathname = new URL(c.req.url).pathname;
  const allowed =
    pathname === "/api/admin/impersonate/end" ||
    pathname === "/api/auth/signout" ||
    pathname === "/api/auth/sign-out" ||
    pathname === "/api/impersonation/status";
  if (
    hasActiveImpersonation(getRequestAuthContext(c)) &&
    c.req.method !== "GET" &&
    !allowed
  ) {
    return c.json({ error: "read_only_impersonation" }, 403);
  }

  await next();
});

// External MCP server and OAuth routes carry the agent in a query parameter; the shared catalog is host-wide (superadmin checked by the extension).
app.use("/api/mcp/*", async (c, next) => {
  if (!currentExtensionRuntime().isEnabled("multiUser") || c.req.path === "/api/mcp/oauth/callback" || c.req.path.startsWith("/api/mcp/catalog") || (c.req.method === "GET" && c.req.path === "/api/mcp/oauth/client-metadata.json")) {
    await next();
    return;
  }
  const agentId = c.req.query("agent");
  if (!agentId) return c.json({ error: "missing_agent" }, 400);
  const { getRequestAuthContext, hasAgentAccess } = await loadMultiUserMiddlewareModule();
  if (!(await hasAgentAccess(getRequestAuthContext(c), agentId))) {
    return c.json({ error: "forbidden" }, 403);
  }
  await next();
});

// Aggregate agent endpoints (`/api/agents/status`, `/api/agents/sessions`)
// are shaped like `/api/agents/:id` but are not addressed to a single agent —
// they already filter their payload per-user via `getVisibleAgents`. Gating
// them with a per-agent access check would treat the literal segment
// ("status"/"sessions") as an agent id and reject every non-staff caller.
const AGGREGATE_AGENT_SEGMENTS = new Set(["status", "sessions"]);

app.use("/api/agents/:id", async (c, next) => {
  if (!currentExtensionRuntime().isEnabled("multiUser")) {
    await next();
    return;
  }

  if (AGGREGATE_AGENT_SEGMENTS.has(c.req.param("id"))) {
    await next();
    return;
  }

  const { requireAgentAccess } = await loadMultiUserMiddlewareModule();
  return requireAgentAccess("id")(c, next);
});
app.use("/api/agents/:id/*", async (c, next) => {
  if (!currentExtensionRuntime().isEnabled("multiUser")) {
    await next();
    return;
  }

  // The `:id/*` pattern also matches the bare aggregate paths (empty trailing
  // segment), so exclude them here too; their own sub-routes (e.g.
  // `/agents/:agentId/sessions/:sessionId`) still gate on the real agent id.
  if (AGGREGATE_AGENT_SEGMENTS.has(c.req.param("id"))) {
    await next();
    return;
  }

  const { requireAgentAccess } = await loadMultiUserMiddlewareModule();
  const denial = await requireAgentAccess("id")(c, next);
  if (denial?.status === 403 && (
    (c.req.method === "GET" && /^\/api\/agents\/[^/]+\/memory$/.test(c.req.path)) ||
    (c.req.method === "POST" && /^\/api\/agents\/[^/]+\/memory\/topics\/[^/]+\/drop$/.test(c.req.path))
  )) {
    return c.json({ error: "Agent access denied" }, 403);
  }
  return denial;
});
if (readEnv("DEV")) {
  app.get("/api/debug/events", (c) =>
    c.json({ events: agentEventBus.getRecentEvents() })
  );
}

app.use("/api/*", relayDeviceApi());
app.use("/api/*", relayHttp());

app.all("/api/*", async (c) => {
  const url = new URL(c.req.url);
  const pathname = url.pathname.startsWith("/api/")
    ? url.pathname.slice(4)
    : url.pathname === "/api"
      ? "/"
      : url.pathname;
  url.pathname = pathname || "/";
  const init = {
    method: c.req.method,
    headers: c.req.raw.headers,
    body: c.req.raw.body,
    signal: c.req.raw.signal,
    duplex: "half",
  };
  const request = new Request(url, init);

  let authContext: RequestAuthContext | null = null;
  let multiUserBearerVerified = false;
  if (currentExtensionRuntime().isEnabled("multiUser")) {
    const { forwardAuthContextToRequest, getRequestAuthContext, isVerifiedBearerRequest } =
      await loadMultiUserMiddlewareModule();
    authContext = getRequestAuthContext(c);
    // The marker comes from the outer middleware after it verified the bearer. It travels only in the bindings below.
    multiUserBearerVerified = authContext !== null && isVerifiedBearerRequest(c);
    forwardAuthContextToRequest(request, authContext);
  }

  // The socket peer reaches the inner API only through this binding. The remote link routes use it for rate limits.
  const peerAddress = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress;
  const { durableWeb, opsMetrics, rooms } = (c.env as { durableWeb?: DurableWeb; opsMetrics?: OpsMetrics; rooms?: RoomStore } | undefined) ?? {};
  return (getCurrentInnerApi() ?? api).fetch(request, { multiUserAuthContext: authContext, multiUserBearerVerified, peerAddress, durableWeb, opsMetrics, rooms });
});

app.all("/hooks/*", async (c) => {
  if (!currentExtensionRuntime().isEnabled("webhooks")) {
    return c.json({ error: "extension_disabled", extension: "webhooks" }, 404);
  }
  return (getCurrentInnerApi() ?? api).fetch(c.req.raw);
});

app.get("/health", (c) => c.json({ ok: true }));

async function canAccessAgent(
  authContext: RequestAuthContext | null,
  agentId: string
): Promise<boolean> {
  if (!currentExtensionRuntime().isEnabled("multiUser")) return true;
  if (!authContext) return false;
  const { hasAgentAccess } = await loadMultiUserMiddlewareModule();
  return hasAgentAccess(authContext, agentId);
}

function resolveGatewayBindHost(bind?: GatewayBindMode): string {
  const host = resolveBindHost(bind);
  if (bind === "tailnet" && host === "127.0.0.1") {
    console.warn(
      "[gateway] tailnet bind: no tailnet IP found, falling back to 127.0.0.1"
    );
  }
  return host;
}

function setupGracefulShutdown(server: ReturnType<typeof serve>, shutdown: () => void): void {
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  server.once("close", () => {
    process.off("SIGTERM", shutdown);
    process.off("SIGINT", shutdown);
  });
}

type GatewayServerOptions = DurableHostOptions & {
  channelContext?: import("../extensions/context.js").GatewayExtensionContext;
  /** The caller already holds and will release the home lock. */
  homeLock?: HomeLock;
  handleSignals?: boolean;
};

export function startServer(
  port?: number,
  host?: string,
  runtime: ExtensionRuntime = getExtensionRuntime(),
  durableOptions?: GatewayServerOptions,
  brokerOptions?: { feedSendComplete?: () => Promise<void>; recheckMs?: number },
) {
  const lock = durableOptions?.homeLock ? undefined : acquireHomeLock(CONFIG_DIR);
  try {
    assertRestoreComplete(CONFIG_DIR);
    return startLockedServer(port, host, runtime, durableOptions, brokerOptions, lock);
  } catch (error) {
    lock?.release();
    throw error;
  }
}

function startLockedServer(
  port: number | undefined,
  host: string | undefined,
  runtime: ExtensionRuntime,
  durableOptions: GatewayServerOptions | undefined,
  brokerOptions: { feedSendComplete?: () => Promise<void>; recheckMs?: number } | undefined,
  lock: HomeLock | undefined,
) {
  activeExtensionRuntime = runtime;
  const config = loadConfig();
  const hasSandboxAgents = config.agents.some(
    (agent) => agent.sandbox?.enabled
  );
  if (hasSandboxAgents) {
    const networkName = config.sandbox?.network?.name ?? "mage-agents";
    const internal = config.sandbox?.network?.internal ?? true;
    try {
      ensureNetwork(networkName, internal);
      cleanupOrphanContainers();
      const images = new Set(
        config.agents
          .filter((a) => a.sandbox?.enabled)
          .map((a) => a.sandbox?.image ?? "mage-agent:latest")
      );
      for (const image of images) {
        ensureAgentImage(image);
      }
      console.log("Container sandbox: network ready, orphans cleaned");
    } catch (error) {
      logError("Container sandbox setup failed", error);
    }
  }

  const resolvedPort = port ?? config.gateway?.port ?? 4000;
  // host arg > config.gateway.host > resolve from bind > default loopback
  const resolvedHost =
    host ??
    config.gateway?.host ??
    resolveGatewayBindHost(config.gateway?.bind);
  configureRelay(
    resolvedHost,
    () => runtime.isEnabled("multiUser"),
    config.ui?.tailscale?.mode === "serve",
    readEnv("UI_HOST") ?? resolveBindHost(config.ui?.bind)
  );
  const nodeBin = path.dirname(process.execPath);
  if (nodeBin && !process.env.PATH?.split(path.delimiter).includes(nodeBin)) {
    process.env.PATH = `${nodeBin}${path.delimiter}${process.env.PATH ?? ""}`;
  }

  console.log(`Starting gateway server on ${resolvedHost}:${resolvedPort}`);
  // Port 0 (tests) means "any free port". It is not a valid env port, and loadConfig refuses it.
  if (resolvedPort !== 0) Object.assign(process.env, withLegacyEnv({ MAGE_GATEWAY_PORT: String(resolvedPort) }));

  const opsMetrics = new OpsMetrics(CONFIG_DIR);
  const rooms = durableOptions?.channelContext?.roomStore ?? new RoomStore(CONFIG_DIR);
  const durableWeb = new DurableWeb(runtime, opsMetrics, durableOptions, durableOptions?.channelContext, rooms);
  const server = serve({
    fetch: (request, env) => app.fetch(request, { ...env, durableWeb, opsMetrics, rooms }),
    port: resolvedPort,
    hostname: resolvedHost,
  });
  // The browser link needs the address that the listener really bound. A host name can bind to any of its addresses.
  const recordListener = () => {
    const address = server.address();
    setGatewayListener(address && typeof address === "object" ? { address: address.address, port: address.port } : undefined);
    void durableWeb.resumeExisting(getActiveAgents());
  };
  if (server.listening) recordListener();
  else server.once("listening", recordListener);
  server.once("close", () => setGatewayListener(undefined));

  // The packaged app has no Vite. With a built UI directory, a second loopback listener serves it on the UI port.
  const webDist = readEnv("WEB_DIST");
  // Dev keeps running without Apps views. The packaged app exits, so the desktop shows its error page with Restart.
  const closeAppsListener = startAppsListener(
    config,
    resolvedHost,
    webDist
      ? (error) => {
          logError(`MCP Apps listener failed on port ${config.apps?.port ?? 4001}`, error);
          process.exit(1);
        }
      : undefined
  );
  let appsStopped = false;
  const stopApps = () => {
    if (appsStopped) return;
    appsStopped = true;
    closeAppsListener();
  };
  server.once("close", stopApps);

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("[gateway] Graceful shutdown initiated");
    stopApps();
    try {
      cleanupOrphanContainers();
    } catch (error) {
      logError("[gateway] Container cleanup failed", error);
    } finally {
      server.close();
    }
  };
  let closed: Promise<void> | undefined;
  const closeStores = () => closed ??= Promise.all([closeRuntimeToolServer(), durableWeb.close()]).then(() => undefined).finally(() => {
    try {
      rooms.close();
    } finally {
      lock?.release();
    }
  });
  server.once("close", () => {
    void closeStores().catch((error) => logError("Durable host shutdown failed", error));
  });

  if (webDist) {
    const uiPort = config.ui?.port ?? 3000;
    const uiServer = startUiListener({
      webDist,
      host: "127.0.0.1",
      port: uiPort,
      gatewayHost: ["0.0.0.0", "::"].includes(resolvedHost) ? "127.0.0.1" : resolvedHost,
      gatewayPort: resolvedPort,
      onError: (error) => {
        logError(`UI listener failed on 127.0.0.1:${uiPort}`, error);
        process.exit(1);
      },
    });
    console.log(`Serving web UI from ${webDist} on 127.0.0.1:${uiPort}`);
    server.once("close", () => {
      uiServer.close();
      uiServer.closeAllConnections();
    });
  }

  // Loaded by the first upgrade of a multi-user socket, so the sync check below finds it for every socket with a context.
  let loadedMultiUserModule: MultiUserMiddlewareModule | undefined;
  const wsAuthAdapter: WsBrokerAuthAdapter = {
    isMultiUserEnabled: () => currentExtensionRuntime().isEnabled("multiUser"),
    validateWebSocketRequest: async (request) => {
      loadedMultiUserModule = await loadMultiUserMiddlewareModule();
      return loadedMultiUserModule.validateWebSocketRequest(request);
    },
    isAuthContextActive: (authContext) => {
      // A bearer session has the ID `apikey:<key ID>`. A cookie session has no key to revoke.
      if (!authContext.session.id.startsWith("apikey:")) return true;
      if (!loadedMultiUserModule) return false;
      const state = loadedMultiUserModule.getManagedKeyState(authContext.session.id.slice("apikey:".length), authContext.user.id);
      return state === "active" || state === "unmanaged";
    },
    async recheckFeedSession(headers, auth) {
      const module = loadedMultiUserModule ?? await loadMultiUserMiddlewareModule();
      return module.recheckWebSocketSession(headers, auth);
    },
    canAccessAgent,
    getExtensionRuntime: currentExtensionRuntime,
  };
  new WsBroker({ ...brokerOptions, durableWeb, rooms }).attach(server as import("http").Server, wsAuthAdapter);
  server.once("close", startDeviceLinks(durableWeb.roomPeers, rooms.linked));

  if (durableOptions?.handleSignals !== false) setupGracefulShutdown(server, shutdown);

  void startConfiguredInternalSocket(config, resolveHomeDir());

  return Object.assign(server, { durableWeb, rooms, closeStores, shutdown });
}

export { app };
