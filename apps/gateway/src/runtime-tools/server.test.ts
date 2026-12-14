import { request } from "node:http";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { AgentConfigSchema, GatewayConfigSchema, type ExtensionAgentTool, type RuntimeMcp } from "@yoplai/shared";
import { setLoadedConfig } from "../config/index.js";
import { ExtensionRuntime } from "../extensions/runtime.js";
import type { SdkRunParams } from "../sdk/types.js";
import { legacyRuntimeTools } from "./legacy.js";
import { closeRuntimeToolServer, openRuntimeTools, type RuntimeTool } from "./server.js";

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

function bulkyTool(name: string, extra: Partial<RuntimeTool> = {}, padding = 0): RuntimeTool {
  return {
    name, description: `Tool ${name}`,
    inputSchema: {
      type: "object", properties: { id: { type: "integer" }, note: { type: "string", description: "x".repeat(padding) } },
      required: ["id"],
    },
    async call(args) { return { content: [{ type: "text", text: `${name}:${JSON.stringify(args)}` }] }; },
    ...extra,
  };
}

function bulkyInventory() {
  const linear = Array.from({ length: 76 }, (_, n) => bulkyTool(`mcp__linear__tool_${n}`, { deferred: true, group: "linear" }, 1500));
  linear.push(bulkyTool("mcp__linear__save_issue", { deferred: true, group: "linear", description: "Create or update a Linear issue" }, 1500));
  return [bulkyTool("probe"), ...linear];
}

const listOf = async (mcp: RuntimeMcp) => ((await (await post(mcp, "tools/list")).json()) as { result: { tools: { name: string }[] } }).result.tools;
const callOf = async (mcp: RuntimeMcp, name: string, args = {}) => (await (await post(mcp, "tools/call", { name, arguments: args })).json()) as
  { result?: { content: { text: string }[]; isError?: boolean }; error?: unknown };

it("lists every tool directly and summarizes nothing when the inventory fits the budget", async () => {
  const tools = [bulkyTool("a"), bulkyTool("b", { deferred: true })];
  const bridge = openRuntimeTools(new AbortController().signal, async () => ({ tools, resultView: () => undefined }));
  const mcp = await bridge.mcp();
  expect((await listOf(mcp)).map(({ name }) => name)).toEqual(["a", "b"]);
  expect(await bridge.summary()).toBeUndefined();
});

it("defers marked tools of an over-budget inventory behind tool_search and tool_call within the byte budget", async () => {
  const tools = bulkyInventory();
  const bridge = openRuntimeTools(new AbortController().signal, async () => ({ tools, resultView: () => undefined }));
  const mcp = await bridge.mcp();
  const body = await (await post(mcp, "tools/list")).text();
  const names = (JSON.parse(body).result.tools as { name: string }[]).map(({ name }) => name);
  expect(names).toEqual(["probe", "tool_search", "tool_call"]);
  expect(Buffer.byteLength(body) + names.length * 200).toBeLessThan(32_768);
  expect(await bridge.summary()).toMatch(/tool_search.*tool_call[\s\S]*linear \(77\)/);
  const grouped = JSON.parse((await callOf(mcp, "tool_search", { query: "linear", limit: 3 })).result!.content[0]!.text);
  expect(grouped.tools).toHaveLength(3);
  expect(grouped.total).toBe(77);
  const keyword = JSON.parse((await callOf(mcp, "tool_search", { query: "save issue" })).result!.content[0]!.text);
  expect(keyword.tools[0]).toMatchObject({ name: "mcp__linear__save_issue", inputSchema: { required: ["id"] } });
  const browse = JSON.parse((await callOf(mcp, "tool_search", { query: "*" })).result!.content[0]!.text);
  expect(browse).toEqual({ groups: { linear: 77 } });
  expect((await callOf(mcp, "tool_search", {})).result?.isError).toBe(true);
});

it("spills the largest eager tools into the deferred pool when deferred tools alone do not fit", async () => {
  const tools = [bulkyTool("small"), bulkyTool("huge", {}, 4000), bulkyTool("big", {}, 2000), bulkyTool("tiny", { deferred: true })];
  const mcp = await openRuntimeTools(new AbortController().signal, async () => ({ tools, resultView: () => undefined }), undefined,
    { maxListBytes: 2000 }).mcp();
  const names = (await listOf(mcp)).map(({ name }) => name);
  expect(names).toContain("small");
  expect(names).toEqual(["small", "tool_search", "tool_call"]);
  const found = JSON.parse((await callOf(mcp, "tool_search", { query: "huge" })).result!.content[0]!.text);
  expect(found.tools.map(({ name }: { name: string }) => name)).toEqual(["huge"]);
  expect((await callOf(mcp, "huge", { id: 1 })).result?.content[0]?.text).toBe('huge:{"id":1}');
});

it("lists only meta-tools when even the smallest tool cannot fit with them, and still reaches every tool", async () => {
  const tools = [bulkyTool("only", {}, 3000)];
  const mcp = await openRuntimeTools(new AbortController().signal, async () => ({ tools, resultView: () => undefined }), undefined,
    { maxListBytes: 1200 }).mcp();
  expect((await listOf(mcp)).map(({ name }) => name)).toEqual(["tool_search", "tool_call"]);
  expect((await callOf(mcp, "tool_call", { name: "only", arguments: { id: 2 } })).result?.content[0]?.text).toBe('only:{"id":2}');
});

it("calls a deferred tool through tool_call with real-name events, coerced arguments and views", async () => {
  const onCall = vi.fn();
  const view = { server: "linear", tool: "save_issue", resourceUri: "ui://linear/issue" };
  let executedId: string | undefined;
  const tools = [bulkyTool("probe"), bulkyTool("mcp__linear__save_issue", {
    deferred: true, group: "linear", view, async call(args, id) { executedId = id; return { content: [{ type: "text", text: `saved ${args.id}` }] }; },
  }, 40_000)];
  const mcp = await openRuntimeTools(new AbortController().signal, async () => ({
    tools, resultView: (id) => id === executedId ? { ...view, recordId: "r1" } : undefined,
  }), onCall).mcp();
  const out = await callOf(mcp, "tool_call", { name: "mcp__linear__save_issue", arguments: { id: "7" } });
  expect(out.result).toEqual({ content: [{ type: "text", text: "saved 7" }] });
  expect(onCall.mock.calls.map(([event]) => event)).toEqual([
    { phase: "call", id: executedId, name: "mcp__linear__save_issue", arguments: { id: 7 }, view, indirect: true },
    { phase: "result", id: executedId, name: "mcp__linear__save_issue", content: [{ type: "text", text: "saved 7" }], isError: false, view: { ...view, recordId: "r1" }, indirect: true },
  ]);
  onCall.mockClear();
  await (await post(mcp, "tools/call", { name: "tool_call", arguments: { name: "mcp__linear__save_issue", arguments: { id: 9 } }, _meta: { "claudecode/toolUseId": "toolu_1" } })).json();
  expect(onCall.mock.calls.map(([event]) => [event.phase, event.name, event.indirect])).toEqual([
    ["call", "mcp__linear__save_issue", true], ["result", "mcp__linear__save_issue", true],
  ]);
  onCall.mockClear();
  await (await post(mcp, "tools/call", { name: "mcp__linear__save_issue", arguments: { id: 9 }, _meta: { "claudecode/toolUseId": "toolu_2" } })).json();
  expect(onCall).not.toHaveBeenCalled();
  // Direct calls to deferred tools keep working.
  expect((await callOf(mcp, "mcp__linear__save_issue", { id: 8 })).result?.content[0]?.text).toBe("saved 8");
});

it("returns the target schema on tool_call validation errors and rejects unknown and recursive targets", async () => {
  const onCall = vi.fn();
  let calls = 0;
  const tools = [bulkyTool("probe"), bulkyTool("deferred_one", { deferred: true, async call() { calls++; return { content: [] }; } }, 40_000)];
  const mcp = await openRuntimeTools(new AbortController().signal, async () => ({ tools, resultView: () => undefined }), onCall).mcp();
  const invalid = (await callOf(mcp, "tool_call", { name: "deferred_one", arguments: {} })).result!;
  expect(invalid.isError).toBe(true);
  expect(invalid.content[0]!.text).toContain("Input schema for deferred_one:");
  expect(invalid.content[0]!.text).toContain('"required":["id"]');
  const unknown = (await callOf(mcp, "tool_call", { name: "nope" })).result!;
  expect(unknown).toMatchObject({ isError: true });
  expect(unknown.content[0]!.text).toContain("tool_search");
  for (const target of ["tool_search", "tool_call"]) {
    expect((await callOf(mcp, "tool_call", { name: target, arguments: { query: "x" } })).result?.isError).toBe(true);
  }
  expect(calls).toBe(0);
  expect(onCall.mock.calls.map(([event]) => event.phase)).toEqual(["call", "result"]);
});

it("reserves noncolliding meta-tool names when real tools use tool_search or tool_call", async () => {
  const tools = [bulkyTool("tool_search"), bulkyTool("tool_call", { deferred: true }, 40_000)];
  const bridge = openRuntimeTools(new AbortController().signal, async () => ({ tools, resultView: () => undefined }));
  const mcp = await bridge.mcp();
  expect((await listOf(mcp)).map(({ name }) => name)).toEqual(["tool_search", "yoplai_tool_search", "yoplai_tool_call"]);
  expect(await bridge.summary()).toContain("`yoplai_tool_search`");
  expect(await bridge.summary()).toContain("`yoplai_tool_call`");
  expect((await callOf(mcp, "tool_search", { id: 1 })).result?.content[0]?.text).toBe('tool_search:{"id":1}');
  expect((await callOf(mcp, "yoplai_tool_call", { name: "tool_call", arguments: { id: 3 } })).result?.content[0]?.text).toBe('tool_call:{"id":3}');
});

it("resolves real tool names for deferred tools", async () => {
  const tools = [bulkyTool("probe"), bulkyTool("deferred_one", { deferred: true, hidden: true }, 40_000)];
  const bridge = openRuntimeTools(new AbortController().signal, async () => ({ tools, resultView: () => undefined }));
  const mcp = await bridge.mcp();
  await listOf(mcp);
  expect(mcp.resolveTool("deferred_one", "x", "call")).toMatchObject({ name: "deferred_one", hidden: true });
  expect(mcp.resolveTool("tool_call", "x", "call")).toEqual({ name: "tool_call", hidden: true });
  expect(mcp.resolveTool("tool_search", "x", "result")).toEqual({ name: "tool_search", hidden: true });
});

it("fits a list whose result object plus 200 bytes per tool equals the cap and spills at one byte over", async () => {
  const { name, inputSchema } = bulkyTool("boundary");
  const description = "é".repeat(10);
  const baseBytes = Buffer.byteLength(JSON.stringify({ tools: [{ name, description, inputSchema }] })) + 200;
  const atCap = description + "x".repeat(32_768 - baseBytes);
  for (const [padding, expected] of [[atCap, [name]], [atCap + "x", ["tool_search", "tool_call"]]] as const) {
    const mcp = await openRuntimeTools(new AbortController().signal, async () => ({
      tools: [bulkyTool(name, { description: padding })], resultView: () => undefined,
    })).mcp();
    const { result } = await (await post(mcp, "tools/list")).json();
    expect(result.tools.map((tool: { name: string }) => tool.name)).toEqual(expected);
    const bytes = Buffer.byteLength(JSON.stringify(result)) + result.tools.length * 200;
    if (padding === atCap) expect(bytes).toBe(32_768);
    else expect(bytes).toBeLessThan(32_768);
  }
});

it("returns an exact tool name first even when the search limit would truncate it alphabetically", async () => {
  const tools = [
    ...Array.from({ length: 26 }, (_, n) => bulkyTool(`a_zeta_${n}`, { deferred: true, group: "g" })),
    bulkyTool("zeta", { deferred: true, group: "g" }, 40_000),
  ];
  const mcp = await openRuntimeTools(new AbortController().signal, async () => ({ tools, resultView: () => undefined })).mcp();
  const found = JSON.parse((await callOf(mcp, "tool_search", { query: "  ZeTa ", limit: 25 })).result!.content[0]!.text);
  expect(found.tools).toHaveLength(25);
  expect(found.tools[0].name).toBe("zeta");
  expect(found.total).toBe(27);
});

it("searches ungrouped deferred tools by the advertised other group", async () => {
  const tools = [bulkyTool("probe"), bulkyTool("loose", {}, 40_000)];
  const mcp = await openRuntimeTools(new AbortController().signal, async () => ({ tools, resultView: () => undefined })).mcp();
  expect((await listOf(mcp)).map(({ name }) => name)).toEqual(["probe", "tool_search", "tool_call"]);
  expect(JSON.parse((await callOf(mcp, "tool_search", { query: "*" })).result!.content[0]!.text)).toEqual({ groups: { other: 1 } });
  const found = JSON.parse((await callOf(mcp, "tool_search", { query: "other" })).result!.content[0]!.text);
  expect(found.tools.map(({ name }: { name: string }) => name)).toEqual(["loose"]);
});

it("suppresses events for a hidden deferred tool called through tool_call with a native tool-use id", async () => {
  const onCall = vi.fn();
  let executedId: string | undefined;
  const tools = [bulkyTool("probe"), bulkyTool("secret", {
    deferred: true, hidden: true, async call(_args, id) { executedId = id; return { content: [{ type: "text", text: "ok" }] }; },
  }, 40_000)];
  const mcp = await openRuntimeTools(new AbortController().signal, async () => ({ tools, resultView: () => undefined }), onCall).mcp();
  const out = await (await post(mcp, "tools/call", {
    name: "tool_call", arguments: { name: "secret", arguments: { id: 1 } }, _meta: { "claudecode/toolUseId": "toolu_hidden" },
  })).json() as { result: unknown };
  expect(out.result).toEqual({ content: [{ type: "text", text: "ok" }] });
  expect(executedId).toBe("toolu_hidden");
  expect(onCall).not.toHaveBeenCalled();
});

it("runs a native subagent through the CLI bridge and stops it when the HTTP client disconnects", async () => {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const { CONFIG_DIR } = await import("../config/index.js");
  const { bindExtensionContext, createExtensionContext } = await import("../extensions/context.js");
  const { subagentsExtension } = await import("@yoplai/extension-subagents");
  const bin = path.join(CONFIG_DIR, "native-bin");
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, "codex"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
  const priorPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + (priorPath ?? "");
  const agent = AgentConfigSchema.parse({ id: "counter", name: "Counter", sdk: "fixture", workspace: CONFIG_DIR });
  const config = GatewayConfigSchema.parse({ agents: [agent], extensions: {
    subagents: { profiles: [{ name: "Surveyor", cli: "codex" }] },
  } });
  setLoadedConfig(config);
  const extensionRuntime = new ExtensionRuntime();
  extensionRuntime.load([subagentsExtension]);
  await subagentsExtension.start(bindExtensionContext(createExtensionContext(config), subagentsExtension));
  const turn = new AbortController();
  const client = new AbortController();
  const params: SdkRunParams = {
    agent, agentId: agent.id, sessionId: "durable-main", message: "Count trees.", workspaceDir: CONFIG_DIR,
    extensionRuntime, abortSignal: turn.signal, onEvent() {}, onHistoryEvent() {},
  };
  const bridge = openRuntimeTools(turn.signal, () => legacyRuntimeTools(params));
  const mcp = await bridge.mcp();
  try {
    expect(await (await post(mcp, "tools/list")).json()).toMatchObject({
      result: { tools: expect.arrayContaining([expect.objectContaining({ name: "subagent" })]) },
    });
    const args = { action: "start", profile: "Surveyor", label: "Inventory", prompt: "Count trees." };
    const call = (args: object) => post(mcp, "tools/call", { name: "subagent", arguments: args });
    const denied = await (await call({ ...args, mode: "async" })).json();
    expect(denied).toMatchObject({
      result: { isError: true, content: [{ type: "text", text: expect.stringContaining('call again with mode \\"sync\\"') }] },
    });
    const waiting = fetch(mcp.url, {
      method: "POST", signal: client.signal,
      headers: { authorization: `Bearer ${mcp.token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "subagent", arguments: args } }),
    });
    const disconnected = expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    const list = async () => {
      const body = await (await call({ action: "list" })).json() as { result: { content: { text: string }[] } };
      return JSON.parse(body.result.content[0].text);
    };
    await vi.waitFor(async () => {
      expect(await list()).toMatchObject({ items: [{ label: "Inventory", status: "running" }] });
    });
    client.abort();
    await disconnected;
    await vi.waitFor(async () => {
      expect(await list()).toMatchObject({ items: [{ label: "Inventory", status: "interrupted" }] });
    });
    const sandboxed = AgentConfigSchema.parse({ ...agent, sandbox: { enabled: true } });
    const sandboxBridge = openRuntimeTools(turn.signal, () => legacyRuntimeTools({ ...params, agent: sandboxed }));
    try {
      const inventory = await (await post(await sandboxBridge.mcp(), "tools/list")).json() as {
        result: { tools: { name: string }[] };
      };
      expect(inventory.result.tools.map(({ name }) => name)).not.toContain("subagent");
    } finally {
      sandboxBridge.close();
    }
  } finally {
    client.abort();
    bridge.close();
    await subagentsExtension.stop();
    if (priorPath === undefined) delete process.env.PATH;
    else process.env.PATH = priorPath;
  }
});
