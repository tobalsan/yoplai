import { capabilities } from "../lib/capabilities";
import { API_BASE, apiFetch, waitForSave } from "./core";

const focusUrl = API_BASE + "/me/agent-focus";
const viewer = () => capabilities.multiUser ? capabilities.user?.id : "local";
// One save queue per viewer: focus order across agents decides what Home restores.
const writes = new Map<string, Promise<void>>();
const agentWrites = new Map<string, Promise<void>>();
const agentKey = (owner: string | undefined, agentId: string) => JSON.stringify([owner, agentId]);

export async function fetchAgentFocus(agentId: string, cancel: AbortSignal): Promise<string | null> {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(2_000)]);
  await waitForPendingFocus(agentWrites.get(agentKey(viewer(), agentId)), signal);

  const query = new URLSearchParams({ agentId });
  const response = await apiFetch(`${focusUrl}?${query}`, { signal });
  if (!response.ok) throw new Error("Unable to load agent focus");
  const { thread } = await response.json();
  return typeof thread === "string" && thread ? thread : null;
}

async function waitForPendingFocus(saved: Promise<void> | undefined, signal: AbortSignal) {
  if (saved) await waitForSave(saved, signal);
  signal.throwIfAborted();
}

export function saveAgentFocus(agentId: string, thread: string | null): void {
  const owner = viewer();
  if (!owner) return;
  const key = agentKey(owner, agentId);
  const saved = (writes.get(owner) ?? Promise.resolve()).then(async () => {
    if (viewer() !== owner) return;
    await apiFetch(focusUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId, thread }),
      signal: AbortSignal.timeout(5_000),
    });
  }).catch(() => {});
  writes.set(owner, saved);
  agentWrites.set(key, saved);
  void saved.then(() => {
    if (writes.get(owner) === saved) writes.delete(owner);
    if (agentWrites.get(key) === saved) agentWrites.delete(key);
  });
}

export async function fetchLastAgentFocus(): Promise<{ agentId: string; thread: string | null } | null> {
  const signal = AbortSignal.timeout(5_000);
  const owner = viewer();
  await waitForPendingFocus(owner ? writes.get(owner) : undefined, signal);
  const response = await apiFetch(focusUrl, { signal });
  if (!response.ok) throw new Error("Unable to load last agent focus");
  const { agentId, thread } = await response.json();
  if (typeof agentId !== "string" || !agentId) return null;
  return { agentId, thread: typeof thread === "string" && thread ? thread : null };
}
