import type { RuntimeHost } from "@yoplai/shared";
import { ensureWorkspaceFiles } from "../agents/workspace.js";
import { appendSessionMeta, readSessionMeta } from "../history/store.js";
import { normalizeInboundAttachments } from "./attachments.js";
import { buildRuntimeSystemPrompt } from "./system-prompt.js";
import type { SdkRunParams } from "./types.js";

export function createRuntimeHost(params: SdkRunParams, displayName: string): RuntimeHost {
  const { agent, agentId, sessionId, workspaceDir, context } = params;
  const ownerId = params.sessionOwnerId ?? undefined;
  let prompt: ReturnType<RuntimeHost["systemPrompt"]> | undefined;
  return {
    sessionMeta: {
      read: (key) => readSessionMeta(agentId, sessionId, key, ownerId),
      write: (key, value) => appendSessionMeta(agentId, sessionId, key, value, ownerId),
    },
    systemPrompt: () => prompt ??= ensureWorkspaceFiles(workspaceDir).then(
      (firstRun) => buildRuntimeSystemPrompt(agent, workspaceDir, displayName, context, firstRun)
    ),
    normalizeAttachments: async (list) => await normalizeInboundAttachments(list) ?? list,
  };
}
