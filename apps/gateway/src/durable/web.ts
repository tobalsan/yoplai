import { cliRuntimeNeedsAccount } from "../agent-management/cli-runtimes.js";
import fs from "node:fs/promises";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SubmissionId } from "@earendil-works/pi-durable";
import { channelWorkspace, type AgentConfig, type ChannelAddress, type ChannelAdmission, type ChannelCommand, type ChannelMessageInput, type DurableStopResult, type FeedDetail, type HistoryViewMode, type RoomRunTrace } from "@mage/shared";
import { CONFIG_DIR, getAgent, loadConfig } from "../config/index.js";
import type { GatewayExtensionContext } from "../extensions/context.js";
import { requireActorExecution, type ExtensionRuntime } from "../extensions/runtime.js";
import { durableAgentEligible, durableModeFor } from "../durable-mode/resolve.js";
import { ingressFence } from "../durable-mode/fence.js";
import { backupHome, roomDatabase, snapshotAgents } from "../durable-mode/backup.js";
import { MaintenancePause } from "../durable-mode/maintenance.js";
import { registerDurableDrain } from "../durable-mode/flip.js";
import { ProducerPins } from "../durable-mode/producer-pins.js";
import { logError } from "../logging.js";
import type { OpsMetrics } from "../server/ops-metrics.js";
import type { DurableHostOptions } from "./host.js";
import { durableStorePath } from "./store-path.js";
import { channelAddress, DeliveryWorker, matchesChannel, mayDeliverToRoom, mayUseChannel, mayUseSharedPlace, sharedPlaceEligible, type RoomDeliveryRoute } from "./delivery.js";
import { channelHistoryContext, readChannelHistory } from "./channel-history.js";
import type { RoomEvent, RoomStore } from "../rooms/store.js";
import { PeerOfflineError, RoomPeerHub } from "../rooms/peer-hub.js";
import { LinkedRooms } from "../rooms/linked-rooms.js";
import { ReceiptLedger } from "./receipt-ledger.js";

export class DurableWeb {
  readonly roomPeers = new RoomPeerHub();
  private readonly hosts = new Map<string, ReturnType<typeof import("./host.js").DurableHost.open>>();
  private readonly suspendedAgents = new Map<string, Promise<void>>();
  private readonly activityListeners = new Set<(agentId: string, owner: string) => void>();
  private readonly channelAdmissions = new Map<string, Promise<ChannelAdmission>>();
  private closing?: Promise<void>;
  private backupTask?: ReturnType<typeof backupHome>;
  private recovering?: Promise<void>;
  private recovered = false;
  private readonly delivery?: DeliveryWorker;
  private readonly unsubscribeRooms?: () => void;
  private roomThreadSweep?: ReturnType<typeof setInterval>;
  private readonly pins = new ProducerPins(CONFIG_DIR);
  private readonly receipts = new ReceiptLedger(CONFIG_DIR);
  private readonly maintenance = new MaintenancePause();
  private readonly unregisterDrain = registerDurableDrain((owner) => this.quiescent(owner));

  constructor(
    private readonly runtime: ExtensionRuntime,
    private readonly metrics: OpsMetrics,
    private readonly options: DurableHostOptions = {},
    private readonly channels?: GatewayExtensionContext,
    private readonly rooms?: RoomStore,
  ) {
    this.unsubscribeRooms = rooms?.onEvent((event) => this.onRoomEvent(event));
    if (rooms) {
      if (options.now) rooms.clock = options.now;
      rooms.agentName = (agentId) => getAgent(agentId)?.name ?? agentId;
      this.roomThreadSweep = setInterval(() => this.sweepRoomThreads(), options.threadSweepIntervalMs ?? 60_000);
      this.roomThreadSweep.unref();
    }
    if (rooms) new LinkedRooms(rooms, this.roomPeers, this);
    if (!channels) return;
    this.delivery = new DeliveryWorker(async (signal) => {
      for (const opening of this.hosts.values()) {
        if (signal.aborted || this.maintenance.paused) return;
        const host = await opening.catch(() => undefined);
        await host?.deliveries.scan(channels, signal);
      }
    }, this.maintenance);
    const checkChannel = ({ agentId, owner, actor, route }: Pick<ChannelCommand, "agentId" | "actor" | "route"> & { owner: string }) => async () => {
      if (this.closing) throw new Error("Gateway is shutting down.");
      const allowed = await mayUseChannel(agentId, owner, actor, route, channels);
      if (this.closing) throw new Error("Gateway is shutting down.");
      return allowed;
    };
    channels.connectChannelInput(async (input) => {
      const release = await ingressFence.enter(input.owner ?? "local");
      try {
        if (input.owner === undefined) {
          if (input.kind === undefined || (input.kind === "channel" && rooms?.channelBinding(channelAddress(input.route.ingress)))) {
            return await this.submitRoomChannel(input);
          }
          return await this.submitSharedChannel({ ...input, kind: input.kind }, channels);
        }
        const { owner, agentId, requestId } = input;
        const agent = getAgent(agentId);
        const eligible = checkChannel(input);
        const durable = !!agent && input.surface === input.actor.surface && await eligible();
        const duplicate = this.pinnedElsewhere(owner, agentId, requestId, durable);
        if (duplicate) return duplicate;
        if (!durable) {
          if (agent) this.pins.claim(owner, agentId, requestId, "legacy");
          return { status: "not_durable" };
        }
        const admission = await (await this.host(agent)).submitChannel(input, eligible, () => { this.pins.claim(owner, agentId, requestId, "durable"); });
        if (admission.status !== "not_durable") return admission;
        // Eligibility can change while the host admits, so the handoff to the legacy path is decided here too.
        const late = this.pinnedElsewhere(owner, agentId, requestId, false);
        if (late) return late;
        this.pins.claim(owner, agentId, requestId, "legacy");
        return admission;
      } finally {
        release();
      }
    });
    channels.connectChannelCommand(async (input) => {
      const agent = getAgent(input.agentId);
      if (input.kind) {
        const { agentId, kind, actor, route } = input;
        if (this.closing || !durableAgentEligible(agent) || !sharedPlaceEligible(agentId, kind, route.ingress, rooms)) {
          return { status: "not_durable" };
        }
        const eligible = async () => !this.closing && await mayUseSharedPlace(agentId, kind, actor, route, channels, rooms, true) &&
          !this.closing && sharedPlaceEligible(agentId, kind, route.ingress, rooms);
        if (input.command === "ignored") return { status: await eligible() ? "ignored" : "not_durable" };
        return (await this.host(agent)).stopSharedChannel(input, eligible);
      }
      const release = await ingressFence.enter(input.owner);
      try {
        const eligible = checkChannel(input);
        if (!agent || !await eligible()) return { status: "not_durable" };
        if (input.command === "ignored") return { status: "ignored" };
        return await (await this.host(agent)).stopChannel(input, eligible);
      } finally {
        release();
      }
    });
    channels.connectWebhookInput(async (input) => {
      if (input.owner === undefined) {
        const agent = await this.backgroundAgent(input.agentId, undefined, input.team);
        return agent ? (await this.host(agent)).submitWebhook(input) : { status: "not_durable" };
      }
      const { owner, agentId } = input;
      const release = await ingressFence.enter(owner);
      try {
        const agent = await this.backgroundAgent(agentId, owner);
        // A delivery without an id gets no dedupe, as before.
        const producerId = input.deliveryId === undefined ? undefined : `webhook:${input.name}:${input.deliveryId}`;
        if (producerId !== undefined) {
          const duplicate = this.pinnedElsewhere(owner, agentId, producerId, !!agent);
          if (duplicate) return duplicate;
        }
        if (!agent) {
          if (producerId !== undefined && getAgent(agentId)) this.pins.claim(owner, agentId, producerId, "legacy");
          return { status: "not_durable" };
        }
        return await (await this.host(agent)).submitWebhook(input, producerId === undefined ? undefined
          : () => { this.pins.claim(owner, agentId, producerId, "durable"); });
      } finally {
        release();
      }
    });
    channels.connectSubagentReport(async (input) => {
      const release = await ingressFence.enter(input.owner);
      try {
        const room = input.target !== "main" && "roomId" in input.target;
        const agent = room ? getAgent(input.agentId) : await this.backgroundAgent(input.agentId, input.owner);
        return agent && (!room || durableAgentEligible(agent)) ? await (await this.host(agent)).submitSubagentReport(input) : { status: "not_durable" };
      } finally {
        release();
      }
    });
    channels.connectExtensionInput(async (input) => {
      const release = await ingressFence.enter(input.owner);
      try {
        const agent = await this.backgroundAgent(input.agentId, input.owner);
        return agent ? await (await this.host(agent)).submitExtensionInput(input) : { status: "not_durable" };
      } finally {
        release();
      }
    });
    channels.connectJobTick(async (input) => {
      // A tick runs until its child settles, so its section ends at admission, not here.
      const release = await ingressFence.enter(input.owner ?? "local");
      try {
        const agent = await this.backgroundAgent(input.agentId, input.owner, input.team);
        return agent ? await (await this.host(agent)).runJobTick(input, release) : { status: "not_durable" };
      } finally {
        release();
      }
    });
  }

  /** A retry that now maps to the other backend than the one that took the event is a duplicate. */
  private pinnedElsewhere(owner: string, agentId: string, producerId: string, durable: boolean): { status: "admitted"; duplicate: true } | undefined {
    const pinned = this.pins.pinned(owner, agentId, producerId);
    if (pinned !== undefined && pinned !== (durable ? "durable" : "legacy")) return { status: "admitted", duplicate: true };
  }

  private async submitSharedChannel(input: ChannelMessageInput & { kind: NonNullable<ChannelMessageInput["kind"]> }, channels: GatewayExtensionContext): Promise<ChannelAdmission> {
    const { agentId, kind, actor, route, message } = input;
    const agent = getAgent(agentId);
    const eligible = () => !this.closing && sharedPlaceEligible(agentId, kind, route.ingress, this.rooms);
    if (!durableAgentEligible(agent) || !eligible()) return { status: "not_durable" };
    if (cliRuntimeNeedsAccount(agent)) return { status: "ignored" };
    if (input.externallyShared || input.surface !== route.ingress.surface ||
        (kind !== "dm" && !input.mentioned) || !message?.id || !Number.isFinite(message.timestamp) ||
        (!input.text.trim() && !input.attachments?.length && !input.attachmentPreview)) return { status: "ignored" };
    return (await this.host(agent)).submitSharedChannel(input,
      async () => eligible() && await mayUseSharedPlace(agentId, kind, actor, route, channels, this.rooms) && eligible(),
      (notBefore, after) => readChannelHistory(channels, input, notBefore, after),
    );
  }

  private async submitRoomChannel(input: ChannelMessageInput): Promise<ChannelAdmission> {
    const { agentId, actor, route, message, surface } = input;
    const { ingress } = route;
    const { rooms, channels } = this;
    const binding = rooms?.channelBinding(channelAddress(ingress));
    if (!binding || !rooms || !channels) return { status: "not_durable" };
    if (rooms.isArchived(binding.roomId)) return { status: "ignored" };
    const membership = rooms.localMembership(binding.roomId, agentId);
    if (this.closing || !input.mentioned || input.externallyShared || !membership ||
        !durableAgentEligible(getAgent(agentId)) || cliRuntimeNeedsAccount(getAgent(agentId)) || surface !== ingress.surface || !matchesChannel(actor, route) ||
        !message?.id || !Number.isFinite(message.timestamp) || message.timestamp < binding.createdAt ||
        !input.text.trim()) return { status: "ignored" };
    const prefix = surface === "mattermost" ? "mm" : surface;
    const workspace = channelWorkspace(ingress);
    const key = surface === "mattermost" ? `${prefix}:${workspace}` : `${prefix}:${workspace}:${ingress.channel}`;
    const delivery: RoomDeliveryRoute = {
      actor, route: { ...route, ingress: { ...ingress, replyUnder: ingress.thread ?? message.id } },
      room: { id: binding.roomId, bindingId: binding.id, generation: membership.generation },
    };
    const eligible = () => !this.closing && mayDeliverToRoom(agentId, delivery.room, ingress, rooms) &&
      !rooms.isArchived(binding.roomId);
    if (ingress.thread) {
      const agent = getAgent(agentId);
      if (!durableAgentEligible(agent)) return { status: "ignored" };
      const host = await this.host(agent);
      if (!eligible()) return { status: "ignored" };
      return host.submitRoomThread({
        ...input, attachments: undefined, attachmentPreview: undefined,
        route: delivery.route, requestId: `${key}:${message.id}`, delivery, notBefore: binding.createdAt,
        readHistory: (after) => readChannelHistory(channels, input, binding.createdAt, after),
      }, membership, eligible);
    }
    const producerId = `${key}:${message.id}:${agentId}`;
    if (rooms.hasProducer(binding.roomId, producerId)) return { status: "admitted", duplicate: true };
    const admissionKey = JSON.stringify([binding.id, producerId]);
    const pending = this.channelAdmissions.get(admissionKey);
    if (pending) {
      const result = await pending;
      return result.status === "admitted" ? { status: "admitted", duplicate: true } : result;
    }
    const admission = (async (): Promise<ChannelAdmission> => {
      const notBefore = binding.createdAt;
      const history = await readChannelHistory(channels, input, notBefore, rooms.channelCursor(binding.id, agentId));
      if (!eligible()) return { status: "ignored" };
      const context = channelHistoryContext(history, { notBefore, before: message, after: rooms.channelCursor(binding.id, agentId) });
      const { duplicate } = rooms.append(binding.roomId, producerId,
        { id: `${prefix}:${binding.workspace}:${actor.id}`, name: actor.name },
        input.text, { kind: "user", surface, mentions: [agentId], channel: { delivery, agentId, message, history: context } });
      return { status: "admitted", duplicate };
    })();
    this.channelAdmissions.set(admissionKey, admission);
    try {
      return await admission;
    } finally {
      this.channelAdmissions.delete(admissionKey);
    }
  }

  async verifyRoomChannel(roomId: string, owner: string | undefined, address: ChannelAddress) {
    const { rooms, channels } = this;
    if (!rooms || !channels) return false;
    const results = await Promise.all(rooms.agentsForRoom(roomId).map(async (agentId) => {
      const membership = rooms.localMembership(roomId, agentId);
      if (membership && durableAgentEligible(getAgent(agentId)) &&
          await channels.verifyChannel({ ...address, agentId, owner })) return membership;
    }));
    return results.some((membership) => membership &&
      rooms.localMembership(roomId, membership.agentId)?.generation === membership.generation &&
      durableAgentEligible(getAgent(membership.agentId)));
  }

  now() {
    return this.options.now?.() ?? Date.now();
  }

  /** Closes web room threads that were idle for 24 hours and writes their digest rows into the room log. */
  private sweepRoomThreads() {
    if (this.closing || this.maintenance.paused) return;
    try {
      this.rooms?.sweepThreads();
    } catch (error) {
      logError("Could not close idle room threads", error);
    }
  }

  private onRoomEvent(event: RoomEvent) {
    if (!this.rooms || this.closing || event.type === "accessChanged" || event.type === "agentStatus") return;
    const { roomId } = event;
    const threadId = event.type === "threadAppended" ? event.threadId : undefined;
    // A reconnect also wakes the threads of the room, so an answer finished during the outage is published.
    const wake = (agentId: string, host: ReturnType<DurableWeb["host"]> | undefined) => {
      void host?.then((opened) => event.type === "mirrorSynced" ? opened.wakeRoomScopes(roomId) : opened.wakeRoom(roomId, threadId)).catch((error: unknown) => {
        logError("Could not open Durable room agent", error, { agentId, roomId });
      });
    };
    if (event.type === "roomDeleted") {
      for (const [agentId, host] of this.hosts) wake(agentId, host);
      return;
    }
    if (event.type === "agentRemoved") {
      if (!event.membership.peer) wake(event.agentId, this.hosts.get(event.agentId));
      return;
    }
    const agentIds = event.type === "agentAdded" || event.type === "mirrorSynced" ? [event.agentId] : this.rooms.agentsForRoom(roomId);
    for (const agentId of agentIds) {
      if (!this.rooms.localMembership(roomId, agentId)) continue;
      const agent = getAgent(agentId);
      if (durableAgentEligible(agent) && !this.suspendedAgents.has(agentId)) wake(agentId, this.host(agent));
    }
  }

  async roomDetail(roomId: string, agentId: string, ref: { conversationId: number; answerId: number }, threadId?: string): Promise<Pick<FeedDetail, "reasoning" | "toolCalls" | "parts"> | undefined> {
    const membership = this.rooms?.membership(roomId, agentId);
    if (membership?.peer) {
      try {
        return await this.rooms?.linked?.command(membership, { op: "room_detail", ref, threadId });
      } catch (error) {
        if (!(error instanceof PeerOfflineError)) throw error;
        return;
      }
    }
    if (!membership || this.closing || this.suspendedAgents.has(agentId)) return;
    const agent = getAgent(agentId);
    if (durableAgentEligible(agent)) return (await this.host(agent)).roomDetail(roomId, ref, threadId);
  }

  async roomRun(roomId: string, agentId: string, threadId?: string): Promise<RoomRunTrace | undefined> {
    const membership = this.rooms?.membership(roomId, agentId);
    if (membership?.peer) return this.rooms?.linked?.command(membership, { op: "room_run", threadId });
    if (!membership || membership.peer || this.closing || this.suspendedAgents.has(agentId)) return;
    const agent = getAgent(agentId);
    if (durableAgentEligible(agent)) return (await this.host(agent)).roomRun(roomId, threadId);
  }

  async stopRoom(roomId: string, agentId: string, userId: string, runId?: string, threadId?: string): Promise<DurableStopResult | { forbidden: true } | undefined> {
    const membership = this.rooms?.membership(roomId, agentId);
    if (!membership) return;
    const eligible = () => this.rooms?.membership(roomId, agentId)?.generation === membership.generation &&
      this.rooms.mayAccess(roomId, userId);
    if (!eligible()) return;
    if (membership.peer) return this.rooms?.linked?.command(membership, {
      op: "room_stop", runId, threadId, requester: { id: userId, owner: membership.ownerUserId === userId },
    });
    const agent = getAgent(agentId);
    if (this.closing || this.suspendedAgents.has(agentId) || !durableAgentEligible(agent)) return { status: "already_finished" as const };
    return (await this.host(agent)).stopRoom(roomId, userId, eligible, runId, threadId);
  }

  async cancelRoomMention(roomId: string, agentId: string, messageId: string, userId: string, threadId?: string): Promise<"cancelled" | "forbidden" | "missing" | "conflict" | undefined> {
    const { rooms } = this;
    if (!rooms || this.closing) return "missing";
    const member = rooms.membership(roomId, agentId);
    if (member?.peer) {
      if (!rooms.mayAccess(roomId, userId) || !rooms.linked) return "missing";
      return rooms.linked.command(member, {
        op: "room_cancel_mention", messageId, threadId, requester: { id: userId, owner: member.ownerUserId === userId },
      });
    }
    const findHost = () => {
      if (this.closing || this.suspendedAgents.has(agentId)) return;
      const current = getAgent(agentId);
      return this.hosts.get(agentId) ?? (durableAgentEligible(current) && rooms.membership(roomId, agentId) ? this.host(current) : undefined);
    };
    const host = findHost();
    if (host) return (await host).cancelRoomMention(roomId, agentId, messageId, userId, threadId);
    const request = rooms.cancellableMention(roomId, messageId, agentId, userId, threadId);
    if (request.status !== "received") return request.status;
    const id = request.submissionId as SubmissionId | null;
    if (id === null) {
      rooms.endUnsubmittedMention(roomId, messageId, agentId, threadId);
      return "cancelled";
    }

    // An inactive agent can have a persisted input. Read its status without starting its scheduler.
    await this.suspendedAgents.get(agentId);
    const filename = durableStorePath(CONFIG_DIR, agentId);
    const file = await fs.stat(filename).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    let status: string | undefined;
    if (file?.isFile()) {
      const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");
      const storage = await openNodeSqliteStorage(filename);
      try {
        status = (await storage.submission(id, BACKGROUND_CONTEXT))?.status;
      } finally {
        await storage.close(BACKGROUND_CONTEXT);
      }
    }
    const opened = findHost();
    if (opened) return (await opened).cancelRoomMention(roomId, agentId, messageId, userId, threadId);
    if (this.closing) return "missing";
    const current = rooms.cancellableMention(roomId, messageId, agentId, userId, threadId);
    if (current.status !== "received") return current.status;
    if (current.submissionId !== id || (status && status !== "queued")) return "conflict";
    // Recovery withdraws this batch before it lets the agent resume.
    rooms.updateSubmissionMentions(roomId, agentId, id, "ended", threadId);
    return "cancelled";
  }

  private async backgroundAgent(agentId: string, owner?: string, team?: true) {
    if (this.closing) throw new Error("Gateway is shutting down.");
    const config = loadConfig();
    const multiUser = config.extensions?.multiUser?.enabled;
    const agent = getAgent(agentId);
    if (team) return multiUser && owner === undefined && durableAgentEligible(agent) ? agent : undefined;
    if (!owner || (!multiUser && owner !== "local")) return;
    if (!agent || !await durableModeFor(owner === "local" ? undefined : owner, agent)) return;
    try {
      await requireActorExecution(agentId, config, owner);
      return agent;
    } catch {
      return undefined;
    }
  }

  host(agent: AgentConfig) {
    if (this.closing) throw new Error("Gateway is shutting down.");
    if (this.suspendedAgents.has(agent.id) || !getAgent(agent.id)) throw new Error("The agent is unavailable.");
    let host = this.hosts.get(agent.id);
    if (!host) {
      host = import("./host.js").then(({ DurableHost }) => DurableHost.open(CONFIG_DIR, agent, this.runtime, this.metrics, {
        ...this.options,
        receipts: this.receipts,
        maintenance: this.maintenance,
        onActivity: (owner) => {
          for (const listener of this.activityListeners) listener(agent.id, owner);
        },
        wakeDelivery: this.options.deliveryFixture?.suppressWake ? undefined : this.delivery?.wake,
      }, this.rooms, this.channels));
      this.hosts.set(agent.id, host);
      void host.catch(() => this.hosts.delete(agent.id));
    }
    return host;
  }

  onActivity(listener: (agentId: string, owner: string) => void) {
    this.activityListeners.add(listener);
    return () => { this.activityListeners.delete(listener); };
  }

  async existingHost(agent: AgentConfig) {
    if (this.suspendedAgents.has(agent.id)) return;
    const opened = this.hosts.get(agent.id);
    if (opened) return opened;
    const exists = await fs.stat(durableStorePath(CONFIG_DIR, agent.id)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (exists?.isFile() && !this.suspendedAgents.has(agent.id) && getAgent(agent.id)) return this.host(agent);
  }

  /** Read-only Durable chats of the owner for the old client. Opens an existing store only. */
  async readOnlyChats(agent: AgentConfig, owner: string) {
    const host = await this.existingHost(agent);
    return host ? host.readOnlyChats(owner) : [];
  }

  async readOnlyHistory(agent: AgentConfig, owner: string, sessionId: string, view: HistoryViewMode, limit?: number, before?: string) {
    const host = await this.existingHost(agent);
    return host ? host.readOnlyHistory(owner, sessionId, view, limit, before) : { messages: [], view };
  }

  async activity(agent: AgentConfig, owner: string) {
    const host = await this.existingHost(agent);
    return host ? host.activity(owner) : { running: false, working: { main: false, threads: [] }, lastResponseAt: 0, lastResponseThread: null, replies: { main: 0, threads: {} }, excerpt: "" };
  }

  async conversationReplies(agent: AgentConfig, owner: string) {
    const host = await this.existingHost(agent);
    return host ? host.conversationReplies(owner) : { main: 0, threads: {} as Record<string, number> };
  }

  resumeExisting(agents: readonly AgentConfig[]) {
    return this.recovering ??= this.openExisting(agents).finally(() => { this.recovered = true; });
  }

  private async openExisting(agents: readonly AgentConfig[]) {
    await Promise.all(agents.filter(durableAgentEligible).map(async (agent) => {
      try {
        const store = await fs.stat(durableStorePath(CONFIG_DIR, agent.id)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        // Shutdown can begin while the filesystem check is pending.
        const rooms = this.rooms;
        const hasRoomEvents = rooms && (rooms.roomsForAgent(agent.id).some(({ roomId }) => rooms.lastSeq(roomId) > 0) ||
          rooms.pendingThreads(agent.id).length > 0);
        if ((store?.isFile() || hasRoomEvents) && !this.closing) await this.host(agent);
      } catch (error) {
        logError("Could not resume Durable agent", error, { agentId: agent.id });
      }
    }));
  }

  backup() {
    const rooms = this.rooms;
    if (!rooms || this.closing) throw new Error("Gateway is unavailable for backup.");
    if (this.backupTask) throw new Error("A Durable backup is already running.");
    return this.backupTask = backupHome(CONFIG_DIR, (root) =>
      this.maintenance.snapshot(async (signal) => {
        const openHosts = await Promise.all([...this.hosts.values()].map((opening) => opening.catch(() => undefined)));
        signal.throwIfAborted();
        const agents = await snapshotAgents(CONFIG_DIR, root, signal);
        await this.options.afterBackupAgentSnapshots?.(signal);
        signal.throwIfAborted();
        const roomSequences = await rooms.backup(path.join(root, roomDatabase), signal);
        const watermarks = [];
        for (const host of openHosts) {
          if (host) watermarks.push(...await host.roomWatermarks());
        }
        return { agents, watermarks, roomSequences };
      }, this.options.backupPauseMs),
    ).finally(() => {
      this.backupTask = undefined;
      this.delivery?.wake();
    });
  }

  async deliveryMetrics() {
    await this.recovering;
    let pending = 0;
    let uncertain = 0;
    let oldest = Infinity;
    for (const opening of this.hosts.values()) {
      const host = await opening.catch(() => undefined);
      if (!host) continue;
      const counts = await host.deliveries.metrics();
      pending += counts.pending;
      uncertain += counts.uncertain;
      oldest = Math.min(oldest, counts.oldest);
    }
    return { queueAgeSeconds: Number.isFinite(oldest) ? Math.max(0, (Date.now() - oldest) / 1000) : 0, pending, uncertain };
  }

  close() {
    return this.closing ??= this.closeHosts();
  }

  async closeAgent(id: string): Promise<() => void> {
    const release = () => { this.suspendedAgents.delete(id); };
    const opening = this.hosts.get(id);
    this.hosts.delete(id);
    const closed = Promise.resolve(opening).catch(() => undefined).then(async (host) => { await host?.close(); });
    this.suspendedAgents.set(id, closed);
    try {
      await closed;
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  /** True when no Durable run, queued input or pending reply of the owner remains on any agent. */
  private async quiescent(owner: string) {
    // Stores still being reopened at startup can hold queued inputs and replies that no host reports yet.
    if (this.recovering && !this.recovered) return false;
    this.delivery?.wake();
    for (const opening of [...this.hosts.values()]) {
      const host = await opening.catch(() => undefined);
      if (host && !await host.quiescent(owner)) return false;
    }
    return true;
  }

  private async closeHosts() {
    await this.backupTask?.catch(() => undefined);
    this.unregisterDrain();
    clearInterval(this.roomThreadSweep);
    this.unsubscribeRooms?.();
    this.rooms?.linked?.close();
    await this.delivery?.close();
    await Promise.all([...this.hosts.values()].map(async (opening) => {
      const host = await opening.catch(() => undefined);
      await host?.close();
    }));
    this.pins.close();
    this.receipts.close();
  }
}
