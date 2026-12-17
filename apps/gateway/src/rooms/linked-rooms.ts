import { attachmentFrames, LinkedRoomFiles } from "./linked-room-files.js";
import { omitRemoteRoomFilePaths, type RoomAttachment } from "./file-tools.js";
import { roomMentionId, type DurableStopResult, type FeedDetail, type RoomRunTrace } from "@mage/shared";
import { z } from "zod";
import { getAgent } from "../config/index.js";
import { readPortableAvatar } from "../server/agent-avatar.js";
import type { WebSender } from "../durable/contract.js";
import { canLendAgent, fitRoomText, fitsRoomFrame, PeerOfflineError, RoomFrameSizeError, type RoomPeer, type RoomPeerHub } from "./peer-hub.js";
import type { RoomMessage } from "./projection.js";
import { RoomAgentConflict, type AgentRoomAuthor, type RoomEvent, type RoomMembership, type RoomStore, type RoomThreadMirror } from "./store.js";

const rawAgent = z.string().regex(/^[A-Za-z0-9_-]+$/);
const seq = z.number().int().nonnegative().safe();
const roomId = z.string().uuid();
const binding = { roomId, agent: rawAgent, generation: seq.positive() };
const member = z.object({ ...binding, memberId: z.string(), joinSeq: seq });
type Member = z.infer<typeof member>;
const threadId = z.string().uuid();
const threadScope = { threadId: threadId.optional() };
const threadDescriptor = z.object({
  threadId, forkSeq: seq, forkedFrom: z.string().nullable(), createdAt: z.number(),
  startedById: z.string(), startedByName: z.string(),
});
const hostedRoom = z.object({
  roomId, owner: z.string(), lastSeq: seq, members: z.array(member).nonempty(),
  threads: z.array(threadDescriptor.extend({ lastSeq: seq })).default([]),
});
type HostedRoom = z.infer<typeof hostedRoom>;
const threadUnavailable = () => new Error("Linked room thread is unavailable");

const ref = z.object({ conversationId: seq, answerId: seq, toolCalls: seq.optional() });
const completion = z.object({
  label: z.string(), status: z.enum(["done", "error", "interrupted"]), durationMs: z.number().int().nonnegative(),
});
const rowSchema = z.object({
  roomId, id: z.string(), producerId: z.string(), seq: seq.positive(), authorId: z.string(),
  authorName: z.string(), audience: z.string(), text: z.string(), timestamp: z.number(),
  surface: z.enum(["slack", "mattermost", "discord"]).nullish(),
  authorKind: z.enum(["user", "agent", "digest", "subagent"]).optional(), completion: completion.optional(), agentId: z.string().nullish(),
  ref: ref.nullish(), mentions: z.array(z.string()).optional(),
  mentionStates: z.array(z.object({
    agentId: z.string(), state: z.enum(["received", "working", "ended", "replied"]), replyId: z.string().optional(),
  })).optional(),
  attachments: z.array(z.object({ fileId: z.string(), filename: z.string(), mimeType: z.string() })).optional(),
  replyTo: z.array(z.string()).optional(),
});
const pullResult = z.object({ rows: z.array(rowSchema) });
const prompt = z.object({ instructions: z.string().optional(), notes: z.string(), files: z.string() });
const requester = z.object({ id: z.string(), owner: z.boolean() });
const sender = z.object({ id: z.string(), name: z.string() });
const run = z.object({ messageId: z.string(), runId: z.string(), startedBy: sender });
const mentionProgress = z.object({ messageId: z.string(), state: z.enum(["working", "ended"]) });

const frames = z.discriminatedUnion("op", [
  ...attachmentFrames,
  z.object({ op: z.literal("room_attach_check"), agent: rawAgent }),
  z.object({ op: z.literal("room_avatar"), agent: rawAgent }),
  member.extend({ op: z.literal("room_attach"), owner: z.string() }),
  z.object({ op: z.literal("room_sync"), rooms: z.array(hostedRoom) }),
  z.object({ op: z.literal("room_ready"), ...binding, seq, seededThrough: seq.optional() }),
  z.object({ op: z.literal("room_detach"), ...binding }),
  z.object({ op: z.literal("room_log"), ...binding, row: rowSchema }),
  z.object({ op: z.literal("room_thread_log"), ...binding, thread: threadDescriptor, row: rowSchema }),
  z.object({ op: z.literal("room_pull"), ...binding, ...threadScope, after: seq, through: seq }),
  z.object({ op: z.literal("room_project"), ...binding }),
  z.object({ op: z.literal("room_tool"), ...binding, name: z.string(), args: z.unknown(), sandboxPaths: z.boolean().optional() }),
  z.object({ op: z.literal("room_status"), ...binding, ...threadScope, run: run.optional(), mentions: z.array(mentionProgress).max(256) }),
  z.object({ op: z.literal("room_stop"), ...binding, ...threadScope, runId: z.string().optional(), requester }),
  z.object({ op: z.literal("room_cancel_mention"), ...binding, ...threadScope, messageId: z.string(), requester }),
  z.object({ op: z.literal("room_run"), ...binding, ...threadScope }),
  z.object({ op: z.literal("room_detail"), ...binding, ...threadScope, ref }),
  z.object({
    op: z.literal("room_append"), ...binding, ...threadScope, producerId: z.string().max(512), text: z.string(),
    author: z.object({ id: z.string().max(512), name: z.string().max(512) }),
    metadata: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("agent"), agentId: rawAgent, ref, replyTo: z.array(z.string()).optional(), report: z.literal(true).optional() }),
      z.object({ kind: z.literal("subagent"), agentId: rawAgent, completion }),
      z.object({ kind: z.literal("digest") }),
    ]),
  }),
]);

type Frame = z.infer<typeof frames>;
type FrameBinding = z.infer<z.ZodObject<typeof binding>>;
type Control = Extract<Frame, { op: "room_stop" | "room_cancel_mention" | "room_run" | "room_detail" }>;
type Command<T extends Control = Control> = T extends Control ? Omit<T, keyof FrameBinding> : never;
type AnswerTrace = Pick<FeedDetail, "reasoning" | "toolCalls" | "parts">;
type CancelResult = "cancelled" | "forbidden" | "missing" | "conflict" | undefined;
type Controls = {
  stopRoom(roomId: string, agentId: string, requester: string, runId?: string, threadId?: string): Promise<DurableStopResult | { forbidden: true } | undefined>;
  cancelRoomMention(roomId: string, agentId: string, messageId: string, requester: string, threadId?: string): Promise<CancelResult>;
  roomRun(roomId: string, agentId: string, threadId?: string): Promise<RoomRunTrace | undefined>;
  roomDetail(roomId: string, agentId: string, answer: z.infer<typeof ref>, threadId?: string): Promise<AnswerTrace | undefined>;
};
const notAuthorized = () => new Error("Linked room membership is unavailable");

/** Projects authoritative rooms onto the Durable gateways that run their borrowed agents. */
export class LinkedRooms {
  private readonly files = new LinkedRoomFiles();
  private readonly replicaAgents = new Map<string, Map<string, string>>();
  private replicaWork: Promise<unknown> = Promise.resolve();
  private readonly unsubscribes: (() => void)[];

  constructor(private readonly store: RoomStore, private readonly hub: RoomPeerHub, private readonly controls: Controls) {
    this.store.linked = this;
    this.unsubscribes = [
      store.onEvent((event) => this.onEvent(event)),
      hub.onConnect((peer) => {
        for (const membership of this.membershipsFor(peer)) this.store.setReady(membership, false);
        this.sendSync(peer);
      }),
      hub.onDisconnect((peer) => {
        for (const membership of this.membershipsFor(peer)) this.store.setReady(membership, false);
      }),
      hub.onBinary((_peer, bytes, signal) => this.files.receiveBinary(bytes, signal)),
      hub.onFrame((peer, frame, signal) => this.onFrame(peer, frames.parse(frame), signal)),
    ];
  }

  close() {
    this.files.close();
    for (const unsubscribe of this.unsubscribes) unsubscribe();
  }

  retainDialledPeers(keys: ReadonlySet<string>) {
    return this.inReplicaLane(async () => {
      for (const room of this.store.mirrors()) {
        if (room.hostPeer.includes("#") && !keys.has(room.hostPeer)) {
          await this.store.deleteRoom(room.id, room.ownerUserId);
        }
      }
    });
  }

  async prepareMember(owner: string, id: string) {
    const agent = roomMentionId(id);
    const peer = this.hub.peers().find((peer) =>
      peer.userId === owner && id === agent + "@" + peer.name && peer.agents?.some((entry) => entry.id === agent));
    if (!peer) return;
    if (getAgent(id)) throw new RoomAgentConflict("An agent with that ID already exists on this gateway");
    await this.hub.request(peer.key, { op: "room_attach_check", agent });
    return { id, peer: peer.key };
  }

  /** The member's gateway and its raw agent ID, while that gateway belongs to the owner and still lends the agent. */
  lender(member: RoomMembership) {
    const agent = roomMentionId(member.agentId);
    const peer = this.hub.peers().find((peer) => peer.key === member.peer && peer.userId === member.ownerUserId);
    return peer?.agents?.some(({ id }) => id === agent) ? { peer, agent } : undefined;
  }

  /** What the member's gateway advertises for the agent: name, description, avatar. */
  advertised(member: RoomMembership) {
    const lender = this.lender(member);
    return lender?.peer.agents?.find(({ id }) => id === lender.agent);
  }

  agentName(member: RoomMembership) {
    return this.advertised(member)?.name;
  }

  private membershipsFor(peer: RoomPeer) {
    return this.store.peerMemberships(peer.key).filter((member) => member.ownerUserId === peer.userId);
  }

  private sendSync(peer: RoomPeer) {
    const rooms = new Map<string, HostedRoom>();
    for (const membership of this.membershipsFor(peer)) {
      const { roomId, ownerUserId: owner } = membership;
      const member = memberDescriptor(membership);
      const current = rooms.get(roomId);
      if (current) current.members.push(member);
      else rooms.set(roomId, {
        roomId, owner, lastSeq: this.store.lastSeq(roomId), members: [member], threads: this.store.openMirrorThreads(roomId),
      });
    }
    this.hub.send(peer.key, { op: "room_sync", rooms: [...rooms.values()] });
  }

  private onEvent(event: RoomEvent) {
    try {
      if (event.type === "agentAdded") {
        const membership = this.store.membership(event.roomId, event.agentId);
        if (membership?.peer) this.hub.send(membership.peer, {
          op: "room_attach", ...memberDescriptor(membership), owner: membership.ownerUserId,
        });
      } else if (event.type === "agentRemoved" || event.type === "roomDeleted") {
        this.files.prune();
        const removed = event.type === "agentRemoved" ? [event.membership] : event.memberships;
        for (const membership of removed) {
          const { peer } = membership;
          if (!peer || !this.hub.send(peer, { op: "room_detach", ...memberDescriptor(membership) })) continue;
          if (event.type === "agentRemoved" && this.store.memberships(event.roomId).some((member) =>
            member.peer === peer && !this.store.present(member))) {
            const connected = this.hub.peers().find(({ key }) => key === peer);
            if (connected) this.sendSync(connected);
          }
        }
        if (event.type === "roomDeleted") this.replicaAgents.delete(event.roomId);
      } else if (event.type === "appended" && !this.store.room(event.roomId)?.hostPeer) {
        this.pushRow(event.row);
      } else if (event.type === "threadAppended" && !this.store.room(event.roomId)?.hostPeer) {
        this.pushThreadRow(event.roomId, event.threadId, event.row);
      } else if (event.type === "agentStatus" && event.agentId) {
        this.sendProgress(event.roomId, event.agentId, event.messageIds, event.threadId);
      }
    } catch (error) {
      console.warn("[rooms] Could not publish linked room update", event.type, error);
    }
  }

  private pushRow(row: RoomMessage) {
    const peers = new Set<string>();
    for (const membership of this.store.memberships(row.roomId)) {
      const { peer } = membership;
      if (!peer || peers.has(peer) || !this.store.present(membership)) continue;
      peers.add(peer);
      const projected = this.store.events(row.roomId, row.seq - 1, row.seq)[0]!;
      const frame = { op: "room_log", ...memberDescriptor(membership), row: projected };
      frame.row = fitRoomRow(projected, (row) => fitsRoomFrame({ kind: "frame", frame: { ...frame, row } }));
      this.hub.send(peer, frame);
    }
  }

  /**
   * Sends a thread row once per membership of every connected peer, present or not: a peer that is not ready yet
   * still needs rows posted between its sync snapshot and `room_ready`. A replica skips rows it already holds.
   */
  private pushThreadRow(roomId: string, threadId: string, row: RoomMessage) {
    const thread = this.store.mirrorThread(roomId, threadId);
    if (!thread) return;
    const connected = new Map(this.hub.peers().map((peer) => [peer.key, peer]));
    const projected = this.store.events(roomId, row.seq - 1, row.seq, threadId)[0]!;
    for (const membership of this.store.memberships(roomId)) {
      const peer = membership.peer && connected.get(membership.peer);
      if (!peer || peer.userId !== membership.ownerUserId) continue;
      const frame = { op: "room_thread_log", ...memberDescriptor(membership), thread, row: projected };
      frame.row = fitRoomRow(projected, (row) => fitsRoomFrame({ kind: "frame", frame: { ...frame, row } }));
      this.hub.send(peer.key, frame);
    }
  }

  /** The thread must belong to the bound room before a peer reads or writes it. */
  private hostThread(roomId: string, threadId: string | undefined) {
    if (threadId !== undefined && !this.store.threadSource(roomId, threadId)) throw threadUnavailable();
  }

  private hostMembership(peer: RoomPeer, frame: FrameBinding) {
    const room = this.store.room(frame.roomId);
    if (!room || room.hostPeer || peer.userId !== room.ownerUserId) throw notAuthorized();
    const membership = this.store.memberships(frame.roomId).find((member) =>
      member.peer === peer.key && roomMentionId(member.agentId) === frame.agent && member.generation === frame.generation);
    if (!membership) throw notAuthorized();
    return membership;
  }

  private mirrorMembership(peer: RoomPeer, frame: FrameBinding) {
    const room = this.store.room(frame.roomId);
    const membership = this.store.localMembership(frame.roomId, frame.agent);
    if (room?.hostPeer !== peer.key || membership?.generation !== frame.generation) throw notAuthorized();
    return membership;
  }

  private async onFrame(peer: RoomPeer, frame: Frame, signal: AbortSignal) {
    switch (frame.op) {
      case "room_attach_check":
        if (!await this.canLend(peer, frame.agent)) throw new Error("Agent is not available for linked rooms");
        return true;
      case "room_avatar": {
        if (!await this.canLend(peer, frame.agent)) throw new Error("Agent is not available for linked rooms");
        const avatar = await readPortableAvatar(getAgent(frame.agent)!);
        if (!avatar) throw new Error("Agent has no avatar image");
        return avatar;
      }
      case "room_ready": {
        const membership = this.hostMembership(peer, frame);
        const last = this.store.lastSeq(frame.roomId);
        if (frame.seededThrough !== undefined && frame.seededThrough <= Math.min(frame.seq, last)) {
          this.store.endSeededMentions(membership, frame.seededThrough);
        }
        if (last === frame.seq) this.store.setReady(membership, true);
        else this.sendSync(peer);
        return;
      }
      case "room_pull": {
        this.hostMembership(peer, frame);
        this.hostThread(frame.roomId, frame.threadId);
        return this.pullRows(frame.roomId, frame.after, frame.through, frame.threadId);
      }
      case "room_append":
        return this.receiveAppend(peer, frame);
      case "room_status": {
        const membership = this.hostMembership(peer, frame);
        this.hostThread(frame.roomId, frame.threadId);
        this.store.applyRemoteProgress(membership, frame.run, frame.mentions, frame.threadId);
        return;
      }
      case "room_stop":
      case "room_cancel_mention":
      case "room_run":
      case "room_detail":
        return this.receiveControl(peer, frame, signal);
      case "room_project": {
        const { roomId, ownerUserId, agentId } = this.hostMembership(peer, frame);
        const value = await this.store.projectAccess(roomId, ownerUserId, agentId).prompt();
        signal.throwIfAborted();
        this.hostMembership(peer, frame);
        if (value.instructions !== undefined) value.instructions = fitRoomText(value.instructions, (instructions) =>
          fitsRoomFrame({ kind: "result", value: { ...value, instructions } }));
        return value;
      }
      case "room_file_begin": {
        const { roomId, ownerUserId, agentId, generation } = this.hostMembership(peer, frame);
        const mayWrite = () => {
          const current = this.store.membership(roomId, agentId);
          return !signal.aborted && current?.peer === peer.key && current.generation === generation;
        };
        return this.files.begin(this.hub.fileLink(peer.key), frame, mayWrite, this.store.projectAccess(roomId, ownerUserId, agentId).attach);
      }
      case "room_file_commit":
      case "room_file_abort":
        return this.files.finish(frame, signal);
      case "room_file_ack":
        this.files.ack(frame, signal);
        return;
      case "room_tool": {
        const membership = this.hostMembership(peer, frame);
        const { roomId, ownerUserId, agentId, generation } = membership;
        const mayWrite = () => {
          const current = this.store.membership(roomId, agentId);
          return !signal.aborted && current?.peer === peer.key && current.generation === generation;
        };
        const value = await this.store.projectAccess(roomId, ownerUserId, agentId, frame.sandboxPaths ? "linked" : "host").execute(
          frame.name, frame.args, this.agentName(membership) ?? agentId, mayWrite,
        );
        if (!mayWrite()) throw notAuthorized();
        return fitsRoomFrame({ kind: "result", value }) ? value
          : { isError: true, error: "Linked room tool results are limited to 9 MiB" };
      }
      case "room_sync":
        return this.inReplicaLane(async () => {
          signal.throwIfAborted();
          const desired = new Set(frame.rooms.map(({ roomId }) => roomId));
          for (const room of this.store.mirrors()) {
            if (room.hostPeer === peer.key && !desired.has(room.id)) await this.store.deleteRoom(room.id, room.ownerUserId);
          }
          for (const room of frame.rooms) {
            signal.throwIfAborted();
            try {
              await this.syncMirror(peer, room, signal, true);
            } catch (error) {
              if (!signal.aborted) console.warn("[rooms] Mirror sync refused", room.roomId, error);
            }
          }
        });
      case "room_attach":
        return this.inReplicaLane(() => this.syncMirror(peer, {
          roomId: frame.roomId, owner: frame.owner, members: [frame], lastSeq: frame.joinSeq, threads: [],
        }, signal, false));
      case "room_detach":
        return this.inReplicaLane(async () => {
          signal.throwIfAborted();
          const membership = this.mirrorMembership(peer, frame);
          await this.store.removeAgent(frame.roomId, frame.agent);
          if (!this.store.memberships(frame.roomId).length) await this.store.deleteRoom(frame.roomId, membership.ownerUserId);
        });
      case "room_log":
        return this.inReplicaLane(async () => {
          signal.throwIfAborted();
          this.mirrorMembership(peer, frame);
          if (frame.row.seq > this.store.lastSeq(frame.roomId) + 1) {
            await this.pull(peer.key, frame, frame.row.seq - 1, signal);
          }
          this.apply(frame.roomId, [frame.row]);
        });
      case "room_thread_log":
        return this.inReplicaLane(async () => {
          signal.throwIfAborted();
          this.mirrorMembership(peer, frame);
          await this.applyThreadRows(peer.key, frame, frame.thread, [frame.row], signal);
        });
    }
  }

  private canLend(peer: RoomPeer, agent: string) {
    return !!peer.canAccessAgent && canLendAgent(agent, peer.canAccessAgent);
  }

  private async syncMirror(peer: RoomPeer, room: HostedRoom, signal: AbortSignal, reconcile: boolean) {
    signal.throwIfAborted();
    const { roomId, lastSeq, members } = room;
    const eligible: Member[] = [];
    for (const member of members) {
      if (member.roomId !== roomId || !member.memberId.includes("@") || roomMentionId(member.memberId) !== member.agent) throw notAuthorized();
      if (await this.canLend(peer, member.agent)) eligible.push(member);
    }
    signal.throwIfAborted();

    const replica = this.store.room(roomId);
    if (replica && replica.hostPeer !== peer.key) throw notAuthorized();
    const previous = this.store.memberships(roomId);
    const desired = new Map(eligible.map((member) => [member.agent, member]));
    for (const member of previous) {
      const replacement = desired.get(member.agentId);
      if ((reconcile || replacement) && replacement?.generation !== member.generation) {
        await this.store.removeAgent(roomId, member.agentId);
      }
    }
    signal.throwIfAborted();
    if (!eligible.length) {
      if (replica?.hostPeer === peer.key && !this.store.memberships(roomId).length) {
        await this.store.deleteRoom(roomId, replica.ownerUserId);
      }
      return;
    }
    if (!this.store.ensureMirror(roomId, peer.userId, peer.key)) throw new Error("Local room or project already uses this ID");
    const aliases = this.replicaAgents.get(roomId) ?? new Map<string, string>();
    for (const member of eligible) aliases.set(member.memberId, member.agent);
    this.replicaAgents.set(roomId, aliases);

    const leader = eligible[0]!;
    try {
      await this.pull(peer.key, leader, lastSeq, signal);
      signal.throwIfAborted();
    } catch (error) {
      if (!this.store.memberships(roomId).length) await this.store.deleteRoom(roomId, peer.userId);
      throw error;
    }
    for (const member of eligible) {
      signal.throwIfAborted();
      this.store.addMirrorAgent(roomId, member.agent, member.generation, reconcile ? lastSeq : member.joinSeq);
    }
    // Thread mentions need the installed members, and a thread needs the room log up to its fork point.
    for (const thread of room.threads) {
      signal.throwIfAborted();
      try {
        await this.syncThread(peer.key, leader, thread, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        console.warn("[rooms] Thread sync refused", roomId, thread.threadId, error);
      }
    }
    for (const member of eligible) {
      signal.throwIfAborted();
      const localJoinSeq = this.store.localMembership(roomId, member.agent)!.joinSeq;
      this.hub.send(peer.key, {
        op: "room_ready", roomId, agent: member.agent, generation: member.generation, seq: this.store.lastSeq(roomId),
        seededThrough: localJoinSeq > member.joinSeq ? localJoinSeq : undefined,
      });
      this.sendProgress(roomId, member.agent);
      for (const threadId of this.store.mentionedThreads(roomId, member.agent)) this.sendProgress(roomId, member.agent, undefined, threadId);
      this.store.mirrorSynced(roomId, member.agent);
    }
  }

  private pullRows(roomId: string, after: number, through: number, threadId?: string) {
    const rows: RoomMessage[] = [];
    const result = { rows };
    const fits = () => fitsRoomFrame({ kind: "result", value: result });
    for (const row of this.store.events(roomId, after, Math.min(through, after + 32), threadId)) {
      rows.push(row);
      if (fits()) continue;
      rows.pop();
      if (rows.length) break;
      rows.push(fitRoomRow(row, (candidate) => fitsRoomFrame({ kind: "result", value: { rows: [candidate] } })));
      break;
    }
    return result;
  }

  private async pull(peer: string, { roomId, agent, generation }: FrameBinding, through: number, signal?: AbortSignal) {
    let after = this.store.lastSeq(roomId);
    while (after < through) {
      const result = await this.hub.request(peer, { op: "room_pull", roomId, agent, generation, after, through });
      signal?.throwIfAborted();
      const last = this.apply(roomId, pullResult.parse(result).rows);
      if (last <= after) throw new Error("Linked room log could not fill a gap");
      after = last;
    }
  }

  /** Rewrites member IDs (`iris@mbp`) to the raw agent IDs this gateway knows. */
  private rawRows(roomId: string, rows: RoomMessage[]): RoomMessage[] {
    const aliases = this.replicaAgents.get(roomId);
    const raw = (id: string) => aliases?.get(id) ?? id;
    return rows.map((row) => ({
      ...row,
      agentId: row.agentId ? raw(row.agentId) : row.agentId,
      mentions: row.mentions?.map(raw),
      mentionStates: row.mentionStates?.map((state) => ({ ...state, agentId: raw(state.agentId) })),
    }));
  }

  private apply(roomId: string, rows: RoomMessage[]) {
    return this.store.applyMirrorRows(roomId, this.rawRows(roomId, rows));
  }

  /** Applies rows of a thread after the room log through its fork point and any earlier thread rows. */
  private async applyThreadRows(peer: string, binding: FrameBinding, thread: RoomThreadMirror, rows: RoomMessage[], signal?: AbortSignal) {
    const { roomId } = binding;
    if (this.store.lastSeq(roomId) < thread.forkSeq) await this.pull(peer, binding, thread.forkSeq, signal);
    const first = rows[0];
    if (first && first.seq > this.store.lastSeq(roomId, thread.threadId) + 1) await this.pullThread(peer, binding, thread, first.seq - 1, signal);
    return this.store.applyMirrorThreadRows(roomId, thread, this.rawRows(roomId, rows));
  }

  private async pullThread(peer: string, { roomId, agent, generation }: FrameBinding, thread: RoomThreadMirror, through: number, signal?: AbortSignal) {
    let after = this.store.lastSeq(roomId, thread.threadId);
    while (after < through) {
      const result = await this.hub.request(peer, { op: "room_pull", roomId, agent, generation, threadId: thread.threadId, after, through });
      signal?.throwIfAborted();
      const last = this.store.applyMirrorThreadRows(roomId, thread, this.rawRows(roomId, pullResult.parse(result).rows));
      if (last <= after) throw new Error("Linked room thread log could not fill a gap");
      after = last;
    }
  }

  /** Creates a thread the host lists and pulls what the replica is missing. */
  private async syncThread(peer: string, binding: FrameBinding, thread: RoomThreadMirror & { lastSeq: number }, signal: AbortSignal) {
    const { lastSeq, ...descriptor } = thread;
    await this.applyThreadRows(peer, binding, descriptor, [], signal);
    await this.pullThread(peer, binding, descriptor, lastSeq, signal);
  }

  async append(roomId: string, agent: string, producerId: string, author: WebSender, text: string, metadata: AgentRoomAuthor, threadId?: string) {
    const peer = this.store.room(roomId)?.hostPeer;
    const membership = this.store.localMembership(roomId, agent);
    if (!peer || !membership) throw notAuthorized();
    const { generation } = membership;
    const frame = { op: "room_append", roomId, agent, generation, producerId, author, text, metadata, ...(threadId !== undefined && { threadId }) };
    frame.text = fitRoomText(text, (text) => fitsRoomFrame({ kind: "frame", frame: { ...frame, text } }));
    const response = await this.hub.request(peer, frame);
    const row = rowSchema.parse(response);
    await this.inReplicaLane(async () => {
      if (this.store.room(roomId)?.hostPeer !== peer || this.store.localMembership(roomId, agent)?.generation !== generation) {
        throw notAuthorized();
      }
      const thread = threadId === undefined ? undefined : this.store.mirrorThread(roomId, threadId);
      if (thread) await this.applyThreadRows(peer, frame, thread, [row]);
      else if (threadId === undefined) {
        if (row.seq > this.store.lastSeq(roomId) + 1) await this.pull(peer, frame, row.seq - 1);
        this.apply(roomId, [row]);
      }
    });
    return row;
  }

  private requestHost(roomId: string, agent: string, frame: { op: string; [key: string]: unknown }) {
    const peer = this.store.room(roomId)?.hostPeer;
    const membership = this.store.localMembership(roomId, agent);
    if (!peer || !membership) throw notAuthorized();
    return this.hub.request(peer, { ...frame, roomId, agent, generation: membership.generation });
  }

  async attach(roomId: string, agent: string, source: RoomAttachment, name: string, mayWrite: () => boolean, signal?: AbortSignal) {
    const peer = this.store.room(roomId)?.hostPeer;
    const membership = this.store.localMembership(roomId, agent);
    if (!peer || !membership) throw notAuthorized();
    return this.files.attach(this.hub, peer, { roomId, agent, generation: membership.generation }, source, name, mayWrite, signal);
  }

  async project(roomId: string, agent: string) {
    return prompt.parse(await this.requestHost(roomId, agent, { op: "room_project" }));
  }

  async tool(roomId: string, agent: string, name: string, args: unknown, sandboxPaths = false) {
    try {
      const value = await this.requestHost(roomId, agent, { op: "room_tool", name, args, ...(sandboxPaths && { sandboxPaths }) });
      return sandboxPaths ? omitRemoteRoomFilePaths(name, args, value) : value;
    } catch (error) {
      if (error instanceof RoomFrameSizeError || error instanceof PeerOfflineError) return { isError: true, error: error.message };
      throw error;
    }
  }

  private receiveAppend(peer: RoomPeer, frame: Extract<Frame, { op: "room_append" }>) {
    const membership = this.hostMembership(peer, frame);
    const { roomId, agentId, generation } = membership;
    const { metadata, threadId } = frame;
    this.hostThread(roomId, threadId);
    if (metadata.kind === "subagent" || (metadata.kind === "agent" && metadata.report)) {
      if (this.store.isArchived(roomId)) throw new Error("Linked room is archived");
      if (threadId !== undefined && this.store.threadClosed(roomId, threadId)) throw new Error("Linked room thread is closed");
    }
    const author = metadata.kind === "digest" ? frame.author : { id: agentId, name: this.agentName(membership) ?? agentId };
    const { row } = this.store.append(roomId, `${peer.key}:${generation}:${frame.producerId}`, author, frame.text,
      metadata.kind === "digest" ? metadata : { ...metadata, agentId }, threadId);
    const projected = this.store.events(roomId, row.seq - 1, row.seq, threadId)[0]!;
    return fitRoomRow(projected, (value) => fitsRoomFrame({ kind: "result", value }));
  }

  private sendProgress(roomId: string, agent: string, messageIds?: string[], threadId?: string) {
    const peer = this.store.room(roomId)?.hostPeer;
    const membership = peer && this.store.localMembership(roomId, agent);
    if (!peer || !membership || !this.hub.peers().some(({ key }) => key === peer)) return;
    const { run, mentions } = this.store.agentProgress(roomId, agent, messageIds, threadId);
    const frame = { op: "room_status", roomId, agent, generation: membership.generation, run, ...(threadId !== undefined && { threadId }) };
    for (let offset = 0; offset < Math.max(1, mentions.length); offset += 256) {
      if (!this.hub.send(peer, { ...frame, mentions: mentions.slice(offset, offset + 256) })) return;
    }
  }

  async command<T>(membership: RoomMembership, command: Command): Promise<T> {
    const { peer } = membership;
    if (!peer || !this.store.present(membership)) throw new PeerOfflineError();
    return this.hub.request<T>(peer, { ...memberDescriptor(membership), ...command });
  }

  private async receiveControl(peer: RoomPeer, frame: Control, signal: AbortSignal) {
    // Cancel sees earlier log frames even when replication is waiting on a backfill.
    if (frame.op === "room_cancel_mention") await this.replicaWork;
    signal.throwIfAborted();
    const membership = this.mirrorMembership(peer, frame);
    const { roomId, agent, threadId } = frame;
    if (threadId !== undefined && !this.store.threadSource(roomId, threadId)) throw threadUnavailable();
    if ("requester" in frame) {
      const requester = frame.requester.owner ? membership.ownerUserId : frame.requester.id;
      // The mirror owner is a different identity namespace from non-owner room members.
      if (!frame.requester.owner && requester === membership.ownerUserId) throw notAuthorized();
      return frame.op === "room_stop"
        ? this.controls.stopRoom(roomId, agent, requester, frame.runId, threadId)
        : this.controls.cancelRoomMention(roomId, agent, frame.messageId, requester, threadId);
    }
    const value = frame.op === "room_run" ? await this.controls.roomRun(roomId, agent, threadId)
      : await this.controls.roomDetail(roomId, agent, frame.ref, threadId);
    this.mirrorMembership(peer, frame);
    return fitsRoomFrame({ kind: "result", value }) ? value : undefined;
  }

  private inReplicaLane<T>(operation: () => Promise<T>): Promise<T> {
    const current = this.replicaWork.then(operation);
    this.replicaWork = current.catch(() => undefined);
    return current;
  }
}

function memberDescriptor({ roomId, agentId, generation, joinSeq }: RoomMembership): Member {
  return { roomId, agent: roomMentionId(agentId), generation, joinSeq, memberId: agentId };
}

function fitRoomRow(row: RoomMessage, fits: (row: RoomMessage) => boolean): RoomMessage {
  return { ...row, text: fitRoomText(row.text, (text) => fits({ ...row, text })) };
}
