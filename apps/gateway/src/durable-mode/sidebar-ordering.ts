import { addGatewaySuffix, isSupportedRemoteAgentId, removeGatewaySuffix } from "../relay/agent-id.js";
import { isRoomPinKey, roomPinPrefix } from "./sidebar-room-key.js";
import type { SidebarGroup, SidebarOrder } from "./sidebar-order-store.js";

/** Leave hidden IDs in their slots and fill the other slots with the displayed order. */
export function applyVisibleOrder(stored: readonly string[], shown: readonly string[]): string[] {
  const visible = new Set(shown);
  return replaceSlots(stored, shown, (id) => visible.has(id));
}

function replaceSlots(stored: readonly string[], replacement: readonly string[], replaceable: (id: string) => boolean): string[] {
  const result: string[] = [];
  let next = 0;
  for (const id of stored) {
    if (!replaceable(id)) result.push(id);
    else if (next < replacement.length) result.push(replacement[next++]);
  }
  return result.concat(replacement.slice(next));
}

function replaceGroupMembers(
  current: readonly SidebarGroup[],
  groups: readonly SidebarGroup[],
  mergeMembers: (stored: string[], incoming: string[]) => string[],
): SidebarGroup[] {
  const prior = new Map(current.map((group) => [group.id, group.agentIds]));
  return groups.map((group) => ({
    ...group,
    agentIds: mergeMembers(prior.get(group.id) ?? [], group.agentIds),
  }));
}

function normalizeLayout(order: SidebarOrder): SidebarOrder {
  const ids = new Set(order.agentIds.filter((id) => !id.startsWith(roomPinPrefix)));
  const pinned = order.pinned && [...new Set(order.pinned.filter((id) => !id.startsWith(roomPinPrefix) || isRoomPinKey(id)))];
  for (const id of pinned ?? []) {
    if (!id.startsWith(roomPinPrefix)) ids.add(id);
  }
  const groupIds = new Set<string>();
  const members = new Set<string>();
  const groups = order.groups?.flatMap((group) => {
    if (groupIds.has(group.id)) return [];
    groupIds.add(group.id);
    const agentIds = group.agentIds.filter((id) => {
      if (id.startsWith(roomPinPrefix) || members.has(id)) return false;
      members.add(id);
      ids.add(id);
      return true;
    });
    return [{ ...group, agentIds }];
  });
  return { ...order, agentIds: [...ids], pinned, groups };
}

export function applySidebarLayout(
  current: SidebarOrder,
  incoming: SidebarOrder,
  visible: (id: string) => boolean,
  membershipScope: (id: string) => boolean,
  updatedAt: string,
): SidebarOrder {
  const mergeMembers = (stored: string[], incoming: string[]) =>
    replaceSlots(stored, [...new Set(incoming.filter(membershipScope))], membershipScope);
  const pinScope = (id: string) => membershipScope(id) || (incoming.updatedAt === undefined && isRoomPinKey(id));
  return normalizeLayout({
    agentIds: applyVisibleOrder(current.agentIds, [...new Set(incoming.agentIds.filter(visible))]),
    pinned: incoming.pinned === undefined ? current.pinned
      : replaceSlots(current.pinned ?? [], [...new Set(incoming.pinned.filter(pinScope))], pinScope),
    groups: incoming.groups === undefined ? current.groups : replaceGroupMembers(current.groups ?? [], incoming.groups, mergeMembers),
    updatedAt,
  });
}

export function projectForGateway(
  full: readonly string[],
  gatewayName: string,
  isLocal: (id: string) => boolean,
): string[] {
  const projected: string[] = [];
  for (const id of full) {
    if (isLocal(id)) continue;
    const remote = removeGatewaySuffix(id, [gatewayName]);
    if (remote.gateway) projected.push(remote.agentId);
  }
  return projected;
}

export function mergeGatewayOrder(
  full: readonly string[],
  gatewayName: string,
  remoteIds: readonly string[],
  isLocal: (id: string) => boolean,
): string[] {
  const listed = new Set(remoteIds.filter(isSupportedRemoteAgentId)
    .map((id) => addGatewaySuffix(id, gatewayName))
    .filter((id) => !isLocal(id)));
  // IDs omitted by the peer act like hidden IDs. Newly listed IDs provide
  // extra slots at the end, which are filled in the peer's order.
  return applyVisibleOrder(full, [...listed]);
}

export function projectSidebarLayout(local: SidebarOrder, gateway: string, isLocal: (id: string) => boolean): SidebarOrder {
  const project = (ids: string[]) => projectForGateway(ids, gateway, isLocal);
  return {
    agentIds: project(local.agentIds),
    pinned: project(local.pinned ?? []),
    groups: (local.groups ?? []).map((group) => ({ ...group, agentIds: project(group.agentIds) })),
    updatedAt: local.updatedAt,
  };
}

export function mergeSidebarLayout(
  current: SidebarOrder,
  gateway: string,
  remote: SidebarOrder,
  isLocal: (id: string) => boolean,
): SidebarOrder {
  const belongsToPeer = (id: string) => !isLocal(id) && removeGatewaySuffix(id, [gateway]).gateway !== undefined;
  const mergeMembers = (stored: string[], incoming: string[]) => {
    const peerIds = new Set(incoming.filter(isSupportedRemoteAgentId)
      .map((id) => addGatewaySuffix(id, gateway))
      .filter(belongsToPeer));
    return replaceSlots(stored, [...peerIds], belongsToPeer);
  };
  const next = normalizeLayout({
    ...current,
    agentIds: mergeGatewayOrder(current.agentIds, gateway, remote.agentIds, isLocal),
    pinned: remote.pinned === undefined ? current.pinned : mergeMembers(current.pinned ?? [], remote.pinned),
    groups: remote.groups === undefined ? current.groups : replaceGroupMembers(current.groups ?? [], remote.groups, mergeMembers),
  });
  const values = (order: SidebarOrder) => JSON.stringify([order.agentIds, order.pinned, order.groups]);
  return values(current) === values(next) ? current : next;
}
