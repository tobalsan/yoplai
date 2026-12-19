import { batch, createEffect, createSignal, on, onCleanup, type Accessor } from "solid-js";
import { fetchArtifacts, type AgentArtifact, type ArtifactAgent } from "../../api/artifacts";

export function createArtifactList(agent: Accessor<ArtifactAgent>, query: Accessor<string>) {
  const [items, setItems] = createSignal<AgentArtifact[]>([]);
  const [total, setTotal] = createSignal(0);
  const [agentTotal, setAgentTotal] = createSignal(0);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal(false);
  const [cursor, setCursor] = createSignal<string | null>(null);
  let request: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let opened = false;

  function cancel() {
    clearTimeout(timer);
    request?.abort();
  }

  async function load(next?: string) {
    cancel();
    const controller = request = new AbortController();
    batch(() => { setError(false); setLoading(true); });
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
      const result = await fetchArtifacts({ ...agent(), q: query().trim(), cursor: next, signal });
      if (controller.signal.aborted) return;
      batch(() => {
        setItems((previous) => next ? [...previous, ...result.items] : result.items);
        setTotal(result.total);
        setAgentTotal(result.agentTotal);
        setCursor(result.nextCursor);
      });
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  function refresh() {
    opened = true;
    setCursor(null);
    return load();
  }

  createEffect(on(() => query().trim(), () => {
    if (!opened) return;
    cancel();
    batch(() => { setItems([]); setCursor(null); setLoading(true); setError(false); });
    timer = setTimeout(() => void load(), 250);
  }, { defer: true }));

  createEffect(on([() => agent().agentId, () => agent().gateway], () => {
    opened = false;
    cancel();
    batch(() => {
      setItems([]); setTotal(0); setAgentTotal(0); setCursor(null); setLoading(true); setError(false);
    });
  }, { defer: true }));
  onCleanup(cancel);

  return {
    items, total, agentTotal, loading, error, refresh,
    hasMore: () => !!cursor(),
    loadMore: async () => { const next = cursor(); if (next && !loading()) await load(next); },
  };
}
