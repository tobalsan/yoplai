import type { AgentArtifact } from "../../api/artifacts";

export function artifactChatHref(item: AgentArtifact) {
  const thread = item.sessionId.startsWith("thread:") ? item.sessionId.slice("thread:".length) : undefined;
  const query = thread ? `?thread=${encodeURIComponent(thread)}` : "";
  const hash = item.entryId ? `#m=${encodeURIComponent(item.entryId)}` : "";
  return `/chat/${encodeURIComponent(item.agentId)}${query}${hash}`;
}
