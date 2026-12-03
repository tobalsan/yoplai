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

const roomA = "44b72d06-5079-4583-a48b-b6df072843be";
const roomB = "9a1e0b1c-52de-4a41-8f3c-0d3c3a5f8d11";
const thread = {
  threadId: "5c1d8c3e-7e0b-4f55-9a53-1c7d9b1c0a01", forkSeq: 0, forkedFrom: null, createdAt: 1_000,
  startedById: "owner", startedByName: "Owner",
};

function threadRow(roomId: string, seq: number, detail: Partial<RoomMessage> = {}): RoomMessage {
  return {
    roomId, seq, id: "t_" + seq, producerId: "host:thread:" + seq, authorId: "owner", authorName: "Owner",
    audience: "room:" + roomId, text: "Thread message " + seq, timestamp: 2_000 + seq, authorKind: "user", ...detail,
  };
}

function withMirror(run: (store: RoomStore) => void) {
  const directory = mkdtempSync(join(tmpdir(), "yoplai-mirror-"));
  const store = new RoomStore(directory);
  try {
    expect(store.ensureMirror(roomA, "local", "ridge#1")).toBe(true);
    store.addMirrorAgent(roomA, "iris", 1, 0);
    run(store);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

it("copies thread rows in order, stops at a gap and ignores a replay", () => {
  withMirror((store) => {
    const ask = threadRow(roomA, 1, { mentions: ["iris"], mentionStates: [{ agentId: "iris", state: "received" }] });
    const answer = threadRow(roomA, 2, { authorKind: "agent", agentId: "iris", replyTo: ["t_1"], text: "Nine pears." });
    const later = threadRow(roomA, 4, { text: "Skipped past a gap" });

    expect(store.applyMirrorThreadRows(roomA, thread, [later])).toBe(0);
    expect(store.applyMirrorThreadRows(roomA, thread, [ask])).toBe(1);
    expect(store.pendingThreads("iris")).toEqual([{ roomId: roomA, threadId: thread.threadId }]);

    expect(store.applyMirrorThreadRows(roomA, thread, [ask, answer, later])).toBe(2);
    expect(store.applyMirrorThreadRows(roomA, thread, [ask, answer])).toBe(2);
    expect(store.events(roomA, 0, 99, thread.threadId).map(({ id, text }) => [id, text])).toEqual([
      ["t_1", "Thread message 1"], ["t_2", "Nine pears."],
    ]);
    expect(store.events(roomA, 0, 99, thread.threadId)[0]!.mentionStates).toEqual([{ agentId: "iris", state: "replied", replyId: "t_2" }]);
    expect(store.pendingThreads("iris")).toEqual([]);
    expect(store.events(roomA, 0, 99)).toEqual([]);
  });
});

it("keeps the mention state the host reports, so a replayed row never reopens or ends it", () => {
  withMirror((store) => {
    const states = [["working", "t_1"], ["replied", "t_2"], ["ended", "t_3"]] as const;
    store.applyMirrorThreadRows(roomA, thread, states.map(([state], index) => threadRow(roomA, index + 1, {
      mentions: ["iris"], mentionStates: [{ agentId: "iris", state, ...(state === "replied" && { replyId: "t_9" }) }],
    })));

    expect(store.events(roomA, 0, 99, thread.threadId).map((row) => row.mentionStates)).toEqual([
      [{ agentId: "iris", state: "working" }],
      [{ agentId: "iris", state: "replied", replyId: "t_9" }],
      [{ agentId: "iris", state: "ended" }],
    ]);
    expect(store.pendingThreads("iris")).toEqual([{ roomId: roomA, threadId: thread.threadId }]);
  });
});

it("refuses to fill another room's thread through a mirror it holds", () => {
  withMirror((store) => {
    expect(store.ensureMirror(roomB, "local", "ridge#1")).toBe(true);
    store.applyMirrorThreadRows(roomA, thread, [threadRow(roomA, 1)]);

    expect(() => store.applyMirrorThreadRows(roomB, thread, [threadRow(roomB, 2)])).toThrow("another room");
    expect(store.events(roomA, 0, 99, thread.threadId)).toHaveLength(1);
    expect(store.events(roomB, 0, 99)).toEqual([]);
  });
});

it("never closes or digests a thread on a replica, but still closes an idle one it hosts", () => {
  withMirror((store) => {
    store.applyMirrorThreadRows(roomA, thread, [threadRow(roomA, 1)]);
    store.ensureRoom(roomB, "local", 1_000);
    const hosted = store.createThread(roomB, { id: "owner", name: "Owner" })!;
    store.append(roomB, "idle-note", { id: "owner", name: "Owner" }, "Anyone there?", { kind: "user" }, hosted.id);
    const now = store.clock();
    store.clock = () => now + 25 * 60 * 60 * 1000;

    store.sweepThreads();

    expect(store.thread(roomA, thread.threadId)).toMatchObject({ closed: false });
    expect(store.events(roomA, 0, 99)).toEqual([]);
    expect(store.thread(roomB, hosted.id)).toMatchObject({ closed: true });
    expect(store.events(roomB, 0, 99).map(({ text }) => text)).toEqual([expect.stringContaining("closed")]);
  });
});
