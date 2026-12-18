import path from "node:path";
import { readStoredCredential } from "@earendil-works/pi-coding-agent";
import {
  parseClaudeQuotaHeaders,
  type ContainerRunnerProtocolEvent,
} from "@mage/shared";
import type { GatewayConfig } from "@mage/shared";
import { CONFIG_DIR, getLoadedConfig, onLoadedConfig } from "../config/index.js";
import { logError, logInfo, logWarn } from "../logging.js";
import { resolveOAuthToken } from "../sdk/container/oauth-tokens.js";
import { getExtensionRuntime } from "../extensions/registry.js";
import { loadedRuntime, runtimeCliBinary, runtimeCliDetected } from "../extensions/runtime-status.js";
import { createApiKeyLister } from "./api-keys.js";
import { resolveLoginIdentity } from "./identity.js";
import { readGrokCliLogin } from "./grok-cli-login.js";
import { runGrokUsage } from "./grok-cli-usage.js";
import { createClaudeCodeCliLoginReader, readCodexCliLogin } from "./cli-oauth-login.js";
import { readOpenCodeCliKey } from "./opencode-cli-key.js";
import { CliUsageRevoked, createQuotaPollers } from "./pollers.js";
import { QuotaStore } from "./store.js";

export function readQuotaCredential(provider: string) {
  return readStoredCredential(provider, path.join(CONFIG_DIR, "auth.json"));
}

let pollers: ReturnType<typeof createQuotaPollers> | undefined;
const readClaudeCodeCliLogin = createClaudeCodeCliLoginReader();
let unfollowConfig: (() => void) | undefined;

/** Quota polling and the usage rings are on unless the root config turns them off. */
export function modelQuotaEnabled(config: Pick<GatewayConfig, "modelQuota">): boolean {
  return config.modelQuota?.enabled !== false;
}

/** Whether rings and bars show the share used (default) or the share left. */
export function modelQuotaDisplay(config: Pick<GatewayConfig, "modelQuota">): "used" | "left" {
  return config.modelQuota?.display === "left" ? "left" : "used";
}

/**
 * Multi-user per the runtime or the loaded config. Config listeners run before extensions
 * reconcile, so during a reload that turns multi-user on only the config says so yet.
 */
function multiUser(): boolean {
  const configured = getLoadedConfig()?.extensions?.multiUser as { enabled?: boolean } | undefined;
  return getExtensionRuntime().isMultiUserEnabled() || (!!configured && configured.enabled !== false);
}

/** CLI logins are read only on a single-user gateway that has the CLI's runtime. */
function cliLoginAllowed(runtimeId: string): boolean {
  return !multiUser() && getExtensionRuntime().getAgentRuntimes().has(runtimeId);
}

/**
 * The CLI fallback also needs the CLI itself on this machine, not signed out: a runtime
 * whose CLI was uninstalled must not read its leftover login. Checked again after the probe.
 */
async function cliOAuthLoginAllowed(runtimeId: string): Promise<boolean> {
  return cliLoginAllowed(runtimeId) && (await runtimeCliDetected(runtimeId)) && cliLoginAllowed(runtimeId);
}

const listApiKeys = createApiKeyLister({
  readSaved: () => {
    const credential = readQuotaCredential("opencode-go") as
      | { type: string; key?: string }
      | undefined;
    return credential?.type === "api_key" ? credential.key : undefined;
  },
  readEnv: async () => {
    const { getEnvApiKey } = await import("@earendil-works/pi-ai/compat");
    const key = getEnvApiKey("opencode-go");
    return key === "<authenticated>" ? undefined : key;
  },
  cliLoginAllowed: () => cliLoginAllowed("opencode"),
  readCli: () => readOpenCodeCliKey(),
});

export const modelQuotaStore = new QuotaStore({
  now: () => Date.now() / 1000,
  isLoginActive(identity) {
    const apiKeyActive = pollers?.loginActive(identity);
    if (apiKeyActive !== undefined) return apiKeyActive;
    try {
      return (
        resolveLoginIdentity(
          identity.provider,
          readQuotaCredential(identity.provider)
        )?.accountRef === identity.accountRef
      );
    } catch {
      return false;
    }
  },
});


export function startModelQuotaPollers(enabled: boolean): void {
  if (!enabled || pollers) return;
  pollers = createQuotaPollers({
    store: modelQuotaStore,
    readCredential: readQuotaCredential,
    listApiKeys,
    readCliOAuthLogin: async (provider) => {
      const runtimeId = provider === "openai-codex" ? "codex" : provider === "anthropic" ? "claude-code" : undefined;
      if (!runtimeId) return undefined;
      const runtime = loadedRuntime(runtimeId);
      if (!runtime || !(await cliOAuthLoginAllowed(runtimeId))) return undefined;
      const login = runtimeId === "codex"
        ? readCodexCliLogin({ now: Date.now() / 1000 })
        : await readClaudeCodeCliLogin(Date.now() / 1000);
      // A Keychain read can wait on a prompt: the gateway may have gone multi-user, or the
      // runtime been reinstalled (its new probe not yet run), meanwhile.
      return cliLoginAllowed(runtimeId) && loadedRuntime(runtimeId) === runtime ? login : undefined;
    },
    readCliLogin: (provider) =>
      provider === "grok" && cliLoginAllowed("grok")
        ? readGrokCliLogin({ now: Date.now() / 1000 })
        : undefined,
    readCliUsage: async (provider, signal) => {
      if (provider !== "grok" || !cliLoginAllowed("grok")) return undefined;
      const runtime = loadedRuntime("grok");
      // The probe and the run can outlive a switch to multi-user or a reinstall of the runtime:
      // that cycle then ends with no reading and no billing fallback.
      const unchanged = () => cliLoginAllowed("grok") && loadedRuntime("grok") === runtime;
      const binary = await runtimeCliBinary("grok");
      if (!unchanged()) throw new CliUsageRevoked();
      if (!binary) return undefined;
      let usage: unknown;
      try {
        usage = await runGrokUsage(binary, signal);
      } catch (error) {
        // A failure or timeout is only worth a billing fallback if nothing changed meanwhile.
        throw unchanged() ? error : new CliUsageRevoked();
      }
      if (!unchanged()) throw new CliUsageRevoked();
      return usage;
    },
    resolveToken: resolveOAuthToken,
    agentRuntime: (id) => getExtensionRuntime().getAgentRuntimes().get(id)?.runtime,
    fetch: globalThis.fetch,
    now: () => Date.now() / 1000,
    log: (event) =>
      event.outcome === "stale"
        ? logError("[model-quota] stale", "quota stale", event)
        : event.outcome === "error"
          ? logWarn("[model-quota]", event)
          : logInfo("[model-quota]", event),
  });
  void pollers.start(true);
}

export async function refreshProviderQuota(provider: string | undefined): Promise<void> {
  try {
    await pollers?.refresh(provider);
  } catch {
    // On-demand polling is best effort.
  }
}

/** Starts or stops polling whenever a config reload flips `modelQuota.enabled`. */
export function followModelQuotaConfig(): void {
  unfollowConfig ??= onLoadedConfig((config) => {
    if (modelQuotaEnabled(config)) startModelQuotaPollers(true);
    else stopPolling();
  });
}

function stopPolling(): void {
  pollers?.stop();
  pollers = undefined;
}

export function stopModelQuotaPollers(): void {
  unfollowConfig?.();
  unfollowConfig = undefined;
  stopPolling();
}

export function captureClaudeQuota(
  provider: string | undefined,
  headers: Record<string, string>,
  authMode?: string
): void {
  try {
    if (provider !== "anthropic" || authMode === "api_key") return;
    const identity = resolveLoginIdentity(
      provider,
      readQuotaCredential(provider)
    );
    if (!identity) return;
    const parsed = parseClaudeQuotaHeaders(headers);
    if (!parsed.ok)
      modelQuotaStore.markError(identity, "headers", "invalid_payload");
    else if (parsed.windows.length) {
      modelQuotaStore.record(
        identity,
        "headers",
        parsed.windows,
        Date.now() / 1000
      );
    }
  } catch {
    // Quota capture is best effort and must never interrupt provider responses.
  }
}

export function recordContainerQuota(
  frame: Extract<ContainerRunnerProtocolEvent, { type: "quota" }>,
  authorizedProviders: readonly string[]
): void {
  try {
    if (!authorizedProviders.includes(frame.provider)) return;
    const identity = resolveLoginIdentity(
      frame.provider,
      readQuotaCredential(frame.provider)
    );
    if (identity)
      modelQuotaStore.record(
        identity,
        "headers",
        frame.windows,
        frame.observedAt
      );
  } catch {
    // Protocol side-channel failures must not reach chat history or streaming.
  }
}
