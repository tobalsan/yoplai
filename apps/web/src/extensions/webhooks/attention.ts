import { createEffect, createSignal, on, onCleanup, type Accessor } from "solid-js";
import { gatewayKey, type GatewayName } from "../../api/gateway";
import { fetchWebhooks, type WebhookCredentials } from "../../api/webhooks";

function countWaiting(list: WebhookCredentials[]) {
  return list.filter((item) => item.pendingApproval === true && item.enabled === false && item.url).length;
}

export function createWebhookAttention(
  agentId: Accessor<string | undefined>,
  gateway: Accessor<GatewayName>,
  working: Accessor<boolean>,
  refreshOpen: () => boolean,
) {
  const key = () => {
    const id = agentId();
    return id === undefined ? undefined : gatewayKey(gateway(), id);
  };
  const [result, setResult] = createSignal<{ key: string; count: number }>();
  let request = 0;
  let disposed = false;
  onCleanup(() => { disposed = true; request++; });

  const refresh = async (target: string) => {
    const id = agentId();
    if (disposed || id === undefined) return;
    const generation = ++request;
    const list = await fetchWebhooks(id, gateway()).catch(() => []);
    if (generation === request && target === key()) {
      setResult({ key: target, count: countWaiting(list) });
    }
  };

  createEffect(on(key, (target) => {
    request++;
    setResult(undefined);
    if (target !== undefined) void refresh(target);
  }));

  createEffect(on([key, working], ([target, running], previous) => {
    if (target !== undefined && previous?.[0] === target && previous[1] && !running) {
      if (!refreshOpen()) void refresh(target);
    }
  }));

  return {
    refresh() {
      const target = key();
      if (target !== undefined) void refresh(target);
    },
    waitingCount: () => {
      const current = result();
      return current && current.key === key() ? current.count : 0;
    },
    replaceList(list: WebhookCredentials[]) {
      const target = key();
      if (target === undefined) return;
      request++;
      setResult({ key: target, count: countWaiting(list) });
    },
  };
}
