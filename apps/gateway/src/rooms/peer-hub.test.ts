import { expect, it, vi } from "vitest";
import { parseDeviceLinkMessage } from "@yoplai/shared";
import { PeerOfflineError, RoomPeerHub } from "./peer-hub.js";

it("rejects an unanswered room request when its connection drops", async () => {
  const hub = new RoomPeerHub();
  const connection = hub.connect({ key: "ridge#1", name: "ridge", userId: "local" }, () => true);
  const result = hub.request("ridge#1", { op: "room_run", roomId: "orchard" });
  const failure = expect(result).rejects.toBeInstanceOf(PeerOfflineError);

  connection.close();

  await failure;
  expect(hub.peers()).toEqual([]);
});

it("times out an unanswered request and still carries the next request", async () => {
  vi.useFakeTimers();
  try {
    let requestId: string | undefined;
    const hub = new RoomPeerHub();
    const connection = hub.connect({ key: "ridge#1", name: "ridge", userId: "local" }, (text) => {
      const request = parseDeviceLinkMessage(text);
      if (request?.type === "room") requestId = request.requestId;
      return true;
    });
    const frame = { op: "room_project", roomId: "orchard" };
    const timedOut = expect(hub.request("ridge#1", frame)).rejects.toBeInstanceOf(PeerOfflineError);
    await vi.runOnlyPendingTimersAsync();
    await timedOut;

    const result = hub.request("ridge#1", frame);
    connection.receive({ type: "room", requestId, payload: { kind: "result", value: "Sample instructions" } });
    await expect(result).resolves.toBe("Sample instructions");
  } finally { vi.useRealTimers(); }
});
