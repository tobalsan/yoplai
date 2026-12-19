import { Hono, type Context } from "hono";
import { z } from "zod";
import type { ArtifactItem } from "@mage/shared";
import { listCapturedArtifacts } from "../mcp-apps/capture.js";
import type { RoomStore } from "../rooms/store.js";

const querySchema = z.object({
  agentId: z.string().min(1).optional(),
  kind: z.enum(["file", "app", "room-file"]).optional(),
  roomId: z.string().min(1).optional(),
  q: z.string().trim().toLowerCase().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(512).optional(),
});
const cursorSchema = z.tuple([z.number(), z.string()]);

function decodeCursor(cursor: string) {
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
  } catch {
    return undefined;
  }
}

function compare(a: Pick<ArtifactItem, "createdAt" | "id">, b: Pick<ArtifactItem, "createdAt" | "id">) {
  return b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function matches(item: ArtifactItem, q: string): boolean {
  const fields = [item.title];
  if (item.kind !== "room-file" && item.threadTitle) fields.push(item.threadTitle);
  if (item.kind === "app") fields.push(item.server, item.tool);
  else fields.push(item.filename);
  return fields.some(field => field.toLowerCase().includes(q));
}

async function roomArtifacts(rooms: RoomStore, principal: string, roomId?: string): Promise<ArtifactItem[]> {
  const selected = roomId ? [await rooms.resolve(roomId, principal)] : await rooms.listAccessibleRooms(principal);
  const items = await Promise.all(selected.map(async (room) => {
    if (!room || room.archived) return [];
    const files = await rooms.projects(room.ownerUserId).listFiles(room.id);
    if (!rooms.mayAccess(room.id, principal)) return [];
    return files.map((file): ArtifactItem => ({
      kind: "room-file", id: "room:" + room.id + ":" + file.id, title: file.name,
      createdAt: file.createdAt, roomId: room.id, roomName: room.name,
      fileId: file.id, filename: file.name, mimeType: file.mimeType, size: file.size,
    }));
  }));
  return items.flat();
}

export function createArtifactRoutes(deps: {
  isMultiUser: () => boolean;
  getUserId: (c: Context) => Promise<string | undefined>;
  canAccessAgent: (c: Context, agentId: string) => Promise<boolean>;
  getThreadTitles: (c: Context, agentId: string, principal: string) => Promise<ReadonlyMap<string, string>>;
}) {
  const routes = new Hono();
  routes.get("/artifacts", async (c) => {
    const userId = await deps.getUserId(c);
    if (!userId && deps.isMultiUser()) return c.json({ error: "Authentication required" }, 401);
    const parsed = querySchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "Invalid artifact query" }, 400);
    const { agentId, kind, roomId, q, limit, cursor } = parsed.data;
    const after = cursor === undefined ? undefined : decodeCursor(cursor);
    if (cursor !== undefined && !after) return c.json({ error: "Invalid artifact cursor" }, 400);

    const principal = userId ?? "local";
    const access = new Map<string, boolean>();
    if (agentId) {
      if (!await deps.canAccessAgent(c, agentId)) return c.json({ error: "Agent access denied" }, 403);
      access.set(agentId, true);
    }
    const captured = (await listCapturedArtifacts(userId)).filter(item => !agentId || item.agentId === agentId);
    for (const id of new Set(captured.map(item => item.agentId))) {
      if (!access.has(id)) access.set(id, await deps.canAccessAgent(c, id));
    }
    const authorized = captured.filter(item => access.get(item.agentId));
    const visible = authorized.filter(item => !roomId && (!kind || item.kind === kind));
    const titles = new Map<string, ReadonlyMap<string, string>>();
    for (const id of new Set(visible.filter(item => item.sessionId.startsWith("thread:")).map(item => item.agentId))) {
      titles.set(id, await deps.getThreadTitles(c, id, principal));
    }
    const items: ArtifactItem[] = visible.map(item => {
      const threadTitle = titles.get(item.agentId)?.get(item.sessionId);
      return threadTitle ? { ...item, threadTitle } : item;
    });
    const rooms = (c.env as { rooms?: RoomStore } | undefined)?.rooms;
    if (rooms && !agentId && (!kind || kind === "room-file")) {
      items.push(...await roomArtifacts(rooms, principal, roomId));
    }

    const matching = (q ? items.filter(item => matches(item, q)) : items).sort(compare);
    const remaining = after ? matching.filter(item => compare(item, { createdAt: after[0], id: after[1] }) > 0) : matching;
    const page = remaining.slice(0, limit);
    const last = page.at(-1);
    const nextCursor = last && remaining.length > limit
      ? Buffer.from(JSON.stringify([last.createdAt, last.id])).toString("base64url")
      : null;
    return c.json({ items: page, total: matching.length, agentTotal: authorized.length, nextCursor }, 200, { "Cache-Control": "no-store" });
  });
  return routes;
}
