import type { ConversationId, EntryId, Harness } from "@earendil-works/pi-durable";
import { afterEach, expect, it, vi } from "vitest";
import { emptyMemory } from "./memory.js";
import type { DurableFeed } from "./feed.js";
import { MemoryKeeper } from "./keeper.js";
import { MaintenanceCompletion } from "../maintenance/completion.js";

vi.mock("../config/index.js", () => ({
  loadConfig: () => ({ maintenance: { provider: "acme", model: "small" } }),
  getAgent: () => undefined,
}));

afterEach(() => vi.restoreAllMocks());

it("keeper batch line: a room-readability failure after the batch is read logs one failed line with the attempted range", async () => {
  const memory = emptyMemory();
  memory.sources = { 7: { through: 4 as EntryId, last: 10 as EntryId, name: "Thread" } };
  const harness = {
    snapshot: async () => memory,
    conversation: async () => ({}),
    commit: async () => { throw new Error("unexpected commit"); },
  } as unknown as Harness;
  const feed = {
    async *memoryBatches() {
      yield { through: 10, toolResults: [], messages: [
        { id: "m_8", role: "user", text: "Count the pears.", source: 7, sourceName: "Thread" },
        { id: "m_9", role: "assistant", text: "Four pears.", source: 7, sourceName: "Thread" },
      ] };
    },
  } as unknown as DurableFeed;
  // The first check (choosing what to read) passes; the per-batch filter throws.
  let checks = 0;
  const keeper = new MemoryKeeper(harness, feed, { getModel: () => undefined }, "pilot", { turns: 1 }, () => {
    if (checks++ === 0) return true;
    throw new Error("room lookup failed");
  });
  const complete = vi.spyOn(MaintenanceCompletion, "complete");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    keeper.noteSource("room:r1", 7 as ConversationId, 10 as EntryId);
    await vi.waitFor(() => expect(log.mock.calls.length).toBeGreaterThan(0));
    const lines = log.mock.calls.map(([line]) => JSON.parse(String(line))).filter((line) => line.msg === "Durable memory keeper batch");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      outcome: "failed", phase: "read", failureKind: "internal", key: "room:r1", model: "acme/small",
      sources: [{ id: 7, from: 5, through: 10 }], added: [], resolved: [], dropped: [], notesChanged: 0,
    });
    expect(complete).not.toHaveBeenCalled();
  } finally {
    keeper.close();
  }
});

it("keeper batch line: an empty room batch whose cursor commit rejects logs a failed line with the model", async () => {
  const memory = emptyMemory();
  memory.sources = { 7: { through: 4 as EntryId, last: 10 as EntryId, name: "Thread" } };
  const harness = {
    snapshot: async () => memory,
    conversation: async () => ({}),
    commit: async () => { throw new Error("commit failed"); },
  } as unknown as Harness;
  const feed = {
    async *memoryBatches() {
      yield { through: 10, toolResults: [], messages: [
        { id: "m_8", role: "user", text: "Count the pears.", source: 7, sourceName: "Thread" },
      ] };
    },
  } as unknown as DurableFeed;
  // The first check (choosing what to read) passes; the per-batch filter drops every entry.
  let checks = 0;
  const keeper = new MemoryKeeper(harness, feed, { getModel: () => undefined }, "pilot", { turns: 1 }, () => checks++ === 0);
  const complete = vi.spyOn(MaintenanceCompletion, "complete");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    keeper.noteSource("room:r1", 7 as ConversationId, 10 as EntryId);
    await vi.waitFor(() => expect(log.mock.calls.length).toBeGreaterThan(0));
    const lines = log.mock.calls.map(([line]) => JSON.parse(String(line))).filter((line) => line.msg === "Durable memory keeper batch");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ outcome: "failed", phase: "commit", failureKind: "internal", model: "acme/small" });
    expect(complete).not.toHaveBeenCalled();
  } finally {
    keeper.close();
  }
});
