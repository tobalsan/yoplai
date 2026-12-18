import { once } from "node:events";
import { readEnv, withLegacyEnv, type Extension, type GatewayConfig } from "@mage/shared";
import {
  loadConfig,
  getAgent,
  setSingleAgentMode,
  setLoadedConfig,
} from "../config/index.js";
import { startServer } from "../server/index.js";
import { initializeDashboardRegistry } from "../canvas/migration.js";
import { CONFIG_DIR } from "../config/index.js";
import { buildInnerApi } from "../server/api.core.js";
import {
  getExtensionRuntime,
  loadExtensions,
  setExtensionActivator,
  stopCurrentExtensions,
} from "../extensions/registry.js";
import { resetActiveTurns } from "../agents/active-turns.js";
import { cleanupOrphanScriptContainers } from "../agents/container.js";
import { bindExtensionContext, createExtensionContext } from "../extensions/context.js";
import {
  prepareStartupConfig,
  logComponentSummary,
  resolveStartupConfig,
} from "../config/validate.js";
import { startGatewayHotReload } from "../config/hot-reload.js";
import { acquireHomeLock, type HomeLock } from "../durable-mode/home-lock.js";
import { assertRestoreComplete } from "../durable-mode/restore.js";

export type GatewayCommandOptions = {
  port?: string;
  host?: string;
  agentId?: string;
  dev?: boolean;
};

export type StartedGateway = {
  actualPort: number;
  config: GatewayConfig;
  extensions: Extension[];
  uiEnabled: boolean;
  uiPort: number;
  shutdownServer: () => void;
  closeDurableHosts: () => Promise<void>;
};

export async function startGatewayCommand(
  opts: GatewayCommandOptions
): Promise<StartedGateway> {
  const homeLock = acquireHomeLock(CONFIG_DIR);
  try {
    assertRestoreComplete(CONFIG_DIR);
    return await startLockedGateway(opts, homeLock);
  } catch (error) {
    homeLock.release();
    throw error;
  }
}

async function startLockedGateway(opts: GatewayCommandOptions, homeLock: HomeLock): Promise<StartedGateway> {
  const rawConfig = loadConfig();
  if (opts.dev) process.env.MAGE_DEV = "1";
  Object.assign(process.env, withLegacyEnv(process.env));
  const resolvedStartupConfig = await resolveStartupConfig(rawConfig);
  const extensions = await loadExtensions(resolvedStartupConfig);
  const extensionRuntime = getExtensionRuntime();
  const { resolvedConfig: config, summary } = await prepareStartupConfig(
    rawConfig,
    extensions,
    { resolvedConfig: resolvedStartupConfig, extensionRuntime }
  );
  logComponentSummary(summary);
  setLoadedConfig(config);

  console.log(`Loaded config with ${config.agents.length} agent(s)`);

  if (opts.agentId) {
    const agent = getAgent(opts.agentId);
    if (!agent) {
      throw new Error(`Agent not found: ${opts.agentId}`);
    }
    setSingleAgentMode(opts.agentId);
    console.log(`Single-agent mode: ${agent.name} (${agent.id})`);
  }

  const innerApi = buildInnerApi(extensions);

  const port = opts.port ? parseInt(opts.port, 10) : undefined;
  const actualPort = port ?? config.gateway?.port ?? 4000;
  const envUiPort = readEnv("UI_PORT");
  const uiPort = envUiPort
    ? parseInt(envUiPort, 10)
    : (config.ui?.port ?? 3000);
  const runtimeConfig = {
    ...config,
    gateway: { ...config.gateway, port: actualPort },
    ui: { ...config.ui, port: uiPort },
  };
  await initializeDashboardRegistry(runtimeConfig, CONFIG_DIR);
  resetActiveTurns();
  // Recover containers from a previous gateway before the scheduler arms jobs.
  try {
    cleanupOrphanScriptContainers(CONFIG_DIR);
  } catch (error) {
    if (config.agents.some((agent) => agent.sandbox?.enabled)) {
      console.warn(`Could not clean up prior sandbox script containers: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const context = createExtensionContext(runtimeConfig);
  let server: ReturnType<typeof startServer> | undefined;
  try {
    for (const extension of extensions) {
      await extension.start(bindExtensionContext(context, extension));
    }

    // Let extensions enabled by config edits start without a gateway restart.
    setExtensionActivator(async (extension) => {
      await extension.start(bindExtensionContext(context, extension));
    }, buildInnerApi, innerApi);

    const listener = server = startServer(port, opts.host, extensionRuntime, {
      channelContext: context, homeLock, handleSignals: false,
    });
    if (!listener.listening) await once(listener, "listening");
    (await import("../dream/service.js")).startDreamTimers();
    const modelQuota = await import("../model-quota/runtime.js");
    modelQuota.startModelQuotaPollers(modelQuota.modelQuotaEnabled(config));
    modelQuota.followModelQuotaConfig();
    startGatewayHotReload(runtimeConfig, {
      onError(error) {
        console.warn(
          `[hot-reload] Reload failed; keeping last good config: ${error instanceof Error ? error.message : String(error)}`
        );
      },
    });

    return {
      actualPort,
      config,
      extensions,
      uiEnabled: config.ui?.enabled !== false,
      uiPort,
      shutdownServer: listener.shutdown,
      closeDurableHosts: () => listener.closeStores().finally(() => homeLock.release()),
    };
  } catch (error) {
    server?.close();
    await stopCurrentExtensions();
    if (server) await server.closeStores();
    else context.roomStore.close();
    throw error;
  }
}
