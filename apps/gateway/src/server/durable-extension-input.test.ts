import fs from "node:fs/promises";
import path from "node:path";
import type { ExtensionContext, ExtensionInput, ExtensionInputResult } from "@yoplai/shared";
import { expect, it } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

const threads = "/api/agents/pilot/threads";

it("holds an interview wake during startup and admits it once into the owner's Main", async () => {
  let context!: ExtensionContext;
  let input: ExtensionInput | undefined;
  let wake: Promise<ExtensionInputResult | undefined> | undefined;
  let beforeConnection: unknown;
  const gateway = await startDurableTestGateway({
    multiUser: true,
    async startChannels(ctx) {
      context = ctx;
      if (!input) return;
      wake = Promise.resolve(ctx.submitExtensionInput?.(input));
      beforeConnection = await Promise.race([wake, new Promise((resolve) => setTimeout(resolve, 25, "pending"))]);
    },
  });
  try {
    gateway.script("I will remember the pilot plan.");
    expect((await gateway.send("alice", "Our plan is a small pilot.", { clientSendId: "pilot-plan" })).status).toBe(202);
    gateway.script("The pilot will include five people.");
    const owner = gateway.accountId("alice");
    input = { agentId: "pilot", owner, label: "Interview", target: "main", requestId: "interview:pilot-plan", text: "How many people? Five." };
    await gateway.restart();
    expect(beforeConnection).toBe("pending");
    expect(await wake).toMatchObject({ status: "admitted", duplicate: false });
    expect(await context.submitExtensionInput!(input)).toEqual({ status: "admitted", duplicate: true });
    expect((await gateway.waitForIdle("alice")).items).toMatchObject([
      { role: "user", text: "Our plan is a small pilot." },
      { role: "assistant", text: "I will remember the pilot plan." },
      { role: "user", sender: "Interview", text: "How many people? Five." },
      { role: "assistant", text: "The pilot will include five people." },
    ]);
    expect((await gateway.waitForIdle("bob")).items).toEqual([]);
    expect(JSON.stringify(gateway.requests.at(-1)?.messages)).toContain("Our plan is a small pilot.");
    for (const dir of ["history", path.join("sessions", "users", owner, "history")]) {
      const files = await fs.readdir(path.join(gateway.home, dir)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      expect(files.filter((file) => file.endsWith("-durable-main.jsonl"))).toEqual([]);
    }
  } finally {
    await gateway.close();
  }
}, 20_000);

it.each(["open", "closed", "deleted"])("routes an interview wake for a %s private thread", async (state) => {
  let context!: ExtensionContext;
  const gateway = await startDurableTestGateway({ startChannels(ctx) { context = ctx; } });
  try {
    const created = await gateway.request("local", threads, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    expect(created.status).toBe(201);
    const { id: threadId } = await created.json() as { id: string };
    const sessionId = `thread:${threadId}`;
    if (state !== "open") {
      gateway.script("I'll use this thread for inventory.");
      expect((await gateway.send("local", "Start inventory.", { sessionId, clientSendId: "inventory" })).status).toBe(202);
      expect((await gateway.request("local", `${threads}/${threadId}/close`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: '{"generation":1}',
      })).status).toBe(200);
      if (state === "deleted") {
        expect((await gateway.request("local", `${threads}/${threadId}`, { method: "DELETE" })).status).toBe(204);
      }
    }
    gateway.script("I received the inventory count.");
    const input: ExtensionInput = {
      agentId: "pilot", owner: "local", label: "Interview", target: { threadId },
      requestId: "interview:inventory", text: "How many seedlings? Six.",
    };
    expect(await context.submitExtensionInput!(input)).toMatchObject({ status: "admitted", duplicate: false });
    expect(await context.submitExtensionInput!(input)).toEqual({ status: "admitted", duplicate: true });
    const feed = await gateway.waitForIdle("local", state === "open" ? sessionId : undefined);
    expect(feed.items.slice(-2)).toMatchObject([
      { role: "user", sender: "Interview", text: state === "open" ? "How many seedlings? Six." : `Thread ${threadId}:\nHow many seedlings? Six.` },
      { role: "assistant", text: "I received the inventory count." },
    ]);
    if (state === "open") expect((await gateway.waitForIdle("local")).items).toEqual([]);
  } finally {
    await gateway.close();
  }
}, 20_000);

it("declines the input when Durable mode is disabled", async () => {
  let context!: ExtensionContext;
  const gateway = await startDurableTestGateway({ enableDurableMode: false, startChannels(ctx) { context = ctx; } });
  try {
    expect(await context.submitExtensionInput!({
      agentId: "pilot", owner: "local", label: "Interview", target: "main",
      requestId: "interview:legacy", text: "Pilot requested.",
    })).toEqual({ status: "not_durable" });
    expect(gateway.callCount()).toBe(0);
  } finally {
    await gateway.close();
  }
}, 20_000);
