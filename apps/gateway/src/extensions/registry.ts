import { isAgentChannel } from "@yoplai/shared";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Hono } from "hono";
import path from "node:path";
import type { AgentConfig, Extension, GatewayConfig } from "@yoplai/shared";
import { buildOAuthProviderState, discoverExternalExtensions, readEnv, replaceOAuthProviderState } from "@yoplai/shared";
import { CONFIG_DIR } from "../config/index.js";
import { logError, logWarn } from "../logging.js";
import { collectAgentRuntimes, ExtensionRuntime, isRuntimeExtension } from "./runtime.js";
import { taskLifecycleExtension } from "../tasks/extension.js";
import { capabilityDiscoveryExtension } from "../capabilities/extension.js";
import { canvasExtension } from "../canvas/index.js";
import { sessionHistoryExtension } from "../session-history/index.js";
import { deviceToolsExtension } from "../relay/device-extension.js";

type ExtensionRegistration = {
  load: () => Promise<Extension>;
  packageName?: string;
  exportName?: string;
  getConfig: (config: GatewayConfig) => unknown;
  routePrefixes: string[];
  loadWhenDisabled?: boolean;
  allowRoutesWhenDisabled?: boolean;
  optional?: boolean;
};

type ExtensionModule = Record<string, unknown>;

const warnedUnknownExtensions = new Set<string>();

const MONOREPO_DEV_EXTENSION_IMPORTS: Record<string, string> = {
  "@yoplai/extension-board": new URL(
    "../../../../packages/extensions/board/src/index.ts",
    import.meta.url
  ).href,
  "@yoplai/extension-projects": new URL(
    "../../../../packages/extensions/projects/src/index.ts",
    import.meta.url
  ).href,
  "@yoplai/extension-orchestrator": new URL(
    "../../../../packages/extensions/orchestrator/src/index.ts",
    import.meta.url
  ).href,
};

function isModuleNotFound(error: unknown): boolean {
  const code =
    error && typeof error === "object" && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
}

function isMonorepoDevRuntime(): boolean {
  return (
    readEnv("WEB_DEV") === "1" ||
    process.env.NODE_OPTIONS?.includes("--conditions=development") === true
  );
}

async function importExtensionModule(
  packageName: string
): Promise<ExtensionModule> {
  try {
    return (await import(packageName)) as ExtensionModule;
  } catch (error) {
    const devImport = MONOREPO_DEV_EXTENSION_IMPORTS[packageName];
    if (isModuleNotFound(error) && devImport && isMonorepoDevRuntime()) {
      return (await import(devImport)) as ExtensionModule;
    }
    throw error;
  }
}

async function importExtension(
  packageName: string,
  exportName: string
): Promise<Extension> {
  try {
    const module = await importExtensionModule(packageName);
    const extension = module[exportName];
    if (!extension) {
      throw new Error(
        `Package "${packageName}" does not export "${exportName}"`
      );
    }
    return extension as Extension;
  } catch (error) {
    if (isModuleNotFound(error)) {
      throw new Error(
        `Extension package "${packageName}" is required because it is enabled, but it is not installed. Install the package or disable the extension in config.`
      );
    }
    throw error;
  }
}

function builtInExtension(
  packageName: string,
  exportName: string,
  options: Omit<ExtensionRegistration, "load" | "packageName" | "exportName">
): ExtensionRegistration {
  return {
    ...options,
    packageName,
    exportName,
    load: () => importExtension(packageName, exportName),
  };
}

const EXTENSION_LOAD_PRIORITY: Record<string, number> = {
  webhooks: -10,
  subagents: -5,
  discord: 10,
  irc: 10,
  mattermost: 10,
  slack: 10,
  telegram: 10,
  threadit: 10,
};

const EXTENSION_REGISTRY: Record<string, ExtensionRegistration> = {
  "human-chat": {
    packageName: "@yoplai/extension-human-chat",
    load: () =>
      import("@yoplai/extension-human-chat").then(
        (module) => module.humanChatExtension
      ),
    // Always loaded: rooms apply it to every agent. Outside rooms it stays per-agent opt-in.
    getConfig: () => ({ _perAgent: true }),
    routePrefixes: [],
    optional: true,
  },
  irc: {
    packageName: "@yoplai/extension-irc",
    load: () =>
      import("@yoplai/extension-irc").then((module) => module.ircExtension),
    getConfig: (config) => {
      const hasPerAgent = config.agents?.some((agent) => agent.extensions?.irc?.enabled !== false && !!agent.extensions?.irc?.host);
      const rootConfig = config.extensions?.irc;
      if (rootConfig && (rootConfig.enabled !== false || !hasPerAgent)) {
        return { ...rootConfig, _perAgentFallback: hasPerAgent };
      }
      return hasPerAgent ? { _perAgent: true } : rootConfig;
    },
    routePrefixes: [],
  },
  threadit: {
    packageName: "@yoplai/extension-threadit",
    load: () =>
      import("@yoplai/extension-threadit").then(
        (module) => module.threaditExtension
      ),
    getConfig: (config) => {
      const rootConfig = config.extensions?.threadit;
      if (rootConfig) return rootConfig;
      const hasPerAgent = config.agents?.some((agent) => {
        const threadit = agent.extensions?.threadit;
        return threadit !== undefined && threadit.enabled !== false;
      });
      return hasPerAgent ? { _perAgent: true } : undefined;
    },
    routePrefixes: [],
  },
  discord: {
    packageName: "@yoplai/extension-discord",
    load: () =>
      import("@yoplai/extension-discord").then(
        (module) => module.discordExtension
      ),
    getConfig: (config) => {
      const hasPerAgent = config.agents?.some((a) => a.extensions?.discord?.enabled !== false && !!a.extensions?.discord?.token);
      if (config.extensions?.discord) {
        return { ...config.extensions.discord, _perAgentFallback: hasPerAgent };
      }
      return hasPerAgent ? { _perAgent: true } : undefined;
    },
    routePrefixes: [],
  },
  slack: {
    packageName: "@yoplai/extension-slack",
    load: () =>
      import("@yoplai/extension-slack").then((module) => module.slackExtension),
    getConfig: (config) => {
      const hasPerAgent = config.agents?.some((a) => a.extensions?.slack?.enabled !== false && !!a.extensions?.slack?.token);
      if (config.extensions?.slack) {
        return { ...config.extensions.slack, _perAgentFallback: hasPerAgent };
      }
      return hasPerAgent ? { _perAgent: true } : undefined;
    },
    routePrefixes: ["/api/slack"],
  },
  telegram: {
    packageName: "@yoplai/extension-telegram",
    load: () =>
      import("@yoplai/extension-telegram").then(
        (module) => module.telegramExtension
      ),
    getConfig: (config) => {
      const hasPerAgent = config.agents?.some((a) => a.extensions?.telegram?.enabled !== false && !!a.extensions?.telegram?.token);
      if (config.extensions?.telegram) {
        return {
          ...config.extensions.telegram,
          _perAgentFallback: hasPerAgent,
        };
      }
      return hasPerAgent ? { _perAgent: true } : undefined;
    },
    routePrefixes: [],
  },
  mattermost: {
    packageName: "@yoplai/extension-mattermost",
    load: () =>
      import("@yoplai/extension-mattermost").then(
        (module) => module.mattermostExtension
      ),
    getConfig: (config) => {
      const hasPerAgent = config.agents?.some((a) => a.extensions?.mattermost?.enabled !== false && !!a.extensions?.mattermost?.token);
      if (config.extensions?.mattermost) {
        return {
          ...config.extensions.mattermost,
          _perAgentFallback: hasPerAgent,
        };
      }
      return hasPerAgent ? { _perAgent: true } : undefined;
    },
    routePrefixes: [],
  },
  scheduler: {
    load: () =>
      import("@yoplai/extension-scheduler").then(
        (module) => module.schedulerExtension
      ),
    getConfig: (config) => config.extensions?.scheduler,
    routePrefixes: ["/api/schedules", "/api/schedule-alerts"],
    loadWhenDisabled: true,
    allowRoutesWhenDisabled: true,
  },
  heartbeat: {
    load: () =>
      import("@yoplai/extension-heartbeat").then(
        (module) => module.heartbeatExtension
      ),
    getConfig: (config) => {
      const hasPerAgent = config.agents.some((agent) => agent.heartbeat?.every);
      if (config.extensions?.heartbeat) {
        return {
          ...config.extensions.heartbeat,
          _perAgentFallback: hasPerAgent,
        };
      }
      return hasPerAgent ? { _perAgent: true } : undefined;
    },
    routePrefixes: ["/api/agents/:id/heartbeat"],
  },
  projects: builtInExtension(
    "@yoplai/extension-projects",
    "projectsExtension",
    {
      getConfig: (config) => config.extensions?.projects,
      routePrefixes: [
        "/api/areas",
        "/api/projects",
        "/api/activity",
        "/api/taskboard",
      ],
    }
  ),
  subagents: {
    load: () =>
      import("@yoplai/extension-subagents").then(
        (module) => module.subagentsExtension
      ),
    getConfig: (config) => config.extensions?.subagents ??
      (config.extensions?.multiUser?.enabled ? undefined : {}),
    routePrefixes: [
      "/api/subagents",
      "/api/agents/:id/subagents",
      "/api/agents/:id/subagents/:runId/logs",
      "/api/agents/:id/subagents/:runId/interrupt",
    ],
  },
  orchestrator: builtInExtension(
    "@yoplai/extension-orchestrator",
    "orchestratorExtension",
    {
      getConfig: (config) => config.extensions?.orchestrator,
      routePrefixes: ["/api/orchestrator"],
    }
  ),
  langfuse: {
    load: () =>
      import("@yoplai/extension-langfuse").then(
        (module) => module.langfuseExtension
      ),
    getConfig: (config) => config.extensions?.langfuse,
    routePrefixes: [],
  },
  webhooks: {
    packageName: "@yoplai/extension-webhooks",
    load: () =>
      import("@yoplai/extension-webhooks").then(
        (module) => module.webhooksExtension
      ),
    // Webhooks load on every gateway, so an agent's Webhooks page opens before its first webhook exists.
    // With none configured it reads no secret file; `/hooks/<agent>/<name>/<secret>` answers 404 for any undeclared name.
    getConfig: () => ({ _perAgent: true }),
    routePrefixes: ["/hooks"],
  },
  multiUser: {
    load: () =>
      import("@yoplai/extension-multi-user").then(
        (module) => module.multiUserExtension
      ),
    getConfig: (config) => config.extensions?.multiUser,
    routePrefixes: ["/api/auth", "/api/me", "/api/admin", "/api/teams", "/api/surface-links"],
  },
  board: builtInExtension("@yoplai/extension-board", "boardExtension", {
    getConfig: (config) => config.extensions?.board,
    routePrefixes: ["/api/board"],
  }),
};

export function hasAgentRootConfig(agent: AgentConfig, extensionId: string): boolean {
  return agent.legacyChannelExtensions?.some((id) => id === extensionId) === true ||
    (extensionId === "webhooks" && Object.keys(agent.webhooks ?? {}).length > 0);
}

const extensionRuntime = new ExtensionRuntime(getKnownExtensionRouteMetadata());

function toRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function getRootExtensionConfig(
  config: GatewayConfig,
  id: string
): Record<string, unknown> | undefined {
  const extensions = config.extensions as Record<string, unknown> | undefined;
  const value = extensions?.[id];
  if (value === undefined) return undefined;
  return toRecord(value);
}

function hasEnabledAgentExtensionConfig(
  config: GatewayConfig,
  id: string
): boolean {
  return config.agents.some((agent) => {
    const extensions = agent.extensions as Record<string, unknown> | undefined;
    if (!extensions || !(id in extensions)) return false;
    return toRecord(extensions[id]).enabled !== false;
  });
}

export function getKnownExtensionRouteMetadata(): Array<{
  id: string;
  routePrefixes: string[];
  allowWhenDisabled?: boolean;
}> {
  return Object.entries(EXTENSION_REGISTRY).map(([id, registration]) => ({
    id,
    routePrefixes: registration.routePrefixes,
    allowWhenDisabled: registration.allowRoutesWhenDisabled,
  }));
}

/** Built-in extension ids in the static registry, with their route prefixes. */
export function getBuiltInExtensionRegistrations(): Array<{
  id: string;
  routePrefixes: string[];
  load: () => Promise<Extension>;
  packageName?: string;
}> {
  return Object.entries(EXTENSION_REGISTRY).map(([id, registration]) => ({
    id,
    routePrefixes: registration.routePrefixes,
    load: registration.load,
    packageName: registration.packageName,
  }));
}

/** Directory scanned for runtime (external) extensions. */
export function getExternalExtensionsPath(config: GatewayConfig): string {
  return config.extensionsPath ?? path.join(CONFIG_DIR, "extensions");
}

export function topoSort(extensions: Extension[]): Extension[] {
  const ordered: Extension[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const byId = new Map(
    extensions.map((extension) => [extension.id, extension])
  );

  function visit(extension: Extension): void {
    if (visited.has(extension.id)) return;
    if (visiting.has(extension.id)) {
      throw new Error(
        `Circular extension dependency involving "${extension.id}"`
      );
    }
    visiting.add(extension.id);
    for (const dependency of extension.dependencies) {
      const dependencyExtension = byId.get(dependency);
      if (!dependencyExtension) {
        throw new Error(
          `Extension "${extension.id}" requires "${dependency}" which is not enabled`
        );
      }
      visit(dependencyExtension);
    }
    visiting.delete(extension.id);
    visited.add(extension.id);
    ordered.push(extension);
  }

  for (const extension of extensions) {
    visit(extension);
  }

  return ordered;
}

type ExtensionActivator = (extension: Extension) => Promise<void>;
let activateExtension: ExtensionActivator | undefined;
let buildApi: ((extensions: Extension[]) => Hono) | undefined;
let innerApi: Hono | undefined;
let mutation: { done: Promise<unknown> } | undefined;
const mutationOwner = new AsyncLocalStorage<typeof mutation>();

export function setExtensionActivator(
  activator: ExtensionActivator,
  builder?: (extensions: Extension[]) => Hono,
  initialApp?: Hono
): void {
  activateExtension = activator;
  buildApi = builder;
  innerApi = initialApp;
}

export function getCurrentInnerApi(): Hono | undefined {
  return innerApi;
}

export class ExtensionOperationBusyError extends Error {
  constructor() {
    super("Another extension operation is running.");
  }
}

export function assertOutsideExtensionMutation(): void {
  if (mutation && mutationOwner.getStore() === mutation) {
    throw new Error("Cannot change config during an extension operation from the same call.");
  }
}

export async function withExtensionMutation<T>(run: () => Promise<T>, wait = false): Promise<T> {
  while (mutation) {
    if (!wait) throw new ExtensionOperationBusyError();
    assertOutsideExtensionMutation();
    await mutation.done.catch(() => undefined);
  }
  const next: { done: Promise<T> } = { done: Promise.resolve().then(() => mutationOwner.run(next, run)) };
  mutation = next;
  try {
    return await next.done;
  } finally {
    if (mutation === next) mutation = undefined;
  }
}

const coreExtensions: Extension[] = [
  taskLifecycleExtension,
  capabilityDiscoveryExtension,
  canvasExtension,
  sessionHistoryExtension,
  deviceToolsExtension,
];

export function reservedExtensionIds(): string[] {
  return [...Object.keys(EXTENSION_REGISTRY), ...coreExtensions.map((extension) => extension.id)];
}

// The folder each loaded external extension came from, for files it ships besides code (its icon).
const externalExtensionDirs = new WeakMap<Extension, string>();

export function getExternalExtensionDir(extension: Extension): string | undefined {
  return externalExtensionDirs.get(extension);
}

/**
 * Compute the desired set of extensions to load for a config, resolving the
 * home-route owner. Pure w.r.t. runtime state — does not touch the runtime.
 */
async function deriveExtensionsToLoad(
  config: GatewayConfig,
  requiredExternalId?: string
): Promise<{ extensions: Extension[]; homeExtensionId: string | undefined }> {
  const extensions = [...coreExtensions];
  const rawConfigs = new Map<string, Record<string, unknown>>();
  const unavailableOptionalExtensions = new Set<string>();

  const registrations = Object.entries(EXTENSION_REGISTRY).sort(
    ([leftId], [rightId]) =>
      (EXTENSION_LOAD_PRIORITY[leftId] ?? 0) -
      (EXTENSION_LOAD_PRIORITY[rightId] ?? 0)
  );

  for (const [id, registration] of registrations) {
    const extensionConfig = toRecord(registration.getConfig(config));
    const hasConfig = registration.getConfig(config) !== undefined;

    // Most extensions are skipped when explicitly disabled. Scheduler is
    // special: disabled means no timer firing, but API/CLI routes stay usable.
    if (extensionConfig?.enabled === false && !registration.loadWhenDisabled)
      continue;

    // Skip extensions that have no config — must be opted in via config.extensions[id]
    if (!hasConfig) continue;

    let extension: Extension;
    try {
      extension = await registration.load();
    } catch (error) {
      if (!registration.optional || !isModuleNotFound(error)) throw error;
      unavailableOptionalExtensions.add(id);
      for (const agent of config.agents) {
        if (
          !agent.extensions ||
          !(id in agent.extensions) ||
          toRecord(agent.extensions[id]).enabled === false
        ) continue;
        logError(
          `[extensions] agent "${agent.id}" cannot load optional extension "${id}" from "${registration.packageName}"`,
          error,
          { agentId: agent.id, extensionId: id, packageName: registration.packageName }
        );
      }
      continue;
    }
    const configToValidate = extensionConfig;
    const validation = extension.validateConfig(configToValidate);
    if (!validation.valid) {
      throw new Error(
        `Extension "${id}" config invalid: ${validation.errors.join(", ")}`
      );
    }
    extensions.push(extension);
    rawConfigs.set(id, configToValidate);
  }

  // Discover external extensions
  const extensionsPath = getExternalExtensionsPath(config);
  const external = await discoverExternalExtensions(extensionsPath);
  if (requiredExternalId && !external.some((item) => item.id === requiredExternalId && item.install?.id === requiredExternalId)) {
    throw new Error(`Could not load extension ${requiredExternalId}.`);
  }
  for (const { extension, id, path: dir } of external) {
    externalExtensionDirs.set(extension, dir);
    if (EXTENSION_REGISTRY[id]) {
      throw new Error(
        `External extension "${id}" conflicts with a built-in extension id`
      );
    }
    if (extensions.some((candidate) => candidate.id === id)) {
      throw new Error(`Duplicate extension id "${id}"`);
    }

    const extensionConfig = getRootExtensionConfig(config, id);
    const hasAgentConfig = hasEnabledAgentExtensionConfig(config, id);
    if (extensionConfig?.enabled === false && (id !== "mcp" || isRuntimeExtension(extension))) continue;
    const implicit = !extensionConfig && !hasAgentConfig;
    const implicitRuntime = implicit && isRuntimeExtension(extension);
    // MCP owns the self-serve server routes even before an agent has mcp.json.
    if (id !== "mcp" && implicit && !implicitRuntime) {
      continue;
    }

    const configToValidate = extensionConfig ?? {};
    const validation = extension.validateConfig(configToValidate);
    if (!validation.valid) {
      const message = `Extension "${id}" config invalid: ${validation.errors.join(", ")}`;
      if (implicitRuntime) {
        logWarn(message, { extensionId: id });
        continue;
      }
      throw new Error(message);
    }
    extensions.push(extension);
    rawConfigs.set(id, configToValidate);
  }

  const loadedExtensions = topoSort(extensions);
  const loadedExtensionIds = new Set(
    loadedExtensions.map((extension) => extension.id)
  );

  // Resolve home route ownership
  // Parse each extension's raw config through its own configSchema to resolve defaults
  const homeClaimants = loadedExtensions.filter((extension) => {
    const raw = rawConfigs.get(extension.id);
    if (!raw) return false;
    try {
      const parsed = extension.configSchema.parse(raw) as Record<
        string,
        unknown
      >;
      return parsed.home === true;
    } catch {
      return false;
    }
  });
  if (homeClaimants.length > 1) {
    const names = homeClaimants.map((e) => `"${e.id}"`).join(", ");
    throw new Error(
      `Multiple extensions claim home route: ${names}. Only one extension can have home: true.`
    );
  }
  const homeExtensionId = homeClaimants[0]?.id;

  for (const agent of config.agents) {
    const agentExtensions = agent.extensions as
      | Record<string, unknown>
      | undefined;
    if (!agentExtensions) continue;
    for (const [id, value] of Object.entries(agentExtensions)) {
      if (toRecord(value).enabled === false) continue;
      if (!loadedExtensionIds.has(id) && !unavailableOptionalExtensions.has(id) && !isAgentChannel(id)) {
        const key = JSON.stringify([agent.id, id]);
        if (!warnedUnknownExtensions.has(key)) {
          warnedUnknownExtensions.add(key);
          logWarn(
            `[extensions] agent "${agent.id}" references unknown extension "${id}"`,
            { agentId: agent.id, extensionId: id }
          );
        }
      }
    }
  }

  return { extensions: loadedExtensions, homeExtensionId };
}

export async function loadExtensions(
  config: GatewayConfig
): Promise<Extension[]> {
  const { extensions, homeExtensionId } = await deriveExtensionsToLoad(config);
  const runtimes = collectAgentRuntimes(extensions);
  replaceOAuthProviderState(buildOAuthProviderState(extensions));
  extensionRuntime.publish(extensions, homeExtensionId, runtimes);
  return extensionRuntime.getLoadedExtensions();
}

interface ExtensionFileChange {
  id: string;
  apply(): Promise<void>;
  restore(): Promise<void>;
  discardBackup(): Promise<void>;
}

// Callers hold the extension mutation lock for the whole transition.
export async function reconcileExternal(
  config: GatewayConfig,
  { fileChange, requiredExternalId }: { fileChange?: ExtensionFileChange; requiredExternalId?: string } = {}
): Promise<Extension[]> {
  const current = extensionRuntime.getLoadedExtensions();
  const previousRuntimes = extensionRuntime.getAgentRuntimes();
  const previousHome = extensionRuntime.getHomeExtension();
  const previousApi = innerApi;
  let previousOAuth: ReturnType<typeof replaceOAuthProviderState> | undefined;
  const stopping = new Set<Extension>();
  const starting: Extension[] = [];
  const start = activateExtension;

  async function stop(extension: Extension) {
    stopping.add(extension);
    await extension.stop();
  }

  try {
    if (fileChange) {
      if (!start) throw new Error("The gateway cannot load extensions at runtime.");
      const affected = new Set([fileChange.id]);
      for (const extension of current) {
        if (extension.dependencies.some((dependency) => affected.has(dependency))) affected.add(extension.id);
      }
      for (const extension of current.slice().reverse()) {
        if (affected.has(extension.id)) await stop(extension);
      }
      await fileChange.apply();
    }
    const { extensions, homeExtensionId } = await deriveExtensionsToLoad(config, requiredExternalId);
    const runtimes = collectAgentRuntimes(extensions);
    const wanted = new Set(extensions);
    const running = new Set(current.filter((extension) => !stopping.has(extension)));
    const added = extensions.filter((extension) => !running.has(extension));
    const removed = [...running].filter((extension) => !wanted.has(extension));
    const providers = buildOAuthProviderState(extensions);
    if (!start && (added.length || removed.length)) {
      await notifyConfigReload(current);
      return current;
    }
    const candidateApi = added.length || removed.length || stopping.size || !previousApi ? buildApi?.(extensions) : previousApi;
    for (const extension of removed.reverse()) await stop(extension);
    previousOAuth = replaceOAuthProviderState(providers);
    if (start) {
      for (const extension of added) {
        starting.push(extension);
        await start(extension);
      }
    }
    extensionRuntime.publish(extensions, homeExtensionId, runtimes);
    innerApi = candidateApi;
    await notifyConfigReload(extensions);
  } catch (error) {
    const failures: unknown[] = [];
    const unavailable = new Set<string>();
    function recordFailure(message: string, failure: unknown) {
      logError(message, failure);
      const detail = failure instanceof Error ? failure.message : String(failure);
      failures.push(new Error(`${message}: ${detail}`, { cause: failure }));
    }
    async function stopDuringRecovery(extension: Extension) {
      try { await extension.stop(); }
      catch (failure) { recordFailure(`Could not stop extension ${extension.id} during recovery`, failure); }
    }

    for (const extension of starting.reverse()) await stopDuringRecovery(extension);
    if (fileChange) {
      try { await fileChange.restore(); }
      catch (failure) {
        unavailable.add(fileChange.id);
        recordFailure(`Could not restore extension ${fileChange.id}`, failure);
      }
    }
    if (previousOAuth) replaceOAuthProviderState(previousOAuth);
    // Current is in dependency order. A failed restart also rules out its dependents.
    for (const extension of current) {
      if (extension.dependencies.some((dependency) => unavailable.has(dependency))) unavailable.add(extension.id);
      if (!start || !stopping.has(extension) || unavailable.has(extension.id)) continue;
      try { await start(extension); }
      catch (failure) {
        unavailable.add(extension.id);
        recordFailure(`Could not start extension ${extension.id} during recovery`, failure);
        await stopDuringRecovery(extension);
      }
    }

    const available = current.filter((extension) => !unavailable.has(extension.id));
    if (unavailable.size) replaceOAuthProviderState(buildOAuthProviderState(available));
    const availableRuntimes = new Map([...previousRuntimes].filter(([, entry]) => !unavailable.has(entry.extensionId)));
    extensionRuntime.publish(available, previousHome && !unavailable.has(previousHome) ? previousHome : undefined, availableRuntimes);
    try { innerApi = unavailable.size ? buildApi?.(available) : previousApi; }
    catch (failure) {
      // Without an inner API, the server uses the core API.
      innerApi = undefined;
      recordFailure("Could not rebuild the extension API during recovery", failure);
    }
    for (const extension of current.slice().reverse()) {
      if (unavailable.has(extension.id) && !stopping.has(extension)) await stopDuringRecovery(extension);
    }
    if (failures.length) {
      const first = error instanceof Error ? error.message : String(error);
      throw new AggregateError([error, ...failures],
        [first, ...failures.map(String)].join("; "), { cause: error });
    }
    throw error;
  }
  await fileChange?.discardBackup();
  return extensionRuntime.getLoadedExtensions();
}

export function stopCurrentExtensions(): Promise<void> {
  return withExtensionMutation(async () => {
    for (const extension of extensionRuntime.getLoadedExtensions().reverse()) {
      try { await extension.stop(); }
      catch (error) { logError(`Could not stop extension ${extension.id}`, error); }
    }
  }, true);
}

export async function notifyConfigReload(extensions: Extension[]): Promise<void> {
  let firstFailure: { error: unknown } | undefined;
  for (const extension of extensions) {
    try {
      await extension.onConfigReload?.();
    } catch (error) {
      firstFailure ??= { error };
      console.warn(
        `[extensions] ${extension.id} config reload hook failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  if (firstFailure) throw firstFailure.error;
}

export function getLoadedExtensions(): Extension[] {
  return extensionRuntime.getLoadedExtensions();
}

export function isMultiUserLoaded(): boolean {
  return extensionRuntime.isMultiUserEnabled();
}

export function isExtensionLoaded(extensionId: string): boolean {
  return extensionRuntime.isEnabled(extensionId);
}

export function getHomeExtension(): string | undefined {
  return extensionRuntime.getHomeExtension();
}

export function getExtensionRuntime(): ExtensionRuntime {
  return extensionRuntime;
}
