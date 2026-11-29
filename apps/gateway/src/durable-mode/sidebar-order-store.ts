import fs from "node:fs/promises";
import path from "node:path";
import { getUserSessionsPath } from "@yoplai/extension-multi-user/isolation";
import { z } from "zod";
import { writeJsonAtomic } from "../util/atomic-write.js";
import { serializeByKey } from "../util/serialize.js";

const agentIdsSchema = z.array(z.string().min(1));
const sidebarGroupSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  name: z.string().trim().min(1).max(40),
  agentIds: agentIdsSchema,
});

export const sidebarOrderSchema = z.object({
  agentIds: agentIdsSchema,
  pinned: agentIdsSchema.optional(),
  groups: z.array(sidebarGroupSchema).optional(),
  updatedAt: z.string().datetime({ offset: true }).refine((value) => Number.isFinite(Date.parse(value))).optional(),
});
export type SidebarOrder = z.infer<typeof sidebarOrderSchema>;
export type SidebarGroup = z.infer<typeof sidebarGroupSchema>;
const writes = new Map<string, Promise<void>>();

export class SidebarOrderStore {
  private readonly file: string;

  constructor(dataDir: string, userId?: string) {
    if (userId !== undefined && !/^[a-zA-Z0-9_-]{1,100}$/.test(userId)) throw new Error("Invalid user id");
    this.file = path.join(path.dirname(getUserSessionsPath(userId, dataDir)), "sidebar-order.json");
  }

  async read(): Promise<SidebarOrder> {
    try {
      return sidebarOrderSchema.parse(JSON.parse(await fs.readFile(this.file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { agentIds: [] };
      throw error;
    }
  }

  update(change: (current: SidebarOrder) => SidebarOrder): Promise<SidebarOrder> {
    return serializeByKey(writes, this.file, async () => {
      const current = await this.read();
      const next = change(current);
      if (next !== current) await writeJsonAtomic(this.file, next);
      return next;
    });
  }

  async removeAgent(id: string): Promise<(() => Promise<void>) | undefined> {
    let previous: SidebarOrder | undefined;
    const removed = await this.update((current) => {
      if (!sidebarReferencesAgent(current, id)) return current;
      previous = current;
      const without = (ids: string[]) => ids.filter((agent) => agent !== id);
      return {
        agentIds: without(current.agentIds),
        pinned: current.pinned && without(current.pinned),
        groups: current.groups?.map((group) => ({ ...group, agentIds: without(group.agentIds) })),
        updatedAt: new Date().toISOString(),
      };
    });
    const restore = previous;
    if (!restore) return;
    return async () => {
      await this.update((current) => JSON.stringify(current) === JSON.stringify(removed) ? restore : current);
    };
  }
}

export function sidebarReferencesAgent(layout: SidebarOrder, id: string): boolean {
  return layout.agentIds.includes(id) || !!layout.pinned?.includes(id) ||
    !!layout.groups?.some((group) => group.agentIds.includes(id));
}
