import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { ExtensionContext, SubagentReportInput } from "@mage/shared";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { sessionHistoryExtension } from "../session-history/index.js";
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
  return { gateway, report: (input: SubagentReportInput) => channels.submitSubagentReport!(input),
    roomTarget: (roomId: string, threadId?: string) => channels.resolveRoomReportTarget!("pilot", "local", { roomId, ...(threadId !== undefined && { threadId }) }) };
}

function surveyReport(input: Pick<SubagentReportInput, "owner" | "target" | "requestId" | "output">): SubagentReportInput {
  return {
    ...input, agentId: "pilot", label: "Survey", runId: "sar_inventory", status: "done",
    text: `Subagent Survey (sar_inventory) finished with status done.\n\n${input.output}\n\nSee mage subagents status sar_inventory or mage subagents logs sar_inventory.`,
  };
}

it("wakes the owner's private thread and Main with one message per attempt", async () => {
  const { gateway, report } = await reportGateway({ multiUser: true });
  try {
    const threadId = await createThread(gateway, "alice");
    const owner = gateway.accountId("alice");
    gateway.script("Thread instruction received.", "Main result received.");
    const input: SubagentReportInput = {
      agentId: "pilot", owner, label: "Survey", requestId: "subagent:survey:1",
      runId: "sar_survey", status: "done", output: "Count complete.\nDONE",
      instruction: "Summarize the survey.\n\nSend the count.",
      text: "Subagent Survey (sar_survey) finished with status done.\nInstruction: Summarize the survey.\n\nSend the count.\n\nCount complete.\nDONE\n\nSee mage subagents status sar_survey or mage subagents logs sar_survey.",
      target: { threadId },
    };
    expect(await report(input)).toMatchObject({ status: "admitted", duplicate: false });
    expect(await report(input)).toEqual({ status: "admitted", duplicate: true });
    const thread = await gateway.waitForIdle("alice", "thread:" + threadId);
    expect(thread.items).toMatchObject([
      { role: "event", kind: "subagent", label: "Survey", run: "sar_survey", status: "done", text: "Count complete.",
        instruction: "Summarize the survey.\n\nSend the count." },
      { role: "assistant", text: "Thread instruction received." },
    ]);
    expect(gateway.requests[0]?.messages).toContainEqual(expect.objectContaining({
      role: "user", content: "[from Subagent Survey via web]\n" + input.text,
    }));
    expect((await gateway.waitForIdle("alice")).items).toEqual([]);
    const mainInput: SubagentReportInput = {
      agentId: "pilot", owner, target: "main", label: "Survey", runId: "sar_second", status: "done",
      requestId: "subagent:survey:2", output: "Second count complete.",
      text: "Subagent Survey (sar_second) finished with status done.\n\nSecond count complete.\n\nSee mage subagents status sar_second or mage subagents logs sar_second.",
    };
    expect(await report(mainInput)).toMatchObject({ status: "admitted", duplicate: false });
    expect((await gateway.waitForIdle("alice")).items).toMatchObject([
      { role: "event", kind: "subagent", label: "Survey", run: "sar_second", status: "done", text: "Second count complete." },
      { role: "assistant", text: "Main result received." },
    ]);
    expect(gateway.requests[1]?.messages).toContainEqual(expect.objectContaining({
      role: "user", content: "[from Subagent Survey via web]\n" + mainInput.text,
    }));
    expect((await gateway.waitForIdle("bob")).items).toEqual([]);
    expect(gateway.callCount()).toBe(2);
  } finally {
    await gateway.close();
  }
}, 20_000);

it("opens an indexed subagent report from before compaction through session_history", async () => {
  const { gateway, report } = await reportGateway({
    fixtureExtensions: [sessionHistoryExtension], extraYaml: "toolDeferral: { enabled: false }",
  });
  const text = "Subagent Survey (sar_archive) finished with status done.\n\nThe gate code is Periwinkle.\n\nSee mage subagents status sar_archive or mage subagents logs sar_archive.";
  try {
    gateway.script(
      { content: "The gate code was recorded.", usage: { input: 200 } },
      { content: "Archive ready. " + "crate ".repeat(1000), usage: { input: 5300 } },
      { content: "Archive verified.", usage: { input: 344 } },
    );
    expect(await report({ agentId: "pilot", owner: "local", target: "main", label: "Survey", runId: "sar_archive",
      status: "done", requestId: "subagent:archive:1", output: "The gate code is Periwinkle.", text,
    })).toMatchObject({ status: "admitted", duplicate: false });
    const { items: [item] } = await gateway.waitForIdle("local");
    expect(item).toMatchObject({ role: "event", kind: "subagent" });
    expect((await gateway.send("local", "Prepare the archive.", { clientSendId: "prepare" })).status).toBe(202);
    expect((await gateway.send("local", "Verify the archive.", { clientSendId: "verify" })).status).toBe(202);
    expect(JSON.stringify(gateway.requests.at(-1)?.messages)).toContain(`[${item!.id}]`);
    expect(JSON.stringify(gateway.requests.at(-1)?.messages)).not.toContain("The gate code was recorded.");

    gateway.script({ tool: "session_history", args: { action: "read", around: item!.id, role: "user" } }, "Archive report recovered.");
    expect((await gateway.send("local", "Recover the gate code report.", { clientSendId: "around" })).status).toBe(202);
    const result = gateway.requests.at(-1)?.messages.find(({ role }) => role === "toolResult");
    expect(result).toMatchObject({ toolName: "session_history", isError: false, content: [{ text: expect.stringMatching(
      new RegExp(`^\\[${item!.id}\\] user .*Subagent Survey \\(sar_archive\\)`, "m"),
    ) }] });
    expect(result?.content[0]).toMatchObject({ text: expect.stringContaining(text) });
  } finally {
    await gateway.close();
  }
}, 20_000);

it("keeps and digests a closed thread whose only input was a subagent report", async () => {
  const { gateway, report } = await reportGateway();
  try {
    const threadId = await createThread(gateway);
    gateway.script("The apple crates are sorted.");
    expect(await report({ agentId: "pilot", owner: "local", target: { threadId }, label: "Survey", runId: "sar_sort",
      status: "done", requestId: "subagent:sort:1", output: "Six crates sorted.",
      text: "Subagent Survey (sar_sort) finished with status done.\n\nSix crates sorted.\n\nSee mage subagents status sar_sort or mage subagents logs sar_sort.",
    })).toMatchObject({ status: "admitted", duplicate: false });
    await gateway.waitForIdle("local", "thread:" + threadId);
    expect((await gateway.request("local", `${threads}/${threadId}/close`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: '{"generation":1}',
    })).status).toBe(200);
    expect((await gateway.request("local", `${feedPath}?thread=${threadId}`)).status).toBe(200);
    expect((await gateway.waitForIdle("local")).items).toContainEqual(expect.objectContaining({
      role: "event", kind: "thread-closed", threadId, text: "The apple crates are sorted.",
    }));
    const memory = await (await gateway.request("local", "/api/agents/pilot/memory")).json();
    expect(memory.topics).toContainEqual(expect.objectContaining({
      kind: "digest", threadId, note: "The apple crates are sorted.",
    }));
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
      const request = surveyReport({ owner: gateway.accountId("alice"),
        target: { threadId: id }, requestId: `subagent:${id}:1`, output: "Inventory finished." });
      expect(await report(request)).toMatchObject({ status: "admitted", duplicate: false });
      expect(await report(request)).toEqual({ status: "admitted", duplicate: true });
      await gateway.waitForIdle("alice");
      expect(gateway.requests.at(-1)?.messages).toContainEqual(expect.objectContaining({
        role: "user", content: `[from Subagent Survey via web]\nThread ${id}:\n${request.text}`,
      }));
    }
    const main = await gateway.waitForIdle("alice");
    expect(main.items).toMatchObject([
      { role: "event", kind: "thread-closed" },
      { role: "event", kind: "thread-closed" },
      { role: "event", kind: "subagent", label: "Survey", run: "sar_inventory", status: "done", text: "Inventory finished." },
      { role: "assistant", text: "Received the closed thread result." },
      { role: "event", kind: "subagent", text: "Inventory finished." },
      { role: "assistant", text: "Received the deleted thread result." },
      { role: "event", kind: "subagent", text: "Inventory finished." },
      { role: "assistant", text: "Received the unavailable thread result." },
    ]);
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
    const request = surveyReport({ owner: "local", target: { threadId },
      requestId: "subagent:survey:deleted-during-admission", output: "Six seedlings counted." });
    pending = report(request);
    await entered.promise;
    const url = `${threads}/${threadId}`;
    expect((await gateway.request("local", url + "/close", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: '{"generation":1}',
    })).status).toBe(200);
    expect((await gateway.request("local", `${feedPath}?thread=${threadId}`)).status).toBe(404);
    hold.release();
    expect(await pending).toMatchObject({ status: "admitted", duplicate: false });
    expect((await gateway.waitForIdle("local")).items).toMatchObject([
      { role: "event", kind: "subagent", label: "Survey", text: "Six seedlings counted." },
      { role: "assistant", text: "Received in Main." },
    ]);
    expect(gateway.requests.at(-1)?.messages).toContainEqual(expect.objectContaining({
      role: "user", content: `[from Subagent Survey via web]\nThread ${threadId}:\n${request.text}`,
    }));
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
    const request = surveyReport({ owner: "local", target: "main", requestId: "subagent:survey:busy", output: "Six seedlings counted." });
    expect(await report(request)).toMatchObject({ status: "admitted", duplicate: false });
    const during = await (await gateway.request("local", feedPath)).json();
    expect(during.live?.toolCalls).toContainEqual(expect.objectContaining({ id: "inventory", status: "running" }));
    expect(gateway.callCount()).toBe(1);

    hold.release();
    const after = await gateway.waitForIdle("local");
    const nextInput = JSON.stringify(gateway.requests[1]?.messages);
    expect(nextInput).toContain("Start inventory.");
    expect(nextInput).toContain("Inventory released.");
    expect(gateway.requests[1]?.messages).toContainEqual(expect.objectContaining({
      role: "user", content: "[from Subagent Survey via web]\n" + request.text,
    }));
    expect(after.items.at(-2)).toMatchObject({ role: "event", kind: "subagent", text: "Six seedlings counted." });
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
    const request = surveyReport({ owner: "local", target: "main", requestId: "subagent:survey:review", output: "Six seedlings counted." });
    finished = report(request);
    const whileHeld = await Promise.race([finished, new Promise((resolve) => setTimeout(() => resolve("waiting"), 100))]);
    expect(whileHeld).toBe("waiting");
    const pending = await (await gateway.request("local", feedPath)).json();
    expect(JSON.stringify(pending)).not.toContain("Six seedlings counted.");

    hold.release();
    expect(await finished).toMatchObject({ status: "admitted", duplicate: false });
    expect((await gateway.waitForIdle("local")).items).toMatchObject([
      { role: "user", text: "Start inventory." },
      { role: "assistant", text: "Original inventory reply." },
      { role: "event", kind: "subagent", text: "Six seedlings counted." },
      { role: "assistant", text: "I read the later count." },
    ]);
    expect(gateway.requests.at(-1)?.messages).toContainEqual(expect.objectContaining({
      role: "user", content: "[from Subagent Survey via web]\n" + request.text,
    }));
  } finally {
    hold.release();
    await finished?.catch(() => {});
    await gateway.close();
  }
}, 20_000);

it("routes CLI subagent reports from Main to the resuming thread and back to Main", async () => {
  const { gateway } = await reportGateway({
    multiUser: true,
    fauxLimits: { contextWindow: 128_000 },
    extraYaml: "toolDeferral: { enabled: false }",
    extraConfig: { extensions: {
      subagents: {},
      multiUser: {
        enabled: true, autoApprove: true, emailAndPassword: { enabled: true },
        sessionSecret: "fixture-session-secret-for-durable-tests",
      },
    } },
    fixtureExtensions: async () => [(await import("@mage/extension-subagents")).subagentsExtension],
    async startChannels(context) {
      const { subagentsExtension } = await import("@mage/extension-subagents");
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
    vi.stubEnv("MAGE_API_URL", base);
    const { createTokenInProcess } = await import("../cli/user-token.js");
    const owner = gateway.accountId("alice");
    vi.stubEnv("MAGE_TOKEN", (await createTokenInProcess({ identifier: owner, dataDir: gateway.home })).token);
    const denied = await gateway.request("bob", "/api/subagents", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cli: "codex", cwd: gateway.home, label: "Wrong owner", prompt: "Count seedlings.",
        reportBack: { agentId: "pilot", owner, target: sessionId },
      }),
    });
    expect(denied.status).toBe(403);

    const cli = fileURLToPath(new URL("../cli/index.ts", import.meta.url));
    const subagents = (...args: string[]) => [
      process.execPath, "--conditions=development", "--import", createRequire(import.meta.url).resolve("tsx"),
      cli, "subagents", ...args, "--json",
    ].map((part) => "'" + part.replaceAll("'", "'\\''") + "'").join(" ");
    const command = subagents("start", "--label", "Seedlings", "--cwd", gateway.home, "--cli", "codex",
      "--prompt", "Count the seedlings.", "--report-back", "--report-instruction", "Summarize the count.",
    );
    gateway.script({ tool: "bash", args: { command } }, "Counting started.", "I recorded six seedlings.");

    expect((await gateway.send("alice", "Start a seedling count.", { clientSendId: "count" })).status).toBe(202);
    const first = await gateway.waitForIdle("alice");
    expect(first.items.at(-1)).toMatchObject({ role: "assistant", text: "Counting started." });
    const listing = await gateway.request("alice", "/api/subagents?cwd=" + encodeURIComponent(gateway.home));
    expect(listing.status).toBe(200);
    const { items: [run] } = await listing.json() as { items: { id: string; status: string; startedAt: string }[] };
    expect(run?.status).toBe("running");

    await fs.writeFile(release, "");
    await vi.waitFor(async () => {
      const feed = await gateway.waitForIdle("alice");
      expect(feed.items.slice(-2)).toMatchObject([
        {
          role: "event", kind: "subagent", label: "Seedlings", run: run.id, status: "done", attempt: run.startedAt,
          text: "Six seedlings counted.", instruction: "Summarize the count.",
        },
        { role: "assistant", text: "I recorded six seedlings." },
      ]);
    }, { timeout: 5_000 });
    expect(gateway.requests.at(-1)?.messages).toContainEqual(expect.objectContaining({
      role: "user",
      content: `[from Subagent Seedlings via web]\nSubagent Seedlings (${run.id}) finished with status done.\nInstruction: Summarize the count.\n\nSix seedlings counted.\n\nUse the subagent tool with action "status" or "logs" and runId "${run.id}".`,
    }));
    const mainBefore = (await gateway.waitForIdle("alice")).items;
    expect((await gateway.waitForIdle("alice", sessionId)).items).toEqual([]);

    await fs.rm(release);
    const resume = subagents("resume", run.id, "--prompt", "Check the seedling count.");
    gateway.script({ tool: "bash", args: { command: resume } }, "Checking in the thread.", "Thread received the count.");
    expect((await gateway.send("alice", "Check in this thread.", { sessionId, clientSendId: "check-thread" })).status).toBe(202);
    const requestsBeforeReport = gateway.requests.length;
    await fs.writeFile(release, "");
    await vi.waitFor(async () => {
      expect((await gateway.waitForIdle("alice", sessionId)).items.slice(-2)).toMatchObject([
        { role: "event", kind: "subagent", run: run.id, text: "Six seedlings counted." },
        { role: "assistant", text: "Thread received the count." },
      ]);
    }, { timeout: 5_000 });
    expect((await gateway.waitForIdle("alice")).items).toEqual(mainBefore);
    expect(gateway.requests).toHaveLength(requestsBeforeReport + 1);
    const threadAfter = (await gateway.waitForIdle("alice", sessionId)).items;

    await fs.rm(release);
    gateway.script({ tool: "bash", args: { command: resume } }, "Checking in Main.", "Main received the count.");
    expect((await gateway.send("alice", "Check again in Main.", { clientSendId: "check-main" })).status).toBe(202);
    await fs.writeFile(release, "");
    await vi.waitFor(async () => {
      expect((await gateway.waitForIdle("alice")).items.slice(-2)).toMatchObject([
        { role: "event", kind: "subagent", run: run.id, text: "Six seedlings counted." },
        { role: "assistant", text: "Main received the count." },
      ]);
    }, { timeout: 5_000 });
    expect((await gateway.waitForIdle("alice", sessionId)).items).toEqual(threadAfter);
  } finally {
    await fs.writeFile(release, "");
    await gateway.close();
  }
}, 45_000); // Includes three cold CLI process startups on CI.

it("keeps a replay in Main after its archived room becomes available again", async () => {
  const { gateway, report, roomTarget } = await reportGateway();
  const request = (path: string, init?: RequestInit) => gateway.request("local", path, init);
  try {
    const created = await request("/api/rooms", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Meadow survey", agentIds: ["pilot"] }),
    });
    expect(created.status).toBe(201);
    const { id } = await created.json();
    const room = "/api/rooms/" + id;
    const input = surveyReport({ owner: "local", target: roomTarget(id), requestId: "subagent:meadow:1", output: "Four trees." });
    expect((await request(room + "/archive", { method: "PUT" })).status).toBe(200);
    gateway.script("Survey saved to Main.");
    expect(await report(input)).toEqual({ status: "admitted", duplicate: false });
    expect((await gateway.waitForIdle("local")).items).toContainEqual(expect.objectContaining({ text: "Survey saved to Main." }));
    expect(JSON.stringify(gateway.requests[0]?.messages)).toContain("room is archived");
    expect((await request(room + "/archive", { method: "DELETE" })).status).toBe(200);
    expect(await report(input)).toEqual({ status: "admitted", duplicate: true });
    expect((await (await request(room + "/feed")).json()).items).toEqual([]);
    expect(gateway.callCount()).toBe(1);
  } finally { await gateway.close(); }
}, 15_000);

it("falls back to Main when the parent loses room membership after report admission", async () => {
  const { gateway, report, roomTarget } = await reportGateway();
  const request = (path: string, init?: RequestInit) => gateway.request("local", path, init);
  const started = latch();
  const finish = latch();
  try {
    const created = await request("/api/rooms", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Meadow survey", agentIds: ["pilot"] }),
    });
    expect(created.status).toBe(201);
    const { id } = await created.json();
    const room = "/api/rooms/" + id;
    const input = surveyReport({ owner: "local", target: roomTarget(id), requestId: "subagent:meadow:1", output: "Four trees." });
    gateway.script(async () => {
      started.release();
      await finish.promise;
      return "Room answer from the previous membership.";
    }, "Survey saved privately.");
    expect(await report(input)).toEqual({ status: "admitted", duplicate: false });
    await started.promise;
    expect((await request(room + "/agents/pilot", { method: "DELETE" })).status).toBe(200);
    finish.release();
    await vi.waitFor(async () => {
      expect((await (await request(feedPath)).json()).items).toContainEqual(expect.objectContaining({ text: "Survey saved privately." }));
    }, { timeout: 5000 });
    expect(JSON.stringify(gateway.requests.at(-1)?.messages)).toContain("agent membership changed");
    expect((await (await request(room + "/feed")).json()).items).toEqual([]);
  } finally {
    finish.release();
    await gateway.close();
  }
}, 15_000);

it("answers both distinct worker reports received during a busy room turn", async () => {
  const { gateway, report, roomTarget } = await reportGateway();
  const post = (body: object): RequestInit => ({
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const started = latch();
  const finish = latch();
  try {
    const created = await gateway.request("local", "/api/rooms", post({ name: "Meadow survey", agentIds: ["pilot"] }));
    expect(created.status).toBe(201);
    const { id } = await created.json();
    const room = "/api/rooms/" + id;
    const target = roomTarget(id);
    gateway.script(async () => {
      started.release();
      await finish.promise;
      return "The survey is underway.";
    }, "Both tallies arrived.");
    expect((await gateway.request("local", room + "/messages", post({ clientSendId: "survey", message: "@pilot Begin the survey." }))).status).toBe(200);
    await started.promise;
    const northern = surveyReport({ owner: "local", target, requestId: "subagent:north:1", output: "Four elms." });
    const southern = surveyReport({ owner: "local", target, requestId: "subagent:south:1", output: "Six oaks." });
    expect(await Promise.all([
      report({ ...northern, label: "North tally", status: "interrupted" }),
      report({ ...southern, label: "South tally" }),
    ])).toEqual([{ status: "admitted", duplicate: false }, { status: "admitted", duplicate: false }]);
    finish.release();
    await vi.waitFor(async () => {
      const feed = await (await gateway.request("local", room + "/feed")).json();
      expect(feed.items).toContainEqual(expect.objectContaining({ role: "assistant", text: "Both tallies arrived." }));
      expect(feed.items.filter((item: { kind?: string }) => item.kind === "subagent-completion")).toHaveLength(2);
      expect(feed.items).toContainEqual(expect.objectContaining({ kind: "subagent-completion", label: "North tally", status: "interrupted" }));
      expect(JSON.stringify(feed)).not.toMatch(/Four elms|Six oaks/);
    }, { timeout: 5000 });
    const inputs = JSON.stringify(gateway.requests.at(-1)?.messages);
    expect(inputs).toContain("Four elms.");
    expect(inputs).toContain("Six oaks.");
  } finally {
    finish.release();
    await gateway.close();
  }
}, 15_000);
