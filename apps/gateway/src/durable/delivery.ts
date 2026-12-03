import { channelWorkspace, type ChannelActor, type ChannelIngress, type ChannelRoute, type ChannelAddress, type ChannelPlaceKind } from "@yoplai/shared";
import { getAgent, loadConfig } from "../config/index.js";
import type { RoomStore } from "../rooms/store.js";
import { durableAgentEligible, durableModeFor } from "../durable-mode/resolve.js";
import type { GatewayExtensionContext } from "../extensions/context.js";
import { requireActorExecution } from "../extensions/runtime.js";
import { logWarn } from "../logging.js";
import type { MaintenancePause } from "../durable-mode/maintenance.js";

export type DeliveryRoute = { actor: ChannelActor; route: ChannelRoute } & (
  | { owner: string; room?: never; shared?: never }
  | { owner?: never; room: { id: string; bindingId: string; generation: number }; shared?: never }
  | { owner?: never; room?: never; shared: { key: string; parentId: number; kind: ChannelPlaceKind; thread?: { id: string; generation: number } } }
);
export type SharedDeliveryRoute = Extract<DeliveryRoute, { shared: object }>;
export type RoomDeliveryRoute = Extract<DeliveryRoute, { room: object }>;

export function channelAddress(ingress: ChannelIngress): ChannelAddress {
  return { surface: ingress.surface, workspace: channelWorkspace(ingress), channelId: ingress.channel };
}

export function matchesChannel(actor: ChannelActor, route: ChannelRoute) {
  const { ingress, destination } = route;
  return route.sink === ingress.surface && destination.channel === ingress.channel && !!ingress.channel &&
    destination.user === undefined &&
    ingress.surface === actor.surface && channelWorkspace(ingress) === channelWorkspace(actor);
}

export function mayDeliverToRoom(agentId: string, room: RoomDeliveryRoute["room"], ingress: ChannelIngress, rooms?: RoomStore) {
  const binding = rooms?.channelBinding(channelAddress(ingress));
  return binding?.id === room.bindingId && binding.roomId === room.id &&
    rooms?.localMembership(room.id, agentId)?.generation === room.generation && durableAgentEligible(getAgent(agentId));
}

export function sharedParentKey(kind: ChannelPlaceKind, actor: ChannelActor, ingress: ChannelIngress) {
  const { workspace, channelId } = channelAddress(ingress);
  return `${kind}:${ingress.surface}:${workspace}:${kind === "dm" ? actor.id : channelId}`;
}

export function sharedPlaceEligible(agentId: string, kind: ChannelPlaceKind, ingress: ChannelIngress, rooms?: RoomStore) {
  return durableAgentEligible(getAgent(agentId)) && (kind !== "channel" || !rooms?.channelBinding(channelAddress(ingress)));
}

export async function mayUseSharedPlace(
  agentId: string, kind: ChannelPlaceKind, actor: ChannelActor, route: ChannelRoute,
  channels: GatewayExtensionContext, rooms?: RoomStore, command = false,
) {
  const { ingress } = route;
  return matchesChannel(actor, route) && sharedPlaceEligible(agentId, kind, ingress, rooms) &&
    await channels.verifyChannelPlace({ agentId, kind, actor, ingress, unpaired: kind === "dm", command });
}

export async function mayUseChannel(
  agentId: string, owner: string, actor: ChannelActor, route: ChannelRoute, channels: GatewayExtensionContext,
  verifyDestination = false,
) {
  const { ingress } = route;
  if (!matchesChannel(actor, route)) return false;
  if (await channels.resolveChannelOwner(ingress.surface, { agentId, ingress, actor, verifyDestination }) !== owner) return false;
  if (!await durableModeFor(owner === "local" ? undefined : owner, getAgent(agentId))) return false;
  try {
    await requireActorExecution(agentId, loadConfig(), owner);
    return true;
  } catch {
    return false;
  }
}

/** One scan at a time, including outcome commits. A periodic scan covers lost wakes. */
export class DeliveryWorker {
  private readonly abort = new AbortController();
  private readonly timer: ReturnType<typeof setInterval>;
  private scanning?: Promise<void>;

  constructor(
    private readonly scan: (signal: AbortSignal) => Promise<void>,
    private readonly maintenance?: MaintenancePause,
  ) {
    this.timer = setInterval(this.wake, 250).unref();
  }

  wake = () => {
    if (this.abort.signal.aborted || this.scanning || this.maintenance?.paused) return;
    this.scanning = this.scan(this.abort.signal).catch(() => {
      logWarn("Durable channel delivery scan failed");
    }).finally(() => { this.scanning = undefined; });
  };

  async close() {
    clearInterval(this.timer);
    this.abort.abort();
    await this.scanning;
  }
}
