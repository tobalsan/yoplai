import fs from "node:fs/promises";
import path from "node:path";
import { withAgentsLock } from "../agent-management/files.js";
import { CONFIG_DIR, getConfigPath } from "../config/index.js";
import { reloadAfterExtensionWrite } from "../extensions/reload.js";
import { writeFileAtomic, writeJsonAtomic } from "../util/atomic-write.js";

export type ModelQuotaDisplay = "used" | "left";
export type ModelQuotaSettings = { enabled: boolean; display: ModelQuotaDisplay };

function readSettings(raw: Record<string, unknown> | undefined): ModelQuotaSettings {
  return { enabled: raw?.enabled !== false, display: raw?.display === "left" ? "left" : "used" };
}

/**
 * Writes root `modelQuota.enabled` and `modelQuota.display`, then reloads; pollers follow the
 * reloaded config. Defaults (on, "used") drop their key instead of writing it.
 */
export function writeModelQuotaSettings(change: Partial<ModelQuotaSettings>) {
  // Agent discovery and catalog runtime paths edit the same root file under this lock.
  return withAgentsLock(path.join(CONFIG_DIR, "agents"), async () => {
    let before: ModelQuotaSettings = { enabled: true, display: "used" };
    let after = before;
    await reloadAfterExtensionWrite(undefined, async () => {
      const file = await fs.realpath(getConfigPath());
      const [text, stat] = await Promise.all([fs.readFile(file, "utf8"), fs.stat(file)]);
      const raw = JSON.parse(text) as { modelQuota?: Record<string, unknown> };
      before = readSettings(raw.modelQuota);
      after = { ...before, ...change };
      if (after.enabled === before.enabled && after.display === before.display) return;
      const rest = { ...raw.modelQuota };
      delete rest.enabled;
      delete rest.display;
      const next = {
        ...rest,
        ...(after.enabled ? {} : { enabled: false }),
        ...(after.display === "left" ? { display: "left" } : {}),
      };
      if (Object.keys(next).length === 0) delete raw.modelQuota;
      else raw.modelQuota = next;
      const mode = { exact: stat.mode & 0o7777 };
      await writeJsonAtomic(file, raw, mode);
      return () => writeFileAtomic(file, text, mode);
    });
    return { before, after };
  });
}
