import { Hono, type Context } from "hono";
import { fileListItem, uploadProjectFile } from "../chat-projects/file-http.js";
import { isSafeChatProjectId } from "../chat-projects/store.js";
import { parseDurableWebSend, type WebSender } from "../durable/contract.js";
import type { DurableWeb } from "../durable/web.js";
import { feedWindowQuery } from "../server/feed-query.js";
import { canUseRooms } from "./access.js";
import type { RoomStore, RoomSummary } from "./store.js";

export function createRoomRoutes(deps: {
  getUserId: (c: Context) => Promise<string | undefined>;
  getRooms: (c: Context) => RoomStore;
  getDurableWeb: (c: Context) => DurableWeb;
  isMultiUser: () => boolean;
  getSender: (c: Context) => Promise<WebSender>;
  canAccessAgent: (c: Context, agentId: string) => Promise<boolean>;
}) {
  const routes = new Hono();

  async function principal(c: Context) {
    const userId = await deps.getUserId(c);
    if (await canUseRooms(userId, deps.isMultiUser())) return userId ?? "local";
  }

  routes.get("/rooms", async (c) => {
    const userId = await principal(c);
    if (userId === undefined) return c.json({ error: "forbidden" }, 403);
    return c.json({ items: await deps.getRooms(c).list(userId) });
  });

  function roomRoute(
    action: (c: Context, rooms: RoomStore, room: RoomSummary, userId: string) => Response | Promise<Response>,
    ownerOnly = false,
  ) {
    return async (c: Context) => {
      const rooms = deps.getRooms(c);
      const userId = await principal(c);
      if (userId === undefined) return c.json({ error: "forbidden" }, 403);
      const room = await rooms.resolve(c.req.param("roomId") ?? "", userId);
      if (!room) return notFound(c);
      if (ownerOnly && room.role !== "owner") return c.json({ error: "Room owner required" }, 403);
      return action(c, rooms, room, userId);
    };
  }

  routes.get("/rooms/:roomId", roomRoute((c, rooms, room) =>
    c.json({ ...room, ...rooms.participants(room.id) })));

  routes.get("/rooms/:roomId/channels", roomRoute((c, rooms, room) =>
    c.json({ items: rooms.channelBindings(room.id) })));

  routes.put("/rooms/:roomId/channels", roomRoute(async (c, rooms, room, userId) => {
    const body = await c.req.json().catch(() => null);
    const { surface, workspace, channelId } = body ?? {};
    if ((surface !== "slack" && surface !== "mattermost" && surface !== "discord") ||
        typeof workspace !== "string" || !workspace.trim() ||
        typeof channelId !== "string" || !channelId.trim()) {
      return c.json({ error: "Valid surface, workspace and channelId required" }, 400);
    }
    const address = { surface, workspace, channelId } as const;
    const conflict = () => c.json({ error: "Channel is already bound to another room" }, 409);
    const existing = rooms.channelBinding(address);
    if (existing) return existing.roomId === room.id ? c.json(existing) : conflict();
    const durable = deps.getDurableWeb(c);
    if (!await durable.verifyRoomChannel(room.id, deps.isMultiUser() ? userId : undefined, address)) {
      return c.json({ error: "Channel could not be verified" }, 400);
    }
    if (rooms.roleOf(room.id, userId) !== "owner") return notFound(c);
    const binding = rooms.bindChannel(room.id, userId, address, durable.now());
    return binding.roomId === room.id ? c.json(binding) : conflict();
  }, true));

  routes.delete("/rooms/:roomId/channels/:bindingId", roomRoute(async (c, rooms, room) =>
    await rooms.unbindChannel(room.id, c.req.param("bindingId") ?? "")
      ? c.json({ ok: true }) : c.json({ error: "Binding not found" }, 404), true));

  routes.get("/rooms/:roomId/files", roomRoute(async (c, rooms, room, userId) => {
    const files = await rooms.projects(room.ownerUserId).listFiles(room.id);
    if (!rooms.mayAccess(room.id, userId)) return notFound(c);
    return c.json({ items: files.map(fileListItem) });
  }));

  routes.get("/rooms/:roomId/files/:fileId", roomRoute(async (c, rooms, room, userId) => {
    const download = await rooms.projects(room.ownerUserId).downloadFile(room.id, c.req.param("fileId") ?? "");
    if (!rooms.mayAccess(room.id, userId)) return notFound(c);
    if (!download) return c.json({ error: "File not found" }, 404);
    const { file, bytes } = download;
    const name = file.name.replace(/[^\x20-\x7e]|["\\/]/g, "_");
    c.header("Content-Type", file.mimeType);
    c.header("Content-Disposition", `attachment; filename="${name}"`);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Cache-Control", "private, no-store");
    return c.body(bytes);
  }));

  routes.post("/rooms/:roomId/files", roomRoute((c, rooms, room, userId) =>
    uploadProjectFile(c, rooms.projects(room.ownerUserId), room.id, () => rooms.mayAccess(room.id, userId))));

  routes.delete("/rooms/:roomId/files/:fileId", roomRoute(async (c, rooms, room, userId) => {
    const fileId = c.req.param("fileId") ?? "";
    const deleted = isSafeChatProjectId(fileId) &&
      await rooms.projects(room.ownerUserId).deleteFile(room.id, fileId, () => rooms.mayAccess(room.id, userId));
    return deleted ? c.json({ ok: true }) : c.json({ error: "File not found" }, 404);
  }));

  routes.post("/rooms/:roomId/members", roomRoute(async (c, rooms, room, userId) => {
    const body = await c.req.json().catch(() => null);
    if (typeof body?.userId !== "string" || !await canUseRooms(body.userId, deps.isMultiUser())) {
      return c.json({ error: "Eligible user required" }, 400);
    }
    if (rooms.roleOf(room.id, userId) !== "owner") return notFound(c);
    rooms.addMember(room.id, body.userId);
    return c.json({ ok: true });
  }, true));

  routes.delete("/rooms/:roomId/members/:userId", roomRoute((c, rooms, room) => {
    const target = c.req.param("userId") ?? "";
    if (target === room.ownerUserId) return c.json({ error: "Cannot remove the room owner" }, 400);
    rooms.removeMember(room.id, target);
    return c.json({ ok: true });
  }, true));

  async function changeAgent(c: Context, rooms: RoomStore, room: RoomSummary, agentId: unknown, add: boolean) {
    if (typeof agentId !== "string" || (add && !await deps.canAccessAgent(c, agentId))) {
      return c.json({ error: "Accessible agent required" }, 400);
    }
    if (rooms.roleOf(room.id, room.ownerUserId) !== "owner") return notFound(c);
    if (add) rooms.addAgent(room.id, agentId);
    else await rooms.removeAgent(room.id, agentId);
    return c.json({ ok: true });
  }

  routes.post("/rooms/:roomId/agents", roomRoute(async (c, rooms, room) => {
    const body = await c.req.json().catch(() => null);
    return changeAgent(c, rooms, room, body?.agentId, true);
  }, true));

  routes.delete("/rooms/:roomId/agents/:agentId", roomRoute((c, rooms, room) =>
    changeAgent(c, rooms, room, c.req.param("agentId"), false), true));

  routes.post("/rooms/:roomId/agents/:agentId/stop", roomRoute(async (c, rooms, room, userId) => {
    const agentId = c.req.param("agentId") ?? "";
    if (!rooms.membership(room.id, agentId)) return notFound(c);
    const text = await c.req.text();
    let body: { runId?: unknown };
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      return c.json({ error: "Invalid stop request" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        (body.runId !== undefined && (typeof body.runId !== "string" || !body.runId))) {
      return c.json({ error: "Supply a valid runId or omit it" }, 400);
    }
    const result = await deps.getDurableWeb(c).stopRoom(room.id, agentId, userId, body.runId);
    return result ? c.json(result) : notFound(c);
  }));

  routes.post("/rooms/:roomId/messages", roomRoute(async (c, rooms, room, userId) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "Invalid room message" }, 400);
    const parsed = parseDurableWebSend(body, { allowAttachments: false });
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    if ("stop" in parsed) return c.json({ error: "Rooms do not support stop commands" }, 400);
    const author = await deps.getSender(c);
    if (!rooms.mayAccess(room.id, userId)) return notFound(c);
    const { clientSendId, message } = parsed.input;
    const { row, duplicate } = rooms.append(room.id, "web:" + author.id + ":" + clientSendId, author, message);
    return c.json({ id: row.id, seq: row.seq, duplicate });
  }));

  routes.get("/rooms/:roomId/feed", roomRoute((c, rooms, room) => {
    const query = feedWindowQuery(c.req);
    if ("error" in query) return c.json(query, 400);
    const window = rooms.window(room.id, query.limit, query.selector);
    return window ? c.json(window) : c.json({ error: "Message not found" }, 404);
  }));

  routes.get("/rooms/:roomId/feed/messages/:messageId", roomRoute(async (c, rooms, room, userId) => {
    const result = rooms.get(room.id, c.req.param("messageId") ?? "");
    if (!result) return c.json({ error: "Message not found" }, 404);
    const { detail, source } = result;
    if (source) {
      const trace = await deps.getDurableWeb(c).roomDetail(room.id, source.agentId, source.ref);
      if (!rooms.mayAccess(room.id, userId)) return notFound(c);
      if (trace) {
        detail.reasoning = trace.reasoning;
        detail.toolCalls = trace.toolCalls;
      }
    }
    return c.json(detail);
  }));

  return routes;
}

function notFound(c: Context) {
  return c.json({ error: "Room not found" }, 404);
}
