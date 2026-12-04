import fs from "node:fs/promises";
import path from "node:path";
import type { AgentRuntime, ReleaseCatalogRuntime, RuntimeStatus } from "@yoplai/shared";
import { withAgentsLock } from "../agent-management/files.js";
import { CONFIG_DIR, getConfigPath, getRawLoadedConfig } from "../config/index.js";
import { writeFileAtomic, writeJsonAtomic } from "../util/atomic-write.js";
import { getExtensionRuntime, reservedExtensionIds } from "./registry.js";
import { CatalogOperationError } from "./release-catalog.js";
import { reloadAfterExtensionWrite } from "./reload.js";

function catalogRuntimes(id: string): AgentRuntime[] {
  const runtimes = [...getExtensionRuntime().getAgentRuntimes().values()]
    .filter(({ extensionId }) => extensionId === id)
    .map(({ runtime }) => runtime);
  if (!runtimes.length || reservedExtensionIds().includes(id)) {
    throw new CatalogOperationError(404, "Runtime extension not found.");
  }
  return runtimes;
}

async function probeStatus(runtime: AgentRuntime): Promise<RuntimeStatus | null> {
  if (!runtime.status) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      runtime.status(),
      new Promise<null>((resolve) => { timer = setTimeout(resolve, 8000, null); }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function readCatalogRuntime(id: string): Promise<ReleaseCatalogRuntime> {
  const runtimes = catalogRuntimes(id);
  const settings = getRawLoadedConfig()?.extensions?.[id] as { path?: unknown } | undefined;
  return {
    override: typeof settings?.path === "string" ? settings.path : null,
    runtimes: await Promise.all(runtimes.map(async (runtime) => ({
      id: runtime.id, displayName: runtime.displayName, status: await probeStatus(runtime),
    }))),
  };
}

export function writeCatalogRuntimePath(id: string, value: string | null) {
  const after = value || null;
  // Agent discovery edits the same root file under this lock.
  return withAgentsLock(path.join(CONFIG_DIR, "agents"), async () => {
    let before: string | null = null;
    await reloadAfterExtensionWrite(undefined, async () => {
      catalogRuntimes(id);
      const file = await fs.realpath(getConfigPath());
      const [text, stat] = await Promise.all([fs.readFile(file, "utf8"), fs.stat(file)]);
      const raw = JSON.parse(text) as { extensions?: Record<string, Record<string, unknown>> };
      const settings = { ...raw.extensions?.[id] };
      before = typeof settings.path === "string" ? settings.path : null;
      if (settings.path === (after ?? undefined)) return;
      if (after === null) delete settings.path;
      else settings.path = after;
      raw.extensions = { ...raw.extensions, [id]: settings };
      const mode = { exact: stat.mode & 0o7777 };
      await writeJsonAtomic(file, raw, mode);
      return () => writeFileAtomic(file, text, mode);
    });
    return { before, after };
  });
}
