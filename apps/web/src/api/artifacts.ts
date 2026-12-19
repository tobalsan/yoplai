import type { ArtifactItem } from "@mage/shared/types";
import { apiFetch } from "./core";
import { gatewayApiPath, rawAgentId } from "./gateway";

export type AgentArtifact = Extract<ArtifactItem, { kind: "file" | "app" }>;
export type ArtifactAgent = { agentId: string; gateway?: string };

export async function fetchArtifacts({ gateway, agentId, q, cursor, limit, signal }: ArtifactAgent & {
  q?: string; cursor?: string; limit?: number; signal?: AbortSignal;
}): Promise<{ items: AgentArtifact[]; total: number; agentTotal: number; nextCursor: string | null }> {
  const params = new URLSearchParams({ agentId: rawAgentId(agentId, gateway) });
  if (q) params.set("q", q);
  if (cursor) params.set("cursor", cursor);
  if (limit !== undefined) params.set("limit", String(limit));
  const result = await apiFetch(gatewayApiPath(gateway, `/api/artifacts?${params}`), { signal });
  if (!result.ok) throw new Error("Couldn't load artifacts");
  return result.json();
}
