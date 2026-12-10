import { lazyStream } from "@earendil-works/pi-ai-durable";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { AgentRuntime, ChannelMessageInput, DeliverySink, ExtensionContext, ExtensionInput } from "@yoplai/shared";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { durableStorePath } from "../durable/store-path.js";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";
import { runtimeFixture } from "../test-utils/durable-runtime.js";

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

it.each([
  { enableDurableMode: true, mode: undefined, expected: "steer" },
  { enableDurableMode: true, mode: "queue", expected: "queue" },
  { enableDurableMode: false, mode: undefined, expected: "queue" },
  { enableDurableMode: false, mode: "steer", expected: "queue" },
  { enableDurableMode: false, mode: "interrupt", expected: "interrupt" },
])("reports $expected for durable=$enableDurableMode and queueMode=$mode", async ({ enableDurableMode, mode, expected }) => {
  const gateway = await startDurableTestGateway({ enableDurableMode, extraYaml: mode && `queueMode: ${mode}` });
  try {
    const list = await gateway.request("local", "/api/agents");
    expect(list.status).toBe(200);
    expect(await list.json()).toContainEqual(expect.objectContaining({ id: "pilot", queueMode: expected }));
    const detail = await gateway.request("local", "/api/agents/pilot");
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ queueMode: expected });
  } finally {
    await gateway.close();
  }
});

it.each([
  { mode: "queue", inTurn: "queue", answerOrder: ["Check the beds", "Beds are ready.", "Check the trees", "Trees are ready."] },
  { mode: "steer", inTurn: "steer", answerOrder: ["Check the beds", "Check the trees", "Beds are ready."] },
  { mode: undefined, inTurn: "steer", answerOrder: ["Check the beds", "Check the trees", "Beds are ready."] },
])("handles a follow-up during a Pi tool call with queueMode=$mode", async ({ mode, inTurn, answerOrder }) => {
  const started = latch();
  const release = latch();
  const gateway = await startDurableTestGateway({
    extraYaml: ["toolDeferral: { enabled: false }", mode && `queueMode: ${mode}`].filter(Boolean).join("\n"),
    fixture: { extension: defineExtension({
      name: "queue-barrier",
      tools: [defineTool({
        name: "check_beds", description: "Inspect the beds.", parameters: { type: "object" },
        async execute() {
          started.resolve();
          await release.promise;
          return { output: [{ type: "text", text: "Beds inspected." }] };
        },
      })],
    }) },
  });
  try {
    gateway.script({ tool: "check_beds" }, "Beds are ready.", "Trees are ready.");
    const first = await gateway.postMessage("local", "Check the beds", { clientSendId: "beds" });
    expect(first.status).toBe(202);
    expect(await first.json()).not.toHaveProperty("inTurn");
    await started.promise;
    const followUp = await gateway.postMessage("local", "Check the trees", { clientSendId: "trees" });
    expect(followUp.status).toBe(202);
    expect(await followUp.json()).toMatchObject({ inTurn });
    release.resolve();
    const feed = await gateway.waitForIdle("local");
    expect(feed.items.map(({ text }) => text).filter(Boolean)).toEqual(answerOrder);
    const stored = feed.items.find(({ text }) => text === "Check the trees");
    if (inTurn === "steer") expect(stored).toMatchObject({ inTurn: "steer" });
    else expect(stored).not.toHaveProperty("inTurn");
    const messages = gateway.requests[1]?.messages.filter(({ role }) => role === "user").map(({ content }) => content);
    expect(messages).toEqual(mode === "queue"
      ? ["[from Local user via web]\nCheck the beds"]
      : ["[from Local user via web]\nCheck the beds", "[from Local user via web]\nCheck the trees"]);
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it.each(["Pi", "CLI"])("interrupts successive live %s turns and answers the final follow-up", async (runtime) => {
  const aborted = vi.fn();
  const holdTurn = (name: string) => {
    const started = latch();
    const release = latch();
    return {
      started,
      release,
      async run(signal: AbortSignal | undefined) {
        const onAbort = () => { aborted(name); release.resolve(); };
        signal?.addEventListener("abort", onAbort, { once: true });
        started.resolve();
        await release.promise;
        signal?.removeEventListener("abort", onAbort);
        return "Uninterrupted reply.";
      },
    };
  };
  const initial = holdTurn("initial");
  const replacement = holdTurn("replacement");
  const cli = runtime === "CLI";
  const run = vi.fn<AgentRuntime["run"]>()
    .mockImplementationOnce(async ({ abortSignal }) => ({
      text: await initial.run(abortSignal), aborted: abortSignal.aborted,
    }))
    .mockImplementationOnce(async ({ abortSignal }) => ({
      text: await replacement.run(abortSignal), aborted: abortSignal.aborted,
    }))
    .mockResolvedValueOnce({ text: "Final reply." });
  const gateway = await startDurableTestGateway({
    extraYaml: "queueMode: interrupt" + (cli ? "\nsdk: echo" : ""),
    fixtureExtensions: cli ? [runtimeFixture(run, {
      capabilities: { queueWhileStreaming: false, interrupt: false, toolEvents: false, fullHistory: false },
    })] : [],
  });
  try {
    gateway.script((_model, signal) => initial.run(signal), (_model, signal) => replacement.run(signal), "Final reply.");
    const original = await gateway.send("local", "Hold the operation", { clientSendId: "original" }, "ws");
    await initial.started.promise;
    await vi.waitFor(() => expect(original.events).toContainEqual({ type: "admitted" }));
    const duplicate = await gateway.postMessage("local", "Hold the operation", { clientSendId: "original" });
    expect(duplicate.status).toBe(202);
    expect(await duplicate.json()).not.toHaveProperty("inTurn");
    expect(aborted).not.toHaveBeenCalled();
    const change = await gateway.postMessage("local", "Change course", { clientSendId: "change-course" });
    expect(change.status).toBe(202);
    expect(await change.json()).toMatchObject({ inTurn: "interrupt" });
    await vi.waitFor(() => expect(aborted.mock.calls).toEqual([["initial"]]));
    await vi.waitFor(() => expect(original.events).toContainEqual(
      expect.objectContaining({ type: "done", meta: expect.objectContaining({ aborted: true }) }),
    ));
    await replacement.started.promise;
    expect((await gateway.postMessage("local", "Final instruction", { clientSendId: "final" })).status).toBe(202);
    await vi.waitFor(() => expect(aborted.mock.calls).toEqual([["initial"], ["replacement"]]));
    const feed = await gateway.waitForIdle("local");
    expect(feed.items.map(({ text }) => text).filter(Boolean))
      .toEqual(["Hold the operation", "Change course", "Final instruction", "Final reply."]);
    expect(feed.items).toContainEqual(expect.objectContaining({ text: "Change course", inTurn: "interrupt" }));
  } finally {
    initial.release.resolve();
    replacement.release.resolve();
    await gateway.close();
  }
});

it("queues legacy sends when the agent is configured to steer", async () => {
  const started = latch();
  const release = latch();
  const gateway = await startDurableTestGateway({
    enableDurableMode: false, extraYaml: "queueMode: steer", legacyAnswer: "Legacy reply.",
    async legacyGate() {
      started.resolve();
      await release.promise;
    },
  });
  const first = gateway.postMessage("local", "Water the ferns", { sessionId: "garden" });
  try {
    await started.promise;
    const queued = await gateway.request("local", "/api/agents/pilot/messages", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "Then the beds", sessionId: "garden" }),
      signal: AbortSignal.timeout(1000),
    });
    expect(await queued.json()).toMatchObject({ meta: { queued: true } });
    release.resolve();
    expect((await first).status).toBe(200);
    await vi.waitFor(async () => {
      const history = await gateway.history("local", "?sessionId=garden&view=simple") as { messages: { role: string; content: string }[] };
      expect(history.messages.filter(({ role }) => role === "assistant").map(({ content }) => content))
        .toEqual(["Legacy reply.", "Legacy reply."]);
    });
  } finally {
    release.resolve();
    await first;
    await gateway.close();
  }
});

it.each(["extension", "subagent"] as const)("steers a %s input without interrupting the owner's Pi tool round", async (kind) => {
  const started = latch();
  const release = latch();
  let channels!: ExtensionContext;
  const gateway = await startDurableTestGateway({
    extraYaml: "queueMode: interrupt\ntoolDeferral: { enabled: false }",
    startChannels(ctx) { channels = ctx; },
    fixture: { extension: defineExtension({
      name: "background-barrier",
      tools: [defineTool({
        name: "check_beds", description: "Inspect the beds.", parameters: { type: "object" },
        async execute() {
          started.resolve();
          await release.promise;
          return { output: [{ type: "text", text: "Beds inspected." }] };
        },
      })],
    }) },
  });
  const input: ExtensionInput = {
    agentId: "pilot", owner: "local", target: "main", requestId: "survey", label: "Survey", text: "The survey is ready.",
  };
  try {
    gateway.script({ tool: "check_beds" }, "Beds and survey reviewed.");
    const original = await gateway.send("local", "Check the beds", { clientSendId: "beds" }, "ws");
    await started.promise;
    const admitted = kind === "extension"
      ? await channels.submitExtensionInput!(input)
      : await channels.submitSubagentReport!({ ...input, runId: "sar_survey", status: "done", output: "Four trees." });
    expect(admitted).toMatchObject({ status: "admitted", duplicate: false });
    release.resolve();
    await vi.waitFor(() => expect(original.events).toContainEqual({ type: "text", data: "Beds and survey reviewed." }));
    expect(gateway.requests[1]?.messages).toContainEqual(expect.objectContaining({
      role: "user", content: kind === "extension" ? "[from Survey via web]\nThe survey is ready." : "[from Subagent Survey via web]\nThe survey is ready.",
    }));
    expect((await gateway.waitForIdle("local")).items.at(-1)).toMatchObject({ role: "assistant", text: "Beds and survey reviewed." });
    expect(gateway.callCount()).toBe(2);
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it.each(["Pi", "CLI"])("queues another participant behind a live %s turn in a shared thread", async (runtime) => {
  const started = latch();
  const release = latch();
  const aborted = vi.fn();
  const hold = async (signal: AbortSignal | undefined) => {
    const onAbort = () => { aborted(); release.resolve(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    started.resolve();
    await release.promise;
    signal?.removeEventListener("abort", onAbort);
    return "Iris's reply.";
  };
  const cli = runtime === "CLI";
  const run = vi.fn<AgentRuntime["run"]>().mockImplementationOnce(async ({ abortSignal }) => ({
    text: await hold(abortSignal), aborted: abortSignal.aborted,
  })).mockResolvedValueOnce({ text: "Reid's reply." });
  const deliver = vi.fn<DeliverySink>().mockResolvedValue({ receipt: "101.000001" });
  let channels!: ExtensionContext;
  const gateway = await startDurableTestGateway({
    extraYaml: "queueMode: interrupt" + (cli ? "\nsdk: echo" : "\ntoolDeferral: { enabled: false }"),
    fixtureExtensions: cli ? [runtimeFixture(run)] : [],
    fixture: cli ? undefined : { extension: defineExtension({
      name: "shared-round-barrier",
      tools: [defineTool({
        name: "check_beds", description: "Inspect the beds.", parameters: { type: "object" },
        async execute(_args, _api, { abortSignal }) {
          await hold(abortSignal);
          return { output: [{ type: "text", text: "Beds inspected." }] };
        },
      })],
    }) },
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
    message: { id: "100.000001", timestamp: 100_000 }, text: "Check the beds",
  };
  try {
    gateway.script({ tool: "check_beds" }, "Iris's reply.", "Reid's reply.");
    expect(await channels.submitChannelInput!(first)).toMatchObject({ status: "admitted", duplicate: false });
    await started.promise;
    const second: ChannelMessageInput = {
      ...first, requestId: "reid", actor: { ...first.actor, id: "U-reid", name: "Reid" },
      message: { id: "100.000002", timestamp: 100_001 }, text: "Check the trees",
    };
    expect(await channels.submitChannelInput!(second)).toMatchObject({ status: "admitted", duplicate: false });
    release.resolve();
    await vi.waitFor(() => expect(deliver.mock.calls.map(([post]) => post.text)).toEqual(["Iris's reply.", "Reid's reply."]));
    expect(aborted).not.toHaveBeenCalled();
    if (!cli) {
      expect(gateway.requests[1]?.messages).not.toContainEqual(expect.objectContaining({
        role: "user", content: "[from Reid via slack]\nCheck the trees",
      }));
      expect(gateway.requests[2]?.messages).toContainEqual(expect.objectContaining({
        role: "user", content: "[from Reid via slack]\nCheck the trees",
      }));
    }
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it("lets the same owner's paired DM interrupt a web turn", async () => {
  const started = latch();
  const release = latch();
  const aborted = vi.fn();
  let channels!: ExtensionContext;
  const deliver = vi.fn<DeliverySink>().mockResolvedValue({ receipt: "101.000001" });
  const gateway = await startDurableTestGateway({
    extraYaml: "queueMode: interrupt",
    startChannels(ctx) {
      channels = ctx;
      ctx.registerChannelOwnerResolver?.("slack", () => "local");
      ctx.registerDeliverySink("slack", deliver);
    },
  });
  try {
    gateway.script(async (_model, signal) => {
      signal?.addEventListener("abort", () => { aborted(); release.resolve(); }, { once: true });
      started.resolve();
      await release.promise;
      return "Original reply.";
    }, "The trees are ready.");
    expect((await gateway.postMessage("local", "Check the beds", { clientSendId: "beds" })).status).toBe(202);
    await started.promise;
    expect(await channels.submitChannelInput!({
      owner: "local", agentId: "pilot", surface: "slack", requestId: "trees",
      actor: { surface: "slack", team: "T-garden", id: "U-gardener", name: "Gardener" },
      route: { sink: "slack", destination: { channel: "D-orchard" }, ingress: {
        surface: "slack", team: "T-garden", botKey: "garden-bot", channel: "D-orchard",
      } },
      text: "Check the trees instead",
    })).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ text: "The trees are ready." })));
    expect(aborted).toHaveBeenCalledTimes(1);
    expect((await gateway.waitForIdle("local")).items.map(({ text }) => text).filter(Boolean))
      .toEqual(["Check the beds", "Check the trees instead", "The trees are ready."]);
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it.each(["answers", "fails"])("leaves a successor alone when the interrupt target %s before the stop", async (outcome) => {
  const started = latch();
  const finishOriginal = latch();
  const admitted = latch();
  const continueAdmission = latch();
  const nextStarted = latch();
  const finishNext = latch();
  const successorAborted = vi.fn(() => finishNext.resolve());
  let admissions = 0;
  const gateway = await startDurableTestGateway({
    extraYaml: "queueMode: interrupt\nretryMaxAttempts: 2\nretryBaseDelay: 0.01\nfallback_model: { provider: faux, model: fixture-alternate }",
    wrapModels: (factory) => async (...args) => {
      const models = await factory(...args);
      const stream = models.streamSimple.bind(models);
      let first = true;
      models.streamSimple = (model, request, options) => {
        if (!first) return stream(model, request, options);
        first = false;
        return lazyStream(model, async () => {
          started.resolve();
          await finishOriginal.promise;
          return stream(model, request, options);
        }, undefined, options?.signal);
      };
      return models;
    },
    async afterInputCommit() {
      if (++admissions !== 2) return;
      admitted.resolve();
      await continueAdmission.promise;
    },
  });
  let followUp: Promise<Response> | undefined;
  let nextModel: string | undefined;
  try {
    const firstReplies = outcome === "fails"
      ? [{ errorMessage: "503 Model unavailable." }, { errorMessage: "503 Model unavailable." }]
      : ["Original reply."];
    gateway.script(...firstReplies, async (model, signal) => {
      nextModel = model;
      signal?.addEventListener("abort", successorAborted, { once: true });
      nextStarted.resolve();
      await finishNext.promise;
      signal?.removeEventListener("abort", successorAborted);
      return "Successor reply.";
    });
    expect((await gateway.postMessage("local", "First input", { clientSendId: "first" })).status).toBe(202);
    await started.promise;
    followUp = gateway.postMessage("local", "Second input", { clientSendId: "second" });
    await admitted.promise;
    finishOriginal.resolve();
    await vi.waitFor(() => expect(nextModel).toBe(outcome === "fails" ? "fixture-alternate" : "fixture"));
    await nextStarted.promise;
    continueAdmission.resolve();
    expect((await followUp).status).toBe(202);
    expect(successorAborted).not.toHaveBeenCalled();
    finishNext.resolve();
    const feed = await gateway.waitForIdle("local");
    expect(feed.items.slice(-2)).toMatchObject([
      { role: "user", text: "Second input" }, { role: "assistant", text: "Successor reply." },
    ]);
  } finally {
    finishOriginal.resolve();
    continueAdmission.resolve();
    finishNext.resolve();
    await followUp;
    await gateway.close();
  }
});

it("can interrupt a Pi fallback for the same requester", async () => {
  const started = latch();
  const release = latch();
  const aborted = vi.fn();
  const gateway = await startDurableTestGateway({
    extraYaml: "queueMode: interrupt\nretryMaxAttempts: 2\nretryBaseDelay: 0.01\nfallback_model: { provider: faux, model: fixture-alternate }",
  });
  try {
    gateway.script(
      { errorMessage: "503 Model unavailable." }, { errorMessage: "503 Model unavailable." },
      async (model, signal) => {
        signal?.addEventListener("abort", () => { aborted(model); release.resolve(); }, { once: true });
        started.resolve();
        await release.promise;
        return "Fallback reply.";
      },
      (model) => "Replacement answered by " + model + ".",
    );
    expect((await gateway.postMessage("local", "First input", { clientSendId: "first" })).status).toBe(202);
    await started.promise;
    expect((await gateway.postMessage("local", "Replace first input", { clientSendId: "replacement" })).status).toBe(202);
    await vi.waitFor(() => expect(aborted.mock.calls).toEqual([["fixture-alternate"]]));
    const feed = await gateway.waitForIdle("local");
    expect(feed.items.map(({ text }) => text)).not.toContain("Fallback reply.");
    expect(feed.items.at(-1)).toMatchObject({ role: "assistant", text: "Replacement answered by fixture." });
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it("reports queue when the active run belongs to a different requester", async () => {
  const started = latch();
  const release = latch();
  const aborted = vi.fn(release.resolve);
  const gateway = await startDurableTestGateway({ extraYaml: "queueMode: interrupt" });
  try {
    gateway.script(async (_model, signal) => {
      signal?.addEventListener("abort", aborted, { once: true });
      started.resolve();
      await release.promise;
      return "Original requester answered.";
    }, "Follow-up answered.");
    expect((await gateway.postMessage("local", "Original request", { clientSendId: "original" })).status).toBe(202);
    await started.promise;

    // Seed a different requester in the running conversation. Private chats have one owner.
    const store = new Database(durableStorePath(gateway.home, "pilot"));
    try {
      const updated = store.prepare(`
        UPDATE entries SET record = json_set(record, '$.data.sender.id', 'other-requester', '$.data.route.user', 'other-requester')
        WHERE json_extract(record, '$.data.text') = 'Original request'
      `).run();
      expect(updated.changes).toBe(1);
    } finally {
      store.close();
    }

    const response = await gateway.postMessage("local", "Follow-up request", { clientSendId: "follow-up" });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ inTurn: "queue" });
    expect(aborted).not.toHaveBeenCalled();
    release.resolve();
    const feed = await gateway.waitForIdle("local");
    expect(feed.items.map(({ text }) => text).filter(Boolean))
      .toEqual(["Original request", "Original requester answered.", "Follow-up request", "Follow-up answered."]);
    expect(feed.items.find(({ text }) => text === "Follow-up request")).not.toHaveProperty("inTurn");
  } finally {
    release.resolve();
    await gateway.close();
  }
});
