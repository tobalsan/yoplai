import fs from "node:fs/promises";
import path from "node:path";
import { getUserSessionsPath } from "@yoplai/extension-multi-user/isolation";
import type { MainAgentPreference } from "@yoplai/shared/main-agent";
import { writeJsonAtomic } from "../util/atomic-write.js";
import { serializeByKey } from "../util/serialize.js";

const writes = new Map<string, Promise<void>>();

export class MainAgentPreferenceStore {
  private readonly file: string;

  constructor(dataDir: string, userId?: string) {
    if (userId !== undefined && !/^[a-zA-Z0-9_-]{1,100}$/.test(userId)) throw new Error("Invalid user id");
    this.file = path.join(path.dirname(getUserSessionsPath(userId, dataDir)), "main-agent.json");
  }

  async get(): Promise<MainAgentPreference | null> {
    try { return JSON.parse(await fs.readFile(this.file, "utf8")) as MainAgentPreference; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  clear(): Promise<void> {
    return serializeByKey(writes, this.file, () => fs.rm(this.file, { force: true }));
  }

  set(value: Omit<MainAgentPreference, "updatedAt">): Promise<void> {
    return serializeByKey(writes, this.file, () =>
      writeJsonAtomic(this.file, { ...value, updatedAt: new Date().toISOString() }));
  }

  async removeAgent(id: string): Promise<(() => Promise<void>) | undefined> {
    const previous = await serializeByKey(writes, this.file, async () => {
      const preference = await this.get();
      if (preference?.mainAgentId !== id) return;
      await fs.rm(this.file, { force: true });
      return preference;
    });
    if (!previous) return;
    return () => serializeByKey(writes, this.file, async () => {
      if (!await this.get()) await writeJsonAtomic(this.file, previous);
    });
  }
}
