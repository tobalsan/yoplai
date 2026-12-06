import type { AgentRuntime, ChannelMessageInput, DmChannelInput, ExtensionContext, FeedWindow } from "@yoplai/shared";
import { expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";
import { runtimeFixture } from "../test-utils/durable-runtime.js";

function dm(text: string, id: string): ChannelMessageInput {
  const channel = "D-U-iris";
  return {
    kind: "dm", agentId: "pilot", surface: "slack", requestId: `slack:T-garden:${channel}:${id}`,
    actor: { surface: "slack", team: "T-garden", id: "U-iris", name: "iris" },
    route: { sink: "slack", destination: { channel }, ingress: { surface: "slack", team: "T-garden", botKey: "garden-bot", channel } },
    message: { id, timestamp: Number(id) * 1000 }, mentioned: false, text,
  };
}

it("reports how an admitted channel turn ended, and nothing for a duplicate", async () => {
  let ctx!: ExtensionContext;
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(async ({ message }) => {
      if (message.includes("Explode")) throw new Error("Fixture runtime threw.");
      return { text: "Done." };
    })],
    startChannels(context) {
      ctx = context;
      ctx.registerChannelPlaceVerifier?.("slack", () => true);
      ctx.registerDeliverySink("slack", async () => ({ receipt: "1" }));
    },
  });
  try {
    const outcomes: unknown[] = [];
    for (const [text, id] of [["Hello", "100.000001"], ["Explode", "100.000002"]] as const) {
      const admission = await ctx.submitChannelInput!(dm(text, id));
      expect(admission).toMatchObject({ status: "admitted", duplicate: false });
      outcomes.push(admission.status === "admitted" ? await admission.settled : undefined);
    }
    expect(outcomes).toEqual(["done", "failed"]);
    const retry = await ctx.submitChannelInput!(dm("Hello", "100.000001"));
    expect(retry).toEqual({ status: "admitted", duplicate: true });
  } finally {
    await gateway.close();
  }
});

it("reports a stopped paired DM turn as stopped", async () => {
  let ctx!: ExtensionContext;
  let started!: () => void;
  const running = new Promise<void>((resolve) => { started = resolve; });
  const run = vi.fn<AgentRuntime["run"]>(({ abortSignal }) => new Promise((resolve) => {
    abortSignal.addEventListener("abort", () => resolve({ text: "", aborted: true }), { once: true });
    started();
  }));
  const gateway = await startDurableTestGateway({
    extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run)],
    startChannels(context) {
      ctx = context;
      ctx.registerChannelOwnerResolver!("slack", () => "local");
      ctx.registerDeliverySink("slack", async () => ({ receipt: "1" }));
    },
  });
  try {
    const input: DmChannelInput = {
      agentId: "pilot", owner: "local", surface: "slack", requestId: "slack:T-garden:D-orchard:Ev-1",
      actor: { surface: "slack", team: "T-garden", id: "U-gardener", name: "Morgan" },
      route: { sink: "slack", destination: { channel: "D-orchard" }, ingress: { surface: "slack", team: "T-garden", botKey: "pilot", channel: "D-orchard" } },
      text: "Hold the operation.",
    };
    const admission = await ctx.submitChannelInput!(input);
    if (admission.status !== "admitted") throw new Error("Expected admission.");
    await running;
    const { live } = await (await gateway.request("local", "/api/agents/pilot/feed")).json() as FeedWindow;
    const stop = await gateway.request("local", "/api/agents/pilot/stop", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: live?.runId }),
    });
    expect(await stop.json()).toEqual({ status: "stopped" });
    expect(await admission.settled).toBe("stopped");
  } finally {
    await gateway.close();
  }
});
