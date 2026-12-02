import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { RoomMessage } from "./projection.js";
import { RoomStore } from "./store.js";

it("applies host rows in sequence and ignores a repeated row", () => {
  const directory = mkdtempSync(join(tmpdir(), "yoplai-mirror-"));
  const store = new RoomStore(directory);
  const roomId = "44b72d06-5079-4583-a48b-b6df072843be";
  const first: RoomMessage = {
    roomId, seq: 1, id: "r_1", producerId: "host:one", authorId: "owner",
    authorName: "Owner", audience: "room:" + roomId, text: "First host message",
    timestamp: 100, authorKind: "user",
  };
  const second: RoomMessage = {
    ...first, seq: 2, id: "r_2", producerId: "host:two", text: "Second host message", timestamp: 101,
  };

  try {
    expect(store.ensureMirror(roomId, "local", "ridge#1")).toBe(true);
    store.applyMirrorRows(roomId, [second]);
    expect(store.window(roomId, 20).items).toEqual([]);

    store.applyMirrorRows(roomId, [first, second]);
    store.applyMirrorRows(roomId, [first]);
    expect(store.window(roomId, 20).items.map(({ id, text }) => [id, text])).toEqual([
      ["r_1", "First host message"], ["r_2", "Second host message"],
    ]);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
