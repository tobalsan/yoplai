import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ContainerInput } from "@mage/shared";
import { gatewayTool } from "../gateway-tool.js";
import { createToolContext } from "./tool-context.js";

const input = {
  gatewayUrl: "http://gateway:3000",
  agentToken: "test-token",
  agentId: "agent",
  sessionId: "session",
  runId: "run",
} as ContainerInput;

function createTool(turnDeadlineAt?: number, outputSchema?: Record<string, unknown>) {
  const tool = gatewayTool(
    { ...input, turnDeadlineAt },
    "test.tool",
    "Test",
    "Test tool",
    {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
    },
    new Set(),
    async (result) => JSON.stringify(result),
    "test.tool",
    outputSchema
  );
  return {
    ...tool,
    execute: (
      id: string,
      args: Record<string, unknown>,
      signal?: AbortSignal
    ) => tool.execute(id, args, signal, undefined, createToolContext()),
  };
}

function hangFetch() {
  return vi.spyOn(global, "fetch").mockImplementation(
    async (_url, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      })
  );
}

describe("gateway tool deadlines", () => {
  afterEach(() => vi.restoreAllMocks());

  // ALG-507 approved seam c404cd21: wrapper execution + external HTTP response
  // catches raw/direct/error contracts; real scripts and UI use separate seams.
  it.each([
    { declared: true, payload: { isError: true, refusal: { reason: "connect" } }, expectedError: true, text: '{"isError":true,"refusal":{"reason":"connect"}}\ntimeout reduced to 600s: turn time limit' },
    { declared: true, payload: { ok: false, error: "rate limited" }, expectedError: undefined, text: '{"ok":false,"error":"rate limited"}\ntimeout reduced to 600s: turn time limit' },
    { declared: true, payload: { isError: "true", error: "ordinary data" }, expectedError: undefined, text: '{"isError":"true","error":"ordinary data"}\ntimeout reduced to 600s: turn time limit' },
    { declared: false, payload: { isError: true, refusal: { reason: "connect" } }, expectedError: undefined, text: '{"isError":true,"refusal":{"reason":"connect"}}\ntimeout reduced to 600s: turn time limit' },
  ])("keeps direct output and timeout notes with declared=$declared and payload=$payload", async ({ declared, payload, expectedError, text }) => {
    vi.spyOn(Date, "now").mockReturnValue(1000);
    vi.spyOn(global, "fetch").mockResolvedValue(Response.json(payload));
    const result = await createTool(602000, declared ? {
      type: "object", properties: { count: { type: "number" } }, required: ["count"],
    } : undefined).execute("call", { timeout: 900 });
    expect(result.content).toEqual([{ type: "text", text }]);
    expect(result.details).toEqual(payload);
    expect(result.isError).toBe(expectedError);
    if (declared) {
      expect(result.structuredContent).toEqual(payload);
      expect(result.structuredContent).not.toBe(result.details);
    } else {
      expect(result).not.toHaveProperty("structuredContent");
      expect(result).not.toHaveProperty("isError");
    }
  });

  it("extends the schema and strips timeout while forwarding call metadata", async () => {
    const fetch = vi
      .spyOn(global, "fetch")
      .mockResolvedValue(Response.json({ ok: true }));
    const tool = createTool();
    expect(tool.parameters).toMatchObject({
      required: ["value"],
      properties: { timeout: { type: "number" } },
    });
    await tool.execute("call", { value: "hello", timeout: 900 });
    expect(JSON.parse(fetch.mock.calls[0][1]?.body as string)).toEqual({
      tool: "test.tool",
      args: { value: "hello" },
      agentId: "agent",
      agentToken: "test-token",
      sessionId: "session",
      runId: "run",
      toolCallId: "call",
      timeoutSeconds: 900,
      modelToolName: "test_tool",
    });
  });

  it("accepts very large finite budgets without timer overflow", async () => {
    const fetch = vi
      .spyOn(global, "fetch")
      .mockResolvedValue(Response.json({ ok: true }));
    await createTool().execute("call", { timeout: Number.MAX_VALUE });
    expect(
      JSON.parse(fetch.mock.calls[0][1]?.body as string).timeoutSeconds
    ).toBe(Number.MAX_VALUE);
  });

  it("keeps gateway timeout optional when the extension required it", () => {
    const tool = gatewayTool(
      input,
      "test",
      "Test",
      "Test",
      {
        type: "object",
        properties: { timeout: { type: "string" } },
        required: ["timeout"],
      },
      new Set(),
      async () => "ok"
    );
    expect(tool.parameters).toMatchObject({
      required: [],
      properties: { timeout: { type: "number" } },
    });
  });

  it.each([undefined, 0, -1, Infinity, NaN, "900"])(
    "defaults invalid timeout %s to 300",
    async (timeout) => {
      const fetch = vi
        .spyOn(global, "fetch")
        .mockResolvedValue(Response.json({ ok: true }));
      await createTool().execute("call", { timeout });
      expect(
        JSON.parse(fetch.mock.calls[0][1]?.body as string).timeoutSeconds
      ).toBe(300);
    }
  );

  it("times out a hung fetch and allows another call afterwards", async () => {
    const fetch = hangFetch();
    const tool = createTool();
    await expect(tool.execute("call", { timeout: 0.01 })).rejects.toThrow(
      "tool test_tool timed out after 0.01s"
    );
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    fetch.mockResolvedValue(Response.json({ ok: true }));
    await expect(tool.execute("next", {})).resolves.toMatchObject({
      details: { ok: true },
    });
  });

  it.each(["HTTP", "socket"])("cancels a hung %s request and completes a subsequent gateway call", async (transport) => {
    const dir = transport === "socket"
      ? fs.mkdtempSync(path.join(os.tmpdir(), "ygt-"))
      : undefined;
    const socketPath = dir ? path.join(dir, "gateway.sock") : undefined;
    const requests: unknown[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on("end", () => {
        const call = JSON.parse(body);
        requests.push(call);
        if (call.toolCallId === "hung") return;
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => {
      if (socketPath) server.listen(socketPath, resolve);
      else server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address)
      throw new Error("Missing HTTP port");
    const tool = gatewayTool(
      {
        ...input,
        gatewayUrl: typeof address === "string"
          ? "http://host.docker.internal:4000"
          : `http://127.0.0.1:${address.port}`,
        gatewaySocketPath: socketPath,
      },
      "test.tool",
      "Test",
      "Test",
      { type: "object", properties: {} },
      new Set(),
      async (result) => JSON.stringify(result)
    );
    try {
      await expect(
        tool.execute(
          "hung",
          { timeout: 0.05 },
          undefined,
          undefined,
          createToolContext()
        )
      ).rejects.toThrow("tool test_tool timed out after 0.05s");
      await expect(
        tool.execute("next", {}, undefined, undefined, createToolContext())
      ).resolves.toMatchObject({ details: { ok: true } });
      expect(requests).toEqual([
        {
          tool: "test.tool",
          args: {},
          agentId: "agent",
          agentToken: "test-token",
          sessionId: "session",
          runId: "run",
          toolCallId: "hung",
          timeoutSeconds: 0.05,
          modelToolName: "test_tool",
        },
        expect.objectContaining({ toolCallId: "next", timeoutSeconds: 300 }),
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("trims to turn time remaining and appends the note on success", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1000);
    const fetch = vi
      .spyOn(global, "fetch")
      .mockResolvedValue(Response.json({ ok: true }));
    const result = await createTool(602000).execute("call", { timeout: 900 });
    expect(
      JSON.parse(fetch.mock.calls[0][1]?.body as string).timeoutSeconds
    ).toBe(600);
    expect(result.content).toContainEqual({
      type: "text",
      text: '{"ok":true}\ntimeout reduced to 600s: turn time limit',
    });
  });

  it("appends the reduction note to timeout errors", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1000);
    hangFetch();
    await expect(createTool(2010).execute("call", {})).rejects.toThrow(
      "timeout reduced to 0.01s: turn time limit"
    );
  });

  it("does not call the gateway when the turn has no budget", async () => {
    const fetch = vi.spyOn(global, "fetch");
    await expect(createTool(Date.now()).execute("call", {})).rejects.toThrow(
      "timeout reduced to 0s: turn time limit"
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("propagates SDK cancellation and aborts the fetch", async () => {
    const fetch = hangFetch();
    const controller = new AbortController();
    const error = new DOMException("Cancelled", "AbortError");
    const promise = createTool().execute("call", {}, controller.signal);
    controller.abort(error);
    await expect(promise).rejects.toBe(error);
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });
});
