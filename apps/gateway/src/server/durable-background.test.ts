import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { Extension, ExtensionAgentToolContext, ExtensionContext, FeedWindow, JobTickInput } from "@mage/shared";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

const feed = "/api/agents/pilot/feed";
const WEBHOOK_ACK_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const tick = {
  agentId: "pilot", owner: "local", jobId: "orchard", jobName: "Orchard inventory",
  tickTime: 1_790_000_000_000, prompt: "Count the pear crates.",
  signal: new AbortController().signal,
} satisfies JobTickInput;
const teamTick = { ...tick, owner: undefined, team: true } satisfies JobTickInput;
const teamRuns = "/api/agents/pilot/team-runs";

describe("Main job-tick continuity", () => {
  let ctx!: ExtensionContext;
  let gateway: Awaited<ReturnType<typeof startDurableTestGateway>>;
  beforeAll(async () => {
    gateway = await startDurableTestGateway({ startChannels(context) { ctx = context; } });
    return () => gateway.close();
  });

  it("seeds a tick from Main and publishes one digest after retries and restart", async () => {
    const main = await gateway.send("local", "The green crates belong to the north orchard.", { clientSendId: "orchard-main" });
    expect(main.status).toBe(202);
    gateway.script("» Counting pear crates\nThree pear crates.");
    const result = await ctx.runJobTick?.(tick);
    expect(result).toMatchObject({
      status: "done",
      result: { payloads: [{ text: "Counting pear crates\nThree pear crates." }], meta: { sessionId: "job:orchard:1790000000000" } },
    });
    const messages = JSON.stringify(gateway.requests[1]?.messages);
    expect(messages).toContain("The green crates belong to the north orchard.");
    expect(messages.indexOf("The green crates belong to the north orchard.")).toBeLessThan(messages.indexOf(tick.prompt));
    expect(gateway.offeredTools(1)).not.toContain("plan_update");
    expect(await ctx.runJobTick?.(tick)).toEqual(result);
    await gateway.restart();
    expect(await ctx.runJobTick?.(tick)).toEqual(result);
    const window: FeedWindow = await (await gateway.request("local", feed)).json();
    expect(window.items.filter(({ role }) => role === "user" || role === "event")).toMatchObject([
      { surface: "web", text: "The green crates belong to the north orchard." },
      { role: "event", kind: "background", surface: "job", name: "Orchard inventory", status: "done", run: "job:orchard:1790000000000", text: "Counting pear crates Three pear crates." },
    ]);
    expect(JSON.stringify(window)).not.toContain(tick.prompt);
    expect(gateway.callCount()).toBe(2);
  });
});

it("dedupes team job ticks and seeds the next tick from the job parent", async () => {
  let ctx!: ExtensionContext;
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({
    multiUser: true, enableDurableMode: false, keeper: { turns: 1, onBatch },
    startChannels(context) { ctx = context; },
  });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue(
    '{"topics":[{"kind":"decision","title":"Dry crate storage","note":"Keep the pears above the loading ramp."}]}',
  );
  try {
    gateway.script("Three pear crates.", "Four pear crates.");
    const result = await ctx.runJobTick!(teamTick);
    expect(result).toMatchObject({ status: "done", result: { payloads: [{ text: "Three pear crates." }] } });
    await vi.waitFor(() => expect(onBatch).toHaveBeenCalledWith("committed"));
    const renamed = { ...teamTick, jobName: "Orchard count" };
    expect(await ctx.runJobTick!(renamed)).toEqual(result);
    const list = await (await gateway.request("alice", teamRuns)).json();
    expect(list.parents).toMatchObject([{ key: "teamjob:orchard", name: "Orchard count" }]);
    expect(await ctx.runJobTick!({ ...renamed, tickTime: 1_790_000_060_000 })).toMatchObject({
      status: "done", result: { payloads: [{ text: "Four pear crates." }] },
    });
    const response = await gateway.request("alice", "/api/agents/pilot/team-runs/feed?run=teamjob:orchard");
    expect(response.status).toBe(200);
    expect((await response.json() as FeedWindow).items).toMatchObject([
      { surface: "job", run: "job:orchard:1790000000000", text: "Orchard inventory completed: Three pear crates." },
      { surface: "job", run: "job:orchard:1790000060000", text: "Orchard count completed: Four pear crates." },
    ]);
    expect(gateway.callCount()).toBe(2);
    const handoff = JSON.stringify(gateway.requests[1]?.messages);
    expect(handoff).toContain("Orchard inventory completed: Three pear crates.");
    expect(handoff).toContain("Keep the pears above the loading ramp.");
    expect(JSON.parse(complete.mock.calls[0]![0].prompt).messages).toMatchObject([
      { text: "Count the pear crates.", sourceName: "Orchard inventory" },
      { text: "Three pear crates.", sourceName: "Orchard inventory" },
    ]);
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
});

it("stops a cancelled team tick and records one stopped digest", async () => {
  let ctx!: ExtensionContext;
  const entered = latch();
  const controller = new AbortController();
  const gateway = await startDurableTestGateway({ multiUser: true, startChannels(context) { ctx = context; } });
  try {
    gateway.script((_model, signal) => new Promise<string>((resolve) => {
      signal?.addEventListener("abort", () => resolve("Interrupted draft."), { once: true });
      entered.release();
    }));
    const pending = ctx.runJobTick!({ ...teamTick, signal: controller.signal });
    const stopped = expect(pending).rejects.toThrow("Inventory deadline");
    await entered.promise;
    controller.abort(new Error("Inventory deadline"));
    await stopped;
    const response = await gateway.request("alice", teamRuns + "/feed?run=teamjob:orchard");
    expect(response.status).toBe(200);
    expect((await response.json() as FeedWindow).items).toMatchObject([
      { surface: "job", text: "Orchard inventory stopped." },
    ]);
    expect(gateway.callCount()).toBe(1);
  } finally {
    controller.abort();
    await gateway.close();
  }
});

it("refuses to replay a tick through a different credential scope", async () => {
  let ctx!: ExtensionContext;
  const gateway = await startDurableTestGateway({ multiUser: true, startChannels(context) { ctx = context; } });
  const alice = gateway.accountId("alice");
  try {
    gateway.script("Team count.", "Alice's count.");
    expect(await ctx.runJobTick!(teamTick)).toMatchObject({ status: "done" });
    await expect(ctx.runJobTick!({ ...tick, owner: alice })).rejects.toThrow("Durable tick belongs to another owner.");
    const later = 1_790_000_060_000;
    expect(await ctx.runJobTick!({ ...tick, owner: alice, tickTime: later })).toMatchObject({ status: "done" });
    await expect(ctx.runJobTick!({ ...teamTick, tickTime: later })).rejects.toThrow("Durable tick belongs to another owner.");
    expect((await gateway.request("alice", teamRuns + "/feed?run=job:orchard:1790000060000")).status).toBe(404);
    expect(gateway.callCount()).toBe(2);
  } finally {
    await gateway.close();
  }
});

it.each([false, true])("recovers a settled tick digest without re-dispatch after restart (team: %s)", async (team) => {
  let ctx!: ExtensionContext;
  let interrupt = true;
  const gateway = await startDurableTestGateway({
    multiUser: team,
    startChannels(context) { ctx = context; },
    afterChildSettlement() {
      if (!interrupt) return;
      interrupt = false;
      throw new Error("Fixture stopped before digest");
    },
  });
  try {
    gateway.script("Pears ready.");
    await expect(ctx.runJobTick!(team ? teamTick : tick)).rejects.toThrow("Fixture stopped before digest");
    const read = async () => (await (await gateway.request(team ? "alice" : "local",
      team ? teamRuns + "/feed?run=teamjob:orchard" : feed)).json() as FeedWindow).items;
    expect(await read()).toEqual([]);
    if (team) {
      const { parents } = await (await gateway.request("alice", teamRuns)).json();
      expect(parents).toMatchObject([{ children: [{ key: "job:orchard:1790000000000", status: "completed" }] }]);
    }
    await gateway.restart();
    await vi.waitFor(async () => expect(await read()).toMatchObject([
      team ? { role: "user", surface: "job", text: "Orchard inventory completed: Pears ready." }
        : { role: "event", kind: "background", surface: "job", text: "Pears ready." },
    ]));
    expect(gateway.callCount()).toBe(1);
  } finally {
    await gateway.close();
  }
});

async function webhookGateway(options: Parameters<typeof startDurableTestGateway>[0] = {}) {
  let secretFor!: (name: string) => string;
  const gateway = await startDurableTestGateway({
    extraYaml: `webhooks:
  dispatch:
    prompt: "Hook URL=$WEBHOOK_ORIGIN_URL Headers=$WEBHOOK_HEADERS Body=$WEBHOOK_PAYLOAD"`,
    legacyAnswer: "Legacy webhook answer.",
    ...options,
    async fixtureExtensions() {
      const extensions = options.fixtureExtensions;
      const { webhooksExtension } = await import("@mage/extension-webhooks");
      const { api } = await import("./api.core.js");
      webhooksExtension.registerRoutes(api);
      return [webhooksExtension, ...(typeof extensions === "function" ? await extensions() : extensions ?? [])];
    },
    async startChannels(ctx) {
      const { webhooksExtension, ensureWebhookSecrets, webhookSecretKey } = await import("@mage/extension-webhooks");
      const { secrets } = ensureWebhookSecrets(ctx.getDataDir(), ctx.getAgents());
      secretFor = (name) => secrets[webhookSecretKey("pilot", name)]!;
      await webhooksExtension.start({ ...ctx, logger: { ...ctx.logger, info() {} } });
      const stop = await options.startChannels?.(ctx, ctx.getDataDir());
      return async () => { await stop?.(); await webhooksExtension.stop(); };
    },
  });
  return {
    ...gateway, secretFor,
    hook(name: string, headers?: Record<string, string>, body = "delivery body") {
      return gateway.request("local", "/hooks/pilot/" + encodeURIComponent(name) + "/" + secretFor(name) + "?query=omitted",
        { method: "POST", body, headers });
    },
  };
}

it("acknowledges a webhook with a fresh UUID while Durable admission is pending", async () => {
  const gateway = await webhookGateway();
  let checkingDurableMode = false;
  const allowDurableModeRead = latch();
  const readFile = fs.readFile;
  const delayedRead = vi.spyOn(fs, "readFile").mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
    if (String(args[0]).endsWith("/durable-mode.json")) {
      checkingDurableMode = true;
      await allowDurableModeRead.promise;
    }
    return readFile(...args);
  });
  let status: number | undefined;
  const response = gateway.hook("dispatch", { "x-github-delivery": "slow-admission" }).then((ack) => {
    status = ack.status;
    return ack;
  });
  try {
    await vi.waitFor(() => expect(checkingDurableMode).toBe(true));
    await vi.waitFor(() => expect(status).toBe(200));
    expect(await (await response).json()).toEqual({ ok: true, requestId: expect.stringMatching(WEBHOOK_ACK_UUID) });
    allowDurableModeRead.release();
    await vi.waitFor(() => expect(gateway.callCount()).toBe(1));
  } finally {
    allowDurableModeRead.release();
    delayedRead.mockRestore();
    await response.catch(() => undefined);
    await gateway.close();
  }
});

it("admits real webhook deliveries in seeded children and dedupes by delivery id", async () => {
  const gateway = await webhookGateway({
    extraYaml: `toolDeferral: { enabled: false }
webhooks:
  dispatch:
    credentialMode: team
    prompt: "Hook URL=$WEBHOOK_ORIGIN_URL Headers=$WEBHOOK_HEADERS Body=$WEBHOOK_PAYLOAD"`,
    async fixtureExtensions() {
      return [(await import("../relay/device-extension.js")).deviceToolsExtension];
    },
  });
  try {
    await gateway.connectDevice("local");
    gateway.script("Main reply.", "First event handled.", "Second event handled.", "Third event handled.", "Fourth event handled.");
    expect((await gateway.send("local", "The dispatch belongs to the orchard.", { clientSendId: "dispatch-main" })).status).toBe(202);
    const read = async () => (await (await gateway.request("local", feed)).json() as FeedWindow).items
      .filter((item) => item.role === "event" && item.kind === "background" && item.surface === "webhook");
    const headers = { "x-github-delivery": "delivery:one", authorization: "Bearer fixture-canary", "x-hub-signature-256": "fixture-signature" };
    const payload = "a".repeat(4_020) + "private tail";
    const response = await gateway.hook("dispatch", headers, payload);
    expect(response.status).toBe(200);
    const first = await response.json();
    expect(first).toEqual({ ok: true, requestId: expect.stringMatching(WEBHOOK_ACK_UUID) });
    await vi.waitFor(async () => expect(await read()).toMatchObject([
      { name: "dispatch", text: "First event handled." },
    ]));
    const replay = await (await gateway.hook("dispatch", headers, payload)).json();
    expect(replay).toEqual({ ok: true, requestId: expect.stringMatching(WEBHOOK_ACK_UUID) });
    expect(replay.requestId).not.toBe(first.requestId);
    expect(await (await gateway.hook("dispatch", { "webhook-id": "another" }, payload)).json()).not.toEqual(first);
    await vi.waitFor(async () => expect(await read()).toHaveLength(2));
    const noId = await (await gateway.hook("dispatch", {}, payload)).json();
    expect(await (await gateway.hook("dispatch", {}, payload)).json()).not.toEqual(noId);
    await vi.waitFor(async () => expect(await read()).toHaveLength(4));
    const messages = JSON.stringify(gateway.requests[1]?.messages);
    expect(messages).toContain("The dispatch belongs to the orchard.");
    expect(messages).toContain("[from dispatch via webhook]");
    expect(messages).toContain("/hooks/pilot/dispatch Headers=");
    expect(messages).toContain("[+32 chars]");
    for (const omitted of [gateway.secretFor("dispatch"), "fixture-canary", "fixture-signature", "query=omitted", "private tail"]) {
      expect(messages.includes(omitted)).toBe(false);
    }
    expect(gateway.offeredTools(0)).toContain("device_read");
    expect(gateway.offeredTools(1).filter((name) => name.startsWith("device_"))).toEqual([]);
    expect(gateway.callCount()).toBe(5);
    expect((await gateway.request("local", teamRuns + "/feed?run=hook:dispatch")).status).toBe(404);
  } finally {
    await gateway.close();
  }
});

function startSchedulerGateway(posts: string[] = []) {
  return startDurableTestGateway({
    extraConfig: { enableCronMonitoring: true },
    legacyAnswer: "Legacy scheduler answer.",
    async fixtureExtensions() {
      const { schedulerExtension } = await import("@mage/extension-scheduler");
      const { api } = await import("./api.core.js");
      schedulerExtension.registerRoutes(api);
      return [schedulerExtension];
    },
    async startChannels(ctx) {
      const { schedulerExtension } = await import("@mage/extension-scheduler");
      ctx.registerDeliverySink("fixture", async ({ text }) => { posts.push(text); });
      await schedulerExtension.start(ctx);
      return () => schedulerExtension.stop();
    },
  });
}

it("runs the real scheduler, delivers the answer, and keeps the shared cron file status-only", async () => {
  const posts: string[] = [];
  const gateway = await startSchedulerGateway(posts);
  try {
    gateway.script("Main reply.", "Private pear inventory.");
    expect((await gateway.send("local", "The orchard inventory is private.", { clientSendId: "scheduler-main" })).status).toBe(202);
    const created = await gateway.request("local", "/api/schedules", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentId: "pilot", name: "Orchard sweep", credentialMode: "team", schedule: { cron: "0 0 * * *", tz: "UTC" },
        payload: { message: "Count the orchard's pears." }, deliver: [{ target: "fixture", channel: "orchard" }],
      }),
    });
    expect(created.status).toBe(201);
    const { id } = await created.json();
    const schedule = "/api/schedules/pilot/" + id;
    expect((await gateway.request("local", schedule + "/run", { method: "POST" })).status).toBe(202);
    await vi.waitFor(() => expect(posts).toEqual(["Private pear inventory."]));
    await vi.waitFor(async () => {
      const { runs } = await (await gateway.request("local", schedule + "/runs")).json();
      expect(runs).toMatchObject([{ status: "ok", sessionId: expect.stringMatching(/^job:/), outputPath: expect.any(String) }]);
      const artifact = await fs.readFile(runs[0].outputPath, "utf8");
      expect(artifact).toContain(runs[0].sessionId);
      expect(artifact).toContain("Count the orchard's pears.");
      expect(artifact).not.toContain("Private pear inventory.");
    });
    expect((await (await gateway.request("local", feed)).json() as FeedWindow).items).toContainEqual(
      expect.objectContaining({ surface: "job", text: "Private pear inventory." }),
    );
    expect((await gateway.request("local", teamRuns)).status).toBe(404);
    const timed = await gateway.request("local", schedule, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ timeoutMs: 250 }),
    });
    expect(timed.status).toBe(200);
    const providerAborted = latch();
    gateway.script((_model, signal) => new Promise<string>((resolve) => {
      signal?.addEventListener("abort", () => {
        providerAborted.release();
        resolve("Partial private reply");
      }, { once: true });
    }));
    const started = await gateway.request("local", schedule + "/run", { method: "POST" });
    expect(started.status).toBe(202);
    expect(await started.json()).toMatchObject({ sessionId: expect.stringMatching(/^scheduler:/) });
    await vi.waitFor(async () => {
      const { runs } = await (await gateway.request("local", schedule + "/runs")).json();
      const stopped = runs.find((run: { status: string }) => run.status === "error");
      expect(stopped).toMatchObject({ sessionId: expect.stringMatching(/^job:/), error: "Job timed out after 250ms" });
      const artifact = await fs.readFile(stopped.outputPath, "utf8");
      expect(artifact).toContain(stopped.sessionId);
      expect(artifact).not.toContain("Partial private reply");
    });
    await providerAborted.promise;
    await vi.waitFor(async () => {
      const window: FeedWindow = await (await gateway.request("local", feed)).json();
      expect(window.items.filter((item) => item.role === "event" && item.kind === "background" && item.status === "aborted")).toHaveLength(1);
    });

  } finally {
    await gateway.close();
  }
}, 20_000);

it("accepts a new scheduler run as soon as the previous success is readable", async () => {
  const gateway = await startSchedulerGateway();
  const published = latch();
  const finishRename = latch();
  const rename = fs.rename;
  const renameSpy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    await rename(from, to);
    if (!String(to).includes(`${path.sep}cron${path.sep}runs${path.sep}`)) return;
    if (JSON.parse(await fs.readFile(to, "utf8")).status !== "ok") return;
    // The row is readable, but the writer has not returned from persistence.
    published.release();
    await finishRename.promise;
  });
  try {
    gateway.script("Counted the pears.", "Counted them again.");
    const created = await gateway.request("local", "/api/schedules", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentId: "pilot", name: "Pear count", credentialMode: "team", schedule: { cron: "0 0 * * *", tz: "UTC" },
        payload: { message: "Count the pears." },
      }),
    });
    expect(created.status).toBe(201);
    const { id } = await created.json();
    const schedule = "/api/schedules/pilot/" + id;
    const run = () => gateway.request("local", schedule + "/run", { method: "POST" });
    const list = async () => (await (await gateway.request("local", schedule + "/runs")).json()).runs;

    expect((await run()).status).toBe(202);
    await published.promise;
    expect(await list()).toMatchObject([{ status: "ok", sessionId: expect.stringMatching(/^job:/) }]);
    expect((await run()).status).toBe(202);
    finishRename.release();
    await vi.waitFor(async () => expect(await list()).toMatchObject([{ status: "ok" }, { status: "ok" }]));
  } finally {
    finishRename.release();
    renameSpy.mockRestore();
    await gateway.close();
  }
});

it("keeps a webhook digest out of a human turn that is still running", async () => {
  const toolStarted = latch();
  const toolFinished = latch();
  const childSettled = latch();
  const finishMain = latch();
  const gateway = await webhookGateway({
    afterChildSettlement: childSettled.release,
    fixture: { extension: defineExtension({
      name: "orchard-background-fixture",
      tools: [defineTool({
        name: "check_shed", description: "Check the shed", parameters: { type: "object" },
        async execute() {
          toolStarted.release();
          await toolFinished.promise;
          return { output: [{ type: "text", text: "The shed is locked." }] };
        },
      })],
    }) },
  });
  try {
    gateway.script({ tool: "check_shed", id: "shed" }, "Webhook reaction.", async () => {
      await finishMain.promise;
      return "The human request is done.";
    });
    const running = gateway.send("local", "Check whether the shed is locked.", { clientSendId: "active-shed" });
    await toolStarted.promise;
    expect((await gateway.hook("dispatch", { "idempotency-key": "during-main" })).status).toBe(200);
    await childSettled.promise;
    // Let the child enqueue its digest while the Main tool remains in flight.
    await new Promise((resolve) => setTimeout(resolve, 50));
    toolFinished.release();
    await vi.waitFor(() => expect(gateway.requests).toHaveLength(3));
    expect(JSON.stringify(gateway.requests[2]?.messages)).not.toContain("Webhook reaction.");
    const read = async () => (await (await gateway.request("local", feed)).json() as FeedWindow).items;
    expect((await read()).some((item) => item.role === "event" && item.kind === "background" && item.surface === "webhook")).toBe(false);
    finishMain.release();
    expect((await running).status).toBe(202);
    await vi.waitFor(async () => expect(await read()).toMatchObject([
      { text: "Check whether the shed is locked." },
      { text: "The human request is done." },
      { surface: "webhook", text: "Webhook reaction." },
    ]));
    expect(gateway.callCount()).toBe(3);
  } finally {
    toolFinished.release();
    finishMain.release();
    await gateway.close();
  }
});

it.each([false, true])("resumes an in-flight tick after restart (team: %s)", async (team) => {
  let ctx!: ExtensionContext;
  const entered = latch();
  const gateway = await startDurableTestGateway({ multiUser: team, startChannels(context) { ctx = context; } });
  try {
    gateway.script((_model, signal) => new Promise<string>((resolve) => {
      entered.release();
      signal?.addEventListener("abort", () => resolve("Interrupted draft"), { once: true });
    }), "Recovered pear count.");
    const pending = ctx.runJobTick!(team ? teamTick : tick).catch(() => undefined);
    await entered.promise;
    await gateway.restart();
    await pending;
    await vi.waitFor(async () => {
      const window: FeedWindow = await (await gateway.request(team ? "alice" : "local",
        team ? teamRuns + "/feed?run=teamjob:orchard" : feed)).json();
      expect(window.items).toMatchObject([{ surface: "job", text: team ? "Orchard inventory completed: Recovered pear count." : "Recovered pear count." }]);
    });
    if (team) {
      const response = await gateway.request("alice", teamRuns + "/feed?run=job:orchard:1790000000000");
      expect(response.status).toBe(200);
      expect((await response.json() as FeedWindow).items).toMatchObject([
        { role: "user", text: "Count the pear crates." }, { role: "assistant", text: "Recovered pear count." },
      ]);
    }
    expect(JSON.stringify(gateway.requests.at(-1)?.messages)).toContain(tick.prompt);
  } finally {
    await gateway.close();
  }
});

it("keeps a webhook delivery in its first owner or team scope after reconfiguration", async () => {
  const routes = (owner = "", credentialMode = "owner") => `
webhooks:
  dispatch:
    prompt: "Check the orchard dispatch"
    credentialMode: ${credentialMode}${owner ? "\n    ownerUserId: " + owner : ""}`;
  const gateway = await webhookGateway({ multiUser: true, extraYaml: routes() });
  try {
    const invalid = await gateway.hook("dispatch", { "x-github-delivery": "first" });
    expect(invalid.status).toBe(409);
    expect(await invalid.json()).toEqual({ error: "Webhook owner is missing; assign an owner before running it" });
    const read = async (user: "alice" | "bob") => (await (await gateway.request(user, feed)).json() as FeedWindow).items;
    expect(await read("alice")).toEqual([]);
    expect(await read("bob")).toEqual([]);
    expect(gateway.callCount()).toBe(0);

    await gateway.configure("fixture", routes(gateway.accountId("alice")));
    gateway.script("Alice's dispatch checked.", "Bob's dispatch checked.");
    const headers = { "x-github-delivery": "first" };
    expect((await gateway.hook("dispatch", headers)).status).toBe(200);
    await vi.waitFor(async () => expect(await read("alice")).toMatchObject([{ text: "Alice's dispatch checked." }]));
    expect(await read("bob")).toEqual([]);

    await gateway.configure("fixture", routes(gateway.accountId("bob")));
    expect((await gateway.hook("dispatch", headers)).status).toBe(200);
    expect((await gateway.hook("dispatch", { "x-github-delivery": "second" })).status).toBe(200);
    await vi.waitFor(async () => expect(await read("bob")).toMatchObject([{ text: "Bob's dispatch checked." }]));
    expect(await read("alice")).toHaveLength(1);
    expect(gateway.callCount()).toBe(2);

    await gateway.configure("fixture", routes("", "team"));
    gateway.script("Team dispatch checked.", "Alice's second dispatch checked.");
    expect((await gateway.hook("dispatch", headers)).status).toBe(200);
    const teamHeaders = { "x-github-delivery": "team-first" };
    expect((await gateway.hook("dispatch", teamHeaders)).status).toBe(200);
    const readTeam = async () => (await (await gateway.request("alice", teamRuns + "/feed?run=hook:dispatch")).json() as FeedWindow).items;
    await vi.waitFor(async () => expect(await readTeam()).toMatchObject([{ text: "dispatch completed: Team dispatch checked." }]));

    await gateway.configure("fixture", routes(gateway.accountId("alice")));
    expect((await gateway.hook("dispatch", teamHeaders)).status).toBe(200);
    expect((await gateway.hook("dispatch", { "x-github-delivery": "alice-second" })).status).toBe(200);
    await vi.waitFor(async () => expect(await read("alice")).toMatchObject([
      { text: "Alice's dispatch checked." },
      { text: "Alice's second dispatch checked." },
    ]));
    expect(await readTeam()).toHaveLength(1);
    expect(await read("bob")).toHaveLength(1);
    expect(gateway.callCount()).toBe(4);
  } finally {
    await gateway.close();
  }
});

it("admits team webhooks without a personal Durable preference and dedupes across restart", async () => {
  const gateway = await webhookGateway({
    multiUser: true,
    enableDurableMode: false,
    extraYaml: 'webhooks:\n  dispatch:\n    credentialMode: team\n    prompt: "Body=$WEBHOOK_PAYLOAD"',
  });
  const runs = teamRuns;
  const parent = runs + "/feed?run=hook:dispatch";
  const headers = { "x-github-delivery": "orchard:notice" };
  const read = async () => {
    const response = await gateway.request("alice", parent);
    expect(response.status).toBe(200);
    return (await response.json() as FeedWindow).items;
  };
  try {
    gateway.script("North gate checked.", "South gate checked.");
    expect(await (await gateway.hook("dispatch", headers, "Check the north gate.")).json())
      .toEqual({ ok: true, requestId: expect.stringMatching(WEBHOOK_ACK_UUID) });
    await vi.waitFor(async () => expect(await read()).toMatchObject([
      { role: "user", surface: "webhook", text: "dispatch completed: North gate checked.", run: "webhook:dispatch:orchard%3Anotice" },
    ]));
    expect((await gateway.hook("dispatch", headers)).status).toBe(200);
    await gateway.restart();
    expect((await gateway.hook("dispatch", headers)).status).toBe(200);
    expect((await gateway.hook("dispatch", { "webhook-id": "second" })).status).toBe(200);
    await vi.waitFor(async () => expect(await read()).toMatchObject([
      { text: "dispatch completed: North gate checked." },
      { text: "dispatch completed: South gate checked." },
    ]));
    expect(gateway.callCount()).toBe(2);
    expect(JSON.stringify(gateway.requests[1]?.messages)).toContain("dispatch completed: North gate checked.");
  } finally {
    await gateway.close();
  }
});

it("reports the outcome of an admitted webhook child", async () => {
  let ctx!: ExtensionContext;
  const gateway = await startDurableTestGateway({ startChannels(context) { ctx = context; } });
  try {
    gateway.script("Inventory checked.");
    const deliver = (requestId: string) => ctx.submitWebhookInput!({
      agentId: "pilot", owner: "local", name: "dispatch", text: "Check the inventory.", requestId,
    });
    const completed = await deliver("inventory-completed");
    expect(completed.status).toBe("admitted");
    if (completed.status !== "admitted") throw new Error("Webhook was not admitted");
    await expect(completed.settled).resolves.toBe("done");

    gateway.script({ errorMessage: "Synthetic dispatch failure" });
    const failed = await deliver("inventory-failed");
    expect(failed.status).toBe("admitted");
    if (failed.status !== "admitted") throw new Error("Webhook was not admitted");
    await expect(failed.settled).resolves.toBe("failed");
  } finally {
    await gateway.close();
  }
});

it("declines Durable team inputs for sandboxed agents and rejects inactive webhooks", async () => {
  let ctx!: ExtensionContext;
  const webhooks = `webhooks:
  dispatch:
    credentialMode: team
    prompt: "Check the dispatch"`;
  const gateway = await webhookGateway({
    multiUser: true,
    extraYaml: webhooks,
    startChannels(context) { ctx = context; },
  });
  try {
    // Set eligibility after startup so this test does not need a Docker image.
    await gateway.configure("fixture", "sandbox: { enabled: true }\n" + webhooks);
    expect(await ctx.submitWebhookInput!({
      agentId: "pilot", team: true, name: "dispatch", text: "Inventory update", requestId: "sandbox-fixture",
    })).toEqual({ status: "not_durable" });
    expect(await ctx.runJobTick!(teamTick)).toEqual({ status: "not_durable" });
    expect((await gateway.request("alice", teamRuns)).status).toBe(404);
    gateway.setSingleAgentMode("inactive-fixture");
    expect((await gateway.hook("dispatch", { "webhook-id": "skipped" })).status).toBe(404);
    expect(gateway.callCount()).toBe(0);
  } finally {
    await gateway.close();
  }
});

it("offers background tools on team credentials and limits history to the current team parent", async () => {
  const uses: Array<{ token?: string; context: ExtensionAgentToolContext }> = [];
  const extension: Extension = {
    id: "orchard", displayName: "Orchard fixture", description: "", dependencies: [], routePrefixes: [],
    requiredSecrets: ["apiToken"], configSchema: z.object({ apiToken: z.string().optional() }),
    validateConfig: () => ({ valid: true, errors: [] }), registerRoutes() {},
    async start() {}, async stop() {}, capabilities: () => [],
    getAgentTools(_agent, hook) {
      const token = (hook?.config.extensions?.orchard as { apiToken?: string } | undefined)?.apiToken;
      return [{
        name: "orchard_inventory", description: "Read the shared inventory.", parameters: { type: "object" },
        async execute(_args, context) {
          uses.push({ token, context });
          return "Team inventory checked.";
        },
      }];
    },
  };
  let ctx!: ExtensionContext;
  const gateway = await webhookGateway({
    multiUser: true,
    extraYaml: `codemode: true
toolDeferral: { enabled: false }
extensions: { orchard: { enabled: true, apiToken: fixture-team } }
webhooks:
  dispatch:
    prompt: "Body=$WEBHOOK_PAYLOAD"
    credentialMode: team`,
    async fixtureExtensions() {
      return [extension, (await import("../session-history/index.js")).sessionHistoryExtension,
        (await import("../relay/device-extension.js")).deviceToolsExtension];
    },
    startChannels(context) { ctx = context; },
  });
  const hookParent = "/api/agents/pilot/team-runs/feed?run=hook:dispatch";
  const call = { tool: "orchard_inventory" };
  try {
    const personalFolders = [];
    for (const user of ["alice", "bob"] as const) {
      await gateway.seedPersonalToken(user, "orchard", "fixture-personal-" + user);
      personalFolders.push(path.dirname(await gateway.seedConversationFile(user, "inventory.txt", "Private count")));
    }
    await gateway.connectDevice("alice");
    gateway.script(call, "Gate count saved.", call, "Job count saved.",
      { tool: "session_history", id: "parent-list", args: { action: "list" } },
      { tool: "session_history", id: "job-read", args: { action: "read", session: "teamjob:orchard" } },
      { tool: "session_history", id: "main-read", args: { action: "read", session: "durable-main" } },
      "Route history checked.",
    );
    expect((await gateway.hook("dispatch", { "webhook-id": "gate" })).status).toBe(200);
    const read = async () => (await (await gateway.request("alice", hookParent)).json() as FeedWindow).items;
    await vi.waitFor(async () => expect(await read()).toMatchObject([{ text: "dispatch completed: Gate count saved." }]));
    expect(await ctx.runJobTick!({ ...tick, owner: undefined, team: true })).toMatchObject({ status: "done" });
    for (const request of [0, 2]) {
      const tools = gateway.offeredTools(request);
      expect(tools).toEqual(expect.arrayContaining(["read", "write", "edit", "bash", "codemode", "send_file"]));
      expect(tools.filter((name) => /^(device_|topics_|plan_|turn_plan$)/.test(name))).toEqual([]);
    }
    expect(uses.map(({ token, context }) => ({
      token, actor: context.actorKind, user: context.userId, owner: context.sessionOwnerId, requester: context.requesterId,
      deviceToken: context.run?.deviceTurnToken, run: context.sessionId,
    }))).toEqual([
      { token: "fixture-team", actor: "service", run: "webhook:dispatch:gate" },
      { token: "fixture-team", actor: "service", run: "job:orchard:1790000000000" },
    ]);
    for (const { context } of uses) {
      expect(context.conversationFiles?.hostPath).toEqual(expect.any(String));
      expect(personalFolders).not.toContain(context.conversationFiles?.hostPath);
    }
    expect((await gateway.hook("dispatch", { "webhook-id": "history" })).status).toBe(200);
    await vi.waitFor(async () => expect(await read()).toHaveLength(2));
    const results = gateway.requests.slice(4).flatMap(({ messages }) => messages.filter(({ role }) => role === "toolResult"));
    expect(results).toEqual(expect.arrayContaining([
      ["parent-list", expect.stringMatching(/^hook:dispatch .*Gate count saved\./)],
      ["job-read", "no such session: teamjob:orchard"],
      ["main-read", "no such session: durable-main"],
    ].map(([toolCallId, text]) => expect.objectContaining({
      toolCallId, content: [expect.objectContaining({ text })],
    }))));
  } finally {
    await gateway.close();
  }
});

it("allows admins to audit runs older than the latest 20 and keeps every private feed isolated", async () => {
  let ctx!: ExtensionContext;
  const gateway = await startDurableTestGateway({
    multiUser: true,
    startChannels(context) { ctx = context; },
    fixture: { extension: defineExtension({
      name: "orchard-audit",
      tools: [defineTool({
        name: "read_inventory", description: "Read the inventory.", parameters: { type: "object" },
        async execute() { return { output: [{ type: "text", text: "Two crates in reserve." }] }; },
      })],
    }) },
  });
  const runs = teamRuns;
  const parent = runs + "/feed?run=teamjob:orchard";
  try {
    gateway.script(
      { tool: "read_inventory", id: "inventory-audit" }, "Two crates counted.",
      ...Array.from({ length: 20 }, () => "Inventory current."),
    );
    await ctx.runJobTick!(teamTick);
    for (let i = 1; i <= 20; i++) {
      await ctx.runJobTick!({ ...teamTick, tickTime: teamTick.tickTime + i * 60_000 });
    }
    const list = await gateway.request("alice", runs);
    expect(list.status).toBe(200);
    expect(list.headers.get("Cache-Control")).toBe("no-store");
    const { parents } = await list.json();
    expect(parents).toMatchObject([{
      key: "teamjob:orchard", name: "Orchard inventory", kind: "job", lastActivityAt: expect.any(Number),
      children: expect.arrayContaining([{ key: "job:orchard:1790001200000", status: "completed", time: expect.any(Number) }]),
    }]);
    expect(parents[0].children).toHaveLength(20);
    expect(parents[0].children).not.toContainEqual(expect.objectContaining({ key: "job:orchard:1790000000000" }));
    const { items } = await (await gateway.request("alice", parent + "&limit=30")).json();
    expect(items).toHaveLength(21);
    expect(items[0]).toMatchObject({
      run: "job:orchard:1790000000000", text: "Orchard inventory completed: Two crates counted.",
    });

    const runQuery = "?run=" + encodeURIComponent(items[0].run);
    const child = runs + "/feed" + runQuery;
    const transcript = await gateway.request("alice", child);
    expect(transcript.status).toBe(200);
    expect(transcript.headers.get("Cache-Control")).toBe("no-store");
    const history: FeedWindow = await transcript.json();
    expect(history.items).toMatchObject([
      { role: "user", text: "Count the pear crates." },
      { role: "assistant", text: "Two crates counted.", toolCallCount: 1 },
    ]);
    const message = history.items[1]!.id;
    const detail = runs + "/messages/" + message + runQuery;
    const inspected = await gateway.request("alice", detail);
    expect(inspected.status).toBe(200);
    expect(inspected.headers.get("Cache-Control")).toBe("no-store");
    expect(await inspected.json()).toMatchObject({
      toolCalls: [{ name: "read_inventory", status: "done", result: { text: "Two crates in reserve." } }],
    });
    for (const route of [runs, parent, child, detail]) {
      const denied = await gateway.request("bob", route);
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({ error: "forbidden" });
    }
    for (const user of ["alice", "bob"] as const) {
      const main = await gateway.request(user, feed);
      expect(main.status).toBe(200);
      expect((await main.json() as FeedWindow).items).toEqual([]);
      expect(await (await gateway.request(user, "/api/agents/pilot/threads")).json()).toEqual([]);
      expect((await gateway.request(user, feed + "?thread=" + encodeURIComponent(items[0].run))).status).toBe(404);
      expect((await gateway.request(user, feed + "/messages/" + message)).status).toBe(404);
    }
    expect((await gateway.request("alice", runs + "/feed?run=durable-main")).status).toBe(404);
    const created = await gateway.request("alice", "/api/agents/pilot/threads", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    expect(created.status).toBe(201);
    const { id } = await created.json();
    expect((await gateway.request("alice", runs + "/feed?run=" + encodeURIComponent(id))).status).toBe(404);
  } finally {
    await gateway.close();
  }
}, 15_000);

it("keeps webhook identities distinct when a route name or delivery id contains a colon", async () => {
  const gateway = await webhookGateway({ extraYaml: `webhooks:
  "a:b":
    prompt: "Check the north plot"
  a:
    prompt: "Check the south plot"` });
  try {
    gateway.script("North plot checked.", "South plot checked.");
    expect((await gateway.hook("a:b", { "webhook-id": "c" })).status).toBe(200);
    expect((await gateway.hook("a", { "webhook-id": "b:c" })).status).toBe(200);
    await vi.waitFor(async () => {
      const { items }: FeedWindow = await (await gateway.request("local", feed)).json();
      expect(items.map((item) => item.role === "event" && item.kind === "background" && item.name).sort()).toEqual(["a", "a:b"]);
    });
    expect(gateway.callCount()).toBe(2);
  } finally {
    await gateway.close();
  }
});

it("dispatches webhooks through the legacy session with Durable mode off", async () => {
  const gateway = await webhookGateway({ enableDurableMode: false });
  try {
    const headers = { "x-github-delivery": "legacy-retry" };
    const first = await gateway.hook("dispatch", headers);
    const second = await gateway.hook("dispatch", headers);
    expect([first.status, second.status]).toEqual([200, 200]);
    const [firstAck, secondAck] = await Promise.all([first.json(), second.json()]);
    expect(firstAck.requestId).not.toBe(secondAck.requestId);
    for (const { requestId } of [firstAck, secondAck]) {
      expect(requestId).toMatch(WEBHOOK_ACK_UUID);
      await vi.waitFor(async () => {
        expect(await gateway.history("local", "?sessionKey=" + encodeURIComponent("webhook:pilot:dispatch:" + requestId)))
          .toMatchObject({ messages: expect.arrayContaining([expect.objectContaining({ role: "assistant", content: "Legacy webhook answer." })]) });
      });
    }
    expect(gateway.callCount()).toBe(0);
  } finally {
    await gateway.close();
  }
});

it("keeps a tick's transcript and tools private while the owner sees one live digest and can still read threads", async () => {
  let ctx!: ExtensionContext;
  const entered = latch();
  const finish = latch();
  const gateway = await startDurableTestGateway({
    multiUser: true, extraYaml: "toolDeferral: { enabled: false }",
    additionalAgents: [{ id: "grove", model: { provider: "faux", model: "fixture" } }],
    startChannels(context) { ctx = context; },
    async fixtureExtensions() {
      const { deviceToolsExtension } = await import("../relay/device-extension.js");
      const { sessionHistoryExtension } = await import("../session-history/index.js");
      return [deviceToolsExtension, sessionHistoryExtension];
    },
  });
  try {
    await gateway.connectDevice("alice");
    gateway.script(
      { tool: "plan_update", id: "set-plan", args: { goals: ["Pack pears"], nextSteps: ["Find boxes"] } },
      "The plan is saved.",
      "Private thread reply.",
      { tool: "bash", id: "count-crates", args: { command: "echo orchard-child-output" } },
      async () => {
        entered.release();
        await finish.promise;
        return "Private tick digest answer.";
      },
      [
        { tool: "plan_get", id: "read-plan" },
        { tool: "session_history", id: "read-main-events", args: { action: "read" } },
        { tool: "session_history", id: "search-main-events", args: { action: "search", query: "Private tick digest answer." } },
      ],
      "The plan is intact.",
      [
        { tool: "session_history", id: "read-child", args: { action: "read", session: "job:orchard:1790000000000" } },
        { tool: "session_history", id: "search-child", args: { action: "search", query: "orchard-child-output" } },
      ],
      "No private runs in Bob's history.",
    );
    expect((await gateway.send("alice", "Plan the pear packing.", { clientSendId: "alice-plan" })).status).toBe(202);
    const created = await gateway.request("alice", "/api/agents/pilot/threads", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Apple notes" }),
    });
    expect(created.status).toBe(201);
    const { id: thread } = await created.json();
    expect((await gateway.send("alice", "A private thread note.", { sessionId: "thread:" + thread, clientSendId: "apple-note" })).status).toBe(202);
    const observer = await gateway.socket("alice");
    observer.send({ type: "subscribeFeed", agentId: "pilot" });
    observer.send({ type: "subscribe", agentId: "pilot", sessionKey: "main" });
    await vi.waitFor(() => expect(observer.events.some(({ type }) => type === "feed_snapshot")).toBe(true));
    observer.events.length = 0;
    const running = ctx.runJobTick!({ ...tick, owner: gateway.accountId("alice") });
    await entered.promise;
    const runQuery = "?run=" + encodeURIComponent("job:orchard:1790000000000");
    const activeRun = await gateway.request("alice", feed + runQuery);
    expect(activeRun.status).toBe(200);
    expect((await activeRun.json()).run.status).toBeUndefined();
    await observer.flush();
    expect(observer.events).toEqual([]);
    expect(gateway.offeredTools(0)).toContain("device_read");
    expect(gateway.offeredTools(3).filter((name) => name.startsWith("device_") || name.startsWith("plan_") || name === "topics_get")).toEqual([]);
    expect(JSON.stringify(gateway.requests[3]?.messages)).toContain("Find boxes");
    finish.release();
    await running;
    await vi.waitFor(() => {
      const updates = observer.events.filter((event) => event.type === "feed_delta");
      expect(updates).toMatchObject([{ upsert: [{ surface: "job", text: "Private tick digest answer." }], live: null }]);
    });
    expect(observer.events.filter(({ type }) => type !== "feed_delta")).toEqual([]);
    await expect(ctx.runJobTick!({ ...tick, owner: gateway.accountId("bob") })).rejects.toThrow("belongs to another owner");

    const get = async (user: "alice" | "bob", route: string) => (await gateway.request(user, route)).json();
    const aliceFeed: FeedWindow = await get("alice", feed);
    const runWindow = await get("alice", feed + runQuery);
    expect(runWindow).toMatchObject({
      run: { name: "Orchard inventory", surface: "job", startedAt: expect.any(Number), status: "done" },
      items: [{ role: "user", text: tick.prompt }, { role: "assistant", text: "Private tick digest answer." }],
      hasBefore: false, hasAfter: false, live: null,
    });
    const message = feed + "/messages/" + runWindow.items[1].id;
    expect(await get("alice", message + runQuery)).toMatchObject({
      text: "Private tick digest answer.", toolCalls: [{ id: "count-crates", result: { text: expect.stringContaining("orchard-child-output") } }],
    });
    expect(await get("alice", feed.replace("/pilot/", "/grove/"))).toMatchObject({ items: [] });
    for (const path of [feed, message]) {
      expect((await gateway.request("alice", path.replace("/pilot/", "/grove/") + runQuery)).status).toBe(404);
      expect((await gateway.request("bob", path + runQuery)).status).toBe(404);
      expect((await gateway.request("alice", path + "?run=unknown")).status).toBe(404);
    }
    expect(await get("alice", feed + "/search?q=Private%20tick%20digest")).toEqual({ hits: [] });
    expect(JSON.stringify(aliceFeed)).not.toMatch(/Count the pear crates|orchard-child-output/);
    expect(await get("bob", feed)).toMatchObject({ items: [] });
    expect(await get("alice", feed + "/search?q=orchard-child-output")).toEqual({ hits: [] });
    expect(await get("bob", feed + "/search?q=Private%20tick%20digest")).toEqual({ hits: [] });
    expect(JSON.stringify(await gateway.history("alice", "?view=full"))).not.toMatch(/Count the pear crates|orchard-child-output/);
    expect(JSON.stringify(await gateway.history("bob", "?view=full"))).not.toContain("Private tick digest answer.");
    expect(await get("alice", feed + "?thread=" + thread)).toMatchObject({ items: [{ text: "A private thread note." }, { text: "Private thread reply." }] });
    expect((await gateway.request("bob", feed + "?thread=" + thread)).status).toBe(404);

    expect((await gateway.send("alice", "Is the plan still in place?", { clientSendId: "read-plan" })).status).toBe(202);
    const plan = gateway.requests.at(-1)?.messages.find((message) => message.role === "toolResult" && message.toolCallId === "read-plan");
    expect(JSON.stringify(plan)).toContain("Find boxes");
    const history = gateway.requests.at(-1)?.messages.filter((message) => message.role === "toolResult" &&
      ["read-main-events", "search-main-events"].includes(message.toolCallId));
    expect(history).toHaveLength(2);
    expect(JSON.stringify(history)).toContain("no matches");
    expect(JSON.stringify(history)).not.toContain("Private tick digest answer.");
    expect((await gateway.send("bob", "Read my session history.", { clientSendId: "read-background" })).status).toBe(202);
    const results = gateway.requests.at(-1)?.messages.filter((message) => message.role === "toolResult");
    expect(JSON.stringify(results)).toContain("no such session: job:orchard:1790000000000");
    expect(JSON.stringify(results)).toContain("no matches");
    expect(JSON.stringify(results)).not.toContain("Private tick digest answer.");
  } finally {
    finish.release();
    await gateway.close();
  }
}, 20_000);

it("builds a Faux compaction request that indexes and clips both kinds of digest", async () => {
  let ctx!: ExtensionContext;
  const gateway = await webhookGateway({
    startChannels(context) { ctx = context; },
    extraYaml: `toolDeferral: { enabled: false }
webhooks:
  dispatch:
    prompt: "Hook URL=$WEBHOOK_ORIGIN_URL Headers=$WEBHOOK_HEADERS Body=$WEBHOOK_PAYLOAD"`,
    async fixtureExtensions() {
      return [(await import("../session-history/index.js")).sessionHistoryExtension];
    },
  });
  const read = async () => (await (await gateway.request("local", feed)).json() as FeedWindow).items;
  try {
    const question = "Q".repeat(260);
    gateway.script(
      { content: "Orchard notes opened.", usage: { input: 180 } },
      "J".repeat(600),
      "W".repeat(600),
      { content: "Packed the crates. " + "orchard ".repeat(690), usage: { input: 5_250 } },
      { content: "The orchard summary is ready.", usage: { input: 300 } },
    );
    expect((await gateway.send("local", question, { clientSendId: "cut-first" })).status).toBe(202);
    await ctx.runJobTick!(tick);
    expect((await gateway.hook("dispatch", { "webhook-id": "cut-hook" })).status).toBe(200);
    await vi.waitFor(async () => expect(await read()).toHaveLength(4));
    const [user, , job, webhook] = await read();
    expect((await gateway.send("local", "Pack the crates.", { clientSendId: "cut-pack" })).status).toBe(202);
    expect((await gateway.send("local", "Summarize the orchard.", { clientSendId: "cut-summary" })).status).toBe(202);
    expect((await read()).some(({ role }) => role === "seam")).toBe(true);
    const message = gateway.requests[4]?.messages[1];
    const text = message?.role === "user" && Array.isArray(message.content) && message.content[0]?.type === "text"
      ? message.content[0].text : "";
    expect(text).toMatch(/Older requests\n/);
    const index = text.split("Older requests\n")[1]?.split("\n");
    expect(index).toContainEqual(expect.stringMatching(new RegExp(
      "^[^\\[]*· dispatch · webhook · dispatch completed: W{80}$",
    )));
    expect(index).toContainEqual(expect.stringMatching(new RegExp(
      "^[^\\[]*· Orchard inventory · job · Orchard inventory completed: J{71}$",
    )));
    expect(index).toContainEqual(expect.stringMatching(new RegExp("\\[" + user?.id + "\\].* · web · Q{200}$")));
    expect(text).not.toContain(webhook!.id);
    expect(text).not.toContain(job!.id);
    const ids = [...text.matchAll(/\[([^\]]+)\]/g)].map(([, id]) => id!);
    expect(ids).toContain(user!.id);
    gateway.script(
      ids.map((id) => ({ tool: "session_history", id: "lookup-" + id, args: { action: "read", around: id } })),
      "Lookups done.",
    );
    expect((await gateway.send("local", "Open every listed request.", { clientSendId: "lookup-all" })).status).toBe(202);
    const results = gateway.requests.at(-1)?.messages.filter((m) => m.role === "toolResult" && m.toolCallId.startsWith("lookup-"));
    expect(results).toHaveLength(ids.length);
    for (const id of ids) {
      const result = results?.find((m) => m.role === "toolResult" && m.toolCallId === "lookup-" + id);
      expect(result).toMatchObject({ isError: false });
      expect(JSON.stringify(result)).toContain("[" + id + "]");
      expect(JSON.stringify(result)).not.toContain("no message");
    }
  } finally {
    await gateway.close();
  }
});

it("keeps a short older request ahead of a digest when a newer request cannot fit the index", async () => {
  let ctx!: ExtensionContext;
  const gateway = await startDurableTestGateway({ startChannels(context) { ctx = context; } });
  try {
    const shortRequest = "Send the north orchard inventory to Morgan.";
    const longRequests = Array.from({ length: 70 }, (_, index) =>
      `Inventory revision ${index + 1}: ` + "crates ".repeat(32));
    const lastRevision = "Final inventory revision: " + "crates ".repeat(13);
    gateway.script(
      { content: "Morgan can review it.", usage: { input: 180 } },
      "Inventory ready.",
      ...longRequests.map(() => ({ content: "Revision saved.", usage: { input: 180 } })),
      { content: "Final revision saved.", usage: { input: 180 } },
      { content: "Packed the crates. " + "orchard ".repeat(690), usage: { input: 5_250 } },
      { content: "Summary ready.", usage: { input: 300 } },
    );
    expect((await gateway.send("local", shortRequest, { clientSendId: "short-inventory" })).status).toBe(202);
    expect(await ctx.runJobTick!(tick)).toMatchObject({ status: "done" });
    for (const [index, message] of longRequests.entries()) {
      expect((await gateway.send("local", message, { clientSendId: "revision-" + index })).status).toBe(202);
    }
    expect((await gateway.send("local", lastRevision, { clientSendId: "last-revision" })).status).toBe(202);
    expect((await gateway.send("local", "Pack the crates.", { clientSendId: "pack" })).status).toBe(202);
    expect((await gateway.send("local", "Summarize the orchard.", { clientSendId: "summarize" })).status).toBe(202);

    const modelInput = JSON.stringify(gateway.requests.at(-1)?.messages);
    expect(modelInput).toContain("Older requests");
    expect(modelInput).not.toContain("Inventory revision 1:");
    expect(modelInput).toContain(" · web · " + shortRequest);
    expect(modelInput).not.toContain(" · job · Orchard inventory completed:");
  } finally {
    await gateway.close();
  }
}, 20_000);

it("writes a failure digest, then a digest carrying the rewrite of a rejected reply", async () => {
  let ctx!: ExtensionContext;
  const gateway = await startDurableTestGateway({
    extraYaml: "retryMaxAttempts: 1",
    reviewer: { begin() {}, end() {}, review: () => ({ ok: false, rewriteHint: "Use a shorter result." }) },
    startChannels(context) { ctx = context; },
  });
  try {
    gateway.script({ errorMessage: "Fixture provider unavailable" });
    await expect(ctx.runJobTick!(tick)).rejects.toThrow();
    gateway.script("First rejected draft.", "Second rejected draft.");
    await expect(ctx.runJobTick!({ ...tick, tickTime: tick.tickTime + 1 })).resolves.toMatchObject({ status: "done" });
    const { items }: FeedWindow = await (await gateway.request("local", feed)).json();
    expect(items).toMatchObject([
      { role: "event", kind: "background", status: "unanswered", text: "" },
      { role: "event", kind: "background", status: "done", text: "Second rejected draft." },
    ]);
  } finally {
    await gateway.close();
  }
});

it("does not start a tick that is stopped while configuring the child", async () => {
  let ctx!: ExtensionContext;
  const entered = latch();
  const finish = latch();
  const controller = new AbortController();
  const gateway = await startDurableTestGateway({
    startChannels(context) { ctx = context; },
    fixtureExtensions: [{
      id: "fixture-delayed-prompt", displayName: "Delayed prompt", description: "",
      routePrefixes: [], dependencies: [], configSchema: z.object({}),
      validateConfig: () => ({ valid: true, errors: [] }), registerRoutes() {},
      async start() {}, async stop() {}, capabilities: () => [],
      async getSystemPromptContributions(_agent, hook) {
        if (hook?.run?.background) {
          entered.release();
          await finish.promise;
        }
        return "Fixture prompt.";
      },
    }],
  });
  try {
    const onAdmitted = vi.fn();
    const result = ctx.runJobTick!({ ...tick, signal: controller.signal, onAdmitted });
    await entered.promise;
    controller.abort(new Error("Fixture timeout before input"));
    finish.release();
    await expect(result).rejects.toThrow("Fixture timeout before input");
    expect(onAdmitted.mock.calls).toEqual([["job:orchard:1790000000000"]]);
    const window: FeedWindow = await (await gateway.request("local", feed)).json();
    expect(window.items).toEqual([]);
    expect(gateway.callCount()).toBe(0);
  } finally {
    finish.release();
    await gateway.close();
  }
});

it("repairs a webhook digest on delivery replay when the child already settled", async () => {
  const failedWrite = latch();
  let interrupt = true;
  const gateway = await webhookGateway({
    afterChildSettlement() {
      if (!interrupt) return;
      interrupt = false;
      failedWrite.release();
      throw new Error("Fixture stopped before webhook digest");
    },
  });
  try {
    gateway.script("One webhook reaction.");
    const headers = { "webhook-id": "retry-digest" };
    expect((await gateway.hook("dispatch", headers)).status).toBe(200);
    await failedWrite.promise;
    const read = async () => (await (await gateway.request("local", feed)).json() as FeedWindow).items;
    expect(await read()).toEqual([]);
    expect((await gateway.hook("dispatch", headers)).status).toBe(200);
    await vi.waitFor(async () => expect(await read()).toMatchObject([
      { role: "event", kind: "background", surface: "webhook", text: "One webhook reaction." },
    ]));
    expect(gateway.callCount()).toBe(1);
  } finally {
    await gateway.close();
  }
});

it.each([true, false])("resumes a first webhook keeper pass exactly once (digest interrupted: %s)", async (interruptDigest) => {
  const settled = latch();
  let interrupt = interruptDigest;
  const onBatch = vi.fn();
  const idleMs = 350;
  const gateway = await webhookGateway({
    keeper: { idleMs, onBatch },
    afterChildSettlement() {
      settled.release();
      if (!interrupt) return;
      interrupt = false;
      throw new Error("Fixture stopped before webhook digest");
    },
  });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue(
    '{"topics":[{"kind":"open","title":"Orchard follow-up","note":"Check the label."}]}',
  );
  const read = async () => (await (await gateway.request("local", feed)).json() as FeedWindow).items;
  try {
    gateway.script("One label needs checking.");
    const headers = { "webhook-id": "first-delivery" };
    expect((await gateway.hook("dispatch", headers, "Inventory report received.")).status).toBe(200);
    await settled.promise;
    if (interruptDigest) expect(await read()).toEqual([]);
    else await vi.waitFor(async () => expect(await read()).toHaveLength(1));
    expect(complete).not.toHaveBeenCalled();
    await gateway.restart();
    await vi.waitFor(() => expect(onBatch.mock.calls).toEqual([["committed"]]));
    await vi.waitFor(async () => expect(await read()).toMatchObject([{ text: "One label needs checking." }]));
    expect((await gateway.hook("dispatch", headers, "Inventory report received.")).status).toBe(200);
    await gateway.restart();
    await new Promise((resolve) => setTimeout(resolve, idleMs + 80));
    expect(complete).toHaveBeenCalledTimes(1);
    expect(gateway.callCount()).toBe(1);
    expect(await (await gateway.request("local", "/api/agents/pilot/memory")).json()).toMatchObject({
      topics: [{ id: "t_1", title: "Orchard follow-up" }],
    });
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("fits the handoff to a small model while preserving the latest Main request", async () => {
  let ctx!: ExtensionContext;
  const gateway = await startDurableTestGateway({
    fauxLimits: { contextWindow: 2_500, maxTokens: 300 },
    startChannels(context) { ctx = context; },
  });
  try {
    let seed = "";
    gateway.script(
      { content: "Main recorded the marker. " + "archive ".repeat(575), usage: { input: 35 } },
      () => {
        seed = JSON.stringify(gateway.requests.at(-1)?.messages.find((message) =>
          message.role === "user" && JSON.stringify(message.content).includes("Recent messages"),
        )?.content ?? "");
        return seed.length < 1_800 && seed.includes("SUNRISE-ORCHARD") ? "Recent Main context received." : "Handoff exceeded provider budget.";
      },
    );
    expect((await gateway.send("local", "Keep SUNRISE-ORCHARD for the next inventory.", { clientSendId: "small-model-seed" })).status).toBe(202);
    expect(await ctx.runJobTick!(tick)).toMatchObject({ status: "done", result: { payloads: [{ text: "Recent Main context received." }] } });
    expect(seed).toContain("SUNRISE-ORCHARD");
    expect(seed.length).toBeLessThan(1_800);
  } finally {
    await gateway.close();
  }
});

it("drops a loop from a settled job without another Main turn", async () => {
  let ctx!: ExtensionContext;
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({
    keeper: { idleMs: 60_000, turns: 1, onBatch },
    startChannels(context) { ctx = context; },
  });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete")
    .mockResolvedValueOnce('{"topics":[{"kind":"open","title":"Pear count","note":"Inventory is pending."}]}')
    .mockResolvedValueOnce('{"topics":[{"id":"t_1","note":"Inventory completed.","dropped":true}]}');
  try {
    gateway.script("Main opened the pear records.", "Three crates accounted for.");
    expect((await gateway.send("local", "Open the pear records.", { clientSendId: "keeper-main" })).status).toBe(202);
    await vi.waitFor(() => expect(onBatch.mock.calls).toEqual([["committed"]]));
    expect(await ctx.runJobTick!(tick)).toMatchObject({ status: "done" });
    await vi.waitFor(() => expect(onBatch.mock.calls).toEqual([["committed"], ["committed"]]));
    expect(complete).toHaveBeenCalledTimes(2);
    const batch = JSON.parse(complete.mock.calls[1]![0].prompt);
    expect(batch.messages).toMatchObject([
      { role: "user", text: "Count the pear crates.", source: expect.any(Number), sourceName: "Orchard inventory" },
      { role: "assistant", text: "Three crates accounted for.", source: expect.any(Number), sourceName: "Orchard inventory" },
    ]);
    expect(batch.messages[0].source).toBe(batch.messages[1].source);
    const memory = await gateway.request("local", "/api/agents/pilot/memory");
    expect(await memory.json()).toMatchObject({ topics: [] });
  } finally {
    complete.mockRestore();
    await gateway.close();
  }
});

it("packs Main with two deliveries of the same webhook and keeps only readable refs", async () => {
  const onBatch = vi.fn();
  const gateway = await webhookGateway({
    keeper: { idleMs: 60_000, turns: 3, onBatch },
    // Keep the memory tool results together in the final model request.
    fauxLimits: { contextWindow: 16_000 },
    extraYaml: 'toolDeferral: { enabled: false }\nwebhooks:\n  dispatch:\n    prompt: "Body=$WEBHOOK_PAYLOAD"',
    async fixtureExtensions() { return [(await import("../session-history/index.js")).sessionHistoryExtension]; },
    fixture: { extension: defineExtension({
      name: "orchard-fixture",
      tools: [defineTool({
        name: "read_count", description: "Read the recorded count status.", parameters: { type: "object" },
        async execute(args) {
          return { output: [{ type: "text", text: z.object({ status: z.string() }).parse(args).status }] };
        },
      })],
    }) },
  });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue('{"topics":[]}');
  const read = async () => (await (await gateway.request("local", feed)).json() as FeedWindow).items;
  const send = async (id: string, text: string) => {
    expect((await gateway.send("local", text, { clientSendId: id })).status).toBe(202);
    return (await read()).find((item) => item.text === text)!.id;
  };
  try {
    gateway.script("We'll pick a gate.", "We'll check the shelf count.", "The seeds are ready for later.", "The loading route is clear.",
      { tool: "read_count", id: "lookup-a", args: { status: "North count: Done." } }, "North checked.",
      { tool: "read_count", id: "lookup-b", args: { status: "South count: pending." } }, "South checked.",
    );
    const gate = await send("gate", "Choose a gate for deliveries.");
    const count = await send("count", "Track the shelf count.");
    complete.mockResolvedValueOnce(JSON.stringify({ topics: [
      { kind: "open", title: "Delivery gate", note: "Waiting for a route.", refs: [gate] },
      { kind: "open", title: "Shelf count", note: "North is pending.", refs: [count] },
    ] }));
    await send("seeds", "Set the seeds aside.");
    await vi.waitFor(() => expect(onBatch.mock.calls).toEqual([["committed"]]));
    const route = await send("route", "The south gate is clear for loading.");
    complete.mockImplementationOnce(async ({ prompt }) => {
      const { messages }: { messages: { id: string; source?: number }[] } = JSON.parse(prompt);
      const refs = [...messages.filter(({ source }) => source !== undefined).map(({ id }) => id), count, route];
      return JSON.stringify({ topics: [
        { id: "t_1", resolved: true, note: "Use the south gate.", refs },
        { id: "t_2", dropped: true, note: "North marked Done." },
        { kind: "open", title: "South count", note: "Waiting for the south count.", refs },
      ], drift: [{ note: "Changed loading route.", refs }] });
    });

    for (const [id, text, answer] of [["north", "North marked Done.", "North checked."], ["south", "South is pending.", "South checked."]] as const) {
      expect((await gateway.hook("dispatch", { "webhook-id": id }, text)).status).toBe(200);
      await vi.waitFor(async () => expect(await read()).toContainEqual(expect.objectContaining({ text: "" + answer })));
    }
    await vi.waitFor(() => expect(onBatch.mock.calls).toEqual([["committed"], ["committed"]]));
    const batch = JSON.parse(complete.mock.calls[1]![0].prompt);
    expect(batch.messages).toMatchObject([
      { id: route, text: "The south gate is clear for loading." }, { text: "The loading route is clear." },
      { text: "Body=North marked Done.", sourceName: "dispatch" }, { text: "North checked.", sourceName: "dispatch" },
      { text: "Body=South is pending.", sourceName: "dispatch" }, { text: "South checked.", sourceName: "dispatch" },
    ]);
    const north = batch.messages[2].source;
    const south = batch.messages[4].source;
    expect(north).not.toBe(south);
    expect(batch.toolResults).toEqual([
      { name: "read_count", text: "North count: Done.", source: north, sourceName: "dispatch" },
      { name: "read_count", text: "South count: pending.", source: south, sourceName: "dispatch" },
    ]);

    gateway.script({ tool: "topics_get", id: "topics" }, { tool: "plan_get", id: "plan" },
      { tool: "session_history", id: "reference", args: { action: "read", around: route } }, "Read stored memory.");
    await send("read", "Read the stored memory.");
    const readTool = (id: string) => {
      const message = gateway.requests.at(-1)?.messages.find((item) => item.role === "toolResult" && item.toolCallId === id);
      const output = message?.role === "toolResult" ? message.content[0] : undefined;
      if (output?.type !== "text") throw new Error(`Missing result for ${id}`);
      return output.text;
    };
    expect(JSON.parse(readTool("topics"))).toMatchObject({ topics: [
      { kind: "open", title: "South count", refs: [route] },
      { kind: "decision", title: "Delivery gate", refs: [gate, route] },
    ] });
    expect(JSON.parse(readTool("plan")).drift).toMatchObject([{ note: "Changed loading route.", refs: [route] }]);
    expect(readTool("reference")).toContain(`[${route}]`);
    expect(readTool("reference")).toContain("The south gate is clear for loading.");
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("handles two groups of five small webhook settlements in two completions", async () => {
  const onBatch = vi.fn();
  const gateway = await webhookGateway({ keeper: { onBatch } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue('{"topics":[]}');
  const read = async () => (await (await gateway.request("local", feed)).json() as FeedWindow).items;
  try {
    const batches = [
      ["North", "South", "East", "West", "Center"],
      ["Pears", "Plums", "Apples", "Peaches", "Cherries"],
    ];
    gateway.script(...batches.flat().map((label) => `${label} checked.`));
    for (const [index, labels] of batches.entries()) {
      for (const label of labels) {
        expect((await gateway.hook("dispatch", { "webhook-id": label }, `${label} check`)).status).toBe(200);
        await vi.waitFor(async () => expect(await read()).toContainEqual(expect.objectContaining({ text: `${label} checked.` })));
      }
      await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(index + 1));
      const { messages }: { messages: { role: string; text: string; source: number }[] } = JSON.parse(complete.mock.calls[index]![0].prompt);
      expect(messages.filter(({ role }) => role === "assistant").map(({ text }) => text)).toEqual(labels.map((label) => `${label} checked.`));
      expect(new Set(messages.map(({ source }) => source)).size).toBe(5);
    }
    expect(complete).toHaveBeenCalledTimes(2);
    expect(onBatch.mock.calls).toEqual([["committed"], ["committed"]]);
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("skips a short child and processes a failed child's synthetic tool result without replaying the failure note", async () => {
  let ctx!: ExtensionContext;
  const onBatch = vi.fn();
  const idleMs = 170;
  const afterChildSettlement = vi.fn();
  const gateway = await startDurableTestGateway({
    extraYaml: "retryMaxAttempts: 1", keeper: { turns: 3, idleMs, onBatch }, afterChildSettlement,
    startChannels(context) { ctx = context; },
  });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue(
    '{"topics":[{"kind":"decision","title":"North slot","note":"Use the north slot."}]}',
  );
  const { DurableFeed } = await import("../durable/feed.js");
  const realBatches = DurableFeed.prototype.memoryBatches;
  // A real projected result normally comes with both input and assistant rows.
  const batches = vi.spyOn(DurableFeed.prototype, "memoryBatches").mockImplementation(async function* (
    this: InstanceType<typeof DurableFeed>, conversation, min, max, budget, label,
  ) {
    if (label?.sourceName === "Interrupted inventory") {
      yield {
        messages: [{ id: "m_900001", role: "user", text: "Choose a slot.", ...label }],
        toolResults: [{ name: "choose_slot", text: "North slot reserved.", ...label }],
        through: max,
      };
      return;
    }
    yield* realBatches.call(this, conversation, min, max, budget, label);
  });
  try {
    gateway.script({ errorMessage: "First fixture failure" }, { errorMessage: "Second fixture failure" }, "Three crates checked.");
    await expect(ctx.runJobTick!({ ...tick, jobId: "short", jobName: "Short inventory", prompt: "Missing counts." })).rejects.toThrow();
    const failed = { ...tick, jobId: "interrupted", jobName: "Interrupted inventory" };
    await expect(ctx.runJobTick!(failed)).rejects.toThrow();
    expect(await ctx.runJobTick!(tick)).toMatchObject({ status: "done" });
    await vi.waitFor(() => expect(onBatch.mock.calls).toEqual([["committed"]]));
    const batch = JSON.parse(complete.mock.calls[0]![0].prompt);
    expect(batch.messages).toMatchObject([
      { text: "Choose a slot.", sourceName: "Interrupted inventory" },
      { text: "Count the pear crates.", sourceName: "Orchard inventory" },
      { text: "Three crates checked.", sourceName: "Orchard inventory" },
    ]);
    expect(batch.toolResults).toMatchObject([
      { name: "choose_slot", text: "North slot reserved.", source: batch.messages[0].source, sourceName: "Interrupted inventory" },
    ]);
    expect(await (await gateway.request("local", "/api/agents/pilot/memory")).json()).toMatchObject({
      topics: [{ kind: "decision", title: "North slot" }],
    });
    await expect(ctx.runJobTick!(failed)).rejects.toThrow();
    expect(afterChildSettlement).toHaveBeenCalledTimes(4);
    await new Promise((resolve) => setTimeout(resolve, idleMs + 70));
    expect(complete).toHaveBeenCalledTimes(1);
    expect(gateway.callCount()).toBe(3);
  } finally {
    await gateway.close();
    batches.mockRestore();
    complete.mockRestore();
  }
}, 20_000);

it.each([
  { label: "usual", jobName: "Orchard inventory", sourceName: "Orchard inventory" },
  { label: "multibyte", jobName: "Orchard " + "🧺".repeat(80), sourceName: expect.stringMatching(/^Orchard 🧺+$/u) },
])("keeps a settled job's two messages with a small maintenance context and a $label label", async ({ jobName, sourceName }) => {
  let ctx!: ExtensionContext;
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({
    fauxLimits: { contextWindow: 2_500, maxTokens: 300 },
    keeper: { turns: 1, onBatch },
    startChannels(context) { ctx = context; },
  });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue('{"topics":[]}');
  try {
    gateway.script("Three pear crates.");
    expect(await ctx.runJobTick!({ ...tick, jobName })).toMatchObject({ status: "done" });
    await vi.waitFor(() => expect(onBatch.mock.calls).toEqual([["committed"]]));
    const { messages } = JSON.parse(complete.mock.calls[0]![0].prompt);
    expect(messages).toMatchObject([
      { role: "user", text: "Count the pear crates.", sourceName },
      { role: "assistant", text: "Three pear crates.", sourceName },
    ]);
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

describe("team digests pulled by an active user's keeper (ALG-944)", () => {
  const OPEN = '{"topics":[{"kind":"open","title":"Pear count","note":"Inventory is pending."}]}';
  const DROP = '{"topics":[{"id":"t_1","note":"Inventory completed.","dropped":true}],"drift":[]}';
  const userCalls = (complete: { mock: { calls: unknown[][] } }) =>
    complete.mock.calls.map(([call]) => call as { sessionId: string; prompt: string }).filter(({ sessionId }) => sessionId.includes(":memory:user:"));

  async function setup(onTeamOutcomes: string, keeper: { idleMs: number; turns: number } = { idleMs: 60_000, turns: 1 }) {
    let ctx!: ExtensionContext;
    const onBatch = vi.fn();
    const onTick = vi.fn();
    const gateway = await startDurableTestGateway({
      multiUser: true, keeper: { ...keeper, onBatch, onTick }, startChannels(context) { ctx = context; },
    });
    const { MaintenanceCompletion } = await import("../maintenance/completion.js");
    const complete = vi.spyOn(MaintenanceCompletion, "complete").mockImplementation(async ({ prompt }) => {
      if (prompt.includes("recentTeamOutcomes")) return onTeamOutcomes;
      return prompt.includes("Watch the") ? OPEN : '{"topics":[],"drift":[]}';
    });
    return { gateway, complete, onBatch, onTick, run: (input: JobTickInput) => ctx.runJobTick!(input) };
  }

  it("lets an admin's open loop close from a team digest and never feeds a non-admin", async () => {
    const { gateway, complete, onBatch, run } = await setup(DROP);
    try {
      gateway.script("Noted the sync.", "Noted the other sync.", "Three crates.", "Nothing yet.", "Still nothing.");
      await gateway.send("alice", "Watch the nightly sync.", { clientSendId: "a1" });
      await gateway.send("bob", "Watch the nightly sync too.", { clientSendId: "b1" });
      await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(2));
      await run(teamTick);
      await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(3));
      expect(userCalls(complete)).toHaveLength(2);

      await gateway.send("bob", "Bob asks for news?", { clientSendId: "b2" });
      await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(4));
      await gateway.send("alice", "Any news?", { clientSendId: "a2" });
      await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(5));

      const withOutcomes = userCalls(complete).filter(({ prompt }) => prompt.includes("recentTeamOutcomes"));
      expect(withOutcomes).toHaveLength(1);
      expect(JSON.parse(withOutcomes[0]!.prompt).recentTeamOutcomes).toEqual([
        { sourceName: "Orchard inventory", text: "Orchard inventory completed: Three crates.", at: expect.any(Number) },
      ]);
      expect(await (await gateway.request("alice", "/api/agents/pilot/memory")).json()).toMatchObject({ topics: [] });
      expect(await (await gateway.request("bob", "/api/agents/pilot/memory")).json()).toMatchObject({ topics: [{ title: "Pear count" }] });
      expect(JSON.stringify(userCalls(complete).filter(({ prompt }) => prompt.includes("Bob asks for news?")).map(({ prompt }) => prompt)))
        .not.toContain("Three crates");
    } finally {
      complete.mockRestore();
      await gateway.close();
    }
  });

  it("stops feeding digests once the admin role is removed", async () => {
    const { gateway, complete, onBatch, run } = await setup(DROP);
    try {
      gateway.script("Noted the sync.", "Three crates.", "Nothing yet.");
      await gateway.send("alice", "Watch the nightly sync.", { clientSendId: "a1" });
      await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(1));
      await run(teamTick);
      await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(2));
      const { getMultiUserRuntime } = await import("@mage/extension-multi-user");
      getMultiUserRuntime()!.db.prepare("UPDATE user SET role = 'user' WHERE email = ?").run("alice@example.test");
      await gateway.send("alice", "Any news?", { clientSendId: "a2" });
      await vi.waitFor(() => expect(userCalls(complete).some(({ prompt }) => prompt.includes("Any news?"))).toBe(true));
      expect(userCalls(complete).filter(({ prompt }) => prompt.includes("recentTeamOutcomes"))).toHaveLength(0);
    } finally {
      complete.mockRestore();
      await gateway.close();
    }
  });

  it.each([
    { name: "a superadmin", fed: true, change: "UPDATE user SET role = 'superadmin'" },
    { name: "an unbanned approved=false admin", fed: true, change: "UPDATE user SET role = 'admin', approved = 0" },
    { name: "an ordinary user", fed: false, change: "UPDATE user SET role = 'user'" },
    { name: "a banned superadmin", fed: false, change: "UPDATE user SET banned = 1" },
    { name: "an admin without agent access", fed: false, change: "UPDATE user SET role = 'admin'", privateAgent: true },
    { name: "a superadmin once multi-user is unavailable", fed: false, stopMultiUser: true },
  ])("feeds a digest to a queued tick of $name: $fed", async ({ fed, change, privateAgent, stopMultiUser }) => {
    const { gateway, complete, onBatch, run } = await setup(DROP, { idleMs: 700, turns: 2 });
    try {
      gateway.script("Noted the sync.", "Three crates.", "Nothing yet.");
      await gateway.send("alice", "Watch the nightly sync.", { clientSendId: "a1" });
      await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(1));
      await run(teamTick);
      await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(2));
      const before = userCalls(complete).length;
      await gateway.send("alice", "Any news?", { clientSendId: "a2" });
      // alice's keeper tick is queued (idle delay); change her standing before it runs
      if (privateAgent) {
        const hidden = await gateway.request("alice", "/api/admin/forks/pilot/visibility", {
          method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ public: false }),
        });
        expect(hidden.status).toBe(200);
      }
      const multiUser = await import("@mage/extension-multi-user");
      if (change) multiUser.getMultiUserRuntime()!.db.prepare(change + " WHERE email = ?").run("alice@example.test");
      if (stopMultiUser) await multiUser.multiUserExtension.stop();
      await vi.waitFor(() => expect(userCalls(complete).length).toBeGreaterThan(before), { timeout: 5_000 });
      const prompts = userCalls(complete).slice(before).map(({ prompt }) => prompt);
      expect(prompts.some((prompt) => prompt.includes("Any news?"))).toBe(true);
      expect(prompts.some((prompt) => prompt.includes("recentTeamOutcomes"))).toBe(fed);
    } finally {
      complete.mockRestore();
      await gateway.close();
    }
  }, 20_000);

  it("starts no user keeper tick for a burst of 50 team completions", async () => {
    const { gateway, complete, onBatch, onTick, run } = await setup(DROP);
    try {
      gateway.script("Noted the sync.", ...Array.from({ length: 50 }, (_, i) => `Count ${i}.`));
      await gateway.send("alice", "Watch the nightly sync.", { clientSendId: "a1" });
      await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(1));
      const userTicks = () => onTick.mock.calls.filter(([key]) => String(key).startsWith("user:")).length;
      const before = userTicks();
      for (let i = 0; i < 50; i++) await run({ ...teamTick, tickTime: teamTick.tickTime + i * 60_000 });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(userTicks()).toBe(before);
      expect(userCalls(complete)).toHaveLength(1);
    } finally {
      complete.mockRestore();
      await gateway.close();
    }
  });

  it("keeps the watermark across a restart so a digest is not fed twice", async () => {
    const { gateway, complete, onBatch, run } = await setup('{"topics":[],"drift":[]}');
    try {
      gateway.script("Noted the sync.", "Three crates.", "Nothing yet.", "Still nothing.");
      await gateway.send("alice", "Watch the nightly sync.", { clientSendId: "a1" });
      await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(1));
      await run(teamTick);
      await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(2));
      await gateway.send("alice", "Any news?", { clientSendId: "a2" });
      await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(3));
      expect(userCalls(complete).filter(({ prompt }) => prompt.includes("recentTeamOutcomes"))).toHaveLength(1);
      await gateway.restart();
      await gateway.send("alice", "Anything else?", { clientSendId: "a3" });
      await vi.waitFor(() => expect(userCalls(complete).some(({ prompt }) => prompt.includes("Anything else?"))).toBe(true));
      expect(userCalls(complete).filter(({ prompt }) => prompt.includes("recentTeamOutcomes"))).toHaveLength(1);
    } finally {
      complete.mockRestore();
      await gateway.close();
    }
  });
});
