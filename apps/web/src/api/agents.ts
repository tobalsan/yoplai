import type {
  Agent,
  AgentStatusResponse,
  CapabilitiesResponse,
  FullHistoryMessage,
  ThinkLevel,
} from "./types";
import type { Suggestion, WsActiveTurnSnapshot } from "@yoplai/shared/types";
import { API_BASE, apiFetch as fetch, waitForSave } from "./core";
import type { DashboardRow } from "./dashboards";
import { gatewayApiPath, type GatewayName } from "./gateway";
import { pendingDurableModeSave } from "./durable-mode";
import { getOwner, runWithOwner } from "solid-js";

export function fetchAgents(): Promise<Agent[]> {
  return fetchGatewayAgents(undefined);
}

export async function fetchGatewayAgents(gateway: GatewayName): Promise<Agent[]> {
  const res = await fetch(gatewayApiPath(gateway, `${API_BASE}/agents`));
  if (!res.ok) throw new Error("Failed to fetch agents");
  return res.json();
}

export async function deleteAgent(agentId: string): Promise<void> {
  const response = await fetch(`${API_BASE}/agents/${encodeURIComponent(agentId)}`, {
    method: "DELETE",
    signal: AbortSignal.timeout(35_000),
  });
  if (response.ok || response.status === 404) return;
  const detail = await response.json().catch(() => null);
  throw new Error(typeof detail?.message === "string" ? detail.message : "");
}

export class AgentGatewayUnavailableError extends Error {}

export async function fetchAgent(agentId: string, signal?: AbortSignal): Promise<Agent> {
  const url = `${API_BASE}/agents/${encodeURIComponent(agentId)}`;
  const pending = pendingDurableModeSave();
  // A chat opened during the write must load detail after the setting settles.
  const owner = getOwner();
  const read = () => fetch(url, signal ? { signal } : undefined);
  const ready = pending && signal ? waitForSave(pending, signal) : pending;
  const res = await (ready ? ready.then(() => runWithOwner(owner, read)) : read());
  if (res?.status === 502 || res?.status === 504) {
    const detail = await res.json().catch(() => null);
    if (detail?.error === "gateway_offline" || detail?.error === "remote_timeout") {
      throw new AgentGatewayUnavailableError("Failed to fetch agent");
    }
  }
  if (!res?.ok) throw new Error("Failed to fetch agent");
  return res.json();
}

export type AgentDashboard = DashboardRow;

export async function fetchAgentDashboards(agentId: string, gateway?: GatewayName, signal?: AbortSignal): Promise<AgentDashboard[]> {
  const res = await fetch(gatewayApiPath(gateway, `${API_BASE}/agents/${encodeURIComponent(agentId)}/dashboards`), signal ? { signal } : undefined);
  if (!res.ok) throw new Error("Failed to fetch dashboards");
  return res.json();
}

export async function fetchAgentSuggestions(agentId: string): Promise<Suggestion[]> {
  const res = await fetch(`${API_BASE}/agents/${encodeURIComponent(agentId)}/suggestions`);
  if (!res.ok) return [];
  return res.json();
}

export async function fetchCapabilities(): Promise<CapabilitiesResponse> {
  const res = await fetch(`${API_BASE}/capabilities`);
  if (!res.ok) {
    const error = new Error("Failed to fetch capabilities") as Error & {
      status?: number;
    };
    error.status = res.status;
    throw error;
  }
  return res.json();
}

export type ActiveTurn = {
  runId?: string;
  userText: string | null;
  userTimestamp: number;
  startedAt: number;
  thinking: string;
  text: string;
  toolCalls: WsActiveTurnSnapshot["toolCalls"];
  toolResults?: WsActiveTurnSnapshot["toolResults"];
};

export type HistoryResponse<T> = {
  messages: T[];
  sessionId?: string;
  thinkingLevel?: ThinkLevel;
  isStreaming?: boolean;
  activeTurn?: ActiveTurn | null;
  nextCursor?: string;
  historyOffset?: number;
  activeContextUsage?: { inputTokens: number; model?: string };
};

function historyQuery(
  view: "simple" | "full",
  sessionKey: string,
  sessionId?: string
): string {
  const params = new URLSearchParams({ view });
  if (sessionId) params.set("sessionId", sessionId);
  else params.set("sessionKey", sessionKey);
  return params.toString();
}

export async function fetchFullHistory(
  agentId: string,
  sessionKey: string,
  sessionId?: string,
  page?: { limit: number; before?: string },
  signal?: AbortSignal
): Promise<HistoryResponse<FullHistoryMessage>> {
  const query = new URLSearchParams(historyQuery("full", sessionKey, sessionId));
  if (page) {
    query.set("limit", String(page.limit));
    if (page.before) query.set("before", page.before);
  }
  const res = await fetch(
    `${API_BASE}/agents/${encodeURIComponent(agentId)}/history?${query}`,
    signal ? { signal } : undefined
  );
  if (!res.ok) {
    if (page?.before) throw new Error("Failed to fetch history");
    return { messages: [] };
  }
  const data = await res.json();
  return {
    messages: data.messages ?? [],
    sessionId: data.sessionId,
    thinkingLevel: data.thinkingLevel,
    isStreaming: data.isStreaming,
    activeTurn: data.activeTurn ?? null,
    nextCursor: data.nextCursor,
    historyOffset: data.historyOffset,
    activeContextUsage: data.activeContextUsage,
  };
}

export async function fetchAgentStatuses(): Promise<AgentStatusResponse> {
  const res = await fetch(`${API_BASE}/agents/status`);
  if (!res.ok) throw new Error("Failed to fetch agent statuses");
  return res.json();
}
