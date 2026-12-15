import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ModelsError } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContainerInput, ContainerRunnerProtocolEvent } from "@yoplai/shared";
import { abortActiveAgent, runAgent, sendFollowUpMessage } from "../runner.js";

const proxyFetchMock = vi.hoisted(() => vi.fn());

const piMock = vi.hoisted(() => {
  type ResponseHook = (event: { status: number; headers: Record<string, string> }, ctx: { model?: { provider: string } }) => unknown;
  const providerResponseHooks: ResponseHook[] = [];
  const subscribers: Array<(event: unknown) => void> = [];
  const setRuntimeApiKey = vi.fn();
  const sessionManagerOpen = vi.fn(() => ({ buildSessionContext: () => ({ messages: agent.state.messages }) }));
  const model = {
    provider: "anthropic",
    id: "claude-sonnet-4-6",
    model: "claude-sonnet-4-6",
  };
  const agent = {
    state: {
      // Pi 0.87 fills agent state only after the first prompt; the session
      // getter exposes the effective prompt beforehand.
      systemPrompt: "",
      messages: [] as unknown[],
    },
    continue: vi.fn(async () => undefined),
  };
  const session = {
    systemPrompt: "You are Sally.\n\n[CHANNEL CONTEXT]\nchannel: slack",
    get messages() {
      return agent.state.messages;
    },
    agent,
    subscribe: vi.fn((listener: (event: unknown) => void) => {
      subscribers.push(listener);
      return vi.fn();
    }),
    setModel: vi.fn(async () => undefined),
    setActiveToolsByName: vi.fn(),
    prompt: vi.fn(async () => undefined),
    sendUserMessage: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
    dispose: vi.fn(),
  };

  return {
    providerResponseHooks,
    runExtensionFactories: false,
    subscribers,
    setRuntimeApiKey,
    sessionManagerOpen,
    model,
    agent,
    session,
    createAgentSession: vi.fn(async (_options: unknown) => ({ session })),
    resourceReload: vi.fn(async () => undefined),
    reset() {
      this.runExtensionFactories = false;
      providerResponseHooks.length = 0;
      subscribers.length = 0;
      agent.state.messages = [];
      agent.continue.mockReset();
      agent.continue.mockResolvedValue(undefined);
      session.subscribe.mockClear();
      session.setModel.mockClear();
      session.setActiveToolsByName.mockClear();
      session.prompt.mockReset();
      session.prompt.mockResolvedValue(undefined);
      session.sendUserMessage.mockClear();
      session.abort.mockClear();
      session.dispose.mockClear();
      this.createAgentSession.mockClear();
      this.resourceReload.mockClear();
      setRuntimeApiKey.mockClear();
      sessionManagerOpen.mockClear();
    },
  };
});

vi.mock("@earendil-works/pi-ai", async (importOriginal) => ({
  getCurrentTools: (await importOriginal<typeof import("@earendil-works/pi-ai")>()).getCurrentTools,
  InMemoryCredentialStore: class {
    private store = new Map<string, unknown>();
    async modify(
      providerId: string,
      fn: (current: unknown) => Promise<unknown>
    ) {
      const next = await fn(this.store.get(providerId));
      this.store.set(providerId, next);
      return next;
    }
    async read(providerId: string) {
      return this.store.get(providerId);
    }
  },
  ModelsError: class extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.name = "ModelsError";
      this.code = code;
    }
  },
}));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
  createCodemodeExtension: (await importOriginal<typeof import("@earendil-works/pi-coding-agent")>()).createCodemodeExtension,
  createToolSearchExtension: (await importOriginal<typeof import("@earendil-works/pi-coding-agent")>()).createToolSearchExtension,
  ModelRuntime: {
    create: vi.fn(async () => ({
      setRuntimeApiKey: piMock.setRuntimeApiKey,
      getModel: vi.fn(() => piMock.model),
    })),
  },
  SessionManager: {
    open: piMock.sessionManagerOpen,
  },
  SettingsManager: {
    create: vi.fn(() => ({})),
  },
  DefaultResourceLoader: vi.fn(function (
    this: {
      reload: () => Promise<void>;
      options?: unknown;
    },
    options: { extensionFactories?: Array<(pi: { on: (event: string, hook: (event: { status: number; headers: Record<string, string> }, ctx: { model?: { provider: string } }) => unknown) => void }) => unknown> }
  ) {
    this.reload = piMock.resourceReload;
    this.options = options;
    if (piMock.runExtensionFactories) {
      for (const factory of options.extensionFactories ?? []) factory({
        on: (event, hook) => {
          if (event === "after_provider_response") piMock.providerResponseHooks.push(hook);
        },
      });
    }
  }),
  createAgentSession: piMock.createAgentSession,
}));

afterEach(() => {
  piMock.reset();
  proxyFetchMock.mockReset();
  vi.restoreAllMocks();
});

function startAgentRun(): void {
  for (const subscriber of piMock.subscribers) {
    subscriber({ type: "agent_start" });
  }
}

describe("Pi runner", () => {
  // ALG-595 runAgent/event seam approved by Thinh, comment 959e9e2b.
  // Exercises frame emission and history isolation with fake Pi, not Docker.
  it("emits sanitized quota for the response's current provider outside history", async () => {
    const tempDir = await fs.mkdtemp(path.join(process.cwd(), ".runner-quota-"));
    try {
      const workspaceDir = path.join(tempDir, "workspace");
      await fs.mkdir(workspaceDir);
      piMock.runExtensionFactories = true;
      vi.spyOn(Date, "now").mockReturnValue(1793650000000);
      piMock.session.prompt.mockImplementationOnce(async () => {
        for (const hook of piMock.providerResponseHooks) await hook({ status: 200, headers: {
          "anthropic-ratelimit-unified-5h-utilization": "0.25",
          "anthropic-ratelimit-unified-5h-reset": "2000000000",
          authorization: "RAW_RUNNER_HEADER_SENTINEL_595",
        } }, { model: { provider: "anthropic" } });
        piMock.session.messages.push({ role: "assistant", content: [{ type: "text", text: "done" }] });
      });
      const input = createInput({ workspaceDir, sessionDir: path.join(tempDir, "sessions") });
      input.sdkConfig.model.provider = "openai-codex";
      input.toolDeferral = { enabled: false, alwaysOnTools: [], alwaysOnExtensions: [] };
      const events: ContainerRunnerProtocolEvent[] = [];
      const output = await runAgent(input, event => events.push(event));
      expect(events.filter(event => event.type === "quota")).toEqual([{
        type: "quota", provider: "anthropic", observedAt: 1793650000,
        windows: [{ kind: "five-hour", windowSeconds: 18000, usedPercent: 25, resetAt: 2000000000 }],
      }]);
      expect(output.history).not.toContainEqual(expect.objectContaining({ type: "quota" }));
      expect(JSON.stringify([events, output])).not.toContain("RAW_RUNNER_HEADER_SENTINEL_595");
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it.each(["no quota headers", "invalid quota", "other provider", "missing model", "frame emitter failure"] as const)(
    "keeps runner chat working with %s",
    async (scenario) => {
      const tempDir = await fs.mkdtemp(path.join(process.cwd(), ".runner-quota-"));
      try {
        const workspaceDir = path.join(tempDir, "workspace");
        await fs.mkdir(workspaceDir);
        piMock.runExtensionFactories = true;
        const headers: Record<string, string> = scenario === "no quota headers" ? {} : {
          "anthropic-ratelimit-unified-5h-utilization": scenario === "invalid quota" ? "1.5" : "0.25",
          "anthropic-ratelimit-unified-5h-reset": "2000000000",
          authorization: "RAW_RUNNER_HEADER_SENTINEL_595",
        };
        piMock.session.prompt.mockImplementationOnce(async () => {
          for (const hook of piMock.providerResponseHooks) await hook({ status: 200, headers }, {
            model: scenario === "missing model" ? undefined : { provider: scenario === "other provider" ? "openai-codex" : "anthropic" },
          });
          piMock.session.messages.push({ role: "assistant", content: [{ type: "text", text: "done" }] });
        });
        const input = createInput({ workspaceDir, sessionDir: path.join(tempDir, "sessions") });
        input.toolDeferral = { enabled: false, alwaysOnTools: [], alwaysOnExtensions: [] };
        const events: ContainerRunnerProtocolEvent[] = [];
        const output = await runAgent(input, event => {
          if (scenario === "frame emitter failure" && event.type === "quota") throw new Error("fixture transport failure");
          events.push(event);
        });
        expect(output.text).toBe("done");
        expect(events.filter(event => event.type === "quota")).toEqual([]);
        expect(output.history).not.toContainEqual(expect.objectContaining({ type: "quota" }));
        expect(JSON.stringify([events, output])).not.toContain("RAW_RUNNER_HEADER_SENTINEL_595");
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    },
  );
  it("loads global custom model definitions while keeping user runtime state scoped", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-scoped-"));
    try {
      const workspaceDir = path.join(tempDir, "workspace");
      const sessionDir = path.join(tempDir, "users", "user-1", "sessions", "agent-1");
      await fs.mkdir(workspaceDir, { recursive: true });
      const input = createInput({ workspaceDir, sessionDir });
      input.userId = "user-1";
      input.sdkConfig.model = { provider: "custom-provider", model: "custom-model" };
      await runAgent(input);
      expect(ModelRuntime.create).toHaveBeenLastCalledWith(expect.objectContaining({ modelsPath: "/sessions/models.json" }));
      const runtime = await vi.mocked(ModelRuntime.create).mock.results.at(-1)!.value;
      expect(runtime.getModel).toHaveBeenCalledWith("custom-provider", "custom-model");
      expect(piMock.sessionManagerOpen).toHaveBeenCalledWith(expect.stringContaining("session-1.jsonl"), sessionDir);
      await expect(fs.readFile(path.join(sessionDir, "session-1.jsonl"), "utf-8")).resolves.toBe("");
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("retries a zero-output retryable provider failure in the active session", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    const events: unknown[] = [];
    piMock.session.prompt
      .mockRejectedValueOnce(
        Object.assign(new Error("HTTP 503 Service Unavailable"), {
          headers: { "Retry-After": "0" },
        })
      )
      .mockImplementationOnce(async () => {
        piMock.session.messages.push({
          role: "assistant",
          content: [{ type: "text", text: "recovered" }],
          stopReason: "end_turn",
        });
      });

    await expect(
      runAgent(
        createInput({
          workspaceDir,
          sessionDir,
          retry: { maxAttempts: 3, baseDelaySeconds: 2 },
        }),
        (event) => events.push(event)
      )
    ).resolves.toMatchObject({ text: "recovered" });

    expect(piMock.session.prompt).toHaveBeenCalledTimes(2);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "retry", attempt: 1, delaySeconds: 0 })
    );
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("retries a retryable error stop reason without re-sending the user prompt", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push(
        { role: "user", content: [{ type: "text", text: "Say hi" }] },
        {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "Upstream queue backpressure. Retry after 0s.",
        }
      );
    });
    piMock.agent.continue.mockImplementationOnce(async () => {
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "recovered" }],
        stopReason: "end_turn",
      });
    });

    await expect(
      runAgent(createInput({ workspaceDir, sessionDir }))
    ).resolves.toMatchObject({ text: "recovered" });
    expect(piMock.session.prompt).toHaveBeenCalledTimes(1);
    expect(piMock.agent.continue).toHaveBeenCalledTimes(1);
    expect(
      piMock.session.messages.map(
        (message) => (message as { role: string }).role
      )
    ).toEqual(["user", "assistant"]);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("uses the fallback model after primary retries exhaust without output or tools", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    piMock.session.prompt.mockImplementationOnce(async () => {
      const failed = {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "HTTP 503 Service Unavailable",
      };
      piMock.session.messages.push(
        { role: "user", content: [{ type: "text", text: "Say hi" }] },
        failed
      );
      for (const subscriber of piMock.subscribers) {
        subscriber({ type: "message_end", message: failed });
      }
    });
    piMock.agent.continue.mockImplementationOnce(async () => {
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "fallback answer" }],
        stopReason: "end_turn",
      });
    });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});

    const output = await runAgent(
      createInput({
        workspaceDir,
        sessionDir,
        retry: { maxAttempts: 1, baseDelaySeconds: 0 },
        fallbackModel: { provider: "openai", model: "gpt-5" },
      })
    );
    expect(output).toMatchObject({ text: "fallback answer" });
    expect(piMock.session.setModel).toHaveBeenCalledWith(piMock.model);
    expect(piMock.agent.continue).toHaveBeenCalledTimes(1);
    expect(output.history).not.toContainEqual(
      expect.objectContaining({ type: "meta", stopReason: "error" })
    );
    expect(
      stderr.mock.calls
        .map(([entry]) => String(entry))
        .filter((entry) => entry.startsWith("{"))
        .map((entry) => JSON.parse(entry))
        .find((entry) => entry.event === "model_fallback")
    ).toMatchObject({
      primaryProvider: "anthropic",
      fallbackProvider: "openai",
      primaryFailureCategory: "unavailable",
      fallbackOutcome: "success",
      primaryDurationMs: expect.any(Number),
      fallbackDurationMs: expect.any(Number),
    });
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // ALG-700: runAgent seam with fake Pi session, approved in the issue spec.
  it("fails the run when Pi's overflow compaction fails and no reply was produced", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    piMock.session.prompt.mockImplementationOnce(async () => {
      const failed = {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "400 prompt is too long: 4543685 tokens > 1000000 maximum",
      };
      piMock.session.messages.push(
        { role: "user", content: [{ type: "text", text: "big file" }] },
        failed
      );
      for (const subscriber of piMock.subscribers) subscriber({ type: "message_end", message: failed });
      // Pi's overflow recovery omits the failed answer, then compaction fails.
      piMock.session.messages.pop();
      for (const subscriber of piMock.subscribers) {
        subscriber({ type: "compaction_start", reason: "overflow" });
        subscriber({
          type: "compaction_end",
          reason: "overflow",
          result: undefined,
          aborted: false,
          willRetry: false,
          errorMessage: "Context overflow recovery failed: summarizer said no",
        });
      }
    });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      runAgent(
        createInput({
          workspaceDir,
          sessionDir,
          retry: { maxAttempts: 1, baseDelaySeconds: 0 },
          fallbackModel: { provider: "openai", model: "gpt-5" },
        })
      )
    ).rejects.toThrow("Context overflow recovery failed: summarizer said no");
    expect(piMock.session.setModel).not.toHaveBeenCalled();
    expect(
      stderr.mock.calls
        .map(([entry]) => String(entry))
        .filter((entry) => entry.startsWith("{"))
        .map((entry) => JSON.parse(entry))
        .find((entry) => entry.event === "compaction_end")
    ).toEqual({
      event: "compaction_end",
      reason: "overflow",
      aborted: false,
      willRetry: false,
      errorMessage: "Context overflow recovery failed: summarizer said no",
    });
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("fails the run when Pi drops a failed overflow answer with nothing to compact", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    piMock.session.prompt.mockImplementationOnce(async () => {
      const failed = {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "400 prompt is too long: 4543685 tokens > 1000000 maximum",
      };
      piMock.session.messages.push(
        { role: "user", content: [{ type: "text", text: "huge paste" }] },
        failed
      );
      for (const subscriber of piMock.subscribers) subscriber({ type: "message_end", message: failed });
      // Pi omits the failed answer; with nothing to compact it emits no compaction event.
      piMock.session.messages.pop();
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      runAgent(createInput({ workspaceDir, sessionDir, retry: { maxAttempts: 1, baseDelaySeconds: 0 } }))
    ).rejects.toThrow("400 prompt is too long: 4543685 tokens > 1000000 maximum");
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("reports a user abort during overflow compaction as aborted, not failed", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    piMock.session.prompt.mockImplementationOnce(async () => {
      const failed = {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "400 prompt is too long: 4543685 tokens > 1000000 maximum",
      };
      piMock.session.messages.push(
        { role: "user", content: [{ type: "text", text: "big file" }] },
        failed
      );
      for (const subscriber of piMock.subscribers) subscriber({ type: "message_end", message: failed });
      piMock.session.messages.pop();
      abortActiveAgent();
      for (const subscriber of piMock.subscribers) {
        subscriber({ type: "compaction_end", reason: "overflow", result: undefined, aborted: true, willRetry: false });
      }
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const output = await runAgent(
      createInput({ workspaceDir, sessionDir, retry: { maxAttempts: 1, baseDelaySeconds: 0 } })
    );
    expect(output).toMatchObject({ text: "", aborted: true });
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("keeps the reply when Pi's overflow compaction succeeds and the turn is retried", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push({ role: "user", content: [{ type: "text", text: "long chat" }] });
      for (const subscriber of piMock.subscribers) {
        subscriber({
          type: "compaction_end",
          reason: "overflow",
          result: { summary: "earlier chat", firstKeptEntryId: "e1", tokensBefore: 900000 },
          aborted: false,
          willRetry: true,
        });
      }
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "answer after compaction" }],
        stopReason: "stop",
      });
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const output = await runAgent(createInput({ workspaceDir, sessionDir }));
    expect(output).toMatchObject({ text: "answer after compaction", aborted: false });
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("falls back once without retrying a tagged 400 invalid request", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    const primaryFailure = '400 {"type":"error","error":{"type":"invalid_request_error","message":"invalid timeout parameter"}}';
    const fallback = { provider: "openai", model: "gpt-5", id: "gpt-5" };
    piMock.session.prompt.mockImplementationOnce(async () => {
      const runtime = await vi.mocked(ModelRuntime.create).mock.results.at(-1)!.value;
      vi.mocked(runtime.getModel).mockReturnValue(fallback as ReturnType<typeof runtime.getModel>);
      piMock.session.messages.push(
        { role: "user", content: [{ type: "text", text: "Say hi" }] },
        { role: "assistant", content: [], stopReason: "error", errorMessage: primaryFailure }
      );
    });
    piMock.agent.continue.mockImplementationOnce(async () => {
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "fallback answer" }],
        stopReason: "end_turn",
      });
    });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const onStreamEvent = vi.fn();

    const output = await runAgent(
      createInput({
        workspaceDir,
        sessionDir,
        retry: { maxAttempts: 3, baseDelaySeconds: 0 },
        fallbackModel: { provider: "openai", model: "gpt-5" },
      }),
      onStreamEvent
    );

    expect(output).toMatchObject({ text: "fallback answer" });
    expect(piMock.session.setModel).toHaveBeenCalledTimes(1);
    expect(piMock.session.setModel).toHaveBeenCalledWith(fallback);
    expect(piMock.agent.continue).toHaveBeenCalledTimes(1);
    expect(onStreamEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: "retry" }));
    const events = stderr.mock.calls
      .map(([entry]) => String(entry))
      .filter((entry) => entry.startsWith("{"))
      .map((entry) => JSON.parse(entry));
    expect(events.filter((entry) => entry.event === "model_primary_attempt")).toHaveLength(1);
    expect(events.find((entry) => entry.event === "model_fallback")).toMatchObject({
      primaryFailure,
      primaryFailureCategory: "invalid_request",
      fallbackOutcome: "success",
    });
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it.each([
    [{ type: "text", text: "partial" }],
    [{ type: "toolCall", id: "tool-1" }],
  ])("does not replay a tagged 400 after visible output: %j", async (...content) => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    const primaryFailure = "400 invalid_request_error: invalid timeout parameter";
    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push(
        { role: "user", content: [{ type: "text", text: "Say hi" }] },
        { role: "assistant", content, stopReason: "error", errorMessage: primaryFailure }
      );
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(runAgent(createInput({
      workspaceDir,
      sessionDir,
      retry: { maxAttempts: 3, baseDelaySeconds: 0 },
      fallbackModel: { provider: "openai", model: "gpt-5" },
    }))).rejects.toThrow(`Agent error: ${primaryFailure}`);
    expect(piMock.session.setModel).not.toHaveBeenCalled();
    expect(piMock.agent.continue).not.toHaveBeenCalled();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("uses the fallback when only an earlier completed turn ran a tool", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    piMock.session.prompt.mockImplementationOnce(async () => {
      for (const subscriber of piMock.subscribers) {
        subscriber({
          type: "tool_execution_start",
          toolCallId: "tool-1",
          toolName: "bash",
          args: { command: "echo hi" },
        });
        subscriber({
          type: "tool_execution_end",
          toolCallId: "tool-1",
          toolName: "bash",
          result: { content: [{ type: "text", text: "hi" }] },
          isError: false,
        });
      }
      piMock.session.messages.push(
        { role: "user", content: [{ type: "text", text: "Say hi" }] },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "tool-1" }],
          stopReason: "toolUse",
        },
        { role: "toolResult", content: [{ type: "text", text: "hi" }] },
        {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "HTTP 503 Service Unavailable",
        }
      );
    });
    piMock.agent.continue.mockImplementationOnce(async () => {
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "fallback answer" }],
        stopReason: "end_turn",
      });
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const output = await runAgent(
      createInput({
        workspaceDir,
        sessionDir,
        retry: { maxAttempts: 1, baseDelaySeconds: 0 },
        fallbackModel: { provider: "openai", model: "gpt-5" },
      })
    );

    expect(output).toMatchObject({ text: "fallback answer" });
    expect(piMock.session.setModel).toHaveBeenCalledWith(piMock.model);
    expect(piMock.agent.continue).toHaveBeenCalledTimes(1);
    expect(
      piMock.session.messages.map(
        (message) => (message as { role: string }).role
      )
    ).toEqual(["user", "assistant", "toolResult", "assistant"]);
    expect(
      output.history?.filter((event) => event.type === "tool_result")
    ).toHaveLength(1);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("does not use the fallback when the failed turn itself called a tool", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push(
        { role: "user", content: [{ type: "text", text: "Say hi" }] },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "tool-1" }],
          stopReason: "error",
          errorMessage: "HTTP 503 Service Unavailable",
        }
      );
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      runAgent(
        createInput({
          workspaceDir,
          sessionDir,
          retry: { maxAttempts: 1, baseDelaySeconds: 0 },
          fallbackModel: { provider: "openai", model: "gpt-5" },
        })
      )
    ).rejects.toThrow("Agent error: HTTP 503 Service Unavailable");
    expect(piMock.session.setModel).not.toHaveBeenCalled();
    expect(piMock.agent.continue).not.toHaveBeenCalled();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("does not use the fallback when the failed turn showed partial text", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push(
        { role: "user", content: [{ type: "text", text: "Say hi" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "partial" }],
          stopReason: "error",
          errorMessage: "HTTP 503 Service Unavailable",
        }
      );
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      runAgent(
        createInput({
          workspaceDir,
          sessionDir,
          retry: { maxAttempts: 1, baseDelaySeconds: 0 },
          fallbackModel: { provider: "openai", model: "gpt-5" },
        })
      )
    ).rejects.toThrow("Agent error: HTTP 503 Service Unavailable");
    expect(piMock.session.setModel).not.toHaveBeenCalled();
    expect(piMock.agent.continue).not.toHaveBeenCalled();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("retries a failed turn that follows earlier tool activity", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    const events: unknown[] = [];
    piMock.session.prompt.mockImplementationOnce(async () => {
      for (const subscriber of piMock.subscribers) {
        subscriber({
          type: "tool_execution_start",
          toolCallId: "tool-1",
          toolName: "bash",
          args: { command: "echo hi" },
        });
        subscriber({
          type: "tool_execution_end",
          toolCallId: "tool-1",
          toolName: "bash",
          result: { content: [{ type: "text", text: "hi" }] },
          isError: false,
        });
      }
      piMock.session.messages.push(
        { role: "user", content: [{ type: "text", text: "Say hi" }] },
        { role: "assistant", content: [{ type: "toolCall", id: "tool-1" }] },
        { role: "toolResult", content: [{ type: "text", text: "hi" }] },
        {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage:
            "Upstream error from Relace: Queued past the 0.2s queue-time bound. Retry after 0s.",
        }
      );
    });
    piMock.agent.continue.mockImplementationOnce(async () => {
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "recovered" }],
        stopReason: "end_turn",
      });
    });

    await expect(
      runAgent(createInput({ workspaceDir, sessionDir }), (event) =>
        events.push(event)
      )
    ).resolves.toMatchObject({ text: "recovered" });
    expect(piMock.agent.continue).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "retry", attempt: 1, delaySeconds: 0 })
    );
    expect(
      piMock.session.messages.map(
        (message) => (message as { role: string }).role
      )
    ).toEqual(["user", "assistant", "toolResult", "assistant"]);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("publishes and cleans up the runtime session when setup fails", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    piMock.resourceReload.mockRejectedValueOnce(new Error("setup failed"));

    await expect(
      runAgent(createInput({ workspaceDir, sessionDir }))
    ).rejects.toThrow("setup failed");

    await expect(
      fs.readFile(path.join(sessionDir, "session-1.jsonl"), "utf8")
    ).resolves.toBe("");
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("runs the Pi session, returns history events, and streams events", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    await fs.writeFile(path.join(workspaceDir, "AGENTS.md"), "agent docs");

    piMock.session.prompt.mockImplementationOnce(async () => {
      const assistant = {
        role: "assistant",
        content: [{ type: "text", text: "hello from pi" }],
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        api: "messages",
        usage: { inputTokens: 1, outputTokens: 2 },
        stopReason: "end_turn",
      };

      for (const subscriber of piMock.subscribers) {
        subscriber({
          type: "message_update",
          message: assistant,
          assistantMessageEvent: { type: "text_delta", delta: "hello" },
        });
        subscriber({
          type: "tool_execution_start",
          toolCallId: "tool-1",
          toolName: "bash",
          args: { cmd: "pwd" },
        });
        subscriber({
          type: "tool_execution_end",
          toolCallId: "tool-1",
          toolName: "bash",
          result: { content: [{ type: "text", text: workspaceDir }] },
          isError: false,
        });
        subscriber({ type: "message_end", message: assistant });
      }
      piMock.session.messages.push(assistant);
    });

    const streamedEvents: unknown[] = [];
    const output = await runAgent(
      createInput({ workspaceDir, sessionDir }),
      (event) => {
        streamedEvents.push(event);
      }
    );

    expect(output.text).toBe("hello from pi");
    expect(
      output.history?.map((event) => (event as { type: string }).type)
    ).toEqual([
      "user",
      "system_prompt",
      "assistant_text",
      "tool_call",
      "tool_result",
      "meta",
      "turn_end",
    ]);
    expect(
      streamedEvents.map((event) => (event as { type: string }).type)
    ).toEqual([
      "system_prompt",
      "assistant_text",
      "tool_call",
      "tool_result",
      "meta",
      "turn_end",
    ]);
    expect(piMock.setRuntimeApiKey).toHaveBeenCalledWith(
      "anthropic",
      "onecli-proxy-managed"
    );
    expect(piMock.createAgentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: ["read", "bash", "edit", "write", "send_file", "tool_search"],
      })
    );
    expect(piMock.session.dispose).toHaveBeenCalledTimes(1);

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("seeds oauth credentials and skips the api-key placeholder for that provider", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });

    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "done" }],
      });
    });

    await runAgent(
      createInput({
        workspaceDir,
        sessionDir,
        oauthTokens: {
          anthropic: {
            accessToken: "access-1",
            expiresAt: Date.now() + 60 * 60 * 1000,
          },
        },
      })
    );

    expect(piMock.setRuntimeApiKey).not.toHaveBeenCalled();

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("renews a near-expiry seeded token via the gateway before the retry-entry prompt", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });

    const fetchMock = vi.spyOn(global, "fetch").mockResolvedValue(
      Response.json(
        {
          accessToken: "renewed-access",
          expiresAt: Date.now() + 60 * 60 * 1000,
        },
        { status: 200 }
      )
    );
    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "done" }],
      });
    });

    await runAgent(
      createInput({
        workspaceDir,
        sessionDir,
        oauthTokens: {
          anthropic: {
            accessToken: "access-1",
            // Under the 10-minute renewal threshold.
            expiresAt: Date.now() + 5 * 60 * 1000,
          },
        },
      })
    );

    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        href: "http://gateway:3000/internal/oauth-token",
      }),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          provider: "anthropic",
          agentId: "agent-1",
          agentToken: "token-1",
          sessionId: "session-1",
        }),
      })
    );

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("renews the fallback provider's token before the fallback prompt, independent of the primary entry check, and skips its api-key placeholder", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });

    vi.useFakeTimers();
    const startedAt = Date.now();
    const fetchMock = vi.spyOn(global, "fetch").mockResolvedValue(
      Response.json(
        {
          accessToken: "fallback-renewed",
          expiresAt: startedAt + 60 * 60 * 1000,
        },
        { status: 200 }
      )
    );
    piMock.session.prompt.mockImplementationOnce(async () => {
      // Simulate the primary attempt itself taking 6 minutes before it
      // fails, dropping validity to 5 minutes — under the threshold — only
      // after the primary entry check (at startedAt) already ran and saw it
      // as fresh. Any renewal observed below can only be the fallback
      // branch's own check.
      vi.setSystemTime(startedAt + 6 * 60 * 1000);
      const failed = {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "HTTP 503 Service Unavailable",
      };
      piMock.session.messages.push(
        { role: "user", content: [{ type: "text", text: "Say hi" }] },
        failed
      );
      for (const subscriber of piMock.subscribers) {
        subscriber({ type: "message_end", message: failed });
      }
    });
    piMock.agent.continue.mockImplementationOnce(async () => {
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "fallback answer" }],
        stopReason: "end_turn",
      });
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    // The mocked `getModel` always resolves to piMock.model ("anthropic"),
    // so seed that provider to exercise the fallback branch's own renewal
    // and setRuntimeApiKey-skip logic (runner.ts's fallback path checks
    // `fallback.provider`, i.e. the resolved model, not the requested
    // fallback config's provider string).
    let output;
    try {
      output = await runAgent(
        createInput({
          workspaceDir,
          sessionDir,
          retry: { maxAttempts: 1, baseDelaySeconds: 0 },
          fallbackModel: { provider: "openai", model: "gpt-5" },
          oauthTokens: {
            anthropic: {
              accessToken: "access-1",
              expiresAt: startedAt + 11 * 60 * 1000,
            },
          },
        })
      );
    } finally {
      vi.useRealTimers();
    }

    expect(output).toMatchObject({ text: "fallback answer" });
    expect(piMock.setRuntimeApiKey).not.toHaveBeenCalled();
    // Seeded 11 minutes out at start, so the primary entry check never
    // renews; the single fetch call below can only be the fallback branch's
    // own check.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        href: "http://gateway:3000/internal/oauth-token",
      }),
      expect.objectContaining({ method: "POST" })
    );

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("recovers via resumeAfterFailedTurn, not a second prompt, when the initial prompt's oauth self-refresh fails mid-turn", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });

    const fetchMock = vi.spyOn(global, "fetch").mockResolvedValue(
      Response.json(
        {
          accessToken: "renewed-access",
          expiresAt: Date.now() + 60 * 60 * 1000,
        },
        { status: 200 }
      )
    );
    piMock.session.prompt.mockImplementationOnce(async () => {
      // Mirrors the real SDK: the user turn is appended to history before
      // auth is resolved, so a thrown auth failure still leaves it appended.
      // A retry that calls `session.prompt` again (rather than resuming)
      // would append a second, duplicate user message.
      piMock.session.messages.push({
        role: "user",
        content: [{ type: "text", text: "hello" }],
      });
      throw new ModelsError("oauth", "OAuth refresh failed for anthropic");
    });
    piMock.agent.continue.mockImplementationOnce(async () => {
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "recovered" }],
        stopReason: "end_turn",
      });
    });

    const output = await runAgent(
      createInput({
        workspaceDir,
        sessionDir,
        // Far above the proactive threshold: the failure below can only come
        // from the SDK's own mid-turn self-refresh, not our entry check.
        oauthTokens: {
          anthropic: {
            accessToken: "access-1",
            expiresAt: Date.now() + 60 * 60 * 1000,
          },
        },
      })
    );

    expect(output).toMatchObject({ text: "recovered" });
    // The recovery goes through `session.agent.continue()` (via
    // resumeAfterFailedTurn), never a second `session.prompt` call — so the
    // user message from the failed attempt is not duplicated.
    expect(piMock.session.prompt).toHaveBeenCalledTimes(1);
    expect(piMock.agent.continue).toHaveBeenCalledTimes(1);
    expect(
      piMock.session.messages.map(
        (message) => (message as { role: string }).role
      )
    ).toEqual(["user", "assistant"]);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        href: "http://gateway:3000/internal/oauth-token",
      }),
      expect.objectContaining({ method: "POST" })
    );

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("does not retry the prompt when the forced renewal itself fails", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });

    vi.spyOn(global, "fetch").mockResolvedValue(
      Response.json({ error: "gateway unreachable" }, { status: 502 })
    );
    piMock.session.prompt.mockImplementationOnce(async () => {
      throw new ModelsError("oauth", "OAuth refresh failed for anthropic");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      runAgent(
        createInput({
          workspaceDir,
          sessionDir,
          oauthTokens: {
            anthropic: {
              accessToken: "access-1",
              expiresAt: Date.now() + 60 * 60 * 1000,
            },
          },
        })
      )
    ).rejects.toThrow("OAuth refresh failed for anthropic");

    // A renewal that didn't actually replace the token would just fail the
    // same way again, so it must not retry — the original error is the more
    // informative one to surface.
    expect(piMock.session.prompt).toHaveBeenCalledTimes(1);
    expect(piMock.agent.continue).not.toHaveBeenCalled();

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("renews before delivering a follow-up to an already-active session, independent of the entry check", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });

    vi.useFakeTimers();
    const startedAt = Date.now();
    const fetchMock = vi.spyOn(global, "fetch").mockResolvedValue(
      Response.json(
        {
          accessToken: "renewed-access",
          expiresAt: startedAt + 60 * 60 * 1000,
        },
        { status: 200 }
      )
    );

    // Seeded 11 minutes out: the retry-entry check (above) sees it as fresh
    // and does not renew. Simulate the turn running for 6 minutes before the
    // follow-up arrives, dropping validity to 5 minutes — under the
    // threshold — so any renewal observed below can only come from
    // `sendFollowUpMessage`'s own check on the already-active session.
    piMock.session.prompt.mockImplementationOnce(async () => {
      startAgentRun();
      vi.setSystemTime(startedAt + 6 * 60 * 1000);
      await sendFollowUpMessage({ message: "keep going" });
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "done" }],
      });
    });

    try {
      await runAgent(
        createInput({
          workspaceDir,
          sessionDir,
          oauthTokens: {
            anthropic: {
              accessToken: "access-1",
              expiresAt: startedAt + 11 * 60 * 1000,
            },
          },
        })
      );
    } finally {
      vi.useRealTimers();
    }

    // Seeded 11 minutes out at start, so the retry-entry check never renews;
    // the single fetch call below can only be the follow-up's own check.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(piMock.session.sendUserMessage).toHaveBeenCalledWith("keep going", {
      deliverAs: "steer",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        href: "http://gateway:3000/internal/oauth-token",
      }),
      expect.objectContaining({ method: "POST" })
    );

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("registers extension tools from extensionTools", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });

    proxyFetchMock.mockResolvedValue(
      Response.json({ ok: true, value: 42 }, { status: 200 })
    );
    vi.spyOn(global, "fetch").mockResolvedValue(
      Response.json({ ok: true, value: 42 }, { status: 200 })
    );

    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "done" }],
      });
    });

    await runAgent(
      createInput({
        workspaceDir,
        sessionDir,
        extensionSystemPrompts: ["Use extension tools first."],
        extensionTools: [
          {
            extensionId: "board",
            name: "scratchpad.read",
            description: "Read scratchpad",
            parameters: {
              type: "object",
              properties: {},
            },
          },
        ],
      })
    );

    const createAgentSessionCalls = piMock.createAgentSession.mock
      .calls as unknown as Array<
      [
        {
          tools: string[];
          customTools: Array<{
            name: string;
            execute: (_id: string, args: unknown) => Promise<unknown>;
          }>;
          resourceLoader: {
            options?: {
              systemPromptOverride?: () => string;
              appendSystemPrompt?: string[];
            };
          };
        },
      ]
    >;
    const createAgentSessionArgs = createAgentSessionCalls[0]?.[0];
    if (!createAgentSessionArgs) {
      throw new Error("createAgentSession was not called");
    }
    const customToolNames = createAgentSessionArgs.customTools.map(
      (tool) => tool.name
    );
    expect(customToolNames).toEqual(["scratchpad_read", "send_file"]);
    expect(createAgentSessionArgs.tools).toEqual([
      "read",
      "bash",
      "edit",
      "write",
      "scratchpad_read",
      "send_file",
      "tool_search",
    ]);
    expect(customToolNames).not.toEqual(
      expect.arrayContaining([
        "project_create",
        "project_get",
        "project_update",
        "project_comment",
      ])
    );
    expect(
      customToolNames.every((name) => /^[a-zA-Z0-9_-]{1,128}$/.test(name))
    ).toBe(true);
    const extensionTool = createAgentSessionArgs.customTools.find(
      (tool) => tool.name === "scratchpad_read"
    );

    expect(extensionTool).toBeDefined();
    expect(extensionTool).toMatchObject({
      promptSnippet: "Read scratchpad",
    });
    vi.mocked(global.fetch).mockResolvedValue(
      Response.json({ content: "scratch" }, { status: 200 })
    );
    await extensionTool?.execute("tool-2", {});
    expect(global.fetch).toHaveBeenCalledWith(
      expect.objectContaining({
        href: expect.stringContaining("/internal/tools"),
      }),
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "content-type": "application/json",
          "X-Agent-Id": "agent-1",
          "X-Agent-Token": "token-1",
        }),
        body: JSON.stringify({
          tool: "scratchpad.read",
          args: {},
          agentId: "agent-1",
          agentToken: "token-1",
          sessionId: "session-1",
          toolCallId: "tool-2",
          timeoutSeconds: 300,
          modelToolName: "scratchpad_read",
        }),
      })
    );

    expect(
      createAgentSessionArgs.resourceLoader.options?.appendSystemPrompt
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining("isolated Yoplai container"),
        "Use extension tools first.",
      ])
    );
    expect(
      createAgentSessionArgs.resourceLoader.options?.systemPromptOverride?.()
    ).toContain(
      "You are an AI agent running inside Yoplai, a self-hosted multi-agent gateway."
    );

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("writes large extension tool results to workspace data", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });

    vi.spyOn(global, "fetch").mockResolvedValue(
      Response.json({ rows: ["x".repeat(25_000)] }, { status: 200 })
    );
    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "done" }],
      });
    });

    await runAgent(
      createInput({
        workspaceDir,
        sessionDir,
        extensionTools: [
          {
            extensionId: "gsheets",
            name: "gsheets.read_sheet",
            description: "Read sheet",
            parameters: {
              type: "object",
              properties: {},
            },
          },
        ],
      })
    );

    const createAgentSessionCalls = piMock.createAgentSession.mock
      .calls as unknown as Array<
      [
        {
          customTools: Array<{
            name: string;
            execute: (
              id: string,
              args: unknown
            ) => Promise<{
              content: Array<{ type: "text"; text: string }>;
              details: unknown;
            }>;
          }>;
        },
      ]
    >;
    const tool = createAgentSessionCalls[0]?.[0].customTools.find(
      (candidate) => candidate.name === "gsheets_read_sheet"
    );
    const result = await tool?.execute("tool-2", {});
    const text = result?.content[0]?.text ?? "";
    const match = text.match(/saved to (.+?\.json)/);
    expect(match?.[1]).toBeDefined();
    expect(text).toContain("Use that file path directly");
    expect(text).toContain("Preview:");
    expect(await fs.readFile(String(match?.[1]), "utf8")).toContain(
      "x".repeat(25_000)
    );

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("awaits gateway registration from send_file and propagates failures", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });

    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "done" }],
      });
    });

    const streamedEvents: unknown[] = [];
    await runAgent(createInput({ workspaceDir, sessionDir }), (event) => {
      streamedEvents.push(event);
    });

    const createAgentSessionArgs = piMock.createAgentSession.mock
      .calls[0]?.[0] as
      | {
          customTools: Array<{
            name: string;
            execute: (_id: string, args: unknown) => Promise<unknown>;
          }>;
        }
      | undefined;
    const sendFile = createAgentSessionArgs?.customTools.find(
      (tool) => tool.name === "send_file"
    );
    let confirm: (response: Response) => void = () => {};
    const fetchMock = vi.spyOn(global, "fetch").mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          confirm = resolve;
        })
    );
    let completed = false;
    const pending = sendFile
      ?.execute("tool-3", { path: "/workspace/data/report.csv" })
      .then((result) => {
        completed = true;
        return result;
      });
    await Promise.resolve();
    expect(completed).toBe(false);
    expect(streamedEvents).not.toContainEqual(
      expect.objectContaining({ type: "file_output" })
    );
    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({ pathname: "/internal/tools" }),
      expect.objectContaining({
        body: expect.stringContaining('"tool":"__register_file_output"'),
      })
    );
    confirm(Response.json({ registered: true }));
    await expect(pending).resolves.toMatchObject({
      content: [{ text: "File sent to user" }],
    });

    fetchMock.mockResolvedValueOnce(Response.json({
      registered: true,
      project: { status: "added", name: "report.csv" },
    }));
    await expect(
      sendFile?.execute("tool-project-added", { path: "/workspace/data/report.csv" })
    ).resolves.toMatchObject({
      content: [{ text: 'File sent to user. Added to the project files as "report.csv".' }],
    });

    fetchMock.mockResolvedValueOnce(Response.json({
      registered: true,
      project: { status: "already_in_project", name: "report (2).csv" },
    }));
    await expect(
      sendFile?.execute("tool-project-existing", { path: "/workspace/data/report.csv" })
    ).resolves.toMatchObject({
      content: [{ text: 'File sent to user. Already in the project files as "report (2).csv".' }],
    });

    fetchMock.mockResolvedValueOnce(Response.json({
      registered: true,
      project: { status: "not_added", reason: "project changed" },
    }));
    await expect(
      sendFile?.execute("tool-project-rejected", { path: "/workspace/data/report.csv" })
    ).resolves.toMatchObject({
      content: [{ text: "File sent to user. NOT added to the project files: project changed." }],
    });

    fetchMock.mockResolvedValueOnce(Response.json({
      registered: true,
      project: { status: "added", name: "report.pdf", extractionError: "Could not read PDF" },
    }));
    await expect(
      sendFile?.execute("tool-project-extraction-failed", { path: "/workspace/data/report.pdf" })
    ).resolves.toMatchObject({
      content: [{ text: 'File sent to user. Added to the project files as "report.pdf". Text extraction failed: Could not read PDF.' }],
    });

    fetchMock.mockResolvedValueOnce(
      Response.json({ error: "source missing" }, { status: 500 })
    );
    await expect(
      sendFile?.execute("tool-4", { path: "/workspace/data/missing.csv" })
    ).rejects.toThrow("source missing");
    fetchMock.mockRejectedValueOnce(new Error("transport failed"));
    await expect(
      sendFile?.execute("tool-5", { path: "/workspace/data/report.csv" })
    ).rejects.toThrow("transport failed");
    fetchMock.mockResolvedValueOnce(Response.json({}));
    await expect(
      sendFile?.execute("tool-6", { path: "/workspace/data/report.csv" })
    ).rejects.toThrow("did not confirm");

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("steers follow-up IPC messages into the active session", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });

    piMock.session.prompt.mockImplementationOnce(async () => {
      startAgentRun();
      await sendFollowUpMessage({ message: "keep going" });
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "done" }],
      });
    });

    await runAgent(createInput({ workspaceDir, sessionDir }));

    expect(piMock.session.sendUserMessage).toHaveBeenCalledWith("keep going", {
      deliverAs: "steer",
    });

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("delivers a matching envelope and suppresses ones addressed elsewhere", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });

    const owner = {
      agentId: "agent-1",
      sessionId: "session-1",
      runId: "run-1",
    };
    const envelope = (
      overrides: Partial<typeof owner> & { message: string }
    ) => ({
      timestamp: 1,
      agentId: owner.agentId,
      sessionId: owner.sessionId,
      runId: owner.runId,
      ...overrides,
    });

    piMock.session.prompt.mockImplementationOnce(async () => {
      startAgentRun();
      await sendFollowUpMessage(
        envelope({ message: "other session", sessionId: "session-2" }),
        owner
      );
      await sendFollowUpMessage(
        envelope({ message: "other run", runId: "run-2" }),
        owner
      );
      await sendFollowUpMessage(
        envelope({ message: "other agent", agentId: "agent-2" }),
        owner
      );
      await sendFollowUpMessage(envelope({ message: "for me" }), owner);
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "done" }],
      });
    });

    await runAgent(createInput({ workspaceDir, sessionDir, runId: "run-1" }));

    expect(piMock.session.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(piMock.session.sendUserMessage).toHaveBeenCalledWith("for me", {
      deliverAs: "steer",
    });

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("still delivers legacy identity-free IPC messages", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });

    piMock.session.prompt.mockImplementationOnce(async () => {
      startAgentRun();
      await sendFollowUpMessage("bare string", {
        agentId: "agent-1",
        sessionId: "session-1",
        runId: "run-1",
      });
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "done" }],
      });
    });

    await runAgent(createInput({ workspaceDir, sessionDir, runId: "run-1" }));

    expect(piMock.session.sendUserMessage).toHaveBeenCalledWith("bare string", {
      deliverAs: "steer",
    });

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("delivers to a container launched without a runId but still rejects other sessions", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });

    // Containers from the previous image carry no runId, so ownership falls
    // back to agent + session rather than rejecting every follow-up.
    const legacyOwner = {
      agentId: "agent-1",
      sessionId: "session-1",
      runId: undefined,
    };

    piMock.session.prompt.mockImplementationOnce(async () => {
      startAgentRun();
      await sendFollowUpMessage(
        {
          message: "other session",
          timestamp: 1,
          agentId: "agent-1",
          sessionId: "session-2",
          runId: "run-9",
        },
        legacyOwner
      );
      await sendFollowUpMessage(
        {
          message: "for me",
          timestamp: 1,
          agentId: "agent-1",
          sessionId: "session-1",
          runId: "run-9",
        },
        legacyOwner
      );
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "done" }],
      });
    });

    await runAgent(createInput({ workspaceDir, sessionDir }));

    expect(piMock.session.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(piMock.session.sendUserMessage).toHaveBeenCalledWith("for me", {
      deliverAs: "steer",
    });

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("queues IPC messages received before the Pi session is ready", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    await sendFollowUpMessage({ message: "already queued" });

    piMock.session.prompt.mockImplementationOnce(async () => {
      // A follow-up sent before the initial run starts would make pi start a
      // separate run ahead of the user's original message.
      expect(piMock.session.sendUserMessage).not.toHaveBeenCalled();
      await sendFollowUpMessage({ message: "still starting" });
      expect(piMock.session.sendUserMessage).not.toHaveBeenCalled();
      startAgentRun();
      await Promise.resolve();
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "done" }],
      });
    });

    await runAgent(createInput({ workspaceDir, sessionDir }));

    expect(piMock.session.sendUserMessage.mock.calls).toEqual([
      ["already queued", { deliverAs: "steer" }],
      ["still starting", { deliverAs: "steer" }],
    ]);

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // ALG-690 seam (issue spec, Testing Decisions): the published session file
  // is unchanged when the model reports a safety refusal.
  it.each([
    [
      "errored turn",
      (refusal: string) => {
        piMock.session.messages.push(
          { role: "user", content: [{ type: "text", text: "flagged" }] },
          { role: "assistant", content: [], stopReason: "error", errorMessage: refusal }
        );
      },
    ],
    [
      "thrown error",
      (refusal: string) => {
        throw Object.assign(new Error(`400 invalid_request_error: ${refusal}`), {
          status: 400,
        });
      },
    ],
  ])("keeps the published session unchanged after a safety refusal (%s)", async (_label, fail) => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    const published = path.join(sessionDir, "session-1.jsonl");
    const before = `${JSON.stringify({ type: "message", text: "earlier turn" })}\n`;
    await fs.writeFile(published, before);
    const refusal = "Cyber safeguards flagged this message.";
    piMock.session.prompt.mockImplementationOnce(async () => {
      const [[runtimeFile]] = piMock.sessionManagerOpen.mock.calls as unknown as [[string]];
      await fs.appendFile(
        runtimeFile,
        `${JSON.stringify({ type: "message", text: "flagged turn" })}\n`
      );
      fail(refusal);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      runAgent(
        createInput({
          workspaceDir,
          sessionDir,
          retry: { maxAttempts: 1, baseDelaySeconds: 0 },
          fallbackModel: { provider: "openai", model: "gpt-5" },
        })
      )
    ).rejects.toThrow(refusal);

    await expect(fs.readFile(published, "utf8")).resolves.toBe(before);
    expect(piMock.session.setModel).not.toHaveBeenCalled();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("publishes the Pi session under sessionDir after the runtime ends", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });

    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "done" }],
      });
    });

    await runAgent(createInput({ workspaceDir, sessionDir }));

    expect(piMock.sessionManagerOpen).not.toHaveBeenCalledWith(
      path.join(sessionDir, "session-1.jsonl"),
      sessionDir
    );
    await expect(
      fs.readFile(path.join(sessionDir, "session-1.jsonl"), "utf8")
    ).resolves.toBe("");

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("includes non-image attachment paths in the prompt", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });

    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        stopReason: "end_turn",
      });
    });

    await runAgent(
      createInput({
        workspaceDir,
        sessionDir,
        attachments: [
          {
            path: "/workspace/uploads/1-report.xlsx",
            filename: "report.xlsx",
            mimeType:
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            size: 1234,
          },
        ],
      })
    );

    expect(piMock.session.prompt).toHaveBeenCalledWith(
      expect.stringContaining("/workspace/uploads/1-report.xlsx"),
      undefined
    );
    expect(piMock.session.prompt).toHaveBeenCalledWith(
      expect.stringContaining("Use read/bash to inspect them"),
      undefined
    );

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("does not load image pixels when the gateway supplied image descriptions", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        stopReason: "end_turn",
      });
    });
    await runAgent(
      createInput({
        workspaceDir,
        sessionDir,
        message:
          "[Image 1 description — generated from, not the original image]",
        attachments: [
          { path: "/workspace/uploads/missing.png", mimeType: "image/png" },
        ],
        imageInputSupported: false,
      })
    );
    expect(piMock.session.prompt).toHaveBeenCalledWith(
      expect.stringContaining("generated from, not the original image"),
      undefined
    );
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("appends channel context to the system prompt and emits full/system context history", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });

    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "done" }],
      });
    });

    const output = await runAgent(
      { ...createInput({
        workspaceDir,
        sessionDir,
        context: {
          kind: "slack",
          blocks: [
            {
              type: "metadata",
              channel: "slack",
              place: "#projects / thread:1.1",
              conversationType: "thread_reply",
              sender: "alice",
            },
            { type: "channel_name", name: "projects" },
            { type: "sender_identity", unpaired: true },
          ],
        },
      }), platformName: "Acme" }
    );

    const createAgentSessionArgs = piMock.createAgentSession.mock
      .calls[0]?.[0] as
      | {
          resourceLoader: {
            options?: {
              appendSystemPrompt?: string[];
              systemPromptOverride?: () => string;
            };
          };
        }
      | undefined;
    expect(createAgentSessionArgs?.resourceLoader.options?.systemPromptOverride?.()).toContain("running inside Acme, a self-hosted multi-agent gateway.");
    expect(
      createAgentSessionArgs?.resourceLoader.options?.appendSystemPrompt
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining("[CHANNEL CONTEXT]"),
        expect.stringContaining("channel: slack"),
        expect.stringContaining("isolated Acme container"),
        expect.stringContaining("Acme account"),
      ])
    );
    expect(piMock.session.prompt).toHaveBeenCalledWith(
      expect.stringContaining("[CHANNEL CONTEXT]"),
      undefined
    );
    expect(
      output.history?.map((event) => (event as { type: string }).type)
    ).toContain("system_prompt");
    expect(
      output.history?.map((event) => (event as { type: string }).type)
    ).toContain("system_context");
    expect(output.history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "system_prompt",
          text: expect.stringContaining("[CHANNEL CONTEXT]"),
        }),
      ])
    );

    await fs.rm(tempDir, { recursive: true, force: true });
  });
});

// ALG-658 Testing Decisions (runner harness seam: session.prompt /
// agent.continue calls, the gateway fetch, the thrown error and the JSON logs)
// approved at grooming by Thinh ("Groom: GO" on the issue).
describe("Pi runner: upstream 401 on a seeded OAuth token", () => {
  const ONECLI_401 =
    "401 No credentials configured for api.anthropic.com in OneCLI";
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function makeDirs() {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-runner-"));
    tempDirs.push(tempDir);
    const workspaceDir = path.join(tempDir, "workspace");
    const sessionDir = path.join(tempDir, "sessions");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    return { workspaceDir, sessionDir };
  }

  function seededAnthropic(): ContainerInput["oauthTokens"] {
    // Far above the 10-minute proactive threshold: any gateway call below can
    // only come from the 401 recovery.
    return {
      anthropic: {
        accessToken: "seeded-access",
        expiresAt: Date.now() + 60 * 60 * 1000,
      },
    };
  }

  function gatewayToken(accessToken: string) {
    return Response.json(
      { accessToken, expiresAt: Date.now() + 8 * 60 * 60 * 1000 },
      { status: 200 }
    );
  }

  function erroredTurn(content: unknown[] = []) {
    return {
      role: "assistant",
      content,
      stopReason: "error",
      errorMessage: ONECLI_401,
    };
  }

  const userMessage = { role: "user", content: [{ type: "text", text: "hello" }] };

  function answer(text: string) {
    return {
      role: "assistant",
      content: [{ type: "text", text }],
      stopReason: "end_turn",
    };
  }

  function roles() {
    return piMock.session.messages.map(
      (message) => (message as { role: string }).role
    );
  }

  it("resumes the failed turn once when the gateway holds a newer token", async () => {
    const { workspaceDir, sessionDir } = await makeDirs();
    const fetchMock = vi
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(gatewayToken("rotated-access"));
    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push(userMessage, erroredTurn());
    });
    piMock.agent.continue.mockImplementationOnce(async () => {
      piMock.session.messages.push(answer("recovered"));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const output = await runAgent(
      createInput({ workspaceDir, sessionDir, oauthTokens: seededAnthropic() })
    );

    expect(output).toMatchObject({ text: "recovered" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        href: "http://gateway:3000/internal/oauth-token",
      }),
      expect.objectContaining({ method: "POST" })
    );
    expect(piMock.session.prompt).toHaveBeenCalledTimes(1);
    expect(piMock.agent.continue).toHaveBeenCalledTimes(1);
    expect(roles()).toEqual(["user", "assistant"]);
  });

  it("resumes from the last tool result when the 401 hits the first request after a long tool turn", async () => {
    const { workspaceDir, sessionDir } = await makeDirs();
    const fetchMock = vi
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(gatewayToken("rotated-access"));
    vi.useFakeTimers({ toFake: ["Date"] });
    const startedAt = Date.now();
    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push(
        userMessage,
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: {} }],
          stopReason: "toolUse",
        },
        { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "ok" }] }
      );
      // A long generation: the next request goes out 11 minutes into the turn.
      vi.setSystemTime(startedAt + 11 * 60 * 1000);
      piMock.session.messages.push(erroredTurn());
    });
    piMock.agent.continue.mockImplementationOnce(async () => {
      piMock.session.messages.push(answer("recovered"));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    let output;
    try {
      output = await runAgent(
        createInput({ workspaceDir, sessionDir, oauthTokens: seededAnthropic() })
      );
    } finally {
      vi.useRealTimers();
    }

    expect(output).toMatchObject({ text: "recovered" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(piMock.session.prompt).toHaveBeenCalledTimes(1);
    expect(piMock.agent.continue).toHaveBeenCalledTimes(1);
    expect(roles()).toEqual(["user", "assistant", "toolResult", "assistant"]);
  });

  const deadRenewals: Array<[string, () => Response]> = [
    ["returns the same token", () => gatewayToken("seeded-access")],
    [
      "fails with 502",
      () => Response.json({ error: "refresh failed" }, { status: 502 }),
    ],
  ];

  it.each(deadRenewals)(
    "uses the fallback model when the forced renewal %s",
    async (_label, renewal) => {
      const { workspaceDir, sessionDir } = await makeDirs();
      const fetchMock = vi
        .spyOn(global, "fetch")
        .mockResolvedValueOnce(renewal());
      const fallback = { provider: "openai", model: "gpt-5", id: "gpt-5" };
      piMock.session.prompt.mockImplementationOnce(async () => {
        const runtime = await vi.mocked(ModelRuntime.create).mock.results.at(-1)!
          .value;
        vi.mocked(runtime.getModel).mockReturnValue(
          fallback as ReturnType<typeof runtime.getModel>
        );
        piMock.session.messages.push(userMessage, erroredTurn());
      });
      piMock.agent.continue.mockImplementationOnce(async () => {
        piMock.session.messages.push(answer("fallback answer"));
      });
      const stderr = vi.spyOn(console, "error").mockImplementation(() => {});

      const output = await runAgent(
        createInput({
          workspaceDir,
          sessionDir,
          oauthTokens: seededAnthropic(),
          fallbackModel: { provider: "openai", model: "gpt-5" },
        })
      );

      expect(output).toMatchObject({ text: "fallback answer" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(piMock.session.setModel).toHaveBeenCalledWith(fallback);
      expect(piMock.setRuntimeApiKey).toHaveBeenCalledWith(
        "openai",
        "onecli-proxy-managed"
      );
      expect(piMock.session.prompt).toHaveBeenCalledTimes(1);
      expect(piMock.agent.continue).toHaveBeenCalledTimes(1);
      const events = stderr.mock.calls
        .map(([entry]) => String(entry))
        .filter((entry) => entry.startsWith("{"))
        .map((entry) => JSON.parse(entry));
      expect(
        events.find((entry) => entry.event === "model_primary_attempt")
      ).toMatchObject({ outcome: "failure", failureCategory: "auth" });
      expect(
        events.find((entry) => entry.event === "model_fallback")
      ).toMatchObject({
        primaryFailureCategory: "auth",
        primaryFailure: ONECLI_401,
        fallbackOutcome: "success",
      });
    }
  );

  it.each(deadRenewals)(
    "fails with the original 401 and no resume when the forced renewal %s and no fallback is set",
    async (_label, renewal) => {
      const { workspaceDir, sessionDir } = await makeDirs();
      const fetchMock = vi
        .spyOn(global, "fetch")
        .mockResolvedValueOnce(renewal());
      piMock.session.prompt.mockImplementationOnce(async () => {
        piMock.session.messages.push(userMessage, erroredTurn());
      });
      vi.spyOn(console, "error").mockImplementation(() => {});

      await expect(
        runAgent(
          createInput({ workspaceDir, sessionDir, oauthTokens: seededAnthropic() })
        )
      ).rejects.toThrow(`Agent error: ${ONECLI_401}`);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(piMock.session.prompt).toHaveBeenCalledTimes(1);
      expect(piMock.agent.continue).not.toHaveBeenCalled();
    }
  );

  it("fails after one renewal when the newer token also gets a 401", async () => {
    const { workspaceDir, sessionDir } = await makeDirs();
    const fetchMock = vi
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(gatewayToken("rotated-access"))
      .mockResolvedValueOnce(gatewayToken("rotated-again"));
    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push(userMessage, erroredTurn());
    });
    piMock.agent.continue.mockImplementation(async () => {
      piMock.session.messages.push(erroredTurn());
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      runAgent(
        createInput({ workspaceDir, sessionDir, oauthTokens: seededAnthropic() })
      )
    ).rejects.toThrow(`Agent error: ${ONECLI_401}`);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(piMock.agent.continue).toHaveBeenCalledTimes(1);
    expect(piMock.session.prompt).toHaveBeenCalledTimes(1);
  });

  it("keeps today's behavior for a provider the gateway did not seed", async () => {
    const { workspaceDir, sessionDir } = await makeDirs();
    const fetchMock = vi.spyOn(global, "fetch");
    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push(userMessage, erroredTurn());
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      runAgent(
        createInput({
          workspaceDir,
          sessionDir,
          retry: { maxAttempts: 3, baseDelaySeconds: 0 },
          fallbackModel: { provider: "openai", model: "gpt-5" },
        })
      )
    ).rejects.toThrow(`Agent error: ${ONECLI_401}`);

    expect(piMock.setRuntimeApiKey).toHaveBeenCalledWith(
      "anthropic",
      "onecli-proxy-managed"
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(piMock.session.prompt).toHaveBeenCalledTimes(1);
    expect(piMock.agent.continue).not.toHaveBeenCalled();
    expect(piMock.session.setModel).not.toHaveBeenCalled();
  });

  it.each([
    ["partial text", [{ type: "text", text: "Working on it" }]],
    ["a tool call", [{ type: "toolCall", id: "call-1", name: "bash", arguments: {} }]],
  ])("does not resume a failed turn that showed %s", async (_label, content) => {
    const { workspaceDir, sessionDir } = await makeDirs();
    vi.spyOn(global, "fetch").mockResolvedValue(gatewayToken("rotated-access"));
    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push(userMessage, erroredTurn(content));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      runAgent(
        createInput({
          workspaceDir,
          sessionDir,
          oauthTokens: seededAnthropic(),
          fallbackModel: { provider: "openai", model: "gpt-5" },
        })
      )
    ).rejects.toThrow(`Agent error: ${ONECLI_401}`);

    expect(piMock.agent.continue).not.toHaveBeenCalled();
    expect(piMock.session.setModel).not.toHaveBeenCalled();
  });

  it.each([
    ["partial text", [{ type: "text", text: "Working on it" }]],
    ["a tool call", [{ type: "toolCall", id: "call-1", name: "bash", arguments: {} }]],
  ])("does not resume after a thrown 401 when the turn showed %s", async (_label, content) => {
    const { workspaceDir, sessionDir } = await makeDirs();
    vi.spyOn(global, "fetch").mockResolvedValue(gatewayToken("rotated-access"));
    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push(userMessage, { role: "assistant", content });
      throw Object.assign(new Error("Unauthorized"), { status: 401 });
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      runAgent(
        createInput({ workspaceDir, sessionDir, oauthTokens: seededAnthropic() })
      )
    ).rejects.toThrow("Unauthorized");

    expect(piMock.agent.continue).not.toHaveBeenCalled();
    expect(roles()).toEqual(["user", "assistant"]);
  });

  it("recovers the same way from a thrown 401", async () => {
    const { workspaceDir, sessionDir } = await makeDirs();
    const fetchMock = vi
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(gatewayToken("rotated-access"));
    piMock.session.prompt.mockImplementationOnce(async () => {
      piMock.session.messages.push(userMessage);
      throw Object.assign(new Error("Unauthorized"), { status: 401 });
    });
    piMock.agent.continue.mockImplementationOnce(async () => {
      piMock.session.messages.push(answer("recovered"));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const output = await runAgent(
      createInput({ workspaceDir, sessionDir, oauthTokens: seededAnthropic() })
    );

    expect(output).toMatchObject({ text: "recovered" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(piMock.session.prompt).toHaveBeenCalledTimes(1);
    expect(piMock.agent.continue).toHaveBeenCalledTimes(1);
    expect(roles()).toEqual(["user", "assistant"]);
  });

  it("gives the fallback provider's own 401 the same single renewal", async () => {
    const { workspaceDir, sessionDir } = await makeDirs();
    const fetchMock = vi
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(gatewayToken("codex-rotated"));
    const fallback = { provider: "openai-codex", model: "gpt-5", id: "gpt-5" };
    piMock.session.prompt.mockImplementationOnce(async () => {
      const runtime = await vi.mocked(ModelRuntime.create).mock.results.at(-1)!
        .value;
      vi.mocked(runtime.getModel).mockReturnValue(
        fallback as ReturnType<typeof runtime.getModel>
      );
      piMock.session.messages.push(userMessage, {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "HTTP 503 Service Unavailable",
      });
    });
    piMock.agent.continue
      .mockImplementationOnce(async () => {
        piMock.session.messages.push({
          ...erroredTurn(),
          errorMessage: "401 No credentials configured for chatgpt.com in OneCLI",
        });
      })
      .mockImplementationOnce(async () => {
        piMock.session.messages.push(answer("fallback answer"));
      });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const output = await runAgent(
      createInput({
        workspaceDir,
        sessionDir,
        retry: { maxAttempts: 1, baseDelaySeconds: 0 },
        fallbackModel: { provider: "openai-codex", model: "gpt-5" },
        oauthTokens: {
          ...seededAnthropic(),
          "openai-codex": {
            accessToken: "codex-seeded",
            expiresAt: Date.now() + 60 * 60 * 1000,
          },
        },
      })
    );

    expect(output).toMatchObject({ text: "fallback answer" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        body: expect.stringContaining('"provider":"openai-codex"'),
      })
    );
    expect(piMock.agent.continue).toHaveBeenCalledTimes(2);
    expect(roles()).toEqual(["user", "assistant"]);
  });
});

function createInput(paths: {
  workspaceDir: string;
  sessionDir: string;
  extensionSystemPrompts?: ContainerInput["extensionSystemPrompts"];
  extensionTools?: ContainerInput["extensionTools"];
  context?: ContainerInput["context"];
  attachments?: ContainerInput["attachments"];
  message?: string;
  imageInputSupported?: boolean;
  runId?: string;
  retry?: ContainerInput["retry"];
  fallbackModel?: NonNullable<ContainerInput["sdkConfig"]["fallbackModel"]>;
  oauthTokens?: ContainerInput["oauthTokens"];
}): ContainerInput {
  return {
    agentId: "agent-1",
    sessionId: "session-1",
    runId: paths.runId,
    message: paths.message ?? "hello",
    workspaceDir: paths.workspaceDir,
    sessionDir: paths.sessionDir,
    ipcDir: "/ipc",
    gatewayUrl: "http://gateway:3000",
    agentToken: "token-1",
    extensionSystemPrompts: paths.extensionSystemPrompts,
    extensionTools: paths.extensionTools,
    context: paths.context,
    attachments: paths.attachments,
    imageInputSupported: paths.imageInputSupported,
    retry: paths.retry,
    oauthTokens: paths.oauthTokens,
    sdkConfig: {
      sdk: "pi",
      model: {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
      },
      fallbackModel: paths.fallbackModel,
    },
  };
}
