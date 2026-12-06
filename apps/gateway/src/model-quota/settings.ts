import fs from "node:fs/promises";
import path from "node:path";
import { withAgentsLock } from "../agent-management/files.js";
import { CONFIG_DIR, getConfigPath } from "../config/index.js";
import { reloadAfterExtensionWrite } from "../extensions/reload.js";
import { writeFileAtomic, writeJsonAtomic } from "../util/atomic-write.js";

/** Writes root `modelQuota.enabled` and reloads; pollers follow the reloaded config. */
export function writeModelQuotaEnabled(enabled: boolean) {
  // Agent discovery and catalog runtime paths edit the same root file under this lock.
  return withAgentsLock(path.join(CONFIG_DIR, "agents"), async () => {
    let before = true;
    await reloadAfterExtensionWrite(undefined, async () => {
      const file = await fs.realpath(getConfigPath());
      const [text, stat] = await Promise.all([fs.readFile(file, "utf8"), fs.stat(file)]);
      const raw = JSON.parse(text) as { modelQuota?: Record<string, unknown> };
      before = raw.modelQuota?.enabled !== false;
      if (before === enabled) return;
      // On is the default, so turning it back on drops the key instead of writing it.
      const rest = { ...raw.modelQuota };
      delete rest.enabled;
      if (enabled && Object.keys(rest).length === 0) delete raw.modelQuota;
      else raw.modelQuota = enabled ? rest : { ...rest, enabled: false };
      const mode = { exact: stat.mode & 0o7777 };
      await writeJsonAtomic(file, raw, mode);
      return () => writeFileAtomic(file, text, mode);
    });
    return { before, after: enabled };
  });
}
