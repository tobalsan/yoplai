import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { ExtensionContext, SubagentReportInput } from "@yoplai/shared";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

const threads = "/api/agents/pilot/threads";
const feedPath = "/api/agents/pilot/feed";
type Gateway = Awaited<ReturnType<typeof startDurableTestGateway>>;

function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function createThread(gateway: Gateway, user: "local" | "alice" | "bob" = "local") {
  const response = await gateway.request(user, threads, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  expect(response.status).toBe(201);
  return (await response.json() as { id: string }).id;
}

async function reportGateway(options?: Parameters<typeof startDurableTestGateway>[0]) {
  let channels!: ExtensionContext;
  const gateway = await startDurableTestGateway({
    ...options,
    async startChannels(context, home) {
      channels = context;
      return options?.startChannels?.(context, home);
    },
  });
  return { gateway, report: (input: SubagentReportInput) => channels.submitSubagentReport!(input) };
}

it("wakes the owner's private thread and Main with one message per attempt", async () => {
  const { gateway, report } = await reportGateway({ multiUser: true });
  try {
    const threadId = await createThread(gateway, "alice");
    const owner = gateway.accountId("alice");
    gateway.script("Thread instruction received.", "Main result received.");
    const input = {
      agentId: "pilot", owner, label: "Survey", requestId: "subagent:survey:1",
      text: "Count complete.\nInstruction: Summarize the survey.",
      target: { threadId },
    };
    expect(await report(input)).toEqual({ status: "admitted", duplicate: false });
    expect(await report(input)).toEqual({ status: "admitted", duplicate: true });
    const thread = await gateway.waitForIdle("alice", "thread:" + threadId);
    expect(thread.items).toMatchObject([
      { role: "user", sender: "Subagent Survey", text: input.text },
      { role: "assistant", text: "Thread instruction received." },
    ]);
    expect(JSON.stringify(gateway.requests[0]?.messages)).toContain("Instruction: Summarize the survey.");
    expect((await gateway.waitForIdle("alice")).items).toEqual([]);
    expect(await report({
      ...input, target: "main", requestId: "subagent:survey:2", text: "Second count complete.",
    })).toEqual({ status: "admitted", duplicate: false });
    expect((await gateway.waitForIdle("alice")).items).toMatchObject([
      { role: "user", sender: "Subagent Survey", text: "Second count complete." },
      { role: "assistant", text: "Main result received." },
    ]);
    expect((await gateway.waitForIdle("bob")).items).toEqual([]);
    expect(gateway.callCount()).toBe(2);
  } finally {
    await gateway.close();
  }
}, 20_000);

it("falls back to Main when a thread is closed, deleted, or belongs to another owner", async () => {
  const { gateway, report } = await reportGateway({ multiUser: true });
  try {
    const closed = await createThread(gateway, "alice");
    const deleted = await createThread(gateway, "alice");
    const foreign = await createThread(gateway, "bob");
    const close = { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"generation":1}' };
    gateway.script("Inventory started.", "Inventory started.");
    for (const id of [closed, deleted]) {
      expect((await gateway.send("alice", "Start inventory.", {
        sessionId: `thread:${id}`, clientSendId: "start-inventory",
      })).status).toBe(202);
      expect((await gateway.request("alice", `${threads}/${id}/close`, close)).status).toBe(200);
    }
    expect((await gateway.request("alice", `${threads}/${deleted}`, { method: "DELETE" })).status).toBe(204);
    gateway.script("Received the closed thread result.", "Received the deleted thread result.", "Received the unavailable thread result.");
    for (const id of [closed, deleted, foreign]) {
      const request = { agentId: "pilot", owner: gateway.accountId("alice"), label: "Survey",
        target: { threadId: id }, requestId: `subagent:${id}:1`, text: "Inventory finished." };
      expect(await report(request)).toEqual({ status: "admitted", duplicate: false });
      expect(await report(request)).toEqual({ status: "admitted", duplicate: true });
      await gateway.waitForIdle("alice");
    }
    const main = await gateway.waitForIdle("alice");
    expect(main.items.filter(({ role }) => role === "user").map(({ text }) => text)).toEqual(
      [closed, deleted, foreign].map((id) => `Thread ${id}:\nInventory finished.`),
    );
    expect((await gateway.waitForIdle("alice", "thread:" + closed)).items).toMatchObject([
      { role: "user", text: "Start inventory." },
      { role: "assistant", text: "Inventory started." },
    ]);
    expect((await gateway.waitForIdle("bob", "thread:" + foreign)).items).toEqual([]);
  } finally {
    await gateway.close();
  }
}, 20_000);

it("falls back when the target is deleted while the report's turn is being prepared", async () => {
  const entered = latch();
  const hold = latch();
  const { gateway, report } = await reportGateway({ fixtureExtensions: [{
    id: "fixture-delayed-prompt", displayName: "Delayed prompt", description: "",
    routePrefixes: [], dependencies: [], configSchema: z.object({}),
    validateConfig: () => ({ valid: true, errors: [] }), registerRoutes() {},
    async start() {}, async stop() {}, capabilities: () => [],
    async getSystemPromptContributions(_agent, context) {
      if (context?.run?.sessionId?.startsWith("thread:")) {
        entered.release();
        await hold.promise;
      }
      return "Fixture prompt.";
    },
  }] });
  let pending: Promise<unknown> | undefined;
  try {
    const threadId = await createThread(gateway);
    gateway.script("Received in Main.");
    pending = report({ agentId: "pilot", owner: "local", label: "Survey", target: { threadId },
      requestId: "subagent:survey:deleted-during-admission", text: "Six seedlings counted." });
    await entered.promise;
    const url = `${threads}/${threadId}`;
    expect((await gateway.request("local", url + "/close", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: '{"generation":1}',
    })).status).toBe(200);
    expect((await gateway.request("local", `${feedPath}?thread=${threadId}`)).status).toBe(404);
    hold.release();
    expect(await pending).toEqual({ status: "admitted", duplicate: false });
    expect((await gateway.waitForIdle("local")).items).toMatchObject([
      { role: "user", sender: "Subagent Survey", text: `Thread ${threadId}:\nSix seedlings counted.` },
      { role: "assistant", text: "Received in Main." },
    ]);
  } finally {
    hold.release();
    await pending?.catch(() => {});
    await gateway.close();
  }
}, 20_000);

it("steers a report into the running turn at its next model boundary", async () => {
  const hold = latch();
  const entered = latch();
  const aborted = vi.fn();
  const { gateway, report } = await reportGateway({
    extraYaml: "toolDeferral: { enabled: false }",
    fixture: { extension: defineExtension({
      name: "inventory-barrier",
      tools: [defineTool({
        name: "hold_inventory", description: "Hold the stockroom inventory.", parameters: { type: "object" },
        async execute(_args, _api, context) {
          context.abortSignal?.addEventListener("abort", aborted, { once: true });
          entered.release();
          await hold.promise;
          context.abortSignal?.removeEventListener("abort", aborted);
          return { output: [{ type: "text", text: "Inventory released." }] };
        },
      })],
    }) },
  });
  try {
    gateway.script({ tool: "hold_inventory", id: "inventory" }, "Finished the original inventory with the new count.");
    expect((await gateway.postMessage("local", "Start inventory.", { clientSendId: "inventory" })).status).toBe(202);
    await entered.promise;
    const before = await (await gateway.request("local", feedPath)).json();
    expect(before.live?.toolCalls).toContainEqual(expect.objectContaining({ id: "inventory", status: "running" }));
    expect(await report({ agentId: "pilot", owner: "local", label: "Survey", target: "main",
      requestId: "subagent:survey:busy", text: "Six seedlings counted." })).toEqual({ status: "admitted", duplicate: false });
    const during = await (await gateway.request("local", feedPath)).json();
    expect(during.live?.toolCalls).toContainEqual(expect.objectContaining({ id: "inventory", status: "running" }));
    expect(gateway.callCount()).toBe(1);

    hold.release();
    const after = await gateway.waitForIdle("local");
    const nextInput = JSON.stringify(gateway.requests[1]?.messages);
    expect(nextInput).toContain("Start inventory.");
    expect(nextInput).toContain("Inventory released.");
    expect(nextInput).toContain("Six seedlings counted.");
    expect(after.items.at(-1)).toMatchObject({ role: "assistant", text: "Finished the original inventory with the new count." });
    expect(aborted).not.toHaveBeenCalled();
    expect(gateway.callCount()).toBe(2);
  } finally {
    hold.release();
    await gateway.close();
  }
}, 20_000);

it("holds report admission while an enabled reviewer reviews the current reply", async () => {
  const hold = latch();
  const entered = latch();
  const { gateway, report } = await reportGateway({ reviewer: {
    begin() {}, end() {},
    async review(text) {
      if (text === "Original inventory reply.") {
        entered.release();
        await hold.promise;
      }
      return { ok: true };
    },
  } });
  let finished: Promise<unknown> | undefined;
  try {
    gateway.script("Original inventory reply.", "I read the later count.");
    expect((await gateway.postMessage("local", "Start inventory.", { clientSendId: "inventory" })).status).toBe(202);
    await entered.promise;
    finished = report({ agentId: "pilot", owner: "local", label: "Survey", target: "main",
      requestId: "subagent:survey:review", text: "Six seedlings counted." });
    const whileHeld = await Promise.race([finished, new Promise((resolve) => setTimeout(() => resolve("waiting"), 100))]);
    expect(whileHeld).toBe("waiting");
    const pending = await (await gateway.request("local", feedPath)).json();
    expect(JSON.stringify(pending)).not.toContain("Six seedlings counted.");

    hold.release();
    expect(await finished).toEqual({ status: "admitted", duplicate: false });
    expect((await gateway.waitForIdle("local")).items).toMatchObject([
      { role: "user", text: "Start inventory." },
      { role: "assistant", text: "Original inventory reply." },
      { role: "user", text: "Six seedlings counted." },
      { role: "assistant", text: "I read the later count." },
    ]);
  } finally {
    hold.release();
    await finished?.catch(() => {});
    await gateway.close();
  }
}, 20_000);

it("runs the CLI from a Durable thread and wakes that thread after the first turn ends", async () => {
  const { gateway } = await reportGateway({
    multiUser: true,
    extraYaml: "toolDeferral: { enabled: false }",
    extraConfig: { extensions: {
      subagents: {},
      multiUser: {
        enabled: true, autoApprove: true, emailAndPassword: { enabled: true },
        sessionSecret: "fixture-session-secret-for-durable-tests",
      },
    } },
    fixtureExtensions: async () => [(await import("@yoplai/extension-subagents")).subagentsExtension],
    async startChannels(context) {
      const { subagentsExtension } = await import("@yoplai/extension-subagents");
      const { buildInnerApi } = await import("./api.core.js");
      const { setExtensionActivator } = await import("../extensions/registry.js");
      setExtensionActivator(async () => {}, buildInnerApi, buildInnerApi([subagentsExtension]));
      await subagentsExtension.start(context);
      return () => subagentsExtension.stop();
    },
  });
  const release = path.join(gateway.home, "report-release");
  try {
    const threadId = await createThread(gateway, "alice");
    const sessionId = "thread:" + threadId;
    const bin = path.join(gateway.home, "bin");
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, "codex"), [
      "#!/bin/sh",
      "for i in $(seq 1 200); do",
      "  if [ -f report-release ]; then",
      '    echo \'{"type":"item.completed","item":{"type":"agent_message","text":"Six seedlings counted."}}\'',
      "    exit 0",
      "  fi",
      "  sleep 0.05",
      "done",
      "exit 1",
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
    const base = new URL((await gateway.request("alice", threads)).url).origin;
    vi.stubEnv("YOPLAI_API_URL", base);
    const { createTokenInProcess } = await import("../cli/user-token.js");
    const owner = gateway.accountId("alice");
    vi.stubEnv("YOPLAI_TOKEN", (await createTokenInProcess({ identifier: owner, dataDir: gateway.home })).token);
    const denied = await gateway.request("bob", "/api/subagents", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cli: "codex", cwd: gateway.home, label: "Wrong owner", prompt: "Count seedlings.",
        reportBack: { agentId: "pilot", owner, target: sessionId },
      }),
    });
    expect(denied.status).toBe(403);

    const cli = fileURLToPath(new URL("../cli/index.ts", import.meta.url));
    const command = [process.execPath, "--conditions=development", "--import", createRequire(import.meta.url).resolve("tsx"),
      cli, "subagents", "start", "--label", "Seedlings", "--cwd", gateway.home, "--cli", "codex",
      "--prompt", "Count the seedlings.", "--report-back", "--report-instruction", "Summarize the count.", "--json",
    ].map((part) => "'" + part.replaceAll("'", "'\\''") + "'").join(" ");
    gateway.script({ tool: "bash", args: { command } }, "Counting started.", "I recorded six seedlings.");

    expect((await gateway.send("alice", "Start a seedling count.", { sessionId, clientSendId: "count" })).status).toBe(202);
    const first = await gateway.waitForIdle("alice", sessionId);
    expect(first.items.at(-1)).toMatchObject({ role: "assistant", text: "Counting started." });
    const listing = await gateway.request("alice", "/api/subagents?cwd=" + encodeURIComponent(gateway.home));
    expect(listing.status).toBe(200);
    const { items: [run] } = await listing.json() as { items: { id: string; status: string }[] };
    expect(run?.status).toBe("running");

    await fs.writeFile(release, "");
    await vi.waitFor(async () => {
      const feed = await gateway.waitForIdle("alice", sessionId);
      expect(feed.items.slice(-2)).toMatchObject([
        {
          role: "user", sender: "Subagent Seedlings",
          text: expect.stringContaining(`Subagent Seedlings (${run.id}) finished with status done.\nInstruction: Summarize the count.\n\nSix seedlings counted.`),
        },
        { role: "assistant", text: "I recorded six seedlings." },
      ]);
    }, { timeout: 5_000 });
    expect(JSON.stringify(gateway.requests.at(-1)?.messages)).toContain("Instruction: Summarize the count.");
    expect((await gateway.waitForIdle("alice")).items).toEqual([]);
  } finally {
    await fs.writeFile(release, "");
    await gateway.close();
  }
}, 20_000);
