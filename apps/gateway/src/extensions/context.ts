import { resolveRoomReportTarget } from "../durable/rooms.js";
import { readAgentOwner } from "../agent-management/files.js";
import fs from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { channelWorkspace, getAgentDataDir, readEnv, resolveAgentConfigRoute, resolveBindHost, sanitizeAgentToolName } from "@mage/shared";
import type {
  DeliverySink,
  ChannelAdmission,
  ChannelCommand,
  ChannelCommandResult,
  ChannelInput,
  JobTickInput,
  JobTickResult,
  WebhookInput,
  WebhookAdmission,
  SubagentReportInput,
  SubagentReportResult,
  ExtensionInput,
  ExtensionInputResult,
  ChannelOwnerRequest,
  ChannelOwnerResolver,
  ChannelSurface,
  ChannelVerifier,
  ChannelPlaceRequest,
  ChannelPlaceVerifier,
  ChannelParticipant,
  ChannelParticipants,
  ChannelHistoryReader,
  ChannelHistoryRequest,
  ChannelHistoryResult,
  ChannelVerification,
  UserNotifier,
  AgentConfig,
  ExtensionAgentTool,
  DeliveryOfferProvider,
  Extension,
  ExtensionContext,
  AgentStreamEvent,
  AgentHistoryEvent,
  ProjectAgentChangedEvent,
  GatewayConfig,
  ExtensionCredentials,
} from "@mage/shared";
import {
  CONFIG_DIR,
  loadConfig,
  getAgent,
  getActiveAgents as getAgents,
  isAgentActive,
  getSubagentTemplates,
  resolveWorkspaceDir,
} from "../config/index.js";
import { getDeviceRegistry, LOCAL_DEVICE_USER } from "../relay/device-registry.js";
import { reportExtensionWork } from "../agents/active-turns.js";
import { runAgent, agentEventBus } from "../agents/index.js";
import { getAllSessionsForAgent, getSession } from "../agents/sessions.js";
import {
  getSessionEntry,
  clearSessionEntry,
  restoreSessionUpdatedAt,
} from "../sessions/index.js";
import { deleteSession } from "../agents/sessions.js";
import { getFullHistory, invalidateResolvedHistoryFile, snapshotTurnBuffer } from "../history/store.js";
import { abortAgentRun, getSessionHistory } from "../agents/runner.js";
import { ensureSession, hasSession, resetSession } from "../sessions/persistence.js";
import { logError, logInfo, logWarn } from "../logging.js";
import { saveUploadedFile } from "../media/upload.js";
import {
  getMediaFileMetadata,
  resolveMediaFilePath,
} from "../media/metadata.js";

import { CredentialStore } from "../credentials/store.js";
import { resolveCredential } from "../credentials/resolver.js";
import { credentialConnectHost } from "../credentials/connect.js";
import { recordSettingsChange } from "../audit/store.js";
import { updateAgentEnv, updateAgentExtensionConfig } from "./agent-config-writer.js";
import { assertOutsideExtensionMutation } from "./registry.js";
import { isSingleUserWebhookMode, runWebhookAdmin, WebhookAdminError } from "../webhooks/admin.js";
import { reloadAfterExtensionWrite } from "./reload.js";
import { getLoadedExtensions } from "./registry.js";
import { getTask } from "../tasks/store.js";
import { CONTAINER_GATEWAY_SOCKET_PATH, usesGatewaySocket } from "../agents/container.js";
import { resolveContainerGatewayUrl } from "../sdk/container/input-builder.js";
import { registerContainerToken, removeContainerToken } from "../sdk/container/tokens.js";
import { runScript, ScriptExecutionError } from "@mage/shared/node/script";
import { runSandboxedScript } from "./sandbox-script.js";
import { RoomStore } from "../rooms/store.js";
import { listPiSubagentModels, preparePiSubagent } from "../sdk/pi/subagent.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Bind extension-owned connector registration to the extension being started. */
export function bindExtensionContext(context: ExtensionContext, extension: Pick<Extension, "id" | "registerPageRoutes">): ExtensionContext {
  const extensionId = extension.id;
  const credentialConnect = context.credentialConnect;
  const writeConfig = context.updateAgentExtensionConfig;
  const writeEnv = context.updateAgentEnv;
  const manageWebhooks = context.manageAgentWebhooks;
  const envPrefix = `${extensionId.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_`;
  return {
    ...context,
    pageRoutePrefix: extension.registerPageRoutes
      ? `/x/${encodeURIComponent(extensionId)}` : undefined,
    updateAgentExtensionConfig: writeConfig && (async (agentId, targetId, patch) => {
      if (targetId !== extensionId) throw new Error("An extension can only write its own config.");
      return writeConfig(agentId, targetId, patch);
    }),
    manageAgentWebhooks: extensionId === "webhooks" ? manageWebhooks : undefined,
    resolveRoomReportTarget: extensionId === "subagents" ? context.resolveRoomReportTarget : undefined,
    preparePiSubagent: extensionId === "subagents" ? context.preparePiSubagent : undefined,
    listPiSubagentModels: extensionId === "subagents" ? context.listPiSubagentModels : undefined,
    updateAgentEnv: writeEnv && (async (agentId, patch) => {
      for (const name of [...Object.keys(patch.set ?? {}), ...(patch.remove ?? [])]) {
        if (!name.startsWith(envPrefix)) {
          throw new Error(`An extension can only touch env names starting with ${envPrefix}.`);
        }
      }
      return writeEnv(agentId, patch);
    }),
    credentialConnect: credentialConnect && {
      ...credentialConnect,
      registerOAuthConnector(id, start) {
        if (id !== extensionId) throw new Error("An extension can only register its own OAuth connector.");
        return credentialConnect.registerOAuthConnector(id, start);
      },
    },
  };
}

export type GatewayExtensionContext = ExtensionContext & {
  roomStore: RoomStore;
  connectChannelInput: (submit: (input: ChannelInput) => Promise<ChannelAdmission>) => void;
  connectChannelCommand: (submit: (input: ChannelCommand) => Promise<ChannelCommandResult>) => void;
  connectWebhookInput: (submit: (input: WebhookInput) => Promise<WebhookAdmission>) => void;
  connectSubagentReport: (submit: (input: SubagentReportInput) => Promise<SubagentReportResult>) => void;
  submitSubagentReport(input: SubagentReportInput): Promise<SubagentReportResult>;
  connectExtensionInput: (submit: (input: ExtensionInput) => Promise<ExtensionInputResult>) => void;
  submitExtensionInput(input: ExtensionInput): Promise<ExtensionInputResult>;
  connectJobTick: (run: (input: JobTickInput) => Promise<JobTickResult>) => void;
  readChannelHistory: (input: ChannelHistoryRequest) => Promise<ChannelHistoryResult | undefined>;
  listChannelParticipants: (input: Parameters<ChannelParticipants>[0]) => Promise<ChannelParticipant[] | undefined>;
  verifyChannelPlace: (input: ChannelPlaceRequest) => Promise<boolean>;
  verifyChannel: (input: ChannelVerification) => Promise<boolean>;
  resolveChannelOwner: (surface: ChannelSurface, input: ChannelOwnerRequest) => ReturnType<ChannelOwnerResolver>;
};

export function createExtensionContext(_resolvedConfig: GatewayConfig): GatewayExtensionContext {
  // Load bindings even when a channel event arrives before the Durable host starts.
  const roomStore = new RoomStore(CONFIG_DIR);
  // Host-owned delivery sink registry. Extensions register in `start` and drop
  // their entry in `stop` via the returned unregister, so a restart re-registers
  // cleanly instead of leaving a stale sink behind.
  const deliverySinks = new Map<string, { sink: DeliverySink }>();
  const ownerResolvers = new Map<ChannelSurface, ChannelOwnerResolver>();
  const historyReaders = new Map<ChannelSurface, ChannelHistoryReader>();
  const participantLookups = new Map<ChannelSurface, ChannelParticipants>();
  const placeVerifiers = new Map<ChannelSurface, ChannelPlaceVerifier>();
  const channelVerifiers = new Map<ChannelSurface, ChannelVerifier>();
  let submitChannelInput: ((input: ChannelInput) => Promise<ChannelAdmission>) | undefined;
  let submitChannelCommand: ((input: ChannelCommand) => Promise<ChannelCommandResult>) | undefined;
  let submitWebhookInput: ((input: WebhookInput) => Promise<WebhookAdmission>) | undefined;
  let submitSubagentReport: GatewayExtensionContext["submitSubagentReport"] | undefined;
  // Extensions can resume pending inputs before the gateway connects Durable.
  let connectExtensionInput!: GatewayExtensionContext["connectExtensionInput"];
  const extensionInput = new Promise<GatewayExtensionContext["submitExtensionInput"]>((resolve) => {
    connectExtensionInput = resolve;
  });
  let runJobTick: ((input: JobTickInput) => Promise<JobTickResult>) | undefined;
  const deliveryOffers = new Map<string, DeliveryOfferProvider>();
  const userNotifiers = new Map<string, UserNotifier>();
  let credentialStore: CredentialStore | undefined;
  const getCredentialStore = () => credentialStore ??= new CredentialStore();

  return {
    roomStore,
    resolveRoomReportTarget: (agentId, owner, scope) => resolveRoomReportTarget(roomStore, agentId, owner, scope),
    isChannelBound: (address) => !!roomStore.channelBinding(address),
    connectChannelInput(submit) { submitChannelInput = submit; },
    async submitChannelInput(input) {
      if (submitChannelInput) return submitChannelInput(input);
      const { ingress } = input.route;
      const bound = input.owner === undefined && roomStore.channelBinding({
        surface: ingress.surface, workspace: channelWorkspace(ingress), channelId: ingress.channel,
      });
      return { status: bound ? "ignored" : "not_durable" };
    },
    connectChannelCommand(submit) { submitChannelCommand = submit; },
    async submitChannelCommand(input) {
      return submitChannelCommand ? submitChannelCommand(input) : { status: "not_durable" };
    },
    connectWebhookInput(submit) { submitWebhookInput = submit; },
    async submitWebhookInput(input) {
      return submitWebhookInput ? submitWebhookInput(input) : { status: "not_durable" };
    },
    connectSubagentReport(submit) { submitSubagentReport = submit; },
    async submitSubagentReport(input) {
      return submitSubagentReport ? submitSubagentReport(input) : { status: "not_durable" };
    },
    connectExtensionInput,
    async submitExtensionInput(input) {
      return (await extensionInput)(input);
    },
    connectJobTick(run) { runJobTick = run; },
    async runJobTick(input) {
      return runJobTick ? runJobTick(input) : { status: "not_durable" };
    },
    registerChannelOwnerResolver(surface, resolver) {
      ownerResolvers.set(surface, resolver);
      return () => {
        if (ownerResolvers.get(surface) === resolver) ownerResolvers.delete(surface);
      };
    },
    registerChannelParticipants(surface, lookup) {
      participantLookups.set(surface, lookup);
      return () => {
        if (participantLookups.get(surface) === lookup) participantLookups.delete(surface);
      };
    },
    async listChannelParticipants(input) {
      return participantLookups.get(input.ingress.surface)?.(input);
    },
    registerChannelPlaceVerifier(surface, verifier) {
      placeVerifiers.set(surface, verifier);
      return () => {
        if (placeVerifiers.get(surface) === verifier) placeVerifiers.delete(surface);
      };
    },
    async verifyChannelPlace(input) {
      return await placeVerifiers.get(input.ingress.surface)?.(input) === true;
    },
    registerChannelVerifier(surface, verifier) {
      channelVerifiers.set(surface, verifier);
      return () => {
        if (channelVerifiers.get(surface) === verifier) channelVerifiers.delete(surface);
      };
    },
    registerChannelHistoryReader(surface, reader) {
      historyReaders.set(surface, reader);
      return () => {
        if (historyReaders.get(surface) === reader) historyReaders.delete(surface);
      };
    },
    async readChannelHistory(input) {
      const reader = historyReaders.get(input.ingress.surface);
      if (!reader) return;
      let timer: ReturnType<typeof setTimeout> | number | undefined;
      try {
        return await Promise.race([
          reader(input),
          new Promise<undefined>((resolve) => { timer = setTimeout(resolve, 10_000); }),
        ]);
      } catch {
        return undefined;
      } finally {
        clearTimeout(timer);
      }
    },
    async verifyChannel(input) {
      try {
        return await channelVerifiers.get(input.surface)?.(input) === true;
      } catch {
        return false;
      }
    },
    resolveChannelOwner: (surface, input) => ownerResolvers.get(surface)?.(input),
    supportsFrameViews: true,
    canUserAccessAgent: async (userId, agentId) => {
      if (!loadConfig().extensions?.multiUser?.enabled) return true;
      const { getMultiUserRuntime, getEligibleAccount, hasAgentAccess } = await import("@mage/extension-multi-user");
      const runtime = getMultiUserRuntime();
      const account = runtime && getEligibleAccount(runtime.db, userId, { approvalBypass: "superadmin" });
      return !!account && hasAgentAccess({
        user: { id: account.id, email: account.email, role: account.role, approved: true },
        session: { id: "extension-page-token", userId: account.id },
      }, agentId);
    },
    runAgentScript: async ({ agentId, ...input }) => {
      const agent = getAgent(agentId);
      if (!agent) throw new ScriptExecutionError(`Unknown agent: ${agentId}`, "spawn", "");
      if (!agent.sandbox?.enabled) return runScript(input);
      return runSandboxedScript(agent, loadConfig(), CONFIG_DIR, {
        ...input, workspaceDir: resolveWorkspaceDir(agent.workspace),
      });
    },
    mintToolToken: ({ agentId, userId, sessionId, runId }) => {
      const agent = getAgent(agentId);
      if (!agent) throw new Error(`Unknown agent: ${agentId}`);
      const sandboxed = agent.sandbox?.enabled;
      const workspace = resolveWorkspaceDir(sandboxed ? agent.workspace : agent.workspaceDir ?? agent.workspace);
      const config = loadConfig();
      const bindHost = config.gateway?.host ?? resolveBindHost(config.gateway?.bind);
      const host = bindHost === "0.0.0.0" || bindHost === "::" ? "127.0.0.1" : bindHost;
      const port = readEnv("GATEWAY_PORT") ?? config.gateway?.port ?? 4000;
      const gatewayUrl = sandboxed
        ? resolveContainerGatewayUrl(config)
        : `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
      const socketPath = sandboxed && usesGatewaySocket(config.sandbox ?? {})
        ? CONTAINER_GATEWAY_SOCKET_PATH : undefined;
      const token = randomUUID();
      const data = sandboxed ? getAgentDataDir(CONFIG_DIR, agentId) : workspace;
      // Sandbox scripts have no upload mount. Keep the tools path isolated from workspace files.
      let uploads = sandboxed ? mkdtempSync(path.join(os.tmpdir(), "mage-script-uploads-")) : undefined;
      registerContainerToken(token, {
        agentId, userId, sessionId, runId,
        actorKind: "service",
        source: "system",
        background: true,
        containerName: `host-script:${runId}`,
        sandboxedScript: sandboxed,
        roots: { workspace, data, uploads: uploads ?? workspace },
      });
      return {
        token,
        gatewayUrl,
        ...(socketPath === undefined ? {} : { socketPath }),
        revoke() {
          removeContainerToken(token);
          if (uploads) {
            rmSync(uploads, { recursive: true, force: true });
            uploads = undefined;
          }
        },
      };
    },
    updateAgentExtensionConfig: async (agentId, extensionId, patch) => {
      assertOutsideExtensionMutation();
      const agent = getAgent(agentId);
      if (!agent) throw new Error(`Unknown agent: ${agentId}`);
      await updateAgentExtensionConfig(
        resolveWorkspaceDir(agent.workspaceDir ?? agent.workspace),
        extensionId,
        patch
      );
      await reloadAfterExtensionWrite();
    },
    preparePiSubagent,
    listPiSubagentModels,
    manageAgentWebhooks: async (agentId, actor, request) => {
      assertOutsideExtensionMutation();
      const agent = getAgent(agentId);
      if (!agent) throw new Error(`Unknown agent: ${agentId}`);
      const admittedAsSingleUser = isSingleUserWebhookMode();
      const { userId, conversation, source } = actor;
      return runWebhookAdmin(agent, async () => {
        if (admittedAsSingleUser && isSingleUserWebhookMode()) {
          return { kind: "tool", userId, conversation, source, multiUser: false, canManageTeam: true };
        }
        const { getMultiUserRuntime, getEligibleAccount, hasAgentAccess, canManageAgent } = await import("@mage/extension-multi-user");
        const runtime = getMultiUserRuntime();
        const account = runtime && userId && getEligibleAccount(runtime.db, userId, { approvalBypass: "superadmin" });
        if (!account) throw new WebhookAdminError(403, "Agent access required");
        const auth = { user: account, session: { id: "webhook-tool", userId: account.id } };
        if (!(await hasAgentAccess(auth, agentId))) throw new WebhookAdminError(403, "Agent access required");
        return { kind: "tool", userId: account.id, conversation, source, multiUser: true, canManageTeam: canManageAgent(auth, agentId) };
      }, request);
    },
    updateAgentEnv: async (agentId, patch) => {
      const agent = getAgent(agentId);
      if (!agent) throw new Error(`Unknown agent: ${agentId}`);
      await updateAgentEnv(resolveWorkspaceDir(agent.workspaceDir ?? agent.workspace), patch);
    },
    audit: { record: recordSettingsChange },
    credentialConnect: credentialConnectHost,
    credentials: {
      get: (key) => getCredentialStore().get(key),
      save: (key, payload) => getCredentialStore().save(key, payload),
      delete: (key) => getCredentialStore().delete(key),
      resolve: <T>(input: Parameters<ExtensionCredentials["resolve"]>[0]) =>
        resolveCredential<T>({ ...input, store: getCredentialStore() }),
    },
    setActiveWork: reportExtensionWork,
    getConfig: () => loadConfig(),
    getDataDir: () => CONFIG_DIR,
    reloadConfig: async () => { await reloadAfterExtensionWrite(); },
    notifyAgentListChanged: () =>
      agentEventBus.emitAgentChanged({
        type: "agent_changed",
        projectId: "membership",
      }),
    getAgent,
    getAgentOwner: (id) => {
      const agent = getAgent(id);
      return agent && readAgentOwner(resolveWorkspaceDir(agent.workspaceDir ?? agent.workspace));
    },
    getAgents,
    isAgentActive,
    isAgentStreaming: (agentId: string) =>
      getAllSessionsForAgent(agentId).some((session) => session.isStreaming),
    getActiveRun: async (agentId, sessionId, sessionOwnerId) => {
      const session = getSession(agentId, sessionId);
      if (!session?.isStreaming || session.streamStartedAt === undefined ||
          session.storageOwnerId !== (sessionOwnerId ?? null)) return undefined;
      const startedAt = session.streamStartedAt;
      const task = await getTask(agentId, sessionId, sessionOwnerId ?? undefined);
      // The run may settle or be replaced during the ledger read.
      if (!session.isStreaming || session.streamStartedAt !== startedAt) return undefined;
      return { startedAt, ...(task?.status === "active" ? { taskTitle: task.title } : {}) };
    },
    abortRun: async (agentId, sessionKey, sessionOwnerId) => {
      const entry = await getSessionEntry(agentId, sessionKey, sessionOwnerId ?? undefined);
      return entry ? abortAgentRun(agentId, entry.sessionId) : false;
    },
    resolveWorkspaceDir: (agent) => resolveWorkspaceDir(agent.workspace),
    runAgent,
    getSubagentTemplates,
    resolveSessionId: async (agentId: string, sessionKey: string, userId?: string) =>
      getSessionEntry(agentId, sessionKey, userId),
    getSessionEntry,
    ensureSession,
    hasSession,
    resetSession,
    clearSessionEntry,
    restoreSessionUpdatedAt: (
      agentId: string,
      sessionKey: string,
      timestamp: number
    ) => {
      void restoreSessionUpdatedAt(agentId, sessionKey, timestamp);
    },
    deleteSession: (agentId: string, sessionId: string) => {
      void deleteSession(agentId, sessionId);
    },
    invalidateHistoryCache: async (
      agentId: string,
      sessionId: string,
      userId?: string
    ) => {
      invalidateResolvedHistoryFile(agentId, sessionId, userId);
    },
    getSessionHistory: (agentId: string, sessionId: string) =>
      getSessionHistory(agentId, sessionId),
    getFullSessionHistory: async (agentId, sessionId, storageOwnerId) => {
      const session = getSession(agentId, sessionId);
      const turns = session?.isStreaming && session.storageOwnerId === storageOwnerId
        ? [...(session.bufferedTurns ?? []), ...(session.currentTurn ? [session.currentTurn] : [])]
        : [];
      // Snapshot before I/O: buffers may flush or advance while history is read.
      const liveTurn = turns.length ? {
        prompt: turns.find((turn) => turn.userText !== null)?.userText ?? null,
        messages: turns.flatMap(snapshotTurnBuffer),
      } : undefined;
      return {
        messages: await getFullHistory(agentId, sessionId, storageOwnerId ?? undefined),
        liveTurn,
      };
    },
    saveMediaFile: async (
      data: Uint8Array | ArrayBuffer,
      mimeType: string,
      filename?: string
    ) => {
      const result = await saveUploadedFile(
        data instanceof ArrayBuffer ? data : Buffer.from(data),
        mimeType,
        filename
      );
      return {
        path: result.path,
        mimeType: result.mimeType,
        filename: filename ?? result.filename,
        size: result.size,
      };
    },
    readMediaFile: async (fileId: string) => {
      const metadata = await getMediaFileMetadata(fileId);
      if (!metadata) {
        throw new Error(`Media file not found: ${fileId}`);
      }
      const mediaPath = await resolveMediaFilePath(metadata);
      const data = await fs.readFile(mediaPath);
      return {
        data,
        filename: metadata.filename,
        mimeType: metadata.mimeType,
        size: metadata.size,
      };
    },
    registerDeliverySink: (id: string, sink: DeliverySink, offer?: DeliveryOfferProvider) => {
      if (deliverySinks.has(id)) {
        console.warn(`Delivery sink "${id}" already registered; replacing it`);
      }
      const entry = { sink };
      deliverySinks.set(id, entry);
      if (offer) deliveryOffers.set(id, offer);
      else deliveryOffers.delete(id);
      return () => {
        // Only drop our own entry: a replacement registration must survive the
        // replaced extension's `stop`.
        if (deliverySinks.get(id) === entry) {
          deliverySinks.delete(id);
          deliveryOffers.delete(id);
        }
      };
    },
    registerUserNotifier: (id, notifier) => {
      if (userNotifiers.has(id)) {
        console.warn(`User notifier "${id}" already registered; replacing it`);
      }
      userNotifiers.set(id, notifier);
      return () => {
        if (userNotifiers.get(id) === notifier) userNotifiers.delete(id);
      };
    },
    getUserNotifiers: () => userNotifiers,
    resolveConnectPath: async (agentId, hints) => {
      const mcpServer = /^mcp__(.+?)__/.exec(hints.toolName)?.[1];
      if (mcpServer) return `/agents/${encodeURIComponent(agentId)}/mcp-servers/${encodeURIComponent(mcpServer)}`;
      const extensions = getLoadedExtensions().filter((entry) => !entry.factory && entry.id !== "mcp");
      let matched: Extension | undefined;
      for (const extension of extensions) {
        let tools: ExtensionAgentTool[] = [];
        try {
          tools = extension.getDiscoveryTools ? await extension.getDiscoveryTools() :
            await extension.getAgentTools?.({ id: "capability-discovery", extensions: { [extension.id]: { enabled: true } } } as AgentConfig,
              { config: { version: 3, agents: [], extensions: {} } as unknown as GatewayConfig, env: {} }) ?? [];
        } catch { continue; }
        if (tools.some((tool) => tool.name === hints.toolName || sanitizeAgentToolName(tool.name) === hints.toolName)) {
          matched = extension;
          break;
        }
      }
      matched ??= extensions.find((entry) =>
        (typeof entry.oauth === "object" && entry.oauth.provider === hints.provider) ||
        (hints.displayName !== undefined && entry.displayName.toLowerCase() === hints.displayName.toLowerCase())
      );
      if (!matched) return undefined;
      return resolveAgentConfigRoute(matched.configRoute, agentId) ?? `/agents/${encodeURIComponent(agentId)}/extensions/${encodeURIComponent(matched.id)}${matched.oauth ? "" : "/config"}`;
    },
    getDeliverySink: (id: string) => deliverySinks.get(id)?.sink,
    isDeviceOnline: (userId) => getDeviceRegistry().has(userId ?? LOCAL_DEVICE_USER),
    getDeliveryOffers: async (agent, { userId }) => {
      const config = loadConfig();
      const offers = await Promise.all([...deliveryOffers].map(async ([target, offer]) => {
        const extensionConfig = config.extensions?.[target];
        if (agent.extensions?.[target]?.enabled === false ||
          (isPlainObject(extensionConfig) && extensionConfig.enabled === false)) return undefined;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          const result = await Promise.race([
            offer({ agent, userId }),
            new Promise<undefined>((resolve) => { timeout = setTimeout(() => resolve(undefined), 250); }),
          ]);
          return result ? { ...result, target } : undefined;
        } catch {
          return undefined;
        } finally {
          clearTimeout(timeout);
        }
      }));
      return offers.filter((offer) => offer !== undefined);
    },
    subscribe: (event: string, handler: (payload: unknown) => void) => {
      switch (event) {
        case "agent.stream":
          return agentEventBus.onStreamEvent(
            handler as Parameters<typeof agentEventBus.onStreamEvent>[0]
          );
        case "agent.history":
          return agentEventBus.onHistoryEvent(
            handler as Parameters<typeof agentEventBus.onHistoryEvent>[0]
          );
        case "agent.changed":
          return agentEventBus.onAgentChanged(
            handler as Parameters<typeof agentEventBus.onAgentChanged>[0]
          );
        default: {
          agentEventBus.on(event, handler);
          return () => agentEventBus.off(event, handler);
        }
      }
    },
    emit: (event: string, payload: unknown) => {
      switch (event) {
        case "agent.stream":
          agentEventBus.emitStreamEvent(payload as AgentStreamEvent);
          break;
        case "agent.history":
          agentEventBus.emitHistoryEvent(payload as AgentHistoryEvent);
          break;
        case "agent.changed":
          agentEventBus.emitAgentChanged(payload as ProjectAgentChangedEvent);
          break;
        default:
          agentEventBus.emit(event, payload);
          break;
      }
    },
    logger: {
      info: (message: unknown, ...details: unknown[]) =>
        logInfo(String(message), details.length === 1 && isPlainObject(details[0]) ? details[0] : { details }),
      warn: (message: unknown, ...details: unknown[]) =>
        logWarn(String(message), details.length === 1 && isPlainObject(details[0]) ? details[0] : { details }),
      error: (...args: unknown[]) => {
        const [msg, error, fields] = args;
        logError(String(msg), error ?? msg, isPlainObject(fields) ? fields : {});
      },
    },
  } satisfies GatewayExtensionContext;
}
