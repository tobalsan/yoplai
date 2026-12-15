import type { SubagentRun, SubagentRunStatus } from "@yoplai/shared/types";
import type {
  RuntimeSubagentListResponse,
  SubagentLogsResponse,
} from "./types";
import { API_BASE, apiFetch as fetch } from "./core";

export async function fetchRuntimeSubagents(filters?: {
  parent?: string;
  status?: SubagentRunStatus;
  includeArchived?: boolean;
  cwd?: string;
  projectId?: string;
  sliceId?: string;
}): Promise<RuntimeSubagentListResponse> {
  const params = new URLSearchParams();
  if (filters?.parent) params.set("parent", filters.parent);
  if (filters?.status) params.set("status", filters.status);
  if (filters?.includeArchived) params.set("includeArchived", "1");
  if (filters?.cwd) params.set("cwd", filters.cwd);
  if (filters?.projectId) params.set("projectId", filters.projectId);
  if (filters?.sliceId) params.set("sliceId", filters.sliceId);
  const query = params.toString();
  const res = await fetch(`${API_BASE}/subagents${query ? `?${query}` : ""}`);
  if (!res.ok) throw new Error("Failed to fetch subagents");
  return res.json();
}

export async function fetchRuntimeSubagentLogs(
  runId: string,
  since: number
): Promise<SubagentLogsResponse> {
  const res = await fetch(
    `${API_BASE}/subagents/${encodeURIComponent(runId)}/logs?since=${since}`
  );
  if (!res.ok) throw new Error("Failed to fetch subagent logs");
  return res.json();
}

export type InterruptRuntimeSubagentResult =
  | { ok: true; data: SubagentRun }
  | { ok: false; error: string };

export async function interruptRuntimeSubagent(
  runId: string
): Promise<InterruptRuntimeSubagentResult> {
  const res = await fetch(
    `${API_BASE}/subagents/${encodeURIComponent(runId)}/interrupt`,
    { method: "POST" }
  );
  if (!res.ok) {
    const data = await res
      .json()
      .catch(() => ({ error: "Failed to interrupt subagent" }));
    return { ok: false, error: data.error ?? "Failed to interrupt subagent" };
  }
  return { ok: true, data: (await res.json()) as SubagentRun };
}

export type ResumeRuntimeSubagentResult =
  | { ok: true; data: SubagentRun }
  | { ok: false; error: string };

export async function resumeRuntimeSubagent(
  runId: string,
  prompt: string
): Promise<ResumeRuntimeSubagentResult> {
  const res = await fetch(
    `${API_BASE}/subagents/${encodeURIComponent(runId)}/resume`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt }),
    }
  );
  if (!res.ok) {
    const data = await res
      .json()
      .catch(() => ({ error: "Failed to resume subagent" }));
    return { ok: false, error: data.error ?? "Failed to resume subagent" };
  }
  return { ok: true, data: (await res.json()) as SubagentRun };
}

export type ArchiveRuntimeSubagentResult =
  | { ok: true; data: SubagentRun }
  | { ok: false; error: string };

export async function archiveRuntimeSubagent(
  runId: string
): Promise<ArchiveRuntimeSubagentResult> {
  const res = await fetch(
    `${API_BASE}/subagents/${encodeURIComponent(runId)}/archive`,
    { method: "POST" }
  );
  if (!res.ok) {
    const data = await res
      .json()
      .catch(() => ({ error: "Failed to archive subagent" }));
    return { ok: false, error: data.error ?? "Failed to archive subagent" };
  }
  return { ok: true, data: (await res.json()) as SubagentRun };
}

export type DeleteRuntimeSubagentResult =
  | { ok: true }
  | { ok: false; error: string };

export async function deleteRuntimeSubagent(
  runId: string
): Promise<DeleteRuntimeSubagentResult> {
  const res = await fetch(
    `${API_BASE}/subagents/${encodeURIComponent(runId)}`,
    {
      method: "DELETE",
    }
  );
  if (!res.ok) {
    const data = await res
      .json()
      .catch(() => ({ error: "Failed to delete subagent" }));
    return { ok: false, error: data.error ?? "Failed to delete subagent" };
  }
  return { ok: true };
}

function chatSubagentPath(agentId: string, runId?: string) {
  return `${API_BASE}/agents/${encodeURIComponent(agentId)}/subagents${runId ? "/" + encodeURIComponent(runId) : ""}`;
}

export async function fetchChatSubagents(agentId: string, conversation: string, signal?: AbortSignal): Promise<RuntimeSubagentListResponse | null> {
  const response = await fetch(`${chatSubagentPath(agentId)}?${new URLSearchParams({ conversation })}`, { signal });
  if (response.status === 404 && (await response.json().catch(() => undefined))?.error === "extension_disabled") return null;
  if (!response.ok) throw new Error("Unable to load subagents");
  return response.json();
}

export async function fetchChatSubagentLogs(agentId: string, runId: string, since: number, signal?: AbortSignal): Promise<SubagentLogsResponse> {
  const response = await fetch(`${chatSubagentPath(agentId, runId)}/logs?since=${since}`, { signal });
  if (!response.ok) throw new Error("Unable to load subagent log");
  return response.json();
}

export async function interruptChatSubagent(agentId: string, runId: string): Promise<void> {
  const response = await fetch(`${chatSubagentPath(agentId, runId)}/interrupt`, {
    method: "POST",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("Unable to stop subagent");
}
