import { capabilities } from "../lib/capabilities";
import { API_BASE, apiFetch, waitForSave } from "./core";

const focusUrl = API_BASE + "/me/agent-focus";
const viewer = () => capabilities.multiUser ? capabilities.user?.id : "local";
const writes = new Map<string, Promise<void>>();

export async function fetchAgentFocus(agentId: string, cancel: AbortSignal): Promise<string | null> {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(2_000)]);
  const saved = writes.get(JSON.stringify([viewer(), agentId]));
  if (saved) await waitForSave(saved, signal);
  signal.throwIfAborted();

  const query = new URLSearchParams({ agentId });
  const response = await apiFetch(`${focusUrl}?${query}`, { signal });
  if (!response.ok) throw new Error("Unable to load agent focus");
  const { thread } = await response.json();
  return typeof thread === "string" && thread ? thread : null;
}

export function saveAgentFocus(agentId: string, thread: string | null): void {
  const owner = viewer();
  if (!owner) return;
  const key = JSON.stringify([owner, agentId]);
  // Preserve focus order when the user switches tabs before a write completes.
  const saved = (writes.get(key) ?? Promise.resolve()).then(async () => {
    if (viewer() !== owner) return;
    await apiFetch(focusUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId, thread }),
      signal: AbortSignal.timeout(5_000),
    });
  }).catch(() => {});
  writes.set(key, saved);
  void saved.then(() => { if (writes.get(key) === saved) writes.delete(key); });
}

export async function fetchLastAgentFocus(): Promise<{ agentId: string; thread: string | null } | null> {
  const response = await apiFetch(focusUrl, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error("Unable to load last agent focus");
  const { agentId, thread } = await response.json();
  if (typeof agentId !== "string" || !agentId) return null;
  return { agentId, thread: typeof thread === "string" && thread ? thread : null };
}
