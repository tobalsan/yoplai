import type { RuntimeHost } from "@yoplai/shared";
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
  const tools = openRuntimeTools(params.abortSignal, () => legacyRuntimeTools(params));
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
      return buildRuntimeSystemPrompt(agent, workspaceDir, displayName, context, firstRun, { contributions, runtimePath });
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
