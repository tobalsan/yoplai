import fs from "node:fs/promises";
import path from "node:path";
import { withAgentsLock } from "../agent-management/files.js";
import { CONFIG_DIR, getConfigPath } from "../config/index.js";
import { reloadAfterExtensionWrite } from "../extensions/reload.js";
import { writeFileAtomic, writeJsonAtomic } from "../util/atomic-write.js";
import { localProfile } from "./profile.js";

export function saveLocalProfile(change: { name?: string; email?: string }) {
  return withAgentsLock(path.join(CONFIG_DIR, "agents"), async () => {
    await reloadAfterExtensionWrite(undefined, async () => {
      const file = await fs.realpath(getConfigPath());
      const [text, stat] = await Promise.all([fs.readFile(file, "utf8"), fs.stat(file)]);
      const raw = JSON.parse(text) as { localUser?: { name?: string; email?: string } };
      raw.localUser = { ...raw.localUser, ...change };
      const mode = { exact: stat.mode & 0o7777 };
      await writeJsonAtomic(file, raw, mode);
      return () => writeFileAtomic(file, text, mode);
    });
    return localProfile();
  });
}
