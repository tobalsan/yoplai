import path from "node:path";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { FeedWindow } from "@yoplai/shared";
import { expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";
import { writeTestAgent } from "../test-utils/v3-config.js";
import { deviceKey, json, linkedGateways, roomDevice } from "../test-utils/linked-rooms.js";

it("lets a different room member address two agents on the dialling gateway", async () => {
  const { hub, desktop } = await linkedGateways({ linkName: "orchard-desktop" });
  const pilot = "pilot@orchard-desktop";
  const scout = "scout@orchard-desktop";
  try {
    await vi.waitFor(async () => {
      const offer = await hub.request("alice", "/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([
        { id: pilot, name: "pilot" }, { id: scout, name: "scout" },
      ]) });
    }, { timeout: 12_000, interval: 200 });
    expect(await (await hub.request("bob", "/api/rooms/borrowable-agents")).json()).toEqual({ items: [] });
    expect((await hub.request("bob", "/api/rooms", json("POST", { name: "Unavailable", agentIds: [scout] }))).status).toBe(400);
    const relayCatalog = await desktop.request("/api/relay/gateways/orchard-desktop/api/rooms/borrowable-agents");
    expect(await relayCatalog.json()).toMatchObject({ items: expect.arrayContaining([
      { id: scout + "@orchard-desktop", name: "scout" },
    ]) });

    const created = await hub.request("alice", "/api/rooms", json("POST", { name: "Picking crew", agentIds: [pilot, scout] }));
    expect(created.status).toBe(201);
    const { id } = await created.json() as { id: string };
    const room = "/api/rooms/" + id;
    expect((await hub.request("alice", room + "/members", json("POST", {
      userId: hub.accountId("bob"), mode: "write",
    }))).status).toBe(200);
    await vi.waitFor(async () => {
      const detail = await hub.request("bob", room);
      expect(await detail.json()).toMatchObject({ agents: [
        expect.objectContaining({ id: pilot }), expect.objectContaining({ id: scout }),
      ] });
    });
    const data = new FormData();
    data.set("file", new File(["Store the apples in crate seven."], "picking.txt", { type: "text/plain" }));
    const uploaded = await hub.request("alice", room + "/files", { method: "POST", body: data });
    const { id: fileId } = await uploaded.json() as { id: string };
    expect(uploaded.status).toBe(201);
    await desktop.script({ tool: "room_file_read", args: { fileId } }, "Pilot has the crate instructions.", "Scout has the room message.");
    expect((await desktop.request(room)).status).toBe(404);

    for (const [agent, answer] of [["pilot", "Pilot has the crate instructions."], ["scout", "Scout has the room message."]]) {
      const message = await hub.request("bob", room + "/messages", json("POST", {
        clientSendId: "ask-" + agent, message: "@" + agent + " check the picking plan.",
      }));
      expect(message.status).toBe(200);
      const written = await vi.waitFor(async () => {
        const feed = await hub.request("bob", room + "/feed");
        const { items } = await feed.json() as FeedWindow;
        const written = items.find((item) => item.text === answer);
        expect(written).toMatchObject({ role: "assistant", sender: agent, text: answer });
        return written!;
      }, { timeout: 12_000, interval: 200 });
      if (agent === "pilot") {
        expect(written).toMatchObject({ toolCallCount: 1 });
        const detail = await hub.request("bob", room + "/feed/messages/" + written.id);
        expect(await detail.json()).toMatchObject({ toolCalls: [{
          name: "room_file_read", isError: false, result: { text: "Store the apples in crate seven." },
        }] });
      }
    }
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 35_000);

it("forwards status, stop, cancel and traces to the borrowed agent's gateway", async () => {
  const { hub, desktop } = await linkedGateways();
  const agentId = "scout@orchard-desktop";
  try {
    await vi.waitFor(async () => {
      const offer = await hub.request("alice", "/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: agentId })]) });
    }, { timeout: 12_000, interval: 200 });
    const creation = await hub.request("alice", "/api/rooms", json("POST", { name: "Harvest stop", agentIds: [agentId] }));
    expect(creation.status).toBe(201);
    const { id } = await creation.json() as { id: string };
    const room = "/api/rooms/" + id;
    for (const user of ["bob", "carol"] as const) {
      expect((await hub.request("alice", room + "/members", json("POST", { userId: hub.accountId(user), mode: "write" }))).status).toBe(200);
    }
    await vi.waitFor(async () => {
      const detail = await hub.request("bob", room);
      expect(await detail.json()).toMatchObject({ agents: [expect.objectContaining({ id: agentId })] });
    });
    const release = await desktop.pauseAfter([{ thinking: "Reviewing the fruit ledger." }, { tool: "room_files_list" }]);
    const ask = async (who: "bob" | "carol", clientSendId: string, message: string) => {
      const response = await hub.request(who, room + "/messages", json("POST", { clientSendId, message }));
      expect(response.status).toBe(200);
      return await response.json() as { id: string };
    };
    const feed = async () => await (await hub.request("bob", room + "/feed")).json() as FeedWindow;
    const runPath = room + "/agents/" + encodeURIComponent(agentId);
    try {
      await ask("bob", "active", "@scout inspect the ledger.");
      const working = await vi.waitFor(async () => {
        const run = (await feed()).roomRuns?.[0];
        expect(run).toMatchObject({ agentId, messageId: "r_1", startedBy: { id: hub.accountId("bob") } });
        return run!;
      }, { timeout: 4_000, interval: 150 });
      await vi.waitFor(async () => {
        const trace = await hub.request("bob", runPath + "/run");
        expect(trace.status).toBe(200);
        expect(JSON.stringify(await trace.json())).toContain("Reviewing the fruit ledger.");
      });
      const queued = await ask("carol", "queued", "@scout count the green apples.");
      const cancel = room + "/messages/" + queued.id + "/mentions/" + encodeURIComponent(agentId);
      expect((await hub.request("carol", cancel, { method: "DELETE" })).status).toBe(200);
      await vi.waitFor(async () => expect((await feed()).items).toContainEqual(expect.objectContaining({
        id: queued.id, mentions: [{ agentId, state: "ended" }],
      })));
      const stop = json("POST", { runId: working.runId });
      expect((await hub.request("carol", runPath + "/stop", stop)).status).toBe(403);
      expect(await (await hub.request("alice", runPath + "/stop", stop)).json()).toEqual({ status: "stopped" });
      await vi.waitFor(async () => expect((await feed()).roomRuns).toEqual([]));
    } finally {
      await release();
    }

    await desktop.script([{ thinking: "The harvest is accounted for." }, { tool: "room_files_list" }], "Final harvest review.");
    await ask("bob", "complete", "@scout finish the harvest review.");
    const answer = await vi.waitFor(async () => {
      const answer = (await feed()).items.find((item) => item.text === "Final harvest review.");
      expect(answer).toBeDefined();
      return answer!;
    });
    const detail = await hub.request("bob", room + "/feed/messages/" + answer.id);
    expect(await detail.json()).toMatchObject({
      reasoning: ["The harvest is accounted for."], toolCalls: [expect.objectContaining({ name: "room_files_list" })],
    });
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 35_000);

it("forwards status, stop, cancel and traces of a thread run to the agent's gateway", async () => {
  const { hub, desktop } = await linkedGateways();
  const agentId = "scout@orchard-desktop";
  try {
    await vi.waitFor(async () => {
      const offer = await hub.request("alice", "/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: agentId })]) });
    }, { timeout: 12_000, interval: 200 });
    const creation = await hub.request("alice", "/api/rooms", json("POST", { name: "Thread stop", agentIds: [agentId] }));
    expect(creation.status).toBe(201);
    const room = "/api/rooms/" + (await creation.json()).id;
    for (const user of ["bob", "carol"] as const) {
      expect((await hub.request("alice", room + "/members", json("POST", { userId: hub.accountId(user), mode: "write" }))).status).toBe(200);
    }
    await vi.waitFor(async () => {
      expect(await (await hub.request("bob", room)).json()).toMatchObject({ agents: [expect.objectContaining({ id: agentId })] });
    });
    const thread = await (await hub.request("bob", room + "/threads", json("POST", {}))).json() as { id: string };
    const path = room + "/threads/" + thread.id;
    const release = await desktop.pauseAfter([{ thinking: "Reviewing the thread ledger." }, { tool: "room_files_list" }]);
    const ask = async (who: "bob" | "carol", clientSendId: string, message: string) => {
      const response = await hub.request(who, path + "/messages", json("POST", { clientSendId, message }));
      expect(response.status).toBe(200);
      return await response.json() as { id: string };
    };
    const feed = async () => await (await hub.request("bob", path + "/feed")).json() as FeedWindow;
    const runPath = path + "/agents/" + encodeURIComponent(agentId);
    try {
      await ask("bob", "active", "@scout inspect the ledger.");
      const working = await vi.waitFor(async () => {
        const run = (await feed()).roomRuns?.[0];
        expect(run).toMatchObject({ agentId, messageId: "t_1", startedBy: { id: hub.accountId("bob") } });
        return run!;
      }, { timeout: 4_000, interval: 150 });
      expect((await feed()).items.find((item) => item.id === "t_1")).toMatchObject({ mentions: [{ agentId, state: "working" }] });
      expect((await (await hub.request("bob", room + "/feed")).json() as FeedWindow).roomRuns).toEqual([]);
      await vi.waitFor(async () => {
        const trace = await hub.request("bob", runPath + "/run");
        expect(trace.status).toBe(200);
        expect(JSON.stringify(await trace.json())).toContain("Reviewing the thread ledger.");
      });
      const queued = await ask("carol", "queued", "@scout count the green apples.");
      expect((await feed()).roomQueued).toEqual([{ agentId, messageId: queued.id }]);
      const cancel = path + "/messages/" + queued.id + "/mentions/" + encodeURIComponent(agentId);
      expect((await hub.request("bob", cancel, { method: "DELETE" })).status).toBe(403);
      expect((await hub.request("carol", cancel, { method: "DELETE" })).status).toBe(200);
      await vi.waitFor(async () => expect((await feed()).items).toContainEqual(expect.objectContaining({
        id: queued.id, mentions: [{ agentId, state: "ended" }],
      })));
      const stop = json("POST", { runId: working.runId });
      expect((await hub.request("carol", runPath + "/stop", stop)).status).toBe(403);
      expect(await (await hub.request("alice", runPath + "/stop", stop)).json()).toEqual({ status: "stopped" });
      await vi.waitFor(async () => expect((await feed()).roomRuns).toEqual([]));
    } finally {
      await release();
    }

    await desktop.script([{ thinking: "The thread harvest is accounted for." }, { tool: "room_files_list" }], "Final thread review.");
    await ask("bob", "complete", "@scout finish the harvest review.");
    const answer = await vi.waitFor(async () => {
      const answer = (await feed()).items.find((item) => item.text === "Final thread review.");
      expect(answer).toBeDefined();
      return answer!;
    });
    const detail = await hub.request("bob", path + "/feed/messages/" + answer.id);
    expect(await detail.json()).toMatchObject({
      reasoning: ["The thread harvest is accounted for."], toolCalls: [expect.objectContaining({ name: "room_files_list" })],
    });
    expect((await (await hub.request("bob", room + "/feed")).json() as FeedWindow).items).toEqual([]);
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 35_000);

it("restricts room traffic to the authenticated member binding and current generation", async () => {
  const { hub, desktop } = await linkedGateways();
  const sockets: Awaited<ReturnType<typeof roomDevice>>[] = [];
  const agentId = "scout@orchard-desktop";
  try {
    await vi.waitFor(async () => {
      const offer = await hub.request("alice", "/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: agentId })]) });
    }, { timeout: 12_000, interval: 200 });
    const creation = await hub.request("alice", "/api/rooms", json("POST", { name: "Private ledger", agentIds: [agentId] }));
    expect(creation.status).toBe(201);
    const { id } = await creation.json() as { id: string };
    const room = "/api/rooms/" + id;
    expect((await hub.request("alice", room + "/messages", json("POST", {
      clientSendId: "private", message: "There are twelve apples in the private ledger.",
    }))).status).toBe(200);

    const bob = await deviceKey(hub, "bob");
    const other = await roomDevice(bob.origin, "porter", bob.key);
    sockets.push(other);
    expect(await (await hub.request("bob", "/api/rooms/borrowable-agents")).json()).toEqual({
      items: [{ id: "porter@orchard-desktop", name: "porter" }],
    });
    const pull = { op: "room_pull", roomId: id, agent: "scout", generation: 1, after: 0, through: 1 };
    expect(await other.request(pull)).toMatchObject({ kind: "error", error: "Linked room membership is unavailable" });
    expect(await other.request({ op: "room_project", roomId: id, agent: "scout", generation: 1 })).toMatchObject({
      kind: "error", error: "Linked room membership is unavailable",
    });

    const desktopOrigin = new URL((await desktop.request("/health")).url).origin;
    const anonymous = await roomDevice(desktopOrigin, "untrusted");
    sockets.push(anonymous);
    expect(anonymous.hello.rooms).toBeUndefined();
    const desktopOffer = await desktop.request("/api/rooms/borrowable-agents");
    expect(await desktopOffer.json()).not.toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ name: "untrusted" })]) });

    const alice = await deviceKey(hub, "alice");
    const owner = await roomDevice(alice.origin, "scout", alice.key);
    sockets.push(owner);
    expect(await owner.request(pull)).toMatchObject({
      kind: "result", value: { rows: [{ id: "r_1", text: "There are twelve apples in the private ledger." }] },
    });
    expect((await hub.request("alice", room + "/agents/" + encodeURIComponent(agentId), { method: "DELETE" })).status).toBe(200);
    expect(await owner.request(pull)).toMatchObject({ kind: "error", error: "Linked room membership is unavailable" });
    expect((await hub.request("alice", room + "/agents", json("POST", { agentId }))).status).toBe(200);
    expect(await owner.request(pull)).toMatchObject({ kind: "error", error: "Linked room membership is unavailable" });
    expect(await owner.request({ ...pull, generation: 2 })).toMatchObject({
      kind: "result", value: { rows: [{ id: "r_1", text: "There are twelve apples in the private ledger." }] },
    });
  } finally {
    for (const socket of sockets) socket.close();
    await desktop.close();
    await hub.close();
  }
}, 30_000);

it("releases a mirror ID when its first backfill is rejected", async () => {
  const home = await startDurableTestGateway({ multiUser: true, extraConfig: { rooms: { lendAgents: true } } });
  const sockets: Awaited<ReturnType<typeof roomDevice>>[] = [];
  try {
    const alice = await deviceKey(home, "alice");
    const first = await roomDevice(alice.origin, "scout", alice.key);
    sockets.push(first);
    const roomId = randomUUID();
    const attach = { op: "room_attach", roomId, agent: "pilot", memberId: "pilot@home", generation: 1 };
    const attached = first.request({ ...attach, owner: "alice", joinSeq: 1 });
    const pull = await first.waitForFrame("room_pull");
    first.send({ type: "room", requestId: pull.requestId, payload: { kind: "error", error: "Room removed during backfill" } });
    expect(await attached).toEqual({ kind: "error", error: "Room removed during backfill" });

    const bob = await deviceKey(home, "bob");
    const second = await roomDevice(bob.origin, "guide", bob.key);
    sockets.push(second);
    expect(await second.request({ ...attach, owner: "bob", joinSeq: 0 })).toEqual({ kind: "result" });
    expect((await second.waitForFrame("room_ready")).payload).toMatchObject({
      frame: { roomId, agent: "pilot", seq: 0 },
    });
  } finally {
    for (const socket of sockets) socket.close();
    await home.close();
  }
});

it("does not offer or attach agents from a gateway with lending disabled", async () => {
  const { hub, desktop } = await linkedGateways({ lends: false });
  try {
    await vi.waitFor(async () => {
      const offer = await hub.request("alice", "/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: "scout@orchard-desktop" })]) });
    }, { timeout: 12_000, interval: 200 });
    expect(await (await desktop.request("/api/rooms/borrowable-agents")).json()).toEqual({ items: [] });
    expect((await desktop.request("/api/rooms", json("POST", { name: "Unlisted", agentIds: ["iris@ridge"] }))).status).toBe(400);
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 30_000);

it("checks case-insensitive raw IDs in mixed room creation and either add order", async () => {
  const { hub, desktop, transport } = await linkedGateways({ switchable: true });
  const remote = "Iris@orchard-desktop";
  const request = (path: string, options?: RequestInit) => hub.request("alice", path, options);
  try {
    await vi.waitFor(async () => {
      const offer = await request("/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: remote })]) });
    }, { timeout: 12_000, interval: 200 });
    const create = (agentIds: string[]) => request("/api/rooms", json("POST", { name: "Check raw IDs", agentIds }));
    expect((await create(["iris", remote])).status).toBe(409);
    const localFirst = await create(["iris"]);
    expect(localFirst.status).toBe(201);
    const localRoom = "/api/rooms/" + (await localFirst.json()).id;
    expect((await request(localRoom + "/agents", json("POST", { agentId: remote }))).status).toBe(409);

    const borrowedFirst = await create([remote]);
    expect(borrowedFirst.status).toBe(201);
    const borrowedRoom = "/api/rooms/" + (await borrowedFirst.json()).id;
    await vi.waitFor(async () => expect(await (await request(borrowedRoom)).json()).toMatchObject({
      agents: [expect.objectContaining({ id: remote })],
    }));
    expect((await request(borrowedRoom + "/agents", json("POST", { agentId: "iris" }))).status).toBe(409);
    transport!.setOnline(false);
    await vi.waitFor(async () => expect(await (await request(borrowedRoom)).json()).toMatchObject({ agents: [] }));
    expect((await request(borrowedRoom + "/agents", json("POST", { agentId: "iris" }))).status).toBe(409);
  } finally {
    transport?.close();
    await desktop.close();
    await hub.close();
  }
}, 25_000);

it("retries after a host restart and keeps a colliding local agent out of borrowed dispatch", async () => {
  const { hub, desktop, transport } = await linkedGateways({ switchable: true });
  const agentId = "scout@orchard-desktop";
  const request = (pathname: string, init?: RequestInit) => hub.request("alice", pathname, init);
  try {
    await vi.waitFor(async () => {
      const offer = await request("/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: agentId })]) });
    }, { timeout: 12_000, interval: 200 });
    const creation = await request("/api/rooms", json("POST", { name: "Restart check", agentIds: [agentId] }));
    expect(creation.status).toBe(201);
    const room = "/api/rooms/" + (await creation.json()).id;
    const present = async () => vi.waitFor(async () => {
      expect(await (await request(room)).json()).toMatchObject({
        agents: [{ id: agentId, name: "scout", borrowed: true }],
      });
    }, { timeout: 9_000, interval: 200 });
    const feed = async () => await (await request(room + "/feed")).json() as FeedWindow;
    const send = async (clientSendId: string) => {
      expect((await request(room + "/messages", json("POST", { clientSendId, message: "@scout check the bins." }))).status).toBe(200);
    };
    await present();

    const release = await desktop.pauseAfter();
    try {
      await send("before-restart");
      await vi.waitFor(async () => expect((await feed()).roomRuns).toMatchObject([{ agentId, messageId: "r_1" }]));
      const local = await writeTestAgent(hub.home, { id: agentId, name: "Host duplicate", model: { provider: "faux", model: "fixture" } });
      const configFile = path.join(hub.home, "yoplai.json");
      const config = JSON.parse(await fs.readFile(configFile, "utf8")) as { agents: string[] };
      config.agents.push(local);
      await fs.writeFile(configFile, JSON.stringify(config));

      transport!.setOnline(false);
      await hub.restart("fixture");
      transport!.setTarget(new URL((await request("/health")).url));
      await release();
      transport!.setOnline(true);
      await present();
      await vi.waitFor(async () => expect((await feed()).items).toContainEqual(
        expect.objectContaining({ text: "The fixture continued.", sender: "scout" }),
      ));
    } finally { await release(); }

    await desktop.script("The linked gateway handled the next request.");
    await send("after-restart");
    await vi.waitFor(async () => expect((await feed()).items).toContainEqual(
      expect.objectContaining({ text: "The linked gateway handled the next request.", sender: "scout" }),
    ));
    expect(hub.callCount()).toBe(0);
    expect(await desktop.callCount()).toBe(2);

    const other = await request("/api/rooms", json("POST", { name: "Duplicate alias", agentIds: [agentId] }));
    expect(other.status).toBe(409);
  } finally {
    transport?.close();
    await desktop.close();
    await hub.close();
  }
}, 35_000);
