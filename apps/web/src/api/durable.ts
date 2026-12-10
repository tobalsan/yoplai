import type { AgentMemory, FileAttachment, InTurnMode } from "@yoplai/shared/types";
import { API_BASE, apiFetch } from "./core";

export type DurableThread = {
  id: string;
  title: string;
  preview: string;
  createdAt: number;
  order: number;
  lastActivityAt: number;
  closed: boolean;
  generation: number;
  dashboardId?: string;
  forkedFrom?: string;
};

async function request<T>(agentId: string, path: string, body?: object, timeout = 15_000): Promise<T> {
  const response = await apiFetch(`${API_BASE}/agents/${encodeURIComponent(agentId)}${path}`, {
    signal: AbortSignal.timeout(timeout),
    ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw Object.assign(new Error(typeof error?.error === "string" ? error.error : "The request failed. Try again."), { status: response.status });
  }
  return response.json();
}

export const fetchThreads = (agentId: string) => request<DurableThread[]>(agentId, "/threads");
export const startThread = (agentId: string, messageId?: string) => request<DurableThread>(agentId, "/threads", messageId ? { messageId } : {});
export const closeThread = (agentId: string, { id, generation }: Pick<DurableThread, "id" | "generation">) =>
  request<DurableThread>(agentId, `/threads/${encodeURIComponent(id)}/close`, { generation });
export const renameThread = (agentId: string, id: string, title: string) =>
  request<DurableThread>(agentId, `/threads/${encodeURIComponent(id)}/rename`, { title });
export const reopenThread = (agentId: string, id: string) =>
  request<DurableThread>(agentId, `/threads/${encodeURIComponent(id)}/reopen`, {});
export async function saveThreadOrder(agentId: string, ids: string[]) {
  const response = await apiFetch(`${API_BASE}/agents/${encodeURIComponent(agentId)}/threads/order`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error("Could not save thread order.");
}
export async function deleteThread(agentId: string, id: string) {
  const response = await apiFetch(`${API_BASE}/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(id)}`, {
    method: "DELETE",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok && response.status !== 404) throw new Error("Could not delete this thread.");
}
export const sendThreadMessage = (
  agentId: string, threadId: string, message: string, clientSendId: string, attachments?: FileAttachment[],
) => request<{ status: "accepted"; submissionId: number; inTurn?: InTurnMode }>(agentId, "/messages", {
  sessionId: "thread:" + threadId, clientSendId, message, ...(attachments?.length ? { attachments } : {}),
}, 5 * 60_000);
export const fetchMemory = (agentId: string) => request<AgentMemory>(agentId, "/memory");

export async function dropMemoryTopic(agentId: string, topicId: string, title: string) {
  const response = await apiFetch(`${API_BASE}/agents/${encodeURIComponent(agentId)}/memory/topics/${encodeURIComponent(topicId)}/drop`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok && response.status !== 409) throw new Error("Couldn't mark this done.");
}
