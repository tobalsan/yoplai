import path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { claimAgentToolName, type ExtensionContext, type PreparePiSubagent, type SubagentModelInfo } from "@mage/shared";
import { CONFIG_DIR, getAgent, loadConfig } from "../../config/index.js";
import { cliRuntimeById } from "../../desktop/cli-runtimes.js";
import { createModelAuth, credentialedModels } from "../../desktop/model-auth.js";
import { defaultModel, freeModel, strongModels } from "../../desktop/model-picker.js";
import { gatewayToolResult } from "../../durable/tool-definition.js";
import { durableExtensionEnv, durableShellEnv } from "../../durable/env.js";
import { sandboxSubagentTools } from "./subagent-workspace.js";
import { repairOrphanedToolCalls } from "./session-repair.js";

const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

export const listPiSubagentModels: NonNullable<ExtensionContext["listPiSubagentModels"]> = async ({ agentId }) => {
  const agent = getAgent(agentId);
  if (!agent) throw new Error(`Unknown agent: ${agentId}`);
  return credentialedPiSubagentModels(durableExtensionEnv(agent, loadConfig()));
};

export async function credentialedPiSubagentModels(env?: Record<string, string>) {
  const { runtime } = await createModelAuth();
  const groups = await credentialedModels(runtime, { env });
  const catalogs = new Map<string, Map<string, Model<Api>>>();
  for (const { provider, models } of groups) {
    const catalog = catalogs.get(provider) ?? new Map<string, Model<Api>>();
    for (const model of models) {
      if (!catalog.has(model.id)) catalog.set(model.id, model);
    }
    catalogs.set(provider, catalog);
  }

  return Array.from(catalogs, ([provider, catalog]) => {
    const models = [...catalog.values()];
    const fast = defaultModel(models)?.id;
    const strong = strongModels.get(provider);
    return models.map((model): SubagentModelInfo => {
      const tier = model.id === fast ? (model.id === strong ? "fast,strong" : "fast")
        : model.id === strong ? "strong" : undefined;
      return {
        provider, model: model.id, name: model.name, contextWindow: model.contextWindow,
        image: model.input.includes("image"), reasoning: model.reasoning, free: freeModel(model), tier,
      };
    });
  }).flat();
}

export const preparePiSubagent: PreparePiSubagent = async ({ agentId, provider, model: modelId, reasoningEffort, signal, workspace, parentTools }) => {
  const agent = getAgent(agentId);
  if (!agent) throw new Error(`Unknown agent: ${agentId}`);
  const sandboxEnvironment = workspace?.sandboxed ? workspace.environment : undefined;
  if (workspace?.sandboxed && !sandboxEnvironment) throw new Error("Sandbox container is unavailable.");
  const primary = agent.model.provider === provider && agent.model.model === modelId;
  const { runtime, requireModelAuth } = await createModelAuth({
    refreshOnCreate: false,
    env: durableExtensionEnv(agent, loadConfig()),
    primaryProvider: provider,
    primarySource: primary ? agent.model.source : undefined,
    primaryModel: modelId,
    mode: primary && agent.auth?.mode !== "proxy" ? agent.auth?.mode : undefined,
  });
  const model = runtime.getModel(provider, modelId);
  if (!model) {
    const hint = !runtime.getProvider(provider) && cliRuntimeById(provider)
      ? `. ${provider} is a CLI runtime, not a gateway provider.`
      : "";
    throw new Error(`Model not found: ${provider}/${modelId}${hint}`);
  }
  await requireModelAuth(model, signal);
  const thinkingLevel = thinkingLevels.find((level) => level === reasoningEffort);
  if (reasoningEffort && !thinkingLevel) throw new Error(`Unknown reasoning effort: ${reasoningEffort}`);

  const inherited = parentTools ? { scope: parentTools, tools: await parentTools.list() } : undefined;
  return async ({ cwd, sessionFile, prompt, signal, onEvent }) => {
    const {
      createAgentSession, createBashToolDefinition, defineTool, DefaultResourceLoader, SessionManager, SettingsManager,
    } = await import("@earendil-works/pi-coding-agent");
    const settingsManager = SettingsManager.inMemory();
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir: CONFIG_DIR, settingsManager,
      appendSystemPrompt: ["Between major steps, write one short sentence on what you found or are checking next."],
      noExtensions: true, disabledBuiltinExtensions: ["mcp"],
      noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    });
    await resourceLoader.reload();
    signal.throwIfAborted();
    const names = new Set(["read", "bash", "edit", "write"]);
    const customTools = sandboxEnvironment ? sandboxSubagentTools(sandboxEnvironment, signal) : [defineTool(createBashToolDefinition(cwd, {
      spawnHook: (context) => {
        const env = { ...context.env, ...durableShellEnv(agent, loadConfig()) };
        for (const key of Object.keys(env)) {
          if (key.startsWith("MAGE_CONVERSATION_") || key.startsWith("YOPLAI_CONVERSATION_")) delete env[key];
        }
        return { ...context, env };
      },
    }))];
    const extensionTools = inherited?.tools.map((tool) => defineTool({
      name: claimAgentToolName(tool.name, names),
      label: tool.name,
      description: tool.description,
      parameters: tool.parameters as ToolDefinition["parameters"],
      ...(tool.outputSchema && { outputSchema: tool.outputSchema as ToolDefinition["outputSchema"] }),
      async execute(toolCallId, args, toolSignal) {
        const callSignal = toolSignal ? AbortSignal.any([signal, toolSignal]) : signal;
        const result = await inherited.scope.execute(tool.name, args, { toolCallId, signal: callSignal });
        const formatted = gatewayToolResult(result, tool.outputSchema);
        return {
          content: formatted.output, details: formatted.details, isError: formatted.isError,
          ...("structuredOutput" in formatted && { structuredContent: formatted.structuredOutput }),
        };
      },
    })) ?? [];
    const { session } = await createAgentSession({
      cwd, agentDir: CONFIG_DIR, modelRuntime: runtime, model, thinkingLevel, settingsManager, resourceLoader,
      tools: [...names],
      customTools: [...customTools, ...extensionTools],
      sessionManager: SessionManager.open(sessionFile, path.dirname(sessionFile), cwd),
    });
    const abort = () => { void session.abort(); };
    const unsubscribe = session.subscribe((event) => onEvent(event));
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      session.setAutoRetryEnabled(false);
      repairOrphanedToolCalls(session);
      await session.prompt(prompt);
      const last = session.messages.at(-1);
      if (last?.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted")) {
        return { status: "error", error: last.errorMessage ?? "Model request failed." };
      }
      return { status: "done" };
    } finally {
      signal.removeEventListener("abort", abort);
      unsubscribe();
      session.dispose();
    }
  };
};
