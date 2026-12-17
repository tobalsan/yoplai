import { Hono, type Context } from "hono";
import { roomMentions, UserFacingError } from "@mage/shared";
import { assertCliRuntimeRun } from "../agent-management/cli-runtimes.js";
import { z } from "zod";
import { listDashboardRecipients } from "../canvas/http-auth.js";
import { fileListItem, uploadProjectFile } from "../chat-projects/file-http.js";
import { deleteChatProject, validName } from "../chat-projects/routes.js";
import { getAgent, getAgents } from "../config/index.js";
import { isSafeChatProjectId } from "../chat-projects/store.js";
import { parseDurableWebSend, type WebSender } from "../durable/contract.js";
import { ingressFence } from "../durable-mode/fence.js";
import type { DurableWeb } from "../durable/web.js";
import { feedWindowQuery } from "../server/feed-query.js";
import type { RoomMessageAttachment } from "./projection.js";
import { canUseRooms, roomPerson } from "./access.js";
import { RoomAgentConflict, type RoomAgentInput, type RoomStore, type RoomSummary } from "./store.js";
import { AVATAR_MIME_TYPES, MAX_AVATAR_BYTES } from "../server/agent-avatar.js";
import { lentAvatar, PeerOfflineError, ROOM_FRAME_BYTES, type RoomPeer, type RoomPeerHub } from "./peer-hub.js";

const roomFileRefs = z.array(z.object({ fileId: z.string().min(1) }));
const accessMode = z.enum(["read", "write"]);
const sharing = z.object({ shares: z.array(z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user"), id: z.string().min(1), mode: accessMode }).strict(),
  z.object({ kind: z.literal("all"), mode: accessMode }).strict(),
])) }).strict();
const roleRank = { read: 1, write: 2, owner: 3 } as const;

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
    if (canUseRooms(userId, deps.isMultiUser())) return userId ?? "local";
  }

  routes.get("/rooms", async (c) => {
    const userId = await principal(c);
    if (userId === undefined) return c.json({ error: "forbidden" }, 403);
    return c.json({ items: await deps.getRooms(c).list(userId, { archived: c.req.query("archived") === "1" }) });
  });

  routes.post("/rooms", async (c) => {
    const userId = await principal(c);
    if (userId === undefined) return c.json({ error: "forbidden" }, 403);
    const body = await c.req.json().catch(() => null);
    if (!validName(body?.name)) return c.json({ error: "Invalid room name" }, 400);
    const agentIds: unknown = body.agentIds === undefined ? [] : body.agentIds;
    if (!Array.isArray(agentIds) || new Set(agentIds).size !== agentIds.length ||
        !agentIds.every((id): id is string => typeof id === "string")) {
      return c.json({ error: "Unique accessible agents required" }, 400);
    }
    const rooms = deps.getRooms(c);
    const members: RoomAgentInput[] = [];
    try {
      for (const agentId of agentIds) {
        const member = await agentForRoom(c, rooms, userId, agentId);
        if (!member) return c.json({ error: "Accessible agent required" }, 400);
        members.push(member);
      }
      return c.json(await rooms.create(userId, body.name, members), 201);
    } catch (error) {
      if (error instanceof RoomAgentConflict) return c.json({ error: error.message }, 409);
      if (error instanceof RoomAgentUnavailable) return c.json({ error: error.message }, 400);
      throw error;
    }
  });

  async function agentForRoom(c: Context, rooms: RoomStore, owner: string, agentId: string): Promise<RoomAgentInput | undefined> {
    try {
      const borrowed = await rooms.linked?.prepareMember(owner, agentId);
      if (borrowed) return borrowed;
    } catch (error) {
      if (error instanceof RoomAgentConflict) throw error;
      throw new RoomAgentUnavailable(error instanceof Error ? error.message : "Accessible agent required");
    }
    if (await deps.canAccessAgent(c, agentId)) return agentId;
  }

  function roomRoute(
    action: (c: Context, rooms: RoomStore, room: RoomSummary, userId: string) => Response | Promise<Response>,
    minimumRole: RoomSummary["role"] = "read",
  ) {
    return async (c: Context) => {
      const rooms = deps.getRooms(c);
      const userId = await principal(c);
      if (userId === undefined) return c.json({ error: "forbidden" }, 403);
      const room = await rooms.resolve(c.req.param("roomId") ?? "", userId);
      if (!room) return notFound(c);
      if (roleRank[room.role] < roleRank[minimumRole]) return c.json({ error: "Insufficient room access" }, 403);
      try {
        return await action(c, rooms, room, userId);
      } catch (error) {
        if (error instanceof PeerOfflineError) return c.json({ error: error.message }, 409);
        throw error;
      }
    };
  }

  routes.get("/rooms/recipients", async (c) => {
    if (await principal(c) === undefined) return c.json({ error: "forbidden" }, 403);
    return c.json({ users: await listDashboardRecipients() });
  });

  routes.get("/rooms/borrowable-agents", async (c) => {
    const userId = await principal(c);
    if (userId === undefined) return c.json({ error: "forbidden" }, 403);
    return c.json({ items: deps.getDurableWeb(c).roomPeers.borrowableAgents(userId) });
  });

  /** Fetches the lender's stored image over the device link. Any failure is a 404, which an `<img>` shows as its default. */
  async function lentAvatarResponse(c: Context, hub: RoomPeerHub, lender: { peer: RoomPeer; agent: string } | undefined) {
    const missing = () => c.body(null, 404, { "Cache-Control": "no-store" });
    if (!lender) return missing();
    try {
      const reply = await hub.request<{ mime?: unknown; data?: unknown }>(lender.peer.key, { op: "room_avatar", agent: lender.agent });
      const { mime, data } = reply ?? {};
      if (typeof mime !== "string" || !Object.values(AVATAR_MIME_TYPES).includes(mime) || typeof data !== "string") return missing();
      const bytes = Buffer.from(data, "base64");
      if (bytes.length === 0 || bytes.length > MAX_AVATAR_BYTES) return missing();
      return c.body(bytes, 200, {
        "Content-Type": mime, "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox",
        "Cache-Control": "private, max-age=3600", Vary: "Cookie, Authorization",
      });
    } catch {
      return missing();
    }
  }

  routes.get("/rooms/borrowable-avatar", async (c) => {
    const userId = await principal(c);
    if (userId === undefined) return c.json({ error: "forbidden" }, 403);
    const hub = deps.getDurableWeb(c).roomPeers;
    return lentAvatarResponse(c, hub, hub.lender(userId, c.req.query("agent") ?? ""));
  });

  routes.get("/rooms/:roomId/agent-avatar", roomRoute((c, rooms, room) => {
    const wireId = c.req.query("agent") ?? "";
    const member = rooms.memberships(room.id).find((member) => member.agentId === wireId && member.peer && rooms.present(member));
    return lentAvatarResponse(c, deps.getDurableWeb(c).roomPeers, member && rooms.linked?.lender(member));
  }));

  routes.get("/rooms/:roomId", roomRoute((c, rooms, room) => {
    const shares = rooms.shares(room.id);
    const owner = roomPerson(room.ownerUserId);
    const people = [owner, ...shares.flatMap((share) =>
      share.kind === "user" && share.id !== owner.id ? [roomPerson(share.id)] : [])];
    const members = rooms.memberships(room.id);
    const agents = members.filter((member) => rooms.present(member)).map((member) => {
      const id = member.agentId;
      if (!member.peer) return { id, name: getAgent(id)?.name ?? id };
      const { name = id, description, avatar, avatarVersion } = rooms.linked?.advertised(member) ?? {};
      return {
        id, name, ...(description && { description }), borrowed: true,
        ...lentAvatar({ avatar }, avatarVersion, id, `/api/rooms/${room.id}/agent-avatar`),
      };
    });
    return c.json({
      ...room, owner: { id: owner.id, name: owner.name }, shares, people, agents,
      ...(members.length > 0 && !agents.length && { hasAgents: true }),
    });
  }));

  routes.patch("/rooms/:roomId/sharing", roomRoute(async (c, rooms, room, userId) => {
    const parsed = sharing.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_shares" }, 400);
    const recipients = new Set((await listDashboardRecipients()).map(({ id }) => id));
    const keys = new Set<string>();
    for (const share of parsed.data.shares) {
      const key = share.kind === "all" ? "all" : "user:" + share.id;
      if (keys.has(key) || (share.kind === "user" && !recipients.has(share.id))) {
        return c.json({ error: "invalid_shares" }, 400);
      }
      keys.add(key);
    }
    if (rooms.roleOf(room.id, userId) !== "owner") return notFound(c);
    rooms.replaceShares(room.id, parsed.data.shares);
    return c.json({ shares: rooms.shares(room.id) });
  }, "owner"));

  routes.delete("/rooms/:roomId", roomRoute(async (c, rooms, room, userId) => {
    const deleted = await deleteChatProject(room.id, deps.isMultiUser() ? userId : undefined,
      getAgents().map((agent) => agent.id), (id, owner) => rooms.deleteRoom(id, owner));
    return deleted ? c.json({ ok: true }) : notFound(c);
  }, "owner"));

  for (const section of ["instructions", "notes"] as const) {
    routes.get("/rooms/:roomId/" + section, roomRoute(async (c, rooms, room, userId) => {
      const store = rooms.projects(room.ownerUserId);
      const text = section === "notes" ? await store.getNotes(room.id) : (await store.get(room.id))?.instructions ?? "";
      return rooms.mayAccess(room.id, userId) ? c.json({ text }) : notFound(c);
    }));
    routes.put("/rooms/:roomId/" + section, roomRoute(async (c, rooms, room, userId) => {
      const body = await c.req.json().catch(() => null);
      if (typeof body?.text !== "string") return c.json({ error: "Text must be a string" }, 400);
      const mayWrite = () => {
        const role = rooms.roleOf(room.id, userId);
        return role === "owner" || role === "write";
      };
      const store = rooms.projects(room.ownerUserId);
      const saved = section === "notes"
        ? await store.putNotes(room.id, body.text, mayWrite)
        : await store.update(room.id, { instructions: body.text }, mayWrite);
      if (saved) return c.json({ text: body.text });
      if (rooms.roleOf(room.id, userId) === "read") return c.json({ error: "Insufficient room access" }, 403);
      return notFound(c);
    }, "write"));
  }

  routes.on(["PUT", "DELETE"], "/rooms/:roomId/pin", roomRoute((c, rooms, room, userId) => {
    const pinned = c.req.method === "PUT";
    rooms.setPinned(room.id, userId, pinned);
    return c.json({ ok: true, pinned });
  }));
  routes.on(["PUT", "DELETE"], "/rooms/:roomId/archive", roomRoute((c, rooms, room) => {
    const archived = c.req.method === "PUT";
    rooms.setArchived(room.id, archived);
    return c.json({ ok: true, archived });
  }, "owner"));
  routes.put("/rooms/:roomId/read", roomRoute(async (c, rooms, room, userId) => {
    const body = await c.req.json().catch(() => null);
    if (!Number.isSafeInteger(body?.seq) || body.seq < 0) return c.json({ error: "Invalid room sequence" }, 400);
    if (!rooms.mayAccess(room.id, userId)) return notFound(c);
    rooms.markRead(room.id, userId, body.seq);
    return c.json({ ok: true });
  }));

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
  }, "owner"));

  routes.delete("/rooms/:roomId/channels/:bindingId", roomRoute(async (c, rooms, room) =>
    await rooms.unbindChannel(room.id, c.req.param("bindingId") ?? "")
      ? c.json({ ok: true }) : c.json({ error: "Binding not found" }, 404), "owner"));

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
    const mode = accessMode.safeParse(body?.mode === undefined ? "read" : body.mode);
    if (!mode.success || typeof body?.userId !== "string" || !canUseRooms(body.userId, deps.isMultiUser())) {
      return c.json({ error: "Eligible user required" }, 400);
    }
    if (rooms.roleOf(room.id, userId) !== "owner") return notFound(c);
    rooms.addMember(room.id, body.userId, mode.data);
    return c.json({ ok: true });
  }, "owner"));

  routes.delete("/rooms/:roomId/members/:userId", roomRoute((c, rooms, room, userId) => {
    const target = c.req.param("userId") ?? "";
    if (room.role !== "owner" && target !== userId) return c.json({ error: "Room owner required" }, 403);
    if (target === room.ownerUserId) return c.json({ error: "Cannot remove the room owner" }, 400);
    if (!rooms.removeMember(room.id, target) && target === userId) {
      return c.json({ error: "No personal room share" }, 400);
    }
    return c.json({ ok: true });
  }));

  async function changeAgent(c: Context, rooms: RoomStore, room: RoomSummary, agentId: unknown, add: boolean) {
    if (typeof agentId !== "string") return c.json({ error: "Accessible agent required" }, 400);
    const member = add ? await agentForRoom(c, rooms, room.ownerUserId, agentId) : undefined;
    if (add && !member) return c.json({ error: "Accessible agent required" }, 400);
    if (rooms.roleOf(room.id, room.ownerUserId) !== "owner") return notFound(c);
    if (member) rooms.addAgent(room.id, member);
    else await rooms.removeAgent(room.id, agentId);
    return c.json({ ok: true });
  }

  routes.post("/rooms/:roomId/agents", roomRoute(async (c, rooms, room) => {
    const body = await c.req.json().catch(() => null);
    try {
      return await changeAgent(c, rooms, room, body?.agentId, true);
    } catch (error) {
      if (error instanceof RoomAgentConflict) return c.json({ error: error.message }, 409);
      if (error instanceof RoomAgentUnavailable) return c.json({ error: error.message }, 400);
      throw error;
    }
  }, "owner"));

  routes.delete("/rooms/:roomId/agents/:agentId", roomRoute((c, rooms, room) =>
    changeAgent(c, rooms, room, c.req.param("agentId"), false), "owner"));

  async function stopAgent(c: Context, rooms: RoomStore, room: RoomSummary, userId: string, threadId?: string) {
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
    const result = await deps.getDurableWeb(c).stopRoom(room.id, agentId, userId, body.runId, threadId);
    if (result && "forbidden" in result) return c.json({ error: "Only the run starter or room owner can stop this run" }, 403);
    return result ? c.json(result) : notFound(c);
  }

  async function runOf(c: Context, rooms: RoomStore, room: RoomSummary, userId: string, threadId?: string) {
    const run = await deps.getDurableWeb(c).roomRun(room.id, c.req.param("agentId") ?? "", threadId);
    return run && rooms.mayAccess(room.id, userId) ? c.json(run) : notFound(c);
  }

  async function cancelMention(c: Context, room: RoomSummary, userId: string, threadId?: string) {
    const result = await deps.getDurableWeb(c).cancelRoomMention(
      room.id, c.req.param("agentId") ?? "", c.req.param("messageId") ?? "", userId, threadId,
    );
    if (result === "cancelled") return c.json({ ok: true });
    if (result === "forbidden") return c.json({ error: "Only the message author or room owner can cancel this request" }, 403);
    if (result === "conflict") return c.json({ error: "Mention is no longer queued" }, 409);
    return notFound(c);
  }

  routes.post("/rooms/:roomId/agents/:agentId/stop", roomRoute((c, rooms, room, userId) => stopAgent(c, rooms, room, userId)));

  routes.get("/rooms/:roomId/agents/:agentId/run", roomRoute((c, rooms, room, userId) => runOf(c, rooms, room, userId)));

  async function memberMessage(c: Context, rooms: RoomStore, room: RoomSummary, userId: string) {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "Invalid room message" }, 400);
    const { attachments: fileRefs, ...send } = body;
    const refs = roomFileRefs.optional().safeParse(fileRefs);
    if (!refs.success) return c.json({ error: "Invalid room file references" }, 400);
    const parsed = parseDurableWebSend(send, { allowAttachments: false });
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    if ("stop" in parsed) return c.json({ error: "Rooms do not support stop commands" }, 400);
    const attachments: RoomMessageAttachment[] = [];
    if (refs.data?.length) {
      const files = await rooms.projects(room.ownerUserId).listFiles(room.id);
      if (!rooms.mayAccess(room.id, userId)) return notFound(c);
      const byId = new Map(files.map((file) => [file.id, file]));
      for (const fileId of new Set(refs.data.map((ref) => ref.fileId))) {
        const file = byId.get(fileId);
        if (!file) return c.json({ error: "Unknown room file" }, 400);
        attachments.push({ fileId, filename: file.name, mimeType: file.mimeType });
      }
      // Leave space for the row and its linked-room frame. Only message text can be truncated by replication.
      if (Buffer.byteLength(JSON.stringify(attachments)) > ROOM_FRAME_BYTES / 2) {
        return c.json({ error: "Too many room file references" }, 400);
      }
    }
    const author = await deps.getSender(c);
    if (!rooms.mayAccess(room.id, userId)) return notFound(c);
    if (rooms.isArchived(room.id)) return c.json({ error: "Room is archived" }, 409);
    return { author, producerId: "web:" + author.id + ":" + parsed.input.clientSendId, message: parsed.input.message, attachments };
  }

  async function submitMessage(c: Context, rooms: RoomStore, room: RoomSummary, userId: string, threadId?: string) {
    const release = await ingressFence.enter(userId);
    try {
      const input = await memberMessage(c, rooms, room, userId);
      if (input instanceof Response) return input;
      // Room runs use a service principal, so the author of the mention is checked here.
      const mentioned = roomMentions(input.message, rooms.memberships(room.id).map(({ agentId }) => agentId));
      try {
        for (const agentId of mentioned) {
          const agent = getAgent(agentId);
          if (agent) await assertCliRuntimeRun(agent, { actorKind: "user", actorUserId: userId });
        }
      } catch (error) {
        if (error instanceof UserFacingError) return c.json({ error: error.message }, 403);
        throw error;
      }
      const { row, duplicate } = rooms.append(room.id, input.producerId, input.author, input.message, { kind: "user", attachments: input.attachments }, threadId);
      return c.json({ id: row.id, seq: row.seq, duplicate });
    } finally {
      release();
    }
  }

  routes.post("/rooms/:roomId/messages", roomRoute(submitMessage));

  routes.delete("/rooms/:roomId/messages/:messageId/mentions/:agentId", roomRoute((c, _rooms, room, userId) =>
    cancelMention(c, room, userId)));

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
        if (trace.parts) detail.parts = trace.parts;
      }
    }
    return c.json(detail);
  }));

  function threadRoute(action: (c: Context, rooms: RoomStore, room: RoomSummary, userId: string, threadId: string) => Response | Promise<Response>) {
    return roomRoute((c, rooms, room, userId) => {
      const threadId = c.req.param("threadId") ?? "";
      return rooms.thread(room.id, threadId) ? action(c, rooms, room, userId, threadId) : c.json({ error: "Thread not found" }, 404);
    });
  }

  routes.post("/rooms/:roomId/threads", roomRoute(async (c, rooms, room, userId) => {
    const text = await c.req.text();
    let body: { messageId?: unknown };
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      return c.json({ error: "Invalid thread request" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        (body.messageId !== undefined && (typeof body.messageId !== "string" || !body.messageId))) {
      return c.json({ error: "Supply a valid messageId or omit it" }, 400);
    }
    const starter = await deps.getSender(c);
    if (!rooms.mayAccess(room.id, userId)) return notFound(c);
    const thread = rooms.createThread(room.id, starter, body.messageId);
    return thread ? c.json(thread, 201) : c.json({ error: "Message not found" }, 404);
  }));

  routes.get("/rooms/:roomId/threads", roomRoute((c, rooms, room) => c.json({ items: rooms.threads(room.id) })));

  routes.get("/rooms/:roomId/threads/:threadId/feed", threadRoute((c, rooms, room, _userId, threadId) => {
    const query = feedWindowQuery(c.req);
    if ("error" in query) return c.json(query, 400);
    const window = rooms.window(room.id, query.limit, query.selector, threadId);
    return window ? c.json(window) : c.json({ error: "Message not found" }, 404);
  }));

  routes.get("/rooms/:roomId/threads/:threadId/feed/messages/:messageId", threadRoute(async (c, rooms, room, userId, threadId) => {
    const result = rooms.get(room.id, c.req.param("messageId") ?? "", threadId);
    if (!result) return c.json({ error: "Message not found" }, 404);
    const { detail, source } = result;
    if (source) {
      const trace = await deps.getDurableWeb(c).roomDetail(room.id, source.agentId, source.ref, threadId);
      if (!rooms.mayAccess(room.id, userId)) return notFound(c);
      if (trace) {
        detail.reasoning = trace.reasoning;
        detail.toolCalls = trace.toolCalls;
        if (trace.parts) detail.parts = trace.parts;
      }
    }
    return c.json(detail);
  }));

  routes.post("/rooms/:roomId/threads/:threadId/messages", threadRoute(submitMessage));

  routes.post("/rooms/:roomId/threads/:threadId/close", threadRoute(async (c, rooms, room, userId, threadId) => {
    const body = await c.req.json().catch(() => null);
    if (!Number.isSafeInteger(body?.generation) || body.generation < 1) return c.json({ error: "Supply the thread generation" }, 400);
    if (!rooms.mayAccess(room.id, userId)) return notFound(c);
    const result = rooms.closeThread(room.id, threadId, body.generation);
    if (result.status === "busy") return c.json({ error: "Stop the thread's runs before closing it" }, 409);
    if (result.status === "stale") return c.json({ error: "Thread generation has changed" }, 409);
    return result.status === "closed" ? c.json(result.thread) : c.json({ error: "Thread not found" }, 404);
  }));

  routes.post("/rooms/:roomId/threads/:threadId/agents/:agentId/stop", threadRoute((c, rooms, room, userId, threadId) =>
    stopAgent(c, rooms, room, userId, threadId)));

  routes.get("/rooms/:roomId/threads/:threadId/agents/:agentId/run", threadRoute((c, rooms, room, userId, threadId) =>
    runOf(c, rooms, room, userId, threadId)));

  routes.delete("/rooms/:roomId/threads/:threadId/messages/:messageId/mentions/:agentId", threadRoute((c, _rooms, room, userId, threadId) =>
    cancelMention(c, room, userId, threadId)));

  routes.post("/rooms/:roomId/threads/:threadId/reopen", threadRoute((c, rooms, room, _userId, threadId) =>
    c.json(rooms.reopenThread(room.id, threadId))));

  return routes;
}

function notFound(c: Context) {
  return c.json({ error: "Room not found" }, 404);
}

class RoomAgentUnavailable extends Error {}
