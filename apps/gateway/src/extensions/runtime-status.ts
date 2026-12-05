import type { AgentRuntime, RuntimeStatus } from "@yoplai/shared";
import { getExtensionRuntime } from "./registry.js";
import { probeStatus } from "./runtime-status-probe.js";

type CachedProbe = {
  runtime: AgentRuntime;
  result: Promise<RuntimeStatus | null>;
  expiresAt?: number;
};

const cache = new Map<string, CachedProbe>();
const ttlMs = 30_000;

function readStatus(runtime: AgentRuntime, refresh: boolean) {
  const cached = cache.get(runtime.id);
  if (cached && (cached.expiresAt === undefined || (!refresh && cached.expiresAt > Date.now()))) {
    return cached.result;
  }
  const entry: CachedProbe = {
    runtime,
    result: probeStatus(runtime).then((status) => {
      entry.expiresAt = Date.now() + ttlMs;
      return status;
    }),
  };
  cache.set(runtime.id, entry);
  return entry.result;
}

function runtimeState(status: RuntimeStatus | null) {
  if (!status) return "unknown";
  if (!status.installed) return "not-installed";
  if (status.signedIn === undefined) return "installed";
  return status.signedIn ? "signed-in" : "signed-out";
}

export function readRuntimeStatuses({ refresh }: { refresh: boolean }) {
  const loaded = getExtensionRuntime().getAgentRuntimes();
  for (const [id, entry] of cache) {
    if (loaded.get(id)?.runtime !== entry.runtime) cache.delete(id);
  }
  const runtimes = [...loaded.values()]
    .map(({ runtime }) => runtime)
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
  return Promise.all(runtimes.map(async (runtime) => {
    const status = await readStatus(runtime, refresh);
    return {
      id: runtime.id,
      displayName: runtime.displayName,
      installed: status?.installed,
      path: status?.binaryPath,
      version: status?.version,
      signedIn: status?.signedIn,
      loginCommand: status?.loginCommand,
      state: runtimeState(status),
    };
  }));
}
