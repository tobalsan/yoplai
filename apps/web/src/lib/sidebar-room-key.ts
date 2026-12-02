import type { RoomRef } from "../api/rooms";

export const roomPinPrefix = "room/";

export function roomPinKey({ gateway, id }: RoomRef): string {
  return `${roomPinPrefix}${encodeURIComponent(gateway ?? "")}/${id}`;
}

export function parseRoomPinKey(key: string): RoomRef | undefined {
  if (!key.startsWith(roomPinPrefix)) return;
  const separator = key.indexOf("/", roomPinPrefix.length);
  if (separator < 0 || separator === key.length - 1) return;
  const encoded = key.slice(roomPinPrefix.length, separator);
  try {
    const gateway = decodeURIComponent(encoded);
    if (encodeURIComponent(gateway) === encoded) return { gateway: gateway || undefined, id: key.slice(separator + 1) };
  } catch { /* Invalid encoded gateway name. */ }
}
