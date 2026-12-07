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

function teamDigestKeeper(key: string, memory: ReturnType<typeof emptyMemory>, readTeamOutcomes: ConstructorParameters<typeof MemoryKeeper>[6]) {
  const commits: ReturnType<typeof emptyMemory>[] = [];
  const harness = {
    snapshot: async () => structuredClone(memory),
    conversation: async () => ({}),
    commit: async (fn: (tx: unknown) => Promise<void>) => {
      const doc = structuredClone(memory);
      await fn({ doc: async () => doc });
      Object.assign(memory, doc);
      commits.push(doc);
    },
  } as unknown as Harness;
  const feed = {
    async *memoryBatches() {
      yield { through: 10, toolResults: [], messages: [
        { id: "m_9", role: "user", text: "Anything new on the nightly sync?" },
        { id: "m_10", role: "assistant", text: "Still waiting." },
      ] };
    },
  } as unknown as DurableFeed;
  const keeper = new MemoryKeeper(harness, feed, { getModel: () => ({ contextWindow: 32_000, maxTokens: 4_000 }) } as never,
    "pilot", { turns: 1 }, () => true, readTeamOutcomes);
  keeper.noteTurn(key, 1 as ConversationId, 10 as EntryId);
  return { keeper, commits };
}

const openLoop = () => {
  const memory = emptyMemory();
  memory.topics = [{ id: "t1", kind: "open", title: "Nightly sync", note: "Waiting for it to finish.", refs: [] }];
  return memory;
};

it("team outcomes: an open loop gets the digests, the loop closes and the watermark advances in the same commit", async () => {
  const read = vi.fn(async () => ({ outcomes: [{ sourceName: "Nightly sync", text: "Nightly sync completed: all green.", at: 5_000 }], through: 5_000 }));
  const complete = vi.spyOn(MaintenanceCompletion, "complete")
    .mockResolvedValue('{"topics":[{"id":"t1","note":"done","dropped":true}],"drift":[]}');
  vi.spyOn(console, "log").mockImplementation(() => {});
  const memory = openLoop();
  const { keeper, commits } = teamDigestKeeper("user:u1", memory, read);
  try {
    await vi.waitFor(() => expect(commits).toHaveLength(1));
    expect(read).toHaveBeenCalledTimes(1);
    const [owner, since, maxBytes] = read.mock.calls[0] as unknown as [string, number, number];
    expect(owner).toBe("u1");
    expect(since).toBeGreaterThan(Date.now() - 24 * 3_600_000 - 5_000);
    expect(since).toBeLessThanOrEqual(Date.now() - 24 * 3_600_000 + 5_000);
    const call = complete.mock.calls[0]![0];
    const prompt = JSON.parse(call.prompt);
    expect(prompt.recentTeamOutcomes).toEqual([{ sourceName: "Nightly sync", text: "Nightly sync completed: all green.", at: 5_000 }]);
    expect(call.system).toContain("recentTeamOutcomes");
    expect(Buffer.byteLength(call.prompt)).toBeLessThanOrEqual(maxBytes * 8);
    expect(commits[0]!.topics).toEqual([]);
    expect(commits[0]!.teamDigestsThrough).toBe(5_000);
  } finally {
    keeper.close();
  }
});

it("team outcomes: a failed completion leaves the watermark unchanged", async () => {
  const read = vi.fn(async () => ({ outcomes: [{ sourceName: "Nightly sync", text: "completed", at: 5_000 }], through: 5_000 }));
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue(null);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const memory = openLoop();
  const { keeper, commits } = teamDigestKeeper("user:u1", memory, read);
  try {
    await vi.waitFor(() => expect(complete).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(commits).toHaveLength(0);
    expect(memory.teamDigestsThrough).toBeUndefined();
  } finally {
    keeper.close();
  }
});

it.each([
  ["a user with no open loop", "user:u1", () => emptyMemory()],
  ["a room", "room:r1", openLoop],
  ["a shared parent", "shared:7", openLoop],
])("team outcomes: %s never reads digests and keeps the old prompt", async (_name, key, make) => {
  const read = vi.fn(async () => ({ outcomes: [{ sourceName: "Nightly sync", text: "completed", at: 5_000 }], through: 5_000 }));
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue('{"topics":[],"drift":[]}');
  vi.spyOn(console, "log").mockImplementation(() => {});
  const { keeper, commits } = teamDigestKeeper(key, make(), read);
  try {
    await vi.waitFor(() => expect(commits).toHaveLength(1));
    expect(read).not.toHaveBeenCalled();
    expect(complete.mock.calls[0]![0].prompt).not.toContain("recentTeamOutcomes");
    expect(complete.mock.calls[0]![0].system).not.toContain("recentTeamOutcomes");
    expect(commits[0]!.teamDigestsThrough).toBeUndefined();
  } finally {
    keeper.close();
  }
});
