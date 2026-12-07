import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getEventListeners } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayConfigSchema, type GatewayConfig } from "@yoplai/shared";
import {
  registerContainerToken,
  removeContainerToken,
  abortContainerRun,
  getContainerTokenContext,
} from "../sdk/container/tokens.js";
import { createInternalTools } from "./internal-tools.js";
import { FileOutputRejectedError } from "../sdk/container/file-output.js";

const registeredTokens: string[] = [];

function registerToken(
  token: string,
  agentId = "agent-1",
  roots = { workspace: "/tmp/workspace", data: "/tmp/data", uploads: "/tmp/uploads" },
  emitProgress?: (event: { label: string; taskId?: string }) => void,
  oauthProviders?: string[],
  conversationFiles?: { hostPath: string; runtimePath: string }
): void {
  registerContainerToken(token, {
    agentId,
    sessionId: "session-1",
    runId: "run-1",
    containerName: "container-1",
    roots,
    emitProgress,
    oauthProviders,
    conversationFiles,
  });
  registeredTokens.push(token);
}

function textPdf(text: string): Buffer {
  const content = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET\n`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  return Buffer.from(`${pdf}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

function createDeps(agentId = "agent-1") {
  const config = {
    agents: [
      {
        id: agentId,
        name: "Agent One",
        workspace: "/tmp/agent-1",
        queueMode: "queue",
        model: { model: "test" },
      },
    ],
    extensions: {},
  } as unknown as GatewayConfig;
  const executeExtensionTool = vi.fn().mockResolvedValue({
    found: true,
    result: { id: "PRO-1", title: "Project One" },
  });
  const runtime = {} as never;

  return {
    app: createInternalTools({
      getConfig: () => config,
      getRuntime: () => runtime,
      executeExtensionTool,
    }),
    executeExtensionTool,
    runtime,
  };
}

function postTool(
  app: ReturnType<typeof createInternalTools>,
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<Response> {
  return Promise.resolve(
    app.request("/tools", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Agent-Id": String(body.agentId),
        "X-Agent-Token": String(body.agentToken),
        ...headers,
      },
      body: JSON.stringify(body),
    })
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const token of registeredTokens.splice(0)) {
    removeContainerToken(token);
  }
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("internal tools", () => {
  it("gives the extension tool the run origin and the tool call ID of the sandbox run", async () => {
    const { app, executeExtensionTool } = createDeps();
    registerContainerToken("token-run-origin", {
      agentId: "agent-1", sessionId: "session-1", runId: "run-1", containerName: "container-1",
      roots: { workspace: "/tmp/workspace", data: "/tmp/data", uploads: "/tmp/uploads" },
      source: "scheduler", background: true,
    });
    registeredTokens.push("token-run-origin");
    const response = await postTool(app, {
      tool: "extension.success", args: {}, sessionId: "session-1", toolCallId: "call-7",
      agentId: "agent-1", agentToken: "token-run-origin",
    });
    expect(response.status).toBe(200);
    expect(executeExtensionTool.mock.calls[0][9]).toMatchObject({ source: "scheduler", background: true, toolCallId: "call-7" });
  });

  it("gives the extension tool the requiresDevice flag of the sandbox run", async () => {
    const { app, executeExtensionTool } = createDeps();
    registerContainerToken("token-device-flag", {
      agentId: "agent-1", sessionId: "session-1", runId: "run-1", containerName: "container-1",
      roots: { workspace: "/tmp/workspace", data: "/tmp/data", uploads: "/tmp/uploads" },
      source: "scheduler", background: true, requiresDevice: true,
    });
    registeredTokens.push("token-device-flag");
    const response = await postTool(app, {
      tool: "extension.success", args: {}, sessionId: "session-1", toolCallId: "call-8",
      agentId: "agent-1", agentToken: "token-device-flag",
    });
    expect(response.status).toBe(200);
    expect(executeExtensionTool.mock.calls[0][9]).toMatchObject({ requiresDevice: true });
  });

  it("gives the extension tool the device turn token of the sandbox run", async () => {
    const { app, executeExtensionTool } = createDeps();
    registerContainerToken("token-turn", {
      agentId: "agent-1", sessionId: "session-1", runId: "run-1", containerName: "container-1",
      roots: { workspace: "/tmp/workspace", data: "/tmp/data", uploads: "/tmp/uploads" },
      source: "web", deviceTurnToken: "secret-turn-token",
    });
    registeredTokens.push("token-turn");
    const response = await postTool(app, {
      tool: "extension.success", args: {}, sessionId: "session-1", toolCallId: "call-9",
      agentId: "agent-1", agentToken: "token-turn",
    });
    expect(response.status).toBe(200);
    expect(executeExtensionTool.mock.calls[0][9]).toMatchObject({ deviceTurnToken: "secret-turn-token" });
    expect(JSON.stringify(await response.json())).not.toContain("secret-turn-token");
  });

  it("releases call listeners and deadlines after repeated successful tools on one run", async () => {
    vi.useFakeTimers();
    const { app, executeExtensionTool } = createDeps();
    registerToken("token-cleanup");
    const runSignal = getContainerTokenContext("token-cleanup")!.abortController.signal;
    const initialListeners = getEventListeners(runSignal, "abort").length;

    for (let round = 0; round < 200; round++) {
      const response = await postTool(app, {
        tool: "extension.success", args: {}, sessionId: "session-1",
        agentId: "agent-1", agentToken: "token-cleanup",
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ id: "PRO-1", title: "Project One" });
      const signal = executeExtensionTool.mock.calls[round][8] as AbortSignal;
      expect(getEventListeners(runSignal, "abort")).toHaveLength(initialListeners);
      expect(getEventListeners(signal, "abort")).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(signal.aborted).toBe(false);
    }
  });

  it("refuses project tools when the authenticated run has no project", async () => {
    const { app, executeExtensionTool } = createDeps();
    registerToken("token-project-refusal");
    const response = await postTool(app, {
      tool: "project_notes_append", args: { text: "Finding", projectId: "forged-project" },
      agentId: "agent-1", agentToken: "token-project-refusal", sessionId: "session-1",
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Project memory tools are available only in project chats" });
    expect(executeExtensionTool).not.toHaveBeenCalled();
  });
  it("forwards task checkpoint progress to the owning container run", async () => {
    const { app, executeExtensionTool } = createDeps();
    const emitProgress = vi.fn();
    registerToken("token-1", "agent-1", undefined, emitProgress);

    executeExtensionTool.mockImplementationOnce(async (...args) => {
      args[7]?.({ label: "Checkpoint saved.", taskId: "task-1" });
      return { found: true, result: {} };
    });
    const response = await postTool(app, {
      tool: "task.checkpoint",
      args: { checkpoint: "Saved safely" },
      agentId: "agent-1",
      agentToken: "token-1",
      sessionId: "session-1",
    });

    expect(response.status).toBe(200);
    expect(emitProgress).toHaveBeenCalledWith({
      label: "Checkpoint saved.",
      taskId: "task-1",
    });
  });

  it("times out noncooperative work and ignores its late progress and success", async () => {
    vi.useFakeTimers();
    const { app, executeExtensionTool } = createDeps();
    const emitProgress = vi.fn();
    registerToken("token-timeout", "agent-1", undefined, emitProgress);
    let finish: (result: unknown) => void = () => {};
    executeExtensionTool.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const pending = postTool(app, {
      tool: "extension.slow", modelToolName: "extension_slow", toolCallId: "call-1",
      args: {}, sessionId: "session-1", agentId: "agent-1", agentToken: "token-timeout", timeoutSeconds: 1,
    });
    await vi.waitFor(() => expect(executeExtensionTool).toHaveBeenCalled());
    const signal = executeExtensionTool.mock.calls[0][8] as AbortSignal;
    await vi.advanceTimersByTimeAsync(1000);
    const response = await pending;
    expect(response.status).toBe(504);
    expect(await response.json()).toEqual({ error: "tool extension_slow timed out after 1s" });
    expect(signal.aborted).toBe(true);
    executeExtensionTool.mock.calls[0][7]({ label: "Late checkpoint" });
    finish({ found: true, result: { success: true } });
    await vi.advanceTimersByTimeAsync(0);
    expect(emitProgress).not.toHaveBeenCalled();
  });

  it("aborts running gateway tools when their run stops", async () => {
    const { app, executeExtensionTool } = createDeps();
    registerToken("token-abort");
    executeExtensionTool.mockImplementationOnce(() => new Promise(() => {}));
    const pending = postTool(app, {
      tool: "extension.slow", args: {}, sessionId: "session-1", agentId: "agent-1", agentToken: "token-abort",
    });
    await vi.waitFor(() => expect(executeExtensionTool).toHaveBeenCalled());
    const signal = executeExtensionTool.mock.calls[0][8] as AbortSignal;
    abortContainerRun("token-abort");
    expect((await pending).status).toBe(409);
    expect(signal.aborted).toBe(true);
  });

  it("keeps concurrent gateway call deadlines independent", async () => {
    vi.useFakeTimers();
    const { app, executeExtensionTool } = createDeps();
    registerToken("token-concurrent");
    executeExtensionTool.mockImplementation(() => new Promise(() => {}));
    const short = postTool(app, {
      tool: "extension.slow", args: {}, sessionId: "session-1", agentId: "agent-1", agentToken: "token-concurrent", timeoutSeconds: 1,
    });
    const long = postTool(app, {
      tool: "extension.slow", args: {}, sessionId: "session-1", agentId: "agent-1", agentToken: "token-concurrent", timeoutSeconds: 2,
    });
    await vi.waitFor(() => expect(executeExtensionTool).toHaveBeenCalledTimes(2));
    const shortSignal = executeExtensionTool.mock.calls[0][8] as AbortSignal;
    const longSignal = executeExtensionTool.mock.calls[1][8] as AbortSignal;
    await vi.advanceTimersByTimeAsync(1000);
    expect((await short).status).toBe(504);
    expect(shortSignal.aborted).toBe(true);
    expect(longSignal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await long).status).toBe(504);
    expect(longSignal.aborted).toBe(true);
  });

  it.each([undefined, 0, -1])("defaults a %s timeout to 300 seconds", async (timeoutSeconds) => {
    vi.useFakeTimers();
    const { app, executeExtensionTool } = createDeps();
    registerToken("token-default");
    executeExtensionTool.mockImplementationOnce(() => new Promise(() => {}));
    const pending = postTool(app, {
      tool: "extension.slow", args: {}, sessionId: "session-1", agentId: "agent-1", agentToken: "token-default", timeoutSeconds,
    });
    await vi.waitFor(() => expect(executeExtensionTool).toHaveBeenCalled());
    const signal = executeExtensionTool.mock.calls[0][8] as AbortSignal;
    await vi.advanceTimersByTimeAsync(299_000);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await (await pending).json()).toEqual({ error: "tool extension.slow timed out after 300s" });
  });

  it("does not truncate budgets above the native timer range", async () => {
    vi.useFakeTimers();
    const { app, executeExtensionTool } = createDeps();
    registerToken("token-long");
    executeExtensionTool.mockImplementationOnce(() => new Promise(() => {}));
    const pending = postTool(app, {
      tool: "extension.slow", args: {}, sessionId: "session-1", agentId: "agent-1", agentToken: "token-long", timeoutSeconds: 3_000_000,
    });
    await vi.waitFor(() => expect(executeExtensionTool).toHaveBeenCalled());
    const signal = executeExtensionTool.mock.calls[0][8] as AbortSignal;
    await vi.advanceTimersByTimeAsync(2_147_483_647);
    expect(signal.aborted).toBe(false);
    abortContainerRun("token-long");
    expect((await pending).status).toBe(409);
  });

  it.each(["extract_document", "describe_image"])("passes cancellation into hung %s work", async (tool) => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "gateway-tool-cancel-"));
    const extension = tool === "extract_document" ? "pdf" : "png";
    await fs.writeFile(path.join(workspace, `input.${extension}`), Buffer.from("test"));
    const mediaCall = vi.fn().mockImplementation(() => new Promise(() => {}));
    const app = createInternalTools({
      getConfig: () => ({ agents: [] }) as unknown as GatewayConfig,
      extractText: mediaCall,
      describeImage: mediaCall,
    });
    registerToken("token-media", "agent-1", { workspace, data: workspace, uploads: workspace });
    try {
      vi.useFakeTimers();
      const pending = postTool(app, {
        tool, args: { path: `/workspace/input.${extension}` }, sessionId: "session-1",
        agentId: "agent-1", agentToken: "token-media", timeoutSeconds: 0.1,
      });
      await vi.waitFor(() => expect(mediaCall).toHaveBeenCalled(), { interval: 1 });
      const signal = mediaCall.mock.calls[0][tool === "extract_document" ? 2 : 4] as AbortSignal;
      expect(signal).toBeInstanceOf(AbortSignal);
      await vi.advanceTimersByTimeAsync(100);
      expect((await pending).status).toBe(504);
      expect(signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("accepts a valid container token", async () => {
    const { app, executeExtensionTool, runtime } = createDeps();
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    registerToken("token-1");

    const response = await postTool(app, {
      tool: "project.get",
      args: { projectId: "PRO-1" },
      agentId: "agent-1",
      agentToken: "token-1",
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: "PRO-1",
      title: "Project One",
    });
    expect(executeExtensionTool).toHaveBeenCalledWith(
      expect.objectContaining({ id: "agent-1" }),
      "project.get",
      { projectId: "PRO-1" },
      expect.objectContaining({ agents: expect.any(Array), extensions: {} }),
      runtime,
      "session-1",
      undefined,
      undefined,
      expect.any(AbortSignal),
      expect.objectContaining({ agentId: expect.any(String), sessionId: "session-1" })
    );
    expect(consoleWarn).toHaveBeenCalledWith(
      expect.stringContaining("sandbox image is likely stale")
    );
  });

  it("rejects an invalid token", async () => {
    const { app, executeExtensionTool } = createDeps();

    const response = await postTool(app, {
      tool: "project.get",
      args: { projectId: "PRO-1" },
      agentId: "agent-1",
      agentToken: "missing",
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Invalid agent token" });
    expect(executeExtensionTool).not.toHaveBeenCalled();
  });

  it("rejects a token registered to another agent", async () => {
    const { app, executeExtensionTool } = createDeps();
    registerToken("token-2", "agent-2");

    const response = await postTool(app, {
      tool: "project.get",
      args: { projectId: "PRO-1" },
      agentId: "agent-1",
      agentToken: "token-2",
    });

    expect(response.status).toBe(403);
    expect(executeExtensionTool).not.toHaveBeenCalled();
  });

  it("derives session context from the token and rejects caller mismatches", async () => {
    const { app, executeExtensionTool } = createDeps();
    registerToken("token-context");

    const response = await postTool(app, {
      tool: "project.get",
      args: { projectId: "PRO-1" },
      agentId: "agent-1",
      agentToken: "token-context",
      sessionId: "another-session",
      runId: "run-1",
    });

    expect(response.status).toBe(403);
    expect(executeExtensionTool).not.toHaveBeenCalled();
  });

  it.each([
    ["runId", "another-run"],
    ["containerName", "another-container"],
    ["agentId", ""],
    ["sessionId", ""],
    ["runId", ""],
    ["containerName", ""],
  ])("rejects a mismatched %s", async (field, value) => {
    const { app, executeExtensionTool } = createDeps();
    registerToken("token-identity");
    const response = await postTool(app, {
      tool: "project.get", args: { projectId: "PRO-1" }, agentId: "agent-1", agentToken: "token-identity", [field]: value,
    });
    expect(response.status).toBe(403);
    expect(executeExtensionTool).not.toHaveBeenCalled();
  });

  it("rejects a token after cleanup", async () => {
    const { app, executeExtensionTool } = createDeps();
    registerToken("token-expired");
    removeContainerToken("token-expired");

    const response = await postTool(app, {
      tool: "project.get",
      args: { projectId: "PRO-1" },
      agentId: "agent-1",
      agentToken: "token-expired",
    });

    expect(response.status).toBe(403);
    expect(executeExtensionTool).not.toHaveBeenCalled();
  });

  it("rejects extract_document paths outside the container roots", async () => {
    const { app } = createDeps();
    registerToken("token-path");

    const response = await postTool(app, {
      tool: "extract_document",
      args: { path: "/etc/report.pdf" },
      agentId: "agent-1",
      agentToken: "token-path",
    });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Document path is outside approved container roots" });
  });

  it("rejects traversal under an approved container root", async () => {
    const { app } = createDeps();
    registerToken("token-traversal");
    const response = await postTool(app, {
      tool: "extract_document", args: { path: "/workspace/../report.pdf" }, agentId: "agent-1", agentToken: "token-traversal",
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Document path traversal is not allowed" });
  });

  it("rejects describe_image paths outside the container roots", async () => {
    const { app } = createDeps();
    registerToken("token-image-path");
    const response = await postTool(app, {
      tool: "describe_image", args: { path: "/etc/screenshot.png" }, agentId: "agent-1", agentToken: "token-image-path",
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Document path is outside approved container roots" });
  });

  it("rejects an approved-root path that resolves through a symlink", async () => {
    const { app } = createDeps();
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-workspace-"));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-outside-"));
    await fs.writeFile(path.join(outside, "report.pdf"), textPdf("outside workspace document with sufficient text-layer content"));
    await fs.symlink(path.join(outside, "report.pdf"), path.join(workspace, "report.pdf"));
    registerToken("token-symlink", "agent-1", {
      workspace,
      data: path.join(workspace, "data"),
      uploads: path.join(workspace, "uploads"),
    });

    try {
      const response = await postTool(app, {
        tool: "extract_document",
        args: { path: "/workspace/report.pdf" },
        agentId: "agent-1",
        agentToken: "token-symlink",
      });

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Document path is outside approved container roots" });
    } finally {
      await Promise.all([
        fs.rm(workspace, { recursive: true, force: true }),
        fs.rm(outside, { recursive: true, force: true }),
      ]);
    }
  });

  it("extracts a text-layer PDF from an approved workspace path", async () => {
    const { app } = createDeps();
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-workspace-"));
    const document = path.join(workspace, "report.pdf");
    const expectedText = "approved gateway document with sufficient text-layer content";
    await fs.writeFile(document, textPdf(expectedText));
    registerToken("token-document", "agent-1", {
      workspace,
      data: path.join(workspace, "data"),
      uploads: path.join(workspace, "uploads"),
    });

    try {
      const response = await postTool(app, {
        tool: "extract_document",
        args: { path: "/workspace/report.pdf" },
        agentId: "agent-1",
        agentToken: "token-document",
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ text: expect.stringContaining(expectedText) });
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  describe("conversation file document tools", () => {
    let fixture: string;
    let roots: { workspace: string; data: string; uploads: string };
    let conversationFiles: { hostPath: string; runtimePath: string };

    beforeEach(async () => {
      fixture = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-document-roots-"));
      roots = {
        workspace: path.join(fixture, "workspace"),
        data: path.join(fixture, "data"),
        uploads: path.join(fixture, "uploads"),
      };
      conversationFiles = { hostPath: path.join(fixture, "conversation-files"), runtimePath: "/workspace/files" };
      for (const root of [...Object.values(roots), conversationFiles.hostPath]) {
        await fs.mkdir(root);
      }
      registerToken("token-files", "agent-1", roots, undefined, undefined, conversationFiles);
    });

    afterEach(async () => {
      await fs.rm(fixture, { recursive: true, force: true });
    });

    it("extracts a PDF from the token's conversation-files directory", async () => {
      const { app } = createDeps();
      await fs.writeFile(path.join(conversationFiles.hostPath, "report.pdf"), textPdf("Conversation report contains the complete approved purchase order"));
      const response = await postTool(app, {
        tool: "extract_document", args: { path: "/workspace/files/report.pdf" },
        agentId: "agent-1", agentToken: "token-files", sessionId: "session-1",
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ text: expect.stringContaining("Conversation report contains the complete approved purchase order") });
    });
    it("describes an image from the token's conversation-files directory", async () => {
      const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=", "base64");
      await fs.writeFile(path.join(conversationFiles.hostPath, "image.png"), image);
      const app = createInternalTools({
        getConfig: () => ({ agents: [] }) as unknown as GatewayConfig,
        describeImage: async (data) => {
          if (!data.equals(image)) throw new Error("Unexpected image contents");
          return "A single white pixel";
        },
      });
      const response = await postTool(app, {
        tool: "describe_image", args: { path: "/workspace/files/image.png" },
        agentId: "agent-1", agentToken: "token-files", sessionId: "session-1",
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ description: "A single white pixel" });
    });

    it("writes generated images to the token's conversation folder and reports final errors", async () => {
      const config = GatewayConfigSchema.parse({
        agents: [], imageGeneration: { provider: "openai-codex" },
      });
      const image = Buffer.from("ffd8ffd9", "hex");
      const generateImage = vi.fn().mockResolvedValueOnce({ bytes: image, mimeType: "image/jpeg" })
        .mockRejectedValueOnce(new Error("The ChatGPT image quota is used up; no fallback is configured"));
      const app = createInternalTools({ getConfig: () => config, generateImage });
      const body = {
        tool: "generate_image", args: { prompt: "A white sailboat" },
        agentId: "agent-1", agentToken: "token-files", sessionId: "session-1",
      };

      const generated = await postTool(app, body);
      expect(generated.status).toBe(200);
      const result: string = await generated.json();
      const [filename] = await fs.readdir(conversationFiles.hostPath);
      expect(filename).toMatch(/^generated-image-.+\.jpg$/);
      expect(result).toContain(`/workspace/files/${filename}`);
      expect(result).toContain("Call send_file");
      expect(await fs.readFile(path.join(conversationFiles.hostPath, filename))).toEqual(image);

      const failed = await postTool(app, body);
      expect(failed.status).toBe(500);
      expect(await failed.json()).toEqual({ error: "The ChatGPT image quota is used up; no fallback is configured" });

      const disabled = createInternalTools({
        getConfig: () => GatewayConfigSchema.parse({ agents: [] }), generateImage,
      });
      const rejected = await postTool(disabled, body);
      expect(rejected.ok).toBe(false);
      expect(await rejected.json()).toEqual({ error: "Image generation is disabled; no fallback is configured" });
      expect(await fs.readdir(conversationFiles.hostPath)).toEqual([filename]);
      expect(generateImage).toHaveBeenCalledTimes(2);
    });

    it("extracts a PDF from nested conversation folders", async () => {
      await fs.mkdir(path.join(conversationFiles.hostPath, "sub", "dir"), { recursive: true });
      await fs.writeFile(path.join(conversationFiles.hostPath, "sub", "dir", "report.pdf"), textPdf("Nested purchase order contains all the expected report details"));
      const { app } = createDeps();
      const response = await postTool(app, {
        tool: "extract_document", args: { path: "/workspace/files/sub/dir/report.pdf" },
        agentId: "agent-1", agentToken: "token-files", sessionId: "session-1",
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ text: expect.stringContaining("Nested purchase order contains all the expected report details") });
    });

    it("rejects traversal out of conversation files", async () => {
      const { app } = createDeps();
      const response = await postTool(app, {
        tool: "extract_document", args: { path: "/workspace/files/../report.pdf" },
        agentId: "agent-1", agentToken: "token-files", sessionId: "session-1",
      });
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Document path traversal is not allowed" });
    });

    it("rejects extract_document symlinks outside every approved root", async () => {
      await fs.writeFile(path.join(fixture, "outside.pdf"), "outside approved roots");
      await fs.symlink(path.join(fixture, "outside.pdf"), path.join(conversationFiles.hostPath, "escape.pdf"));
      const { app } = createDeps();
      const response = await postTool(app, {
        tool: "extract_document", args: { path: "/workspace/files/escape.pdf" },
        agentId: "agent-1", agentToken: "token-files", sessionId: "session-1",
      });
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Document path is outside approved container roots" });
    });

    it("rejects describe_image symlinks outside every approved root", async () => {
      await fs.writeFile(path.join(fixture, "outside.png"), "outside approved roots");
      await fs.symlink(path.join(fixture, "outside.png"), path.join(conversationFiles.hostPath, "escape.png"));
      const { app } = createDeps();
      const response = await postTool(app, {
        tool: "describe_image", args: { path: "/workspace/files/escape.png" },
        agentId: "agent-1", agentToken: "token-files", sessionId: "session-1",
      });
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Image path is outside approved container roots" });
    });

    it("isolates conversation files by the registered token", async () => {
      const otherFiles = { hostPath: path.join(fixture, "other-conversation"), runtimePath: "/workspace/files" };
      await fs.mkdir(otherFiles.hostPath);
      await fs.writeFile(path.join(otherFiles.hostPath, "report.pdf"), textPdf("Other conversation purchase order must remain private to its token"));
      registerToken("token-other-files", "agent-1", roots, undefined, undefined, otherFiles);
      const { app } = createDeps();
      const ownResponse = await postTool(app, {
        tool: "extract_document", args: { path: "/workspace/files/report.pdf" },
        agentId: "agent-1", agentToken: "token-files", sessionId: "session-1",
      });
      expect(ownResponse.status).toBe(500);
      expect(await ownResponse.json()).toEqual({ error: "Document was not found under an approved container root" });
      const otherResponse = await postTool(app, {
        tool: "extract_document", args: { path: "/workspace/files/report.pdf" },
        agentId: "agent-1", agentToken: "token-other-files", sessionId: "session-1",
      });
      expect(otherResponse.status).toBe(200);
      expect(await otherResponse.json()).toEqual({ text: expect.stringContaining("Other conversation purchase order must remain private to its token") });
    });

    it("extracts a PDF from the uploads mount", async () => {
      await fs.writeFile(path.join(roots.uploads, "report.pdf"), textPdf("Existing mount purchase order remains readable without copying"));
      const { app } = createDeps();
      const response = await postTool(app, {
        tool: "extract_document", args: { path: "/workspace/uploads/report.pdf" },
        agentId: "agent-1", agentToken: "token-files", sessionId: "session-1",
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ text: expect.stringContaining("Existing mount purchase order remains readable without copying") });
    });

    it("extracts a PDF from the data mount", async () => {
      await fs.writeFile(path.join(roots.data, "report.pdf"), textPdf("Existing mount purchase order remains readable without copying"));
      const { app } = createDeps();
      const response = await postTool(app, {
        tool: "extract_document", args: { path: "/workspace/data/report.pdf" },
        agentId: "agent-1", agentToken: "token-files", sessionId: "session-1",
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ text: expect.stringContaining("Existing mount purchase order remains readable without copying") });
    });

    it("rejects conversation files when the token has no conversation directory", async () => {
      await fs.mkdir(path.join(roots.workspace, "files"));
      await fs.writeFile(path.join(roots.workspace, "files", "report.pdf"), textPdf("Workspace placeholder document must not be read as conversation files"));
      registerToken("token-no-files", "agent-1", roots);
      const { app } = createDeps();
      const response = await postTool(app, {
        tool: "extract_document", args: { path: "/workspace/files/report.pdf" },
        agentId: "agent-1", agentToken: "token-no-files", sessionId: "session-1",
      });
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Document was not found under an approved container root" });
    });

    it("allows conversation symlinks into another approved root", async () => {
      await fs.writeFile(path.join(roots.data, "report.pdf"), textPdf("Approved root symlink preserves the purchase order text"));
      await fs.symlink(path.join(roots.data, "report.pdf"), path.join(conversationFiles.hostPath, "report.pdf"));
      const { app } = createDeps();
      const response = await postTool(app, {
        tool: "extract_document", args: { path: "/workspace/files/report.pdf" },
        agentId: "agent-1", agentToken: "token-files", sessionId: "session-1",
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ text: expect.stringContaining("Approved root symlink preserves the purchase order text") });
    });

    it("does not read the workspace files placeholder", async () => {
      await fs.mkdir(path.join(roots.workspace, "files"));
      await fs.writeFile(path.join(roots.workspace, "files", "report.pdf"), textPdf("Workspace placeholder is not the conversation directory"));
      const { app } = createDeps();
      const response = await postTool(app, {
        tool: "extract_document", args: { path: "/workspace/files/report.pdf" },
        agentId: "agent-1", agentToken: "token-files", sessionId: "session-1",
      });
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Document was not found under an approved container root" });
    });

    it("preserves the image not-found error without a conversation directory", async () => {
      await fs.mkdir(path.join(roots.workspace, "files"));
      await fs.writeFile(path.join(roots.workspace, "files", "image.png"), "workspace placeholder");
      registerToken("token-no-files", "agent-1", roots);
      const { app } = createDeps();
      const response = await postTool(app, {
        tool: "describe_image", args: { path: "/workspace/files/image.png" },
        agentId: "agent-1", agentToken: "token-no-files", sessionId: "session-1",
      });
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Image was not found under an approved container root" });
    });
  });

  it("dispatches tools through enabled extensions", async () => {
    const { app, executeExtensionTool, runtime } = createDeps();
    registerToken("token-3");

    const response = await postTool(app, {
      tool: "project.get",
      args: { projectId: "PRO-1" },
      agentId: "agent-1",
      agentToken: "token-3",
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: "PRO-1",
      title: "Project One",
    });
    expect(executeExtensionTool).toHaveBeenCalledWith(
      expect.objectContaining({ id: "agent-1" }),
      "project.get",
      { projectId: "PRO-1" },
      expect.objectContaining({ agents: expect.any(Array), extensions: {} }),
      runtime,
      "session-1",
      undefined,
      undefined,
      expect.any(AbortSignal),
      expect.objectContaining({ agentId: expect.any(String), sessionId: "session-1" })
    );
  });

  it("dispatches enabled extension tools", async () => {
    const { app, executeExtensionTool, runtime } = createDeps();
    executeExtensionTool.mockResolvedValueOnce({
      found: true,
      result: { content: "hello" },
    });
    registerToken("token-6");

    const response = await postTool(app, {
      tool: "scratchpad.read",
      args: {},
      agentId: "agent-1",
      agentToken: "token-6",
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ content: "hello" });
    expect(executeExtensionTool).toHaveBeenCalledWith(
      expect.objectContaining({ id: "agent-1" }),
      "scratchpad.read",
      {},
      expect.objectContaining({ agents: expect.any(Array), extensions: {} }),
      runtime,
      "session-1",
      undefined,
      undefined,
      expect.any(AbortSignal),
      expect.objectContaining({ agentId: expect.any(String), sessionId: "session-1" })
    );
  });

  it("passes sessionId through to extension tool execution", async () => {
    const { app, executeExtensionTool, runtime } = createDeps("agent-3");
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    registerToken("token-7", "agent-3");

    const response = await postTool(app, {
      tool: "discord.create_forum_thread",
      args: { channel_id: "forum-1", title: "Title", body: "Body" },
      agentId: "agent-3",
      agentToken: "token-7",
      sessionId: "session-1",
    });

    expect(response.status).toBe(200);
    expect(executeExtensionTool).toHaveBeenCalledWith(
      expect.objectContaining({ id: "agent-3" }),
      "discord.create_forum_thread",
      { channel_id: "forum-1", title: "Title", body: "Body" },
      expect.objectContaining({ agents: expect.any(Array), extensions: {} }),
      runtime,
      "session-1",
      undefined,
      undefined,
      expect.any(AbortSignal),
      expect.objectContaining({ agentId: expect.any(String), sessionId: "session-1" })
    );
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("warns about a missing sessionId only once per agent", async () => {
    const { app } = createDeps("agent-2");
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    registerToken("token-missing-session", "agent-2");

    const body = {
      tool: "project.get",
      args: { projectId: "PRO-1" },
      agentId: "agent-2",
      agentToken: "token-missing-session",
    };
    expect((await postTool(app, body)).status).toBe(200);
    expect((await postTool(app, body)).status).toBe(200);

    expect(consoleWarn).toHaveBeenCalledOnce();
  });

  it("returns 500 for tool execution errors without an HTTP status", async () => {
    const { app, executeExtensionTool } = createDeps();
    vi.spyOn(console, "error").mockImplementation(() => {});
    executeExtensionTool.mockRejectedValueOnce(Object.assign(new Error("boom"), { status: "failed" }));
    registerToken("token-plain-error");

    const response = await postTool(app, {
      tool: "project.get",
      args: { projectId: "PRO-1" },
      agentId: "agent-1",
      agentToken: "token-plain-error",
    });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "boom" });
  });

  it("passes through upstream HTTP status for tool execution errors", async () => {
    const { app, executeExtensionTool } = createDeps();
    const error = Object.assign(new Error("Project not found: PRO-1"), {
      status: 502,
      endpoint: "/api/v1/deals",
      requestId: "request-1",
      details: "x".repeat(600),
    });
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    executeExtensionTool.mockRejectedValueOnce(error);
    registerToken("token-4");

    const response = await postTool(app, {
      tool: "project.get",
      args: { projectId: "PRO-1" },
      agentId: "agent-1",
      agentToken: "token-4",
    });

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: "Project not found: PRO-1",
    });
    expect(consoleError).toHaveBeenCalledOnce();
    const line = consoleError.mock.calls[0]?.[0];
    expect(typeof line).toBe("string");
    expect(line).not.toContain("\n");
    expect(JSON.parse(line as string)).toMatchObject({
      level: "error", ts: expect.any(String),
      msg: "[internal-tools] tool execution failed",
      tool: "project.get",
      agentId: "agent-1",
      status: 502,
      endpoint: "/api/v1/deals",
      requestId: "request-1",
      message: "Project not found: PRO-1",
      stack: expect.any(String),
    });
    expect(JSON.parse(line as string).details).toHaveLength(501);
  });

  it("returns 400 for unknown tools", async () => {
    const { app, executeExtensionTool } = createDeps();
    executeExtensionTool.mockResolvedValueOnce({ found: false });
    registerToken("token-5");

    const response = await postTool(app, {
      tool: "unknown.tool",
      args: {},
      agentId: "agent-1",
      agentToken: "token-5",
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Unknown tool: unknown.tool",
    });
  });
});

function createOAuthDeps(
  resolveOAuthToken: ReturnType<typeof vi.fn>,
  agentId = "agent-1"
) {
  const config = {
    agents: [
      {
        id: agentId,
        name: "Agent One",
        workspace: "/tmp/agent-1",
        queueMode: "queue",
        model: { model: "test" },
      },
    ],
    extensions: {},
  } as unknown as GatewayConfig;

  return createInternalTools({
    getConfig: () => config,
    getRuntime: () => ({}) as never,
    executeExtensionTool: vi.fn(),
    resolveOAuthToken,
  });
}

function postOAuthToken(
  app: ReturnType<typeof createInternalTools>,
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<Response> {
  return Promise.resolve(
    app.request("/oauth-token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Agent-Id": String(body.agentId),
        "X-Agent-Token": String(body.agentToken),
        ...headers,
      },
      body: JSON.stringify(body),
    })
  );
}

describe("internal oauth-token renewal endpoint", () => {
  it("returns a fresh token on success", async () => {
    const resolveOAuthToken = vi.fn().mockResolvedValue({
      status: "ok",
      accessToken: "fresh-token",
      expiresAt: 12345,
    });
    const app = createOAuthDeps(resolveOAuthToken);
    registerToken("oauth-token-1", "agent-1", undefined, undefined, [
      "anthropic",
    ]);

    const response = await postOAuthToken(app, {
      provider: "anthropic",
      agentId: "agent-1",
      agentToken: "oauth-token-1",
      sessionId: "session-1",
      runId: "run-1",
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      accessToken: "fresh-token",
      expiresAt: 12345,
    });
    expect(resolveOAuthToken).toHaveBeenCalledWith("anthropic", ["anthropic"]);
  });

  it("rejects an identity mismatch with 403", async () => {
    const resolveOAuthToken = vi.fn();
    const app = createOAuthDeps(resolveOAuthToken);
    registerToken("oauth-token-2", "agent-2");

    const response = await postOAuthToken(app, {
      provider: "anthropic",
      agentId: "agent-1",
      agentToken: "oauth-token-2",
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Invalid agent token" });
    expect(resolveOAuthToken).not.toHaveBeenCalled();
  });

  it("returns 403 when the provider is not available for the agent", async () => {
    const resolveOAuthToken = vi.fn().mockResolvedValue({ status: "forbidden" });
    const app = createOAuthDeps(resolveOAuthToken);
    registerToken("oauth-token-3");

    const response = await postOAuthToken(app, {
      provider: "openai",
      agentId: "agent-1",
      agentToken: "oauth-token-3",
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "Provider is not available for OAuth renewal",
    });
    expect(resolveOAuthToken).toHaveBeenCalledWith("openai", []);
  });

  it("returns 404 when there is no stored oauth credential", async () => {
    const resolveOAuthToken = vi.fn().mockResolvedValue({ status: "not_found" });
    const app = createOAuthDeps(resolveOAuthToken);
    registerToken("oauth-token-4");

    const response = await postOAuthToken(app, {
      provider: "anthropic",
      agentId: "agent-1",
      agentToken: "oauth-token-4",
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: "No stored OAuth credential for provider",
    });
  });

  it("returns a JSON 502 when the resolver throws instead of a bare 500", async () => {
    const resolveOAuthToken = vi.fn().mockRejectedValue(new Error("IdP unreachable"));
    const app = createOAuthDeps(resolveOAuthToken);
    registerToken("oauth-token-5");

    const response = await postOAuthToken(app, {
      provider: "anthropic",
      agentId: "agent-1",
      agentToken: "oauth-token-5",
    });

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "IdP unreachable" });
  });
});

describe("container file registration", () => {
  const request = {
    tool: "__register_file_output",
    agentId: "agent-1",
    agentToken: "file-token",
    sessionId: "session-1",
    runId: "run-1",
    args: { path: "/workspace/data/report.csv" },
  };

  it("awaits the run-bound callback before confirming registration", async () => {
    registerToken("file-token");
    const context = getContainerTokenContext("file-token")!;
    let finish: () => void = () => {};
    context.registerFileOutput = vi.fn(
      () =>
        new Promise<{ fileId: string; filename: string; mimeType: string; size: number }>((resolve) => {
          finish = () => resolve({ fileId: "file-1", filename: "report.csv", mimeType: "text/csv", size: 4 });
        })
    );
    const { app, executeExtensionTool } = createDeps();
    let completed = false;
    const pending = postTool(app, request).then((response) => {
      completed = true;
      return response;
    });
    await vi.waitFor(() =>
      expect(context.registerFileOutput).toHaveBeenCalled()
    );
    expect(completed).toBe(false);
    expect(context.registerFileOutput).toHaveBeenCalledWith(
      { type: "file_output", path: "/workspace/data/report.csv" },
      expect.any(AbortSignal)
    );
    finish();
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ registered: true });
    expect(executeExtensionTool).not.toHaveBeenCalled();
  });

  it("passes the project outcome through with file registration", async () => {
    registerToken("file-token");
    const context = getContainerTokenContext("file-token")!;
    const project = { status: "added" as const, name: "report (2).csv", extractionError: "Could not read text" };
    context.registerFileOutput = async () => ({
      fileId: "file-1", filename: "report.csv", mimeType: "text/csv", size: 4, project,
    });
    const { app } = createDeps();

    const response = await postTool(app, request);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ registered: true, project });
  });

  it("returns a typed file rejection unchanged and logs one warning", async () => {
    registerToken("file-token");
    const context = getContainerTokenContext("file-token")!;
    context.registerFileOutput = vi.fn().mockRejectedValue(
      new FileOutputRejectedError("file_output path must be under /workspace/data")
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { app } = createDeps();

    const response = await postTool(app, request);

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "file_output path must be under /workspace/data",
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0][0]))).toEqual({
      level: "warn", ts: expect.any(String),
      msg: "[container] file_output failed",
      agentId: "agent-1",
      sessionId: "session-1",
      runId: "run-1",
      path: "/workspace/data/report.csv",
      message: "file_output path must be under /workspace/data",
    });
    expect(error).not.toHaveBeenCalled();
  });

  it.each(["unavailable", "failure", "malformed", "cancelled"])(
    "fails and logs once for %s registration",
    async (kind) => {
      registerToken("file-token");
      const context = getContainerTokenContext("file-token")!;
      if (kind !== "unavailable")
        context.registerFileOutput = vi
          .fn()
          .mockRejectedValue(new Error("registration failed"));
      if (kind === "cancelled") abortContainerRun("file-token");
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const { app } = createDeps();
      const response = await postTool(app, {
        ...request,
        args: kind === "malformed" ? {} : request.args,
      });
      expect(response.ok).toBe(false);
      expect(await response.json()).toHaveProperty("error");
      expect(log).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(log.mock.calls[0][0]))).toMatchObject({
        level: "error", ts: expect.any(String),
        msg: "[container] file_output failed",
        agentId: "agent-1",
        sessionId: "session-1",
        runId: "run-1",
        ...(kind === "malformed" ? {} : { path: "/workspace/data/report.csv" }),
        ...(kind === "failure" ? { message: "registration failed", stack: expect.any(String) } : {}),
      });
    }
  );

  it("returns a timeout while registration is pending", async () => {
    registerToken("file-token");
    const context = getContainerTokenContext("file-token")!;
    let complete: () => void = () => {};
    context.registerFileOutput = vi.fn(
      () =>
        new Promise<{ fileId: string; filename: string; mimeType: string; size: number }>((resolve) => {
          complete = () => resolve({ fileId: "file-1", filename: "report.csv", mimeType: "text/csv", size: 4 });
        })
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { app } = createDeps();
    const pending = postTool(app, { ...request, timeoutSeconds: 0.02 });
    await vi.waitFor(() =>
      expect(context.registerFileOutput).toHaveBeenCalled()
    );
    const response = await pending;
    expect(response.status).toBe(504);
    expect(await response.json()).toEqual({
      error: "tool __register_file_output timed out after 0.02s",
    });
    expect(log).toHaveBeenCalledTimes(1);
    expect(vi.mocked(context.registerFileOutput).mock.calls[0][1].aborted).toBe(
      true
    );
    complete();
  });

  it("rejects expired and mismatched run identity", async () => {
    const { app } = createDeps();
    expect((await postTool(app, request)).status).toBe(403);
    registerToken("file-token");
    const context = getContainerTokenContext("file-token")!;
    context.registerFileOutput = vi.fn();
    expect(
      (await postTool(app, { ...request, runId: "other-run" })).status
    ).toBe(403);
    expect(context.registerFileOutput).not.toHaveBeenCalled();
  });
});
