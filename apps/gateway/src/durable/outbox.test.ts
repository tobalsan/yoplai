import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai-durable/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ChannelActor, ChannelPlaceKind, ChannelRoute, DeliverySink } from "@yoplai/shared";
import { expect, it, vi } from "vitest";
import { writeTestV3Config } from "../test-utils/v3-config.js";
import type { DeliveryRoute } from "./delivery.js";

const actor = { surface: "slack", team: "T-garden", id: "U-flora", name: "Flora" } satisfies ChannelActor;
const routeFor = (channel: string): ChannelRoute => ({
  sink: "slack", destination: { channel },
  ingress: { surface: "slack", team: "T-garden", botKey: "component", channel },
});
const report = { fileId: "garden-report", filename: "report.txt", size: 14 };

async function fixture(
  sink: DeliverySink,
  allowed: () => boolean = () => true,
) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-delivery-queue-"));
  vi.stubEnv("YOPLAI_HOME", home);
  await writeTestV3Config(home, { agents: [{ id: "pilot" }] });
  vi.resetModules();
  const { loadConfig } = await import("../config/index.js");
  const { createExtensionContext } = await import("../extensions/context.js");
  const { DurableModeStore } = await import("../durable-mode/store.js");
  const { RoomStore } = await import("../rooms/store.js");
  const { MainMap } = await import("./state.js");
  const { DeliveryQueue } = await import("./outbox.js");
  await new DurableModeStore(home).set(true);

  const rooms = new RoomStore(home);
  const storage = await openNodeSqliteStorage(":memory:");
  const harness = await Harness.open(storage, { registry: createRegistry(), models: createModels() }, context);
  const queue = new DeliveryQueue(harness, "pilot", async (_conversation, submission) => {
    const status = await submission.status(context);
    return status.type === "write" && status.status === "done" ? status.entry : undefined;
  }, async () => ({ text: "The report is attached." }), async () => [report], () => {}, undefined, rooms);
  const channels = {
    ...createExtensionContext(loadConfig()),
    getDeliverySink: () => sink,
    resolveChannelOwner: async () => allowed() ? "local" : undefined,
    verifyChannelPlace: async () => allowed(),
    verifyChannel: async () => allowed(),
  };

  return {
    async enqueue(kind: "owner" | "room" | ChannelPlaceKind, channel: string) {
      const route = routeFor(channel);
      const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
      let destination: DeliveryRoute = { actor, route, owner: "local" };
      if (kind === "room") {
        const roomId = "room-" + channel;
        rooms.ensureRoom(roomId, "local", 100);
        rooms.addAgent(roomId, "pilot");
        const binding = rooms.bindChannel(roomId, "local", { surface: "slack", workspace: "T-garden", channelId: channel }, 100);
        destination = { actor, route, room: { id: roomId, bindingId: binding.id, generation: 1 } };
      } else if (kind !== "owner") {
        const key = `${kind}:slack:T-garden:${kind === "dm" ? actor.id : channel}`;
        const { id } = conversation;
        await harness.commit(async (tx) => {
          const map = await tx.doc(MainMap);
          map.parents ??= {};
          map.parents[key] = { id, kind, ingress: route.ingress, firstMessage: { id: "first", timestamp: 100 } };
        }, context);
        destination = { actor, route, shared: { key, kind, parentId: id } };
      }
      await conversation.commit(async (tx) => {
        const submission = await conversation.submit(tx, { type: "write", entry: { kind: "fixture.request" } });
        await queue.enqueue(tx, conversation.id, submission, destination, 100);
      }, context);
    },
    scan: () => queue.scan(channels, new AbortController().signal),
    async close() {
      await harness.close(context);
      rooms.close();
      await fs.rm(home, { recursive: true, force: true });
      vi.unstubAllEnvs();
    },
  };
}

it("uses the text delivery eligibility and receipt for owner, shared and room files", async () => {
  let allowed = true;
  const sink = vi.fn<DeliverySink>(async ({ destination, text }) =>
    destination.channel === "D-no-receipt" || !text ? undefined : { receipt: "123.456" });
  const delivery = await fixture(sink, () => allowed);
  try {
    await delivery.enqueue("owner", "D-owner");
    await delivery.enqueue("group", "D-group");
    await delivery.enqueue("dm", "D-unpaired");
    await delivery.enqueue("channel", "C-shared");
    await delivery.enqueue("room", "C-room");
    await delivery.enqueue("owner", "D-no-receipt");
    await delivery.scan();
    expect(sink.mock.calls.map(([{ destination, text, durable }]) => [destination.channel, text, durable?.files])).toEqual([
      ["D-owner", "The report is attached.", undefined],
      ["D-owner", "", [report]],
      ["D-group", "The report is attached.", undefined],
      ["D-group", "", [report]],
      ["D-unpaired", "The report is attached.", undefined],
      ["D-unpaired", "", [report]],
      ["C-shared", "The report is attached.", undefined],
      ["C-shared", "", [report]],
      ["C-room", "The report is attached.", undefined],
      ["C-room", "", [report]],
      ["D-no-receipt", "The report is attached.", undefined],
    ]);
    sink.mockClear();
    await delivery.enqueue("owner", "D-revoked");
    await delivery.enqueue("group", "D-left");
    await delivery.enqueue("room", "C-removed");
    allowed = false;
    await delivery.scan();
    expect(sink).not.toHaveBeenCalled();
  } finally {
    await delivery.close();
  }
});

it("aborts a hanging upload at the file-stage deadline and continues scanning", async () => {
  let started!: (signal: AbortSignal) => void;
  const upload = new Promise<AbortSignal>((resolve) => { started = resolve; });
  const sink = vi.fn<DeliverySink>(async ({ destination, signal, text }) => {
    if (text) return { receipt: "123.456" };
    if (destination.channel !== "D-slow") return;
    started(signal!);
    await new Promise(() => {});
  });
  const delivery = await fixture(sink);
  try {
    await delivery.enqueue("owner", "D-slow");
    await delivery.enqueue("owner", "D-next");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const scan = delivery.scan();
    const signal = await Promise.race([upload, scan.then(() => { throw new Error("No file upload started"); })]);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(signal.aborted).toBe(false);
    expect(sink.mock.calls.map(([{ destination }]) => destination.channel)).toEqual(["D-slow", "D-slow"]);
    await vi.advanceTimersByTimeAsync(1);
    await scan;
    expect(signal.aborted).toBe(true);
    expect(sink.mock.calls.map(([{ destination }]) => destination.channel)).toEqual(["D-slow", "D-slow", "D-next", "D-next"]);
  } finally {
    vi.useRealTimers();
    await delivery.close();
  }
});
