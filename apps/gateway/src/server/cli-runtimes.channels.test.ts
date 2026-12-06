import fs from "node:fs/promises";
import path from "node:path";
import type { ChannelMessageInput, ExtensionContext } from "@yoplai/shared";
import { expect, it, vi } from "vitest";
import { runtimeFixture } from "../test-utils/durable-runtime.js";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

// ALG-928 Further Notes (accepted by Thinh, 2026-12-06): an interactive channel or DM author with no
// verified Yoplai account gets no CLI turn, even when the level is "anyone".
const channel = { surface: "slack", workspace: "T-orchard", channelId: "C-planning" } as const;
const json = (method: "POST" | "PUT", body: object) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

function mention(timestamp: number, ingressThread?: string): ChannelMessageInput {
  const id = (timestamp / 1000).toFixed(6);
  return {
    agentId: "pilot", surface: "slack", requestId: "event-" + id, message: { id, timestamp }, mentioned: true,
    actor: { surface: "slack", team: channel.workspace, id: "U-morgan", name: "Morgan" },
    route: { sink: "slack", destination: { channel: channel.channelId }, ingress: {
      surface: "slack", team: channel.workspace, botKey: "pilot", channel: channel.channelId, ...(ingressThread ? { thread: ingressThread } : {}),
    } },
    text: "Check the pear trees.",
  };
}

async function start() {
  let ctx!: ExtensionContext;
  const run = vi.fn(async () => ({ text: "Fixture reply" }));
  const gateway = await startDurableTestGateway({
    multiUser: true, extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run, { singleUserOnly: true })],
    startChannels(context) {
      ctx = context;
      ctx.registerChannelVerifier?.("slack", () => true);
      ctx.registerChannelPlaceVerifier?.("slack", () => true);
      ctx.registerDeliverySink("slack", async () => ({ receipt: "receipt" }));
    },
  });
  await fs.writeFile(path.join(gateway.home, "cli-runtimes.json"), JSON.stringify({ level: "anyone", acceptances: [] }));
  return { gateway, run, submit: (input: ChannelMessageInput) => ctx.submitChannelInput!(input) };
}

async function bindRoom(gateway: Awaited<ReturnType<typeof start>>["gateway"]) {
  const project = await gateway.request("alice", "/api/chat-projects", json("POST", { name: "Orchard" }));
  const { id } = await project.json() as { id: string };
  const room = "/api/rooms/" + id;
  expect((await gateway.request("alice", room + "/agents", json("POST", { agentId: "pilot" }))).ok).toBe(true);
  expect((await gateway.request("alice", room + "/channels", json("PUT", channel))).ok).toBe(true);
}

it.each([
  ["a top-level room mention", undefined],
  ["a threaded room reply", "1700000000.000100"],
])("does not admit %s from a bound-channel author with no account", async (_name, thread) => {
  const { gateway, run, submit } = await start();
  try {
    await bindRoom(gateway);
    expect(await submit(mention(Date.now() + 1000, thread))).toEqual({ status: "ignored" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(run).not.toHaveBeenCalled();
  } finally {
    await gateway.close();
  }
}, 30_000);

it("does not admit a shared-channel input from an unpaired author", async () => {
  const { gateway, run, submit } = await start();
  try {
    const input: ChannelMessageInput = { ...mention(Date.now() + 1000), kind: "channel" };
    expect(await submit(input)).toEqual({ status: "ignored" });
    const dm: ChannelMessageInput = { ...mention(Date.now() + 2000), kind: "dm", mentioned: false,
      route: { ...input.route, destination: { channel: "D-U-morgan" }, ingress: { ...input.route.ingress, channel: "D-U-morgan" } } };
    expect(await submit(dm)).toEqual({ status: "ignored" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(run).not.toHaveBeenCalled();
  } finally {
    await gateway.close();
  }
}, 30_000);

// Paired-channel admission can steer into a busy conversation without a new dispatch (ALG-928 live-run check).
it("refuses a paired user's DM follow-up into a live run once the level is narrowed, and lets the admitted turn finish", async () => {
  let ctx!: ExtensionContext;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const run = vi.fn(async () => { await held; return { text: "Finished" }; });
  let owner = "";
  const gateway = await startDurableTestGateway({
    multiUser: true, extraYaml: "sdk: echo", fixtureExtensions: [runtimeFixture(run, { singleUserOnly: true })],
    startChannels(context) {
      ctx = context;
      ctx.registerChannelOwnerResolver!("slack", () => owner);
      ctx.registerDeliverySink("slack", async () => ({ receipt: "receipt" }));
    },
  });
  const setLevel = (level: string) => fs.writeFile(path.join(gateway.home, "cli-runtimes.json"), JSON.stringify({ level, acceptances: [] }));
  const dm = (id: string, text: string) => ({
    agentId: "pilot", owner, surface: "slack", requestId: "slack:T-orchard:D-bob:" + id,
    actor: { surface: "slack", team: "T-orchard", id: "U-bob", name: "Bob" },
    route: { sink: "slack", destination: { channel: "D-bob" }, ingress: { surface: "slack", team: "T-orchard", botKey: "pilot", channel: "D-bob" } },
    text,
  }) as const;
  try {
    owner = gateway.accountId("bob");
    await setLevel("anyone");
    expect(await ctx.submitChannelInput!(dm("1", "start"))).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await setLevel("superadmin");
    await expect(ctx.submitChannelInput!(dm("2", "and also"))).rejects.toThrow("Your account can't use local CLI runtimes on this gateway. Ask a superadmin.");
    release();
    const feed = await gateway.waitForIdle("bob");
    expect(feed.items.filter(({ role }) => role === "assistant")).toEqual([expect.objectContaining({ text: "Finished" })]);
    expect(feed.items.filter(({ role }) => role === "user")).toHaveLength(1);
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    release();
    await gateway.close();
  }
}, 30_000);
