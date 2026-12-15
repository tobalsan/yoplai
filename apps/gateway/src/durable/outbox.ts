import { addAbortListener } from "node:events";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineDoc, type Conversation, type ConversationId, type EntryId, type Harness, type Submission, type SubmissionId, type Tx } from "@earendil-works/pi-durable";
import { channelWorkspace, type AgentConfig, type DeliveryFile, type DeliverySink, type FeedDelivery, type TurnPlan } from "@mage/shared";
import { getAgent, loadConfig } from "../config/index.js";
import type { GatewayExtensionContext } from "../extensions/context.js";
import { logWarn } from "../logging.js";
import type { RoomStore } from "../rooms/store.js";
import { channelAddress, mayDeliverToRoom, mayUseChannel, mayUseSharedPlace, sharedParentKey, sharedPlaceEligible, type DeliveryRoute, type RoomDeliveryRoute, type SharedDeliveryRoute } from "./delivery.js";
import { MainMap, ThreadMap } from "./state.js";
import { formatTurnPlan } from "./turn-plan.js";
import type { ReceiptLedger } from "./receipt-ledger.js";
import type { MaintenancePause } from "../durable-mode/maintenance.js";

type PendingRoute = Pick<DeliveryRoute, "actor" | "route"> & {
  conversationId: ConversationId;
  queuedAt: number;
  owner?: string;
  room?: RoomDeliveryRoute["room"];
  shared?: SharedDeliveryRoute["shared"];
};
type Effect = PendingRoute & {
  answerId: EntryId;
  submissions: SubmissionId[];
  state: "pending" | "sending" | "sent" | "uncertain" | "dropped";
  updatedAt: number;
  receipt?: string;
};

export type DeliveryFixture = {
  suppressWake?: boolean;
  beforeSend?: (signal: AbortSignal) => Promise<void>;
  afterSend?: (signal: AbortSignal) => Promise<void>;
};

// Durable stores persist these identifiers across upgrades.
const DeliveryDoc = defineDoc<{ routes: Record<string, PendingRoute | PendingRoute[]>; effects: Record<string, Effect> }>({
  kind: "yoplai.channel-delivery",
  scope: "session",
  version: 1,
  initial: () => ({ routes: {}, effects: {} }),
  checkpointWhen: (_state, _ops, { deltasSinceBase }) => deltasSinceBase >= 100,
});

function destinationKey({ ingress }: PendingRoute["route"]) {
  return [ingress.surface, channelWorkspace(ingress), ingress.botKey, ingress.channel, ingress.replyUnder ?? ingress.thread];
}

function effectKey(answerId: EntryId, { conversationId, route }: PendingRoute) {
  return JSON.stringify([conversationId, answerId, ...destinationKey(route)]);
}

async function sendOnce(sink: DeliverySink, input: Parameters<DeliverySink>[0]) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      sink(input),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 15_000).unref(); }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export class DeliveryQueue {
  constructor(
    private readonly harness: Harness,
    private readonly agentId: string,
    private readonly settledAnswer: (conversation: Conversation, submission: Submission) => Promise<EntryId | "waiting" | undefined>,
    private readonly publicAnswer: (conversation: Conversation, id: EntryId) => Promise<{ text: string; plan?: TurnPlan } | undefined>,
    private readonly publicFiles: (conversation: Conversation, id: EntryId) => Promise<readonly DeliveryFile[]>,
    private readonly changed: (conversationId: ConversationId) => void,
    private readonly fixture?: DeliveryFixture,
    private readonly rooms?: RoomStore,
    private readonly receipts?: ReceiptLedger,
    private readonly maintenance?: MaintenancePause,
  ) {}

  async forFeed(conversationId: ConversationId) {
    const effects = (await this.harness.snapshot(DeliveryDoc, context))?.effects ?? {};
    const byAnswer = new Map<EntryId, FeedDelivery[]>();
    for (const effect of Object.values(effects)) {
      if (effect.conversationId !== conversationId || effect.state === "dropped") continue;
      const id = effect.answerId;
      const deliveries = byAnswer.get(id) ?? [];
      deliveries.push({ surface: effect.actor.surface, state: effect.state === "sending" ? "pending" : effect.state });
      byAnswer.set(id, deliveries);
    }
    return byAnswer;
  }

  async metrics() {
    const queue = await this.harness.snapshot(DeliveryDoc, context);
    let pending = 0;
    let uncertain = 0;
    let oldest = Infinity;
    for (const routes of Object.values(queue?.routes ?? {})) {
      for (const route of Array.isArray(routes) ? routes : [routes]) {
        pending++;
        oldest = Math.min(oldest, route.queuedAt);
      }
    }
    for (const effect of Object.values(queue?.effects ?? {})) {
      if (effect.state === "pending") {
        pending++;
        oldest = Math.min(oldest, effect.queuedAt);
      } else if (effect.state === "uncertain") uncertain++;
    }
    return { pending, uncertain, oldest };
  }

  /** True when none of the owner's replies is waiting to be sent. Sent, dropped and uncertain replies are settled. */
  async settledFor(owner: string) {
    const queue = await this.harness.snapshot(DeliveryDoc, context);
    for (const routes of Object.values(queue?.routes ?? {})) {
      if ((Array.isArray(routes) ? routes : [routes]).some((route) => route.owner === owner)) return false;
    }
    return !Object.values(queue?.effects ?? {}).some((effect) =>
      effect.owner === owner && (effect.state === "pending" || effect.state === "sending"));
  }

  async enqueue(tx: Tx, conversationId: ConversationId, id: SubmissionId, routes: DeliveryRoute | DeliveryRoute[], queuedAt: number) {
    const queue = await tx.doc(DeliveryDoc);
    queue.routes[id] = (Array.isArray(routes) ? routes : [routes]).map(({ actor, route, owner, room, shared }) => ({
      actor, route, conversationId, queuedAt, ...(room ? { room } : shared ? { shared } : { owner }),
    }));
  }

  async scan(channels: GatewayExtensionContext, signal: AbortSignal) {
    const queue = await this.harness.snapshot(DeliveryDoc, context);
    if (!queue) return;
    for (const [id, queued] of Object.entries(queue.routes)) {
      if (signal.aborted || this.maintenance?.paused) return;
      const items = Array.isArray(queued) ? queued : [queued];
      const [first] = items;
      if (!first) continue;
      const submission = await this.harness.submission(Number(id) as SubmissionId, context);
      const conversation = await this.harness.conversation(first.conversationId, context);
      if (!submission || !conversation) throw new Error("Could not read queued Durable submission.");
      const answerId = await this.settledAnswer(conversation, submission);
      if (answerId === "waiting") continue;
      await this.harness.commit(async (tx) => {
        const current = await tx.doc(DeliveryDoc);
        if (!current.routes[id]) return;
        if (answerId !== undefined) for (const item of items) {
          const key = effectKey(answerId, item);
          const { ingress } = item.route;
          // A pending steer from before the key change may already have a reply effect.
          const oldKey = JSON.stringify([answerId, ingress.surface, channelWorkspace(ingress), ingress.botKey, ingress.channel]);
          const oldEffect = !item.room && !item.shared && ingress.thread === undefined ? current.effects[oldKey] : undefined;
          const effect = current.effects[key] ?? (oldEffect?.conversationId === item.conversationId ? oldEffect : undefined);
          if (effect) {
            if (!effect.submissions.includes(submission.id)) effect.submissions.push(submission.id);
            // A fresh mention can join a running thread after the channel was rebound.
            if (item.room && (effect.state === "pending" || effect.state === "dropped") &&
                (effect.room?.bindingId !== item.room.bindingId || effect.room?.generation !== item.room.generation) &&
                mayDeliverToRoom(this.agentId, item.room, ingress, this.rooms)) {
              current.effects[key] = { ...effect, ...item, state: "pending", updatedAt: Date.now() };
            }
          } else {
            current.effects[key] = { ...item, answerId, submissions: [submission.id], state: "pending", updatedAt: Date.now() };
          }
        }
        delete current.routes[id];
      }, context);
      if (answerId !== undefined) this.changed(first.conversationId);
    }
    const effects = (await this.harness.snapshot(DeliveryDoc, context))?.effects ?? {};
    for (const [key, effect] of Object.entries(effects)) {
      if (signal.aborted || this.maintenance?.paused) return;
      if (effect.state === "sending") await this.transition(key, "sending", "uncertain");
      if (effect.state === "pending") await this.send(channels, key, effect, signal);
    }
  }

  private async send(channels: GatewayExtensionContext, key: string, effect: Effect, signal: AbortSignal) {
    await this.fixture?.beforeSend?.(signal);
    if (signal.aborted) return;
    const release = this.maintenance?.tryEnter();
    if (this.maintenance && !release) return;
    try {
      await this.deliver(channels, key, effect, signal);
    } finally {
      release?.();
    }
  }

  private async deliver(channels: GatewayExtensionContext, key: string, effect: Effect, signal: AbortSignal) {
    const { route, owner, actor, answerId, conversationId } = effect;
    const conversation = await this.harness.conversation(conversationId, context);
    const answer = conversation && await this.publicAnswer(conversation, answerId);
    const { ingress } = route;
    const text = answer?.plan ? answer.text + "\n\n" + formatTurnPlan(answer.plan) : answer?.text;
    const ledger = text && this.receipts
      ? this.receipts.delivery(this.agentId, effectKey(answerId, effect), text, await this.requestKeys(effect))
      : undefined;
    const previous = ledger?.lookup();
    if (previous) {
      await this.transition(key, "pending", previous.state === "sent" ? "sent" : "uncertain", previous.receipt ?? undefined);
      return;
    }
    const allowed = answer?.text && (effect.room
      ? mayDeliverToRoom(this.agentId, effect.room, ingress, this.rooms) && await channels.verifyChannel({
        ...channelAddress(ingress), agentId: this.agentId, botKey: ingress.botKey, verifyDestination: true,
      })
      : effect.shared
        ? await this.sharedDestinationCurrent(effect) &&
          await mayUseSharedPlace(this.agentId, effect.shared.kind, actor, route, channels, this.rooms).catch(() => false)
        : owner && await mayUseChannel(this.agentId, owner, actor, route, channels, true).catch(() => false));
    const agent = getAgent(this.agentId);
    const sink = channels.getDeliverySink(route.sink);
    if (!conversation || !text || !allowed || !agent || !sink) {
      await this.transition(key, "pending", "dropped");
      return;
    }
    if (signal.aborted) return;
    const config = loadConfig();
    const base = config.server?.baseUrl ?? config.web?.baseUrl;
    const feedPath = "/chat/" + encodeURIComponent(agent.id);
    const url = !effect.room && !effect.shared && !ingress.thread && base && URL.canParse(feedPath, base) ? new URL(feedPath, base) : undefined;
    const feedUrl = url && (url.protocol === "http:" || url.protocol === "https:") ? url.href : undefined;
    if (!await this.transition(key, "pending", "sending")) return;
    if ((effect.room && !mayDeliverToRoom(this.agentId, effect.room, ingress, this.rooms)) ||
        (effect.shared && !await this.sharedDestinationCurrent(effect))) {
      await this.transition(key, "sending", "dropped");
      return;
    }
    ledger?.attempted();
    const result = await sendOnce(sink, {
      agent, text,
      destination: route.destination, durable: { ingress: route.ingress, feedUrl },
    });
    const receipt = typeof result?.receipt === "string" && result.receipt.trim() ? result.receipt : undefined;
    if (receipt) ledger?.sent(receipt);
    if (this.fixture?.afterSend) {
      await this.fixture.afterSend(signal);
      if (signal.aborted) return;
    }
    const sent = await this.transition(key, "sending", receipt ? "sent" : "uncertain", receipt);
    if (sent && receipt && (ingress.surface === "slack" || ingress.surface === "mattermost")) {
      await this.sendFiles(conversation, effect, agent, sink, signal);
    }
  }

  private async requestKeys({ room, conversationId, route, submissions }: Effect) {
    // A bound root mention has its own provider message id. The Durable
    // submission id can change if replay groups different room events.
    if (room && !route.ingress.thread && route.ingress.replyUnder) {
      return [JSON.stringify(["room", room.id, ...destinationKey(route)])];
    }
    // An admitted input keeps its request id across restore, even if its answer
    // receives a different id because intervening work was rolled back.
    const keys = await Promise.all(submissions.map(async (id) => {
      const submission = await this.harness.submission(id, context);
      const requestId = (await submission?.status(context))?.requestId;
      if (requestId) return JSON.stringify([conversationId, requestId, ...destinationKey(route)]);
    }));
    return keys.filter((key) => key !== undefined);
  }

  private async sendFiles(
    conversation: Conversation,
    { route: { destination, ingress }, answerId }: Effect,
    agent: AgentConfig,
    sink: DeliverySink,
    shutdown: AbortSignal,
  ) {
    if (shutdown.aborted) return;
    const deadline = new AbortController();
    const signal = AbortSignal.any([shutdown, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(new Error("File delivery timed out after 60 seconds")), 60_000).unref();
    let abortListener: Disposable | undefined;
    try {
      const aborted = new Promise<never>((_resolve, reject) => {
        abortListener = addAbortListener(signal, () => reject(signal.reason));
      });
      const deliver = async () => {
        const files = await this.publicFiles(conversation, answerId);
        signal.throwIfAborted();
        if (files.length) await sink({ agent, destination, text: "", durable: { ingress, files }, signal });
      };
      await Promise.race([deliver(), aborted]);
    } catch (error) {
      logWarn("Durable channel file delivery failed", { agentId: this.agentId, answerId, surface: ingress.surface, error: String(error) });
    } finally {
      abortListener?.[Symbol.dispose]();
      clearTimeout(timer);
    }
  }

  private async sharedDestinationCurrent({ shared, actor, conversationId, route: { ingress } }: Effect) {
    if (!shared || shared.key !== sharedParentKey(shared.kind, actor, ingress) ||
        !sharedPlaceEligible(this.agentId, shared.kind, ingress, this.rooms)) return false;
    const parent = (await this.harness.snapshot(MainMap, context))?.parents?.[shared.key];
    if (parent?.id !== shared.parentId || parent.archived) return false;
    if (!shared.thread) return !ingress.thread && parent.id === conversationId;
    const child = (await this.harness.snapshot(ThreadMap, context))?.threads[shared.thread.id];
    return child?.conversationId === conversationId && child.parent?.id === parent.id &&
      child.generation === shared.thread.generation && child.deletedAt === undefined;
  }

  private async transition(key: string, from: Effect["state"], state: Effect["state"], receipt?: string) {
    const changed = await this.harness.commit(async (tx) => {
      const { effects } = await tx.doc(DeliveryDoc);
      const effect = effects[key];
      if (effect?.state !== from) return undefined;
      effect.state = state;
      effect.updatedAt = Date.now();
      if (receipt) effect.receipt = receipt;
      return { conversationId: effect.conversationId, answerId: effect.answerId, surface: effect.actor.surface };
    }, context);
    if (!changed) return false;
    if (state === "uncertain") logWarn("Durable channel delivery is uncertain", { agentId: this.agentId, ...changed });
    if (state !== "sending") this.changed(changed.conversationId);
    return true;
  }
}
