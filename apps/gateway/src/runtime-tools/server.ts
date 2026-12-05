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
};

type ToolSource = {
  tools: RuntimeTool[];
  resultView(id: string): McpAppViewReference | undefined;
};

type ToolCallEvent =
  | { phase: "call"; id: string; name: string; arguments: Record<string, unknown>; view?: McpAppView }
  | { phase: "result"; id: string; name: string; content: unknown[]; isError: boolean; view?: McpAppViewReference };

type Run = {
  inventory(): Promise<Map<string, RuntimeTool>>;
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
export function openRuntimeTools(runSignal: AbortSignal, load: () => Promise<ToolSource>, onCall?: Run["onCall"]) {
  const controller = new AbortController();
  const signal = AbortSignal.any([runSignal, controller.signal]);
  let endpoint: Promise<RuntimeMcp> | undefined;
  let source: ToolSource | undefined;
  let tools: Map<string, RuntimeTool> | undefined;
  let pending: Promise<Map<string, RuntimeTool>> | undefined;

  function resolveTool(name: string, id: string, phase: "call"): RuntimeToolDisplay<McpAppView> | undefined;
  function resolveTool(name: string, id: string, phase: "result"): RuntimeToolDisplay<McpAppViewReference> | undefined;
  function resolveTool(name: string, id: string, phase: "call" | "result") {
    const tool = tools?.get(name);
    if (!tool || signal.aborted) return;
    const view = phase === "call" ? tool.view : source?.resultView(id);
    return { name, ...(view ? { view } : {}), ...(tool.hidden ? { hidden: true } : {}) };
  }

  const close = () => controller.abort();
  return {
    mcp() {
      signal.throwIfAborted();
      return endpoint ??= (async () => {
        const token = randomBytes(32).toString("base64url");
        const inventory = () => pending ??= load().then((loaded) => {
          source = loaded;
          return tools = new Map(loaded.tools.map((tool) => [tool.name, tool]));
        });
        runs.set(token, { signal, close, inventory, onCall, resultView: (id) => source?.resultView(id) });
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
        const inventory = await run.inventory();
        signal.throwIfAborted();
        return result({ tools: [...inventory.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      } catch { return fail(-32603, "Tool inventory unavailable"); }
    }
    case "tools/call": {
      const input = callSchema.safeParse(params);
      if (!input.success) return fail(-32602, "Invalid tool call");
      const { name, arguments: args, _meta } = input.data;
      const metaId = _meta?.["claudecode/toolUseId"];
      const cliId = typeof metaId === "string" && metaId ? metaId : undefined;
      const callId = cliId ?? randomUUID();
      let onCall: Run["onCall"];
      let outcome: ToolResult;
      try {
        const tool = (await run.inventory()).get(name);
        if (!tool) return fail(-32602, `Unknown tool: ${name}`);
        signal.throwIfAborted();
        onCall = cliId || tool.hidden ? undefined : run.onCall;
        let validated = args;
        try {
          validated = validateToolArguments({ ...tool, parameters: tool.inputSchema }, {
            type: "toolCall", id: callId, name, arguments: args as ToolCall["arguments"],
          }) as Record<string, unknown>;
        } finally {
          onCall?.({ phase: "call", id: callId, name, arguments: structuredClone(validated), view: tool.view });
        }
        outcome = await tool.call(validated, callId, signal);
        signal.throwIfAborted();
      } catch (error) {
        outcome = { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
      const { content, isError } = outcome;
      onCall?.({ phase: "result", id: callId, name, content, isError: !!isError, view: isError ? undefined : run.resultView(callId) });
      return result({ content, ...(isError ? { isError } : {}) });
    }
    default: return fail(-32601, "Method not found");
  }
}
