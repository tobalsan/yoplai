import path from "node:path";
import type { PreparePiSubagent } from "@yoplai/shared";
import { CONFIG_DIR, getAgent, loadConfig } from "../../config/index.js";
import { createModelAuth } from "../../desktop/model-auth.js";
import { durableExtensionEnv, durableShellEnv } from "../../durable/env.js";
import { repairOrphanedToolCalls } from "./session-repair.js";

const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

export const preparePiSubagent: PreparePiSubagent = async ({ agentId, provider, model: modelId, reasoningEffort, signal }) => {
  const agent = getAgent(agentId);
  if (!agent || agent.sandbox?.enabled) throw new Error("Pi-SDK subagents require a host agent.");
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
  if (!model) throw new Error(`Model not found: ${provider}/${modelId}`);
  await requireModelAuth(model, signal);
  const thinkingLevel = thinkingLevels.find((level) => level === reasoningEffort);
  if (reasoningEffort && !thinkingLevel) throw new Error(`Unknown reasoning effort: ${reasoningEffort}`);

  return async ({ cwd, sessionFile, prompt, signal, onEvent }) => {
    const {
      createAgentSession, createBashToolDefinition, defineTool, DefaultResourceLoader, SessionManager, SettingsManager,
    } = await import("@earendil-works/pi-coding-agent");
    const settingsManager = SettingsManager.inMemory();
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir: CONFIG_DIR, settingsManager,
      noExtensions: true, disabledBuiltinExtensions: ["mcp"],
      noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    });
    await resourceLoader.reload();
    signal.throwIfAborted();
    const { session } = await createAgentSession({
      cwd, agentDir: CONFIG_DIR, modelRuntime: runtime, model, thinkingLevel, settingsManager, resourceLoader,
      tools: ["read", "bash", "edit", "write"],
      customTools: [defineTool(createBashToolDefinition(cwd, {
        spawnHook: (context) => {
          const env = { ...context.env, ...durableShellEnv(agent, loadConfig()) };
          for (const key of Object.keys(env)) {
            if (key.startsWith("YOPLAI_CONVERSATION_")) delete env[key];
          }
          return { ...context, env };
        },
      }))],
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
