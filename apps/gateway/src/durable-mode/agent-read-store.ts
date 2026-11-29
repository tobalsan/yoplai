import fs from "node:fs/promises";
import path from "node:path";
import { getUserSessionsPath } from "@yoplai/extension-multi-user/isolation";
import { z } from "zod";
import { writeJsonAtomic } from "../util/atomic-write.js";
import { serializeByKey } from "../util/serialize.js";

const timestamp = z.number().int().nonnegative();
const seenAtSchema = z.custom<Record<string, number>>((value) =>
  !!value && typeof value === "object" && !Array.isArray(value) &&
  Object.values(value).every((mark) => timestamp.safeParse(mark).success));
const stateSchema = z.object({ baselineAt: timestamp, seenAt: seenAtSchema });
export const agentReadSchema = z.object({ agentId: z.string().min(1), seenAt: timestamp });
const writes = new Map<string, Promise<void>>();

export function agentReadState(dataDir: string, userId?: string, mark?: z.infer<typeof agentReadSchema>) {
  if (userId !== undefined && !/^[a-zA-Z0-9_-]{1,100}$/.test(userId)) throw new Error("Invalid user id");
  const file = path.join(path.dirname(getUserSessionsPath(userId, dataDir)), "agent-read.json");
  return serializeByKey(writes, file, async () => {
    const saved = await fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    const state = saved === undefined
      ? { baselineAt: Date.now(), seenAt: {} as Record<string, number> }
      : stateSchema.parse(JSON.parse(saved));
    const newer = mark && mark.seenAt > (Object.hasOwn(state.seenAt, mark.agentId) ? state.seenAt[mark.agentId] : 0);
    if (newer) state.seenAt = { ...state.seenAt, [mark.agentId]: mark.seenAt };
    if (saved === undefined || newer) await writeJsonAtomic(file, state);
    return state;
  });
}

export function agentSeenAt(read: z.infer<typeof stateSchema>, agentId: string) {
  return Math.max(Object.hasOwn(read.seenAt, agentId) ? read.seenAt[agentId] : 0, read.baselineAt);
}
