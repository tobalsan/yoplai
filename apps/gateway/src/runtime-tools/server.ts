import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { z } from "zod";
import type { McpAppView, McpAppViewReference, RuntimeMcp, RuntimeToolDisplay } from "@yoplai/shared";

type ToolResult = { content: unknown[]; isError?: boolean };

export type RuntimeTool = {
  name: string;
  description: string;
  inputSchema: object;
  call(args: Record<string, unknown>, id: string, signal: AbortSignal): Promise<ToolResult>;
  view?: McpAppView;
  hidden?: boolean;
  /** Eligible to leave `tools/list` first when the inventory exceeds the list budget. */
  deferred?: boolean;
  /** Server/extension label used by `tool_search`. */
  group?: string;
  aliases?: string[];
};

type ToolSource = {
  tools: RuntimeTool[];
  resultView(id: string): McpAppViewReference | undefined;
};

type ToolCallEvent =
  | { phase: "call"; id: string; name: string; arguments: Record<string, unknown>; view?: McpAppView; indirect?: true }
  | { phase: "result"; id: string; name: string; content: unknown[]; isError: boolean; view?: McpAppViewReference; indirect?: true };

type Run = {
  inventory(): Promise<Map<string, RuntimeTool>>;
  plan(): Promise<ToolPlan>;
  resultView: ToolSource["resultView"];
  onCall?: (event: ToolCallEvent) => void;
  signal: AbortSignal;
  close(): void;
};

const loopback = "127.0.0.1";
const supportedVersions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const requestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});
const callSchema = z.object({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).default({}),
  _meta: z.record(z.string(), z.unknown()).optional(),
});
const runs = new Map<string, Run>();
let listener: { server: ReturnType<typeof createServer>; url: Promise<string> } | undefined;

export const DEFAULT_MAX_LIST_BYTES = 32_768;
/** Clients such as Antigravity add their own per-tool framing to every listed tool. */
const LIST_ENTRY_OVERHEAD_BYTES = 200;
const SEARCH_DEFAULT_LIMIT = 10;
const SEARCH_MAX_LIMIT = 25;

type ListedTool = { name: string; description: string; inputSchema: object };
type ToolPlan = {
  listed: ListedTool[];
  deferred: RuntimeTool[];
  searchName: string;
  callName: string;
};

const searchArgs = z.object({ query: z.string(), limit: z.number().int().min(1).max(SEARCH_MAX_LIMIT).optional() });
const dispatchArgs = z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()).default({}) });
const listEntry = ({ name, description, inputSchema }: ListedTool): ListedTool => ({ name, description, inputSchema });
/**
 * The cap covers the serialized `tools/list` result object `{"tools":[...]}` (not the JSON-RPC envelope) plus
 * LIST_ENTRY_OVERHEAD_BYTES per tool. A list whose total equals the cap fits; one byte more spills.
 */
const EMPTY_LIST_BYTES = Buffer.byteLength('{"tools":[]}');
// Each entry costs its JSON, the per-tool allowance, and one comma; the first entry has no comma (refunded in the budget).
const listBytes = (entry: ListedTool) => Buffer.byteLength(JSON.stringify(listEntry(entry))) + LIST_ENTRY_OVERHEAD_BYTES + 1;

function metaName(base: string, taken: Set<string>) {
  if (!taken.has(base)) return base;
  for (let n = 0; ; n++) {
    const candidate = n === 0 ? `yoplai_${base}` : `yoplai_${base}_${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Single source of truth for which tools are listed eagerly and which are reachable only through the meta-tools. */
function planTools(tools: readonly RuntimeTool[], maxBytes: number): ToolPlan {
  const entryBudget = maxBytes - EMPTY_LIST_BYTES + 1;
  const taken = new Set(tools.map(({ name }) => name));
  const searchName = metaName("tool_search", taken);
  taken.add(searchName);
  const callName = metaName("tool_call", taken);
  const sized = tools.map((tool) => ({ tool, bytes: listBytes(tool) }));
  if (sized.reduce((sum, { bytes }) => sum + bytes, 0) <= entryBudget) {
    return { listed: tools.map(listEntry), deferred: [], searchName, callName };
  }
  const searchTool: ListedTool = {
    name: searchName,
    description: `Search deferred tools by name, group, or keywords and return their schemas for ${callName}. Use "*" to list groups.`,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: 'Keywords, tool name, or group; "*" lists groups' },
        limit: { type: "integer", minimum: 1, maximum: SEARCH_MAX_LIMIT, description: `Default ${SEARCH_DEFAULT_LIMIT}` },
      },
      required: ["query"],
    },
  };
  const callTool: ListedTool = {
    name: callName,
    description: `Call any tool by its exact name (use ${searchName} to find deferred tools and their schemas).`,
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, arguments: { type: "object" } },
      required: ["name"],
    },
  };
  const metaBytes = listBytes(searchTool) + listBytes(callTool);
  if (metaBytes > entryBudget) throw new RangeError("Tool list budget is too small for the deferral tools");
  const eager = sized.filter(({ tool }) => !tool.deferred);
  let eagerBytes = eager.reduce((sum, { bytes }) => sum + bytes, 0);
  const bySize = [...eager].sort((a, b) => b.bytes - a.bytes || a.tool.name.localeCompare(b.tool.name));
  const spilled = new Set<RuntimeTool>();
  for (const { tool, bytes } of bySize) {
    if (eagerBytes + metaBytes <= entryBudget) break;
    spilled.add(tool);
    eagerBytes -= bytes;
  }
  return {
    listed: [
      ...eager.filter(({ tool }) => !spilled.has(tool)).map(({ tool }) => listEntry(tool)),
      searchTool, callTool,
    ],
    deferred: tools.filter((tool) => tool.deferred || spilled.has(tool)),
    searchName, callName,
  };
}

function summarizePlan(plan: ToolPlan) {
  if (!plan.deferred.length) return;
  return [
    `${plan.deferred.length} tools are deferred and not listed directly. Call \`${plan.searchName}\` with a query to inspect their parameters, then invoke them with \`${plan.callName}\` ({ name, arguments }).`,
    `Deferred groups: ${groupCounts(plan.deferred).map(([group, count]) => `${group} (${count})`).join(", ")}.`,
  ].join("\n");
}

const groupOf = ({ group }: RuntimeTool) => group ?? "other";

function groupCounts(tools: readonly RuntimeTool[]) {
  const counts = new Map<string, number>();
  for (const tool of tools) counts.set(groupOf(tool), (counts.get(groupOf(tool)) ?? 0) + 1);
  return [...counts].sort(([a], [b]) => a.localeCompare(b));
}

const words = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

function searchTools(deferred: readonly RuntimeTool[], query: string, limit: number) {
  const tokens = words(query);
  if (!tokens.length || query.trim() === "*") {
    return { groups: Object.fromEntries(groupCounts(deferred)) };
  }
  const wanted = query.trim().toLowerCase();
  const scored: { tool: RuntimeTool; score: number; exact: boolean }[] = [];
  for (const tool of deferred) {
    const name = tool.name.toLowerCase();
    const group = (groupOf(tool)).toLowerCase();
    const aliases = (tool.aliases ?? []).join(" ").toLowerCase();
    const description = tool.description.toLowerCase();
    const exact = name === wanted;
    let score = 0;
    let all = true;
    for (const token of tokens) {
      const points = (name.includes(token) ? 4 : 0) + (group === token || words(group).includes(token) ? 4 : 0) +
        (aliases.includes(token) ? 2 : 0) + (description.includes(token) ? 1 : 0);
      if (!points) { all = false; break; }
      score += points;
    }
    if (all || exact) scored.push({ tool, score, exact });
  }
  scored.sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score || a.tool.name.localeCompare(b.tool.name));
  return { tools: scored.slice(0, limit).map(({ tool }) => listEntry(tool)), total: scored.length };
}

function listenerUrl() {
  if (listener) return listener.url;
  const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.destroyed && !response.headersSent) response.writeHead(500).end();
    });
  });
  const url = new Promise<string>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, loopback, () => {
      const address = server.address();
      if (address && typeof address !== "string") resolve(`http://${address.address}:${address.port}/mcp`);
    });
  }).catch((error: unknown) => {
    if (listener?.server === server) listener = undefined;
    throw error;
  });
  listener = { server, url };
  return url;
}

export async function closeRuntimeToolServer() {
  const active = listener;
  if (!active) return;
  listener = undefined;
  for (const run of runs.values()) run.close();
  try { await active.url; } catch { return; }
  await new Promise<void>((resolve) => {
    active.server.close(() => resolve());
    active.server.closeAllConnections();
  });
}

/** A turn owns one lazily opened endpoint and one immutable inventory. */
export function openRuntimeTools(runSignal: AbortSignal, load: () => Promise<ToolSource>, onCall?: Run["onCall"],
  options: { maxListBytes?: number } = {}) {
  const controller = new AbortController();
  const signal = AbortSignal.any([runSignal, controller.signal]);
  let endpoint: Promise<RuntimeMcp> | undefined;
  let source: ToolSource | undefined;
  let tools: Map<string, RuntimeTool> | undefined;
  let pending: Promise<Map<string, RuntimeTool>> | undefined;
  let planned: Promise<ToolPlan> | undefined;
  let plan: ToolPlan | undefined;
  const inventory = () => pending ??= load().then((loaded) => {
    source = loaded;
    return tools = new Map(loaded.tools.map((tool) => [tool.name, tool]));
  });
  const getPlan = () => planned ??= inventory().then((map) =>
    plan = planTools([...map.values()], options.maxListBytes ?? DEFAULT_MAX_LIST_BYTES));

  function resolveTool(name: string, id: string, phase: "call"): RuntimeToolDisplay<McpAppView> | undefined;
  function resolveTool(name: string, id: string, phase: "result"): RuntimeToolDisplay<McpAppViewReference> | undefined;
  function resolveTool(name: string, id: string, phase: "call" | "result") {
    if (signal.aborted) return;
    if (plan?.deferred.length && (name === plan.searchName || name === plan.callName)) return { name, hidden: true };
    const tool = tools?.get(name);
    if (!tool) return;
    const view = phase === "call" ? tool.view : source?.resultView(id);
    return { name, ...(view ? { view } : {}), ...(tool.hidden ? { hidden: true } : {}) };
  }

  const close = () => controller.abort();
  return {
    async hiddenNames() {
      signal.throwIfAborted();
      const [map, plan] = await Promise.all([inventory(), getPlan()]);
      signal.throwIfAborted();
      const hidden = [...map.values()].filter((tool) => tool.hidden).map((tool) => tool.name);
      if (plan.deferred.length) hidden.push(plan.searchName, plan.callName);
      return hidden;
    },
    async summary() {
      signal.throwIfAborted();
      return summarizePlan(await getPlan());
    },
    mcp() {
      signal.throwIfAborted();
      return endpoint ??= (async () => {
        const token = randomBytes(32).toString("base64url");
        runs.set(token, { signal, close, inventory, plan: getPlan, onCall, resultView: (id) => source?.resultView(id) });
        signal.addEventListener("abort", () => runs.delete(token), { once: true });
        try {
          const url = await listenerUrl();
          signal.throwIfAborted();
          return { url, token, resolveTool };
        } catch (error) {
          close();
          throw error;
        }
      })();
    },
    close,
  };
}

async function handle(request: IncomingMessage, response: ServerResponse) {
  const port = request.socket.localPort;
  const origins = [`http://${loopback}:${port}`, `http://localhost:${port}`];
  if (!origins.includes(`http://${request.headers.host}`) ||
      (request.headers.origin !== undefined && !origins.includes(request.headers.origin))) {
    response.writeHead(403).end();
    return;
  }
  if (request.url !== "/mcp") { response.writeHead(404).end(); return; }
  if (request.method !== "POST") { response.writeHead(405, { Allow: "POST" }).end(); return; }
  const token = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/i)?.[1];
  const run = token && runs.get(token);
  if (!run) { response.writeHead(401, { "WWW-Authenticate": "Bearer" }).end(); return; }

  const call = new AbortController();
  response.once("close", () => { if (!response.writableFinished) call.abort(); });
  const signal = AbortSignal.any([call.signal, run.signal]);
  const send = (payload: unknown, status = 200) => {
    if (response.destroyed) return;
    const body = JSON.stringify(payload);
    response.writeHead(status, { "Content-Type": "application/json" }).end(body);
  };
  let id: string | number | null = null;
  const fail = (code: number, message: string, status = 200) => send({ jsonrpc: "2.0", id, error: { code, message } }, status);
  const result = (value: unknown) => send({ jsonrpc: "2.0", id, result: value });
  const chunks: Buffer[] = [];
  let length = 0;
  let value: unknown;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
      length += chunk.length;
      if (length > 1024 * 1024) { response.writeHead(413, { Connection: "close" }).end(); return; }
      chunks.push(chunk);
    }
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch { return fail(-32700, "Parse error", 400); }
  if (run.signal.aborted) { response.writeHead(401).end(); return; }
  if (signal.aborted) return;
  const parsed = requestSchema.safeParse(value);
  if (!parsed.success) return fail(-32600, "Invalid request", 400);
  const { method, params } = parsed.data;
  id = parsed.data.id ?? null;
  if (method.startsWith("notifications/")) {
    if (parsed.data.id !== undefined) return fail(-32600, "Invalid request", 400);
    response.writeHead(202).end();
    return;
  }
  if (id === null) return fail(-32600, "Invalid request", 400);
  switch (method) {
    case "initialize": {
      const version = params?.protocolVersion;
      return result({
        protocolVersion: typeof version === "string" && supportedVersions.includes(version) ? version : supportedVersions[0],
        capabilities: { tools: {} },
        serverInfo: { name: "yoplai", version: "1.0.0" },
      });
    }
    case "ping": return result({});
    case "tools/list": {
      try {
        const { listed } = await run.plan();
        signal.throwIfAborted();
        return result({ tools: listed });
      } catch { return fail(-32603, "Tool inventory unavailable"); }
    }
    case "tools/call": {
      const input = callSchema.safeParse(params);
      if (!input.success) return fail(-32602, "Invalid tool call");
      const { name, arguments: args, _meta } = input.data;
      const metaId = _meta?.["claudecode/toolUseId"];
      const cliId = typeof metaId === "string" && metaId ? metaId : undefined;
      const callId = cliId ?? randomUUID();
      let plan: ToolPlan;
      let inventory: Map<string, RuntimeTool>;
      try {
        inventory = await run.inventory();
        plan = await run.plan();
        signal.throwIfAborted();
      } catch (error) {
        return result({ content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true });
      }
      const text = (message: string, isError = true): ToolResult => ({ content: [{ type: "text", text: message }], ...(isError ? { isError } : {}) });
      if (plan.deferred.length && name === plan.searchName) {
        const search = searchArgs.safeParse(args);
        if (!search.success) return result(text(search.error.message));
        const { query, limit = SEARCH_DEFAULT_LIMIT } = search.data;
        return result(text(JSON.stringify(searchTools(plan.deferred, query, limit)), false));
      }
      const viaMeta = plan.deferred.length > 0 && name === plan.callName;
      let targetName = name;
      let targetArgs = args;
      if (viaMeta) {
        const call = dispatchArgs.safeParse(args);
        if (!call.success) return result(text(call.error.message));
        ({ name: targetName, arguments: targetArgs } = call.data);
        if (targetName === plan.searchName || targetName === plan.callName) {
          return result(text(`${targetName} cannot be called through ${plan.callName}; call it directly.`));
        }
        if (!inventory.has(targetName)) return result(text(`Unknown tool: ${targetName}. Call ${plan.searchName} to find available tools.`));
      }
      let onCall: Run["onCall"];
      let outcome: ToolResult;
      const marker = viaMeta ? { indirect: true as const } : {};
      try {
        const tool = inventory.get(targetName);
        if (!tool) return fail(-32602, `Unknown tool: ${name}`);
        onCall = (cliId && !viaMeta) || tool.hidden ? undefined : run.onCall;
        let validated = targetArgs;
        try {
          validated = validateToolArguments({ ...tool, parameters: tool.inputSchema }, {
            type: "toolCall", id: callId, name: targetName, arguments: targetArgs as ToolCall["arguments"],
          }) as Record<string, unknown>;
        } catch (error) {
          if (viaMeta) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`${message}\nInput schema for ${targetName}: ${JSON.stringify(tool.inputSchema)}`);
          }
          throw error;
        } finally {
          onCall?.({ phase: "call", id: callId, name: targetName, arguments: structuredClone(validated), view: tool.view, ...marker });
        }
        outcome = await tool.call(validated, callId, signal);
        signal.throwIfAborted();
      } catch (error) {
        outcome = text(error instanceof Error ? error.message : String(error));
      }
      const { content, isError } = outcome;
      onCall?.({ phase: "result", id: callId, name: targetName, content, isError: !!isError, view: isError ? undefined : run.resultView(callId), ...marker });
      return result({ content, ...(isError ? { isError } : {}) });
    }
    default: return fail(-32601, "Method not found");
  }
}
