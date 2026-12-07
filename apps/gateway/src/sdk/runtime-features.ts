import { isPiSdk, type AgentConfig, type RuntimeFeatures, type SdkId, type ValidationResult } from "@yoplai/shared";
import { getExtensionRuntime } from "../extensions/registry.js";
import type { LoadedAgentRuntime } from "../extensions/runtime.js";

const noFeatures: Readonly<RuntimeFeatures> = {
  modelRouting: false,
  fallbackModel: false,
  codemode: false,
  toolDeferral: false,
  autoTitle: false,
};

const piFeatures: Readonly<RuntimeFeatures> = {
  modelRouting: true,
  fallbackModel: true,
  codemode: true,
  toolDeferral: true,
  autoTitle: true,
};

export function getRuntimeFeatures(sdkId?: SdkId): Readonly<RuntimeFeatures> {
  if (isPiSdk(sdkId)) return piFeatures;
  const features = getExtensionRuntime().getAgentRuntimes().get(sdkId)?.runtime.features;
  if (!features) return noFeatures;
  return {
    modelRouting: features.modelRouting === true,
    fallbackModel: features.fallbackModel === true,
    codemode: features.codemode === true,
    toolDeferral: features.toolDeferral === true,
    autoTitle: features.autoTitle === true,
  };
}

export function agentSupports(agent: Pick<AgentConfig, "sdk">, feature: keyof RuntimeFeatures): boolean {
  return getRuntimeFeatures(agent.sdk)[feature];
}

export function runtimeUnavailableMessage(id: SdkId): string {
  return `sdk: ${id} is not available: install the extension that provides it`;
}

export type PiOnlySetting = "modelRouting" | "codemode" | "codemodeLimits" | "toolDeferral";

/** Pi-only settings that are set on the agent, whatever its SDK. */
export function configuredPiOnlySettings(agent: AgentConfig): PiOnlySetting[] {
  const set: Array<PiOnlySetting | false | undefined> = [
    agent.modelRouting?.enabled === true && "modelRouting",
    agent.codemode === true && "codemode",
    !!agent.codemodeLimits && "codemodeLimits",
    !!agent.toolDeferral && agent.toolDeferral.enabled !== false && "toolDeferral",
  ];
  return set.filter((s): s is PiOnlySetting => !!s);
}

/** Configured Pi-only settings that the agent's runtime does not declare; kept in config but not applied. */
export function inactiveAgentSettings(
  agent: AgentConfig,
  features: Partial<RuntimeFeatures> | undefined,
): PiOnlySetting[] {
  if (isPiSdk(agent.sdk)) return [];
  return configuredPiOnlySettings(agent).filter((s) => {
    if (s === "modelRouting") return !features?.modelRouting;
    if (s === "toolDeferral") return !features?.toolDeferral;
    return !features?.codemode;
  });
}

export function validateAgentRuntime(
  agent: AgentConfig,
  entry: LoadedAgentRuntime | undefined,
  multiUser: boolean,
  singleUserOnlyAllowed = false,
): ValidationResult {
  const { sdk } = agent;
  const valid = { valid: true, errors: [] };
  if (isPiSdk(sdk)) return valid;
  if (!entry || agent.extensions?.[entry.extensionId]?.enabled === false) {
    return { valid: false, errors: [runtimeUnavailableMessage(sdk)] };
  }
  const { runtime } = entry;
  if (multiUser && runtime.singleUserOnly && !singleUserOnlyAllowed) {
    return { valid: false, errors: [`Agent "${agent.name}" cannot use single-user-only runtime "${sdk}" on a multi-user gateway`] };
  }

  const features = runtime.features;
  const unsupported = [
    agent.fallback_model && !features?.fallbackModel && "fallback_model",
    agent.sandbox?.enabled && "sandbox",
  ];
  const errors = unsupported.filter((field): field is string => typeof field === "string")
    .map((field) => `${field} is not supported with sdk: ${sdk}`);
  if (errors.length) return { valid: false, errors };

  try {
    return runtime.validateAgentConfig?.(agent) ?? valid;
  } catch {
    return { valid: false, errors: [`Runtime "${sdk}" could not validate agent "${agent.name}"`] };
  }
}
