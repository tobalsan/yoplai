import { batch } from "solid-js";
import { API_BASE, apiFetch } from "../api/core";
import { setRoomPin, type RoomRef } from "../api/rooms";
import { capabilities } from "./capabilities";
import { cacheRoomPin, refreshRooms, roomListLoaded, sidebarRooms } from "./rooms";
import { parseRoomPinKey, roomPinKey, roomPinPrefix } from "./sidebar-room-key";

const orderUrl = API_BASE + "/me/sidebar-order";
export const emptyLayout: SidebarLayout = { agentIds: [], pinned: [], groups: [] };

export type SidebarGroup = { id: string; name: string; agentIds: string[] };
export type SidebarLayout = { agentIds: string[]; pinned: string[]; groups: SidebarGroup[] };

type OrderSave = { layout: SidebarLayout; message: string; movedId?: string; error: string; announceOnFailure?: boolean };
type SaveProgress = { pending: number; layout: SidebarLayout; message: string; failed?: OrderSave };
type SidebarObserver = {
  ready(): boolean;
  onSave(progress: SaveProgress): void;
  onAnnouncement(message: string): void;
};

export async function readOrder(layout?: SidebarLayout): Promise<SidebarLayout> {
  const response = await apiFetch(orderUrl, {
    signal: AbortSignal.timeout(15_000),
    ...(layout && { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(layout) }),
  });
  if (!response.ok) throw new Error("Unable to save or load agent order");
  const result = await response.json() as Partial<SidebarLayout> | null;
  const validIds = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((id) => typeof id === "string");
  const pinned = result?.pinned ?? [];
  const groups = result?.groups ?? [];
  if (!validIds(result?.agentIds) || !validIds(pinned) || !Array.isArray(groups) ||
    !groups.every((group) => group && typeof group.id === "string" && typeof group.name === "string" && validIds(group.agentIds))) {
    throw new Error("Invalid sidebar order");
  }
  return { agentIds: result.agentIds, pinned, groups };
}

const orderOwner = () => capabilities.multiUser ? capabilities.user?.id : "local";
const orderSavers = new Map<string, ReturnType<typeof createOrderSaver>>();

// The mobile sidebar can unmount between a drop and its save response.
function createOrderSaver(owner: string | undefined) {
  let progress: SaveProgress = { layout: emptyLayout, pending: 0, message: "" };
  let confirmed: SidebarLayout | undefined;
  let queued: OrderSave | undefined;
  let draining: Promise<void> | undefined;
  const listeners = new Set<SidebarObserver>();
  const publish = (next: SaveProgress) => {
    progress = next;
    listeners.forEach((listener) => listener.onSave(next));
  };
  async function drain(write: OrderSave | undefined) {
    while (write) {
      try {
        if (orderOwner() !== owner) throw new Error("Sidebar account changed");
        // The response preserves hidden linked-agent slots omitted from the PUT.
        confirmed = await readOrder(write.layout);
      } catch {
        queued = undefined;
        publish({ layout: confirmed ?? emptyLayout, pending: 0, message: write.announceOnFailure ? write.message : "", failed: write });
        return;
      }
      write = queued;
      queued = undefined;
      publish(write
        ? { layout: write.layout, pending: 1, message: write.message }
        : { layout: confirmed ?? emptyLayout, pending: 0, message: progress.message });
    }
  }
  return {
    current: () => progress,
    hasLayout: () => confirmed !== undefined,
    hasLiveLayout: () => confirmed !== undefined && (progress.pending > 0 || [...listeners].some((listener) => listener.ready())),
    announce(message: string) {
      progress = { ...progress, message };
      listeners.forEach((listener) => listener.onAnnouncement(message));
    },
    acceptRead(layout: SidebarLayout) {
      if (progress.pending) return;
      confirmed = layout;
      progress = { ...progress, layout };
    },
    subscribe(listener: SidebarObserver) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    submit(write: OrderSave) {
      const busy = progress.pending > 0;
      if (busy) queued = write;
      publish({ ...progress, layout: write.layout, message: write.message, pending: busy ? 2 : 1 });
      if (!busy) draining = drain(write);
      return draining;
    },
  };
}

export function saverForViewer() {
  const owner = orderOwner();
  if (!owner) return createOrderSaver(owner);
  const existing = orderSavers.get(owner);
  if (existing) return existing;
  const saver = createOrderSaver(owner);
  orderSavers.set(owner, saver);
  return saver;
}

export function completePins(stored: string[]) {
  const roomPins = new Set(sidebarRooms().filter((room) => room.pinned).map(roomPinKey));
  const keys = new Set(stored.filter((id) => {
    if (!id.startsWith(roomPinPrefix)) return true;
    const room = parseRoomPinKey(id);
    return room && (roomPins.has(id) || !roomListLoaded(room.gateway));
  }));
  for (const id of roomPins) keys.add(id);
  return [...keys];
}

export async function setSidebarRoomPin(room: RoomRef & { name: string }, pinned: boolean) {
  const owner = orderOwner();
  const saves = saverForViewer();
  await setRoomPin(room, pinned);
  if (orderOwner() !== owner) return;

  // When the sidebar is unmounted its cached layout can lag other browsers.
  let canSave = saves.hasLiveLayout();
  if (!canSave) {
    const before = saves.current();
    const current = await readOrder().catch(() => undefined);
    if (orderOwner() !== owner) return;
    if (current && saves.current() === before) saves.acceptRead(current);
    canSave = (current !== undefined && saves.hasLayout()) || saves.hasLiveLayout();
  }
  const key = roomPinKey(room);
  const current = saves.current().layout;
  const pins = completePins(current.pinned).filter((id) => id !== key);
  if (pinned) pins.push(key);
  const message = room.name + (pinned ? " pinned to the top." : " unpinned.");
  const write = batch(() => {
    cacheRoomPin(room, pinned);
    if (canSave) return saves.submit({
      layout: { ...current, pinned: pins }, message,
      error: "Couldn't save the room’s position.", announceOnFailure: true,
    });
    saves.announce(message);
  });
  await write;
  if (orderOwner() === owner) await refreshRooms();
}
