import fs from "node:fs/promises";
import path from "node:path";
import { getUserSessionsPath } from "@yoplai/extension-multi-user/isolation";
import { z } from "zod";
import { writeJsonAtomic } from "../util/atomic-write.js";
import { serializeByKey } from "../util/serialize.js";

const tabSchema = z.object({ thread: z.string().min(1).nullable() });
export const agentFocusSchema = tabSchema.extend({ agentId: z.string().min(1) });
const savedTabSchema = tabSchema.extend({ at: z.number().optional() });
const stateSchema = z.custom<Record<string, z.infer<typeof savedTabSchema>>>((value) =>
  !!value && typeof value === "object" && !Array.isArray(value) &&
  Object.values(value).every((tab) => savedTabSchema.safeParse(tab).success));
const writes = new Map<string, Promise<void>>();

export function agentFocusState(dataDir: string, userId?: string, focus?: z.infer<typeof agentFocusSchema>) {
  if (userId !== undefined && !/^[a-zA-Z0-9_-]{1,100}$/.test(userId)) throw new Error("Invalid user id");
  const file = path.join(path.dirname(getUserSessionsPath(userId, dataDir)), "agent-focus.json");
  return serializeByKey(writes, file, async () => {
    const saved = await fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    const state = saved === undefined ? {} : stateSchema.parse(JSON.parse(saved));
    if (focus) {
      const { agentId, thread } = focus;
      // Strictly newest, so two saves in the same millisecond still order by write.
      const at = Math.max(Date.now(), ...Object.values(state).map((tab) => (tab.at ?? 0) + 1));
      await writeJsonAtomic(file, { ...state, [agentId]: { thread, at } });
    }
    return state;
  });
}
