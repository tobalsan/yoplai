import type {
  AgentConfig,
  AgentRuntime,
  Extension,
  ExtensionAgentTool,
  ExtensionAgentToolContext,
  ExtensionHookContext,
  ExtensionRunInfo,
  ExtensionChatCommand,
  ExtensionReplyReviewer,
  GatewayConfig,
  OAuthRequirement,
  ResolvedOAuth,
} from "@mage/shared";
import { oauthConnectionRefusal, requestCredentialConnectLink, resolveExtensionOAuth, extensionConfigFieldNames, registerOAuthProviders, SdkIdSchema, isPiSdk } from "@mage/shared";
import { resolveAgentEnv } from "../config/index.js";
import { getOAuthService } from "../oauth/service.js";
import { extensionSecretFields, resolveExtensionTokenConfig } from "../credentials/extension-tokens.js";
import { getConversationFiles } from "../media/conversation-files.js";
import { logWarn } from "../logging.js";
import { captureExtensionFrame, captureMcpApp } from "../mcp-apps/capture.js";

export type RunIdentity = Pick<ExtensionAgentToolContext, "sessionOwnerId" | "requesterId" | "origin" | "conversationFiles" | "sandboxFiles" | "subagent" | "actorUserId" | "actorKind" | "toolCallId" | "env"> & ExtensionRunInfo & { expectedExtensionId?: string };

export function isRuntimeExtension(extension: Extension): boolean {
  const runtimes = extension.getRuntimes?.();
  return Array.isArray(runtimes) && runtimes.length > 0;
}

export function resolveRunActor(config: GatewayConfig, userId?: string, identity?: RunIdentity): Pick<ExtensionAgentToolContext, "actorUserId" | "actorKind"> {
  if (identity?.actorKind === "eval") return { actorKind: "eval", actorUserId: identity.actorUserId };
  if (!config.extensions?.multiUser?.enabled) return { actorKind: "local", actorUserId: "local" };
  const actorUserId = identity?.actorKind === "service" ? undefined : identity?.actorUserId ?? userId;
  return { actorKind: actorUserId ? "user" : "service", actorUserId };
}

export async function requireActorExecution(agentId: string, config: GatewayConfig, userId?: string, identity?: RunIdentity): Promise<void> {
  const actor = resolveRunActor(config, userId, identity);
  if (actor.actorKind !== "user") return;
  const { getMultiUserRuntime, getEligibleAccount, hasAgentAccess } = await import("@mage/extension-multi-user");
  const runtime = getMultiUserRuntime();
  const account = runtime && actor.actorUserId && getEligibleAccount(runtime.db, actor.actorUserId, { approvalBypass: "superadmin" });
  if (!account || !(await hasAgentAccess({ user: { id: account.id, email: account.email, role: account.role, approved: true }, session: { id: "agent-execution", userId: account.id } }, agentId))) {
    throw new Error("Agent access denied");
  }
}

const STAFF_ROLES = ["admin", "superadmin"];

/** Admin/superadmin check shared by the team-run HTTP routes and the keeper. */
export function hasAdminRole(role: unknown): boolean {
  if (Array.isArray(role)) return role.some((r) => typeof r === "string" && STAFF_ROLES.includes(r));
  return typeof role === "string" && STAFF_ROLES.includes(role);
}

/** User-id variant of the team-run gate: live account, staff role, agent access. Errors mean "no". */
export async function userMayReadTeamRuns(agentId: string, userId: string): Promise<boolean> {
  try {
    const { getMultiUserRuntime, getEligibleAccount, hasAgentAccess } = await import("@mage/extension-multi-user");
    const runtime = getMultiUserRuntime();
    const account = runtime && getEligibleAccount(runtime.db, userId);
    if (!account || !hasAdminRole(account.role)) return false;
    return await hasAgentAccess({ user: { id: account.id, email: account.email, role: account.role, approved: true }, session: { id: "team-digest", userId: account.id } }, agentId);
  } catch {
    return false;
  }
}

function buildHookContext(
  agent: AgentConfig,
  config: GatewayConfig,
  userId?: string,
  identity?: RunIdentity,
  execution?: boolean
): ExtensionHookContext {
  return {
    config,
    run: identity && { source: identity.source, sender: identity.sender, background: identity.background, requiresDevice: identity.requiresDevice, deviceTurnToken: identity.deviceTurnToken, sessionId: identity.sessionId },
    ...(execution ? { execution } : {}),
    env: identity?.env ?? resolveAgentEnv(agent, config),
    userId,
    ...resolveRunActor(config, userId, identity),
    sessionOwnerId: identity?.sessionOwnerId,
    requesterId: identity?.requesterId,
    resolveOAuth: (
      agent: AgentConfig,
      requirement: OAuthRequirement,
      requesterUserId?: string
    ): Promise<ResolvedOAuth> =>
      getOAuthService().resolveToken(agent.id, requirement, requesterUserId),
  };
}

/** External OAuth extensions return their own refusal; give Slack requesters the single-pass connect link instead. */
const scopedToolEnv = Symbol("scoped tool environment");
type ScopedToolContext = ExtensionAgentToolContext & { [scopedToolEnv]?: Record<string, string> };

function withOAuthConnectLink(
  extension: Extension,
  execute: ExtensionAgentTool["execute"]
): ExtensionAgentTool["execute"] {
  if (!extension.oauth) return execute;
  return async (args, context) => {
    const env = (context as ScopedToolContext)[scopedToolEnv];
    const scoped = resolveExtensionTokenConfig(extension, context.agent, context.config, context.userId, undefined, env);
    const requirement = resolveExtensionOAuth(extension, scoped.config, scoped.agent, env ?? resolveAgentEnv(scoped.agent, scoped.config));
    if (!requirement) return execute(args, context);
    const oauth = await getOAuthService().resolveToken(context.agent.id, requirement, context.userId);
    const refusal = await oauthConnectionRefusal(context, requirement, oauth);
    if (refusal) return refusal;
    return execute(args, context);
  };
}

function needsCallTimeRebind(extension: Extension): boolean {
  return Boolean(extension.oauth) || extensionSecretFields(extension).length > 0;
}

function agentTokenInstruction(extension: Extension, url: string): string {
  return `Add a token on the agent's page: [Configure ${extension.displayName}](${url}).`;
}

function rebindAtCallTime(extension: Extension, tool: ExtensionAgentTool): ExtensionAgentTool["execute"] {
  return async (args: unknown, context: ExtensionAgentToolContext) => {
    const env = (context as ScopedToolContext)[scopedToolEnv];
    const current = resolveExtensionTokenConfig(extension, context.agent, context.config, context.userId, undefined, env);
    if (current.missing.length) {
      const connectUrl = await requestCredentialConnectLink(context, { kind: "token", extensionId: extension.id }) ?? current.connectUrl;
      return {
        isError: true,
        error: "extension_credentials_required",
        message: context.config.extensions?.multiUser?.enabled
          ? `Add your own token using Just me at [Configure ${extension.displayName}](${connectUrl}) before using this tool. An admin can also configure Whole team credentials.`
          : agentTokenInstruction(extension, connectUrl),
        connectUrl,
      };
    }
    const callTools = await extension.getAgentTools?.(current.agent, buildHookContext(current.agent, current.config, context.userId, { ...context, env }));
    const callTool = callTools?.find((candidate) => candidate.name === tool.name);
    if (!callTool) return { error: "extension_tool_unavailable", connectUrl: current.connectUrl };
    return callTool.execute(args, { ...context, agent: current.agent, config: current.config });
  };
}

export type LoadedExtensionAgentTool = ExtensionAgentTool & {
  extensionId: string;
  extensionDescription?: string;
};

/** A reply reviewer failed to start; carries the extension that owns it. */
export class ReplyReviewerStartError extends Error {
  constructor(readonly extensionId: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export type LoadedReplyReviewer = { extensionId: string; reviewer: ExtensionReplyReviewer };

export type LoadedAgentRuntime = { extensionId: string; runtime: AgentRuntime };

export function collectAgentRuntimes(extensions: Extension[]): ReadonlyMap<string, LoadedAgentRuntime> {
  const runtimes = new Map<string, LoadedAgentRuntime>();
  for (const extension of extensions) {
    for (const runtime of extension.getRuntimes?.() ?? []) {
      const { id } = runtime;
      const owner = runtimes.get(id)?.extensionId;
      if (isPiSdk(id) || id === "openclaw" || id === "claude" || owner) {
        throw new Error(`Runtime id "${id}" from extension "${extension.id}" conflicts with "${owner ?? "core"}"`);
      }
      if (!SdkIdSchema.safeParse(id).success) {
        throw new Error(`Invalid runtime id "${id}" from extension "${extension.id}"`);
      }
      runtimes.set(id, { extensionId: extension.id, runtime });
    }
  }
  return runtimes;
}

export type ExtensionRouteMetadata = {
  id: string;
  routePrefixes: string[];
  allowWhenDisabled?: boolean;
};

export type ExtensionRouteMatcher = {
  extension: string;
  allowWhenDisabled?: boolean;
  matches: (path: string) => boolean;
};

export type ExtensionCapabilities = {
  extensions: Record<string, true>;
  capabilities: Record<string, string[]>;
  multiUser: boolean;
  home?: string;
};

function routePrefixToMatcher(prefix: string): (path: string) => boolean {
  if (!prefix.includes(":")) {
    return (path) => path === prefix || path.startsWith(`${prefix}/`);
  }

  const pattern = prefix
    .split("/")
    .map((segment) => {
      if (!segment) return "";
      if (segment.startsWith(":")) return "[^/]+";
      return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  const regex = new RegExp(`^${pattern}$`);
  return (path) => regex.test(path);
}

function isExplicitlyDisabled(
  config: GatewayConfig,
  extensionId: string
): boolean {
  const extensionConfig = (
    extensionId === "multiUser"
      ? config.extensions?.multiUser
      : config.extensions?.[
          extensionId as keyof NonNullable<GatewayConfig["extensions"]>
        ]
  ) as { enabled?: boolean } | undefined;

  return !!(
    extensionConfig &&
    typeof extensionConfig === "object" &&
    "enabled" in extensionConfig &&
    extensionConfig.enabled === false
  );
}

function hasEnabledConfig(config: GatewayConfig, extensionId: string): boolean {
  const extensionConfig = (
    extensionId === "multiUser"
      ? config.extensions?.multiUser
      : config.extensions?.[
          extensionId as keyof NonNullable<GatewayConfig["extensions"]>
        ]
  ) as { enabled?: boolean } | undefined;

  return !!extensionConfig && extensionConfig.enabled !== false;
}

/** Register extension-shipped OAuth descriptors; a conflict names the extension. */
export function registerExtensionOAuthProviders(extensions: Extension[]): void {
  for (const extension of extensions) {
    try {
      registerOAuthProviders(extension.oauthProviders ?? []);
    } catch (error) {
      throw new Error(
        `Extension "${extension.id}" cannot register OAuth provider: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }
}

/** human-chat is always loaded so rooms can use it. It is a capability only when an agent opts in. */
export function listsAsCapability(extensionId: string, config?: GatewayConfig): boolean {
  if (extensionId !== "human-chat") return true;
  return config?.agents.some((agent) => {
    const block = (agent.extensions as Record<string, { enabled?: boolean } | null> | undefined)?.["human-chat"];
    return block !== undefined && block?.enabled !== false;
  }) === true;
}

export class ExtensionRuntime {
  #extensions: Extension[] = [];
  #agentRuntimes: ReadonlyMap<string, LoadedAgentRuntime> = new Map();
  #extensionIds = new Set<string>();
  #homeExtensionId: string | undefined;
  #routeMatchers: ExtensionRouteMatcher[];
  #staticRouteMatchers: ExtensionRouteMatcher[];

  constructor(routeMetadata: ExtensionRouteMetadata[] = []) {
    this.#staticRouteMatchers = this.#buildRouteMatchers(routeMetadata);
    this.#routeMatchers = [...this.#staticRouteMatchers];
  }

  load(extensions: Extension[], homeExtensionId?: string): Extension[] {
    registerExtensionOAuthProviders(extensions);
    return this.publish(extensions, homeExtensionId);
  }

  publish(extensions: Extension[], homeExtensionId?: string, runtimes = collectAgentRuntimes(extensions)): Extension[] {
    this.#routeMatchers = [...this.#staticRouteMatchers];
    this.#mergeRouteMetadata(
      extensions.map((extension) => ({
        id: extension.id,
        routePrefixes: extension.routePrefixes,
      }))
    );
    this.#extensions = [...extensions];
    this.#agentRuntimes = runtimes;
    this.#extensionIds = new Set(extensions.map((extension) => extension.id));
    this.#homeExtensionId = homeExtensionId;
    return this.getLoadedExtensions();
  }

  async unload(): Promise<void> {
    for (const extension of [...this.#extensions].reverse()) {
      await extension.stop();
    }
    this.#extensions = [];
    this.#agentRuntimes = new Map();
    this.#extensionIds = new Set();
    this.#homeExtensionId = undefined;
  }

  async reload(
    extensions: Extension[],
    homeExtensionId?: string
  ): Promise<Extension[]> {
    await this.unload();
    return this.load(extensions, homeExtensionId);
  }

  getLoadedExtensions(): Extension[] {
    return [...this.#extensions];
  }

  getAgentRuntimes(): ReadonlyMap<string, LoadedAgentRuntime> {
    return this.#agentRuntimes;
  }

  isEnabled(extensionId: string, config?: GatewayConfig): boolean {
    if (extensionId !== "mcp" && config && isExplicitlyDisabled(config, extensionId)) return false;
    if (this.#extensionIds.has(extensionId)) return true;
    return config ? hasEnabledConfig(config, extensionId) : false;
  }

  getHomeExtension(): string | undefined {
    return this.#homeExtensionId;
  }

  isMultiUserEnabled(): boolean {
    return this.#extensionIds.has("multiUser");
  }

  getRouteMatchers(): ExtensionRouteMatcher[] {
    return [...this.#routeMatchers];
  }

  async getTools(
    agent: AgentConfig,
    config: GatewayConfig,
    userId?: string,
    identity?: RunIdentity,
    execution?: boolean
  ): Promise<LoadedExtensionAgentTool[]> {
    const groups = await Promise.all(
      this.#extensions.map(async (extension) => {
        try {
          const scoped = resolveExtensionTokenConfig(extension, agent, config, userId, undefined, identity?.env);
          const hookContext = buildHookContext(scoped.agent, scoped.config, userId, identity, execution);
          const tools =
            (await extension.getAgentTools?.(scoped.agent, hookContext)) ?? [];
          return tools.map((tool) => ({
            ...tool,
            extensionId: extension.id,
            extensionDescription: extension.description,
            // Rebuild at call time: credentials, and for OAuth the grant deciding personal vs team settings, may have changed.
            execute: async (args: unknown, context: ExtensionAgentToolContext) => {
              await requireActorExecution(context.agent.id, context.config, context.userId, context);
              const result = await withOAuthConnectLink(extension, needsCallTimeRebind(extension) ? rebindAtCallTime(extension, tool) : tool.execute)(args, context);
              if (!await captureExtensionFrame(extension, context, args, result)) await captureMcpApp(tool.mcp, context, args, result);
              return result;
            },
          }));
        } catch (error) {
          logWarn("Skipping extension tools", {
            extensionId: extension.id,
            agentId: agent.id,
            fields: extensionConfigFieldNames(error),
          });
          return [];
        }
      })
    );
    const tools = groups.flat();
    const seen = new Set<string>();
    for (const tool of tools) {
      if (seen.has(tool.name)) {
        throw new Error(`Duplicate extension agent tool: ${tool.name}`);
      }
      seen.add(tool.name);
    }
    return tools;
  }

  async getTool(
    agent: AgentConfig,
    toolName: string,
    config: GatewayConfig,
    userId?: string,
    identity?: RunIdentity
  ): Promise<LoadedExtensionAgentTool | undefined> {
    return (await this.getTools(agent, config, userId, identity, true)).find(
      (tool) => tool.name === toolName
    );
  }

  reviewsReplies(agent: AgentConfig, config?: GatewayConfig, run?: { sessionId?: string }): boolean {
    return this.#extensions.some((extension) =>
      this.isEnabled(extension.id, config) &&
      agent.extensions?.[extension.id]?.enabled !== false &&
      extension.reviewsReplies?.(agent, run) === true
    );
  }

  async getReplyReviewers(
    agent: AgentConfig, config: GatewayConfig, workspaceDir: string, sessionId: string,
    userId?: string, identity?: RunIdentity
  ): Promise<LoadedReplyReviewer[]> {
    const reviewers: LoadedReplyReviewer[] = [];
    for (const extension of this.#extensions) {
      if (!extension.getReplyReviewer || !this.isEnabled(extension.id, config) || agent.extensions?.[extension.id]?.enabled === false) continue;
      const scoped = resolveExtensionTokenConfig(extension, agent, config, userId);
      let reviewer;
      try {
        reviewer = await extension.getReplyReviewer(scoped.agent, {
          ...buildHookContext(scoped.agent, scoped.config, userId, { ...identity, sessionId }),
          workspaceDir, sessionId,
        });
      } catch (error) {
        throw new ReplyReviewerStartError(extension.id, error);
      }
      if (reviewer) reviewers.push({ extensionId: extension.id, reviewer });
    }
    return reviewers;
  }

  async getChatCommands(
    agent: AgentConfig, config: GatewayConfig, workspaceDir: string, sessionId: string,
    userId?: string, identity?: RunIdentity
  ): Promise<ExtensionChatCommand[]> {
    const commands: ExtensionChatCommand[] = [];
    for (const extension of this.#extensions) {
      if (!extension.getChatCommands || !this.isEnabled(extension.id, config) || agent.extensions?.[extension.id]?.enabled === false) continue;
      const scoped = resolveExtensionTokenConfig(extension, agent, config, userId);
      commands.push(...await extension.getChatCommands(scoped.agent, {
        ...buildHookContext(scoped.agent, scoped.config, userId, { ...identity, sessionId }),
        workspaceDir, sessionId,
      }));
    }
    return commands;
  }

  async executeTool(
    agent: AgentConfig,
    toolName: string,
    args: unknown,
    config: GatewayConfig,
    sessionId?: string,
    userId?: string,
    emitProgress?: import("@mage/shared").ExtensionAgentToolContext["emitProgress"],
    signal?: AbortSignal,
    identity?: RunIdentity,
  ): Promise<{ found: boolean; result?: unknown }> {
    const tool = await this.getTool(agent, toolName, config, userId, identity);
    if (!tool || (identity?.expectedExtensionId !== undefined && tool.extensionId !== identity.expectedExtensionId)) return { found: false };
    signal?.throwIfAborted();
    const env = identity?.env ?? resolveAgentEnv(agent, config);
    const callContext: ScopedToolContext = {
        agent,
        config,
        env,
        [scopedToolEnv]: identity?.env,
        sessionId,
        toolCallId: identity?.toolCallId,
        userId,
        ...resolveRunActor(config, userId, identity),
        sessionOwnerId: identity?.sessionOwnerId,
        requesterId: identity?.requesterId,
        origin: identity?.origin,
        run: identity && { source: identity.source, sender: identity.sender, background: identity.background, requiresDevice: identity.requiresDevice, ...(identity.deviceTurnToken !== undefined && { deviceTurnToken: identity.deviceTurnToken }), reportConversationRef: identity.reportConversationRef, reportConversationOwner: identity.reportConversationOwner, ...(identity.nonHumanInput ? { nonHumanInput: true } : {}) },
        emitProgress,
        signal,
        sandboxFiles: identity?.sandboxFiles,
        ...(tool.extensionId === "subagents" && { subagent: identity?.subagent }),
        conversationFiles: identity?.conversationFiles ?? (sessionId ? getConversationFiles(agent.id, sessionId, userId) : undefined),
    };
    return { found: true, result: await tool.execute(args, callContext) };
  }

  async getPromptContributions(
    agent: AgentConfig,
    config: GatewayConfig,
    userId?: string,
    identity?: RunIdentity,
    excludedExtensionId?: string,
  ): Promise<string[]> {
    const contributions = await Promise.all(
      this.#extensions.filter(({ id }) => id !== excludedExtensionId).map(async (extension) => {
        try {
          const scoped = resolveExtensionTokenConfig(extension, agent, config, userId, undefined, identity?.env);
          if (scoped.missing.length) return [
            config.extensions?.multiUser?.enabled
              ? `${extension.displayName} requires credentials. Ask the user to add their own token using Just me at [Configure ${extension.displayName}](${scoped.connectUrl}) before using its tools. For Slack requests, call the requested tool to receive a single personal connection link; do not send this web configuration link.`
              : `${extension.displayName} requires credentials. ${agentTokenInstruction(extension, scoped.connectUrl)} For Slack requests, call the requested tool to receive a connection link; do not send this web configuration link.`,
          ];
          const hookContext = buildHookContext(scoped.agent, scoped.config, userId, identity);
          const contribution = await extension.getSystemPromptContributions?.(
            scoped.agent,
            hookContext
          );
          if (!contribution) return [];
          return Array.isArray(contribution) ? contribution : [contribution];
        } catch (error) {
          logWarn("Skipping extension prompt", {
            extensionId: extension.id,
            agentId: agent.id,
            fields: extensionConfigFieldNames(error),
          });
          return [];
        }
      })
    );

    return contributions.flat().filter((prompt) => prompt.trim().length > 0);
  }

  async getPrompts(
    agent: AgentConfig,
    config: GatewayConfig,
    userId?: string
  ): Promise<string[]> {
    return this.getPromptContributions(agent, config, userId);
  }

  getCapabilities(config?: GatewayConfig): ExtensionCapabilities {
    const visibleExtensions = this.#extensions.filter(
      (extension) =>
        extension.id !== "taskLifecycle" &&
        extension.id !== "capabilityDiscovery" &&
        listsAsCapability(extension.id, config)
    );
    return {
      extensions: Object.fromEntries(
        visibleExtensions.map((extension) => [extension.id, true])
      ),
      capabilities: Object.fromEntries(
        visibleExtensions.map((extension) => [
          extension.id,
          extension.capabilities(),
        ])
      ),
      multiUser: this.isMultiUserEnabled(),
      home: this.#homeExtensionId,
    };
  }

  #buildRouteMatchers(
    routeMetadata: ExtensionRouteMetadata[]
  ): ExtensionRouteMatcher[] {
    return routeMetadata.flatMap((extension) =>
      extension.routePrefixes.map((prefix) => ({
        extension: extension.id,
        allowWhenDisabled: extension.allowWhenDisabled,
        matches: routePrefixToMatcher(prefix),
      }))
    );
  }

  #mergeRouteMetadata(routeMetadata: ExtensionRouteMetadata[]): void {
    const knownIds = new Set(
      this.#routeMatchers.map((matcher) => matcher.extension)
    );
    const newMetadata = routeMetadata.filter(
      (extension) => !knownIds.has(extension.id)
    );
    this.#routeMatchers.push(...this.#buildRouteMatchers(newMetadata));
  }
}

export const emptyExtensionRuntime = new ExtensionRuntime();
