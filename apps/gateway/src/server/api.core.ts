import { platformName } from "@mage/shared/branding";
import { createAgentSettingsRoutes } from "../agent-management/settings.js";
import { createAgentDeleteRoutes } from "../agent-management/delete.js";
import { bodyLimit } from "hono/body-limit";
import { createAgentWriter } from "../agent-management/create.js";
import { AgentManagementError, readAgentOwner } from "../agent-management/files.js";
import { readManagementBody } from "../agent-management/body.js";
import { createInstructionWriter } from "../desktop/agent-instructions.js";
import { createModelAccess, modelListResponse } from "../desktop/model-access.js";
import { allowsCatalogWriteOrigin } from "./extension-catalog-policy.js";
import { CatalogOperationError, installFromCatalog, listReleaseCatalog, removeFromCatalog } from "../extensions/release-catalog.js";
import { readCatalogRuntime, writeCatalogRuntimePath } from "../extensions/release-catalog-runtime.js";
import { readRuntimeStatuses } from "../extensions/runtime-status.js";
import { listAgentRuntimes } from "../sdk/registry.js";
import { ExtensionOperationBusyError, withExtensionMutation } from "../extensions/registry.js";
import { hasAdminRole, listsAsCapability } from "../extensions/runtime.js";
import { agentManagementModeBody, readAgentManagementMode, writeAgentManagementMode } from "../agent-management/mode.js";
import { cliRuntimeAllowed, cliRuntimesBody, isCliRuntimeAgent, readCliRuntimesMode, widensCliRuntimes, writeCliRuntimesMode } from "../agent-management/cli-runtimes.js";
import { agentManagementRequest } from "../agent-management/request.js";
import { desktopSetupAllowed } from "../desktop/guard.js";
import { createMcpAppRoutes, appsAvailable } from "../mcp-apps/views.js";
import { DEFAULT_BRAND_ICONS, defaultBrandIconPath, isDefaultBrandIcon, type DefaultBrandIcon } from "./default-brand-icons.js";
import { createReadStream, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { DURABLE_MAIN_SESSION_ID, isPiSdk, resolveDefaultProjectManager, resolveHomeDir, resolveQueueMode } from "@mage/shared";
import { eligibleMainAgents } from "@mage/shared/main-agent";
import { readMcpServerSources } from "../capabilities/catalog.js";
import { aggregateMcpCandidates, readMcpIconCache, readSharedMcpServerSources, readTopExtensions, sanitizeTopExtensions, writeTopExtensions } from "../extensions/top-extensions.js";
import {
  getActiveAgents,
  getAgent,
  getRawLoadedConfig,
  isAgentActive,
  loadConfig,
  resolveAgentEnv,
  resolveWorkspaceDir,
} from "../config/index.js";
import { isEnvRef } from "../config/secrets.js";
import { reloadAfterExtensionWrite as reloadAfterConfigWrite } from "../extensions/reload.js";
import {
  getExtensionRuntime,
  isExtensionLoaded,
  getHomeExtension,
  getLoadedExtensions,
} from "../extensions/registry.js";
import {
  buildExtensionCatalog,
  resolveExtensionDefinition,
} from "../extensions/catalog.js";
import {
  updateAgentExtensionConfig,
  type ExtensionConfigPatch,
} from "../extensions/agent-config-writer.js";
import { createWebhook, deleteWebhook, isSingleUserWebhookMode, listWebhooks, rotateWebhook, updateWebhook, WebhookAdminError, type AuthorizeWebhookActor } from "../webhooks/admin.js";
import {
  runAgent,
  getAllSessionsForAgent,
  getAgentStatuses,
  getSessionHistory,
  getFullSessionHistory,
} from "../agents/index.js";
import type { FullHistoryMessage, SimpleHistoryMessage, HistoryViewMode } from "@mage/shared";
import type { AgentConfig, GatewayConfig } from "@mage/shared";
import {
  getSessionEntry,
} from "../sessions/index.js";
import { resetSession, SessionStillStoppingError } from "../sessions/persistence.js";
import { getSession, isLiveSessionHiddenFrom } from "../agents/sessions.js";
import {
  saveUploadedFile,
  resolveUploadMimeType,
  getAllowedMimeTypes,
  MAX_UPLOAD_SIZE_BYTES,
  UploadTooLargeError,
  UploadTypeError,
} from "../media/upload.js";
import {
  getMediaFileMetadata,
  resolveMediaFilePath,
} from "../media/metadata.js";
import { DurableAttachmentError, durableWebSender, isDurableChatId, isDurableStopCommand, parseDurableWebSend, targetsDurableMain, ThreadError } from "../durable/contract.js";
import type { DurableHost } from "../durable/host.js";
import type { DurableWeb } from "../durable/web.js";
import type { OpsMetrics } from "./ops-metrics.js";
import { normalizeRunRequest, requestUserContext } from "./run-request.js";
import { historyPage, activeContextUsage } from "../history/page.js";
import { compactAgentSession } from "../agents/compact.js";
import {
  isSafeSessionId,
  parseSessionFileName,
  sessionIdIsInteractive,
  readSessionFile,
  type DurableSearchScope,
} from "../history/sessions.js";
import { matchSession } from "../history/session-search.js";
import { parseHistoryJsonl } from "../history/legacy-transcript.js";
import { ownLegacySessions } from "../session-history/legacy.js";
import { CONFIG_DIR } from "../config/index.js";
import { CredentialStore } from "../credentials/store.js";
import { createConnectionRoutes } from "../credentials/routes.js";
import { extensionSecretFields, getPersonalExtensionTokens, isValidPersonalValue, resolveExtensionTokenConfig, savePersonalExtensionTokens, type PersonalExtensionValues } from "../credentials/extension-tokens.js";
import { getUserHistoryDir } from "@mage/extension-multi-user/isolation";
import {
  appendSessionMeta,
  invalidateResolvedHistoryFile,
  readSessionMeta,
} from "../history/store.js";
import { resolveSessionDataFile } from "../sessions/files.js";
import { createOAuthRoutes } from "../oauth/routes.js";
import { createMainAgentRoutes } from "../main-agent/routes.js";
import { createDurableModeRoutes } from "../durable-mode/routes.js";
import { localProfileRoutes } from "../local-user/routes.js";
import { createAgentActivityRoutes } from "../durable-mode/agent-activity.js";
import { createSidebarOrderRoutes } from "../durable-mode/sidebar-order.js";
import { ingressFence } from "../durable-mode/fence.js";
import { logError } from "../logging.js";
import { durableAgentEligible, durableModeEnabledFor, durableModeFor } from "../durable-mode/resolve.js";
import { feedWindowQuery } from "./feed-query.js";
import { createArtifactRoutes } from "../artifacts/routes.js";
import { createRoomRoutes } from "../rooms/routes.js";
import type { RoomStore } from "../rooms/store.js";
import { createChatProjectRoutes } from "../chat-projects/routes.js";
import { createSkillRoutes } from "../skills/routes.js";
import { getSkillContext, resolveSkillActor } from "../skills/context.js";
import { ImportTokenStore } from "../skills/import-tokens.js";
import { listSkillRecipients, skillOwnerName } from "../skills/http-auth.js";
import { ChatProjectStore, isSafeChatProjectId } from "../chat-projects/store.js";
import { ChatShareStore } from "../chat-shares/store.js";
import { getOAuthService } from "../oauth/service.js";
import { readToolLabels } from "../maintenance/tool-labels.js";
import { loadSuggestions } from "../suggestions/loader.js";
import { listAgentDashboards } from "../canvas/list.js";
import { getDashboardRegistry } from "../canvas/store.js";
import { createDashboardResourceRoutes } from "../canvas/routes.js";
import { DashboardPinStore } from "../canvas/pins.js";
import { resolveDashboardHttpActor, listDashboardRecipients, dashboardOwnerName } from "../canvas/http-auth.js";
import { DASHBOARD_EMBED_ASSET_VERSION, DASHBOARD_EMBED_POLICY_VERSION, DASHBOARD_EMBED_VERSION } from "../canvas/embed-contract.js";
import { getAuditActor, listSettingsChanges, recordSettingsChange } from "../audit/store.js";
import { diffSettings } from "../audit/diff.js";
import { modelQuotaDisplay, modelQuotaEnabled, modelQuotaStore } from "../model-quota/runtime.js";
import { writeModelQuotaSettings } from "../model-quota/settings.js";
import { fiveHourState, pace } from "../model-quota/policy.js";
import { decodeRibbonAvatar } from "@mage/shared/ribbon-avatar";
import { AVATAR_MIME_TYPES, isManagedDefaultAvatar } from "./agent-avatar.js";
import { getLinkCallbackPort, isRelayEnabled } from "../relay/state.js";
import { createSubagentsSettingsRoutes } from "./subagents-settings.js";

const api = new Hono();
// Browser form posts need the same origin check as our other configuration writes.
api.use("/agent-management/*", checkManagementWriteOrigin);
api.use("/agents/:id", checkManagementWriteOrigin);
api.use("/agents/:id/settings/*", checkManagementWriteOrigin);
api.use("/admin/agent-management", checkManagementWriteOrigin);
api.use("/admin/cli-runtimes", checkManagementWriteOrigin);
api.use("/admin/model-quota", checkManagementWriteOrigin);
api.use("/admin/durable/backup", checkManagementWriteOrigin);
api.use("/me/profile", checkManagementWriteOrigin);
api.use("/me/profile/photo", checkManagementWriteOrigin);

async function checkManagementWriteOrigin(c: Context, next: () => Promise<void>) {
  if (c.req.method !== "GET" && c.req.method !== "HEAD" && !allowsCatalogWriteOrigin(c.req.header("Origin"))) {
    return c.json({ error: "untrusted_origin" }, 403);
  }
  await next();
}

// Hono fetch creates a fresh context. Carry only the outer host’s authenticated
// identity through its in-process bindings, never through caller-supplied headers.
api.use("*", async (c: Context, next) => {
  const bindings = c.env as {
    multiUserAuthContext?: import("@mage/extension-multi-user").RequestAuthContext | null;
    multiUserBearerVerified?: boolean;
  } | undefined;
  const authContext = bindings?.multiUserAuthContext;
  if (authContext) {
    c.set("multiUserAuthContext", authContext);
    const agentId = c.req.path.startsWith("/mcp/") ? c.req.query("agent") : undefined;
    if (agentId) {
      const { canManageAgent } = await loadMultiUserApiDeps();
      c.set("mcpCanManageAgent", canManageAgent(authContext, agentId));
    }
  }
  // The outer host sets this binding after it verified a bearer. A request header never reaches it.
  if (authContext && bindings?.multiUserBearerVerified === true) c.set("multiUserBearerVerified", true);
  await next();
});
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type MultiUserApiDeps = {
  getForwardedAuthContext: typeof import("@mage/extension-multi-user").getForwardedAuthContext;
  getAgentFilter: typeof import("@mage/extension-multi-user").getAgentFilter;
  hasAgentAccess: typeof import("@mage/extension-multi-user").hasAgentAccess;
  canManageAgent: typeof import("@mage/extension-multi-user").canManageAgent;
};

let multiUserApiDepsPromise: Promise<MultiUserApiDeps> | null = null;

function loadMultiUserApiDeps(): Promise<MultiUserApiDeps> {
  multiUserApiDepsPromise ??= import("@mage/extension-multi-user").then(
    (module) => ({
      getForwardedAuthContext: module.getForwardedAuthContext,
      getAgentFilter: module.getAgentFilter,
      hasAgentAccess: module.hasAgentAccess,
      canManageAgent: module.canManageAgent,
    })
  );
  return multiUserApiDepsPromise;
}

/**
 * True when the multi-user handlers and the key recovery service of the gateway link are ready. A module that cannot
 * answer counts as not ready, so the capability never shows for a gateway that cannot serve it.
 */
async function isGatewayLinkReady(): Promise<boolean> {
  if (!isExtensionLoaded("multiUser")) return false;
  try {
    return (await import("@mage/extension-multi-user")).isGatewayLinkReady() === true;
  } catch {
    return false;
  }
}

async function getRequestAuthContext(c: Context) {
  if (!isExtensionLoaded("multiUser")) return null;
  const { getForwardedAuthContext } = await loadMultiUserApiDeps();
  return getForwardedAuthContext(c.req.raw.headers);
}

/**
 * True iff the caller may access `agentId`. In single-user mode (or when the
 * multi-user extension is not loaded) there is no access boundary, so allow.
 * In multi-user mode this delegates to the access resolver, which applies
 * caller bypasses and resolves chat access from fork visibility and team
 * membership.
 */
async function callerHasAgentAccess(
  c: Context,
  agentId: string
): Promise<boolean> {
  if (!isExtensionLoaded("multiUser")) return true;
  const { hasAgentAccess } = await loadMultiUserApiDeps();
  const authContext = await getRequestAuthContext(c);
  if (!authContext) return false;
  return hasAgentAccess(authContext, agentId);
}

async function getRequestUserId(c: Context): Promise<string | undefined> {
  return (await getRequestAuthContext(c))?.session.userId;
}

// Per-user, per-agent "Connect your tools" prompt seen flag (auth.db). Multi-user only.
async function resolveConnectPromptStore(c: Context) {
  const userId = await getRequestUserId(c);
  if (!userId) return null;
  const { getMultiUserRuntime } = await import("@mage/extension-multi-user");
  const store = getMultiUserRuntime()?.connectPrompt;
  return store ? { userId, store } : null;
}

api.get("/me/connect-prompt/:agentId", async (c) => {
  const ctx = await resolveConnectPromptStore(c);
  if (!ctx) return c.json({ supported: false, seen: true, at: null });
  return c.json({ supported: true, ...ctx.store.get(ctx.userId, c.req.param("agentId")) });
});

api.put("/me/connect-prompt/:agentId", async (c) => {
  const ctx = await resolveConnectPromptStore(c);
  if (!ctx) return c.json({ supported: false, seen: true, at: null });
  return c.json({ supported: true, ...ctx.store.markSeen(ctx.userId, c.req.param("agentId")) });
});

api.delete("/me/connect-prompt/:agentId", async (c) => {
  const ctx = await resolveConnectPromptStore(c);
  if (!ctx) return c.json({ supported: false, seen: true, at: null });
  return c.json({ supported: true, ...ctx.store.clear(ctx.userId, c.req.param("agentId")) });
});

async function isSuperadminRequest(c: Context): Promise<boolean> {
  if (!isExtensionLoaded("multiUser")) return true;
  const role = (await getRequestAuthContext(c))?.user.role;
  return Array.isArray(role) ? role.includes("superadmin") : role === "superadmin";
}

api.get("/ops/metrics", async (c) => {
  if (!(await isSuperadminRequest(c))) return c.json({ error: "forbidden" }, 403);
  c.header("Cache-Control", "no-store");
  const { opsMetrics, durableWeb } = (c.env as { opsMetrics?: OpsMetrics; durableWeb?: DurableWeb } | undefined) ?? {};
  const metrics: Array<{ id: string; agentId: string; value: number; at?: string }> = opsMetrics?.snapshot() ?? [];
  if (durableWeb) {
    const { queueAgeSeconds, uncertain } = await durableWeb.deliveryMetrics();
    metrics.push(
      { id: "queue_age_seconds", agentId: "*", value: queueAgeSeconds },
      { id: "uncertain_deliveries", agentId: "*", value: uncertain },
    );
  }
  const restore = await opsMetrics?.restoreOutcome;
  if (restore) metrics.push({ id: "restore_outcome", agentId: "*", value: restore.outcome === "ok" ? 1 : 0, at: restore.at });
  return c.json({ metrics });
});

api.get("/admin/durable/delivery", async (c) => {
  if (!(await isSuperadminRequest(c))) return c.json({ error: "forbidden" }, 403);
  c.header("Cache-Control", "no-store");
  const durableWeb = (c.env as { durableWeb?: DurableWeb } | undefined)?.durableWeb;
  return c.json(await durableWeb?.deliveryMetrics() ?? { queueAgeSeconds: 0, pending: 0, uncertain: 0 });
});

api.post("/admin/durable/backup", async (c) => {
  if (!(await isSuperadminRequest(c))) return c.json({ error: "forbidden" }, 403);
  c.header("Cache-Control", "no-store");
  const durableWeb = (c.env as { durableWeb?: DurableWeb } | undefined)?.durableWeb;
  if (!durableWeb) return c.json({ error: "Gateway is unavailable for backup." }, 503);
  try {
    return c.json(await durableWeb.backup());
  } catch (error) {
    logError("Durable backup failed", error);
    return c.json({ error: "Durable backup failed. See the gateway log." }, 503);
  }
});

async function getAgentManagementRequest(c: Context) {
  const multiUser = loadConfig().extensions?.multiUser?.enabled === true;
  return agentManagementRequest(multiUser, multiUser ? await getRequestUserId(c) : undefined);
}

api.get("/agent-management/permissions", async (c) => {
  c.header("Cache-Control", "no-store");
  const { canCreate } = await getAgentManagementRequest(c);
  return c.json({ canCreate, ribbonAvatars: true });
});

export const modelAccess = createModelAccess(CONFIG_DIR);
const createManagedAgent = createAgentWriter(CONFIG_DIR, modelAccess.listModels, createInstructionWriter(modelAccess.getAuth));
const managementBodyLimit = bodyLimit({
  maxSize: MAX_UPLOAD_SIZE_BYTES,
  onError: (c) => c.json({ error: "body_too_large", message: "The request is too large." }, 413),
});

api.get("/agent-management/models", async (c) => {
  c.header("Cache-Control", "no-store");
  const requester = await getAgentManagementRequest(c);
  if (!requester.canCreate) return c.json({ error: "forbidden" }, 403);
  try {
    return c.json(modelListResponse(await modelAccess.listModels({ singleUserOnly: requester.cliRuntimes })));
  } catch {
    return c.json({ error: "model_list_failed", message: `${platformName(loadConfig().branding)} could not read the model list. Try again.` }, 500);
  }
});

api.post("/agent-management/agents", managementBodyLimit, async (c) => {
  const requester = await getAgentManagementRequest(c);
  if (!requester.canCreate || !requester.actor) return c.json({ error: "forbidden" }, 403);
  try {
    const { json, upload } = await readManagementBody(c);
    let access;
    if (requester.multiUser) {
      const { getMultiUserRuntime } = await import("@mage/extension-multi-user");
      const forks = getMultiUserRuntime()?.forks;
      if (!forks) return c.json({ error: "write_failed", message: "Agent access records are unavailable." }, 500);
      access = {
        hasRow: (id: string) => !!(forks.getForkByAgentId(id) ?? forks.getForkByPool(id)),
        reservePrivate: forks.reservePrivate,
      };
    }
    const { agent, status } = await createManagedAgent(json, { creatorId: requester.actor.userId, singleUserOnly: requester.cliRuntimes, upload, access });
    return c.json(agent, status);
  } catch (error) {
    if (error instanceof AgentManagementError) return c.json({ error: error.code, message: error.message }, error.status);
    throw error;
  }
});

api.route("/", createAgentSettingsRoutes({
  requester: getAgentManagementRequest,
  canChat: callerHasAgentAccess,
  canManageVisibility: async (c, id) => {
    const { canManageAgent } = await loadMultiUserApiDeps();
    return canManageAgent(await getRequestAuthContext(c), id);
  },
  listModels: modelAccess.listModels,
}));
api.route("/", createAgentDeleteRoutes({ home: CONFIG_DIR, requester: getAgentManagementRequest }));

const agentManagementAdminPath = "/admin/agent-management";
api.use(agentManagementAdminPath, async (c, next) => {
  c.header("Cache-Control", "no-store");
  if (!isExtensionLoaded("multiUser") || !(await isSuperadminRequest(c))) return c.json({ error: "forbidden" }, 403);
  await next();
});
api.get(agentManagementAdminPath, (c) => c.json(readAgentManagementMode()));
api.put(agentManagementAdminPath, async (c) => {
  const actor = await getAuditActor(c);
  const change = agentManagementModeBody.safeParse(await c.req.json().catch(() => null));
  const before = readAgentManagementMode();
  if (before.locked) return c.json({ error: "mode_locked" }, 403);
  if (!change.success) return c.json({ error: "invalid_mode" }, 400);
  writeAgentManagementMode(change.data.mode);
  const after = readAgentManagementMode();
  recordSettingsChange({
    ...actor, action: "agent_management.update", targetType: "agent-management",
    changes: diffSettings({ mode: before.mode }, { mode: after.mode }, []),
  });
  return c.json(after);
});

const cliRuntimesAdminPath = "/admin/cli-runtimes";
api.use(cliRuntimesAdminPath, async (c, next) => {
  c.header("Cache-Control", "no-store");
  if (!isExtensionLoaded("multiUser") || !(await isSuperadminRequest(c))) return c.json({ error: "forbidden" }, 403);
  await next();
});
api.get(cliRuntimesAdminPath, (c) => c.json(readCliRuntimesMode()));
api.put(cliRuntimesAdminPath, async (c) => {
  const actor = await getAuditActor(c);
  const change = cliRuntimesBody.safeParse(await c.req.json().catch(() => null));
  const before = readCliRuntimesMode();
  if (before.locked) return c.json({ error: "mode_locked" }, 403);
  if (!change.success) return c.json({ error: "invalid_mode" }, 400);
  const { level, warningAccepted } = change.data;
  const widening = widensCliRuntimes(level, before.mode);
  if (widening && warningAccepted !== true) return c.json({ error: "warning_required" }, 409);
  writeCliRuntimesMode(level, widening && actor.actorUserId ? { userId: actor.actorUserId, at: new Date().toISOString() } : undefined);
  const after = readCliRuntimesMode();
  recordSettingsChange({
    ...actor, action: "cli_runtimes.update", targetType: "cli-runtimes",
    changes: diffSettings({ mode: before.mode }, { mode: after.mode }, []),
  });
  return c.json(after);
});

const extensionCatalogPath = "/admin/extension-catalog";
api.use(`${extensionCatalogPath}/*`, async (c, next) => {
  c.header("Cache-Control", "no-store");
  if (loadConfig().extensionCatalog?.enabled === false) return c.json({ error: "The catalog is disabled." }, 404);
  if (!(await isSuperadminRequest(c))) return c.json({ error: "Only a superadmin can use the catalog." }, 403);
  if (c.req.method !== "GET" && !allowsCatalogWriteOrigin(c.req.header("Origin"))) {
    return c.json({ error: "The browser origin is not allowed." }, 403);
  }
  await next();
});

function extensionCatalogError(c: Context, error: unknown) {
  if (error instanceof CatalogOperationError) return c.json({ error: error.message }, error.status);
  if (error instanceof ExtensionOperationBusyError) return c.json({ error: error.message }, 409);
  return c.json({ error: error instanceof Error ? error.message : "The extension operation failed." }, 409);
}

// Linked gateways can serve an older admin UI during an upgrade.
function catalogRowToWire<T extends { minMage?: string }>(row: T) {
  return row.minMage === undefined ? row : { ...row, minYoplai: row.minMage };
}

api.get(extensionCatalogPath, async (c) => {
  try {
    const view = await withExtensionMutation(() => listReleaseCatalog(loadConfig()), true);
    return c.json({ ...view, entries: view.entries.map(catalogRowToWire) });
  }
  catch (error) { return extensionCatalogError(c, error); }
});
api.post(`${extensionCatalogPath}/refresh`, async (c) => {
  try {
    const view = await withExtensionMutation(() => listReleaseCatalog(loadConfig(), true), true);
    return c.json({ ...view, entries: view.entries.map(catalogRowToWire) });
  }
  catch (error) { return extensionCatalogError(c, error); }
});
api.get(`${extensionCatalogPath}/:id/runtime`, async (c) => {
  try { return c.json(await readCatalogRuntime(c.req.param("id"))); }
  catch (error) { return extensionCatalogError(c, error); }
});
const catalogRuntimePathBody = z.object({ path: z.string().max(4096).nullable() });
api.put(`${extensionCatalogPath}/:id/runtime`, async (c) => {
  const body = catalogRuntimePathBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: "Path must be a string of up to 4096 characters or null." }, 400);
  try {
    const id = c.req.param("id");
    const actor = await getAuditActor(c);
    const { before, after } = await writeCatalogRuntimePath(id, body.data.path);
    if (before !== after) {
      recordSettingsChange({ ...actor, actorUserId: actor.actorUserId ?? "local", action: "extension.runtime.update",
        targetType: "extension", targetId: id, changes: [{ field: "path", before, after }] });
    }
    return c.json({ override: after });
  } catch (error) { return extensionCatalogError(c, error); }
});
api.post(`${extensionCatalogPath}/:id/install`, async (c) => {
  try {
    const actor = await getAuditActor(c);
    const actorUserId = actor.actorUserId ?? "local";
    const { entry, action, previousSha256 } = await installFromCatalog(loadConfig(), c.req.param("id"), actorUserId);
    recordSettingsChange({ ...actor, actorUserId, action, targetType: "extension", targetId: entry.id,
      changes: [{ field: "sha256", before: previousSha256, after: entry.sha256 }] });
    return c.json(catalogRowToWire(entry));
  } catch (error) { return extensionCatalogError(c, error); }
});
api.delete(`${extensionCatalogPath}/:id`, async (c) => {
  try {
    const actor = await getAuditActor(c);
    const id = c.req.param("id");
    const previousSha256 = await removeFromCatalog(loadConfig(), id);
    recordSettingsChange({ ...actor, actorUserId: actor.actorUserId ?? "local", action: "extension.remove", targetType: "extension", targetId: id,
      changes: [{ field: "sha256", before: previousSha256, after: null }] });
    return c.json({ ok: true });
  } catch (error) { return extensionCatalogError(c, error); }
});

api.get("/top-extensions", (c) => c.json(readTopExtensions()));

api.get("/admin/model-quota", async (c) => {
  c.header("Cache-Control", "no-store");
  try {
    if (!(await isSuperadminRequest(c))) return c.json({ error: "forbidden" }, 403);
    const generatedAt = Math.floor(Date.now() / 1000);
    const logins = modelQuotaStore.list().map((snapshot) => {
      const window = (kind: "five-hour" | "weekly" | "monthly") => {
        const value = snapshot.windows.find((entry) => entry.kind === kind);
        return value ? { usedPercent: value.usedPercent, resetAt: value.resetAt, ...(value.status === undefined ? {} : { status: value.status }) } : null;
      };
      const weeklyPace = pace(snapshot, "weekly", generatedAt);
      return {
        provider: snapshot.provider,
        accountRef: snapshot.accountRef,
        ...(snapshot.planLabel === undefined ? {} : { plan: snapshot.planLabel }),
        source: snapshot.source ?? null,
        updatedAt: snapshot.updatedAt ?? null,
        stale: snapshot.stale,
        error: snapshot.errorKind ?? null,
        fiveHour: window("five-hour"),
        weekly: window("weekly"),
        monthly: window("monthly"),
        weeklyPace: weeklyPace === "unknown" ? null : weeklyPace,
        fiveHourState: fiveHourState(snapshot, generatedAt),
      };
    });
    const config = loadConfig();
    return c.json({ generatedAt, pollingEnabled: modelQuotaEnabled(config), display: modelQuotaDisplay(config), logins });
  } catch {
    return c.json({ error: "Failed to read model quota" }, 500);
  }
});

async function listTopExtensionCandidates() {
  const config = loadConfig();
  const sampleAgent = config.agents[0] ?? ({ id: "_", name: "_", workspace: CONFIG_DIR } as AgentConfig);
  const catalog = await buildExtensionCatalog(config, sampleAgent, { configurable: false });
  const extensions = catalog.map((entry) => ({
    id: entry.id,
    displayName: entry.displayName,
    description: entry.description,
    builtIn: entry.builtIn,
    ...(entry.iconDataUri ? { iconDataUri: entry.iconDataUri } : {}),
  }));
  const agentNames = new Map(config.agents.map((agent) => [agent.id, agent.name]));
  const sources = [...await readMcpServerSources(config.agents), ...readSharedMcpServerSources(config.agents)];
  const mcp = aggregateMcpCandidates(
    sources.map((source) => ({ ...source, agentName: agentNames.get(source.agentId) })),
    readMcpIconCache()
  );
  return { extensions, mcp };
}

api.get("/admin/top-extensions", async (c) => {
  if (!(await isSuperadminRequest(c))) return c.json({ error: "forbidden" }, 403);
  return c.json({ ...readTopExtensions(), candidates: await listTopExtensionCandidates() });
});

api.put("/admin/top-extensions", async (c) => {
  if (!(await isSuperadminRequest(c))) return c.json({ error: "forbidden" }, 403);
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || !Array.isArray((body as { extensions?: unknown }).extensions) || !Array.isArray((body as { mcp?: unknown }).mcp)) {
    return c.json({ error: "extensions and mcp must be arrays" }, 400);
  }
  const { extensions: candidates } = await listTopExtensionCandidates();
  const before = readTopExtensions();
  const next = sanitizeTopExtensions({ ...body, system: "system" in body ? body.system : before.system }, new Set(candidates.map((entry) => entry.id)));
  if (isExtensionLoaded("multiUser")) {
    next.extensions = next.extensions.filter((id) => !next.system.extensions.includes(id));
    next.mcp = next.mcp.filter((url) => !next.system.mcp.includes(url));
  }
  writeTopExtensions(next);
  recordSettingsChange({ ...await getAuditActor(c), action: "top_extensions.update", targetType: "top-extensions",
    changes: diffSettings(before, next, []),
  });
  return c.json(next);
});

async function canViewAgentPrivateMeta(c: Context): Promise<boolean> {
  if (!isExtensionLoaded("multiUser")) return true;
  const authContext = await getRequestAuthContext(c);
  return hasAdminRole(authContext?.user.role);
}

async function canConfigureAgentExtensions(
  c: Context,
  agentId: string
): Promise<boolean> {
  if (!isExtensionLoaded("multiUser")) return true;
  const authContext = await getRequestAuthContext(c);
  if (!authContext) return false;
  const { hasAgentAccess } = await loadMultiUserApiDeps();
  return hasAgentAccess(authContext, agentId);
}

/**
 * Team extension settings require management of the owning agent.
 */
async function canConfigureTeamExtensions(c: Context, agentId: string): Promise<boolean> {
  if (!isExtensionLoaded("multiUser")) return true;
  const { canManageAgent } = await loadMultiUserApiDeps();
  return canManageAgent(await getRequestAuthContext(c), agentId);
}

function findExtensionConfigEnvRef(config: Record<string, unknown>): string | undefined {
  const pending = Object.entries(config);
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [field, value] = next;
    if (isEnvRef(value)) return field;
    if (value === null || typeof value !== "object") continue;
    for (const [key, child] of Object.entries(value)) {
      pending.push([Array.isArray(value) ? `${field}[${key}]` : `${field}.${key}`, child]);
    }
  }
  return undefined;
}

/**
 * Whether the requester (personal) or the team connection for the provider
 * grants every scope this extension needs. Extensions sharing one provider
 * account (e.g. Gmail + Drive on Google) are not "connected" until their own
 * scopes are granted.
 */
function hasOAuthConnection(
  agentId: string,
  oauth: { provider: string; scopes: string[]; personalScopes?: string[] },
  userId?: string
): boolean {
  try {
    const connection = getOAuthService().getConnection(agentId, oauth.provider, userId);
    if (!connection) return false;
    const required = connection.scope === "personal" ? oauth.personalScopes ?? oauth.scopes : oauth.scopes;
    return required.every((scope) => connection.scopes?.includes(scope));
  } catch {
    return false;
  }
}

async function requesterExtensionCatalog(c: Context, config: GatewayConfig, agent: AgentConfig) {
  const rawConfig = getRawLoadedConfig();
  const auth = await getRequestAuthContext(c);
  const canConfigureTeam = await canConfigureTeamExtensions(c, agent.id);
  const catalog = await buildExtensionCatalog(config, agent, { configurable: true, rawConfig, ...(auth ? { requesterUserId: auth.user.id } : {}) });
  return catalog.map((catalogEntry) => {
    const entry = {
      ...catalogEntry,
      canConfigureTeam,
      ...(catalogEntry.oauth ? { oauthConnected: hasOAuthConnection(agent.id, catalogEntry.oauth, auth?.user.id) } : {}),
    };
    if (!auth || entry.teamOnly) return entry;
    const fields = extensionSecretFields(entry);
    const personal = getPersonalExtensionTokens(new CredentialStore(), agent.id, auth.user.id, entry.id);
    // OAuth extensions without credential fields still keep personal settings (e.g. Drive allowWrite).
    if (!fields.length) return entry.oauth ? { ...entry, personalConfigValues: personal ?? {} } : entry;
    const personalConfigValues = Object.fromEntries(Object.entries(personal ?? {}).filter(([field]) => !fields.includes(field)));
    return { ...entry, personalSecretFields: fields.filter((field) => !!personal?.[field]), personalConfigValues };
  });
}

function findWritableExtensionAgent(
  config: GatewayConfig,
  agentId: string
): AgentConfig | undefined {
  return config.agents.find((candidate) => candidate.id === agentId);
}

async function getVisibleAgents(c: Context) {
  const agents = getActiveAgents();
  if (!isExtensionLoaded("multiUser")) {
    return agents;
  }

  const authContext = await getRequestAuthContext(c);
  if (!authContext) return agents;

  const { getAgentFilter } = await loadMultiUserApiDeps();
  const visible = getAgentFilter(authContext.user.id, authContext.user.role)(agents);
  // Below the level, CLI runtime agents are hidden. With the mode off they stay listed.
  const { mode } = readCliRuntimesMode();
  return mode === "off" || cliRuntimeAllowed(mode, typeof authContext.user.role === "string" ? authContext.user.role : undefined) ? visible : visible.filter((agent) => !isCliRuntimeAgent(agent));
}

async function getEligibleMainAgents(c: Context) {
  return eligibleMainAgents(await getVisibleAgents(c));
}

function contentDispositionFilename(filename: string): string {
  return filename.replace(/["\\\r\n]/g, "_");
}

// OAuth connect framework (authorize + callback + status/disconnect).
api.route("/", createMainAgentRoutes({ dataDir: CONFIG_DIR, getUserId: getRequestUserId, getEligibleAgents: getEligibleMainAgents }));
api.route("/", createDurableModeRoutes({ dataDir: CONFIG_DIR, getUserId: getRequestUserId, isMultiUser: () => isExtensionLoaded("multiUser") }));
api.route("/", localProfileRoutes);
api.route("/", createSidebarOrderRoutes({
  dataDir: CONFIG_DIR,
  getUserId: getRequestUserId,
  isMultiUser: () => isExtensionLoaded("multiUser"),
  getVisibleAgentIds: async (c) => (await getVisibleAgents(c)).map((agent) => agent.id),
}));
api.route("/", createAgentActivityRoutes({
  dataDir: CONFIG_DIR,
  getUserId: getRequestUserId,
  isMultiUser: () => isExtensionLoaded("multiUser"),
  getVisibleAgentIds: async (c) => (await getVisibleAgents(c)).map((agent) => agent.id),
}));
api.route("/", createConnectionRoutes({ canAccessAgent: callerHasAgentAccess, getUserId: getRequestUserId, isMultiUser: () => isExtensionLoaded("multiUser") }));
api.route("/", createArtifactRoutes({
  getUserId: getRequestUserId,
  isMultiUser: () => isExtensionLoaded("multiUser"),
  canAccessAgent: async (c, agentId) => !!getAgent(agentId) && await callerHasAgentAccess(c, agentId),
  getThreadTitles: async (c, agentId, principal) => {
    const agent = getAgent(agentId);
    const durableWeb = (c.env as { durableWeb?: DurableWeb } | undefined)?.durableWeb;
    const host = agent && durableWeb ? await durableWeb.existingHost(agent) : undefined;
    return host ? host.threadTitles(principal) : new Map();
  },
}));
api.route("/", createRoomRoutes({
  getUserId: getRequestUserId,
  getRooms: (c) => (c.env as { rooms: RoomStore }).rooms,
  getDurableWeb: (c) => (c.env as { durableWeb: DurableWeb }).durableWeb,
  isMultiUser: () => isExtensionLoaded("multiUser"),
  getSender: async (c) => durableWebSender(await getRequestAuthContext(c)),
  canAccessAgent: async (c, agentId) => !!getAgent(agentId) && await callerHasAgentAccess(c, agentId),
}));
api.route("/", createChatProjectRoutes({
  getUserId: getRequestUserId,
  getAgentIds: () => loadConfig().agents.map((agent) => agent.id),
  deleteRoom: (c, id, ownerUserId) => (c.env as { rooms?: RoomStore } | undefined)?.rooms?.deleteRoom(id, ownerUserId),
}));
api.route("/", createSkillRoutes({
  getContext: getSkillContext,
  tokens: new ImportTokenStore(CONFIG_DIR),
  getActor: async (c) => resolveSkillActor((c.get("multiUserAuthContext") as import("@mage/extension-multi-user").RequestAuthContext | undefined)?.user.id),
  getAgents: async (c) => (await getVisibleAgents(c)).filter((agent) => isPiSdk(agent.sdk)).map((agent) => ({ id: agent.id, name: agent.name, directory: path.join(resolveWorkspaceDir(agent.workspace), "skills") })),
  getOwnerName: skillOwnerName,
  getRecipients: listSkillRecipients,
  publicBaseUrl: () => {
    const config = loadConfig();
    return config.server?.baseUrl ?? config.web?.baseUrl ?? `http://localhost:${config.gateway?.port ?? 4000}`;
  },
  audit: async (c, action, targetId, changes) => recordSettingsChange({ ...await getAuditActor(c), action, targetType: "skill", targetId, changes }),
}));
api.route("/", createOAuthRoutes(
  undefined,
  callerHasAgentAccess,
  getRequestUserId,
  canConfigureTeamExtensions
));

api.get("/theme.css", async (c) => {
  const themePath = path.join(resolveHomeDir(), "theme.css");
  try {
    const css = await fs.readFile(themePath, "utf8");
    c.header("Content-Type", "text/css");
    c.header("Cache-Control", "no-cache");
    return c.body(css);
  } catch {
    return c.body(null, 204);
  }
});

const BRANDING_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

function brandingMimeType(file: string): string {
  return BRANDING_MIME_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

async function sendBrandingFile(c: Context, filePath: string) {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return c.json({ error: "Not found" }, 404);
    const stream = createReadStream(filePath);
    c.header("Content-Type", brandingMimeType(filePath));
    c.header("Cache-Control", "public, max-age=3600");
    return c.body(Readable.toWeb(stream) as unknown as ReadableStream);
  } catch {
    return c.json({ error: "Not found" }, 404);
  }
}

function serveDefaultBrandIcon(c: Context, name: DefaultBrandIcon) {
  const filePath = defaultBrandIconPath(name);
  return filePath ? sendBrandingFile(c, filePath) : c.json({ error: "Not found" }, 404);
}

async function serveBrandingFile(c: Context, configured: string | undefined) {
  if (!configured) return c.json({ error: "Not found" }, 404);
  const homeDir = resolveHomeDir();
  const filePath = path.resolve(homeDir, configured);
  const relative = path.relative(homeDir, filePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return c.json({ error: "Invalid path" }, 400);
  }
  return sendBrandingFile(c, filePath);
}

/** The configured icon, or Mage's own icon for this use when none is configured. */
function serveBrandingIcon(c: Context, fallback: DefaultBrandIcon) {
  const configured = loadConfig().branding?.icon;
  return configured ? serveBrandingFile(c, configured) : serveDefaultBrandIcon(c, fallback);
}

api.get("/branding/logo", (c) => serveBrandingFile(c, loadConfig().branding?.logo));

api.get("/branding/icon", (c) => serveBrandingIcon(c, DEFAULT_BRAND_ICONS.favicon));

api.get("/branding/apple-touch-icon", (c) => serveBrandingIcon(c, DEFAULT_BRAND_ICONS.appleTouch));

api.get("/branding/default/:name", (c) => {
  const name = c.req.param("name");
  return isDefaultBrandIcon(name) ? serveDefaultBrandIcon(c, name) : c.json({ error: "Not found" }, 404);
});

api.get("/manifest.webmanifest", (c) => {
  const branding = loadConfig().branding;
  const name = platformName(branding);
  c.header("Content-Type", "application/manifest+json");
  c.header("Cache-Control", "no-cache");
  return c.body(
    JSON.stringify({
      name,
      short_name: name,
      start_url: "/",
      scope: "/",
      display: "standalone",
      background_color: "#0a0a0a",
      theme_color: "#0a0a0a",
      icons: branding?.icon
        ? [
            {
              src: "/api/branding/icon",
              sizes: "any",
              type: brandingMimeType(branding.icon),
              purpose: "any",
            },
          ]
        : [
            { src: `/api/branding/default/${DEFAULT_BRAND_ICONS.manifest192}`, sizes: "192x192", type: "image/png", purpose: "any" },
            { src: `/api/branding/default/${DEFAULT_BRAND_ICONS.manifest512}`, sizes: "512x512", type: "image/png", purpose: "any" },
          ],
    })
  );
});

api.get("/tool-labels", async (c) => c.json(await readToolLabels()));

api.get("/audit/settings", async (c) => {
  if (isExtensionLoaded("multiUser") && !hasAdminRole((await getRequestAuthContext(c))?.user.role)) {
    return c.json({ error: "forbidden" }, 403);
  }
  const query = c.req.query();
  const limit = query.limit === undefined ? 100 : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || [query.since, query.until].some((value) => value !== undefined && !Number.isFinite(Date.parse(value)))) {
    return c.json({ error: "Invalid audit filters" }, 400);
  }
  try {
    return c.json(listSettingsChanges({
      agentId: query.agentId, actorUserId: query.actorUserId, action: query.action,
      since: query.since ? new Date(query.since).toISOString() : undefined,
      until: query.until ? new Date(query.until).toISOString() : undefined,
      limit: Math.min(limit, 500), cursor: query.cursor,
    }));
  } catch (error) {
    if (error instanceof Error && error.message === "Invalid audit cursor") return c.json({ error: error.message }, 400);
    return c.json({ error: "Unable to read settings audit" }, 500);
  }
});

api.get("/capabilities", async (c) => {
  const extensions = Object.fromEntries(
    getLoadedExtensions()
      .filter(
        (extension) =>
          extension.id !== "taskLifecycle" &&
          extension.id !== "capabilityDiscovery" &&
          listsAsCapability(extension.id, loadConfig())
      )
      .map((extension) => [extension.id, true])
  );
  const isMultiUserEnabled = isExtensionLoaded("multiUser");
  const authContext = isMultiUserEnabled
    ? await getRequestAuthContext(c)
    : null;
  const agents = await getVisibleAgents(c);
  const config = loadConfig();
  const branding = config.branding;
  const home = getHomeExtension();
  const multiUserConfig = config.extensions?.multiUser;

  return c.json({
    version: 2,
    apps: { available: appsAvailable() },
    extensions,
    agents: agents.map((agent) => agent.id),
    multiUser: isMultiUserEnabled,
    ...(isMultiUserEnabled ? { localClis: await showsLocalClis(c) } : {}),
    desktopSetup: desktopSetupAllowed(c, isMultiUserEnabled, config.ui?.port ?? 3000),
    ribbonAvatars: true,
    ...(isMultiUserEnabled
      ? {
          authMethods: {
            google: Boolean(multiUserConfig?.oauth?.google),
            emailAndPassword: multiUserConfig?.emailAndPassword?.enabled === true,
          },
        }
      : {}),
    ...((await isGatewayLinkReady()) ? { gatewayLink: { version: 1, method: "loopback-pkce" } } : {}),
    // Only a gateway with the relay on reports it. `available` is false while the listener cannot receive the callback.
    ...(isRelayEnabled() ? { relayLink: { available: getLinkCallbackPort() !== undefined } } : {}),
    enableCronMonitoring: config.enableCronMonitoring ?? false,
    dashboardEmbed: {
      version: DASHBOARD_EMBED_VERSION,
      assetVersion: DASHBOARD_EMBED_ASSET_VERSION,
      policyVersion: DASHBOARD_EMBED_POLICY_VERSION,
      enabled: config.canvas?.enabled !== false,
    },
    ...(home ? { home } : {}),
    ...(isMultiUserEnabled && authContext
      ? {
          user: {
            id: authContext.user.id,
            name: authContext.user.name ?? null,
            email: authContext.user.email ?? null,
            role: authContext.user.role ?? null,
          },
        }
      : {}),
    ...(branding
      ? {
          branding: {
            name: branding.name,
            logo: branding.logo ? "/api/branding/logo" : undefined,
            icon: branding.icon ? "/api/branding/icon" : undefined,
          },
        }
      : {}),
  });
});

/** Give stored avatars a new URL when the file changes, including through a relay. */
function resolveAvatarForApi(agent: AgentConfig | undefined): string | undefined {
  const avatar = agent?.avatar;
  if (!avatar || !agent || isManagedDefaultAvatar(agent)) return undefined;
  if (decodeRibbonAvatar(avatar)) return avatar;
  if (/^\p{Emoji}/u.test(avatar) && avatar.length <= 4) return avatar;
  if (/^https?:\/\//i.test(avatar)) return avatar;
  const url = `/api/agents/${encodeURIComponent(agent.id)}/avatar`;
  try {
    const { mtimeMs, ino } = statSync(path.resolve(resolveWorkspaceDir(agent.workspace), avatar));
    return `${url}?v=${mtimeMs}-${ino}`;
  } catch {
    return url;
  }
}

async function resolveExistingSessionHistoryFile(params: {
  userId?: string;
  agentId: string;
  sessionId: string;
}): Promise<string | null> {
  const dir = getUserHistoryDir(params.userId, CONFIG_DIR);
  const filePath = await resolveSessionDataFile({
    dir,
    agentId: params.agentId,
    sessionId: params.sessionId,
    createIfMissing: false,
  });
  return filePath ?? null;
}

export async function dashboardSessionExists(userId: string, agentId: string, sessionId: string): Promise<boolean> {
  return !!await resolveExistingSessionHistoryFile({ userId: userId === "local" ? undefined : userId, agentId, sessionId });
}

api.route("/", createMcpAppRoutes({ getConfig: loadConfig, getRuntime: getExtensionRuntime, getUserId: getRequestUserId, resolveHistoryFile: resolveExistingSessionHistoryFile }));

api.route("/", createSubagentsSettingsRoutes({
  isSuperadmin: isSuperadminRequest, checkWriteOrigin: checkManagementWriteOrigin, showsLocalClis, listModels: modelAccess.listModels,
}));

const modelQuotaBody = z.object({ enabled: z.boolean().optional(), display: z.enum(["used", "left"]).optional() })
  .strict()
  .refine((body) => body.enabled !== undefined || body.display !== undefined);
// Turns quota polling and the nav-rail rings on or off, or flips used/left, without a restart.
api.put("/admin/model-quota", async (c) => {
  c.header("Cache-Control", "no-store");
  if (!(await isSuperadminRequest(c))) return c.json({ error: "forbidden" }, 403);
  const body = modelQuotaBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: "invalid_body" }, 400);
  const actor = await getAuditActor(c);
  try {
    const { before, after } = await writeModelQuotaSettings(body.data);
    const changes = (["enabled", "display"] as const)
      .filter((field) => before[field] !== after[field])
      .map((field) => ({ field, before: before[field], after: after[field] }));
    if (changes.length > 0) {
      recordSettingsChange({ ...actor, actorUserId: actor.actorUserId ?? "local", action: "model_quota.update",
        targetType: "model-quota", changes });
    }
    return c.json({ pollingEnabled: after.enabled, display: after.display });
  } catch (error) {
    if (error instanceof ExtensionOperationBusyError) return c.json({ error: error.message }, 409);
    return c.json({ error: "Could not save the quota setting." }, 500);
  }
});
async function showsLocalClis(c: Context) {
  if (!isExtensionLoaded("multiUser")) return true;
  return readCliRuntimesMode().mode !== "off" && await isSuperadminRequest(c);
}

/** Machine paths and login state: single-user always, multi-user only for a superadmin while CLI runtimes are on. */
api.get("/runtimes/status", async (c) => {
  c.header("Cache-Control", "no-store");
  if (!(await showsLocalClis(c))) return c.json({ error: "Not found" }, 404);
  return c.json(await readRuntimeStatuses({ refresh: c.req.query("refresh") === "1" }));
});

// GET /api/agents - list all agents (respects single-agent mode)
api.get("/agents", async (c) => {
  const userId = await getRequestUserId(c);
  const agents = await getVisibleAgents(c);
  const runtimeNames = agents.some(({ sdk }) => !isPiSdk(sdk))
    ? new Map(listAgentRuntimes().map(({ id, displayName }) => [id, displayName]))
    : undefined;
  const { canDeleteAgent } = await getAgentManagementRequest(c);
  const includePrivateMeta = await canViewAgentPrivateMeta(c);
  const configDefaultId = resolveDefaultProjectManager(loadConfig());
  const visibleDefaultId = agents.some((agent) => agent.id === configDefaultId)
    ? configDefaultId
    : (agents[0]?.id ?? null);
  return c.json(
    await Promise.all(agents.map(async (a) => {
      const durable = await durableModeFor(userId, a);
      return {
        id: a.id,
        name: a.name,
        description: a.description,
        role: a.role,
        canDelete: canDeleteAgent(readAgentOwner(a.workspace)),
        avatar: resolveAvatarForApi(a),
        ...(includePrivateMeta ? { model: a.model } : {}),
        sdk: a.sdk ?? "pi",
        runtimeName: a.sdk && !isPiSdk(a.sdk) ? (runtimeNames?.get(a.sdk) ?? a.sdk) : undefined,
        ...(durable ? { durable: true } : {}),
        ...(includePrivateMeta && a.workspace
          ? { workspace: resolveWorkspaceDir(a.workspace) }
          : {}),
        authMode: a.auth?.mode,
        queueMode: resolveQueueMode(a, { durable }),
        isDefaultProjectManager: a.id === visibleDefaultId,
      };
    }))
  );
});

// GET /api/agents/status - get all agent streaming statuses
api.get("/agents/status", async (c) => {
  const agents = await getVisibleAgents(c);
  const statuses = getAgentStatuses(agents.map((agent) => agent.id));
  return c.json({ statuses });
});

// Shared sidebar scope: filename ownership, visible agents, interactive sessions and archive state.
async function listSidebarSessions(
  agents: AgentConfig[], userId: string | undefined,
  { includeArchived = false, durable, query }: {
    includeArchived?: boolean;
    durable?: DurableSearchScope;
    query?: string;
  } = {},
) {
  const historyDir = getUserHistoryDir(userId, CONFIG_DIR);
  const agentIds = agents.map((agent) => agent.id);
  let entries: Array<{ dir: string; file: string }> = [];
  try {
    entries = (await fs.readdir(historyDir)).map((file) => ({
      dir: historyDir,
      file,
    }));
  } catch {
    entries = [];
  }
  const items = await Promise.all(
    entries.map(async ({ dir, file }) => {
      const parsed = parseSessionFileName(file, agentIds);
      if (!parsed || durable?.owners.has(parsed.agentId) || !sessionIdIsInteractive(parsed.sessionId)) return null;
      const agent = agents.find((item) => item.id === parsed.agentId);
      const session = await readSessionFile({
        filePath: path.join(dir, file),
        ...parsed,
        userId,
      }, { includeArchived, query, durable });
      if (!session) return null;
      const avatar = resolveAvatarForApi(agent);
      return { ...session, ...(avatar ? { avatar } : {}) };
    })
  );

  return items.filter((item): item is NonNullable<typeof item> => item !== null);
}

/**
 * Rollback rows: while the caller's Durable setting is off, the Durable Main and private threads they
 * already have stay listed as read-only chats. Agents without a Durable store add nothing and get none.
 */
async function readOnlyDurableSessions(c: Context, agents: AgentConfig[], userId: string | undefined) {
  const durableWeb = (c.env as { durableWeb?: DurableWeb } | undefined)?.durableWeb;
  if (!durableWeb || await durableModeEnabledFor(userId)) return [];
  const rows = await Promise.all(agents.filter(durableAgentEligible).map(async (agent) => {
    const avatar = resolveAvatarForApi(agent);
    return (await durableWeb.readOnlyChats(agent, userId ?? "local")).map((chat) => ({
      ...chat, agentId: agent.id, pinned: null, archived: null, projectId: null, isMain: false, readOnly: true as const,
      ...(avatar ? { avatar } : {}),
    }));
  }));
  return rows.flat();
}

// GET /api/agents/sessions - list past lead-agent sessions
api.get("/agents/sessions", async (c) => {
  const agents = await getVisibleAgents(c);
  const userId = await getRequestUserId(c);
  const sessions = await listSidebarSessions(agents, userId, { includeArchived: c.req.query("includeArchived") === "1" });
  const readOnly = await readOnlyDurableSessions(c, agents, userId);
  return c.json({ items: [...sessions, ...readOnly].sort((a, b) => b.lastActivity - a.lastActivity) });
});

// GET /api/agents/sessions/search - search the caller's sidebar history.
api.get("/agents/sessions/search", async (c) => {
  const query = c.req.query("q") ?? "";
  if (!query.trim()) return c.json({ items: [] });
  const userId = await getRequestUserId(c);
  const agents = await getVisibleAgents(c);
  const configured = getActiveAgents();
  const durableIds = new Set((await Promise.all(configured.map(async (agent) =>
    await durableModeFor(userId, agent) ? agent.id : undefined,
  ))).filter((id) => id !== undefined));
  const visibleDurableIds = agents.filter(({ id }) => durableIds.has(id)).map(({ id }) => id);
  const [sessions, legacySessions] = await Promise.all([
    listSidebarSessions(agents, userId, {
      query, durable: durableIds.size ? { owners: durableIds, configured: configured.map(({ id }) => id) } : undefined,
    }),
    visibleDurableIds.length ? ownLegacySessions(visibleDurableIds, userId) : [],
  ]);
  const legacyHits = [];
  for (const { summary, raw } of legacySessions) {
    if (summary.archived !== null) continue;
    const label = summary.title || summary.firstUserMessage || summary.sessionId;
    const match = matchSession(label, [], query) ?? matchSession(label, parseHistoryJsonl(raw).messages, query);
    if (!match) continue;
    const avatar = resolveAvatarForApi(agents.find(({ id }) => id === summary.agentId));
    legacyHits.push({ ...summary, ...match, ...(avatar ? { avatar } : {}), legacy: true });
  }
  const items = [...sessions, ...legacyHits];
  items.sort((a, b) => Number(b.match === "title") - Number(a.match === "title") || b.lastActivity - a.lastActivity);
  return c.json({ items: items.slice(0, 50) });
});

const chatShares = new ChatShareStore(path.join(CONFIG_DIR, "chat-shares.json"));

api.get("/shared-chats/:token", async (c) => {
  if (!isExtensionLoaded("multiUser")) return c.json({ error: "Not found" }, 404);
  const share = await chatShares.getByToken(c.req.param("token"));
  if (!share || !await resolveExistingSessionHistoryFile({ userId: share.ownerUserId, agentId: share.agentId, sessionId: share.sessionId })) {
    return c.json({ error: "Not found" }, 404);
  }
  const agent = getAgent(share.agentId);
  if (!agent) return c.json({ error: "Not found" }, 404);
  const messages = (await getFullSessionHistory(share.agentId, share.sessionId, share.ownerUserId))
    .map((message) => message.role === "system" ? { ...message, context: undefined } : message);
  const title = await readSessionMeta(share.agentId, share.sessionId, "title", share.ownerUserId);
  return c.json({ agentId: share.agentId, agentName: agent.name, title: typeof title === "string" ? title : "", messages });
});

api.on(["GET", "PUT", "DELETE"], "/agents/:agentId/sessions/:sessionId/share", async (c) => {
  if (!isExtensionLoaded("multiUser")) return c.json({ error: "Not found" }, 404);
  const agentId = c.req.param("agentId");
  const sessionId = c.req.param("sessionId");
  if (!isSafeSessionId(sessionId)) return c.json({ error: "Invalid session id" }, 400);
  if (!getAgent(agentId) || !isAgentActive(agentId)) return c.json({ error: "Agent not found" }, 404);
  const userId = await getRequestUserId(c);
  if (!userId || !await resolveExistingSessionHistoryFile({ userId, agentId, sessionId })) {
    return c.json({ error: "Session not found" }, 404);
  }
  if (c.req.method === "DELETE") {
    await chatShares.revoke(userId, agentId, sessionId);
    return c.json({ shared: false });
  }
  const share = c.req.method === "PUT"
    ? await chatShares.create(userId, agentId, sessionId)
    : await chatShares.findBySession(userId, agentId, sessionId);
  return c.json(share ? { shared: true, token: share.token } : { shared: false });
});

// DELETE /api/agents/:agentId/sessions/:sessionId - delete a session history file
api.delete("/agents/:agentId/sessions/:sessionId", async (c) => {
  const agentId = c.req.param("agentId");
  const sessionId = c.req.param("sessionId");
  if (!isSafeSessionId(sessionId)) {
    return c.json({ error: "Invalid session id" }, 400);
  }
  const agent = getAgent(agentId);
  if (!agent || !isAgentActive(agentId)) {
    return c.json({ error: "Agent not found" }, 404);
  }
  const userId = await getRequestUserId(c);
  const filePath = await resolveExistingSessionHistoryFile({
    userId,
    agentId,
    sessionId,
  });
  if (!filePath) return c.json({ error: "Session not found" }, 404);
  const active = getSession(agentId, sessionId);
  if (active?.resolveSettled && (active.storageOwnerId ?? null) !== (userId ?? null)) {
    return c.json({ error: "Session is busy; retry deletion once the active turn ends." }, 409);
  }
  try {
    await resetSession(agentId, sessionId, userId);
  } catch (error) {
    if (error instanceof SessionStillStoppingError) {
      return c.json({ error: "Session is still stopping; retry deletion once the active turn ends." }, 409);
    }
    throw error;
  }
  return c.json({ ok: true });
});

// PATCH /api/agents/:agentId/sessions/:sessionId - update session metadata
api.patch("/agents/:agentId/sessions/:sessionId", async (c) => {
  const agentId = c.req.param("agentId");
  const sessionId = c.req.param("sessionId");
  if (!isSafeSessionId(sessionId)) {
    return c.json({ error: "Invalid session id" }, 400);
  }
  const agent = getAgent(agentId);
  if (!agent || !isAgentActive(agentId)) {
    return c.json({ error: "Agent not found" }, 404);
  }
  const userId = await getRequestUserId(c);
  const filePath = await resolveExistingSessionHistoryFile({
    userId,
    agentId,
    sessionId,
  });
  if (!filePath) return c.json({ error: "Session not found" }, 404);
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "Invalid session metadata" }, 400);
  }
  if (body.pinned !== undefined && typeof body.pinned !== "boolean") {
    return c.json({ error: "Pinned must be a boolean" }, 400);
  }
  if (body.archived !== undefined && typeof body.archived !== "boolean") {
    return c.json({ error: "Archived must be a boolean" }, 400);
  }
  if (body.archived === true) {
    const main = await getSessionEntry(agentId, "main", userId);
    if (main?.sessionId === sessionId) {
      return c.json({ error: "Main session cannot be archived" }, 400);
    }
  }
  if (body.projectId !== undefined && body.projectId !== null) {
    if (typeof body.projectId !== "string" || !isSafeChatProjectId(body.projectId)) {
      return c.json({ error: "Invalid project id" }, 400);
    }
    if (!await new ChatProjectStore(CONFIG_DIR, userId).get(body.projectId)) {
      return c.json({ error: "Project not found" }, 404);
    }
  }
  const updates: { title?: string; pinned?: number | null; archived?: number | null; projectId?: string | null } = {};
  if (body.title !== undefined) {
    updates.title = typeof body.title === "string" ? body.title.trim() : "";
    await appendSessionMeta(agentId, sessionId, "title", updates.title, userId);
  }
  if (typeof body.pinned === "boolean") {
    updates.pinned = body.pinned ? Date.now() : null;
    await appendSessionMeta(agentId, sessionId, "pinned", updates.pinned, userId);
  }
  if (typeof body.archived === "boolean") {
    updates.archived = body.archived ? Date.now() : null;
    await appendSessionMeta(agentId, sessionId, "archived", updates.archived, userId);
  }
  if (body.projectId !== undefined) {
    updates.projectId = body.projectId;
    await appendSessionMeta(agentId, sessionId, "project", updates.projectId, userId);
  }
  invalidateResolvedHistoryFile(agentId, sessionId, userId);
  return c.json({ ok: true, ...updates });
});

// GET /api/agents/:id - get single agent
api.get("/agents/:id", async (c) => {
  const agentId = c.req.param("id");
  const agent = getAgent(agentId);
  if (!agent || !isAgentActive(agentId)) {
    return c.json({ error: "Agent not found" }, 404);
  }
  const includePrivateMeta = await canViewAgentPrivateMeta(c);
  const durable = await durableModeFor(await getRequestUserId(c), agent);
  return c.json({
    id: agent.id,
    name: agent.name,
    description: agent.description,
    role: agent.role,
    avatar: resolveAvatarForApi(agent),
    ...(includePrivateMeta ? { model: agent.model } : {}),
    sdk: agent.sdk ?? "pi",
    ...(includePrivateMeta && agent.workspace
      ? { workspace: resolveWorkspaceDir(agent.workspace) }
      : {}),
    authMode: agent.auth?.mode,
    queueMode: resolveQueueMode(agent, { durable }),
    ...(durable ? { durable: true } : {}),
  });
});

// The outer /api/agents/:id/* middleware applies requireAgentAccess before this route.
api.get("/agents/:id/dashboards", async (c) => {
  const agentId = c.req.param("id");
  const agent = getAgent(agentId);
  if (!agent || !isAgentActive(agentId)) {
    return c.json({ error: "Agent not found" }, 404);
  }
  const config = loadConfig();
  if (config.canvas?.enabled === false) return c.json([]);
  const registry = getDashboardRegistry(path.join(CONFIG_DIR, "canvas", "registry.json"));
  const auth = await getRequestAuthContext(c);
  const actor = await resolveDashboardHttpActor(auth, agentId);
  return c.json(await listAgentDashboards(agent, registry, config, { actor, ownerName: dashboardOwnerName, sessionExists: dashboardSessionExists }));
});

// GET /api/agents/:id/suggestions - workspace-authored starting prompts.
api.get("/agents/:id/suggestions", async (c) => {
  const agentId = c.req.param("id");
  const agent = getAgent(agentId);
  if (!agent || !isAgentActive(agentId)) {
    return c.json({ error: "Agent not found" }, 404);
  }
  return c.json(
    await loadSuggestions(
      resolveWorkspaceDir(agent.workspaceDir ?? agent.workspace)
    )
  );
});

// GET /api/agents/:id/extensions - extension catalog for one agent.
// Lists every available extension (built-in static registry + runtime scan of
// $MAGE_HOME/extensions) with its per-agent enabled state, config JSON-schema,
// required secrets, and config-surface tier. Read-only.
api.get("/agents/:id/extensions", async (c) => {
  const agentId = c.req.param("id");
  // In multi-user mode, authorized users may access an agent's extension catalog.
  // Others get 403 without leaking whether the agent exists.
  if (!(await canConfigureAgentExtensions(c, agentId))) {
    return c.json({ error: "forbidden" }, 403);
  }
  const config = loadConfig();
  const agent = findWritableExtensionAgent(config, agentId);
  if (!agent) {
    return c.json({ error: "Agent not found" }, 404);
  }
  const extensions = await requesterExtensionCatalog(c, config, agent);
  return c.json({ agentId, extensions });
});

async function webhookRoute(c: Context, run: (agent: AgentConfig, authorize: AuthorizeWebhookActor) => Promise<Response>) {
  const agentId = c.req.param("id")!;
  const admittedAsSingleUser = isSingleUserWebhookMode();
  const auth = await getRequestAuthContext(c);
  if (!(await canConfigureAgentExtensions(c, agentId))) return c.json({ error: "forbidden" }, 403);
  const agent = findWritableExtensionAgent(loadConfig(), agentId);
  if (!agent) return c.json({ error: "Agent not found" }, 404);
  const authorize: AuthorizeWebhookActor = async () => {
    if (admittedAsSingleUser && isSingleUserWebhookMode()) return { kind: "user", multiUser: false, canManageTeam: true };
    const { getMultiUserRuntime, getEligibleAccount, hasAgentAccess, canManageAgent } = await import("@mage/extension-multi-user");
    const runtime = getMultiUserRuntime();
    // The forwarded context proves identity, but its role and approval are a request-time snapshot.
    const account = runtime && auth && getEligibleAccount(runtime.db, auth.user.id);
    if (!auth || !account) throw new WebhookAdminError(403, "forbidden");
    const liveAuth = { ...auth, user: { ...auth.user, ...account, role: auth.impersonator ? "user" : account.role } };
    if (!(await hasAgentAccess(liveAuth, agentId))) throw new WebhookAdminError(403, "forbidden");
    return { kind: "user", userId: account.id, multiUser: true, canManageTeam: canManageAgent(liveAuth, agentId) };
  };
  c.header("Cache-Control", "no-store");
  try {
    return await run(agent, authorize);
  } catch (error) {
    if (error instanceof WebhookAdminError) return c.json({ error: error.message, ...(error.field ? { field: error.field } : {}) }, error.status);
    throw error;
  }
}

const readJson = async (c: Context): Promise<unknown> => c.req.json().catch(() => null);

api.get("/agents/:id/webhooks", (c) => webhookRoute(c, async (agent, authorize) => c.json(await listWebhooks(agent, await authorize()))));

api.post("/agents/:id/webhooks", async (c) => {
  const body = await readJson(c);
  if (isRecordBody(body) && body.credentialMode === "owner" && !(await getRequestAuthContext(c))) {
    return c.json({ error: "Owner credentials require an authenticated user" }, 401);
  }
  return webhookRoute(c, async (agent, authorize) => c.json(await createWebhook(agent, body, authorize), 201));
});

api.patch("/agents/:id/webhooks/:name", async (c) => {
  const body = await readJson(c);
  if (isRecordBody(body) && body.credentialMode === "owner" && !(await getRequestAuthContext(c))) {
    return c.json({ error: "Owner credentials require an authenticated user" }, 401);
  }
  return webhookRoute(c, async (agent, authorize) => c.json(await updateWebhook(agent, c.req.param("name")!, body, authorize)));
});

api.delete("/agents/:id/webhooks/:name", (c) => webhookRoute(c, async (agent, authorize) => {
  await deleteWebhook(agent, c.req.param("name")!, authorize);
  return c.json({ ok: true });
}));

api.post("/agents/:id/webhooks/:name/rotate", (c) => webhookRoute(c, async (agent, authorize) => c.json(await rotateWebhook(agent, c.req.param("name")!, authorize))));

function isRecordBody(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// PATCH /api/agents/:id/extensions/:extensionId - write extension config.
// updates an agent's per-extension config in agent.yaml. Flips enabled and/or
// merges config fields; secret values are written as $env:NAME sentinels in
// agent.yaml with the concrete value stored in the agent's .env (never
// plaintext in yaml). After a successful write the config cache is invalidated
// so the change takes effect on the agent's next run.
api.patch("/agents/:id/extensions/:extensionId", async (c) => {
  const agentId = c.req.param("id");
  // Both scopes require access to the agent.
  if (!(await canConfigureAgentExtensions(c, agentId))) {
    return c.json({ error: "forbidden" }, 403);
  }

  const extensionId = c.req.param("extensionId");
  const config = loadConfig();
  const agent = findWritableExtensionAgent(config, agentId);
  if (!agent) {
    return c.json({ error: "Agent not found" }, 404);
  }

  // Factory extensions are internal/non-user-facing: they're hidden from the
  // catalog entirely, so must also be rejected here rather than silently
  // reconfigured through a direct API call.
  const targetExtension = await resolveExtensionDefinition(config, extensionId);
  if (targetExtension?.factory === true) {
    return c.json(
      { error: "Factory extensions cannot be configured from the UI" },
      403
    );
  }

  const catalog = await buildExtensionCatalog(config, agent);
  const targetEntry = catalog.find((entry) => entry.id === extensionId);
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  if (typeof body !== "object" || body === null) {
    return c.json({ error: "Invalid request body" }, 400);
  }
  const {
    enabled,
    config: configPatch,
    secrets,
    credentialScope,
    userId,
  } = body as {
    enabled?: unknown;
    config?: unknown;
    secrets?: unknown;
    credentialScope?: unknown;
    userId?: unknown;
  };

  const toggleOnly = typeof enabled === "boolean" && Object.keys(body).every((key) => key === "enabled");
  if (targetEntry?.managedAtRoot && !(targetEntry.teamOnly && toggleOnly)) {
    return c.json(
      {
        error: `${extensionId} is configured at the agent.yaml root; edit agent.yaml to change it`,
      },
      409
    );
  }

  if (userId !== undefined || (credentialScope !== undefined && credentialScope !== "personal" && credentialScope !== "team")) {
    return c.json({ error: "Invalid credential scope; requester identity is server-derived" }, 400);
  }
  const auth = await getRequestAuthContext(c);
  const personalScope = credentialScope === "personal";
  if (personalScope && targetExtension?.teamOnly) return c.json({ error: "This extension uses team settings only" }, 400);
  if (personalScope && !isExtensionLoaded("multiUser")) return c.json({ error: "personal_scope_unavailable" }, 400);
  if (personalScope && !auth) return c.json({ error: "Personal credentials require login" }, 401);

  const patch: ExtensionConfigPatch = {};
  if (enabled !== undefined) {
    if (typeof enabled !== "boolean") {
      return c.json({ error: "`enabled` must be a boolean" }, 400);
    }
    patch.enabled = enabled;
  }
  if (configPatch !== undefined) {
    if (
      typeof configPatch !== "object" ||
      configPatch === null ||
      Array.isArray(configPatch)
    ) {
      return c.json({ error: "`config` must be an object" }, 400);
    }
    patch.config = configPatch as Record<string, unknown>;
  }
  if (secrets !== undefined) {
    if (
      typeof secrets !== "object" ||
      secrets === null ||
      Array.isArray(secrets) ||
      Object.values(secrets).some((value) => typeof value !== "string")
    ) {
      return c.json(
        { error: "`secrets` must be an object of string values" },
        400
      );
    }
    patch.secrets = secrets as Record<string, string>;
  }

  const secretFields = targetExtension ? extensionSecretFields(targetExtension) : targetEntry?.requiredSecrets ?? [];
  if (!personalScope) {
    if (!(await canConfigureTeamExtensions(c, agentId))) {
      return c.json({ error: "team_requires_admin" }, 403);
    }
    const envRefField = findExtensionConfigEnvRef(patch.config ?? {});
    if (envRefField !== undefined) {
      return c.json({ error: `Environment references are not allowed in config field "${envRefField}"` }, 400);
    }
  }
  if (Object.keys(patch.config ?? {}).some((field) => secretFields.includes(field))) {
    return c.json({ error: "Credential fields must be submitted as secrets" }, 400);
  }
  if (personalScope) {
    if (!auth) return c.json({ error: "Personal credentials require login" }, 401);
    if (!targetExtension || (enabled !== undefined && enabled !== true)) {
      return c.json({ error: "Personal scope accepts only configuration fields" }, 400);
    }
    const values = { ...(patch.config ?? {}), ...patch.secrets };
    if (Object.entries(values).some(([field, value]) => !isValidPersonalValue(targetExtension, field, value))) {
      return c.json({ error: "Invalid personal credential fields" }, 400);
    }
    let before: PersonalExtensionValues;
    let after: PersonalExtensionValues;
    try {
      const store = new CredentialStore();
      before = getPersonalExtensionTokens(store, agentId, auth.user.id, extensionId) ?? {};
      // The form sends every setting override, so ones reset to the team value are dropped.
      savePersonalExtensionTokens(targetExtension, agent, config, auth.user.id, values as PersonalExtensionValues, store, true);
      after = getPersonalExtensionTokens(store, agentId, auth.user.id, extensionId) ?? {};
    } catch (error) {
      if (error instanceof Error && "fields" in error) {
        return c.json({ error: "Extension configuration is invalid", fields: (error as Error & { fields: string[] }).fields }, 422);
      }
      return c.json({ error: "Unable to store personal credentials; check oauth.encryptionKey" }, 400);
    }
    const changes = diffSettings(before, after, secretFields);
    const recordPersonalChange = async () => recordSettingsChange({
      ...await getAuditActor(c), action: "extension.personal_update", agentId,
      targetType: "extension", targetId: extensionId, scope: "personal", changes,
    });
    // Personal credentials alone make the extension usable for this agent.
    if (targetEntry && !targetEntry.enabled) {
      try {
        await updateAgentExtensionConfig(resolveWorkspaceDir(agent.workspaceDir ?? agent.workspace), extensionId, { enabled: true });
      } catch (error) {
        return c.json({ error: (error as Error).message || "Failed to enable extension" }, 400);
      }
      changes.push({ field: "enabled", before: false, after: true });
      await recordPersonalChange();
      const extensions = await reloadAfterExtensionWrite(c, agentId);
      return c.json({ agentId, extensionId, extensions });
    }
    await recordPersonalChange();
    const extensions = await requesterExtensionCatalog(c, config, agent);
    return c.json({ agentId, extensionId, extensions });
  }

  const undeclaredSecret = Object.keys(patch.secrets ?? {}).find((field) => !secretFields.includes(field));
  if (undeclaredSecret !== undefined) {
    return c.json({ error: `Unknown credential field "${undeclaredSecret}"` }, 400);
  }
  const secretRef = Object.entries(patch.secrets ?? {}).find(([, value]) => isEnvRef(value));
  if (secretRef) {
    return c.json({ error: `Environment references are not allowed in secret field "${secretRef[0]}"` }, 400);
  }

  const workspaceDir = resolveWorkspaceDir(
    agent.workspaceDir ?? agent.workspace
  );
  const env = resolveAgentEnv(agent, config);
  const rootExtensionConfig = targetExtension?.teamOnly ? undefined : config.extensions?.[extensionId];
  const before: Record<string, unknown> = {
    ...(typeof rootExtensionConfig === "object" && rootExtensionConfig !== null ? rootExtensionConfig : {}),
    ...agent.extensions?.[extensionId], enabled: targetEntry?.enabled ?? false,
  };
  for (const [field, value] of Object.entries(before)) {
    if (secretFields.includes(field) && isEnvRef(value)) before[field] = env[value.slice(5)];
  }
  const after: Record<string, unknown> = { ...before, ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}), ...patch.config, ...patch.secrets };
  for (const [field, value] of Object.entries(after)) {
    if (secretFields.includes(field) && isEnvRef(value)) after[field] = env[value.slice(5)];
  }
  try {
    await updateAgentExtensionConfig(workspaceDir, extensionId, patch, (nextConfig, pendingEnv) => {
      const nextExtensions = nextConfig.extensions as AgentConfig["extensions"];
      const prospectiveAgent = { ...agent, extensions: nextExtensions };
      const enabled = (nextExtensions as Record<string, { enabled?: boolean }> | undefined)?.[extensionId]?.enabled !== false;
      if (!targetExtension?.validateAgentConfig || (toggleOnly && (targetEntry?.managedAtRoot || !enabled)) || (!enabled && !targetExtension.teamOnly)) return;
      const prospectiveEnv = {
        ...resolveAgentEnv(agent, config),
        ...pendingEnv,
      };
      const scoped = resolveExtensionTokenConfig(targetExtension, prospectiveAgent, config, undefined, undefined, prospectiveEnv);
      const result = targetExtension.validateAgentConfig(scoped.agent, scoped.config, prospectiveEnv);
      if (!result.valid) {
        const error = new Error("Extension configuration is invalid") as Error & { fields: string[] };
        error.fields = result.errors;
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof Error && "fields" in error) {
      return c.json(
        { error: "Extension configuration is invalid", fields: error.fields },
        422
      );
    }
    return c.json(
      { error: (error as Error).message || "Failed to update extension" },
      400
    );
  }

  recordSettingsChange({ ...await getAuditActor(c), action: "extension.update", agentId,
    targetType: "extension", targetId: extensionId, scope: "team",
    changes: diffSettings(before, after, secretFields),
  });
  const extensions = await reloadAfterExtensionWrite(c, agentId);
  return c.json({ agentId, extensionId, extensions });
});

// DELETE /api/agents/:id/extensions/:extensionId/credentials - unset the
// whole-team credentials (secret fields) of an extension. Non-secret settings
// and the enabled flag stay; personal credentials are removed through
// DELETE /api/agents/:id/connections/extension/:extensionId.
api.delete("/agents/:id/extensions/:extensionId/credentials", async (c) => {
  const agentId = c.req.param("id");
  if (!(await canConfigureAgentExtensions(c, agentId)) || !(await canConfigureTeamExtensions(c, agentId))) {
    return c.json({ error: "forbidden" }, 403);
  }
  const extensionId = c.req.param("extensionId");
  const config = loadConfig();
  const agent = findWritableExtensionAgent(config, agentId);
  if (!agent) return c.json({ error: "Agent not found" }, 404);
  const entry = (await buildExtensionCatalog(config, agent)).find((item) => item.id === extensionId);
  if (entry?.managedAtRoot) {
    return c.json({ error: `${extensionId} is configured at the agent.yaml root; edit agent.yaml to change it` }, 409);
  }
  const targetExtension = await resolveExtensionDefinition(config, extensionId);
  const secretFields = targetExtension ? extensionSecretFields(targetExtension) : entry?.requiredSecrets ?? [];
  if (!entry || secretFields.length === 0) return c.json({ error: "Extension has no credentials" }, 404);

  const existing = agent.extensions?.[extensionId] as Record<string, unknown> | undefined;
  const removed = secretFields.filter((field) => existing?.[field] !== undefined);

  try {
    await updateAgentExtensionConfig(resolveWorkspaceDir(agent.workspaceDir ?? agent.workspace), extensionId, {
      removeSecrets: secretFields,
    });
  } catch (error) {
    return c.json({ error: (error as Error).message || "Failed to remove credentials" }, 400);
  }
  recordSettingsChange({ ...await getAuditActor(c), action: "extension.credentials_remove", agentId,
    targetType: "extension", targetId: extensionId, scope: "team",
    changes: removed.map((field) => ({ field, secret: "removed" })),
  });
  const extensions = await reloadAfterExtensionWrite(c, agentId);
  return c.json({ agentId, extensionId, extensions });
});

/** Reload config after an agent.yaml write and return the requester's catalog for the agent. */
async function reloadAfterExtensionWrite(c: Context, agentId: string) {
  const reloaded = await reloadAfterConfigWrite();

  const updatedAgent = findWritableExtensionAgent(reloaded, agentId);
  return updatedAgent
    ? await requesterExtensionCatalog(c, reloaded, updatedAgent)
    : [];
}

// GET /api/agents/:id/avatar - serve avatar image from workspace
api.get("/agents/:id/avatar", async (c) => {
  const agentId = c.req.param("id");
  const agent = getAgent(agentId);
  if (!agent || !isAgentActive(agentId) || !agent.avatar || !agent.workspace) {
    return c.json({ error: "Not found" }, 404);
  }
  const wsDir = resolveWorkspaceDir(agent.workspace);
  const filePath = path.resolve(wsDir, agent.avatar);
  // Prevent path traversal outside workspace
  const relative = path.relative(wsDir, filePath);
  if (relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
    return c.json({ error: "Invalid path" }, 400);
  }
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return c.json({ error: "Not found" }, 404);
    const ext = path.extname(filePath).toLowerCase();
    const contentType = AVATAR_MIME_TYPES[ext] ?? "application/octet-stream";
    const stream = createReadStream(filePath);
    c.header("Content-Type", contentType);
    c.header("X-Content-Type-Options", "nosniff");
    const multiUser = loadConfig().extensions?.multiUser?.enabled === true;
    c.header("Cache-Control", multiUser ? "private, max-age=3600" : "public, max-age=3600");
    if (multiUser) c.header("Vary", "Cookie, Authorization", { append: true });
    return c.body(Readable.toWeb(stream) as unknown as ReadableStream);
  } catch {
    return c.json({ error: "Not found" }, 404);
  }
});

// GET /api/agents/:id/status - get agent status
api.get("/agents/:id/status", (c) => {
  const agentId = c.req.param("id");
  const agent = getAgent(agentId);
  if (!agent || !isAgentActive(agentId)) {
    return c.json({ error: "Agent not found" }, 404);
  }

  const sessions = getAllSessionsForAgent(agent.id);
  const streaming = sessions.some((s) => s.isStreaming);
  const lastActivity = Math.max(0, ...sessions.map((s) => s.lastActivity));

  return c.json({
    id: agent.id,
    name: agent.name,
    isStreaming: streaming,
    lastActivity: lastActivity || undefined,
  });
});

// POST /api/agents/:id/messages - send message to agent
api.post("/agents/:id/messages", async (c) => {
  const agentId = c.req.param("id");
  const agent = getAgent(agentId);
  if (!agent || !isAgentActive(agentId)) {
    return c.json({ error: "Agent not found" }, 404);
  }

  // The fence section ends once the send is admitted (Durable) or handed to the old runner, not when the turn ends.
  let release = () => {};
  try {
    const body = await c.req.json();
    const authContext = await getRequestAuthContext(c);
    release = await ingressFence.enter(authContext?.session.userId ?? "local");
    // A Durable chat is read-only while the setting is off. It must never run as a legacy session.
    if (isDurableChatId(body?.sessionId) && !await durableModeFor(authContext?.session.userId, agent)) {
      return c.json({ error: "This Durable chat is read-only." }, body.sessionId === DURABLE_MAIN_SESSION_ID ? 409 : 404);
    }
    const stop = isDurableStopCommand(body?.message);
    const threadId = typeof body?.sessionId === "string" && body.sessionId.startsWith("thread:") ? body.sessionId.slice("thread:".length) : undefined;
    if (threadId !== undefined || stop || body?.clientSendId !== undefined) {
      const durable = await durableModeFor(authContext?.session.userId, agent);
      if (threadId !== undefined && !durable) return c.json({ error: "Agent not found" }, 404);
      if (threadId !== undefined || targetsDurableMain(durable, body.sessionId)) {
        const parsed = parseDurableWebSend(body);
        if (!parsed.ok) return c.json({ error: parsed.error }, 400);
        const host = await (c.env as { durableWeb: DurableWeb }).durableWeb.host(agent);
        if ("stop" in parsed) return await stopDurable(c, host, authContext?.session.userId ?? "local", undefined, threadId);
        const token = body.deviceTurnToken;
        const deviceTurnToken = threadId !== undefined && typeof token === "string" && token.length <= 200 ? token : undefined;
        return c.json(await host.admitWeb(durableWebSender(authContext), { ...parsed.input, threadId }, deviceTurnToken), 202);
      }
    }
    const normalized = await normalizeRunRequest({
      agent,
      input: { agentId, ...body, deviceTurnToken: undefined },
      authContext,
      extensionRuntime: getExtensionRuntime(),
      source: "web",
    });

    if (normalized.type === "validation_error") {
      return c.json({ error: normalized.message }, 400);
    }
    if (normalized.type === "immediate") {
      return c.json(normalized.result);
    }

    release();
    const result = await runAgent(normalized.params);
    return c.json(result);
  } catch (err) {
    if (err instanceof ThreadError) return c.json({ error: err.message }, err.status);
    if (err instanceof DurableAttachmentError) return c.json({ error: err.message }, 400);
    return c.json(
      { error: err instanceof Error ? err.message : String(err) },
      500
    );
  } finally {
    release();
  }
});

// POST /api/agents/:id/compact - summarize and compact a session in place
api.post("/agents/:id/compact", async (c) => {
  const agentId = c.req.param("id");
  const agent = getAgent(agentId);
  if (!agent || !isAgentActive(agentId)) {
    return c.json({ error: "Agent not found" }, 404);
  }

  try {
    const body = await c.req.json().catch(() => ({}));
    const sessionKey =
      typeof body.sessionKey === "string" && body.sessionKey.trim()
        ? body.sessionKey
        : "main";
    const authContext = await getRequestAuthContext(c);
    const userId = authContext?.session.userId;
    const sessionId =
      typeof body.sessionId === "string" && body.sessionId.trim()
        ? body.sessionId.trim()
        : undefined;
    if (sessionId && !isSafeSessionId(sessionId)) {
      return c.json({ error: "Invalid session id" }, 400);
    }
    const entry = sessionId
      ? { sessionId }
      : await getSessionEntry(agentId, sessionKey, userId);
    if (!entry) {
      return c.json({ error: "Session not found" }, 404);
    }

    const result = await compactAgentSession({
      agentId,
      sessionKey,
      sessionId: entry.sessionId,
      userId,
      extensionRuntime: getExtensionRuntime(),
      context: authContext && !authContext.user.name ? undefined : requestUserContext(authContext),
    });
    return c.json(result);
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : String(err) },
      500
    );
  }
});

async function durableRoute(c: Context, action: (open: () => Promise<DurableHost>, principal: string, userId?: string) => Promise<Response>) {
  const agent = getAgent(c.req.param("id") ?? "");
  const userId = await getRequestUserId(c);
  if (!agent || !await durableModeFor(userId, agent)) return c.json({ error: "Agent not found" }, 404);
  const open = () => (c.env as { durableWeb: DurableWeb }).durableWeb.host(agent);
  try {
    return await action(open, userId ?? "local", userId);
  } catch (error) {
    if (error instanceof ThreadError) return c.json({ error: error.message }, error.status);
    throw error;
  }
}

const createThreadBody = z.object({
  messageId: z.string().optional(),
  title: z.string().optional(),
  dashboardId: z.string().min(1).max(128).optional(),
});

api.get("/agents/:id/threads", (c) => durableRoute(c, async (open, principal) =>
  c.json(await (await open()).listThreads(principal))));

api.post("/agents/:id/threads", (c) => durableRoute(c, async (open, principal) => {
  const text = await c.req.text();
  let raw: unknown;
  try {
    raw = text ? JSON.parse(text) : {};
  } catch {
    return c.json({ error: "Invalid thread request" }, 400);
  }
  const body = createThreadBody.safeParse(raw);
  if (!body.success) return c.json({ error: "Invalid thread request" }, 400);
  return c.json(await (await open()).createThread(principal, body.data), 201);
}));

api.post("/agents/:id/threads/:threadId/close", (c) => durableRoute(c, async (open, principal) => {
  const body = await c.req.json().catch(() => undefined);
  if (!Number.isSafeInteger(body?.generation) || body.generation < 1) {
    return c.json({ error: "Supply a positive integer generation" }, 400);
  }
  return c.json(await (await open()).closeThread(principal, c.req.param("threadId"), body.generation));
}));

const threadOrderBody = z.object({ ids: z.array(z.string()) });
api.post("/agents/:id/threads/order", (c) => durableRoute(c, async (open, principal) => {
  const body = threadOrderBody.safeParse(await c.req.json().catch(() => undefined));
  if (!body.success) return c.json({ error: "Supply a list of thread IDs" }, 400);
  await (await open()).reorderThreads(principal, body.data.ids);
  return c.body(null, 204);
}));

const renameThreadBody = z.object({ title: z.string() });
api.post("/agents/:id/threads/:threadId/rename", (c) => durableRoute(c, async (open, principal) => {
  const body = renameThreadBody.safeParse(await c.req.json().catch(() => undefined));
  if (!body.success) return c.json({ error: "Invalid thread request" }, 400);
  return c.json(await (await open()).renameThread(principal, c.req.param("threadId"), body.data.title));
}));

api.post("/agents/:id/threads/:threadId/reopen", (c) => durableRoute(c, async (open, principal) =>
  c.json(await (await open()).reopenThread(principal, c.req.param("threadId")))));

api.delete("/agents/:id/threads/:threadId", (c) => durableRoute(c, async (open, principal) => {
  await (await open()).deleteThread(principal, c.req.param("threadId"));
  return c.body(null, 204);
}));

async function legacySessionRoute(c: Context, createThread: boolean) {
  const agentId = c.req.param("id") ?? "";
  // Aggregate names such as "sessions" can also be real agents and skip the outer guard.
  if (!await callerHasAgentAccess(c, agentId)) return c.json({ error: "Agent access denied" }, 403);
  return durableRoute(c, async (open, principal, userId) => {
    const sessionId = c.req.param("sessionId");
    if (!isSafeSessionId(sessionId)) return c.json({ error: "Invalid session id" }, 400);
    const session = (await ownLegacySessions([agentId], userId)).find(({ summary }) => summary.sessionId === sessionId);
    if (!session) return c.json({ error: "Session not found" }, 404);
    const { summary, raw } = session;
    const chat = {
      agentId, sessionId, title: summary.title ?? "", archived: summary.archived !== null,
      messages: parseHistoryJsonl(raw).messages,
    };
    return createThread
      ? c.json(await (await open()).continueLegacySession(principal, chat), 201)
      : c.json(chat);
  });
}

api.get("/agents/:id/legacy-sessions/:sessionId", (c) => legacySessionRoute(c, false));
api.post("/agents/:id/legacy-sessions/:sessionId/continue", (c) => legacySessionRoute(c, true));

api.post("/agents/:id/stop", (c) => durableRoute(c, async (open, principal) => {
  const text = await c.req.text();
  let body: { runId?: unknown; threadId?: unknown };
  try {
    body = text ? JSON.parse(text) : {};
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        (body.runId !== undefined && (typeof body.runId !== "string" || !body.runId))) {
      return c.json({ error: "Supply a valid runId or omit it" }, 400);
    }
    if (body.threadId !== undefined && (typeof body.threadId !== "string" || !body.threadId)) {
      return c.json({ error: "Supply a valid threadId or omit it" }, 400);
    }
  } catch {
    return c.json({ error: "Invalid stop request" }, 400);
  }
  return stopDurable(c, await open(), principal, typeof body.runId === "string" ? body.runId : undefined, body.threadId);
}));

async function stopDurable(c: Context, host: DurableHost, principal: string, runId?: string, threadId?: string) {
  const result = await host.stop(principal, runId, threadId);
  return "forbidden" in result ? c.json({ error: "Agent access denied" }, 403) : c.json(result);
}

api.get("/agents/:id/memory", (c) => durableRoute(c, async (open, principal) => {
  const memory = await (await open()).readMemory(principal);
  return "forbidden" in memory ? c.json({ error: "Agent access denied" }, 403) : c.json(memory);
}));

api.post("/agents/:id/memory/topics/:topicId/drop", (c) => durableRoute(c, async (open, principal) => {
  const mediaType = c.req.header("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") return c.json({ error: "Expected an application/json body" }, 415);
  const body = await c.req.json().catch(() => undefined);
  if (typeof body?.title !== "string") return c.json({ error: "Supply the memory topic title" }, 400);
  const result = await (await open()).dropMemoryTopic(principal, c.req.param("topicId"), body.title);
  if (result === "forbidden") return c.json({ error: "Agent access denied" }, 403);
  if (result === "stale") return c.json({ error: "Topic changed or gone" }, 409);
  if (result === "not_open") return c.json({ error: "Memory topic is not open" }, 400);
  return c.body(null, 204);
}));

async function teamRunsRoute(c: Context, read: (host: DurableHost | undefined) => Promise<Response>) {
  c.header("Cache-Control", "no-store");
  const agentId = c.req.param("id") ?? "";
  const agent = getAgent(agentId);
  if (!isExtensionLoaded("multiUser") || !durableAgentEligible(agent)) return c.json({ error: "Agent not found" }, 404);
  if (!hasAdminRole((await getRequestAuthContext(c))?.user.role) || !await callerHasAgentAccess(c, agentId)) {
    return c.json({ error: "forbidden" }, 403);
  }
  const { durableWeb } = c.env as { durableWeb: DurableWeb };
  return read(await durableWeb.existingHost(agent));
}

api.get("/agents/:id/team-runs", (c) => teamRunsRoute(c, async (host) =>
  c.json({ parents: await host?.listTeamRuns() ?? [] })));

api.get("/agents/:id/team-runs/messages/:messageId", (c) => teamRunsRoute(c, async (host) => {
  const detail = await host?.teamRunDetail(c.req.query("run") ?? "", c.req.param("messageId"));
  return detail ? c.json(detail) : c.json({ error: "Team run or message not found" }, 404);
}));

api.get("/agents/:id/team-runs/feed", (c) => teamRunsRoute(c, async (host) => {
  const query = feedWindowQuery(c.req);
  if ("error" in query) return c.json(query, 400);
  const window = await host?.teamRunFeed(c.req.query("run") ?? "", query.limit, query.selector);
  return window ? c.json(window) : c.json({ error: "Team run or message not found" }, 404);
}));

api.get("/agents/:id/feed", (c) => durableRoute(c, async (open, principal) => {
  const query = feedWindowQuery(c.req);
  if ("error" in query) return c.json(query, 400);
  const run = c.req.query("run");
  const thread = c.req.query("thread");
  if (run !== undefined && thread !== undefined) return c.json({ error: "Specify a run or a thread, not both" }, 400);
  const result = await (await open()).feedWindow(principal, principal, query.limit, query.selector, thread, run);
  if (result.forbidden) return c.json({ error: "Agent access denied" }, 403);
  return result.window ? c.json(result.window) : c.json({ error: "Message not found" }, 404);
}));

api.get("/agents/:id/feed/search", (c) => durableRoute(c, async (open, principal) => {
  const limit = Number(c.req.query("limit") ?? 20);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    return c.json({ error: "Search limit must be between 1 and 50" }, 400);
  }
  const result = await (await open()).feedSearch(principal, principal, c.req.query("q") ?? "", limit, c.req.query("thread"));
  return result.forbidden ? c.json({ error: "Agent access denied" }, 403) : c.json({ hits: result.hits });
}));

api.get("/agents/:id/feed/messages/:messageId", (c) => durableRoute(c, async (open, principal) => {
  const run = c.req.query("run");
  const thread = c.req.query("thread");
  if (run !== undefined && thread !== undefined) return c.json({ error: "Specify a run or a thread, not both" }, 400);
  const result = await (await open()).feedDetail(principal, principal, c.req.param("messageId"), thread, run);
  if (result.forbidden) return c.json({ error: "Agent access denied" }, 403);
  return result.detail ? c.json(result.detail) : c.json({ error: "Message not found" }, 404);
}));

// GET /api/agents/:id/history - get session history
// Query params: sessionId OR sessionKey (default "main"), view ("simple" | "full", default "simple")
api.get("/agents/:id/history", async (c) => {
  const agentId = c.req.param("id");
  const agent = getAgent(agentId);
  if (!agent || !isAgentActive(agentId)) {
    return c.json({ error: "Agent not found" }, 404);
  }

  const sessionKey = c.req.query("sessionKey") ?? "main";
  const explicitSessionId = c.req.query("sessionId");
  if (explicitSessionId && !isSafeSessionId(explicitSessionId)) {
    return c.json({ error: "Invalid session id" }, 400);
  }
  const view = (c.req.query("view") ?? "simple") as HistoryViewMode;
  const userId = await getRequestUserId(c);
  if (targetsDurableMain(await durableModeFor(userId, agent), explicitSessionId)) {
    const limitQuery = c.req.query("limit");
    const limit = limitQuery ? Number(limitQuery) : undefined;
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)) {
      return c.json({ error: "History limit must be between 1 and 200" }, 400);
    }
    const host = await (c.env as { durableWeb: DurableWeb }).durableWeb.host(agent);
    const history = await host.history(userId ?? "local", view, limit, c.req.query("before"));
    return c.json(history, history.error ? 400 : 200);
  }
  if (isDurableChatId(explicitSessionId) && durableAgentEligible(agent)) {
    // Rollback: the owner's Durable chats stay readable while the setting is off.
    const limitQuery = c.req.query("limit");
    const limit = limitQuery ? Number(limitQuery) : undefined;
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)) {
      return c.json({ error: "History limit must be between 1 and 200" }, 400);
    }
    const history = await (c.env as { durableWeb: DurableWeb }).durableWeb.readOnlyHistory(
      agent, userId ?? "local", explicitSessionId!, view, limit, c.req.query("before"),
    );
    return c.json(history, "error" in history ? 400 : 200);
  }
  const entry = explicitSessionId
    ? null
    : await getSessionEntry(agentId, sessionKey, userId);
  const sessionId = explicitSessionId ?? entry?.sessionId;

  if (!sessionId) {
    return c.json({ messages: [], view });
  }

  const messages =
    view === "full"
      ? await getFullSessionHistory(agentId, sessionId, userId)
      : await getSessionHistory(agentId, sessionId, userId);

  const limitQuery = c.req.query("limit");
  const limit = limitQuery ? Number(limitQuery) : undefined;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)) {
    return c.json({ error: "History limit must be between 1 and 200" }, 400);
  }
  let page;
  try {
    page = limit === undefined ? { messages, historyOffset: 0 } : historyPage<SimpleHistoryMessage | FullHistoryMessage>(messages, limit, c.req.query("before"));
  } catch {
    return c.json({ error: "Invalid history cursor" }, 400);
  }
  const fullMessages = view === "full" ? messages : await getFullSessionHistory(agentId, sessionId, userId);

  const session = getSession(agentId, sessionId);
  const streaming = session?.isStreaming === true && !isLiveSessionHiddenFrom(session.storageOwnerId, userId);
  const turn = streaming ? session.currentTurn : null;
  const activeTurn = turn
    ? {
        // Once the user message is persisted to canonical history, omit it
        // from the active-turn snapshot so clients don't render it twice.
        userText: turn.userFlushed ? null : turn.userText,
        userTimestamp: turn.userTimestamp,
        startedAt: turn.startTimestamp,
        thinking: turn.thinkingText,
        text: turn.assistantText,
        toolCalls: turn.toolCalls.map((tc) => ({
          id: tc.id,
          parentToolCallId: tc.parentToolCallId,
          name: tc.name,
          arguments: tc.args,
          status: tc.status,
          view: tc.view,
        })),
        toolResults: turn.toolResults,
      }
    : null;

  return c.json({
    ...page,
    activeContextUsage: activeContextUsage(fullMessages as FullHistoryMessage[]),
    sessionId,
    view,
    isStreaming: streaming,
    activeTurn,
  });
});

// POST /api/media/upload - upload a file (multipart/form-data)
api.post("/media/upload", async (c) => {
  try {
    const formData = await c.req.formData();
    const file = formData.get("file");

    if (!file || !(file instanceof File)) {
      return c.json({ error: "No file provided" }, 400);
    }

    // An upload may be bound to a target agent so the resulting media inherits
    // that agent's access boundary (both here and on later download). A caller
    // who cannot chat the agent must not be able to stage an attachment for it.
    const agentIdField = formData.get("agentId");
    const agentId =
      typeof agentIdField === "string" && agentIdField.length > 0
        ? agentIdField
        : undefined;
    const sessionIdField = formData.get("sessionId");
    const sessionId =
      typeof sessionIdField === "string" && sessionIdField.length > 0
        ? sessionIdField
        : undefined;
    if (agentId && !(await callerHasAgentAccess(c, agentId))) {
      return c.json({ error: "forbidden" }, 403);
    }

    if (file.size > MAX_UPLOAD_SIZE_BYTES) {
      return c.json(
        {
          error: `File exceeds the 25MB upload limit`,
          maxSize: MAX_UPLOAD_SIZE_BYTES,
        },
        413
      );
    }

    let mimeType: string;
    try {
      mimeType = resolveUploadMimeType(file.type, file.name);
    } catch (error) {
      return c.json(
        {
          error: error instanceof Error ? error.message : "Unsupported file",
          allowedTypes: getAllowedMimeTypes(),
        },
        400
      );
    }

    const arrayBuffer = await file.arrayBuffer();
    const result = await saveUploadedFile(arrayBuffer, mimeType, file.name, {
      agentId,
      sessionId,
    });

    return c.json(result);
  } catch (err) {
    if (err instanceof UploadTooLargeError) {
      return c.json(
        {
          error: "File exceeds the 25MB upload limit",
          maxSize: MAX_UPLOAD_SIZE_BYTES,
        },
        413
      );
    }
    if (err instanceof UploadTypeError) {
      return c.json(
        { error: err.message, allowedTypes: getAllowedMimeTypes() },
        400
      );
    }

    const message = err instanceof Error ? err.message : "Upload failed";
    return c.json({ error: message }, 500);
  }
});

// GET /api/media/download/:id - download a registered media file
api.get("/media/download/:id", async (c) => {
  const fileId = c.req.param("id");
  if (!UUID_RE.test(fileId)) {
    return c.json({ error: "File not found" }, 404);
  }

  const metadata = await getMediaFileMetadata(fileId);
  if (!metadata) {
    return c.json({ error: "File not found" }, 404);
  }
  if (metadata.userId && metadata.userId !== await getRequestUserId(c)) {
    return c.json({ error: "forbidden" }, 403);
  }

  // Media tied to an agent session inherits that agent's access boundary: a
  // caller who cannot chat the agent must not be able to pull its attachments
  // by guessing/reusing a file id. Files with no agent binding (e.g. inbound
  // uploads not yet attached to a run) stay open as before.
  if (metadata.agentId && !(await callerHasAgentAccess(c, metadata.agentId))) {
    return c.json({ error: "forbidden" }, 403);
  }

  try {
    const realFilePath = await resolveMediaFilePath(metadata);
    const stat = await fs.stat(realFilePath);

    c.header("Content-Type", metadata.mimeType);
    c.header("Content-Length", String(stat.size));
    c.header("X-Content-Type-Options", "nosniff");
    c.header(
      "Content-Disposition",
      `attachment; filename="${contentDispositionFilename(metadata.filename)}"`
    );
    return c.body(
      Readable.toWeb(
        createReadStream(realFilePath)
      ) as unknown as ReadableStream
    );
  } catch {
    return c.json({ error: "File not found" }, 404);
  }
});

// GET /api/media/allowed-types - list allowed file types
api.get("/media/allowed-types", (c) => {
  return c.json({ types: getAllowedMimeTypes() });
});

export { api, api as coreApi };

export function buildInnerApi(extensions: { registerRoutes: (app: Hono) => void }[]): Hono {
  const app = new Hono();
  app.route("/", api);
  for (const extension of extensions) extension.registerRoutes(app);
  return app;
}

api.route("/dashboards", createDashboardResourceRoutes({
  getConfig: loadConfig, getAgent,
  pins: new DashboardPinStore(path.join(CONFIG_DIR, "canvas", "pins.json")),
  registry: getDashboardRegistry(path.join(CONFIG_DIR, "canvas", "registry.json")),
  async authenticate(request) {
    if (!loadConfig().extensions?.multiUser?.enabled) return {};
    const { validateWebSocketRequest } = await import("@mage/extension-multi-user");
    return validateWebSocketRequest(request);
  },
  async hasAgentAccess(auth, agentId) {
    return (await resolveDashboardHttpActor(auth, agentId)).hasAgentAccess === true;
  },
  resolveActor: resolveDashboardHttpActor,
  listRecipients: listDashboardRecipients,
  getOwnerName: dashboardOwnerName,
  sessionExists: dashboardSessionExists,
}));
