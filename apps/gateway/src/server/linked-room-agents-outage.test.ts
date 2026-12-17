import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { TranscriptContext } from "@earendil-works/pi-ai-durable";
import type { ExtensionContext, FeedWindow } from "@mage/shared";
import { expect, it, vi } from "vitest";
import { json, latch, linkedGateways, offered, threadRoom } from "../test-utils/linked-rooms.js";

it("delivers offline text as context and retries an answer after the connection returns", async () => {
  const { hub, desktop, transport } = await linkedGateways({ switchable: true });
  try {
    await vi.waitFor(async () => {
      const offer = await desktop.request("/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: "iris@ridge" })]) });
    }, { timeout: 12_000, interval: 200 });
    const creation = await desktop.request("/api/rooms", json("POST", { name: "Orchard watch", agentIds: ["iris@ridge"] }));
    expect(creation.status).toBe(201);
    const { id } = await creation.json() as { id: string };
    const room = "/api/rooms/" + id;
    const present = async (count: number) => vi.waitFor(async () => {
      const detail = await desktop.request(room);
      expect((await detail.json()).agents).toHaveLength(count);
    }, { timeout: 8_000, interval: 150 });
    const feed = async () => await (await desktop.request(room + "/feed")).json() as FeedWindow;
    const post = async (clientSendId: string, message: string) => {
      const response = await desktop.request(room + "/messages", json("POST", { clientSendId, message }));
      expect(response.status).toBe(200);
      return await response.json() as { id: string };
    };
    await present(1);

    transport!.setOnline(false);
    await present(0);
    expect(await (await desktop.request(room)).json()).toMatchObject({ hasAgents: true, agents: [] });
    const missed = await post("missed", "@iris the east trees now have nine pears.");
    expect((await feed()).items.find((item) => item.id === missed.id)).not.toHaveProperty("mentions");
    const stop = await desktop.request(room + "/agents/iris%40ridge/stop", json("POST", {}));
    expect(stop.status).toBe(409);
    expect(await stop.json()).toEqual({ error: "Agent's gateway is offline" });

    transport!.setOnline(true);
    await present(1);
    expect(hub.callCount()).toBe(0);
    const started = latch();
    const finish = latch();
    hub.script(async () => {
      started.resolve();
      await finish.promise;
      return "Nine pears confirmed.";
    });
    try {
      await post("fresh", "@iris confirm the latest count.");
      await started.promise;
      expect(JSON.stringify(hub.requests.at(-1)?.messages)).toContain("the east trees now have nine pears.");
      transport!.setOnline(false);
      await present(0);
      finish.resolve();
      // This call completes while the host is unreachable through the device link.
      await vi.waitFor(async () => expect((await feed()).roomRuns).toEqual([]));
      expect((await feed()).items).not.toContainEqual(expect.objectContaining({ text: "Nine pears confirmed." }));
      transport!.setOnline(true);
      await present(1);
      await vi.waitFor(async () => expect((await feed()).items).toContainEqual(expect.objectContaining({ text: "Nine pears confirmed." })));
      expect((await feed()).items.filter((item) => item.text === "Nine pears confirmed.")).toHaveLength(1);
      expect(hub.callCount()).toBe(1);
    } finally { finish.resolve(); }
  } finally {
    transport?.close();
    await desktop.close();
    await hub.close();
  }
}, 35_000);

it("delivers thread text posted during an outage in order, as context, and starts no new run", async () => {
  const { hub, desktop, transport } = await linkedGateways({ switchable: true });
  try {
    const { present, feed, post, answered } = await threadRoom(desktop);
    hub.script("First thread answer.", "Fresh thread answer.");
    await post("first", "@iris first thread question.");
    await answered("First thread answer.");

    transport!.setOnline(false);
    await present(0);
    await post("note-1", "Second note about the east trees.");
    await post("note-2", "Third note about the west trees.");
    const missed = await post("missed", "@iris please count them.");
    expect((await feed()).items.find((item) => item.id === missed.id)).not.toHaveProperty("mentions");

    transport!.setOnline(true);
    await present(1);
    expect(hub.callCount()).toBe(1);
    await post("fresh", "@iris what is the total?");
    await answered("Fresh thread answer.");
    const seen = JSON.stringify(hub.requests.at(-1)?.messages);
    const order = ["Second note about the east trees.", "Third note about the west trees.", "@iris please count them.", "@iris what is the total?"]
      .map((text) => seen.lastIndexOf(text));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(hub.callCount()).toBe(2);
    expect((await feed()).items.filter((item) => item.role === "assistant")).toHaveLength(2);
  } finally {
    transport?.close();
    await desktop.close();
    await hub.close();
  }
}, 40_000);

it("publishes a thread answer finished during an outage exactly once after the link returns", async () => {
  const { hub, desktop, transport } = await linkedGateways({ switchable: true });
  try {
    const { present, feed, post, answered } = await threadRoom(desktop);
    const started = latch();
    const finish = latch();
    hub.script(async () => {
      started.resolve();
      await finish.promise;
      return "Nine pears confirmed in the thread.";
    });
    try {
      await post("ask", "@iris confirm the latest count.");
      await started.promise;
      transport!.setOnline(false);
      await present(0);
      finish.resolve();
      await vi.waitFor(async () => expect((await feed()).roomRuns).toEqual([]));
      expect((await feed()).items).not.toContainEqual(expect.objectContaining({ text: "Nine pears confirmed in the thread." }));
      transport!.setOnline(true);
      await present(1);
      await answered("Nine pears confirmed in the thread.");
      const { items } = await feed();
      expect(items.filter((item) => item.text === "Nine pears confirmed in the thread.")).toHaveLength(1);
      expect(items.find((item) => item.id === "t_1")).toMatchObject({ mentions: [{ agentId: "iris@ridge", state: "replied" }] });
      expect(hub.callCount()).toBe(1);
    } finally { finish.resolve(); }
  } finally {
    transport?.close();
    await desktop.close();
    await hub.close();
  }
}, 40_000);

it("starts a thread mention whose row frame was lost, once, after the link returns and with no other post", async () => {
  const { hub, desktop, transport } = await linkedGateways({ switchable: true });
  try {
    const { present, feed, post, answered } = await threadRoom(desktop);
    hub.script("Lost-frame thread answer.", "Unexpected second answer.");
    transport!.swallow(true);
    const asked = await post("lost", "@iris count the pears in the thread.");
    expect((await feed()).items.find((item) => item.id === asked.id)).toMatchObject({ mentions: [{ agentId: "iris@ridge", state: "received" }] });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(hub.callCount()).toBe(0);

    for (let reconnects = 0; reconnects < 2; reconnects++) {
      transport!.setOnline(false);
      transport!.swallow(false);
      await present(0);
      transport!.setOnline(true);
      await present(1);
      await answered("Lost-frame thread answer.");
      await vi.waitFor(async () => expect((await feed()).items.find((item) => item.id === asked.id))
        .toMatchObject({ mentions: [{ agentId: "iris@ridge", state: "replied" }] }));
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(hub.callCount()).toBe(1);
    expect((await feed()).items.filter((item) => item.role === "assistant")).toHaveLength(1);
  } finally {
    transport?.close();
    await desktop.close();
    await hub.close();
  }
}, 40_000);

it("answers a fresh thread mention once after the agent was removed and added again", async () => {
  const { hub, desktop } = await linkedGateways();
  try {
    await offered(desktop);
    const creation = await desktop.request("/api/rooms", json("POST", { name: "Orchard re-add", agentIds: ["iris@ridge"] }));
    const room = "/api/rooms/" + (await creation.json()).id;
    const present = (count: number) => vi.waitFor(async () => {
      expect((await (await desktop.request(room)).json()).agents).toHaveLength(count);
    }, { timeout: 8_000, interval: 150 });
    await present(1);
    // The room log runs ahead of the thread log, so a wrong thread cursor would skip the fresh mention.
    for (const n of [1, 2, 3]) {
      expect((await desktop.request(room + "/messages", json("POST", { clientSendId: "room-" + n, message: "Room note " + n + "." }))).status).toBe(200);
    }
    const thread = await (await desktop.request(room + "/threads", json("POST", {}))).json() as { id: string };
    const path = room + "/threads/" + thread.id;
    const feed = async () => await (await desktop.request(path + "/feed")).json() as FeedWindow;
    const answered = (text: string) => vi.waitFor(async () => expect((await feed()).items).toContainEqual(
      expect.objectContaining({ role: "assistant", text }),
    ), { timeout: 12_000, interval: 200 });
    hub.script("First answer before the re-add.", "Second answer after the re-add.");
    await desktop.request(path + "/messages", json("POST", { clientSendId: "q1", message: "@iris first question." }));
    await answered("First answer before the re-add.");

    expect((await desktop.request(room + "/agents/iris%40ridge", { method: "DELETE" })).status).toBe(200);
    await present(0);
    expect((await desktop.request(room + "/agents", json("POST", { agentId: "iris@ridge" }))).status).toBe(200);
    await present(1);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(hub.callCount()).toBe(1);

    await desktop.request(path + "/messages", json("POST", { clientSendId: "q2", message: "@iris second question." }));
    await answered("Second answer after the re-add.");
    const { items } = await feed();
    expect(items.filter((item) => item.role === "assistant").map((item) => item.text)).toEqual([
      "First answer before the re-add.", "Second answer after the re-add.",
    ]);
    expect(items.find((item) => item.id === "t_1")).toMatchObject({ mentions: [{ agentId: "iris@ridge", state: "replied" }] });
    expect(hub.callCount()).toBe(2);
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 40_000);

it("reconciles both gateway roles when a link is recreated under the same name", async () => {
  const { hub, desktop, links } = await linkedGateways();
  const hubRequest = (pathname: string, init?: RequestInit) => hub.request("alice", pathname, init);
  const scope = "/api/rooms";
  try {
    await vi.waitFor(async () => {
      const offer = await desktop.request(scope + "/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: "iris@ridge" })]) });
    }, { timeout: 12_000, interval: 200 });
    const create = async (request: typeof hubRequest, name: string, agentId: string) => {
      const response = await request(scope, json("POST", { name, agentIds: [agentId] }));
      expect(response.status).toBe(201);
      return scope + "/" + (await response.json()).id;
    };
    const studioRoom = await create(hubRequest, "Picking notes", "scout@orchard-desktop");
    const desktopRoom = await create(desktop.request, "Packing notes", "iris@ridge");
    const presence = async (request: typeof hubRequest, room: string, ids: string[]) => vi.waitFor(async () => {
      const { agents } = await (await request(room)).json() as { agents: { id: string }[] };
      expect(agents.map(({ id }) => id)).toEqual(ids);
    }, { timeout: 9_000, interval: 200 });
    const studioPresent = (ids: string[]) => presence(hubRequest, studioRoom, ids);
    const desktopPresent = (ids: string[]) => presence(desktop.request, desktopRoom, ids);
    await studioPresent(["scout@orchard-desktop"]);
    await desktopPresent(["iris@ridge"]);
    const answer = async (clientSendId: string, reply: string) => {
      await desktop.script(reply);
      expect((await hubRequest(studioRoom + "/messages", json("POST", { clientSendId, message: "@scout inspect the orchard." }))).status).toBe(200);
      await vi.waitFor(async () => {
        const feed = await (await hubRequest(studioRoom + "/feed")).json() as FeedWindow;
        expect(feed.items).toContainEqual(expect.objectContaining({ role: "assistant", text: reply }));
      }, { timeout: 5000, interval: 50 });
    };
    await answer("first", "First orchard inspection completed.");
    const release = await desktop.pauseAfter();
    expect((await hubRequest(studioRoom + "/messages", json("POST", {
      clientSendId: "before-link-change", message: "@scout begin a second inspection.",
    }))).status).toBe(200);
    await vi.waitFor(async () => {
      const feed = await (await hubRequest(studioRoom + "/feed")).json() as FeedWindow;
      expect(feed.roomRuns).toMatchObject([{ agentId: "scout@orchard-desktop", messageId: "r_3" }]);
    });
    const saved = links.list().find(({ name }) => name === "ridge")!;
    expect(links.remove("ridge")).toBe(true);
    await studioPresent([]);
    await desktopPresent([]);
    expect(links.save(saved)).toBe(true);

    await studioPresent(["scout@orchard-desktop"]);
    await desktopPresent([]);
    await release();
    const rebuilt = await (await hubRequest(studioRoom + "/feed")).json() as FeedWindow;
    expect(rebuilt.items).toContainEqual(expect.objectContaining({
      id: "r_3", mentions: [{ agentId: "scout@orchard-desktop", state: "ended" }],
    }));
    expect(await desktop.callCount()).toBe(2);
    expect((await desktop.request(desktopRoom + "/agents", json("POST", { agentId: "iris@ridge" }))).status).toBe(200);
    await desktopPresent(["iris@ridge"]);
    await answer("second", "Second orchard inspection completed.");
    expect(await desktop.callCount()).toBe(3);
  } finally {
    await desktop.close();
    await hub.close();
  }
}, 35_000);

it("restores the same running agent and steers it with the offline context", async () => {
  const gap = latch();
  const began = latch();
  const finish = latch();
  const { hub, desktop, transport } = await linkedGateways({
    switchable: true,
    afterRoomCommit({ lastSeq }) { if (lastSeq === 2) gap.resolve(); },
    fixture: { extension: defineExtension({
      name: "orchard-steering-fixture",
      tools: [defineTool({
        name: "wait_for_harvest", description: "Wait for the orchard check.", parameters: { type: "object" },
        async execute() {
          began.resolve();
          await finish.promise;
          return { output: [{ type: "text", text: "Harvest check ready." }] };
        },
      })],
    }) },
  });
  try {
    await vi.waitFor(async () => {
      const offer = await desktop.request("/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: "iris@ridge" })]) });
    }, { timeout: 12_000, interval: 200 });
    const creation = await desktop.request("/api/rooms", json("POST", { name: "Orchard steering", agentIds: ["iris@ridge"] }));
    expect(creation.status).toBe(201);
    const room = "/api/rooms/" + (await creation.json()).id;
    const present = async (count: number) => vi.waitFor(async () => {
      expect((await (await desktop.request(room)).json()).agents).toHaveLength(count);
    }, { timeout: 8_000, interval: 150 });
    const feed = async () => await (await desktop.request(room + "/feed")).json() as FeedWindow;
    const post = async (clientSendId: string, message: string) => {
      expect((await desktop.request(room + "/messages", json("POST", { clientSendId, message }))).status).toBe(200);
    };
    await present(1);
    hub.script({ tool: "wait_for_harvest" }, "Counted again with the note about the west trees.");
    await post("start", "@iris count the harvest.");
    await began.promise;
    const running = await vi.waitFor(async () => {
      const run = (await feed()).roomRuns?.[0];
      expect(run).toMatchObject({ agentId: "iris@ridge", messageId: "r_1" });
      return run!;
    });

    transport!.setOnline(false);
    await present(0);
    expect((await feed()).roomRuns).toEqual([]);
    await post("steer", "Count the west trees first.");
    transport!.setOnline(true);
    await present(1);
    await vi.waitFor(async () => expect((await feed()).roomRuns).toEqual([running]));
    await gap.promise;
    finish.resolve();

    await vi.waitFor(async () => expect((await feed()).items).toContainEqual(
      expect.objectContaining({ text: "Counted again with the note about the west trees." }),
    ), { timeout: 5_000 });
    expect(JSON.stringify(hub.requests.at(-1)?.messages)).toContain("Count the west trees first.");
  } finally {
    finish.resolve();
    transport?.close();
    await desktop.close();
    await hub.close();
  }
}, 30_000);

it("detaches a removed agent and a deleted room after their home reconnects", async () => {
  const { hub, desktop, transport } = await linkedGateways({ switchable: true });
  const iris = latch<AbortSignal>();
  const pilot = latch<AbortSignal>();
  const hold = (start: typeof iris) => async (_model: string, signal?: AbortSignal) => {
    if (!signal) throw new Error("Missing model abort signal");
    start.resolve(signal);
    return await new Promise<string>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  try {
    await vi.waitFor(async () => {
      const offer = await desktop.request("/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([
        expect.objectContaining({ id: "iris@ridge" }), expect.objectContaining({ id: "pilot@ridge" }),
      ]) });
    }, { timeout: 12_000, interval: 200 });
    const create = async (name: string, agentIds: string[]) => {
      const response = await desktop.request("/api/rooms", json("POST", { name, agentIds }));
      expect(response.status).toBe(201);
      return "/api/rooms/" + (await response.json()).id;
    };
    const kept = await create("Keep the log", ["iris@ridge", "pilot@ridge"]);
    const deleted = await create("Delete the log", ["pilot@ridge"]);
    const present = async (room: string, ids: string[]) => vi.waitFor(async () => {
      const { agents } = await (await desktop.request(room)).json() as { agents: { id: string }[] };
      expect(agents.map(({ id }) => id)).toEqual(ids);
    }, { timeout: 8_000, interval: 150 });
    await present(kept, ["iris@ridge", "pilot@ridge"]);
    await present(deleted, ["pilot@ridge"]);

    hub.script(hold(iris), hold(pilot));
    const post = async (room: string, clientSendId: string, message: string) => {
      expect((await desktop.request(room + "/messages", json("POST", { clientSendId, message }))).status).toBe(200);
    };
    await post(kept, "remove", "@iris start the inventory.");
    const irisRun = await iris.promise;
    await post(deleted, "delete", "@pilot start the inspection.");
    const pilotRun = await pilot.promise;
    transport!.setOnline(false);
    await present(kept, []);
    expect((await desktop.request(kept + "/agents/iris%40ridge", { method: "DELETE" })).status).toBe(200);
    expect((await desktop.request(deleted, { method: "DELETE" })).status).toBe(200);

    transport!.setOnline(true);
    await present(kept, ["pilot@ridge"]);
    await vi.waitFor(() => {
      expect(irisRun.aborted).toBe(true);
      expect(pilotRun.aborted).toBe(true);
    });
    hub.script("The remaining member completed the inventory.");
    await post(kept, "retained", "@pilot complete the inventory.");
    await vi.waitFor(async () => {
      const { items } = await (await desktop.request(kept + "/feed")).json() as FeedWindow;
      expect(items.filter(({ role }) => role === "assistant")).toMatchObject([
        { text: "The remaining member completed the inventory.", sender: "pilot" },
      ]);
    });
    expect((await desktop.request(deleted)).status).toBe(404);
  } finally {
    transport?.close();
    await desktop.close();
    await hub.close();
  }
}, 35_000);

it("opens the same agent for local rooms after its home restarts offline", async () => {
  const { hub, desktop, transport } = await linkedGateways({ switchable: true });
  const began = latch();
  try {
    await vi.waitFor(async () => {
      const offer = await desktop.request("/api/rooms/borrowable-agents");
      expect(await offer.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: "iris@ridge" })]) });
    }, { timeout: 12_000, interval: 200 });
    const creation = await desktop.request("/api/rooms", json("POST", { name: "Borrowed restart", agentIds: ["iris@ridge"] }));
    expect(creation.status).toBe(201);
    const room = "/api/rooms/" + (await creation.json()).id;
    await vi.waitFor(async () => expect(await (await desktop.request(room)).json()).toMatchObject({
      agents: [expect.objectContaining({ id: "iris@ridge" })],
    }));
    const replyToRoom = (_model: string, _signal: AbortSignal | undefined, request: TranscriptContext) =>
      JSON.stringify(request.messages).includes("check the local notes")
      ? "Local work still runs." : "Recovered borrowed work.";
    hub.script(async (_model, signal) => {
      began.resolve();
      if (signal && !signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return "Borrowed recovery checkpoint.";
    }, replyToRoom, replyToRoom, replyToRoom);
    expect((await desktop.request(room + "/messages", json("POST", { clientSendId: "borrowed", message: "@iris check the crop." }))).status).toBe(200);
    await began.promise;
    transport!.setOnline(false);
    await hub.restart();
    const local = await hub.request("alice", "/api/rooms", json("POST", { name: "Local work", agentIds: ["iris"] }));
    expect(local.status).toBe(201);
    const localRoom = "/api/rooms/" + (await local.json()).id;
    expect((await hub.request("alice", localRoom + "/messages", json("POST", {
      clientSendId: "local", message: "@iris check the local notes.",
    }))).status).toBe(200);
    await vi.waitFor(async () => {
      const feed = await (await hub.request("alice", localRoom + "/feed")).json() as FeedWindow;
      expect(feed.items).toContainEqual(expect.objectContaining({ role: "assistant", text: "Local work still runs." }));
    }, { timeout: 6_000, interval: 100 });
  } finally {
    transport?.close();
    await desktop.close();
    await hub.close();
  }
}, 30_000);

it.each(["reconnected", "archived"] as const)("keeps a private worker report on its agent gateway when the host room is %s", async (hostState) => {
  let channels!: ExtensionContext;
  const { hub, desktop, transport } = await linkedGateways({
    switchable: true, startChannels(context) { channels = context; },
  });
  const began = latch();
  try {
    const { room, thread, path, present, feed, post, answered } = await threadRoom(desktop);
    hub.script("Ready to read the tally.", () => {
      began.resolve();
      return "The north orchard tally is complete.";
    }, "Tally saved in Main.");
    await post("tally", "@iris prepare the tally.");
    await answered("Ready to read the tally.");
    const roomId = room.split("/").at(-1)!;
    const owner = hub.accountId("alice");
    const target = channels.resolveRoomReportTarget!("iris", owner, { roomId, threadId: thread });
    const report = {
      agentId: "iris", owner, target, requestId: "subagent:sar_private_tally:attempt",
      runId: "sar_private_tally", label: "North tally", status: "error" as const,
      output: "Private tally output.", error: "Private tally error.", instruction: "Private tally instruction.",
      text: "Private tally output. Private tally error. Private tally instruction.",
      attempt: "2026-01-02T03:04:05.000Z", finishedAt: "2026-01-02T03:04:17.000Z",
    };

    transport!.setOnline(false);
    await present(0);
    expect(await channels.submitSubagentReport!(report)).toEqual({ status: "admitted", duplicate: false });
    await began.promise;
    expect(JSON.stringify(hub.requests.at(-1)?.messages)).toContain(report.text);
    expect(await channels.submitSubagentReport!(report)).toEqual({ status: "admitted", duplicate: true });
    if (hostState === "archived") expect((await desktop.request(room + "/archive", { method: "PUT" })).status).toBe(200);
    transport!.setOnline(true);
    if (hostState === "archived") {
      await vi.waitFor(async () => {
        const main = await (await hub.request("alice", "/api/agents/iris/feed")).json() as FeedWindow;
        expect(main.items).toContainEqual(expect.objectContaining({ text: "Tally saved in Main." }));
      }, { timeout: 8000 });
      expect(JSON.stringify(hub.requests.at(-1)?.messages)).toContain("room is archived");
      expect((await feed()).items).toHaveLength(2);
      return;
    }
    await present(1);
    await answered("The north orchard tally is complete.");
    const { items } = await feed();
    expect(items.slice(2)).toMatchObject([
      { role: "event", kind: "subagent-completion", label: "North tally", status: "error", durationMs: 12000 },
      { role: "assistant", text: "The north orchard tally is complete." },
    ]);
    const answer = items.at(-1)!;
    const detail = await desktop.request(path + "/feed/messages/" + answer.id);
    expect(detail.status).toBe(200);
    const publicContent = JSON.stringify([items, await detail.json()]);
    for (const secret of [report.output, report.error, report.instruction, report.runId]) {
      expect(publicContent).not.toContain(secret);
    }
    expect(hub.callCount()).toBe(2);
  } finally {
    transport?.close();
    await desktop.close();
    await hub.close();
  }
}, 35_000);
