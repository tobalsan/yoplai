import { CONFIG_DIR } from "../config/index.js";
import { SidebarOrderStore } from "../durable-mode/sidebar-order-store.js";
import { sidebarOrderSync } from "../durable-mode/sidebar-order-sync.js";
import { DurableModeStore } from "../durable-mode/store.js";
import { durableModeSync } from "../durable-mode/sync.js";
import { getDeviceApprovals } from "./device-approvals.js";
import { DeviceExecutor } from "./device-exec.js";
import { DeviceLinkManager, linkedRoomPeerKey, type DeviceLinkState } from "./device-link-client.js";
import { getDeviceSettingsStore } from "./device-settings.js";
import { getLinkedGateways, isRelayEnabled } from "./state.js";
import type { RoomPeerHub } from "../rooms/peer-hub.js";
import type { LinkedRooms } from "../rooms/linked-rooms.js";

let manager: DeviceLinkManager | undefined;

/** Starts the device links of the local gateway. Returns the function that stops them. */
export function startDeviceLinks(roomPeers?: RoomPeerHub, linkedRooms?: LinkedRooms): () => void {
  manager?.stop();
  const durableMode = new DurableModeStore(CONFIG_DIR);
  const sidebarOrder = new SidebarOrderStore(CONFIG_DIR);
  let dialledPeers: Set<string> | undefined;
  const started = new DeviceLinkManager({
    executor: new DeviceExecutor({ settings: getDeviceSettingsStore(), approvals: getDeviceApprovals() }),
    getGateways: () => {
      const gateways = getLinkedGateways();
      const peers = new Set(gateways.map(linkedRoomPeerKey));
      if (!dialledPeers || peers.size !== dialledPeers.size || [...peers].some((peer) => !dialledPeers?.has(peer))) {
        dialledPeers = peers;
        void linkedRooms?.retainDialledPeers(peers).catch((error: unknown) => console.warn("[rooms] Could not retire an old mirror", error));
      }
      return gateways;
    },
    isRelayEnabled,
    rooms: roomPeers ? { hub: roomPeers, canAccessAgent: () => true } : undefined,
    onConnected: (gateway) => {
      void durableModeSync.reconcile(durableMode, { gateway, force: true }).catch(() => undefined);
      void sidebarOrderSync.reconcile(sidebarOrder, { gateway, force: true }).catch(() => undefined);
    },
  });
  manager = started;
  started.start();
  return () => {
    started.stop();
    if (manager === started) manager = undefined;
  };
}

export function getDeviceLinkStates(): DeviceLinkState[] {
  return manager?.states() ?? [];
}
