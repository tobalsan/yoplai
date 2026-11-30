import { batch, createSignal } from "solid-js";
import { API_BASE, apiFetch } from "../api/core";

type Activity = {
  running: boolean;
  lastResponseAt: number;
  /** When Main's and each open thread's newest reply finished; 0 while it runs or has no reply. */
  replies?: { main: number; threads: Record<string, number> };
  excerpt: string;
  unread: boolean;
  workingThread?: string;
  threadReply?: { thread: string; text: string; at: number };
  lastMessageAt?: number;
  ownExcerpt?: true;
};
type Activities = Record<string, Activity>;

const [snapshot, setSnapshot] = createSignal<Activities>({});
const [finishedAgentTurns, setFinishedAgentTurns] = createSignal<{ id: string; unread: boolean }[]>([]);
export { finishedAgentTurns };
export const hasUnreadAgent = (readingId?: string) => Object.entries(snapshot()).some(([id, entry]) =>
  id !== readingId && !entry.running && entry.unread);
export const agentActivity = (id: string) => Object.hasOwn(snapshot(), id) ? snapshot()[id] : undefined;
let saveRead: ((id: string, entry: Activity) => void) | undefined;

export function markAgentRead(id: string) {
  const entry = agentActivity(id);
  if (entry?.unread) saveRead?.(id, entry);
}

export function startAgentActivity(onSnapshot: (entries: Activities) => void) {
  const controller = new AbortController();
  const marks = new Map<string, number>();
  const pending = new Map<string, number>();
  let previous: Activities | undefined;
  let fetching = false;
  let queued = false;
  let burst: ReturnType<typeof setTimeout> | undefined;
  let trailing = false;
  const signal = () => AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
  const refresh = async () => {
    if (controller.signal.aborted) return;
    if (fetching) {
      queued = true;
      return;
    }
    fetching = true;
    try {
      const result = await apiFetch(API_BASE + "/me/agent-activity", { signal: signal() });
      if (!result.ok) return;
      const { agents }: { agents: Activities } = await result.json();
      if (controller.signal.aborted) return;
      onSnapshot(agents);
      const next = Object.fromEntries(Object.entries(agents).map(([id, entry]) => [
        id, entry.lastResponseAt <= (marks.get(id) ?? 0) ? { ...entry, unread: false } : entry,
      ]));
      const finished = Object.entries(next)
        .filter(([id, entry]) => previous?.[id]?.running && !entry.running)
        .map(([id, { unread }]) => ({ id, unread }));
      previous = next;
      batch(() => {
        setSnapshot(next);
        if (finished.length) setFinishedAgentTurns(finished);
      });
    } catch {
      // Keep the last snapshot until a refresh succeeds.
    } finally {
      fetching = false;
      if (queued) {
        queued = false;
        void refresh();
      }
    }
  };

  const mark = (id: string, entry: Activity) => {
    const seenAt = entry.lastResponseAt;
    if (seenAt <= (pending.get(id) ?? 0)) return;
    pending.set(id, seenAt);
    void (async () => {
      try {
        const result = await apiFetch(API_BASE + "/me/agent-read", {
          method: "PUT", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agentId: id, seenAt }), signal: signal(),
        });
        if (!result.ok || controller.signal.aborted) return;
        const saved = Math.max(seenAt, marks.get(id) ?? 0);
        marks.set(id, saved);
        setSnapshot((current) => {
          const latest = agentActivity(id);
          return latest?.unread && latest.lastResponseAt <= saved
            ? { ...current, [id]: { ...latest, unread: false } }
            : current;
        });
      } catch {
        // A later snapshot or visibility change can retry the mark.
      } finally {
        if (pending.get(id) === seenAt) pending.delete(id);
      }
    })();
  };
  saveRead = mark;
  const update = () => { void refresh(); };
  const poll = window.setInterval(update, 60_000);
  window.addEventListener("focus", update);
  window.addEventListener("durable-history-updated", update);
  document.addEventListener("visibilitychange", update);
  update();

  return {
    refresh,
    nudge() {
      if (burst !== undefined) {
        trailing = true;
        return;
      }
      update();
      burst = setTimeout(() => {
        burst = undefined;
        if (trailing) {
          trailing = false;
          update();
        }
      }, 250);
    },
    stop() {
      controller.abort();
      clearTimeout(burst);
      window.clearInterval(poll);
      window.removeEventListener("focus", update);
      window.removeEventListener("durable-history-updated", update);
      document.removeEventListener("visibilitychange", update);
      if (saveRead === mark) {
        saveRead = undefined;
        setSnapshot({});
        setFinishedAgentTurns([]);
      }
    },
  };
}
