import { readCliRuntimesMode } from "../agent-management/cli-runtimes.js";
import type {
  AgentConfig,
  Extension,
  GatewayConfig,
  ValidationResult,
} from "@yoplai/shared";
import { resolveAgentEnv } from "./index.js";
import { retiredExtensionIds } from "./retired-extensions.js";
import { isEnvRef, resolveConfigSecrets, resolveEnvRefSync } from "./secrets.js";
import { logError, logInfo } from "../logging.js";
import { extensionSecretFields, resolveExtensionTokenConfig } from "../credentials/extension-tokens.js";
import { createModelRoutingCatalog, validateModelRouting } from "../model-routing/validate.js";
import { collectAgentRuntimes, type ExtensionRuntime } from "../extensions/runtime.js";
import { inactiveAgentSettings, validateAgentRuntime } from "../sdk/runtime-features.js";

function uniqueAgentIdValidation(config: GatewayConfig): ValidationResult {
  const seen = new Set<string>();
  const duplicates = new Set<string>();

  for (const agent of config.agents) {
    if (seen.has(agent.id)) duplicates.add(agent.id);
    seen.add(agent.id);
  }

  return {
    valid: duplicates.size === 0,
    errors: Array.from(duplicates).map((id) => `Duplicate agent id "${id}"`),
  };
}

function validateComponentAgentReferences(
  config: GatewayConfig
): ValidationResult {
  const agentIds = new Set(config.agents.map((agent) => agent.id));
  const errors: string[] = [];
  const discord = config.extensions?.discord;
  const irc = config.extensions?.irc;
  const mattermost = config.extensions?.mattermost;

  for (const [channelId, route] of Object.entries(discord?.channels ?? {})) {
    if (!agentIds.has(route.agent)) {
      errors.push(
        `Component "discord" channel "${channelId}" references unknown agent "${route.agent}"`
      );
    }
  }

  if (discord?.dm?.agent && !agentIds.has(discord.dm.agent)) {
    errors.push(
      `Component "discord" dm references unknown agent "${discord.dm.agent}"`
    );
  }

  for (const [channel, route] of Object.entries(irc?.channels ?? {})) {
    if (!agentIds.has(route.agent)) errors.push(`Component "irc" channel "${channel}" references unknown agent "${route.agent}"`);
  }
  if (irc?.dm?.agent && !agentIds.has(irc.dm.agent)) errors.push(`Component "irc" dm references unknown agent "${irc.dm.agent}"`);

  for (const [channelId, route] of Object.entries(mattermost?.channels ?? {})) {
    if (!agentIds.has(route.agent)) {
      errors.push(
        `Component "mattermost" channel "${channelId}" references unknown agent "${route.agent}"`
      );
    }
  }
  if (mattermost?.dm?.agent && !agentIds.has(mattermost.dm.agent)) {
    errors.push(
      `Component "mattermost" dm references unknown agent "${mattermost.dm.agent}"`
    );
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

function getComponentConfig(
  config: GatewayConfig,
  extension: Extension
): unknown {
  // multiUser lives at config.extensions.multiUser
  if (extension.id === "multiUser") {
    return config.extensions?.multiUser ?? {};
  }
  return (
    config.extensions?.[
      extension.id as keyof NonNullable<GatewayConfig["extensions"]>
    ] ?? {}
  );
}

function validateComponentConfigs(
  config: GatewayConfig,
  extensions: Extension[]
): ValidationResult {
  const errors: string[] = [];

  for (const extension of extensions) {
    const rawConfig = getComponentConfig(config, extension);
    const result = extension.validateConfig(rawConfig);
    for (const error of result.valid ? [] : result.errors) {
      errors.push(`Component "${extension.id}" config invalid: ${error}`);
    }
    // Bad per-agent config must not take the gateway down: the runtime skips
    // the extension for that agent, so log loudly and keep starting.
    // Scoped tokens may be absent until a requester configures them. Validate
    // shared settings here; the host guards missing credentials at call time.
    const validationConfig = extensionSecretFields(extension).length ? {
      ...config,
      agents: config.agents.map((agent) => resolveExtensionTokenConfig(extension, agent, config).agent),
    } : config;
    const agentResult = extension.validateAgentConfigs?.(validationConfig);
    for (const error of agentResult?.valid === false ? agentResult.errors : []) {
      logError("Extension config invalid; disabled for agent", error, {
        extensionId: extension.id,
      });
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

export async function validateStartupConfig(
  config: GatewayConfig,
  extensions: Extension[]
): Promise<{ loaded: string[]; skipped: string[] }> {
  const prepared = await prepareStartupConfig(config, extensions);
  return prepared.summary;
}

export async function prepareStartupConfig(
  config: GatewayConfig,
  extensions: Extension[],
  options?: {
    resolvedConfig?: GatewayConfig;
    extensionRuntime?: ExtensionRuntime;
  }
): Promise<{
  resolvedConfig: GatewayConfig;
  summary: { loaded: string[]; skipped: string[] };
}> {
  const resolvedConfig =
    options?.resolvedConfig ??
    (await resolveConfigSecrets(config));

  const runtimes = options?.extensionRuntime?.getAgentRuntimes() ?? collectAgentRuntimes(extensions);
  const routingAgents = resolvedConfig.agents.filter((agent) => {
    const result = validateAgentRuntime(agent, agent.sdk === undefined ? undefined : runtimes.get(agent.sdk), resolvedConfig.extensions?.multiUser?.enabled === true, readCliRuntimesMode(resolvedConfig).mode !== "off");
    if (!result.valid) {
      for (const error of result.errors) {
        logError("Runtime config invalid for agent", error, { agentId: agent.id, agentName: agent.name });
      }
    }
    if (!result.valid) return false;
    const inactive = inactiveAgentSettings(agent, agent.sdk === undefined ? undefined : runtimes.get(agent.sdk)?.runtime.features);
    if (inactive.length) {
      logInfo("Pi-only agent settings are inactive on this runtime", { agentId: agent.id, sdk: agent.sdk, settings: inactive });
    }
    // A stale modelRouting on an agent whose runtime ignores it must not abort startup.
    return !inactive.includes("modelRouting");
  });

  const checks = [
    uniqueAgentIdValidation(resolvedConfig),
    validateComponentConfigs(resolvedConfig, extensions),
    validateComponentAgentReferences(resolvedConfig),
  ];
  if (resolvedConfig.modelRouting && resolvedConfig.modelRouting.mode !== "off") {
    checks.push(validateModelRouting({ ...resolvedConfig, agents: routingAgents }, await createModelRoutingCatalog()));
  }

  const errors = checks.flatMap((check) => check.errors);
  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }

  const loaded = extensions
    .filter(
      (extension) =>
        extension.id !== "taskLifecycle" &&
        extension.id !== "capabilityDiscovery"
    )
    .map((extension) => extension.id);
  const skipped = Object.keys(resolvedConfig.extensions ?? {}).filter(
    (id) => !loaded.includes(id)
  );

  return {
    resolvedConfig,
    summary: { loaded, skipped },
  };
}

const channelConnectionFields = {
  mattermost: ["url", "token"],
  slack: ["token", "appToken"],
  telegram: ["token"],
  discord: ["token"],
  irc: ["host", "nick", "password", "nickservPassword"],
};

function omitUnsetChannelSettings(agent: AgentConfig, env: Record<string, string>): AgentConfig {
  if (!agent.extensions) return agent;
  const extensions = { ...agent.extensions };
  for (const [id, fields] of Object.entries(channelConnectionFields)) {
    const block = extensions[id];
    if (!block) continue;
    const unset = fields.filter((field) => {
      const value = block[field];
      return isEnvRef(value) && resolveEnvRefSync(value, env) === undefined;
    });
    if (unset.length === 0) continue;
    extensions[id] = { ...block };
    for (const field of unset) delete extensions[id][field];
  }
  return { ...agent, extensions };
}

export async function resolveStartupConfig(
  config: GatewayConfig
): Promise<GatewayConfig> {
  const retired = new Set<string>();
  function omitRetired<T extends { extensions?: Record<string, unknown> }>(settings: T): T {
    const ids = retiredExtensionIds.filter((id) => Object.hasOwn(settings.extensions ?? {}, id));
    if (ids.length === 0) return settings;
    const extensions = { ...settings.extensions };
    for (const id of ids) {
      retired.add(id);
      delete extensions[id];
    }
    return { ...settings, extensions };
  }

  const { agents, ...root } = config;
  const rest = omitRetired(root);
  const activeAgents = agents.map(omitRetired);
  if (retired.size > 0) {
    console.warn(`[config] Ignoring retired extensions: ${retiredExtensionIds.filter((id) => retired.has(id)).join(", ")}`);
  }
  const resolvedRest = await resolveConfigSecrets(rest);
  const resolvedAgents = await Promise.all(
    activeAgents.map((agent) => {
      const env = resolveAgentEnv(agent, config);
      return resolveConfigSecrets(omitUnsetChannelSettings(agent, env), env);
    })
  );
  return { ...resolvedRest, agents: resolvedAgents };
}

export function logComponentSummary(summary: {
  loaded: string[];
  skipped: string[];
}): void {
  console.log(
    `[components] loaded: ${summary.loaded.length > 0 ? summary.loaded.join(", ") : "none"}`
  );
  console.log(
    `[components] skipped: ${summary.skipped.length > 0 ? summary.skipped.join(", ") : "none"}`
  );
}
