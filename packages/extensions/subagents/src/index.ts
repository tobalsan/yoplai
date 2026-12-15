import { Hono, type Context } from "hono";
import { z } from "zod";
import type {
  ActiveWorkItem,
  AgentConfig,
  Extension,
  ExtensionAgentTool,
  ExtensionAgentToolContext,
  ExtensionContext,
  GatewayConfig,
  OrchestratorSource,
  SubagentModelInfo,
  SubagentReportInput,
  SubagentRuntimeProfile,
} from "@yoplai/shared";
import { isPiSdk, SubagentsExtensionConfigSchema, SubagentRunStatusSchema } from "@yoplai/shared";
import {
  archiveSubagent,
  getSubagentLogs as getProjectSubagentLogs,
  interruptSubagent as interruptProjectSubagent,
  killSubagent as killProjectSubagent,
  listAllSubagents,
  spawnProjectSubagent,
} from "@yoplai/extension-projects";
import {
  runtimeProfiles,
} from "@yoplai/extension-projects/profiles/resolver";
import {
  deleteSubagentRun,
  awaitSubagentResult,
  PI_TOOL_ONLY,
  SUPPORTED_SUBAGENT_CLIS,
  getLiveSubagentRunsByCwd,
  getSubagentLogs,
  getSubagentToolLogs,
  getSubagentRun,
  isSupportedSubagentCli,
  listSubagentRuns,
  parseSubagentParent,
  resumeSubagentRun,
  setSubagentArchived,
  startSubagentRun,
  interruptSubagentRun,
  SubagentReportOwnerError,
} from "./runtime.js";

let extensionContext: ExtensionContext | null = null;
const registeredApps = new WeakSet<object>();

function getContext(): ExtensionContext {
  if (!extensionContext) throw new Error("Subagents extension not started");
  return extensionContext;
}

function runtimeOptions() {
  const ctx = getContext();
  return {
    dataDir: ctx.getDataDir(),
    maxActiveRuns: ctx.getConfig().extensions?.subagents?.maxActiveRuns,
    preparePiSubagent: ctx.preparePiSubagent,
    report: ctx.submitSubagentReport && (async (input: SubagentReportInput) => {
      const result = await ctx.submitSubagentReport?.(input);
      if (result?.status === "not_durable") {
        ctx.logger.warn(`[subagents] no Durable destination for report ${input.requestId}`);
      }
    }),
    logger: ctx.logger,
    setActiveWork: (items: ActiveWorkItem[]) =>
      ctx.setActiveWork?.("subagents", items),
    emit: (event: Parameters<ExtensionContext["emit"]>[1]) => {
      ctx.emit("subagent.changed", event);
    },
  };
}

function profiles(config = getContext().getConfig()): SubagentRuntimeProfile[] {
  const sdkProfiles = config.extensions?.subagents?.profiles?.filter((profile) => profile.runtime === "pi-sdk") ?? [];
  return [...sdkProfiles, ...runtimeProfiles(config)];
}

function visibleProfiles(config: GatewayConfig | undefined, sandboxed: boolean | undefined) {
  return (config ? profiles(config) : []).filter((profile) => !sandboxed || profile.runtime === "pi-sdk");
}

function profileLines(config: GatewayConfig | undefined, sandboxed: boolean | undefined): string[] {
  return visibleProfiles(config, sandboxed).map((profile) => {
    const target = profile.runtime === "pi-sdk"
      ? `pi-sdk · ${profile.provider}/${profile.model}`
      : `${profile.cli} · ${profile.model ?? "CLI default"}`;
    return `- Profile ${profile.name} (${target})${profile.description ? ` — ${profile.description}` : ""}`;
  });
}

async function generatedTargets(agentId: string, config?: GatewayConfig): Promise<string[] | undefined> {
  if (config?.extensions?.subagents?.builtinModels === false) return;
  const ctx = extensionContext;
  if (!ctx?.listPiSubagentModels) return;
  try {
    const models = await ctx.listPiSubagentModels({ agentId });
    return models.flatMap(({ provider, model, tier }) => tier
      ? [`- Model provider \`${provider}\`, model \`${model}\` (${tier === "fast,strong" ? "fast, strong" : tier})`]
      : []);
  } catch {
    ctx.logger.warn("[subagents] Could not list gateway models");
  }
}

function profileNames(): string[] {
  return profiles().map((profile) => profile.name);
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

const reportBackSchema = z.object({
  agentId: z.string().trim().min(1),
  owner: z.string().trim().min(1),
  target: z.string().regex(/^(?:main|thread:\S+)$/),
  instruction: z.string().optional(),
});

function authenticatedOwner(c: Context): string {
  const auth = c.get("multiUserAuthContext") as { session: { userId: string } } | undefined;
  return auth?.session.userId ?? "local";
}

function httpRun(c: Context, agentId?: string) {
  return getSubagentRun(runtimeOptions(), c.req.param("runId") ?? "", { owner: authenticatedOwner(c), agentId });
}

function readReportBack(value: unknown, authenticatedUser: string) {
  if (value === undefined) return undefined;
  const parsed = reportBackSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error('reportBack requires a Durable Main or private thread origin with agentId, owner, and target ("main" or "thread:<id>"), and an optional text instruction.');
  }
  const { agentId, owner, target, instruction } = parsed.data;
  if (owner !== authenticatedUser) {
    throw new SubagentReportOwnerError("Report owner must match the authenticated user.");
  }
  return { agentId, owner, target: target === "main" ? "main" as const : { threadId: target.slice(7) }, instruction };
}

function readParent(value: unknown): ReturnType<typeof parseSubagentParent> {
  if (!value) return undefined;
  if (typeof value === "string") return parseSubagentParent(value);
  if (typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.type !== "string" || typeof record.id !== "string") {
    return undefined;
  }
  return { type: record.type, id: record.id };
}

function statusFromQuery(value: string | undefined) {
  const parsed = SubagentRunStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function sourceFromQuery(
  value: string | undefined
): OrchestratorSource | "all" {
  if (value === "manual" || value === "orchestrator") return value;
  return "all";
}

function projectRunId(projectId: string, slug: string): string {
  return `${projectId}:${slug}`;
}

function parseProjectRunId(runId: string):
  | { projectId: string; slug: string }
  | undefined {
  const match = runId.match(/^(PRO-\d+):(.+)$/);
  if (!match?.[1] || !match[2]) return undefined;
  return { projectId: match[1], slug: match[2] };
}

function mapProjectStatus(status: string) {
  if (status === "running") return "running";
  if (status === "error") return "error";
  return "done";
}

function registerSubagentRoutes(app: Hono): void {
  if (registeredApps.has(app)) return;
  registeredApps.add(app);

  app.get("/agents/:id/subagents", async (c) => {
    const conversation = c.req.query("conversation");
    if (conversation !== "main" && !/^thread:\S+$/.test(conversation ?? "")) {
      return c.json({ error: "Invalid subagent conversation" }, 400);
    }
    const sessionId = conversation === "main" ? "durable-main" : conversation;
    const items = await listSubagentRuns(runtimeOptions(), {
      scope: { owner: authenticatedOwner(c), agentId: c.req.param("id") },
      includeArchived: true,
      sessionId,
    });
    return c.json({ items });
  });

  app.get("/agents/:id/subagents/:runId/logs", async (c) => {
    const run = await httpRun(c, c.req.param("id"));
    if (!run) return c.json({ error: "Subagent not found" }, 404);
    const since = Number(c.req.query("since") ?? "0");
    if (!Number.isSafeInteger(since) || since < 0) return c.json({ error: "Invalid since cursor" }, 400);
    const running = run.status === "starting" || run.status === "running";
    return c.json(await getSubagentLogs(runtimeOptions(), run.id, since, running));
  });

  app.post("/agents/:id/subagents/:runId/interrupt", async (c) => {
    const run = await httpRun(c, c.req.param("id"));
    if (!run) return c.json({ error: "Subagent not found" }, 404);
    try {
      return c.json(await interruptSubagentRun(runtimeOptions(), run.id, run.startedAt));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, message.startsWith("Subagent not found") ? 404 : 400);
    }
  });

  app.get("/subagents", async (c) => {
    const parent = parseSubagentParent(c.req.query("parent"));
    const status = statusFromQuery(c.req.query("status"));
    const statusQuery = c.req.query("status");
    const source = sourceFromQuery(c.req.query("source"));
    const projectId = readOptionalString(c.req.query("projectId"));
    const sliceId = readOptionalString(c.req.query("sliceId"));
    const includeArchived = ["1", "true"].includes(
      c.req.query("includeArchived") ?? ""
    );
    const cwd = readOptionalString(c.req.query("cwd"));
    const runtimeItems = await listSubagentRuns(runtimeOptions(), {
      scope: { owner: authenticatedOwner(c) },
      parent,
      status,
      includeArchived,
      cwd,
      projectId,
      sliceId,
    });
    if (parent || cwd || includeArchived) {
      if (!projectId && !sliceId) return c.json({ items: runtimeItems });
    }
    const projectItems = (
      await listAllSubagents(getContext().getConfig(), {
        projectId,
        sliceId,
        status: statusQuery,
        includeArchived,
        cwd,
      })
    )
      .filter((item) => source === "all" || item.source === source)
      .map((item) => ({
        ...item,
        id: projectRunId(item.projectId ?? "", item.slug),
        label: item.name ?? item.slug,
        status: mapProjectStatus(item.status),
        startedAt: item.runStartedAt,
      }));
    const items =
      source === "orchestrator"
        ? projectItems
        : [...runtimeItems, ...projectItems];
    return c.json({ items });
  });

  app.post("/subagents", async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    const profileName = readOptionalString(body.profile);
    const profile = profileName ? profiles().find(({ name }) => name === profileName) : undefined;
    if (profile?.runtime === "pi-sdk") return c.json({ error: PI_TOOL_ONLY }, 400);
    if (profileName && !profile) {
      const available = profileNames();
      return c.json(
        {
          error: `Unknown subagent profile: ${profileName}${
            available.length
              ? `. Available profiles: ${available.join(", ")}`
              : ""
          }`,
        },
        400
      );
    }
    const cli = readOptionalString(body.cli) ?? profile?.cli;
    const cwd = readOptionalString(body.cwd);
    const prompt = readOptionalString(body.prompt);
    const label = readOptionalString(body.label) ?? profile?.labelPrefix;
    const model = readOptionalString(body.model) ?? profile?.model;
    const reasoningEffort =
      readOptionalString(body.reasoningEffort) ??
      profile?.reasoningEffort ??
      profile?.reasoning ??
      profile?.thinking;
    const parent = readParent(body.parent);
    const projectId = readOptionalString(body.projectId);
    const sliceId = readOptionalString(body.sliceId);

    if (!cli || !isSupportedSubagentCli(cli)) {
      return c.json({ error: `cli must be one of: ${SUPPORTED_SUBAGENT_CLIS.join(", ")}` }, 400);
    }
    if (!cwd || !prompt || !label) {
      return c.json({ error: "cwd, prompt, and label are required" }, 400);
    }

    try {
      const run = await startSubagentRun(runtimeOptions(), {
        cli,
        cwd,
        prompt,
        label,
        parent,
        projectId,
        sliceId,
        model,
        reasoningEffort,
        owner: authenticatedOwner(c),
        agentId: readOptionalString(body.agentId),
        reportBack: readReportBack(body.reportBack, authenticatedOwner(c)),
      });
      return c.json(run, 201);
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : String(error) },
        error instanceof SubagentReportOwnerError ? 403 : 400
      );
    }
  });

  app.get("/subagents/:runId", async (c) => {
    const run = await httpRun(c);
    if (!run) return c.json({ error: "Subagent not found" }, 404);
    return c.json(run);
  });

  app.post("/subagents/:runId/resume", async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    const prompt = readOptionalString(body.prompt);
    if (!prompt) return c.json({ error: "prompt is required" }, 400);
    try {
      const projectRun = parseProjectRunId(c.req.param("runId"));
      if (projectRun) {
        const config = getContext().getConfig();
        const existing = (await listAllSubagents(config)).find(
          (item) =>
            item.projectId === projectRun.projectId &&
            item.slug === projectRun.slug
        );
        if (!existing?.cli) {
          return c.json(
            { error: `Subagent not found: ${projectRun.slug}` },
            404
          );
        }
        const result = await spawnProjectSubagent(config, projectRun.projectId, {
          slug: projectRun.slug,
          cli: existing.cli,
          prompt,
          mode: existing.runMode,
          resume: true,
        });
        if (!result.ok) return c.json({ error: result.error }, result.status);
        return c.json(result.data, result.status);
      }
      const existing = await httpRun(c);
      if (!existing) return c.json({ error: "Subagent not found" }, 404);
      if (existing.runtime === "pi-sdk") return c.json({ error: PI_TOOL_ONLY }, 400);
      const owner = authenticatedOwner(c);
      const run = await resumeSubagentRun(
        runtimeOptions(),
        c.req.param("runId"),
        {
          prompt,
          owner,
          reportBack: readReportBack(body.reportBack, owner),
          enableReportBack: body.enableReportBack === true,
        }
      );
      return c.json(run);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = error instanceof SubagentReportOwnerError ? 403 : message.startsWith("Subagent not found") ? 404 : 400;
      return c.json({ error: message }, status);
    }
  });

  app.post("/subagents/:runId/interrupt", async (c) => {
    try {
      const projectRun = parseProjectRunId(c.req.param("runId"));
      if (projectRun) {
        const result = await interruptProjectSubagent(
          getContext().getConfig(),
          projectRun.projectId,
          projectRun.slug
        );
        if (!result.ok) return c.json({ error: result.error }, 400);
        return c.json(result.data);
      }
      if (!await httpRun(c)) return c.json({ error: "Subagent not found" }, 404);
      const run = await interruptSubagentRun(
        runtimeOptions(),
        c.req.param("runId")
      );
      return c.json(run);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message.startsWith("Subagent not found") ? 404 : 400;
      return c.json({ error: message }, status);
    }
  });

  app.post("/subagents/:runId/archive", async (c) => {
    try {
      const projectRun = parseProjectRunId(c.req.param("runId"));
      if (projectRun) {
        const result = await archiveSubagent(
          getContext().getConfig(),
          projectRun.projectId,
          projectRun.slug
        );
        if (!result.ok) return c.json({ error: result.error }, 400);
        return c.json(result.data);
      }
      if (!await httpRun(c)) return c.json({ error: "Subagent not found" }, 404);
      const run = await setSubagentArchived(
        runtimeOptions(),
        c.req.param("runId"),
        true
      );
      return c.json(run);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message.startsWith("Subagent not found") ? 404 : 400;
      return c.json({ error: message }, status);
    }
  });

  app.post("/subagents/:runId/unarchive", async (c) => {
    try {
      if (!await httpRun(c)) return c.json({ error: "Subagent not found" }, 404);
      const run = await setSubagentArchived(
        runtimeOptions(),
        c.req.param("runId"),
        false
      );
      return c.json(run);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message.startsWith("Subagent not found") ? 404 : 400;
      return c.json({ error: message }, status);
    }
  });

  app.delete("/subagents/:runId", async (c) => {
    try {
      const projectRun = parseProjectRunId(c.req.param("runId"));
      if (projectRun) {
        const result = await killProjectSubagent(
          getContext().getConfig(),
          projectRun.projectId,
          projectRun.slug
        );
        if (!result.ok) return c.json({ error: result.error }, 400);
        return c.json({ ok: true });
      }
      if (!await httpRun(c)) return c.json({ error: "Subagent not found" }, 404);
      await deleteSubagentRun(runtimeOptions(), c.req.param("runId"));
      return c.json({ ok: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message.startsWith("Subagent not found") ? 404 : 400;
      return c.json({ error: message }, status);
    }
  });

  app.get("/subagents/:runId/logs", async (c) => {
    const since = Number(c.req.query("since") ?? "0");
    if (!Number.isFinite(since) || since < 0) {
      return c.json({ error: "Invalid since cursor" }, 400);
    }
    const projectRun = parseProjectRunId(c.req.param("runId"));
    if (projectRun) {
      const result = await getProjectSubagentLogs(
        getContext().getConfig(),
        projectRun.projectId,
        projectRun.slug,
        since
      );
      if (!result.ok) return c.json({ error: result.error }, 404);
      return c.json(result.data);
    }
    const run = await httpRun(c);
    if (!run) return c.json({ error: "Subagent not found" }, 404);
    const logs = await getSubagentLogs(
      runtimeOptions(),
      c.req.param("runId"),
      since
    );
    return c.json(logs);
  });
}

function offersSubagent(agent: AgentConfig, config?: GatewayConfig) {
  const subagents = config?.extensions?.subagents;
  return agent.extensions?.subagents?.enabled !== false &&
    subagents?.enabled !== false && (!config?.extensions?.multiUser?.enabled || Boolean(subagents));
}

const nonempty = z.string().trim().min(1);
const modeSchema = z.enum(["sync", "async"]).default("sync");
const startRequest = z.object({
  action: z.literal("start"),
  label: nonempty,
  prompt: nonempty,
  cwd: nonempty.optional(),
  mode: modeSchema,
  inheritTools: z.boolean().optional(),
  reportInstruction: z.string().optional(),
});
const resumeRequest = z.object({
  action: z.literal("resume"),
  runId: nonempty,
  prompt: nonempty,
  mode: modeSchema,
  inheritTools: z.boolean().optional(),
}).strict();
const modelsRequest = z.object({
  action: z.literal("models"),
  provider: z.string().optional(),
  query: z.string().optional(),
}).strict();

async function listModels(agentId: string, request: z.infer<typeof modelsRequest>) {
  const ctx = extensionContext;
  if (!ctx?.listPiSubagentModels) throw new Error("Model listing is unavailable on this gateway.");
  let models: SubagentModelInfo[];
  try {
    models = await ctx.listPiSubagentModels({ agentId });
  } catch {
    ctx.logger.warn("[subagents] Could not list gateway models");
    throw new Error("Model listing is unavailable on this gateway.");
  }
  const query = request.query?.toLowerCase();
  const items: Omit<SubagentModelInfo, "tier">[] = [];
  let size = 2; // JSON array brackets
  for (const { provider, model, name, contextWindow, image, reasoning, free } of models) {
    if (request.provider !== undefined && provider !== request.provider) continue;
    if (query && !model.toLowerCase().includes(query) && !name.toLowerCase().includes(query)) continue;
    const item = { provider, model, name, contextWindow, image, reasoning, free };
    size += JSON.stringify(item).length + (items.length ? 1 : 0);
    if (size > 8000) {
      return { items, truncated: true, note: "Narrow the results with provider or query." };
    }
    items.push(item);
  }
  return { items };
}

const requestSchema = z.union([
  modelsRequest,
  startRequest.extend({ profile: nonempty }).strict(),
  startRequest.extend({ provider: nonempty, model: nonempty, reasoningEffort: nonempty.optional() }).strict(),
  resumeRequest,
  z.object({ action: z.enum(["status", "stop"]), runId: nonempty }).strict(),
  z.object({
    action: z.literal("logs"), runId: nonempty,
    since: z.union([z.number().int().nonnegative(), z.string().regex(/^\d+:\d+$/)]).default(0),
  }).strict(),
  z.object({ action: z.literal("list"), status: SubagentRunStatusSchema.optional() }).strict(),
]);

function reportDestination(context: ExtensionAgentToolContext, instruction?: string) {
  const ref = context.run?.reportConversationRef;
  const main = ref === "main";
  const threadId = ref?.match(/^thread:(\S+)$/)?.[1];
  if ((!main && !threadId) || context.run?.background || context.actorKind === "service") {
    throw new Error('async mode is only available in Web Durable Main and private threads; call again with mode "sync"');
  }
  return {
    agentId: context.agent.id, owner: context.userId ?? "local",
    target: threadId ? { threadId } : "main" as const, instruction,
  };
}

const subagentTool: ExtensionAgentTool = {
  name: "subagent",
  description: "Start or resume a subagent with a prompt, or inspect and stop its runs. Start requires a label and either a profile or a provider and model. Resume, status, logs, and stop require a runId. Logs accept a since cursor from the previous result. List optionally filters by status. Use models to find gateway targets by provider or query.",
  core: true,
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["start", "resume", "status", "logs", "stop", "list", "models"] },
      runId: { type: "string" },
      label: { type: "string" },
      profile: { type: "string" },
      provider: { type: "string" },
      model: { type: "string" },
      query: { type: "string" },
      reasoningEffort: { type: "string" },
      prompt: { type: "string" },
      cwd: { type: "string" },
      mode: { type: "string", enum: ["sync", "async"] },
      reportInstruction: { type: "string" },
      inheritTools: { type: "boolean", default: false },
      since: { type: ["integer", "string"] },
      status: { type: "string", enum: ["starting", "running", "done", "error", "interrupted"] },
    },
    required: ["action"],
    additionalProperties: false,
    oneOf: [
      { properties: { action: { const: "start" } }, required: ["label", "prompt", "profile"] },
      { properties: { action: { const: "start" } }, required: ["label", "prompt", "provider", "model"] },
      { properties: { action: { const: "resume" } }, required: ["runId", "prompt"] },
      { properties: { action: { enum: ["status", "logs", "stop"] } }, required: ["runId"] },
      { properties: { action: { const: "list" } } },
      { properties: { action: { const: "models" } } },
    ],
  },
  async execute(args, context) {
    try {
      return await executeSubagent(args, context);
    } catch (error) {
      if (context.signal?.aborted) throw error;
      return { isError: true, error: error instanceof Error ? error.message : String(error) };
    }
  },
};

async function executeSubagent(args: unknown, context: ExtensionAgentToolContext) {
  if (!offersSubagent(context.agent, context.config)) throw new Error("Subagent tool is unavailable.");
  const request = requestSchema.parse(args);
  context.signal?.throwIfAborted();
  if (request.action === "models") {
    if (context.config.extensions?.subagents?.builtinModels === false) {
      throw new Error("Model listing is turned off on this gateway; use a configured profile.");
    }
    return listModels(context.agent.id, request);
  }
  const options = { ...runtimeOptions(), workspace: context.subagent, signal: "mode" in request && request.mode === "sync" ? context.signal : undefined };
  const sessionId = context.sessionId ?? "legacy";
  const owner = context.config.extensions?.multiUser?.enabled
    ? context.userId ?? `service:${sessionId}`
    : "local";
  const scope = { owner, agentId: context.agent.id };
  if (request.action === "list") {
    const runs = await listSubagentRuns(options, { scope, status: request.status });
    return { items: runs.map(({ id, label, runtime, cli, provider, model, status, startedAt, finishedAt }) =>
      ({ id, label, runtime, cli, provider, model, status, startedAt, finishedAt })) };
  }
  if (request.action !== "start" && request.action !== "resume") {
    const run = await getSubagentRun(options, request.runId, scope);
    if (!run) throw new Error("Subagent not found");
    if (request.action === "logs") return getSubagentToolLogs(options, run, request.since);
    return request.action === "stop" ? interruptSubagentRun(options, run.id) : run;
  }
  if (request.action === "start" && request.reportInstruction !== undefined && request.mode !== "async") {
    throw new Error("reportInstruction requires async mode.");
  }
  const reportBack = request.mode === "async"
    ? reportDestination(context, request.action === "start" ? request.reportInstruction : undefined)
    : undefined;
  const native = { agentId: context.agent.id, mode: request.mode, sessionId, toolCallId: context.toolCallId };
  const sandboxed = context.subagent?.sandboxed === true;
  function parentTools() {
    if (!("inheritTools" in request) || !request.inheritTools) return;
    const tools = context.subagent?.parentTools?.(request.mode);
    if (!tools) throw new Error("Parent extension tools are unavailable for this call.");
    return tools;
  }
  if (request.action === "resume") {
    if (sandboxed || request.inheritTools) {
      const existing = await getSubagentRun(options, request.runId, scope);
      if (existing?.cli && sandboxed) {
        throw new Error(`Run ${request.runId} runs a host CLI and cannot be resumed by sandboxed agents. Start a new run with a Pi-SDK profile or a provider/model.`);
      }
      if (existing?.cli) throw new Error("inheritTools works with Pi-SDK targets only.");
    }
    const run = await resumeSubagentRun({ ...options, parentTools: parentTools() }, request.runId, { owner, native, reportBack, prompt: request.prompt });
    return request.mode === "async" ? { runId: run.id, label: run.label, status: run.status }
      : awaitSubagentResult(options, run, context.signal);
  }
  const profileName = "profile" in request ? request.profile : undefined;
  const profile: SubagentRuntimeProfile | undefined = "provider" in request
    ? { name: request.label, runtime: "pi-sdk", provider: request.provider, model: request.model, reasoningEffort: request.reasoningEffort }
    : profiles(context.config).find(({ name }) => name === profileName);
  if (!profile) {
    const names = visibleProfiles(context.config, sandboxed).map(({ name }) => name);
    const message = `Unknown subagent profile: ${profileName}.`;
    if (names.length) throw new Error(`${message} Available profiles: ${names.join(", ")}`);
    const models = await generatedTargets(context.agent.id, context.config);
    throw new Error([`${message} No profiles are configured.`, ...(models ?? [])].join("\n"));
  }
  if (sandboxed && profile.runtime !== "pi-sdk") {
    throw new Error(`Profile ${profileName} runs a host CLI and is not available to sandboxed agents. Use a Pi-SDK profile or a provider/model.`);
  }
  if (sandboxed && request.cwd !== undefined) throw new Error("Sandboxed subagents work in /workspace and do not accept cwd.");
  if (request.inheritTools && profile.runtime !== "pi-sdk") throw new Error("inheritTools works with Pi-SDK targets only.");
  const target = profile.runtime === "pi-sdk"
    ? { runtime: "pi-sdk" as const, provider: profile.provider, model: profile.model, reasoningEffort: profile.reasoningEffort ?? profile.thinking }
    : { cli: profile.cli, model: profile.model, reasoningEffort: profile.reasoningEffort ?? profile.reasoning ?? profile.thinking };
  const agent = context.agent;
  const cwd = request.cwd ?? getContext().resolveWorkspaceDir(!sandboxed && agent.workspaceDir ? { ...agent, workspace: agent.workspaceDir } : agent);
  const run = await startSubagentRun({ ...options, parentTools: parentTools() }, {
    ...target,
    label: request.label,
    profile: profileName,
    prompt: request.prompt,
    cwd,
    ...native,
    owner,
    reportBack,
  }).catch(async (error: unknown) => {
    if (!("provider" in request) || context.signal?.aborted || !(error instanceof Error) ||
      !error.message.startsWith("Model not found: ")) throw error;
    const targets = [
      ...profileLines(context.config, sandboxed),
      ...(await generatedTargets(agent.id, context.config) ?? []),
    ];
    throw new Error([error.message, "Valid targets:", ...(targets.length ? targets : ["None listed."])].join("\n"));
  });
  if (request.mode === "async") return { runId: run.id, label: run.label, status: run.status };
  return awaitSubagentResult(options, run, context.signal);
}

const subagentsExtension: Extension = {
  id: "subagents",
  displayName: "Subagents",
  factory: true,
  description: "Delegate work to CLI or Pi SDK subagents.",
  dependencies: [],
  configSchema: SubagentsExtensionConfigSchema,
  routePrefixes: [
    "/api/subagents",
    "/api/agents/:id/subagents",
    "/api/agents/:id/subagents/:runId/logs",
    "/api/agents/:id/subagents/:runId/interrupt",
  ],
  validateConfig(raw) {
    const result = SubagentsExtensionConfigSchema.safeParse(raw);
    return {
      valid: result.success,
      errors: result.success
        ? []
        : result.error.issues.map((issue) => issue.message),
    };
  },
  registerRoutes(app) {
    registerSubagentRoutes(app);
  },
  getAgentTools(agent, context) {
    return offersSubagent(agent, context?.config) ? [subagentTool] : [];
  },
  async getSystemPromptContributions(agent, context) {
    const config = context?.config ?? extensionContext?.getConfig();
    if (!offersSubagent(agent, config)) return;
    const models = await generatedTargets(agent.id, config);
    return [
      "Subagent tool",
      "- Call `subagent` with action `start`, a unique label and a prompt, plus a configured profile or a gateway provider and model.",
      ...(isPiSdk(agent.sdk)
        ? (agent.model.provider ? [`- Your current model is ${agent.model.provider}/${agent.model.model}.`] : [])
        : ["- Ad-hoc `provider`/`model` targets run on gateway models with gateway credentials, not your CLI runtime or login. Use a profile or a listed model."]),
      "- Use `status`, `logs`, `resume` or `stop` with the run ID. Use `list` to see your runs.",
      "- Sync is the default and returns the answer. You can start several sync calls in parallel.",
      ...(!isPiSdk(agent.sdk) ? ["- CLI runtimes can time out tool calls. Keep sync work short and use async when the conversation supports report-back."] : []),
      "- Async reports back only in Durable Main and private threads.",
      "- Pi SDK subagents have workspace tools by default. Set `inheritTools: true` only when the subagent needs connectors or user accounts (Drive, Slack, Notion, MCP). Inherited tools use your current conversation's access.",
      ...(agent.sandbox?.enabled ? ["- For sync runs longer than 5 minutes, pass `timeout` in seconds when the tool offers it."] : []),
      ...profileLines(config, agent.sandbox?.enabled),
      ...(models ?? []),
      ...(models !== undefined ? ["- Use action `models` to see more models."] : []),
    ].join("\n");
  },
  async start(ctx) {
    extensionContext = ctx;
    console.log("[subagents] extension started");
  },
  async stop() {
    extensionContext = null;
    console.log("[subagents] extension stopped");
  },
  capabilities() {
    return ["subagents"];
  },
};

export {
  getLiveSubagentRunsByCwd,
  listSubagentRuns,
  getSubagentRun,
  interruptSubagentRun,
  subagentsExtension,
};
