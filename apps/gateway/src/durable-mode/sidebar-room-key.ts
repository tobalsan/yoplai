export const roomPinPrefix = "room/";

export function isRoomPinKey(id: string): boolean {
  if (!id.startsWith(roomPinPrefix)) return false;
  const separator = id.indexOf("/", roomPinPrefix.length);
  if (separator < 0 || separator === id.length - 1) return false;
  const gateway = id.slice(roomPinPrefix.length, separator);
  try {
    return encodeURIComponent(decodeURIComponent(gateway)) === gateway;
  } catch {
    return false;
  }
}
