import crypto from "node:crypto";
import type {
  AgentConfig,
  BackgroundInputScope,
  ExtensionContext,
  WebhookConfig,
  WebhookLastCall,
} from "@mage/shared";
import type { Hono } from "hono";
import {
  getScriptMounts,
  parseWakeAgent,
  resolveScriptPath,
  runScript,
  ScriptExecutionError,
  ScriptPathError,
} from "@mage/shared/node/script";
import {
  interpolateWebhookPrompt,
  resolveWebhookPrompt,
  WebhookPromptError,
} from "./prompt.js";
import {
  getCachedWebhookSecrets,
  setCachedWebhookSecrets,
  webhookSecretKey,
  type WebhookSecrets,
} from "./secrets.js";
import { getWebhookCallStore } from "./calls.js";
import { verifyWebhookSignature } from "./verify.js";

type WebhooksRuntime = {
  ctx: ExtensionContext;
  /** Omitted when no webhook is configured, so the secret store is left unread. */
  secrets?: WebhookSecrets;
};

let runtime: WebhooksRuntime | null = null;
export const WEBHOOK_SCRIPT_OWNER = "webhooks";
const DURABLE_PAYLOAD_CHARS = 4_000;
const DURABLE_HEADERS_CHARS = 1_000;
const DURABLE_GATE_CONTEXT_CHARS = 1_000;
const PRIVATE_HEADER = /^(?:authorization|proxy-authorization|cookie|x-hub-signature.*|x-notion-signature|x-zendesk-webhook-signature|webhook-signature)$/;
const warnedOverrides = new Set<string>();

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}[+${value.length - max} chars]`;
}

export function setWebhooksRuntime(next: WebhooksRuntime): void {
  if (next.secrets) setCachedWebhookSecrets(next.ctx.getDataDir(), next.secrets);
  runtime = next;
}

export function clearWebhooksRuntime(): void {
  runtime = null;
}

function getRuntime(): WebhooksRuntime | null {
  return runtime;
}

function getRequestHeaders(headers: Headers): Record<string, string> {
  return Object.fromEntries(headers.entries());
}

async function getRequestPayload(request: Request): Promise<string> {
  if (request.method === "GET") {
    const url = new URL(request.url);
    return url.searchParams.toString();
  }
  return request.text();
}

function getContentLength(headers: Headers): number | null {
  const raw = headers.get("content-length");
  if (!raw) return null;
  const length = Number(raw);
  return Number.isInteger(length) && length >= 0 ? length : null;
}

function payloadByteLength(payload: string): number {
  return Buffer.byteLength(payload, "utf8");
}

function getWebhookVerificationField(params: {
  webhookConfig: WebhookConfig;
  headers: Record<string, string>;
  payload: string;
}): { value: unknown } | undefined {
  const verification = params.webhookConfig.verification;
  if (!verification) return undefined;

  if (verification.location === "header") {
    const fieldName = verification.fieldName.toLowerCase();
    return Object.hasOwn(params.headers, fieldName) ? { value: params.headers[fieldName] } : undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(params.payload);
  } catch {
    return undefined;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || !Object.hasOwn(parsed, verification.fieldName)) {
    return undefined;
  }
  return { value: (parsed as Record<string, unknown>)[verification.fieldName] };
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Payload Too Large");
  }
}

async function readRequestPayloadWithLimit(
  request: Request,
  maxPayloadSize: number
): Promise<string> {
  if (request.method === "GET") return getRequestPayload(request);
  if (!request.body) return "";

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxPayloadSize) {
        await reader.cancel();
        throw new PayloadTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks).toString("utf8");
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function getTraceContext(params: {
  agent: AgentConfig;
  webhookName: string;
  originUrl: string;
  headers: Record<string, string>;
  payload: string;
  langfuseTracing: boolean;
  timestamp: string;
}) {
  return {
    enabled: params.langfuseTracing,
    name: `mage:webhook:${params.agent.id}`,
    surface: "webhook",
    metadata: {
      webhookName: params.webhookName,
      agentId: params.agent.id,
      sourceUrl: params.originUrl,
      timestamp: params.timestamp,
      requestHeaders: params.headers,
      requestPayload: params.payload,
    },
  };
}

async function runWebhookAgent(params: {
  ctx: ExtensionContext;
  agent: AgentConfig;
  webhookName: string;
  prompt: string;
  originUrl: string;
  headers: Record<string, string>;
  payload: string;
  requestId: string;
  deliveryId?: string;
  langfuseTracing: boolean;
  timestamp: string;
  ownerUserId?: string;
  durableScope: BackgroundInputScope;
  settle: (outcome: NonNullable<WebhookLastCall["outcome"]>, reason?: WebhookLastCall["reason"]) => void;
}): Promise<void> {
  let sessionKey = `webhook:${params.agent.id}:${params.webhookName}:${params.requestId}`;
  const sessionOwner: [string?] = params.ownerUserId ? [params.ownerUserId] : [];
  const trace = getTraceContext(params);
  let message: string | undefined;

  try {
    const workspaceDir = params.ctx.resolveWorkspaceDir(params.agent);
    const { prompt, options } = await resolveWebhookPrompt(
      params.prompt,
      workspaceDir
    );
    let gateContext: string | undefined;
    if (options.script) {
      try {
        await resolveScriptPath(workspaceDir, options.script, getScriptMounts(params.agent, params.ctx.getDataDir()));
      } catch (err) {
        if (err instanceof ScriptPathError)
          throw new WebhookPromptError(params.prompt, err);
        // A missing file is a gate failure; runScript supplies its spawn reason.
      }
      try {
        const input = {
          workspaceDir,
          script: options.script,
          timeoutMs: options.scriptTimeoutMs ?? 30_000,
          owner: WEBHOOK_SCRIPT_OWNER,
          stdin: params.payload,
          env: {
            WEBHOOK_AGENT_ID: params.agent.id,
            WEBHOOK_NAME: params.webhookName,
            WEBHOOK_REQUEST_ID: params.requestId,
            WEBHOOK_ORIGIN_URL: params.originUrl,
            WEBHOOK_HEADERS: JSON.stringify(params.headers),
          },
        };
        if (!params.ctx.runAgentScript && params.agent.sandbox?.enabled) {
          throw new ScriptExecutionError("Sandbox script runner is unavailable", "spawn", "");
        }
        const result = params.ctx.runAgentScript
          ? await params.ctx.runAgentScript({ ...input, agentId: params.agent.id })
          : await runScript(input);
        const gate = parseWakeAgent(result.finalStdoutLine);
        sessionKey = `webhook:${params.agent.id}:${params.webhookName}:${gate.sessionScope ?? params.requestId}`;
        if (gate.abort) {
          if (params.ctx.abortRun) {
            try {
              const stopped = await params.ctx.abortRun(params.agent.id, sessionKey, ...sessionOwner);
              params.ctx.logger.info(
                `[webhooks] ${params.agent.id}/${params.webhookName} gate: abort`,
                {
                  agentId: params.agent.id,
                  webhookName: params.webhookName,
                  sessionScope: gate.sessionScope,
                  stopped,
                }
              );
            } catch (err) {
              params.ctx.logger.error(
                `[webhooks] ${params.agent.id}/${params.webhookName} gate: abort failed`,
                errorMessage(err).split("\n")[0]
              );
            }
          } else {
            params.ctx.logger.warn(
              `[webhooks] ${params.agent.id}/${params.webhookName} gate: abortRun unavailable`
            );
          }
        }
        if (!gate.wake) {
          params.ctx.logger.info(
            `[webhooks] ${params.agent.id}/${params.webhookName} gate: skipped`
          );
          params.settle("skipped");
          return;
        }
        gateContext = gate.context;
      } catch (err) {
        const pathError = err instanceof ScriptExecutionError ? err.cause : err;
        if (pathError instanceof ScriptPathError) throw new WebhookPromptError(params.prompt, pathError);
        const reason =
          err instanceof ScriptExecutionError ? err.reason : "spawn";
        params.ctx.logger.error(
          `[webhooks] ${params.agent.id}/${params.webhookName} gate: ${reason}`,
          errorMessage(err).split("\n")[0],
          {
            reason,
            stderrTail:
              err instanceof ScriptExecutionError ? err.stderrTail : "",
          }
        );
      }
    }
    if (params.ctx.submitWebhookInput) {
      try {
        const { origin, pathname } = new URL(params.originUrl);
        const headers = Object.fromEntries(Object.entries(params.headers).filter(([name]) => !PRIVATE_HEADER.test(name)));
        const context = gateContext === undefined ? undefined : clip(gateContext, DURABLE_GATE_CONTEXT_CHARS);
        let text = interpolateWebhookPrompt(prompt, {
          originUrl: origin + pathname.slice(0, pathname.lastIndexOf("/")),
          headers: clip(JSON.stringify(headers), DURABLE_HEADERS_CHARS),
          payload: clip(params.payload, DURABLE_PAYLOAD_CHARS),
          gateContext: context,
        });
        if (context !== undefined && !prompt.includes("$WEBHOOK_GATE_CONTEXT")) text += `\n\nGate context:\n${context}`;
        const result = await params.ctx.submitWebhookInput({
          agentId: params.agent.id, ...params.durableScope, name: params.webhookName,
          requestId: params.requestId, deliveryId: params.deliveryId, text,
        });
        if (result.status === "admitted") {
          if ((options.model || options.reasoning) && !warnedOverrides.has(params.agent.id)) {
            warnedOverrides.add(params.agent.id);
            params.ctx.logger.warn("[webhooks] model and reasoning overrides are ignored for Durable runs", { agentId: params.agent.id });
          }
          if (result.duplicate) params.settle("skipped", "duplicate");
          else if (result.settled) params.settle(await result.settled);
          return;
        }
      } catch (err) {
        params.settle("failed");
        params.ctx.logger.error(`[webhooks] ${params.agent.id}/${params.webhookName} Durable admission failed`, err);
        return;
      }
    }

    message = interpolateWebhookPrompt(prompt, {
      originUrl: params.originUrl,
      headers: params.headers,
      payload: params.payload,
      gateContext,
    });
    if (
      gateContext !== undefined &&
      !prompt.includes("$WEBHOOK_GATE_CONTEXT")
    ) {
      message += `\n\nGate context:\n${gateContext}`;
    }

    const result = await params.ctx.runAgent({
      agentId: params.agent.id,
      message,
      sessionKey,
      source: "webhook",
      trace,
      ...(params.ownerUserId ? { userId: params.ownerUserId } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.reasoning ? { thinkLevel: options.reasoning } : {}),
    });
    params.settle(result.meta.aborted ? "stopped" : "done");
  } catch (err) {
    params.settle("failed");
    const messageText = errorMessage(err);
    params.ctx.logger.error(
      `[webhooks] ${params.agent.id}/${params.webhookName} failed${err instanceof WebhookPromptError ? `: ${messageText.replace(/\s+/g, " ")}` : ""}`,
      err
    );
    if (!params.langfuseTracing) return;

    let sessionId = sessionKey;
    try {
      sessionId =
        (await params.ctx.getSessionEntry(params.agent.id, sessionKey, ...sessionOwner))
          ?.sessionId ?? sessionKey;
    } catch {
      sessionId = sessionKey;
    }

    if (message) {
      params.ctx.emit("agent.history", {
        type: "user",
        text: message,
        timestamp: Date.now(),
        agentId: params.agent.id,
        sessionId,
        sessionKey,
        source: "webhook",
        trace,
      });
    }

    params.ctx.emit("agent.stream", {
      type: "text",
      data: "",
      agentId: params.agent.id,
      sessionId,
      sessionKey,
      source: "webhook",
      trace,
    });
    params.ctx.emit("agent.stream", {
      type: "error",
      message: messageText,
      agentId: params.agent.id,
      sessionId,
      sessionKey,
      source: "webhook",
      trace,
    });
  }
}

export function registerWebhookRoutes(app: Hono): void {
  app.on(["GET", "POST"], "/hooks/:agentId/:name", (c) => {
    return c.json({ error: "Unauthorized" }, 401);
  });

  app.on(["GET", "POST"], "/hooks/:agentId/:name/:secret", async (c) => {
    const current = getRuntime();
    if (!current) {
      return c.json({ error: "Webhooks extension not started" }, 503);
    }

    const timestamp = new Date().toISOString();
    const agentId = c.req.param("agentId");
    const webhookName = c.req.param("name");
    const providedSecret = c.req.param("secret");
    const agent = current.ctx.getAgent(agentId);
    // Own entries only, so a name like `constructor` cannot reach secret validation.
    const webhookConfig = agent?.webhooks && Object.hasOwn(agent.webhooks, webhookName)
      ? agent.webhooks[webhookName]
      : undefined;

    if (
      !agent ||
      !webhookConfig ||
      webhookConfig.enabled === false ||
      !current.ctx.isAgentActive(agentId)
    ) {
      return c.json({ error: "Webhook not found" }, 404);
    }

    const dataDir = current.ctx.getDataDir();
    const key = webhookSecretKey(agentId, webhookName);
    const expectedSecret = getCachedWebhookSecrets(dataDir)[key];
    if (!expectedSecret || providedSecret !== expectedSecret) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const calls = getWebhookCallStore(dataDir);
    const record = (call: Omit<WebhookLastCall, "at"> & { requestId?: string }) => {
      if (!calls || calls !== getWebhookCallStore(dataDir)) return;
      // The upload can outlast the webhook that admitted it.
      try {
        if (getCachedWebhookSecrets(dataDir)[key] !== expectedSecret) return;
      } catch {
        return;
      }
      calls.recordCall(agentId, webhookName, { at: timestamp, ...call });
    };
    const refuse = (reason: NonNullable<WebhookLastCall["reason"]>) => record({ outcome: "refused", reason });
    const headers = getRequestHeaders(c.req.raw.headers);
    const rejectOversize = () => {
      const verification = webhookConfig.verification;
      if (verification?.location !== "header" || !Object.hasOwn(headers, verification.fieldName.toLowerCase())) {
        refuse("too_large");
      }
      return c.json({ error: "Payload Too Large" }, 413);
    };
    const maxPayloadSize = webhookConfig.maxPayloadSize;
    const contentLength = getContentLength(c.req.raw.headers);
    if (contentLength !== null && contentLength > maxPayloadSize) {
      return rejectOversize();
    }

    let payload: string;
    try {
      payload = await readRequestPayloadWithLimit(c.req.raw, maxPayloadSize);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return rejectOversize();
      }
      throw err;
    }
    if (payloadByteLength(payload) > maxPayloadSize) {
      return rejectOversize();
    }
    const verification = getWebhookVerificationField({ webhookConfig, headers, payload });
    if (verification) {
      const value = JSON.stringify(verification.value).replaceAll(expectedSecret, "[redacted]");
      current.ctx.logger.info(`[webhooks] ${agentId}/${webhookName} verification request: ${value}`);
      return c.json({ ok: true, verification: true });
    }

    const requestId = crypto.randomUUID();
    if (
      webhookConfig.signingSecret !== undefined &&
      !verifyWebhookSignature({
        webhookName,
        headers: c.req.raw.headers,
        payload,
        signingSecret: webhookConfig.signingSecret,
      })
    ) {
      refuse("bad_signature");
      return c.json({ error: "Unauthorized" }, 401);
    }

    if (webhookConfig.credentialMode === "owner" && !webhookConfig.ownerUserId) {
      refuse("owner_missing");
      const error = "Webhook owner is missing; assign an owner before running it";
      current.ctx.logger.error(`[webhooks] ${agentId}/${webhookName}: ${error}`);
      return c.json({ error }, 409);
    }
    if (
      webhookConfig.credentialMode === "owner" &&
      current.ctx.getConfig().extensions?.multiUser?.enabled !== true
    ) {
      refuse("owner_needs_multi_user");
      const error = "Owner credentials require multi-user mode";
      current.ctx.logger.error(`[webhooks] ${agentId}/${webhookName}: ${error}`);
      return c.json({ error }, 409);
    }

    const deliveryId = ["x-github-delivery", "webhook-id", "idempotency-key"].map((name) => headers[name]).find(Boolean);
    const ownerUserId = webhookConfig.credentialMode === "owner" ? webhookConfig.ownerUserId : undefined;
    const durableScope: BackgroundInputScope = current.ctx.getConfig().extensions?.multiUser?.enabled
      ? ownerUserId ? { owner: ownerUserId } : { team: true }
      : { owner: "local" };
    const origin = new URL(c.req.url);
    origin.pathname = origin.pathname.replace(/[^/]+$/, "[redacted]");
    const originUrl = origin.href;
    record({ requestId, outcome: "running" });

    void runWebhookAgent({
      ctx: current.ctx,
      agent,
      webhookName,
      prompt: webhookConfig.prompt,
      originUrl,
      headers,
      payload,
      requestId,
      deliveryId,
      langfuseTracing: webhookConfig.langfuseTracing,
      timestamp,
      ownerUserId,
      durableScope,
      settle: (outcome, reason) => {
        if (calls && calls === getWebhookCallStore(dataDir)) calls.settleCall(agentId, webhookName, requestId, outcome, reason);
      },
    });

    return c.json({ ok: true, requestId });
  });
}
