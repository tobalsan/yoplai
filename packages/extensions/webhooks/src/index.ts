import {
  readEnv,
  resolveBindHost,
  type Extension,
  type ExtensionContext,
  type GatewayConfig,
} from "@mage/shared";
import type { Hono } from "hono";
import { z } from "zod";
import { terminateRunningScripts } from "@mage/shared/node/script";
import {
  registerWebhookRoutes,
  clearWebhooksRuntime,
  setWebhooksRuntime,
  WEBHOOK_SCRIPT_OWNER,
} from "./routes.js";
import { ensureWebhookSecrets, webhookSecretKey } from "./secrets.js";
import { startWebhookCallStore, stopWebhookCallStore } from "./calls.js";
import { webhookAgentTools } from "./tools.js";

const WebhooksExtensionConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    _perAgent: z.boolean().optional(),
  })
  .passthrough();

export function resolveWebhookBaseUrl(config: GatewayConfig): string {
  if (config.server?.baseUrl) return config.server.baseUrl.replace(/\/$/, "");
  if (readEnv("DEV") === "1") {
    const host = config.gateway?.host ?? resolveBindHost(config.gateway?.bind);
    const publicHost = host === "0.0.0.0" ? "127.0.0.1" : host;
    const port = readEnv("GATEWAY_PORT") ?? config.gateway?.port ?? 4000;
    return `http://${publicHost}:${port}`;
  }
  const host = config.gateway?.host ?? resolveBindHost(config.gateway?.bind);
  const port = config.gateway?.port ?? 4000;
  return `http://${host}:${port}`;
}

export function getGatewayBaseUrl(ctx: ExtensionContext): string {
  return resolveWebhookBaseUrl(ctx.getConfig());
}

let hostContext: ExtensionContext | undefined;
// URLs already logged since start, so a config reload logs only new or rotated ones.
const loggedUrls = new Set<string>();

function hasWebhooks(ctx: ExtensionContext): boolean {
  return ctx.getAgents().some((agent) => Object.keys(agent.webhooks ?? {}).length > 0);
}

function syncWebhookSecrets(ctx: ExtensionContext): void {
  const { secrets } = ensureWebhookSecrets(ctx.getDataDir(), ctx.getAgents());
  setWebhooksRuntime({ ctx, secrets });

  const baseUrl = getGatewayBaseUrl(ctx);
  for (const agent of ctx.getAgents()) {
    for (const webhookName of Object.keys(agent.webhooks ?? {})) {
      const secret = secrets[webhookSecretKey(agent.id, webhookName)];
      if (!secret) continue;
      const url = `${baseUrl}/hooks/${agent.id}/${webhookName}/${secret}`;
      if (loggedUrls.has(url)) continue;
      loggedUrls.add(url);
      ctx.logger.info(`[webhooks] ${agent.id}/${webhookName} -> ${baseUrl}/hooks/${agent.id}/${webhookName}/[redacted]`);
    }
  }
}

const webhooksExtension: Extension = {
  id: "webhooks",
  displayName: "Webhooks",
  description: "Route inbound HTTP webhooks to agents",
  dependencies: [],
  configSchema: WebhooksExtensionConfigSchema,
  configRoute: { path: "/agents/:agentId/extensions/webhooks" },
  routePrefixes: ["/hooks"],
  validateConfig(raw) {
    const result = WebhooksExtensionConfigSchema.safeParse(raw);
    return {
      valid: result.success,
      errors: result.success
        ? []
        : result.error.issues.map((issue) => issue.message),
    };
  },
  registerRoutes(app: Hono) {
    registerWebhookRoutes(app);
  },
  getAgentTools(_agent, context) {
    if ((context?.config.extensions?.webhooks as { enabled?: boolean } | undefined)?.enabled === false) return [];
    return webhookAgentTools(() => hostContext, !context || context.config.extensions?.multiUser?.enabled === true);
  },
  async start(ctx: ExtensionContext) {
    hostContext = ctx;
    startWebhookCallStore(ctx.getDataDir(), (message) => ctx.logger.warn(message));
    loggedUrls.clear();
    // With no webhooks configured, the secret store is not read, so a leftover or broken file cannot stop the gateway.
    if (!hasWebhooks(ctx)) {
      setWebhooksRuntime({ ctx });
      return;
    }
    syncWebhookSecrets(ctx);
  },
  // A webhook added to agent.yaml on a running gateway gets its URL secret here, before anyone opens its page.
  async onConfigReload() {
    if (!hostContext || !hasWebhooks(hostContext)) return;
    // A broken secret file must not fail the gateway's whole config reload; the Webhooks page reports it.
    try {
      syncWebhookSecrets(hostContext);
    } catch (error) {
      hostContext.logger.warn(
        `[webhooks] could not update webhook secrets: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  },
  async stop() {
    try {
      await terminateRunningScripts(WEBHOOK_SCRIPT_OWNER);
    } finally {
      clearWebhooksRuntime();
      if (hostContext) stopWebhookCallStore(hostContext.getDataDir());
      hostContext = undefined;
    }
  },
  capabilities() {
    return ["webhooks"];
  },
};

export { webhooksExtension };
export {
  ensureWebhookSecrets,
  generateWebhookSecret,
  getCachedWebhookSecrets,
  getWebhookSecretsPath,
  loadWebhookSecrets,
  reloadWebhookSecrets,
  saveWebhookSecrets,
  setCachedWebhookSecrets,
  webhookSecretKey,
} from "./secrets.js";
export { interpolateWebhookPrompt, resolveWebhookPrompt } from "./prompt.js";
export { getWebhookCallStore } from "./calls.js";
