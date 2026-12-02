import { createEffect, createSignal, onCleanup, untrack } from "solid-js";
import { fetchGatewayList, type GatewayName } from "../api/gateway";
import { listRooms, type RoomListRow, type RoomRef } from "../api/rooms";
import { capabilities } from "./capabilities";

export type SidebarRoom = RoomListRow & { gateway?: string };
const owner = () => capabilities.multiUser ? capabilities.user?.id : "local";
const [snapshot, setSnapshot] = createSignal<{
  owner: string; lists: Map<GatewayName, SidebarRoom[]>; loaded: Set<GatewayName>;
}>();
const [loadedOwner, setLoadedOwner] = createSignal<string>();
let revision = 0;
let reading: { owner: string; done: Promise<void>; next?: Promise<void> } | undefined;

export const roomsLoaded = () => {
  const account = owner();
  return account !== undefined && loadedOwner() === account;
};

export function roomListLoaded(gateway: GatewayName): boolean {
  const current = snapshot();
  return current?.owner === owner() && current?.loaded.has(gateway) === true;
}

export const sidebarRooms = () => {
  const current = snapshot();
  if (!current || current.owner !== owner()) return [];
  return [...current.lists].sort(([a], [b]) => (a ?? "").localeCompare(b ?? "")).flatMap(([, rooms]) => rooms);
};

async function readLists(account: string) {
  const request = ++revision;
  if (snapshot()?.owner !== account) setSnapshot(undefined);
  if (loadedOwner() !== account) setLoadedOwner(undefined);
  const update = (change: (lists: Map<GatewayName, SidebarRoom[]>, loaded: Set<GatewayName>) => void) => {
    if (owner() !== account || request !== revision) return;
    setSnapshot((previous) => {
      const lists = new Map(previous?.owner === account ? previous.lists : undefined);
      const loaded = new Set(previous?.owner === account ? previous.loaded : undefined);
      change(lists, loaded);
      return { owner: account, lists, loaded };
    });
  };
  const publish = async (gateway: GatewayName) => {
    try {
      const rows = await listRooms(gateway);
      update((lists, loaded) => {
        lists.set(gateway, rows.map((row) => ({ ...row, gateway })));
        loaded.add(gateway);
      });
      return true;
    } catch {
      // Keep this gateway's last list for display, but it no longer confirms absence.
      update((_, loaded) => loaded.delete(gateway));
      return false;
    }
  };
  const [defaultLoaded, discoveryLoaded] = await Promise.all([publish(undefined), (async () => {
    const links = await fetchGatewayList(AbortSignal.timeout(10_000)).catch(() => undefined);
    const previous = snapshot();
    const known = previous?.owner === account ? [...previous.lists.keys()].filter((name) => name !== undefined) : [];
    const names = links?.state === "ready" ? links.names : links ? [] : known;
    if (links && known.some((gateway) => !names.includes(gateway))) {
      update((lists, loaded) => {
        for (const gateway of known) {
          if (names.includes(gateway)) continue;
          lists.delete(gateway);
          loaded.delete(gateway);
        }
      });
    }
    await Promise.all(names.map(publish));
    return links !== undefined;
  })()]);
  if (owner() === account && request === revision) {
    setLoadedOwner(defaultLoaded && discoveryLoaded ? account : undefined);
  }
}

export function refreshRooms(): Promise<void> {
  const account = owner();
  if (!account) return Promise.resolve();
  if (reading?.owner === account) {
    // At most one trailing refresh. Keep healthy gateway results even if a link
    // stalls, and preserve a read requested after a write during the active pass.
    return reading.next ??= reading.done.then(() => owner() === account ? refreshRooms() : undefined);
  }
  const done = readLists(account).finally(() => { if (reading?.done === done) reading = undefined; });
  reading = { owner: account, done };
  return done;
}

// Publish the acknowledged flag before another layout save can read the old list.
export function cacheRoomPin(room: RoomRef, pinned: boolean) {
  const current = snapshot();
  const rows = current?.lists.get(room.gateway);
  if (!current || current.owner !== owner() || !rows?.some((entry) => entry.id === room.id)) return;
  ++revision;
  setSnapshot({ ...current, lists: new Map(current.lists).set(room.gateway,
    rows.map((entry) => entry.id === room.id ? { ...entry, pinned } : entry)) });
}

export function removeSidebarRoom(room: RoomRef) {
  const account = owner();
  const current = snapshot();
  const rows = current?.lists.get(room.gateway);
  if (!current || current.owner !== account || !rows) return;
  ++revision;
  setSnapshot({ ...current, lists: new Map(current.lists).set(room.gateway, rows.filter((entry) => entry.id !== room.id)) });
}

export function watchSidebarRooms(visible: () => boolean) {
  createEffect(() => {
    if (owner()) void untrack(refreshRooms);
  });
  const refresh = () => { if (!document.hidden) void refreshRooms(); };
  let nudgeTimer: ReturnType<typeof setTimeout> | undefined;
  const nudge = () => { nudgeTimer ??= setTimeout(() => { nudgeTimer = undefined; refresh(); }, 250); };
  const timer = window.setInterval(() => { if (visible()) refresh(); }, 15_000);
  window.addEventListener("focus", refresh);
  window.addEventListener("room-activity", nudge);
  document.addEventListener("visibilitychange", refresh);
  onCleanup(() => {
    clearInterval(timer);
    clearTimeout(nudgeTimer);
    window.removeEventListener("focus", refresh);
    window.removeEventListener("room-activity", nudge);
    document.removeEventListener("visibilitychange", refresh);
  });
}
