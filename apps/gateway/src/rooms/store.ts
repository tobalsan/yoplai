import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { roomMentionId, roomMentions, type ChannelAddress, type ChannelMessage, type ChannelSurface, type FeedDetail, type FeedWindow, type RoomMention, type RoomRunStatus } from "@yoplai/shared";
import type { FeedSelector } from "../durable/feed.js";
import type { RoomDeliveryRoute } from "../durable/delivery.js";
import type { WebSender } from "../durable/contract.js";
import { projectRoomMessage, type RoomMessage } from "./projection.js";
import { ChatProjectStore, isSafeChatProjectId } from "../chat-projects/store.js";
import { canUseRooms } from "./access.js";
import type { LinkedRooms } from "./linked-rooms.js";
import { executeRoomProjectTool, roomProjectPrompt } from "./file-tools.js";

export type RoomChannelBinding = ChannelAddress & { id: string; roomId: string; boundBy: string; createdAt: number };

type Room = { id: string; ownerUserId: string; hostPeer?: string | null };
export type RoomAccessMode = "read" | "write";
export type RoomShare = { kind: "user"; id: string; mode: RoomAccessMode } | { kind: "all"; mode: RoomAccessMode };
export type RoomSummary = Room & { name: string; role: "owner" | RoomAccessMode };
type RoomListItem = RoomSummary & { pinned: boolean; unread: boolean; working: boolean };
export type RoomMembership = {
  roomId: string; ownerUserId: string; agentId: string; generation: number; joinSeq: number;
  peer?: string | null; hostPeer?: string | null;
};
export type RoomAgentInput = string | { id: string; peer: string };
export type AgentRoomAuthor = Exclude<RoomAuthor, { kind: "user" }>;
export type RoomMentionProgress = { messageId: string; state: "working" | "ended" };
export type RoomAgentRun = Omit<RoomRunStatus, "agentId">;

export class RoomAgentConflict extends Error {}

function agentInput(agent: RoomAgentInput) {
  return typeof agent === "string" ? { id: agent, peer: null } : agent;
}

function checkAgentNames(agents: ReturnType<typeof agentInput>[]) {
  const rawIds = new Map<string, ReturnType<typeof agentInput>>();
  for (const agent of agents) {
    const raw = (agent.peer ? roomMentionId(agent.id) : agent.id).toLowerCase();
    const existing = rawIds.get(raw);
    if (existing && (existing.peer || agent.peer)) {
      throw new RoomAgentConflict(`Room agent IDs must have distinct mentions: ${existing.id} and ${agent.id}`);
    }
    rawIds.set(raw, agent);
  }
}

type ChannelMention = { agentId: string; delivery: RoomDeliveryRoute; message: ChannelMessage; history?: string };

type RoomAuthor =
  | { kind: "user"; mentions?: string[]; surface?: ChannelSurface; channel?: ChannelMention }
  | { kind: "agent"; agentId: string; ref: NonNullable<RoomMessage["ref"]>; replyTo?: string[] }
  | { kind: "digest" };

type StoredMessage = Omit<RoomMessage, "mentions" | "ref" | "mentionStates" | "replyTo"> & {
  mentions: string;
  ref: string | null;
  mentionStates?: string;
  replyTo?: string;
};

const projectedLog = `
  SELECT room_log.*,
    (SELECT json_group_array(json_object('agentId', agentId, 'state', state, 'replyId', replyId))
     FROM room_mentions WHERE roomId = room_log.roomId AND messageId = room_log.id) AS mentionStates,
    (SELECT json_group_array(messageId ORDER BY source.seq)
     FROM room_mentions JOIN room_log AS source ON source.roomId = room_mentions.roomId AND source.id = messageId
     WHERE room_mentions.roomId = room_log.roomId AND replyId = room_log.id) AS replyTo
  FROM room_log
`;

export type RoomEvent =
  | { type: "appended"; roomId: string; row: RoomMessage }
  | { type: "accessChanged"; roomId: string; userId?: string }
  | { type: "agentAdded"; roomId: string; agentId: string }
  | { type: "mirrorSynced"; roomId: string; agentId: string }
  | { type: "agentRemoved"; roomId: string; agentId: string; membership: RoomMembership }
  | { type: "agentStatus"; roomId: string; agentId?: string; messageIds?: string[] }
  | { type: "roomDeleted"; roomId: string; memberships: RoomMembership[] };

function decode({ mentions, ref, mentionStates, replyTo, ...row }: StoredMessage): RoomMessage {
  const states = mentionStates ? JSON.parse(mentionStates) as RoomMention[] : undefined;
  return {
    ...row, mentions: JSON.parse(mentions), ref: ref === null ? null : JSON.parse(ref),
    mentionStates: states?.map(({ agentId, state, replyId }) => ({ agentId, state, ...(replyId && { replyId }) })),
    replyTo: replyTo ? JSON.parse(replyTo) : undefined,
  };
}

function migrate(db: Database.Database) {
  db.transaction(() => {
    const logColumns = db.pragma("table_info(room_log)") as { name: string }[];
    if (!logColumns.some(({ name }) => name === "authorKind")) db.exec(`
      ALTER TABLE room_log ADD COLUMN authorKind TEXT NOT NULL DEFAULT 'user';
      ALTER TABLE room_log ADD COLUMN agentId TEXT;
      ALTER TABLE room_log ADD COLUMN ref TEXT;
      ALTER TABLE room_log ADD COLUMN mentions TEXT NOT NULL DEFAULT '[]';
    `);
    if (!logColumns.some(({ name }) => name === "surface")) db.exec("ALTER TABLE room_log ADD COLUMN surface TEXT");
    const memberColumns = db.pragma("table_info(room_members)") as { name: string }[];
    if (!memberColumns.some(({ name }) => name === "mode")) {
      db.exec("ALTER TABLE room_members ADD COLUMN mode TEXT NOT NULL DEFAULT 'read'");
    }
    const agentColumns = db.pragma("table_info(room_agents)") as { name: string }[];
    if (!agentColumns.some(({ name }) => name === "generation")) db.exec(`
      ALTER TABLE room_agents ADD COLUMN generation INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE room_agents ADD COLUMN joinSeq INTEGER NOT NULL DEFAULT 0;
      UPDATE room_agents SET joinSeq = COALESCE(
        (SELECT MAX(seq) FROM room_log WHERE room_log.roomId = room_agents.roomId), 0
      );
    `);
    if (!agentColumns.some(({ name }) => name === "peer")) {
      db.exec("ALTER TABLE room_agents ADD COLUMN peer TEXT; CREATE INDEX room_agents_by_peer ON room_agents(peer) WHERE peer IS NOT NULL");
    }
    const roomColumns = db.pragma("table_info(rooms)") as { name: string }[];
    if (!roomColumns.some(({ name }) => name === "hostPeer")) db.exec("ALTER TABLE rooms ADD COLUMN hostPeer TEXT");
  }).immediate();
}

export class RoomStore {
  linked?: LinkedRooms;
  private readonly ready = new Map<string, Map<string, number>>();
  private readonly channelCommits = new Map<string, Set<Promise<void>>>();
  private readonly listeners = new Set<(event: RoomEvent) => void>();
  private readonly runs = new Map<string, Map<string, RoomRunStatus>>();
  private readonly filename: string;
  private db?: Database.Database;
  private closed = false;

  constructor(private readonly dataDir: string) {
    this.filename = path.join(dataDir, "rooms.sqlite");
  }

  private open() {
    if (this.closed) throw new Error("Room store is closed");
    if (this.db) return this.db;
    fs.mkdirSync(this.dataDir, { recursive: true });
    const db = new Database(this.filename);
    try {
      db.pragma("journal_mode = WAL");
      db.pragma("foreign_keys = ON");
      db.exec(`
        CREATE TABLE IF NOT EXISTS rooms (
          id TEXT PRIMARY KEY,
          ownerUserId TEXT NOT NULL,
          createdAt INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS rooms_by_owner ON rooms(ownerUserId);
        CREATE TABLE IF NOT EXISTS room_members (
          roomId TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
          userId TEXT NOT NULL,
          PRIMARY KEY (roomId, userId)
        );
        CREATE INDEX IF NOT EXISTS room_members_by_user ON room_members(userId, roomId);
        CREATE TABLE IF NOT EXISTS room_general_access (
          roomId TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
          mode TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS room_user_state (
          roomId TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
          userId TEXT NOT NULL,
          pinned INTEGER NOT NULL DEFAULT 0,
          readSeq INTEGER,
          PRIMARY KEY (roomId, userId)
        );
        CREATE TABLE IF NOT EXISTS room_agents (
          roomId TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
          agentId TEXT NOT NULL,
          PRIMARY KEY (roomId, agentId)
        );
        CREATE INDEX IF NOT EXISTS room_agents_by_agent ON room_agents(agentId, roomId);
        CREATE TABLE IF NOT EXISTS room_agent_generations (
          roomId TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
          agentId TEXT NOT NULL,
          generation INTEGER NOT NULL,
          PRIMARY KEY (roomId, agentId)
        );
        CREATE TABLE IF NOT EXISTS room_channels (
          id TEXT PRIMARY KEY,
          roomId TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
          surface TEXT NOT NULL,
          workspace TEXT NOT NULL,
          channelId TEXT NOT NULL,
          boundBy TEXT NOT NULL,
          createdAt INTEGER NOT NULL,
          UNIQUE (surface, workspace, channelId)
        );
        CREATE INDEX IF NOT EXISTS room_channels_by_room ON room_channels(roomId);
        CREATE TABLE IF NOT EXISTS channel_cursors (
          bindingId TEXT NOT NULL REFERENCES room_channels(id) ON DELETE CASCADE,
          agentId TEXT NOT NULL,
          id TEXT NOT NULL,
          timestamp REAL NOT NULL,
          PRIMARY KEY (bindingId, agentId)
        );
        CREATE TABLE IF NOT EXISTS room_log (
          roomId TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL,
          id TEXT NOT NULL,
          producerId TEXT NOT NULL,
          authorId TEXT NOT NULL,
          authorName TEXT NOT NULL,
          audience TEXT NOT NULL,
          text TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          PRIMARY KEY (roomId, seq),
          UNIQUE (roomId, id),
          UNIQUE (roomId, producerId)
        );
        CREATE TABLE IF NOT EXISTS room_channel_inputs (
          roomId TEXT NOT NULL,
          seq INTEGER NOT NULL,
          bindingId TEXT NOT NULL REFERENCES room_channels(id) ON DELETE CASCADE,
          agentId TEXT NOT NULL,
          generation INTEGER NOT NULL,
          route TEXT NOT NULL,
          history TEXT,
          PRIMARY KEY (roomId, seq),
          FOREIGN KEY (roomId, seq) REFERENCES room_log(roomId, seq) ON DELETE CASCADE,
          FOREIGN KEY (roomId, agentId) REFERENCES room_agents(roomId, agentId) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS room_mentions (
          roomId TEXT NOT NULL,
          messageId TEXT NOT NULL,
          agentId TEXT NOT NULL,
          state TEXT NOT NULL,
          submissionId INTEGER,
          replyId TEXT,
          PRIMARY KEY (roomId, messageId, agentId),
          FOREIGN KEY (roomId, messageId) REFERENCES room_log(roomId, id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS room_mentions_by_submission ON room_mentions(roomId, agentId, submissionId);
        CREATE INDEX IF NOT EXISTS room_mentions_by_reply ON room_mentions(roomId, replyId) WHERE replyId IS NOT NULL;
        CREATE INDEX IF NOT EXISTS room_mentions_queued ON room_mentions(roomId, messageId, agentId) WHERE state = 'received';
      `);
      migrate(db);
      this.db = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close() {
    this.closed = true;
    this.db?.close();
    this.db = undefined;
  }

  onEvent(listener: (event: RoomEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(event: RoomEvent) {
    for (const listener of this.listeners) listener(event);
  }

  room(id: string): Room | undefined {
    return this.open().prepare("SELECT id, ownerUserId, hostPeer FROM rooms WHERE id = ?").get(id) as Room | undefined;
  }

  projects(ownerUserId: string) {
    return new ChatProjectStore(this.dataDir, ownerUserId === "local" ? undefined : ownerUserId);
  }

  projectAccess(id: string, owner: string, agentId: string) {
    if (this.room(id)?.hostPeer) {
      const { linked } = this;
      if (!linked) throw new Error("Linked rooms unavailable");
      return {
        prompt: () => linked.project(id, agentId),
        execute: (name: string, args: unknown, _author: string, mayWrite: () => boolean) =>
          mayWrite() ? linked.tool(id, agentId, name, args) : { isError: true, error: "Room membership ended." },
      };
    }
    const project = { id, store: this.projects(owner) };
    return {
      prompt: () => roomProjectPrompt(project),
      execute: (name: string, args: unknown, author: string, mayWrite: () => boolean) =>
        executeRoomProjectTool(name, args, project, author, mayWrite),
    };
  }

  ensureRoom(id: string, ownerUserId: string, createdAt: number) {
    this.open().prepare("INSERT OR IGNORE INTO rooms (id, ownerUserId, createdAt) VALUES (?, ?, ?)").run(id, ownerUserId, createdAt);
  }

  ensureMirror(id: string, ownerUserId: string, hostPeer: string): boolean {
    if (!isSafeChatProjectId(id)) return false;
    const room = this.room(id);
    if (room) return room.hostPeer === hostPeer && room.ownerUserId === ownerUserId;
    if (this.localProjectExists(id)) return false;
    this.open().prepare("INSERT INTO rooms (id, ownerUserId, createdAt, hostPeer) VALUES (?, ?, ?, ?)")
      .run(id, ownerUserId, Date.now(), hostPeer);
    return true;
  }

  private localProjectExists(id: string) {
    if (this.projects("local").exists(id)) return true;
    try {
      return fs.readdirSync(path.join(this.dataDir, "sessions", "users"), { withFileTypes: true })
        .some((user) => user.isDirectory() && isSafeChatProjectId(user.name) && this.projects(user.name).exists(id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async create(ownerUserId: string, name: string, agentIds: RoomAgentInput[]): Promise<RoomSummary> {
    const agents = agentIds.map(agentInput);
    checkAgentNames(agents);
    const projects = this.projects(ownerUserId);
    const project = await projects.create(name);
    try {
      const db = this.open();
      db.transaction(() => {
        this.ensureRoom(project.id, ownerUserId, project.createdAt);
        const insert = db.prepare("INSERT INTO room_agents (roomId, agentId, generation, joinSeq, peer) VALUES (?, ?, 1, 0, ?)");
        for (const { id, peer } of agents) insert.run(project.id, id, peer);
      }).immediate();
    } catch (error) {
      await projects.delete(project.id);
      throw error;
    }
    for (const { id: agentId } of agents) this.emit({ type: "agentAdded", roomId: project.id, agentId });
    return { id: project.id, name: project.name, role: "owner", ownerUserId };
  }

  roleOf(id: string, userId: string): RoomSummary["role"] | undefined {
    const room = this.room(id);
    if (room?.ownerUserId === userId) return "owner";
    if (room?.hostPeer) return "write";
    const db = this.open();
    const explicit = db.prepare("SELECT mode FROM room_members WHERE roomId = ? AND userId = ?")
      .pluck().get(id, userId) as RoomAccessMode | undefined;
    const general = db.prepare("SELECT mode FROM room_general_access WHERE roomId = ?")
      .pluck().get(id) as RoomAccessMode | undefined;
    if (general && canUseRooms(userId === "local" ? undefined : userId)) {
      return explicit === "write" ? explicit : general;
    }
    return explicit;
  }

  mayAccess(id: string, userId: string): boolean {
    return this.roleOf(id, userId) !== undefined;
  }

  async resolve(id: string, userId: string): Promise<RoomSummary | undefined> {
    if (!isSafeChatProjectId(id)) return;
    const room = this.room(id);
    if (room && (room.hostPeer || !this.mayAccess(id, userId))) return;

    const ownerUserId = room?.ownerUserId ?? userId;
    const projects = this.projects(ownerUserId);
    const project = await projects.get(id);
    if (!project) return;
    if (!room) {
      // An async project read can finish after the deletion has already removed its room.
      if (!projects.exists(id)) return;
      this.ensureRoom(id, ownerUserId, project.createdAt);
    }
    const role = this.roleOf(id, userId);
    if (role) return { id, name: project.name, role, ownerUserId };
  }

  async list(userId: string): Promise<RoomListItem[]> {
    const rooms = this.open().prepare(`
      SELECT id FROM rooms
      WHERE hostPeer IS NULL AND (ownerUserId = ? OR id IN (SELECT roomId FROM room_members WHERE userId = ?)
        OR id IN (SELECT roomId FROM room_general_access))
      ORDER BY createdAt, id
    `).all(userId, userId) as Array<Pick<Room, "id">>;
    const summaries = await Promise.all(rooms.map(({ id }) => this.resolve(id, userId)));
    return summaries.flatMap((room) => {
      if (!room || !this.mayAccess(room.id, userId)) return [];
      const { id } = room;
      const db = this.open();
      db.prepare(`
        INSERT INTO room_user_state (roomId, userId, readSeq) VALUES (?, ?, ?)
        ON CONFLICT (roomId, userId) DO UPDATE SET readSeq = excluded.readSeq WHERE readSeq IS NULL
      `).run(id, userId, this.lastSeq(id));
      const state = db.prepare("SELECT pinned, readSeq FROM room_user_state WHERE roomId = ? AND userId = ?")
        .get(id, userId) as { pinned: number; readSeq: number };
      const working = this.runs.has(id);
      const unread = !working && !!db.prepare(`
        SELECT 1 FROM room_log WHERE roomId = ? AND seq > ?
        AND (authorKind = 'agent' OR (authorKind = 'user' AND authorId != ?)) LIMIT 1
      `).get(id, state.readSeq, userId);
      return [{ ...room, pinned: !!state.pinned, unread, working }];
    });
  }

  setPinned(roomId: string, userId: string, pinned: boolean) {
    this.open().prepare(`
      INSERT INTO room_user_state (roomId, userId, pinned) VALUES (?, ?, ?)
      ON CONFLICT (roomId, userId) DO UPDATE SET pinned = excluded.pinned
    `).run(roomId, userId, Number(pinned));
  }

  markRead(roomId: string, userId: string, seq: number) {
    this.open().prepare(`
      INSERT INTO room_user_state (roomId, userId, readSeq) VALUES (?, ?, ?)
      ON CONFLICT (roomId, userId) DO UPDATE SET readSeq = MAX(COALESCE(readSeq, 0), excluded.readSeq)
    `).run(roomId, userId, Math.min(seq, this.lastSeq(roomId)));
  }

  shares(roomId: string): RoomShare[] {
    const db = this.open();
    const members = db.prepare("SELECT userId AS id, mode FROM room_members WHERE roomId = ? ORDER BY userId")
      .all(roomId) as { id: string; mode: RoomAccessMode }[];
    const shares: RoomShare[] = members.map((member) => ({ kind: "user", ...member }));
    const general = db.prepare("SELECT mode FROM room_general_access WHERE roomId = ?")
      .pluck().get(roomId) as RoomAccessMode | undefined;
    if (general) shares.push({ kind: "all", mode: general });
    return shares;
  }

  replaceShares(roomId: string, shares: RoomShare[]) {
    const db = this.open();
    db.transaction(() => {
      db.prepare("DELETE FROM room_members WHERE roomId = ?").run(roomId);
      db.prepare("DELETE FROM room_general_access WHERE roomId = ?").run(roomId);
      const addMember = db.prepare("INSERT INTO room_members (roomId, userId, mode) VALUES (?, ?, ?)");
      const addGeneral = db.prepare("INSERT INTO room_general_access VALUES (?, ?)");
      for (const share of shares) {
        if (share.kind === "user") addMember.run(roomId, share.id, share.mode);
        else addGeneral.run(roomId, share.mode);
      }
    }).immediate();
    this.emit({ type: "accessChanged", roomId });
  }

  addMember(roomId: string, userId: string, mode: RoomAccessMode = "read") {
    if (this.roleOf(roomId, userId) === "owner") return;
    this.open().prepare(`
      INSERT INTO room_members (roomId, userId, mode) VALUES (?, ?, ?)
      ON CONFLICT (roomId, userId) DO UPDATE SET mode = excluded.mode
    `).run(roomId, userId, mode);
    this.emit({ type: "accessChanged", roomId, userId });
  }

  removeMember(roomId: string, userId: string): boolean {
    const { changes } = this.open().prepare("DELETE FROM room_members WHERE roomId = ? AND userId = ?").run(roomId, userId);
    if (changes) this.emit({ type: "accessChanged", roomId, userId });
    return changes > 0;
  }

  addAgent(roomId: string, agent: RoomAgentInput) {
    const { id: agentId, peer } = agentInput(agent);
    const db = this.open();
    const previous = this.membership(roomId, agentId);
    if (previous?.peer === peer) return;
    if (previous && (!previous.peer || !peer)) throw new RoomAgentConflict("An agent with that ID is already in the room");
    checkAgentNames([{ id: agentId, peer }, ...this.memberships(roomId).filter((entry) => entry.agentId !== agentId)
      .map((entry) => ({ id: entry.agentId, peer: entry.peer ?? null }))]);
    db.transaction(() => {
      if (previous) this.deleteAgentRow(previous);
      db.prepare(`
        INSERT INTO room_agents (roomId, agentId, generation, joinSeq, peer)
        VALUES (?, ?, COALESCE((SELECT generation FROM room_agent_generations WHERE roomId = ? AND agentId = ?), 0) + 1, ?, ?)
      `).run(roomId, agentId, roomId, agentId, this.lastSeq(roomId), peer);
    }).immediate();
    if (previous) this.agentRemoved(previous);
    this.emit({ type: "agentAdded", roomId, agentId });
  }

  removeAgent(roomId: string, agentId: string) {
    return this.afterChannelCommits(roomId, () => {
      const membership = this.membership(roomId, agentId);
      if (!membership) return;
      this.open().transaction(() => this.deleteAgentRow(membership)).immediate();
      this.agentRemoved(membership);
    });
  }

  private deleteAgentRow({ roomId, agentId, generation }: RoomMembership) {
    const db = this.open();
    db.prepare("DELETE FROM room_agents WHERE roomId = ? AND agentId = ?").run(roomId, agentId);
    db.prepare("INSERT OR REPLACE INTO room_agent_generations VALUES (?, ?, ?)").run(roomId, agentId, generation);
    db.prepare("UPDATE room_mentions SET state = 'ended' WHERE roomId = ? AND agentId = ? AND state IN ('received', 'working')")
      .run(roomId, agentId);
  }

  private agentRemoved(membership: RoomMembership) {
    const { roomId, agentId } = membership;
    this.setReady(membership, false);
    this.emit({ type: "agentRemoved", roomId, agentId, membership });
  }

  addMirrorAgent(roomId: string, agentId: string, generation: number, joinSeq: number) {
    if (!this.room(roomId)?.hostPeer) throw new Error("Mirror room required");
    const { changes } = this.open().prepare(`
      INSERT OR IGNORE INTO room_agents (roomId, agentId, generation, joinSeq) VALUES (?, ?, ?, ?)
    `).run(roomId, agentId, generation, joinSeq);
    if (changes) this.emit({ type: "agentAdded", roomId, agentId });
  }

  mirrorSynced(roomId: string, agentId: string) {
    this.emit({ type: "mirrorSynced", roomId, agentId });
  }

  setReady({ roomId, agentId, generation }: RoomMembership, ready: boolean) {
    const agents = this.ready.get(roomId) ?? new Map<string, number>();
    if (ready) agents.set(agentId, generation);
    else agents.delete(agentId);
    if (agents.size) this.ready.set(roomId, agents);
    else this.ready.delete(roomId);
    if (!ready) this.setRun(roomId, agentId);
    this.emit({ type: "agentStatus", roomId });
  }

  present({ roomId, agentId, generation, peer }: RoomMembership) {
    return !peer || this.ready.get(roomId)?.get(agentId) === generation;
  }

  setRun(roomId: string, agentId: string, run?: RoomAgentRun) {
    const agents = this.runs.get(roomId) ?? new Map<string, RoomRunStatus>();
    const previous = agents.get(agentId);
    if (previous?.runId === run?.runId && previous?.messageId === run?.messageId) return;
    if (run) agents.set(agentId, { agentId, ...run });
    else agents.delete(agentId);
    if (agents.size) this.runs.set(roomId, agents);
    else this.runs.delete(roomId);
    this.emit({ type: "agentStatus", roomId, agentId, messageIds: [] });
  }

  agentProgress(roomId: string, agentId: string, messageIds?: string[]) {
    const db = this.open();
    const base = "SELECT messageId, state FROM room_mentions WHERE roomId = ? AND agentId = ? AND state IN ('working', 'ended')";
    const mentions = messageIds === undefined ? db.prepare(base).all(roomId, agentId)
      : messageIds.flatMap((id) => db.prepare(base + " AND messageId = ?").all(roomId, agentId, id));
    const run = this.runs.get(roomId)?.get(agentId);
    return { run, mentions: mentions as RoomMentionProgress[] };
  }

  applyRemoteProgress(member: RoomMembership, run: RoomAgentRun | undefined, mentions: RoomMentionProgress[]) {
    const { roomId, agentId } = member;
    const db = this.open();
    const changed = db.transaction(() => {
      const update = db.prepare(`
        UPDATE room_mentions SET state = @state WHERE roomId = @roomId AND agentId = @agentId AND messageId = @messageId
        AND (state = 'received' OR (@state = 'ended' AND state = 'working'))
      `);
      return mentions.reduce((count, item) => count + update.run({ roomId, agentId, ...item }).changes, 0);
    }).immediate();
    const author = run && this.messageAuthor(roomId, run.messageId);
    if (this.present(member)) this.setRun(roomId, agentId, author && run ? { ...run, startedBy: { id: author.id, name: author.name } } : undefined);
    if (changed) this.emit({ type: "agentStatus", roomId });
  }

  endSeededMentions({ roomId, agentId }: RoomMembership, through: number) {
    const { changes } = this.open().prepare(`
      UPDATE room_mentions SET state = 'ended'
      WHERE roomId = ? AND agentId = ? AND state IN ('received', 'working')
        AND messageId IN (SELECT id FROM room_log WHERE roomId = ? AND seq <= ?)
    `).run(roomId, agentId, roomId, through);
    if (changes) this.emit({ type: "agentStatus", roomId });
  }

  membership(roomId: string, agentId: string): RoomMembership | undefined {
    return this.open().prepare(`
      SELECT room_agents.*, rooms.ownerUserId, rooms.hostPeer FROM room_agents JOIN rooms ON rooms.id = roomId
      WHERE roomId = ? AND agentId = ?
    `).get(roomId, agentId) as RoomMembership | undefined;
  }

  localMembership(roomId: string, agentId: string): RoomMembership | undefined {
    const membership = this.membership(roomId, agentId);
    return membership?.peer ? undefined : membership;
  }

  memberships(roomId: string): RoomMembership[] {
    return this.open().prepare(`
      SELECT room_agents.*, rooms.ownerUserId FROM room_agents JOIN rooms ON rooms.id = roomId
      WHERE roomId = ? ORDER BY agentId
    `).all(roomId) as RoomMembership[];
  }

  peerMemberships(peer: string): RoomMembership[] {
    return this.open().prepare(`
      SELECT room_agents.*, rooms.ownerUserId FROM room_agents JOIN rooms ON rooms.id = roomId
      WHERE peer = ? ORDER BY roomId, agentId
    `).all(peer) as RoomMembership[];
  }

  mirrors(): (Room & { hostPeer: string })[] {
    if (!this.db && !fs.existsSync(this.filename)) return [];
    return this.open().prepare("SELECT id, ownerUserId, hostPeer FROM rooms WHERE hostPeer IS NOT NULL")
      .all() as (Room & { hostPeer: string })[];
  }

  roomsForAgent(agentId: string): { roomId: string }[] {
    return this.open().prepare("SELECT roomId FROM room_agents WHERE agentId = ? AND peer IS NULL ORDER BY roomId")
      .all(agentId) as { roomId: string }[];
  }

  agentsForRoom(roomId: string): string[] {
    return this.memberships(roomId).filter((member) => this.present(member)).map(({ agentId }) => agentId);
  }

  channelBinding({ surface, workspace, channelId }: ChannelAddress) {
    if (!this.db && !fs.existsSync(this.filename)) return;
    return this.open().prepare("SELECT * FROM room_channels WHERE surface = ? AND workspace = ? AND channelId = ?")
      .get(surface, workspace, channelId) as RoomChannelBinding | undefined;
  }

  channelCursor(bindingId: string, agentId: string) {
    return this.open().prepare("SELECT id, timestamp FROM channel_cursors WHERE bindingId = ? AND agentId = ?")
      .get(bindingId, agentId) as ChannelMessage | undefined;
  }

  channelBindings(roomId: string) {
    return this.open().prepare("SELECT * FROM room_channels WHERE roomId = ? ORDER BY createdAt, id")
      .all(roomId) as RoomChannelBinding[];
  }

  bindChannel(roomId: string, boundBy: string, address: ChannelAddress, createdAt: number) {
    const db = this.open();
    return db.transaction(() => {
      const existing = this.channelBinding(address);
      if (existing) return existing;
      const binding: RoomChannelBinding = { ...address, id: randomUUID(), roomId, boundBy, createdAt };
      db.prepare(`
        INSERT INTO room_channels (id, roomId, surface, workspace, channelId, boundBy, createdAt)
        VALUES (@id, @roomId, @surface, @workspace, @channelId, @boundBy, @createdAt)
      `).run(binding);
      return binding;
    }).immediate();
  }

  // Pi persists its transaction after the callback returns. Hold off revocations
  // through that write so deleted staging cannot enter a newly committed turn.
  holdChannelCommit(roomId: string) {
    let done!: () => void;
    const commit = new Promise<void>((resolve) => { done = resolve; });
    const pending = this.channelCommits.get(roomId) ?? new Set<Promise<void>>();
    pending.add(commit);
    this.channelCommits.set(roomId, pending);
    return () => {
      pending.delete(commit);
      if (!pending.size) this.channelCommits.delete(roomId);
      done();
    };
  }

  private async afterChannelCommits<T>(roomId: string, revoke: () => T): Promise<T> {
    let pending: Set<Promise<void>> | undefined;
    while ((pending = this.channelCommits.get(roomId))) await Promise.all(pending);
    return revoke();
  }

  unbindChannel(roomId: string, id: string) {
    return this.afterChannelCommits(roomId, () => this.open().prepare(
      "DELETE FROM room_channels WHERE roomId = ? AND id = ?",
    ).run(roomId, id).changes > 0);
  }

  deleteRoom(roomId: string, ownerUserId: string) {
    return this.afterChannelCommits(roomId, () => {
      if (!this.db && !fs.existsSync(this.filename)) return;
      const memberships = this.memberships(roomId);
      const { changes } = this.open().prepare("DELETE FROM rooms WHERE id = ? AND ownerUserId = ?").run(roomId, ownerUserId);
      if (changes) {
        this.ready.delete(roomId);
        this.runs.delete(roomId);
        this.emit({ type: "roomDeleted", roomId, memberships });
      }
    });
  }

  lastSeq(roomId: string): number {
    const row = this.open().prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM room_log WHERE roomId = ?")
      .get(roomId) as { seq: number };
    return row.seq;
  }

  hasProducer(roomId: string, producerId: string) {
    return !!this.open().prepare("SELECT 1 FROM room_log WHERE roomId = ? AND producerId = ?").get(roomId, producerId);
  }

  private insertLog(row: Omit<StoredMessage, "mentionStates" | "replyTo">) {
    this.open().prepare(`
      INSERT INTO room_log (roomId, seq, id, producerId, authorId, authorName, audience, text, timestamp, authorKind, agentId, ref, mentions, surface)
      VALUES (@roomId, @seq, @id, @producerId, @authorId, @authorName, @audience, @text, @timestamp, @authorKind, @agentId, @ref, @mentions, @surface)
    `).run(row);
  }

  applyMirrorRows(roomId: string, rows: readonly RoomMessage[]): number {
    if (!this.room(roomId)?.hostPeer) throw new Error("Mirror room required");
    const db = this.open();
    const inserted: RoomMessage[] = [];
    const members = new Map(this.memberships(roomId).map((member) => [member.agentId, member]));
    const last = db.transaction(() => {
      let seq = this.lastSeq(roomId);
      for (const row of rows) {
        if (row.roomId !== roomId || row.seq > seq + 1) break;
        if (row.seq <= seq) continue;
        const { mentions, ref } = row;
        this.insertLog({
          ...row, authorKind: row.authorKind ?? "user", agentId: row.agentId ?? null, surface: row.surface ?? null,
          mentions: JSON.stringify(mentions ?? []), ref: ref ? JSON.stringify(ref) : null,
        });
        const addMention = db.prepare("INSERT INTO room_mentions (roomId, messageId, agentId, state, replyId) VALUES (?, ?, ?, ?, ?)");
        for (const agentId of new Set(mentions ?? [])) {
          const member = members.get(agentId);
          if (!member || row.seq <= member.joinSeq) continue;
          const status = row.mentionStates?.find((entry) => entry.agentId === agentId);
          addMention.run(roomId, row.id, agentId, status?.state ?? "received", status?.replyId ?? null);
        }
        if (row.agentId && row.replyTo?.length) {
          const reply = db.prepare("UPDATE room_mentions SET state = 'replied', replyId = ? WHERE roomId = ? AND messageId = ? AND agentId = ?");
          for (const id of row.replyTo) reply.run(row.id, roomId, id, row.agentId);
        }
        inserted.push(row);
        seq = row.seq;
      }
      return seq;
    }).immediate();
    for (const row of inserted) this.emit({ type: "appended", roomId, row });
    return last;
  }

  append(roomId: string, producerId: string, author: WebSender, text: string, metadata: RoomAuthor = { kind: "user" }) {
    if (this.room(roomId)?.hostPeer) throw new Error("Mirror rooms require a host append");
    const db = this.open();
    let mentionChanges = 0;
    const result = db.transaction(() => {
      const existing = db.prepare("SELECT * FROM room_log WHERE roomId = ? AND producerId = ?")
        .get(roomId, producerId) as StoredMessage | undefined;
      if (existing) return { row: decode(existing), duplicate: true };

      const seq = this.lastSeq(roomId) + 1;
      const row: StoredMessage = {
        roomId, seq, id: "r_" + seq, producerId, authorId: author.id, authorName: author.name,
        audience: "room:" + roomId, text, timestamp: Date.now(),
        authorKind: metadata.kind,
        surface: metadata.kind === "user" ? metadata.surface ?? null : null,
        agentId: metadata.kind === "agent" ? metadata.agentId : null,
        ref: metadata.kind === "agent" ? JSON.stringify(metadata.ref) : null,
        mentions: JSON.stringify(metadata.kind === "user"
          ? metadata.mentions ?? roomMentions(text, this.memberships(roomId).filter((member) =>
              this.present(member) && (member.peer || !member.agentId.includes("@"))).map(({ agentId }) => agentId)) : []),
      };
      this.insertLog(row);
      if (metadata.kind === "user") {
        const insert = db.prepare("INSERT INTO room_mentions (roomId, messageId, agentId, state) VALUES (?, ?, ?, 'received')");
        for (const agentId of new Set(JSON.parse(row.mentions) as string[])) mentionChanges += insert.run(roomId, row.id, agentId).changes;
      } else if (metadata.kind === "agent" && metadata.replyTo?.length) {
        const reply = db.prepare(`
          UPDATE room_mentions SET state = 'replied', replyId = ?
          WHERE roomId = ? AND messageId = ? AND agentId = ? AND state IN ('received', 'working')
        `);
        for (const messageId of metadata.replyTo) mentionChanges += reply.run(row.id, roomId, messageId, metadata.agentId).changes;
      }
      if (metadata.kind === "user" && metadata.channel) {
        const { delivery, agentId, message, history } = metadata.channel;
        const { bindingId, generation } = delivery.room;
        db.prepare(`
          INSERT INTO room_channel_inputs (roomId, seq, bindingId, agentId, generation, route, history)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(roomId, seq, bindingId, agentId, generation, JSON.stringify(delivery), history ?? null);
        db.prepare(`
          INSERT INTO channel_cursors (bindingId, agentId, id, timestamp) VALUES (?, ?, ?, ?)
          ON CONFLICT (bindingId, agentId) DO UPDATE SET id = excluded.id, timestamp = excluded.timestamp
          WHERE excluded.timestamp > channel_cursors.timestamp
        `).run(bindingId, agentId, message.id, message.timestamp);
      }
      return { row: decode(row), duplicate: false };
    }).immediate();
    if (!result.duplicate) this.emit({ type: "appended", roomId, row: result.row });
    if (mentionChanges) this.emit({ type: "agentStatus", roomId });
    return result;
  }

  async appendFromAgent(roomId: string, agentId: string, producerId: string, author: WebSender, text: string, metadata: AgentRoomAuthor) {
    if (this.room(roomId)?.hostPeer) {
      if (!this.linked) throw new Error("Linked rooms unavailable");
      return this.linked.append(roomId, agentId, producerId, author, text, metadata);
    }
    return this.append(roomId, producerId, author, text, metadata).row;
  }

  channelInputs(membership: Pick<RoomMembership, "roomId" | "agentId" | "generation">, after: number, through: number) {
    const rows = this.open().prepare(`
      SELECT seq, route, history FROM room_channel_inputs
      WHERE roomId = @roomId AND agentId = @agentId AND generation = @generation AND seq > @after AND seq <= @through
      ORDER BY seq
    `).all({ ...membership, after, through }) as { seq: number; route: string; history: string | null }[];
    return rows.map(({ seq, route, history }) => ({ seq, route: JSON.parse(route) as RoomDeliveryRoute, history }));
  }

  consumeChannelInputs(membership: Pick<RoomMembership, "roomId" | "agentId" | "generation">, through: number) {
    this.open().prepare(`
      DELETE FROM room_channel_inputs
      WHERE roomId = @roomId AND agentId = @agentId AND generation = @generation AND seq <= @through
    `).run({ ...membership, through });
  }

  events(roomId: string, after: number, through: number): RoomMessage[] {
    const rows = this.open().prepare(projectedLog + " WHERE roomId = ? AND seq > ? AND seq <= ? ORDER BY seq")
      .all(roomId, after, through) as StoredMessage[];
    return rows.map(decode);
  }

  linkMentions(roomId: string, agentId: string, submissionId: number, messageIds: readonly string[]) {
    if (!messageIds.length) return;
    const db = this.open();
    const link = db.prepare(`
      UPDATE room_mentions SET submissionId = ?
      WHERE roomId = ? AND messageId = ? AND agentId = ? AND submissionId IS NULL AND state = 'received'
    `);
    db.transaction(() => {
      for (const messageId of messageIds) link.run(submissionId, roomId, messageId, agentId);
    }).immediate();
  }

  updateSubmissionMentions(roomId: string, agentId: string, submissionId: number, state: "working" | "ended") {
    const changed = this.open().prepare(`
      UPDATE room_mentions SET state = @state WHERE roomId = @roomId AND agentId = @agentId
      AND submissionId = @submissionId AND (state = 'received' OR (@state = 'ended' AND state = 'working'))
      RETURNING messageId
    `).pluck().all({ roomId, agentId, submissionId, state }) as string[];
    if (changed.length) this.emit({ type: "agentStatus", roomId, agentId, messageIds: changed });
  }

  hasEndedMention(roomId: string, agentId: string, submissionId: number): boolean {
    return !!this.open().prepare(`
      SELECT 1 FROM room_mentions WHERE roomId = ? AND agentId = ? AND submissionId = ? AND state = 'ended' LIMIT 1
    `).get(roomId, agentId, submissionId);
  }

  cancellableMention(roomId: string, messageId: string, agentId: string, userId: string) {
    const role = this.roleOf(roomId, userId);
    if (!role) return { status: "missing" } as const;
    const mention = this.open().prepare("SELECT state, submissionId FROM room_mentions WHERE roomId = ? AND messageId = ? AND agentId = ?")
      .get(roomId, messageId, agentId) as { state: RoomMention["state"]; submissionId: number | null } | undefined;
    if (!mention) return { status: "missing" } as const;
    const author = this.messageAuthor(roomId, messageId);
    if (role !== "owner" && (!author || author.surface || author.id !== userId)) return { status: "forbidden" } as const;
    if (mention.state !== "received") return { status: "conflict" } as const;
    return { status: "received", submissionId: mention.submissionId } as const;
  }

  endUnsubmittedMention(roomId: string, messageId: string, agentId: string) {
    const { changes } = this.open().prepare(`
      UPDATE room_mentions SET state = 'ended'
      WHERE roomId = ? AND messageId = ? AND agentId = ? AND state = 'received' AND submissionId IS NULL
    `).run(roomId, messageId, agentId);
    if (changes) this.emit({ type: "agentStatus", roomId, agentId, messageIds: [messageId] });
  }

  messageAuthor(roomId: string, messageId: string) {
    return this.open().prepare(`
      SELECT authorId AS id, authorName AS name, surface FROM room_log
      WHERE roomId = ? AND id = ? AND authorKind = 'user'
    `).get(roomId, messageId) as (WebSender & { surface: ChannelSurface | null }) | undefined;
  }

  window(roomId: string, limit: number): FeedWindow;
  window(roomId: string, limit: number, selector: FeedSelector | undefined): FeedWindow | undefined;
  window(roomId: string, limit: number, selector?: FeedSelector): FeedWindow | undefined {
    const last = this.lastSeq(roomId);
    let start = Math.max(0, last - limit);
    let end = last;
    if (selector) {
      const seq = this.open().prepare("SELECT seq FROM room_log WHERE roomId = ? AND id = ?")
        .pluck().get(roomId, selector.id) as number | undefined;
      if (seq === undefined) return;
      switch (selector.direction) {
        case "before":
          end = seq - 1;
          start = Math.max(0, end - limit);
          break;
        case "after":
          start = seq;
          end = Math.min(last, start + limit);
          break;
        case "around":
          start = Math.max(0, Math.min(last - limit, seq - 1 - Math.floor(limit / 2)));
          end = Math.min(last, start + limit);
          break;
      }
    }
    const roomRuns = [...(this.runs.get(roomId)?.values() ?? [])].sort((a, b) => a.agentId.localeCompare(b.agentId));
    const roomQueued = (this.open().prepare(`
      SELECT room_mentions.agentId, messageId FROM room_mentions JOIN room_log
      ON room_log.roomId = room_mentions.roomId AND room_log.id = messageId
      WHERE room_mentions.roomId = ? AND state = 'received' ORDER BY seq, room_mentions.agentId
    `).all(roomId) as NonNullable<FeedWindow["roomQueued"]>).filter(({ agentId }) => {
      const member = this.membership(roomId, agentId);
      return !member || this.present(member);
    });
    return {
      items: this.events(roomId, start, end).map(projectRoomMessage),
      hasBefore: start > 0, hasAfter: end < last, live: null, roomRuns, roomQueued,
    };
  }

  get(roomId: string, id: string) {
    const row = this.open().prepare(projectedLog + " WHERE roomId = ? AND id = ?")
      .get(roomId, id) as StoredMessage | undefined;
    if (!row) return;
    const message = decode(row);
    const detail: FeedDetail = { ...projectRoomMessage(message), reasoning: [], toolCalls: [] };
    const source = message.authorKind === "agent" && message.agentId && message.ref
      ? { agentId: message.agentId, ref: message.ref } : undefined;
    return { detail, source };
  }
}
