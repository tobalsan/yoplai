import type { AgentRuntime, Extension, RuntimeStatus } from "@yoplai/shared";
import { resolveIconDataUri } from "./catalog.js";
import { getExtensionRuntime, getExternalExtensionDir } from "./registry.js";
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
  // A runtime replaced under the same id (reinstall, update) never reuses the old probe.
  if (cached && cached.runtime === runtime && (cached.expiresAt === undefined || (!refresh && cached.expiresAt > Date.now()))) {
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

// The icon of the extension that provides a runtime, read once per loaded extension.
// A reinstall or update loads a new extension object, so its new icon is read then.
const icons = new WeakMap<Extension, string | undefined>();

function extensionIcon(extension: Extension | undefined) {
  if (!extension) return undefined;
  if (!icons.has(extension)) icons.set(extension, resolveIconDataUri(getExternalExtensionDir(extension)));
  return icons.get(extension);
}

/** The icon of a loaded extension, as a data URI, when its folder ships one. */
export function loadedExtensionIcon(extensionId: string) {
  return extensionIcon(getExtensionRuntime().getLoadedExtensions().find((extension) => extension.id === extensionId));
}

/**
 * Whether a loaded runtime's CLI is installed on this machine and not reported as signed
 * out. It shares the Local CLIs probe cache, so it probes at most once per 30 seconds.
 */
export async function runtimeCliDetected(runtimeId: string): Promise<boolean> {
  const runtime = loadedRuntime(runtimeId);
  if (!runtime) return false;
  const status = await readStatus(runtime, false);
  // Replaced while the probe ran (reinstall, update): the old answer no longer holds.
  if (loadedRuntime(runtimeId) !== runtime) return false;
  return status?.installed === true && status.signedIn !== false;
}

/** The path of a loaded runtime's CLI when it is installed and not reported as signed out. */
export async function runtimeCliBinary(runtimeId: string): Promise<string | undefined> {
  const runtime = loadedRuntime(runtimeId);
  if (!runtime) return undefined;
  const status = await readStatus(runtime, false);
  if (loadedRuntime(runtimeId) !== runtime) return undefined;
  return status?.installed === true && status.signedIn !== false ? status.binaryPath : undefined;
}

/** The runtime object currently loaded under an id; a reinstall loads a new one. */
export function loadedRuntime(runtimeId: string): AgentRuntime | undefined {
  return getExtensionRuntime().getAgentRuntimes().get(runtimeId)?.runtime;
}

export function readRuntimeStatuses({ refresh }: { refresh: boolean }) {
  const extensions = getExtensionRuntime();
  const loaded = extensions.getAgentRuntimes();
  for (const [id, entry] of cache) {
    if (loaded.get(id)?.runtime !== entry.runtime) cache.delete(id);
  }
  const byId = new Map(extensions.getLoadedExtensions().map((extension) => [extension.id, extension]));
  const runtimes = [...loaded.values()]
    .sort((a, b) => a.runtime.displayName.localeCompare(b.runtime.displayName));
  return Promise.all(runtimes.map(async ({ runtime, extensionId }) => {
    const status = await readStatus(runtime, refresh);
    const iconDataUri = extensionIcon(byId.get(extensionId));
    return {
      id: runtime.id,
      displayName: runtime.displayName,
      ...(iconDataUri ? { iconDataUri } : {}),
      installed: status?.installed,
      path: status?.binaryPath,
      version: status?.version,
      signedIn: status?.signedIn,
      loginCommand: status?.loginCommand,
      state: runtimeState(status),
    };
  }));
}
