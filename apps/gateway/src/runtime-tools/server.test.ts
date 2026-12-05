import { request } from "node:http";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { AgentConfigSchema, GatewayConfigSchema, type ExtensionAgentTool, type RuntimeMcp } from "@yoplai/shared";
import { setLoadedConfig } from "../config/index.js";
import { ExtensionRuntime } from "../extensions/runtime.js";
import type { SdkRunParams } from "../sdk/types.js";
import { legacyRuntimeTools } from "./legacy.js";
import { closeRuntimeToolServer, openRuntimeTools } from "./server.js";

const home = await vi.hoisted(async () => {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const os = await import("node:os");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runtime-tools-"));
  vi.stubEnv("YOPLAI_HOME", dir);
  return { remove: () => fs.rm(dir, { recursive: true, force: true }) };
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await home.remove();
});

function run(overrides: Partial<SdkRunParams> = {}, execute: ExtensionAgentTool["execute"] = () => "ready") {
  const agent = AgentConfigSchema.parse({ id: "reader", name: "Reader", sdk: "fixture", workspace: "." });
  setLoadedConfig(GatewayConfigSchema.parse({ agents: [agent] }));
  const extensionRuntime = new ExtensionRuntime();
  extensionRuntime.load([{
    id: "fixture", displayName: "Fixture", description: "Fixture", dependencies: [], routePrefixes: [],
    configSchema: z.object({}), validateConfig: () => ({ valid: true, errors: [] }),
    registerRoutes() {}, async start() {}, async stop() {}, capabilities: () => [],
    getAgentTools: () => [{
      name: "probe", description: "Check the turn identity", parameters: { type: "object", properties: {} },
      execute,
    }],
  }]);
  const params: SdkRunParams = {
    agent, agentId: agent.id, sessionId: "orchard", userId: "alice", message: "Check tools", workspaceDir: process.cwd(),
    extensionRuntime, abortSignal: new AbortController().signal, onEvent() {}, onHistoryEvent() {}, ...overrides,
  };
  return openRuntimeTools(params.abortSignal, () => legacyRuntimeTools(params));
}

function post(mcp: RuntimeMcp, method: string, params = {}, headers: Record<string, string> = {}) {
  return fetch(mcp.url, {
    method: "POST",
    headers: { authorization: `Bearer ${mcp.token}`, "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

afterEach(closeRuntimeToolServer);

it("reports a bridge-owned tool call before execution and returns its captured view", async () => {
  const onCall = vi.fn();
  const view = { server: "orchard", tool: "count", resourceUri: "ui://orchard/count" };
  let executedId: string | undefined;
  let callsAtExecution = 0;
  const bridge = openRuntimeTools(new AbortController().signal, async () => ({
    tools: [{
      name: "count", description: "Count trees", view,
      inputSchema: { type: "object", properties: { row: { type: "integer" } }, required: ["row"] },
      async call(args, id) {
        callsAtExecution = onCall.mock.calls.length;
        executedId = id;
        const { row } = args;
        args.row = 999;
        return { content: [{ type: "text", text: `Two trees in row ${row}.` }] };
      },
    }],
    resultView: (id) => id === executedId ? { ...view, recordId: "orchard-count" } : undefined,
  }), onCall);
  const mcp = await bridge.mcp();
  expect(await (await post(mcp, "tools/call", { name: "count", arguments: { row: "3" } })).json()).toEqual({
    jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "Two trees in row 3." }] },
  });
  expect(callsAtExecution).toBe(1);
  expect(executedId).toMatch(/^[a-f0-9-]{36}$/);
  expect(onCall.mock.calls).toEqual([
    [{ phase: "call", id: executedId, name: "count", arguments: { row: 3 }, view }],
    [{ phase: "result", id: executedId, name: "count", content: [{ type: "text", text: "Two trees in row 3." }], isError: false,
      view: { ...view, recordId: "orchard-count" } }],
  ]);
});

it("keeps native-ID, hidden, and unknown tool calls out of bridge events", async () => {
  const onCall = vi.fn();
  const bridge = openRuntimeTools(new AbortController().signal, async () => ({
    tools: [
      { name: "count", description: "Count trees", inputSchema: { type: "object" },
        async call(_args, id) { return { content: [{ type: "text", text: id }] }; } },
      { name: "turn_plan", description: "Plan the turn", inputSchema: { type: "object" }, hidden: true,
        async call() { return { content: [{ type: "text", text: "Plan saved" }] }; } },
    ],
    resultView: () => undefined,
  }), onCall);
  const mcp = await bridge.mcp();
  expect(await (await post(mcp, "tools/call", { name: "count", _meta: { "claudecode/toolUseId": "toolu_count" } })).json())
    .toMatchObject({ result: { content: [{ type: "text", text: "toolu_count" }] } });
  expect(await (await post(mcp, "tools/call", { name: "turn_plan" })).json())
    .toMatchObject({ result: { content: [{ type: "text", text: "Plan saved" }] } });
  expect(await (await post(mcp, "tools/call", { name: "missing" })).json()).toMatchObject({ error: { code: -32602 } });
  expect(onCall).not.toHaveBeenCalled();
});

it.each([
  { row: 3, error: "The orchard is closed.", executions: 1 },
  { row: "unknown", error: expect.stringContaining('Validation failed for tool "count"'), executions: 0 },
])("finishes a failed bridge-owned call for row $row", async ({ row, error, executions }) => {
  const onCall = vi.fn();
  const call = vi.fn(async () => { throw new Error("The orchard is closed."); });
  const bridge = openRuntimeTools(new AbortController().signal, async () => ({
    tools: [{
      name: "count", description: "Count trees", call,
      inputSchema: { type: "object", properties: { row: { type: "integer" } }, required: ["row"] },
    }],
    resultView: () => ({ server: "orchard", tool: "count", resourceUri: "ui://orchard/count", recordId: "orphan-view" }),
  }), onCall);
  const response = await post(await bridge.mcp(), "tools/call", { name: "count", arguments: { row } });
  const content = [{ type: "text", text: error }];
  expect(await response.json()).toMatchObject({ result: { content, isError: true } });
  expect(call).toHaveBeenCalledTimes(executions);
  expect(onCall).toHaveBeenCalledTimes(2);
  const id = onCall.mock.calls[0][0].id;
  expect(id).toEqual(expect.any(String));
  expect(onCall.mock.calls).toEqual([
    [{ phase: "call", id, name: "count", arguments: { row } }],
    [{ phase: "result", id, name: "count", content, isError: true }],
  ]);
});

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}

it("discovers the host tool inventory on loopback and scopes project tools to project chats", async () => {
  const direct = await run().mcp();
  const project = await run({ context: { kind: "web", project: { id: "orchard", instructions: "Track the orchard." } } }).mcp();
  expect(new URL(direct.url).hostname).toBe("127.0.0.1");
  expect(await (await post(direct, "initialize", { protocolVersion: "2025-03-26" })).json()).toMatchObject({
    jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
  });
  expect(await (await post(direct, "ping")).json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  const { result: { tools } } = await (await post(direct, "tools/list")).json();
  expect(tools).toContainEqual({ name: "probe", description: "Check the turn identity", inputSchema: { type: "object", properties: {} } });
  const names = tools.map(({ name }: { name: string }) => name);
  expect(names).toEqual(expect.arrayContaining(["send_file", "skill_save"]));
  for (const name of ["describe_image", "extract_document", "project_references_add"]) expect(names).not.toContain(name);
  const projectList = await (await post(project, "tools/list")).json();
  expect(projectList.result.tools).toContainEqual(expect.objectContaining({ name: "project_references_add" }));
});

it("binds every call to its token's run, and revokes that token and its active calls", async () => {
  const events: unknown[] = [];
  const started = latch();
  const interrupted = latch();
  const alice = run({ userId: "alice", actorUserId: "ada", actorKind: "eval", source: "web", onEvent: (event) => events.push(event) }, async (args, context) => {
    if (args && typeof args === "object" && "wait" in args) {
      context.signal?.addEventListener("abort", () => interrupted.resolve(), { once: true });
      started.resolve();
      await interrupted.promise;
    }
    context.emitProgress?.({ label: "Checked identity" });
    return [context.agent.id, context.userId, context.sessionId, context.actorUserId, context.run?.source, context.toolCallId].join("/");
  });
  const bob = run({ userId: "bob", sessionId: "garden" }, (_args, context) => context.userId + "/" + context.sessionId);
  const a = await alice.mcp();
  const b = await bob.mcp();
  const args = { name: "probe", arguments: { userId: "bob" }, _meta: { "claudecode/toolUseId": "toolu_starlight" } };
  expect(await (await post(a, "tools/call", args)).json()).toMatchObject({ result: { content: [{ type: "text", text: "reader/alice/orchard/ada/web/toolu_starlight" }] } });
  expect(events).toEqual([{ type: "progress", label: "Checked identity" }]);
  expect(await (await post(b, "tools/call", args)).json()).toMatchObject({ result: { content: [{ type: "text", text: "bob/garden" }] } });
  expect(await post(a, "tools/list", {}, { authorization: "" })).toHaveProperty("status", 401);
  expect(await post(a, "tools/list", {}, { authorization: "Bearer invented" })).toHaveProperty("status", 401);
  const badHost = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(a.url, { method: "POST", headers: { host: "rebind.example", authorization: `Bearer ${a.token}` } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    req.once("error", reject).end();
  });
  expect(badHost).toBe(403);
  const waiting = post(a, "tools/call", { ...args, arguments: { wait: true } });
  await started.promise;
  alice.close();
  await interrupted.promise;
  expect(await (await waiting).json()).toMatchObject({ result: { isError: true } });
  expect(events).toEqual([{ type: "progress", label: "Checked identity" }]);
  expect(await post(a, "tools/list")).toHaveProperty("status", 401);
  expect(await post(b, "tools/list")).toHaveProperty("status", 200);
});

it("reports tool failures to the model and rejects unknown tools and protocol methods", async () => {
  let calls = 0;
  const mcp = await run({}, () => { calls++; throw new Error("The orchard is closed."); }).mcp();
  expect(await (await post(mcp, "tools/call", { name: "probe" })).json()).toEqual({
    jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "The orchard is closed." }], isError: true },
  });
  expect(await (await post(mcp, "tools/call", { name: "missing" })).json()).toMatchObject({ error: { code: -32602 } });
  expect(await (await post(mcp, "server/discover")).json()).toMatchObject({ error: { code: -32601 } });
  const malformed = await fetch(mcp.url, {
    method: "POST", headers: { authorization: `Bearer ${mcp.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name: "probe" } }),
  });
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toMatchObject({ error: { code: -32600 } });
  expect(calls).toBe(1);
  expect(await fetch(mcp.url, {
    method: "POST", headers: { authorization: `Bearer ${mcp.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  })).toHaveProperty("status", 202);
  for (const method of ["GET", "DELETE"]) expect(await fetch(mcp.url, { method })).toHaveProperty("status", 405);
});

it("marks extension refusals as tool errors even when the tool has no output schema", async () => {
  const mcp = await run({}, () => ({ isError: true, message: "Reconnect the orchard account." })).mcp();
  expect(await (await post(mcp, "tools/call", { name: "probe" })).json()).toMatchObject({
    result: { isError: true, content: [{ type: "text", text: '{"isError":true,"message":"Reconnect the orchard account."}' }] },
  });
});
