import type { FeedDetail, FeedItem, FeedWindow, RoomRunTrace } from "@mage/shared/types";
import { roomMentionId } from "@mage/shared/room-mentions";
import type { ChatProjectFile } from "./chat-projects";
import type { DashboardRecipient, DashboardShare } from "./dashboards";
import type { FeedSelector } from "./feed";
import { apiFetch } from "./core";
import { gatewayApiPath, qualifiedAgentId, rawAgentId, type GatewayName } from "./gateway";

/** Room routes and composer tokens use raw IDs, scoped by a separate gateway name. */
export type RoomRef = { id: string; gateway?: string };
export type RoomRole = "owner" | "write" | "read";
export type RoomSummary = { id: string; name: string; role: RoomRole; ownerUserId: string; archived?: boolean };
export type RoomListRow = RoomSummary & { pinned: boolean; unread: boolean; working: boolean; archivedAt?: number };

export function roomHref({ id, gateway }: RoomRef) {
  return `/rooms/${gateway === undefined ? "" : encodeURIComponent(gateway) + "/"}${encodeURIComponent(id)}`;
}

function roomPath(room: RoomRef, suffix: string) {
  return gatewayApiPath(room.gateway, `/api/rooms/${encodeURIComponent(room.id)}${suffix}`);
}

/** A room, or one of its threads. Feed, message, send, run, stop and cancel routes follow the scope. */
export type RoomScope = RoomRef & { threadId?: string };

function scopedPath(scope: RoomScope, suffix: string) {
  return roomPath(scope, (scope.threadId === undefined ? "" : "/threads/" + encodeURIComponent(scope.threadId)) + suffix);
}

async function roomRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(path, { signal: AbortSignal.timeout(15_000), ...init });
  if (!response.ok) {
    const body = await response.json().catch(() => undefined) as { error?: string; message?: string } | undefined;
    throw Object.assign(new Error(body?.message ?? body?.error ?? `Room request failed (${response.status})`), { status: response.status });
  }
  return response.json();
}

export async function listRooms(gateway: GatewayName, { archived = false } = {}) {
  const { items } = await roomRequest<{ items: RoomListRow[] }>(gatewayApiPath(gateway, archived ? "/api/rooms?archived=1" : "/api/rooms"));
  if (!Array.isArray(items) || items.some((room) => typeof room?.id !== "string" || typeof room.name !== "string")) {
    throw new Error("Invalid room list");
  }
  return gateway === undefined ? items : items.map((room) => ({ ...room, id: rawAgentId(room.id, gateway) }));
}

export function setRoomPin(room: RoomRef, pinned: boolean) {
  return roomRequest<{ pinned: boolean }>(roomPath(room, "/pin"), { method: pinned ? "PUT" : "DELETE" });
}

export function archiveRoom(room: RoomRef, archived: boolean) {
  return roomRequest<{ archived: boolean }>(roomPath(room, "/archive"), { method: archived ? "PUT" : "DELETE" });
}

export async function createRoom(gateway: GatewayName, name: string, agentIds: string[]) {
  const room = await roomRequest<RoomSummary>(gatewayApiPath(gateway, "/api/rooms"), json("POST", {
    name, agentIds: agentIds.map((id) => roomAgentWireId(id, gateway)),
  }));
  return { ...room, id: rawAgentId(room.id, gateway) };
}

function json(method: string, body: unknown): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

/** `description` and `avatar` come from the lending gateway for a borrowed agent. */
export type RoomAgent = { id: string; name: string; borrowed?: boolean; description?: string; avatar?: string };

export function roomAgentMention(agent: RoomAgent) {
  return agent.borrowed ? roomMentionId(agent.id) : agent.id;
}

export function roomAgentGateway(agent: RoomAgent) {
  // The suffix is the device hostname: show the part before the first dot.
  return agent.borrowed ? agent.id.slice(roomAgentMention(agent).length + 1).split(".")[0] : undefined;
}

export function roomAgentLabel(agent: RoomAgent) {
  const gateway = roomAgentGateway(agent);
  return gateway ? `${agent.name} · ${gateway}` : agent.name;
}

// The outer suffix identifies the relay target. Keep the member's own suffix intact.
function roomAgentWireId(id: string, gateway: GatewayName) {
  return id.includes("@") ? qualifiedAgentId(id, gateway) : id;
}

/** A lent agent's image loads from the gateway that lists it, so a gateway-relative URL takes the relay prefix. */
function roomAvatar<T extends { avatar?: string }>(agent: T, gateway: GatewayName): T {
  return agent.avatar?.startsWith("/api/rooms/") ? { ...agent, avatar: gatewayApiPath(gateway, agent.avatar) } : agent;
}

export async function fetchBorrowableRoomAgents(gateway: GatewayName): Promise<RoomAgent[]> {
  const { items } = await roomRequest<{ items: RoomAgent[] }>(gatewayApiPath(gateway, "/api/rooms/borrowable-agents"));
  return (items ?? []).map(({ id, ...profile }) => ({ ...roomAvatar(profile, gateway), id: rawAgentId(id, gateway), borrowed: true }));
}
export type RoomPerson = { id: string; name: string; image?: string | null };
export type RoomDetail = RoomSummary & {
  owner: RoomPerson;
  people: RoomPerson[];
  agents: RoomAgent[];
  hasAgents?: boolean;
  shares: DashboardShare[];
};

export async function fetchRoom(room: RoomRef, signal?: AbortSignal) {
  const detail = await roomRequest<RoomDetail>(roomPath(room, ""), signal ? { signal } : undefined);
  const gateway = room.gateway;
  if (gateway === undefined) return detail;
  const personImage = (person: RoomPerson) => person.image?.startsWith("/api/me/profile/photo?v=")
    ? { ...person, image: gatewayApiPath(gateway, person.image) } : person;
  return { ...detail, id: rawAgentId(detail.id, gateway),
    owner: personImage(detail.owner), people: detail.people.map(personImage),
    agents: detail.agents.map((agent) => ({ ...roomAvatar(agent, gateway), id: rawAgentId(agent.id, gateway) })) };
}

type RoomFeedPayload = Pick<FeedWindow, "roomRuns" | "roomQueued"> & ({ items: FeedItem[] } | { upsert: FeedItem[] });

function rawRoomAgent<T extends { agentId: string }>(record: T, gateway: GatewayName): T {
  return { ...record, agentId: rawAgentId(record.agentId, gateway) };
}

function normalizeRoomMessage<T extends FeedItem>(row: T, gateway: GatewayName): T {
  return gateway !== undefined && row.role === "user" && row.mentions
    ? { ...row, mentions: row.mentions.map((mention) => rawRoomAgent(mention, gateway)) } : row;
}

/** The relay qualifies agent IDs in snapshots and deltas, while message text contains raw @tokens. */
export function normalizeRoomFeed<T extends RoomFeedPayload>(payload: T, gateway: GatewayName): T {
  if (gateway === undefined) return payload;
  const items = (rows: FeedItem[]) => rows.map((row) => normalizeRoomMessage(row, gateway));
  const metadata = { ...payload, roomRuns: payload.roomRuns?.map((row) => rawRoomAgent(row, gateway)),
    roomQueued: payload.roomQueued?.map((row) => rawRoomAgent(row, gateway)) };
  return "items" in metadata ? { ...metadata, items: items(metadata.items) }
    : { ...metadata, upsert: items(metadata.upsert) };
}

export async function fetchRoomFeed(room: RoomScope, selector: FeedSelector, limit: number, signal: AbortSignal) {
  const query = new URLSearchParams({ limit: String(limit), ...selector });
  const payload = await roomRequest<FeedWindow>(scopedPath(room, "/feed?" + query), { signal });
  return normalizeRoomFeed(payload, room.gateway);
}
export async function fetchRoomMessage(room: RoomScope, id: string, signal: AbortSignal) {
  const item = await roomRequest<FeedDetail & FeedItem>(scopedPath(room, "/feed/messages/" + encodeURIComponent(id)), { signal });
  return normalizeRoomMessage(item, room.gateway);
}
export const markRoomRead = (room: RoomRef, seq: number) =>
  roomRequest<{ ok: true }>(roomPath(room, "/read"), json("PUT", { seq }));
export const postRoomMessage = (room: RoomScope, clientSendId: string, message: string, attachments?: { fileId: string }[]) =>
  roomRequest<{ id: string; seq: number; duplicate: boolean }>(scopedPath(room, "/messages"), json("POST", { clientSendId, message, attachments }));
export const fetchRoomRun = (room: RoomScope, agentId: string, signal: AbortSignal) =>
  roomRequest<RoomRunTrace>(scopedPath(room, `/agents/${encodeURIComponent(roomAgentWireId(agentId, room.gateway))}/run`), { signal });
export const stopRoomRun = (room: RoomScope, agentId: string, runId: string) =>
  roomRequest<{ status: "stopped" | "already_finished" }>(
    scopedPath(room, `/agents/${encodeURIComponent(roomAgentWireId(agentId, room.gateway))}/stop`), json("POST", { runId }),
  );
export const cancelRoomMention = (room: RoomScope, messageId: string, agentId: string) =>
  roomRequest<{ ok: true }>(
    scopedPath(room, `/messages/${encodeURIComponent(messageId)}/mentions/${encodeURIComponent(roomAgentWireId(agentId, room.gateway))}`), { method: "DELETE" },
  );
export const fetchRoomText = (room: RoomRef, section: "instructions" | "notes") =>
  roomRequest<{ text: string }>(roomPath(room, "/" + section));
export const saveRoomText = (room: RoomRef, section: "instructions" | "notes", text: string) =>
  roomRequest<{ text: string }>(roomPath(room, "/" + section), json("PUT", { text }));
export const fetchRoomFiles = (room: RoomRef) =>
  roomRequest<{ items: ChatProjectFile[] }>(roomPath(room, "/files"));
export const roomFileHref = (room: RoomRef, id: string) =>
  roomPath(room, "/files/" + encodeURIComponent(id));
export function uploadRoomFile(room: RoomRef, file: File) {
  const data = new FormData();
  data.append("file", file);
  return roomRequest<ChatProjectFile>(roomPath(room, "/files"), { method: "POST", body: data });
}
export const deleteRoomFile = (room: RoomRef, id: string) =>
  roomRequest<{ ok: true }>(roomFileHref(room, id), { method: "DELETE" });
export const addRoomAgent = (room: RoomRef, agentId: string) =>
  roomRequest<{ ok: true }>(roomPath(room, "/agents"), json("POST", { agentId: roomAgentWireId(agentId, room.gateway) }));
export const removeRoomAgent = (room: RoomRef, agentId: string) =>
  roomRequest<{ ok: true }>(roomPath(room, "/agents/" + encodeURIComponent(roomAgentWireId(agentId, room.gateway))), { method: "DELETE" });
export const deleteRoom = (room: RoomRef) =>
  roomRequest<{ ok: true }>(roomPath(room, ""), { method: "DELETE" });
export const leaveRoom = (room: RoomRef, userId: string) =>
  roomRequest<{ ok: true }>(roomPath(room, "/members/" + encodeURIComponent(userId)), { method: "DELETE" });
export const fetchRoomRecipients = (gateway: GatewayName) =>
  roomRequest<{ users: DashboardRecipient[] }>(gatewayApiPath(gateway, "/api/rooms/recipients"));
export const saveRoomSharing = (room: RoomRef, shares: DashboardShare[]) =>
  roomRequest<{ shares: DashboardShare[] }>(roomPath(room, "/sharing"), json("PATCH", { shares }));

/** A room thread as the gateway describes it. There is no `order`: open tabs sort by `createdAt`. */
export type RoomThread = {
  id: string;
  title: string;
  preview: string;
  createdAt: number;
  lastActivityAt: number;
  closed: boolean;
  generation: number;
  startedBy: { id: string; name: string };
  working: boolean;
  /** The thread's own messages, not the source message. 0 before the first reply. */
  replyCount: number;
  /** Up to three distinct authors, newest message first. */
  participants: { id: string; name: string; kind: "user" | "agent" }[];
  workingAgents: { id: string; name: string }[];
  lastReplyAt?: number;
  fork?: { messageId: string; authorName: string; text: string; timestamp?: number };
};

function rawRoomThread(thread: RoomThread, gateway: GatewayName): RoomThread {
  if (gateway === undefined) return thread;
  return { ...thread,
    participants: thread.participants.map((who) => who.kind === "agent" ? { ...who, id: rawAgentId(who.id, gateway) } : who),
    workingAgents: thread.workingAgents.map((who) => ({ ...who, id: rawAgentId(who.id, gateway) })) };
}

export async function fetchRoomThreads(room: RoomRef) {
  const { items } = await roomRequest<{ items: RoomThread[] }>(roomPath(room, "/threads"));
  if (!Array.isArray(items)) throw new Error("Invalid thread list");
  return items.map((thread) => rawRoomThread(thread, room.gateway));
}
/** Opens an empty thread, or the thread of a room message. */
export async function startRoomThread(room: RoomRef, messageId?: string) {
  return rawRoomThread(await roomRequest<RoomThread>(roomPath(room, "/threads"), json("POST", messageId ? { messageId } : {})), room.gateway);
}
export async function closeRoomThread(room: RoomRef, { id, generation }: Pick<RoomThread, "id" | "generation">) {
  return rawRoomThread(await roomRequest<RoomThread>(roomPath(room, `/threads/${encodeURIComponent(id)}/close`), json("POST", { generation })), room.gateway);
}
export async function reopenRoomThread(room: RoomRef, id: string) {
  return rawRoomThread(await roomRequest<RoomThread>(roomPath(room, `/threads/${encodeURIComponent(id)}/reopen`), json("POST", {})), room.gateway);
}
