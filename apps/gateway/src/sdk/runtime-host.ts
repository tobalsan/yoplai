import { platformName, type RuntimeHost } from "@yoplai/shared";
import { loadConfig } from "../config/index.js";
import { ensureWorkspaceFiles } from "../agents/workspace.js";
import { getExtensionSystemPromptContributions } from "../extensions/prompts.js";
import { appendSessionMeta, readSessionMeta } from "../history/store.js";
import { clearMcpAppViews } from "../mcp-apps/capture.js";
import { getConversationFiles } from "../media/conversation-files.js";
import { legacyRuntimeTools } from "../runtime-tools/legacy.js";
import { openRuntimeTools } from "../runtime-tools/server.js";
import { normalizeInboundAttachments } from "./attachments.js";
import { buildRuntimeSystemPrompt } from "./system-prompt.js";
import type { SdkRunParams } from "./types.js";

export function createRuntimeHost(params: SdkRunParams, displayName: string) {
  const { agent, agentId, sessionId, workspaceDir, context, userId, extensionRuntime } = params;
  const ownerId = params.sessionOwnerId ?? undefined;
  const tools = openRuntimeTools(params.abortSignal, () => legacyRuntimeTools(params), (event) => {
    // Direct calls keep their existing CLI-owned display path.
    if (!event.indirect || params.abortSignal.aborted) return;
    const { phase, id, name, view } = event;
    const timestamp = Date.now();
    if (phase === "call") {
      params.onEvent({ type: "tool_call", id, name, arguments: event.arguments, view });
      params.onHistoryEvent({ type: "tool_call", id, name, args: event.arguments, view, timestamp });
    } else {
      const content = event.content.flatMap((block) =>
        block && typeof block === "object" && "type" in block && block.type === "text" &&
        "text" in block && typeof block.text === "string" ? [block.text] : [],
      ).join("\n");
      const result = { type: "tool_result" as const, id, name, content, isError: event.isError, view };
      params.onEvent(result);
      params.onHistoryEvent({ ...result, timestamp });
    }
  });
  let prompt: ReturnType<RuntimeHost["systemPrompt"]> | undefined;
  const host: RuntimeHost = {
    sessionMeta: {
      read: (key) => readSessionMeta(agentId, sessionId, key, ownerId),
      write: (key, value) => appendSessionMeta(agentId, sessionId, key, value, ownerId),
    },
    systemPrompt: () => prompt ??= (async () => {
      const firstRun = await ensureWorkspaceFiles(workspaceDir);
      const contributions = await getExtensionSystemPromptContributions(agent, undefined, extensionRuntime, userId, params);
      const { runtimePath } = getConversationFiles(agent.id, sessionId, userId);
      return buildRuntimeSystemPrompt(agent, workspaceDir, displayName, context, firstRun, platformName(loadConfig().branding), {
        contributions, runtimePath, deferredToolsSummary: await tools.summary(),
      });
    })(),
    normalizeAttachments: async (list) => await normalizeInboundAttachments(list) ?? list,
    mcp: tools.mcp,
  };
  return {
    host,
    close() {
      tools.close();
      clearMcpAppViews(params);
    },
  };
}
