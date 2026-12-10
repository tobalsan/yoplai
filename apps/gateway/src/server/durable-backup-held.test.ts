import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { FeedWindow } from "@yoplai/shared";
import { expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";
import { deliveryGateway, feed, latch, post, restore, takeBackup, backupRoute, createRoom } from "../test-utils/durable-backup.js";

it.each([["sent", "seed-count-receipt"], ["uncertain", undefined]] as const)(
  "restores a pending answer as %s without repeating the Slack post", async (state, receipt) => {
    const queued = latch();
    const allowSend = latch();
    const gateway = await deliveryGateway({
      deliveryFixture: {
        async beforeSend() {
          queued.release();
          await allowSend.promise;
        },
      },
    }, receipt);
    try {
      expect(await gateway.submit()).toMatchObject({ status: "admitted", duplicate: false });
      await queued.promise;
      const { metrics: queuedMetrics } = await (await gateway.request("local", "/api/ops/metrics")).json();
      expect(queuedMetrics.find(({ id }: { id: string }) => id === "queue_age_seconds").value).toBeGreaterThan(0);
      const { root } = await takeBackup(gateway);
      expect(gateway.posts).toEqual([]);
      allowSend.release();
      const settled = async () => expect((await feed(gateway)).at(-1)).toMatchObject({
        text: "The seedlings are ready.", deliveries: [{ surface: "slack", state }],
      });
      await vi.waitFor(settled);
      await gateway.restart(undefined, async () => { await restore(gateway.home, root); });
      await vi.waitFor(settled, { timeout: 5000 });
      expect(gateway.posts).toEqual(["The seedlings are ready."]);
      const { metrics } = await (await gateway.request("local", "/api/ops/metrics")).json();
      expect(metrics).toContainEqual({ id: "uncertain_deliveries", agentId: "*", value: state === "uncertain" ? 1 : 0 });
    } finally {
      allowSend.release();
      await gateway.close();
    }
  }, 20_000,
);

it("sends a different answer when restoring causes the answer id to be reused", async () => {
  const gateway = await deliveryGateway({}, "seed-count-receipt");
  try {
    gateway.script("Basil is ready.", "Four trays of basil.", "Five trays of basil.");
    expect((await gateway.send("local", "Prepare the trays.", { clientSendId: "prepare" })).status).toBe(202);
    const { root } = await takeBackup(gateway);
    const deliver = async (text: string) => {
      expect(await gateway.submit()).toMatchObject({ status: "admitted", duplicate: false });
      await vi.waitFor(async () => expect((await feed(gateway)).at(-1)).toMatchObject({
        text, deliveries: [{ surface: "slack", state: "sent" }],
      }));
      return (await feed(gateway)).at(-1)!.id;
    };
    const before = await deliver("Four trays of basil.");
    await gateway.restart(undefined, async () => { await restore(gateway.home, root); });
    expect(await deliver("Five trays of basil.")).toBe(before);
    expect(gateway.posts).toEqual(["Four trays of basil.", "Five trays of basil."]);
  } finally {
    await gateway.close();
  }
}, 25_000);

it("recognizes the same answer when a restored in-flight input settles with a different answer id", async () => {
  const model = latch();
  const gateway = await deliveryGateway({}, "seed-count-receipt");
  try {
    gateway.script(async () => { await model.promise; return "Basil is ready."; }, "Basil is ready.");
    expect(await gateway.submit()).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(gateway.callCount()).toBe(1));
    const { root } = await takeBackup(gateway);
    // The other conversation consumes identifiers absent from the backup.
    expect((await gateway.request("local", "/api/agents/pilot/threads", post({}))).status).toBe(201);
    model.release();
    const delivered = async () => {
      const answer = (await feed(gateway)).at(-1);
      expect(answer).toMatchObject({ text: "Basil is ready.", deliveries: [{ surface: "slack", state: "sent" }] });
      return answer!.id;
    };
    const original = await vi.waitFor(delivered);
    await gateway.restart(undefined, async () => { await restore(gateway.home, root); });
    expect(await vi.waitFor(delivered, { timeout: 5000 })).not.toBe(original);
    expect(gateway.posts).toEqual(["Basil is ready."]);
  } finally {
    model.release();
    await gateway.close();
  }
}, 25_000);

it("holds an answer that settles between snapshots until backup resumes, then restores one answer", async () => {
  const model = latch();
  const backedUpAgent = latch();
  const allowRoomSnapshot = latch();
  const gateway = await startDurableTestGateway({
    async afterBackupAgentSnapshots() {
      backedUpAgent.release();
      await allowRoomSnapshot.promise;
    },
  });
  let backup: ReturnType<typeof takeBackup> | undefined;
  try {
    const { id, route } = await createRoom(gateway);
    const roomFeed = route + "/feed";
    const ask = "@pilot Count the pear trees.";
    gateway.script(async () => { await model.promise; return "Three pear trees."; }, "Three pear trees.");
    expect((await gateway.request("local", route + "/messages", post({ message: ask, clientSendId: "pears" }))).ok).toBe(true);
    async function runs() {
      const { roomRuns } = await (await gateway.request("local", roomFeed)).json() as FeedWindow;
      return roomRuns;
    }
    await vi.waitFor(async () => expect(await runs()).toHaveLength(1));
    backup = takeBackup(gateway);
    await backedUpAgent.promise;
    model.release();
    await vi.waitFor(async () => expect(await runs()).toEqual([]));
    expect((await feed(gateway, roomFeed)).map(({ text }) => text)).toEqual([ask]);
    allowRoomSnapshot.release();
    const { root, manifest } = await backup;
    expect(manifest.roomSequences).toContainEqual({ roomId: id, lastSeq: 1 });
    const oneAnswer = async () => expect((await feed(gateway, roomFeed)).map(({ text }) => text)).toEqual([ask, "Three pear trees."]);
    await vi.waitFor(oneAnswer);
    await gateway.restart(undefined, async () => { await restore(gateway.home, root); });
    await vi.waitFor(oneAnswer, { timeout: 5000 });
  } finally {
    model.release();
    allowRoomSnapshot.release();
    await backup?.catch(() => undefined);
    await gateway.close();
  }
}, 20_000);

it.each(["complete", "throw", "timeout"] as const)(
  "resumes held web submissions once when database snapshots %s", async (outcome) => {
    const snapshot = latch();
    const end = latch();
    const gateway = await startDurableTestGateway({
      backupPauseMs: outcome === "timeout" ? 350 : undefined,
      async afterBackupAgentSnapshots() {
        snapshot.release();
        await end.promise;
        if (outcome === "throw") throw new Error("Injected snapshot failure");
      },
    });
    try {
      const { route } = await createRoom(gateway);
      const roomFeed = route + "/feed";
      const backup = gateway.request("local", backupRoute, { method: "POST" });
      await snapshot.promise;
      const sending = gateway.postMessage("local", "Water the basil.", { clientSendId: "water" });
      const roomMessage = gateway.request("local", route + "/messages", post({ message: "Mint is watered.", clientSendId: "mint" }));
      expect(await Promise.race([sending.then(() => "admitted"), delay(50, "held")])).toBe("held");
      expect(await Promise.race([roomMessage.then(() => "admitted"), delay(50, "held")])).toBe("held");
      expect(await feed(gateway, roomFeed)).toEqual([]);
      if (outcome !== "timeout") end.release();
      expect((await backup).status).toBe(outcome === "complete" ? 200 : 503);
      expect((await sending).status).toBe(202);
      expect((await roomMessage).status).toBe(200);
      await vi.waitFor(async () => expect((await feed(gateway)).map(({ text }) => text)).toEqual([
        "Water the basil.", "The seedlings are ready.",
      ]));
      expect((await feed(gateway, roomFeed)).map(({ text }) => text)).toEqual(["Mint is watered."]);
      if (outcome !== "complete") {
        const [folder] = await fs.readdir(path.join(gateway.home, "backups"));
        await expect(fs.stat(path.join(gateway.home, "backups", folder, "manifest.json"))).rejects.toMatchObject({ code: "ENOENT" });
      }
    } finally {
      end.release();
      await gateway.close();
    }
  }, 15_000,
);
