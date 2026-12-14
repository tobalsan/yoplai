import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ContainerFileOutputRequestSchema, type ExtensionAgentToolContext, type GatewayConfig } from "@yoplai/shared";
import { loadConfig } from "../config/index.js";
import {
  getContainerTokenContext,
  type ContainerTokenContext,
} from "../sdk/container/tokens.js";
import { extractText } from "../media/extract.js";
import { describeImage } from "../media/describe.js";
import { generateImage } from "../media/generate.js";
import { executeGenerateImage } from "../media/generate-tool.js";
import { createSubagentToolScope } from "../extensions/subagent-tool-scope.js";
import { ContainerExecutionEnv } from "../durable/sandbox/container-env.js";
import { dockerExecEnvPipes } from "../durable/sandbox/transport.js";
import { executeExtensionAgentTool } from "../extensions/tools.js";
import { getExtensionRuntime } from "../extensions/registry.js";
import type { ExtensionRuntime, RunIdentity } from "../extensions/runtime.js";
import { logError, logWarn } from "../logging.js";
import { isFileOutputRejectedError } from "../sdk/container/file-output.js";
import { resolveOAuthToken, type OAuthTokenLookup } from "../sdk/container/oauth-tokens.js";
import {
  listDashboardSlugs,
  normalizeDashboardSlug,
  openDashboardFile,
} from "../canvas/dashboard-files.js";
import { dashboardCsp, renderDashboardHtml } from "../canvas/routes.js";
import { executeProjectTool, projectTools } from "../chat-projects/tools.js";
import { executeSkillSave } from "../skills/tools.js";
import { executeAgentUpdateInstructions, executeSharedUpdateSystemFile } from "../instructions/tools.js";
import { captureSendFile } from "../mcp-apps/capture.js";

const InternalToolRequestSchema = z.object({
  tool: z.string(),
  toolCallId: z.string().optional(),
  timeoutSeconds: z.number().optional(),
  modelToolName: z.string().optional(),
  args: z.unknown(),
  agentId: z.string().optional(),
  agentToken: z.string(),
  sessionId: z.string().optional(),
  runId: z.string().optional(),
  containerName: z.string().optional(),
});

const OAuthTokenRequestSchema = z.object({
  provider: z.string(),
  agentId: z.string().optional(),
  agentToken: z.string(),
  sessionId: z.string().optional(),
  runId: z.string().optional(),
});

type InternalToolsDeps = {
  getConfig: () => GatewayConfig;
  getRuntime: () => ExtensionRuntime;
  getTokenContext: (token: string) => ContainerTokenContext | undefined;
  executeExtensionTool: typeof executeExtensionAgentTool;
  launchSubagentEnvironment: typeof dockerExecEnvPipes;
  extractText: typeof extractText;
  describeImage: typeof describeImage;
  generateImage: typeof generateImage;
  resolveOAuthToken: (
    provider: string,
    allowedProviders: readonly string[]
  ) => Promise<OAuthTokenLookup>;
};

const defaultDeps: InternalToolsDeps = {
  getConfig: loadConfig,
  getRuntime: getExtensionRuntime,
  getTokenContext: getContainerTokenContext,
  executeExtensionTool: executeExtensionAgentTool,
  launchSubagentEnvironment: dockerExecEnvPipes,
  extractText,
  describeImage,
  generateImage,
  resolveOAuthToken,
};

const warnedMissingSessionIdAgents = new Set<string>();

function invalidInput(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: "invalid_input" });
}

function requestIdentityMatches(
  request: {
    agentId?: string;
    sessionId?: string;
    runId?: string;
    containerName?: string;
  },
  context: ContainerTokenContext
): boolean {
  return (
    (request.agentId === undefined || request.agentId === context.agentId) &&
    (request.sessionId === undefined || request.sessionId === context.sessionId) &&
    (request.runId === undefined || request.runId === context.runId) &&
    (request.containerName === undefined || request.containerName === context.containerName)
  );
}

function resolveDocumentPath(
  requestedPath: string,
  context: ContainerTokenContext,
  kind: "Document" | "Image" = "Document"
): string {
  const mappings = [
    ["/workspace/uploads", context.roots.uploads],
    ["/workspace/data", context.roots.data],
    ["/workspace/files", context.conversationFiles?.hostPath],
    ["/workspace", context.roots.workspace],
  ] as const;
  const mapping = mappings.find(([containerRoot]) =>
    requestedPath === containerRoot || requestedPath.startsWith(`${containerRoot}/`)
  );
  if (!mapping) throw invalidInput("Document path is outside approved container roots");
  const relative = path.relative(mapping[0], requestedPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw invalidInput("Document path traversal is not allowed");
  }
  if (!mapping[1]) throw invalidInput(`${kind} was not found under an approved container root`);
  return path.join(mapping[1], relative);
}

async function isApprovedDocumentPath(realPath: string, context: ContainerTokenContext): Promise<boolean> {
  const approvedRoots = await Promise.all(
    [...Object.values(context.roots), context.conversationFiles?.hostPath].map(async (root) => {
      if (!root) return undefined;
      try {
        return await fs.realpath(root);
      } catch {
        return undefined;
      }
    })
  );
  return approvedRoots.some((root) => {
    if (!root) return false;
    const relative = path.relative(root, realPath);
    return !relative.startsWith("..") && !path.isAbsolute(relative);
  });
}

async function extractDocument(
  deps: InternalToolsDeps,
  args: unknown,
  context: ContainerTokenContext,
  signal: AbortSignal
): Promise<{ text: string }> {
  const parsed = z.object({ path: z.string().min(1) }).safeParse(args);
  if (!parsed.success) throw invalidInput("extract_document requires a path");
  if (path.extname(parsed.data.path).toLowerCase() !== ".pdf") {
    throw invalidInput("extract_document supports PDF files only");
  }
  const filePath = resolveDocumentPath(parsed.data.path, context);
  let realPath: string;
  try {
    realPath = await fs.realpath(filePath);
  } catch {
    throw invalidInput("Document was not found under an approved container root");
  }
  if (!await isApprovedDocumentPath(realPath, context)) throw invalidInput("Document path is outside approved container roots");
  signal.throwIfAborted();
  return { text: (await deps.extractText(realPath, "application/pdf", signal)) ?? "" };
}

async function describeContainerImage(deps: InternalToolsDeps, args: unknown, context: ContainerTokenContext, config: GatewayConfig, signal: AbortSignal): Promise<{ description: string }> {
  const parsed = z.object({ path: z.string().min(1), question: z.string().optional() }).safeParse(args);
  if (!parsed.success) throw invalidInput("describe_image requires a path");
  const filePath = resolveDocumentPath(parsed.data.path, context, "Image");
  const mimeType = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml" }[path.extname(filePath).toLowerCase()];
  if (!mimeType) throw invalidInput("describe_image supports PNG, JPEG, GIF, WebP, and SVG files only");
  const realPath = await fs.realpath(filePath).catch(() => { throw invalidInput("Image was not found under an approved container root"); });
  if (!await isApprovedDocumentPath(realPath, context)) throw invalidInput("Image path is outside approved container roots");
  signal.throwIfAborted();
  return { description: await deps.describeImage(await fs.readFile(realPath, { signal }), mimeType, config, parsed.data.question, signal) };
}

async function dispatchInternalTool(
  deps: InternalToolsDeps,
  tool: string,
  args: unknown,
  agentId: string,
  sessionId?: string,
  userId?: string,
  emitProgress?: ContainerTokenContext["emitProgress"],
  signal?: AbortSignal,
  identity?: RunIdentity,
): Promise<unknown> {
  signal?.throwIfAborted();
  const config = deps.getConfig();
  const agent = config.agents.find((candidate) => candidate.id === agentId);
  if (!agent) throw new Error(`Unknown agent: ${agentId}`);
  const extensionResult = await deps.executeExtensionTool(
    agent,
    tool,
    args,
    config,
    deps.getRuntime(),
    sessionId,
    userId,
    emitProgress ? (event) => { if (!signal?.aborted) emitProgress(event); } : undefined,
    signal,
    identity,
  );
  signal?.throwIfAborted();
  if (extensionResult.found) return extensionResult.result;
  throw new Error(`Unknown tool: ${tool}`);
}

export function createInternalTools(
  overrides: Partial<InternalToolsDeps> = {}
): Hono {
  const deps = { ...defaultDeps, ...overrides };
  const app = new Hono();

  app.get("/dashboards/:slug/html", async (c) => {
    const token = c.req.header("X-Agent-Token") ?? c.req.query("token");
    const context = token ? deps.getTokenContext(token) : undefined;
    if (!context) return c.json({ error: "Invalid agent token" }, 401);
    const config = deps.getConfig();
    const agent = config.agents.find(
      (candidate) => candidate.id === context.agentId
    );
    if (!agent || config.canvas?.enabled === false) return c.notFound();
    let slug: string;
    try {
      slug = normalizeDashboardSlug(c.req.param("slug"));
    } catch {
      return c.notFound();
    }
    try {
      const file = await openDashboardFile(agent, slug);
      let html: string;
      try {
        html = await file.readFile("utf8");
      } finally {
        await file.close();
      }
      const search = new URL(c.req.url).searchParams;
      const themeValue = search.get("theme");
      const theme =
        themeValue === "light" || themeValue === "dark" ? themeValue : null;
      search.delete("theme");
      search.delete("token");
      const params = Object.fromEntries(search.entries());
      const links = Object.fromEntries(
        (await listDashboardSlugs(agent)).map((target) => {
          const query = new URLSearchParams({ token: token! });
          if (theme) query.set("theme", theme);
          return [
            target,
            `/internal/dashboards/${encodeURIComponent(target)}/html?${query}`,
          ];
        })
      );
      html = await renderDashboardHtml(agent, html, {}, params, links, theme, {
        token: token!,
        ...(theme ? { theme } : {}),
      });
      c.header(
        "Content-Security-Policy",
        dashboardCsp(config, new URL(c.req.url).origin)
      );
      c.header("Cache-Control", "no-store");
      return c.html(html);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return c.notFound();
      throw error;
    }
  });

  app.post("/tools", async (c) => {
    const body = await c.req.json();
    const parsed = InternalToolRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.message }, 400);
    }

    const headerAgentId = c.req.header("X-Agent-Id");
    const headerAgentToken = c.req.header("X-Agent-Token");
    const context = deps.getTokenContext(parsed.data.agentToken);
    if (
      (headerAgentId !== undefined && headerAgentId !== context?.agentId) ||
      (headerAgentToken !== undefined && headerAgentToken !== parsed.data.agentToken) ||
      !context ||
      !requestIdentityMatches(parsed.data, context)
    ) {
      return c.json({ error: "Invalid agent token" }, 403);
    }

    if (
      parsed.data.sessionId === undefined &&
      !warnedMissingSessionIdAgents.has(context.agentId)
    ) {
      warnedMissingSessionIdAgents.add(context.agentId);
      logWarn(
        "[internal-tools] request missing sessionId — sandbox image is likely stale (agent-runner predates sessionId forwarding); rebuild yoplai-agent:latest",
        { tool: parsed.data.tool, agentId: context.agentId }
      );
    }

    const timeoutSeconds = typeof parsed.data.timeoutSeconds === "number" &&
      Number.isFinite(parsed.data.timeoutSeconds) && parsed.data.timeoutSeconds > 0
      ? parsed.data.timeoutSeconds : 300;
    const toolName = parsed.data.modelToolName ?? parsed.data.tool;
    const startedAt = Date.now();
    const timeoutController = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadlineAt = startedAt + timeoutSeconds * 1000;
    const armTimeout = () => {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) timeoutController.abort();
      else timeout = setTimeout(armTimeout, Math.min(remaining, 2_147_483_647));
    };
    armTimeout();
    const runSignal = context.abortController.signal;
    const signal = AbortSignal.any([runSignal, timeoutController.signal]);
    const legacyTools = context.legacyExtensionTools;
    const nativeSubagent = parsed.data.tool === "subagent";
    const environment = nativeSubagent && legacyTools
      ? new ContainerExecutionEnv(context.containerName, () => deps.launchSubagentEnvironment([
        "exec", "-i", "--workdir", "/workspace", context.containerName, "node", "/app/container/agent-runner/dist/env-server-main.js",
      ]))
      : undefined;
    const subagent: ExtensionAgentToolContext["subagent"] = nativeSubagent ? {
      sandboxed: Boolean(legacyTools || context.sandboxedScript),
      environment: environment ? async () => environment : undefined,
      parentTools: legacyTools && ((mode) => mode === "sync" ? createSubagentToolScope(
        () => legacyTools,
        (tool, args, call) => dispatchInternalTool(
          deps, tool.canonicalName, args, context.agentId, context.sessionId, context.userId,
          context.emitProgress, AbortSignal.any([signal, call.signal]), { ...context, toolCallId: call.toolCallId, expectedExtensionId: tool.extensionId },
        ),
      ) : undefined),
    } : undefined;
    let onAbort: () => void = () => {};
    try {
      signal.throwIfAborted();
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      const work = parsed.data.tool === "__register_file_output"
        ? (async () => {
            const event = ContainerFileOutputRequestSchema.parse({
              ...(parsed.data.args && typeof parsed.data.args === "object"
                ? parsed.data.args
                : {}),
              type: "file_output",
            });
            if (!context.registerFileOutput) {
              throw new Error("File registration is unavailable for this run");
            }
            const metadata = await context.registerFileOutput(event, signal);
            const { fileId, filename, mimeType, size } = metadata;
            await captureSendFile({ ...context, toolCallId: parsed.data.toolCallId, signal }, parsed.data.args,
              { fileId, filename, mimeType, size, ...(event.title === undefined ? {} : { title: event.title }) });
            return { registered: true, ...(metadata.project ? { project: metadata.project } : {}) };
          })()
        : parsed.data.tool === "skill_save"
        ? executeSkillSave(parsed.data.args, { userId: context.userId })
        : parsed.data.tool === "agent_update_instructions"
        ? executeAgentUpdateInstructions(parsed.data.args, { ...context, config: deps.getConfig() })
        : parsed.data.tool === "shared_update_system_file"
        ? executeSharedUpdateSystemFile(parsed.data.args, { ...context, config: deps.getConfig() })
        : projectTools.some((tool) => tool.name === parsed.data.tool)
        ? executeProjectTool(parsed.data.tool, parsed.data.args, context)
        : parsed.data.tool === "extract_document"
        ? extractDocument(deps, parsed.data.args, context, signal)
        : parsed.data.tool === "describe_image"
          ? describeContainerImage(deps, parsed.data.args, context, deps.getConfig(), signal)
        : parsed.data.tool === "generate_image"
        ? executeGenerateImage(parsed.data.args, deps.getConfig(), context.conversationFiles, signal, deps.generateImage)
        : dispatchInternalTool(
          deps,
          parsed.data.tool,
          parsed.data.args,
          context.agentId,
          context.sessionId,
          context.userId,
          context.emitProgress,
          signal,
          { ...context, toolCallId: parsed.data.toolCallId, ...(subagent && { subagent }) }
        );
      const result = await Promise.race([work, aborted]);
      signal.throwIfAborted();
      return c.json(result);
    } catch (error) {
      if (parsed.data.tool === "__register_file_output") {
        const args = parsed.data.args as { path?: unknown } | null;
        const fields = {
          agentId: context.agentId,
          sessionId: context.sessionId,
          runId: context.runId,
          path: args?.path,
        };
        if (isFileOutputRejectedError(error)) {
          logWarn("[container] file_output failed", {
            ...fields,
            message: error.message,
          });
        } else {
          logError("[container] file_output failed", error, fields);
        }
      }
      if (runSignal.aborted) return c.json({ error: "run cancelled" }, 409);
      if (timeoutController.signal.aborted) {
        const message = `tool ${toolName} timed out after ${timeoutSeconds}s`;
        logWarn("[internal-tools] tool timed out", {
          agentId: context.agentId,
          runId: context.runId,
          toolCallId: parsed.data.toolCallId,
          tool: toolName,
          elapsed: Date.now() - startedAt,
        });
        return c.json({ error: message }, 504);
      }
      const message =
        error instanceof Error ? error.message : "Tool execution failed";
      if (message.startsWith("Unknown tool: ")) {
        return c.json({ error: message }, 400);
      }
      const status = (error as { status?: unknown } | null)?.status;
      if (parsed.data.tool !== "__register_file_output") {
        const fields = { tool: parsed.data.tool, agentId: context.agentId };
        // Validation is caller-caused only when its producer explicitly marks it.
        const code = (error as { code?: unknown } | null)?.code;
        const invalidInput = code === "invalid_input" || code === -32602;
        if (invalidInput || (typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 499)) {
          logWarn("[internal-tools] tool execution failed", {
            ...fields,
            status,
            endpoint: (error as { endpoint?: unknown } | null)?.endpoint,
            message,
          });
        } else {
          logError("[internal-tools] tool execution failed", error, fields);
        }
      }
      // Pass through upstream HTTP errors (e.g. Google 404) instead of masking them as 500.
      const httpStatus =
        typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599
          ? (status as ContentfulStatusCode)
          : 500;
      return c.json({ error: message }, httpStatus);
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
      await environment?.cleanup();
    }
  });

  app.post("/oauth-token", async (c) => {
    const body = await c.req.json();
    const parsed = OAuthTokenRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.message }, 400);
    }

    const headerAgentId = c.req.header("X-Agent-Id");
    const headerAgentToken = c.req.header("X-Agent-Token");
    const context = deps.getTokenContext(parsed.data.agentToken);
    if (
      (headerAgentId !== undefined && headerAgentId !== context?.agentId) ||
      (headerAgentToken !== undefined && headerAgentToken !== parsed.data.agentToken) ||
      !context ||
      !requestIdentityMatches(parsed.data, context)
    ) {
      return c.json({ error: "Invalid agent token" }, 403);
    }

    let result: OAuthTokenLookup;
    try {
      result = await deps.resolveOAuthToken(
        parsed.data.provider,
        context.oauthProviders ?? []
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "OAuth token renewal failed";
      logError("[internal-tools] oauth token renewal failed", error, {
        agentId: context.agentId,
        provider: parsed.data.provider,
      });
      return c.json({ error: message }, 502);
    }
    if (result.status === "forbidden") {
      return c.json({ error: "Provider is not available for OAuth renewal" }, 403);
    }
    if (result.status === "not_found") {
      return c.json({ error: "No stored OAuth credential for provider" }, 404);
    }
    return c.json({
      accessToken: result.accessToken,
      expiresAt: result.expiresAt,
    });
  });

  return app;
}

export const internalTools = createInternalTools();
