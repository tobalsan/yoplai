import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentRuntime, ChannelMessageInput, DeliverySink, ExtensionContext, FeedWindow } from "@yoplai/shared";
import { expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";
import { runtimeFixture } from "../test-utils/durable-runtime.js";

// ALG-955, approved by Pom: exercise public sends, Stop and restart on the gateway fixture.
// Observe runtime requests, feed and delivery. Vendor adapters and UI rendering have separate coverage.
type Gateway = Awaited<ReturnType<typeof startDurableTestGateway>>;

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function steeringRuntime(run: AgentRuntime["run"], steer: NonNullable<AgentRuntime["steer"]>) {
  return runtimeFixture(run, {
    capabilities: { queueWhileStreaming: false, interrupt: true, toolEvents: true, fullHistory: false, steering: true },
    steer,
  });
}

async function readFeed(gateway: Gateway) {
  const response = await gateway.request("local", "/api/agents/pilot/feed");
  expect(response.status).toBe(200);
  return response.json() as Promise<FeedWindow>;
}

it("settles a follow-up steered into the running CLI turn with its answer", async () => {
  const started = latch();
  const release = latch();
  const handle = { turn: "orchard" };
  const steer = vi.fn(async () => "accepted" as const);
  const run = vi.fn<AgentRuntime["run"]>().mockResolvedValue({ text: "Unexpected second turn." })
    .mockImplementationOnce(async ({ onSessionHandle }) => {
      onSessionHandle?.(handle);
      started.resolve();
      await release.promise;
      return { text: "Watered the pear trees first." };
    });
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [steeringRuntime(run, steer)],
  });
  try {
    expect((await gateway.postMessage("local", "Water the orchard", { clientSendId: "orchard" })).status).toBe(202);
    await started.promise;
    const followUp = await gateway.send("local", "Start with the pear trees", { clientSendId: "pear-first" }, "ws");
    await vi.waitFor(() => expect(followUp.events).toContainEqual({ type: "admitted", inTurn: "steer" }));
    await vi.waitFor(() => expect(steer).toHaveBeenCalledWith(handle, "[from Local user via web]\nStart with the pear trees", undefined));
    await vi.waitFor(async () => {
      expect((await readFeed(gateway)).items.map(({ text }) => text)).toEqual([
        "Water the orchard", "Start with the pear trees",
      ]);
    });
    release.resolve();
    await vi.waitFor(() => expect(followUp.events).toContainEqual(expect.objectContaining({ type: "done" })));
    expect((await gateway.waitForIdle("local")).items.map(({ text }) => text)).toEqual([
      "Water the orchard", "Start with the pear trees", "Watered the pear trees first.",
    ]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(steer).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve();
    await gateway.close();
  }
}, 20_000);

it("reviews and delivers the running web turn's answer to a paired Slack follow-up", async () => {
  const held = heldRuntime();
  const steer = vi.fn(async () => "accepted" as const);
  const review = vi.fn(async () => ({ ok: true }) as const);
  const deliver = vi.fn<DeliverySink>().mockResolvedValue({ receipt: "101.000001" });
  let channels!: ExtensionContext;
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [steeringRuntime(held.run, steer)],
    reviewer: { begin() {}, end() {}, review },
    startChannels(ctx) {
      channels = ctx;
      ctx.registerChannelPlaceVerifier?.("slack", () => true);
      ctx.registerChannelOwnerResolver?.("slack", () => "local");
      ctx.registerDeliverySink("slack", deliver);
    },
  });
  try {
    await send(gateway, "Inspect the orchard", "orchard");
    await held.started.promise;
    const result = await channels.submitChannelInput!({
      owner: "local", agentId: "pilot", surface: "slack", requestId: "slack-follow-up",
      actor: { surface: "slack", team: "T-garden", id: "U-iris", name: "Iris" },
      route: { sink: "slack", destination: { channel: "D-orchard" }, ingress: {
        surface: "slack", team: "T-garden", botKey: "garden-bot", channel: "D-orchard",
      } },
      text: "Check the pears first",
    });
    expect(result).toMatchObject({ status: "admitted", duplicate: false });
    if (result.status !== "admitted") throw new Error("Channel follow-up was not admitted");
    await vi.waitFor(async () => expect((await readFeed(gateway)).items).toContainEqual(
      expect.objectContaining({ text: "Check the pears first" }),
    ));
    expect(steer).toHaveBeenCalledWith("orchard-turn", "[from Iris via slack]\nCheck the pears first", undefined);
    held.release.resolve();
    await expect(result.settled).resolves.toBe("done");
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ text: "Orchard inspected." })));
    expect(review.mock.calls).toEqual([["Orchard inspected."]]);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(held.run).toHaveBeenCalledTimes(1);
  } finally {
    held.release.resolve();
    await gateway.close();
  }
}, 20_000);

function heldRuntime() {
  const started = latch();
  const release = latch();
  const run = vi.fn<AgentRuntime["run"]>().mockResolvedValue({ text: "Follow-up completed." })
    .mockImplementationOnce(async ({ onSessionHandle, abortSignal }) => {
      onSessionHandle?.("orchard-turn");
      abortSignal.addEventListener("abort", release.resolve, { once: true });
      started.resolve();
      await release.promise;
      return { text: "Orchard inspected.", aborted: abortSignal.aborted };
    });
  return { started, release, run };
}

it("reports queue for CLI runtimes without steering capability", async () => {
  const held = heldRuntime();
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(held.run)],
  });
  try {
    await send(gateway, "Inspect the orchard", "orchard");
    await held.started.promise;
    const queued = await gateway.postMessage("local", "Inspect the pears", { clientSendId: "pears" });
    expect(queued.status).toBe(202);
    expect(await queued.json()).toMatchObject({ inTurn: "queue" });
    held.release.resolve();
    expect((await gateway.waitForIdle("local")).items.map(({ text }) => text)).toEqual([
      "Inspect the orchard", "Orchard inspected.", "Inspect the pears", "Follow-up completed.",
    ]);
  } finally {
    held.release.resolve();
    await gateway.close();
  }
});

async function send(gateway: Gateway, message: string, clientSendId: string) {
  expect((await gateway.postMessage("local", message, { clientSendId })).status).toBe(202);
}

it.each(["rejected", "throws"] as const)("runs the queued inputs next when the steer %s", async (outcome) => {
  const held = heldRuntime();
  const attempted = latch();
  const ended = latch();
  const steer = vi.fn(async () => {
    attempted.resolve();
    await ended.promise;
    if (outcome === "throws") throw new Error("Fixture CLI closed");
    return "rejected" as const;
  });
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [steeringRuntime(held.run, steer)],
  });
  try {
    await send(gateway, "Inspect the orchard", "orchard");
    await held.started.promise;
    await send(gateway, "Inspect the pears", "pears");
    await vi.waitFor(() => expect(steer).toHaveBeenCalledWith(
      "orchard-turn", "[from Local user via web]\nInspect the pears", undefined,
    ));
    await attempted.promise;
    const blocked = await gateway.postMessage("local", "Inspect the apples", { clientSendId: "apples" });
    expect(blocked.status).toBe(202);
    expect(await blocked.json()).toMatchObject({ inTurn: "queue" });
    ended.resolve();
    await delay(250);
    expect(steer).toHaveBeenCalledTimes(1);
    expect((await readFeed(gateway)).items.map(({ text }) => text)).toEqual(["Inspect the orchard"]);
    held.release.resolve();
    expect((await gateway.waitForIdle("local")).items.map(({ text }) => text)).toEqual([
      "Inspect the orchard", "Orchard inspected.", "Inspect the pears", "Inspect the apples", "Follow-up completed.",
    ]);
    expect(steer).toHaveBeenCalledTimes(1);
    expect(held.run.mock.calls.map(([params]) => params.message)).toEqual([
      "[from Local user via web]\nInspect the orchard",
      "[from Local user via web]\nInspect the pears\n\n[from Local user via web]\nInspect the apples",
    ]);
  } finally {
    ended.resolve();
    held.release.resolve();
    await gateway.close();
  }
}, 20_000);

it("stops a placed steer and runs the still queued input even if its hook is pending", async () => {
  const held = heldRuntime();
  const late = latch();
  const steer = vi.fn<NonNullable<AgentRuntime["steer"]>>()
    .mockResolvedValueOnce("accepted")
    .mockImplementationOnce(async () => { await late.promise; return "accepted"; });
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [steeringRuntime(held.run, steer)],
  });
  try {
    await send(gateway, "Inspect the orchard", "orchard");
    await held.started.promise;
    const accepted = await gateway.send("local", "Inspect the pears", { clientSendId: "pears" }, "ws");
    await vi.waitFor(async () => expect((await readFeed(gateway)).items).toContainEqual(
      expect.objectContaining({ text: "Inspect the pears" }),
    ));
    const queued = await gateway.send("local", "Inspect the apples", { clientSendId: "apples" }, "ws");
    await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(2));
    const { live } = await readFeed(gateway);
    expect(live?.runId).toEqual(expect.any(String));
    const stop = await gateway.request("local", "/api/agents/pilot/stop", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: live?.runId }),
      signal: AbortSignal.timeout(3000),
    });
    expect(await stop.json()).toEqual({ status: "stopped" });
    await vi.waitFor(() => {
      expect(accepted.events).toContainEqual(expect.objectContaining({ type: "done", meta: expect.objectContaining({ aborted: true }) }));
      expect(queued.events).toContainEqual({ type: "text", data: "Follow-up completed." });
    });
    late.resolve();
    expect((await gateway.waitForIdle("local")).items.filter(({ role }) => role === "user").map(({ text }) => text)).toEqual([
      "Inspect the orchard", "Inspect the pears", "Inspect the apples",
    ]);
    expect(held.run.mock.calls.map(([params]) => params.message)).toEqual([
      "[from Local user via web]\nInspect the orchard",
      "[from Local user via web]\nInspect the apples",
    ]);
  } finally {
    late.resolve();
    held.release.resolve();
    await gateway.close();
  }
}, 20_000);

it("does not redispatch a placed steer when the gateway restarts mid-turn", async () => {
  const held = heldRuntime();
  const steer = vi.fn(async () => "accepted" as const);
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [steeringRuntime(held.run, steer)],
  });
  try {
    await send(gateway, "Inspect the orchard", "orchard");
    await held.started.promise;
    await send(gateway, "Inspect the pears", "pears");
    await vi.waitFor(async () => expect((await readFeed(gateway)).items).toContainEqual(
      expect.objectContaining({ text: "Inspect the pears" }),
    ));
    await gateway.restart();
    const recovered = await gateway.waitForIdle("local");
    expect(recovered.items.filter(({ role }) => role === "user").map(({ text }) => text)).toEqual([
      "Inspect the orchard", "Inspect the pears",
    ]);
    expect(recovered.items.some(({ role }) => role === "assistant")).toBe(false);
    expect(held.run).toHaveBeenCalledTimes(1);

    await send(gateway, "Inspect the apples", "apples");
    await gateway.waitForIdle("local");
    expect(held.run).toHaveBeenCalledTimes(2);
    const next = held.run.mock.calls[1][0].message;
    expect(next).toMatch(/\[from Local user via web\]\nInspect the apples$/);
    expect(next).not.toMatch(/Inspect the orchard|Inspect the pears/);
  } finally {
    held.release.resolve();
    await gateway.close();
  }
}, 20_000);

it("steers extracted document context into the active CLI turn", async () => {
  const held = heldRuntime();
  const steer = vi.fn(async () => "accepted" as const);
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [steeringRuntime(held.run, steer)],
  });
  try {
    await send(gateway, "Inspect the orchard", "orchard");
    await held.started.promise;
    const inbound = path.join(gateway.home, "media", "inbound");
    await fs.mkdir(inbound, { recursive: true });
    const filename = path.join(inbound, "orchard.txt");
    await fs.writeFile(filename, "Four plum trees.");
    expect((await gateway.postMessage("local", "Check the survey", {
      clientSendId: "survey", attachments: [{ path: filename, mimeType: "text/plain" }],
    })).status).toBe(202);
    await vi.waitFor(() => expect(steer).toHaveBeenCalledWith(
      "orchard-turn", expect.stringMatching(/Check the survey[\s\S]*File: orchard\.txt[\s\S]*Four plum trees\./), undefined,
    ));
    await vi.waitFor(async () => expect((await readFeed(gateway)).items.map(({ text }) => text)).toEqual([
      "Inspect the orchard", "Check the survey\n\nAttachments: orchard.txt",
    ]));
    held.release.resolve();
    await gateway.waitForIdle("local");
    expect(held.run).toHaveBeenCalledTimes(1);
  } finally {
    held.release.resolve();
    await gateway.close();
  }
}, 20_000);

const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=";
const imageBlock = { type: "image", mimeType: "image/png", data: pixel };

async function sendLeaf(gateway: Gateway, withDocument = false) {
  const inbound = path.join(gateway.home, "media", "inbound");
  await fs.mkdir(inbound, { recursive: true });
  const imagePath = path.join(inbound, "leaf.png");
  await fs.writeFile(imagePath, Buffer.from(pixel, "base64"));
  const attachments = [{ path: imagePath, mimeType: "image/png" as const }];
  const document = path.join(inbound, "orchard.txt");
  if (withDocument) await fs.writeFile(document, "Four plum trees.");
  expect((await gateway.postMessage("local", "Check this leaf", {
    clientSendId: "leaf",
    attachments: withDocument ? [{ path: document, mimeType: "text/plain" }, ...attachments] : attachments,
  })).status).toBe(202);
}

it("steers an image and keeps its attachment in the active turn", async () => {
  const held = heldRuntime();
  const steer = vi.fn(async () => "accepted" as const);
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [steeringRuntime(held.run, steer)],
  });
  try {
    await send(gateway, "Inspect the orchard", "orchard");
    await held.started.promise;
    await sendLeaf(gateway);
    await vi.waitFor(() => expect(steer).toHaveBeenCalledWith(
      "orchard-turn", expect.stringMatching(/Check this leaf[\s\S]*Image: leaf\.png\nPath: .*leaf\.png/), [imageBlock],
    ));
    await vi.waitFor(async () => expect((await readFeed(gateway)).items).toContainEqual(
      expect.objectContaining({
        text: "Check this leaf\n\nAttachments: leaf.png",
        attachments: [{ filename: "leaf.png", mimeType: "image/png" }],
      }),
    ));
    held.release.resolve();
    await gateway.waitForIdle("local");
    expect(held.run).toHaveBeenCalledTimes(1);
  } finally {
    held.release.resolve();
    await gateway.close();
  }
}, 20_000);

it("runs a rejected image steer on the next CLI turn", async () => {
  const held = heldRuntime();
  const steer = vi.fn(async () => "rejected" as const);
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [steeringRuntime(held.run, steer)],
  });
  try {
    await send(gateway, "Inspect the orchard", "orchard");
    await held.started.promise;
    await sendLeaf(gateway);
    await vi.waitFor(() => expect(steer).toHaveBeenCalledWith(
      "orchard-turn", expect.stringContaining("Image: leaf.png"), [imageBlock],
    ));
    expect((await readFeed(gateway)).items.map(({ text }) => text)).toEqual(["Inspect the orchard"]);
    held.release.resolve();
    expect((await gateway.waitForIdle("local")).items.map(({ text }) => text)).toEqual([
      "Inspect the orchard", "Orchard inspected.", "Check this leaf\n\nAttachments: leaf.png", "Follow-up completed.",
    ]);
    expect(held.run).toHaveBeenCalledTimes(2);
    expect(held.run.mock.calls[1][0].message).toContain("Image: leaf.png");
  } finally {
    held.release.resolve();
    await gateway.close();
  }
}, 20_000);

it("steers a mixed follow-up with both extracted document text and the image", async () => {
  const held = heldRuntime();
  const steer = vi.fn(async () => "accepted" as const);
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [steeringRuntime(held.run, steer)],
  });
  try {
    await send(gateway, "Inspect the orchard", "orchard");
    await held.started.promise;
    await sendLeaf(gateway, true);
    await vi.waitFor(() => expect(steer).toHaveBeenCalledWith(
      "orchard-turn", expect.stringMatching(/File: orchard\.txt[\s\S]*Four plum trees\.[\s\S]*Image: leaf\.png/), [imageBlock],
    ));
    await vi.waitFor(async () => expect((await readFeed(gateway)).items).toContainEqual(
      expect.objectContaining({
        text: "Check this leaf\n\nAttachments: orchard.txt, leaf.png",
        attachments: [
          { filename: "orchard.txt", mimeType: "text/plain" },
          { filename: "leaf.png", mimeType: "image/png" },
        ],
      }),
    ));
    held.release.resolve();
    await gateway.waitForIdle("local");
    expect(held.run).toHaveBeenCalledTimes(1);
  } finally {
    held.release.resolve();
    await gateway.close();
  }
}, 20_000);

it.each(["extension", "subagent", "followUp"] as const)(
  "keeps a %s input and an eligible text input behind it in submission order",
  async (kind) => {
    const held = heldRuntime();
    const steer = vi.fn(async () => "accepted" as const);
    let channels!: ExtensionContext;
    const gateway = await startDurableTestGateway({
      extraYaml: "sdk: echo", fixtureExtensions: [steeringRuntime(held.run, steer)],
      startChannels(ctx) { channels = ctx; },
    });
    try {
      await send(gateway, "Inspect the orchard", "orchard");
      await held.started.promise;
      const firstText = "Check the first request";
      if (kind === "extension" || kind === "subagent") {
        const input = {
          agentId: "pilot", owner: "local", target: "main" as const, label: "Survey", requestId: "first", text: firstText,
        };
        const result = kind === "extension" ? await channels.submitExtensionInput!(input)
          : await channels.submitSubagentReport!({ ...input, runId: "sar_survey", status: "done", output: "Four trees." });
        expect(result).toMatchObject({ status: "admitted", duplicate: false });
      } else {
        await gateway.configure("fixture", "sdk: echo\nqueueMode: queue");
        await send(gateway, firstText, "first");
        await gateway.configure("fixture", "sdk: echo\nqueueMode: steer");
      }
      await send(gateway, "Check the second request", "second");
      await delay(250);
      expect(steer).not.toHaveBeenCalled();
      expect((await readFeed(gateway)).items.map(({ text }) => text)).toEqual(["Inspect the orchard"]);

      held.release.resolve();
      const feed = await gateway.waitForIdle("local");
      const rendered = {
        extension: firstText, subagent: "Four trees.", followUp: firstText,
      };
      expect(feed.items.map(({ text }) => text)).toEqual([
        "Inspect the orchard", "Orchard inspected.", rendered[kind], "Check the second request", "Follow-up completed.",
      ]);
      expect(held.run).toHaveBeenCalledTimes(2);
      expect(held.run.mock.calls[1][0].message).toMatch(/Check the first request[\s\S]*Check the second request$/);
    } finally {
      held.release.resolve();
      await gateway.close();
    }
  }, 20_000,
);

it("queues a different participant's Slack message for its own turn", async () => {
  const held = heldRuntime();
  const steer = vi.fn(async () => "accepted" as const);
  const deliver = vi.fn<DeliverySink>().mockResolvedValue({ receipt: "101.000001" });
  let channels!: ExtensionContext;
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [steeringRuntime(held.run, steer)],
    startChannels(ctx) {
      channels = ctx;
      ctx.registerChannelPlaceVerifier?.("slack", () => true);
      ctx.registerDeliverySink("slack", deliver);
    },
  });
  const first: ChannelMessageInput = {
    kind: "channel", agentId: "pilot", surface: "slack", requestId: "iris", mentioned: true,
    actor: { surface: "slack", team: "T-garden", id: "U-iris", name: "Iris" },
    route: { sink: "slack", destination: { channel: "C-orchard" }, ingress: {
      surface: "slack", team: "T-garden", botKey: "garden-bot", channel: "C-orchard", thread: "100.000000",
    } },
    message: { id: "100.000001", timestamp: 100_000 }, text: "Inspect the orchard",
  };
  try {
    expect(await channels.submitChannelInput!(first)).toMatchObject({ status: "admitted", duplicate: false });
    await held.started.promise;
    expect(await channels.submitChannelInput!({
      ...first, requestId: "reid", actor: { ...first.actor, id: "U-reid", name: "Reid" },
      message: { id: "100.000002", timestamp: 100_001 }, text: "Check the pears",
    })).toMatchObject({ status: "admitted", duplicate: false });
    await delay(250);
    expect(steer).not.toHaveBeenCalled();
    held.release.resolve();
    await vi.waitFor(() => expect(deliver.mock.calls.map(([post]) => post.text)).toEqual([
      "Orchard inspected.", "Follow-up completed.",
    ]));
    expect(held.run.mock.calls[1][0].message).toContain("[from Reid via slack]\nCheck the pears");
  } finally {
    held.release.resolve();
    await gateway.close();
  }
}, 20_000);

it("does not inject room fan-in into a live CLI turn", async () => {
  const held = heldRuntime();
  const steer = vi.fn(async () => "accepted" as const);
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [steeringRuntime(held.run, steer)],
  });
  const post = (route: string, data: object) => gateway.request("local", route, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
  });
  try {
    const project = await post("/api/chat-projects", { name: "Orchard" });
    expect(project.ok).toBe(true);
    const { id } = await project.json() as { id: string };
    const room = "/api/rooms/" + id;
    expect((await post(room + "/agents", { agentId: "pilot" })).ok).toBe(true);
    expect((await post(room + "/messages", { message: "@pilot Inspect the orchard", clientSendId: "orchard" })).ok).toBe(true);
    await held.started.promise;
    expect((await post(room + "/messages", { message: "There are pears in the east row.", clientSendId: "context" })).ok).toBe(true);
    expect((await post(room + "/messages", { message: "@pilot Check the east row", clientSendId: "east" })).ok).toBe(true);
    await delay(250);
    expect(steer).not.toHaveBeenCalled();
    held.release.resolve();
    await vi.waitFor(async () => {
      const feed = await (await gateway.request("local", room + "/feed")).json() as FeedWindow;
      expect(feed.items.filter(({ role }) => role === "assistant").map(({ text }) => text)).toEqual([
        "Orchard inspected.", "Follow-up completed.",
      ]);
    });
    expect(held.run.mock.calls[1][0].message).toMatch(/There are pears in the east row\.[\s\S]*Check the east row/);
  } finally {
    held.release.resolve();
    await gateway.close();
  }
}, 20_000);

it("places an accepted steer that completes in the same tick as the runtime answer", async () => {
  const started = latch();
  let end!: (result: { text: string }) => void;
  const answer = new Promise<{ text: string }>((resolve) => { end = resolve; });
  const run = vi.fn<AgentRuntime["run"]>().mockResolvedValue({ text: "Unexpected second turn." })
    .mockImplementationOnce(({ onSessionHandle }) => {
      onSessionHandle?.("orchard-turn");
      started.resolve();
      return answer;
    });
  const steer = vi.fn(async () => {
    end({ text: "Pears inspected." });
    return "accepted" as const;
  });
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [steeringRuntime(run, steer)],
  });
  try {
    await send(gateway, "Inspect the orchard", "orchard");
    await started.promise;
    await send(gateway, "Inspect the pears", "pears");
    expect((await gateway.waitForIdle("local")).items.map(({ text }) => text)).toEqual([
      "Inspect the orchard", "Inspect the pears", "Pears inspected.",
    ]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(steer).toHaveBeenCalledTimes(1);
  } finally {
    end({ text: "Pears inspected." });
    await gateway.close();
  }
}, 20_000);
